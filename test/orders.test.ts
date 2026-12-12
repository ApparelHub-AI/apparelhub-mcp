import { describe, it, expect } from 'vitest';
import {
  approveOrder,
  createOrder,
  unapproveOrder,
  holdOrder,
  cancelOrder,
  confirmOrder,
  submitOrderToFulfillment,
  checkOrderStatus,
  reconcileOrder,
  listOrderHolds,
  approveOrderHold,
  requestHoldChanges,
} from '../src/tools/orders.js';
import { ApiClient } from '../src/http/client.js';
import { fakeContext } from './helpers/ctx.js';
import { jsonResponse, queueFetch, noSleep, type RecordedCall } from './helpers/fakeFetch.js';

// Generic placeholders only (public repo — Rule 13): short ids o1/h1/s1/i1, no real account data.

function apiFrom(bodies: unknown[]): { api: ApiClient; calls: RecordedCall[] } {
  const { fetchImpl, calls } = queueFetch(bodies.map((b) => jsonResponse(200, b)));
  const api = new ApiClient({
    apiKey: 'k',
    baseUrl: 'https://api.example.test/agents/v1',
    userAgent: 't',
    fetchImpl,
    sleepImpl: noSleep,
  });
  return { api, calls };
}

/** An ApiClient that returns a body with a non-200 (but 2xx) status, e.g. a 202 deferred hold. */
function apiStatus(status: number, body: unknown): { api: ApiClient; calls: RecordedCall[] } {
  const { fetchImpl, calls } = queueFetch([jsonResponse(status, body)]);
  const api = new ApiClient({
    apiKey: 'k',
    baseUrl: 'https://api.example.test/agents/v1',
    userAgent: 't',
    fetchImpl,
    sleepImpl: noSleep,
  });
  return { api, calls };
}

describe('approve_order', () => {
  it('POSTs to the approve route and projects the fulfillment status + view_url', async () => {
    const { api, calls } = apiFrom([{ status: 'approved', auto_submitted: true }]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res).toMatchObject({
      order_uuid: 'o1',
      view_url: 'https://apparelhub.ai/orders/o1',
      status: 'approved',
      auto_submitted: true,
    });
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/orders/o1/approve');
  });

  // Per an internal platform ticket: approve returns 200 even when the auto-submit failed.
  it('surfaces a failed auto-submit instead of reporting a clean approve', async () => {
    const { api } = apiFrom([
      {
        success: true,
        status: 'approved',
        auto_submitted: false,
        submit_error: 'Could not get a shipping address for this order from the channel.',
        submit_error_kind: 'address_pending',
      },
    ]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.auto_submitted).toBe(false);
    expect(res.submit_error).toContain('shipping address');
    expect(res.submit_error_kind).toBe('address_pending');
    expect(res.next_step).toContain('retries automatically');
  });

  // mcp#215: product_unavailable must reach the agent with a next step that
  // does NOT say "just resubmit", because an unchanged resubmit fails the same way.
  it('passes product_unavailable through and says not to resubmit unchanged', async () => {
    const { api } = apiFrom([
      {
        success: true,
        status: 'approved',
        auto_submitted: false,
        submit_error: 'The provider no longer makes the garment for "Example Tee".',
        submit_error_kind: 'product_unavailable',
      },
    ]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.auto_submitted).toBe(false);
    expect(res.submit_error).toBe('The provider no longer makes the garment for "Example Tee".');
    expect(res.submit_error_kind).toBe('product_unavailable');
    expect(res.next_step).toContain('Do NOT call submit_order_to_fulfillment unchanged');
    expect(res.next_step).not.toContain('retries automatically');
  });

  it('the tool description tells an agent what each submit_error_kind means', () => {
    expect(approveOrder.description).toContain('product_unavailable');
    expect(approveOrder.description).toContain('address_pending');
  });

  it('a non-address failure tells the agent the order is NOT in production', async () => {
    const { api } = apiFrom([{ auto_submitted: false, submit_error: 'boom', submit_error_kind: 'other' }]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.next_step).toContain('NOT sent to production');
  });

  // A provider DRAFT is not production: approve must never read as done while
  // the provider holds a draft that nothing will print.
  it('passes in_production + provider_status through on a clean approve', async () => {
    const { api } = apiFrom([
      { status: 'submitted', order_status: 'pending', auto_submitted: true, in_production: true, provider_status: 'pending' },
    ]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.auto_submitted).toBe(true);
    expect(res.in_production).toBe(true);
    expect(res.provider_status).toBe('pending');
    expect(res.next_step).toBeUndefined();
  });

  it('a draft whose confirm failed tells the agent to call confirm_order', async () => {
    const { api } = apiFrom([
      {
        status: 'pending',
        order_status: 'draft',
        auto_submitted: false,
        in_production: false,
        provider_status: 'draft',
        next_step: 'confirm',
        confirm_error: 'The provider timed out.',
      },
    ]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.auto_submitted).toBe(false);
    expect(res.provider_status).toBe('draft');
    expect(res.next_step_code).toBe('confirm');
    expect(res.confirm_error).toBe('The provider timed out.');
    expect(res.next_step).toContain('confirm_order');
    expect(res.next_step).toContain('NOT printing');
  });

  it('a provider hold on confirm carries hold_details and the fix-then-confirm step', async () => {
    const { api } = apiFrom([
      {
        auto_submitted: false,
        next_step: 'resolve_provider_hold',
        error_code: 'payment_declined',
        hold_details: { code: 'payment_declined', message: 'Card declined.' },
      },
    ]);
    const res = (await approveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.next_step_code).toBe('resolve_provider_hold');
    expect(res.error_code).toBe('payment_declined');
    expect(res.hold_details).toMatchObject({ code: 'payment_declined' });
    expect(res.next_step).toContain('confirm_order');
  });

  it('the description says approve confirms the draft in the same call', () => {
    expect(approveOrder.description).toContain('confirms the draft in the same call');
  });

  it('passes workspace= through to the request', async () => {
    const { api, calls } = apiFrom([{}]);
    await approveOrder.handler({ order_uuid: 'o1', workspace: 'w1' }, fakeContext(api));
    expect(calls[0]?.url).toContain('workspace=w1');
  });
});

describe('unapprove_order', () => {
  it('POSTs to the unapprove route', async () => {
    const { api, calls } = apiFrom([{ success: true, status: 'pending' }]);
    const res = (await unapproveOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.status).toBe('pending');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/orders/o1/unapprove');
  });
});

describe('hold_order', () => {
  it('sends the reason in the request body when provided', async () => {
    const { api, calls } = apiFrom([{ status: 'on_hold' }]);
    const res = (await holdOrder.handler(
      { order_uuid: 'o1', reason: 'checking the address' },
      fakeContext(api),
    )) as any;
    expect(res.order_uuid).toBe('o1');
    expect(calls[0]?.url).toContain('/orders/o1/hold');
    const body = JSON.parse(calls[0]?.init?.body as string);
    expect(body).toEqual({ reason: 'checking the address' });
  });

  it('sends an empty body when no reason is given (server defaults it)', async () => {
    const { api, calls } = apiFrom([{}]);
    await holdOrder.handler({ order_uuid: 'o1' }, fakeContext(api));
    expect(JSON.parse(calls[0]?.init?.body as string)).toEqual({});
  });
});

describe('cancel_order', () => {
  it('is marked destructive and POSTs to the cancel route', async () => {
    expect(cancelOrder.annotations?.destructiveHint).toBe(true);
    const { api, calls } = apiFrom([{ status: 'cancelled' }]);
    const res = (await cancelOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.status).toBe('cancelled');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/orders/o1/cancel');
  });
});

describe('confirm_order', () => {
  it('lifts resubmitted:true out of provider_response for a recovered provider-failed order', async () => {
    const { api } = apiFrom([
      {
        message: 'Order resubmitted to Printful.',
        order: { uuid: 'o1', status: 'pending', fulfillment_status: 'submitted' },
        provider_response: { resubmitted: true, external_id: '181' },
      },
    ]);
    const res = (await confirmOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.resubmitted).toBe(true);
    expect(res.fulfillment_status).toBe('submitted');
  });

  it('POSTs to confirm and relays the provider_response', async () => {
    const { api, calls } = apiFrom([
      { message: 'Order confirmed successfully', provider_response: { ok: true } },
    ]);
    const res = (await confirmOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.message).toBe('Order confirmed successfully');
    expect(res.provider_response).toEqual({ ok: true });
    expect(calls[0]?.url).toContain('/orders/o1/confirm');
  });
});

describe('submit_order_to_fulfillment', () => {
  // A provider-failed order confirmed again in place reports `resubmitted: true` at the
  // top level (and inside `fulfillment`). Dropping it would make a recovery indistinguishable
  // from a first submit, and an agent could not tell the user the provider order was reused.
  it('surfaces resubmitted:true for a recovered provider-failed order', async () => {
    const { api } = apiFrom([
      {
        success: true,
        auto_submitted: true,
        resubmitted: true,
        external_id: '181',
        message: 'Order resubmitted to Printful.',
        fulfillment: { external_id: '181', resubmitted: true, status: 'pending' },
      },
    ]);
    const res = (await submitOrderToFulfillment.handler(
      { order_uuid: 'o1' },
      fakeContext(api),
    )) as any;
    expect(res.resubmitted).toBe(true);
    expect(res.provider_external_id).toBe('181');
  });

  it('does not invent resubmitted on a first submit', async () => {
    const { api } = apiFrom([{ success: true, auto_submitted: true, fulfillment: { external_id: '1' } }]);
    const res = (await submitOrderToFulfillment.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.resubmitted).toBeUndefined();
  });

  it('POSTs to submit-fulfillment and surfaces the provider external id', async () => {
    const { api, calls } = apiFrom([
      { success: true, auto_submitted: true, fulfillment: { external_id: '164539194' } },
    ]);
    const res = (await submitOrderToFulfillment.handler(
      { order_uuid: 'o1' },
      fakeContext(api),
    )) as any;
    expect(res.auto_submitted).toBe(true);
    expect(res.provider_external_id).toBe('164539194');
    expect(calls[0]?.url).toContain('/orders/o1/submit-fulfillment');
  });

  // Per an internal platform ticket: a body-less POST 500'd on the deployed API.
  it('sends a JSON body', async () => {
    const { api, calls } = apiFrom([{ success: true }]);
    await submitOrderToFulfillment.handler({ order_uuid: 'o1' }, fakeContext(api));
    expect(calls[0]?.init?.body).toBe('{}');
  });
});

describe('check_order_status', () => {
  it('POSTs to check-status and projects the substatus', async () => {
    const { api, calls } = apiFrom([
      { status: 'in_production', fulfillment_substatus: 'design_approval_pending' },
    ]);
    const res = (await checkOrderStatus.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res).toMatchObject({
      status: 'in_production',
      fulfillment_substatus: 'design_approval_pending',
    });
    expect(calls[0]?.url).toContain('/orders/o1/check-status');
    expect(checkOrderStatus.annotations?.idempotentHint).toBe(true);
  });
});

describe('reconcile_order', () => {
  it('projects the structured reconcile result', async () => {
    const { api, calls } = apiFrom([
      {
        reconcilable: true,
        reason: null,
        provider: 'WooCommerce',
        applied_count: 1,
        changes: [{ field: 'tracking', direction: 'push', applied: true }],
        errors: [],
      },
    ]);
    const res = (await reconcileOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res).toMatchObject({
      order_uuid: 'o1',
      reconcilable: true,
      provider: 'WooCommerce',
      applied_count: 1,
    });
    expect(res.changes).toHaveLength(1);
    expect(res.errors).toEqual([]);
    expect(calls[0]?.url).toContain('/orders/o1/reconcile');
  });

  it('relays reconcilable=false for a native (non-channel) order', async () => {
    const { api } = apiFrom([{ reconcilable: false, reason: 'not_a_sales_channel_order' }]);
    const res = (await reconcileOrder.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.reconcilable).toBe(false);
    expect(res.reason).toBe('not_a_sales_channel_order');
    expect(res.applied_count).toBe(0);
  });
});

describe('list_order_holds', () => {
  it('is read-only and maps holds + supports_workflow', async () => {
    expect(listOrderHolds.annotations?.readOnlyHint).toBe(true);
    const { api, calls } = apiFrom([
      {
        supports_workflow: true,
        fulfillment_substatus: 'design_approval_pending',
        holds: [
          {
            uuid: 'h1',
            kind: 'design_approval',
            state: 'active',
            reason_text: 'Approve the artwork',
          },
        ],
      },
    ]);
    const res = (await listOrderHolds.handler({ order_uuid: 'o1' }, fakeContext(api))) as any;
    expect(res.supports_workflow).toBe(true);
    expect(res.total).toBe(1);
    expect(res.holds[0]).toMatchObject({ hold_uuid: 'h1', kind: 'design_approval', state: 'active' });
    expect(calls[0]?.init?.method).toBe('GET');
    expect(calls[0]?.url).toContain('/orders/o1/holds');
    expect(calls[0]?.url).not.toContain('refresh=');
  });

  it('adds refresh=true to the query when requested', async () => {
    const { api, calls } = apiFrom([{ holds: [] }]);
    await listOrderHolds.handler({ order_uuid: 'o1', refresh: true }, fakeContext(api));
    expect(calls[0]?.url).toContain('refresh=true');
  });
});

describe('approve_order_hold', () => {
  it('builds the /holds/{hold_uuid}/approve path and reports success', async () => {
    const { api, calls } = apiFrom([{ success: true, hold_uuid: 'h1' }]);
    const res = (await approveOrderHold.handler(
      { order_uuid: 'o1', hold_uuid: 'h1' },
      fakeContext(api),
    )) as any;
    expect(res).toMatchObject({ order_uuid: 'o1', hold_uuid: 'h1', approved: true });
    expect(res).not.toHaveProperty('deferred');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.url).toContain('/orders/o1/holds/h1/approve');
  });

  it('surfaces the deferred envelope (202 + dashboard_url) without faking success', async () => {
    const { api } = apiStatus(202, {
      deferred: true,
      dashboard_url: 'https://provider.example/approve',
      message: 'Open the provider dashboard to approve.',
      hold_uuid: 'h1',
    });
    const res = (await approveOrderHold.handler(
      { order_uuid: 'o1', hold_uuid: 'h1' },
      fakeContext(api),
    )) as any;
    expect(res.deferred).toBe(true);
    expect(res.dashboard_url).toBe('https://provider.example/approve');
    expect(res).not.toHaveProperty('approved');
  });
});

describe('request_hold_changes', () => {
  it('sends change_kind + notes in the body and builds the request-changes path', async () => {
    const { api, calls } = apiFrom([{ success: true, hold_uuid: 'h1', change_kind: 'minor' }]);
    const res = (await requestHoldChanges.handler(
      { order_uuid: 'o1', hold_uuid: 'h1', change_kind: 'minor', notes: 'nudge the logo up' },
      fakeContext(api),
    )) as any;
    expect(res).toMatchObject({ order_uuid: 'o1', hold_uuid: 'h1', change_kind: 'minor', changes_requested: true });
    expect(calls[0]?.url).toContain('/orders/o1/holds/h1/request-changes');
    const body = JSON.parse(calls[0]?.init?.body as string);
    expect(body).toEqual({ change_kind: 'minor', notes: 'nudge the logo up' });
  });

  it('surfaces the deferred envelope for request-changes', async () => {
    const { api } = apiStatus(202, {
      deferred: true,
      dashboard_url: 'https://provider.example/changes',
      hold_uuid: 'h1',
      change_kind: 'full_replacement',
    });
    const res = (await requestHoldChanges.handler(
      { order_uuid: 'o1', hold_uuid: 'h1', change_kind: 'full_replacement' },
      fakeContext(api),
    )) as any;
    expect(res.deferred).toBe(true);
    expect(res.change_kind).toBe('full_replacement');
    expect(res).not.toHaveProperty('changes_requested');
  });

  it('rejects change_kind outside the allowed enum via the input schema', () => {
    const parsed = requestHoldChanges.inputSchema.safeParse({
      order_uuid: 'o1',
      hold_uuid: 'h1',
      change_kind: 'bogus',
    });
    expect(parsed.success).toBe(false);
  });
});

describe('create_order', () => {
  const recipient = { name: 'Jane Doe', address1: '1 Main St', city: 'Springfield', zip: '00000', country_code: 'US' };

  it('POSTs the real fields for a product order (recipient, order_type, variant_uuid)', async () => {
    const { api, calls } = apiFrom([{ uuid: 'o1', order_type: 'product', status: 'draft', total_price: 30 }]);
    const res = (await createOrder.handler(
      { store_uuid: 's1', order_type: 'product', recipient, items: [{ variant_uuid: 'v1', quantity: 2 }], user_confirmed: true },
      fakeContext(api),
    )) as any;
    expect(calls[0]?.url).toMatch(/\/orders$/);
    const body = JSON.parse(String(calls[0]?.init?.body));
    expect(body).toEqual({ store_uuid: 's1', order_type: 'product', recipient, items: [{ variant_uuid: 'v1', quantity: 2 }] });
    expect(body).not.toHaveProperty('shipping_address');
    expect(res).toMatchObject({ order_uuid: 'o1', order_type: 'product', status: 'draft', total_price: 30 });
  });

  it('refuses a product order the user has not approved, and sends nothing', async () => {
    const { api, calls } = apiFrom([]);
    await expect(
      createOrder.handler({ store_uuid: 's1', order_type: 'product', recipient, items: [{ variant_uuid: 'v1', quantity: 1 }] }, fakeContext(api)),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a product order without a recipient or without variant uuids', async () => {
    const { api, calls } = apiFrom([]);
    await expect(
      createOrder.handler({ store_uuid: 's1', order_type: 'product', items: [{ variant_uuid: 'v1', quantity: 1 }], user_confirmed: true }, fakeContext(api)),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(
      createOrder.handler({ store_uuid: 's1', order_type: 'product', recipient, items: [{ quantity: 1, name: 'x' }], user_confirmed: true }, fakeContext(api)),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(0);
  });

  it('refuses a variant on a manual (bookkeeping-only) order', async () => {
    const { api, calls } = apiFrom([]);
    await expect(
      createOrder.handler({ store_uuid: 's1', order_type: 'manual', items: [{ variant_uuid: 'v1', quantity: 1 }] }, fakeContext(api)),
    ).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls).toHaveLength(0);
  });

  it('sends a manual record as {name, quantity, price}', async () => {
    const { api, calls } = apiFrom([{ uuid: 'o2', order_type: 'manual', status: 'draft' }]);
    await createOrder.handler(
      { store_uuid: 's1', order_type: 'manual', items: [{ name: 'Jacket', quantity: 1, price: 45 }], payment_status: 'paid' },
      fakeContext(api),
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      store_uuid: 's1', order_type: 'manual', items: [{ name: 'Jacket', quantity: 1, price: 45 }], payment_status: 'paid',
    });
  });
});
