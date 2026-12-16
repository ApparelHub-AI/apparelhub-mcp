import { z } from 'zod';
import { defineTool, type ToolDef } from './registry.js';
import { asArray, isRecord, num, str, total, viewUrl } from '../util/shape.js';
import { holdFields } from './read.js';
import { AhError } from '../errors.js';

// Order lifecycle + design-approval holds (capability-gap tools). Thin, clean projections over
// the /agents/v1/orders/{uuid}/... endpoints. Each tool takes an order_uuid (from list_my_orders)
// plus an optional workspace uuid for agency accounts.
//
// Contract notes (validated against api/orders.py):
//   - All routes are POST except list_order_holds (GET).
//   - hold_order takes an optional {reason}; the server defaults it to "Manual hold".
//   - request_hold_changes takes {change_kind: 'minor'|'full_replacement', notes} — NOT a free
//     {message}. notes are REQUIRED when change_kind='minor' (the server rejects otherwise).
//   - approve_order_hold + request_hold_changes may return a DEFERRED envelope (HTTP 202) with a
//     dashboard_url when the provider's public API can't flip the hold itself (Printful today).
//     The HTTP client treats any 2xx as success, so we surface {deferred, dashboard_url} rather
//     than pretend a success. The hold stays active until the provider's release webhook fires.
//   - reconcile_order returns a structured result (never raises for the not-reconcilable /
//     locked / integration-missing cases); we relay reconcilable/reason/changes/applied_count.
//
// Mappers are deliberately tolerant of field-name variants so a minor live-API shape difference
// degrades to a missing field rather than a crash.

const enc = encodeURIComponent;

const orderInput = z.object({
  order_uuid: z.string().min(1).describe('The order uuid (from list_my_orders / get_order_details).'),
  workspace: z.string().optional().describe('Workspace uuid to scope to (agency accounts). Omit for Default.'),
});

const holdInput = z.object({
  order_uuid: z.string().min(1).describe('The order uuid the hold belongs to.'),
  hold_uuid: z.string().min(1).describe('The hold uuid (from list_order_holds).'),
  workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
});

/** Read the fulfillment fields most callers care about from any order-shaped result. */
function fulfillmentSummary(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const status = str(raw, 'status', 'fulfillment_status');
  if (status !== undefined) out.status = status;
  const fulfillment = str(raw, 'fulfillment_status');
  if (fulfillment !== undefined) out.fulfillment_status = fulfillment;
  const substatus = str(raw, 'fulfillment_substatus');
  if (substatus !== undefined) out.fulfillment_substatus = substatus;
  const payment = str(raw, 'payment_status');
  if (payment !== undefined) out.payment_status = payment;
  const externalId = str(raw, 'provider_external_id', 'external_id');
  if (externalId !== undefined) out.provider_external_id = externalId;
  const message = str(raw, 'message');
  if (message !== undefined) out.message = message;
  return out;
}

/** Unwrap a `{order: {...}}` envelope if present. */
function orderPayload(raw: unknown): unknown {
  return isRecord(raw) && isRecord(raw.order) ? raw.order : raw;
}

/** Build the standard {order_uuid, view_url, ...fulfillment} projection for a lifecycle action. */
function actionResult(orderUuid: string, raw: unknown): Record<string, unknown> {
  return {
    order_uuid: orderUuid,
    view_url: viewUrl.order(orderUuid),
    ...fulfillmentSummary(orderPayload(raw)),
    // A lifecycle action can land on (or produce) a held order, e.g. a confirm or submit for an
    // address the provider cannot deliver to. Without this the agent would read a bare status.
    ...holdFields(orderPayload(raw)),
  };
}

function mapHold(raw: unknown): Record<string, unknown> {
  return {
    hold_uuid: str(raw, 'uuid', 'hold_uuid'),
    kind: str(raw, 'kind'),
    state: str(raw, 'state'),
    reason_code: str(raw, 'reason_code'),
    reason_text: str(raw, 'reason_text'),
    provider_hold_id: str(raw, 'provider_hold_id'),
    submitted_design_url: str(raw, 'submitted_design_url'),
    recommended_design_url: str(raw, 'recommended_design_url'),
    approval_sheet_url: str(raw, 'approval_sheet_url'),
    created: str(raw, 'created', 'created_at'),
    released_at: str(raw, 'released_at'),
  };
}

// ---------------------------------------------------------------------------
// Approval / lifecycle
// ---------------------------------------------------------------------------

/**
 * What an agent should do after an approve whose auto-submit failed, by the
 * platform's submit_error_kind. product_unavailable (a discontinued garment, or
 * a product set up for a different provider) is the one that must NOT be
 * retried as-is: the platform's hourly retry skips it until the product
 * changes, so "call submit again" would only fail the same way.
 */
export function approveNextStep(kind: unknown): string {
  if (kind === 'address_pending') {
    return 'The sales channel has not released the shipping address yet. ApparelHub retries automatically every hour; call submit_order_to_fulfillment later, or check_order_status to see if it went through.';
  }
  if (kind === 'product_unavailable') {
    return 'The order is approved but NOT sent to production: the fulfillment provider cannot make a product on it, because the garment was discontinued or the product is set up for a different provider (submit_error names the product). Do NOT call submit_order_to_fulfillment unchanged: it fails the same way, and ApparelHub will not retry it until the product changes. Tell the user which product and why, and ask how to proceed: rebuild the design on a garment this provider still makes (find_garments), then submit again; or, if the buyer cannot get an equivalent, cancel_order and refund the buyer on their storefront.';
  }
  return 'The order is approved but NOT sent to production. Tell the user the reason, fix it, then call submit_order_to_fulfillment.';
}

export const approveOrder = defineTool({
  name: 'approve_order',
  description:
    'Approve an order that is awaiting approval and send it to production. For sales-channel (webhook) orders this submits the order to the fulfillment provider AND, for providers with a draft step (Printful/Printify), confirms the draft in the same call, so no separate confirm_order is needed. auto_submitted true (with in_production true) means the provider is making it. ALWAYS check auto_submitted in the result: false means the order is approved but NOT in production. If next_step_code is confirm, a provider draft exists but sending it to production failed (confirm_error says why): call confirm_order on the order, which works right away. If next_step_code is resolve_provider_hold, the provider needs the merchant first (hold_details): have them fix it, then confirm_order. Otherwise the submit itself failed: submit_error says why, and submit_error_kind says what to do: address_pending (the channel has not released the address yet; retried hourly), product_unavailable (the provider cannot make a product on the order, e.g. a discontinued garment; an unchanged retry fails the same way, so the product or order line must change first), or other. Follow next_step. Use when an order is held for review and the user wants to let it proceed.',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/approve`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const out = actionResult(input.order_uuid, raw);
    if (isRecord(raw) && raw.auto_submitted !== undefined) out.auto_submitted = raw.auto_submitted;
    if (isRecord(raw)) {
      for (const k of ['in_production', 'provider_status', 'order_status'] as const) {
        if (raw[k] !== undefined) out[k] = raw[k];
      }
    }
    // Per an internal platform ticket: approve succeeds even when the automatic submit to
    // the provider fails. Dropping the error here is how an agent (and a
    // merchant) believed a paid order was on its way when it was not.
    // A second ticket: the order can also stop at a provider DRAFT (nothing prints).
    // The platform then says next_step 'confirm' or 'resolve_provider_hold'.
    if (isRecord(raw) && raw.auto_submitted === false && raw.next_step === 'confirm') {
      out.next_step_code = 'confirm';
      if (raw.confirm_error !== undefined) out.confirm_error = raw.confirm_error;
      out.next_step =
        'The order is a DRAFT at the fulfillment provider and is NOT printing: sending it to production failed (confirm_error says why). Tell the user, then call confirm_order on this order; it works right away.';
    } else if (isRecord(raw) && raw.auto_submitted === false && raw.next_step === 'resolve_provider_hold') {
      out.next_step_code = 'resolve_provider_hold';
      if (raw.error_code !== undefined) out.error_code = raw.error_code;
      if (raw.hold_details !== undefined) out.hold_details = raw.hold_details;
      out.next_step =
        'The order is a DRAFT at the fulfillment provider and is NOT printing: the provider needs the merchant first (hold_details says what, e.g. a declined card). Tell the user what to fix on their provider account, then call confirm_order.';
    } else if (isRecord(raw) && raw.auto_submitted === false) {
      if (raw.submit_error !== undefined) out.submit_error = raw.submit_error;
      if (raw.submit_error_kind !== undefined) out.submit_error_kind = raw.submit_error_kind;
      out.next_step = approveNextStep(raw.submit_error_kind);
    }
    return out;
  },
});

export const unapproveOrder = defineTool({
  name: 'unapprove_order',
  description:
    'Revert an approved order back to pending so it can be reviewed / re-approved. Only works if the order has NOT yet been submitted to the fulfillment provider. Use to undo an approve_order that was done too early.',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/unapprove`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return actionResult(input.order_uuid, raw);
  },
});

export const holdOrder = defineTool({
  name: 'hold_order',
  description:
    'Put an order on hold with an optional reason, pausing it before it is submitted to fulfillment. Use when the user wants to stop an order from proceeding (e.g. to double-check the design or address). Release it later with approve_order.',
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The order uuid to hold.'),
    reason: z.string().optional().describe('Why the order is being held (defaults to "Manual hold").'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/hold`, {
      body: input.reason !== undefined ? { reason: input.reason } : {},
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return actionResult(input.order_uuid, raw);
  },
});

export const cancelOrder = defineTool({
  name: 'cancel_order',
  description:
    'Cancel an order. Cancels it locally and, where possible, cancels the draft/order at the fulfillment provider (Printful/Printify). This does NOT refund the customer on the sales channel — the channel is the source of payment. Destructive: only cancel when the user explicitly asks. Toolbox POD: an order the merchant has already paid for is final and usually cannot be cancelled once paid; if the cancel is refused, tell the user to contact Toolbox POD support about that order. An order held because its provider cannot deliver to the address was never sent or charged, so cancelling it is always possible; remind the user to refund the customer on their storefront.',
  inputSchema: orderInput,
  annotations: { destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/cancel`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return actionResult(input.order_uuid, raw);
  },
});

export const confirmOrder = defineTool({
  name: 'confirm_order',
  description:
    'Confirm a DRAFT order to send it into production at the fulfillment provider. Only works for orders in "draft" status that have already been submitted to a provider (have a provider order id). Use after submit_order_to_fulfillment, on a "prepare, then I confirm" store, or when approve_order returned next_step_code confirm / resolve_provider_hold. Not needed after a successful approve_order (auto_submitted true): approve already confirmed it. Toolbox POD: confirming is what PAYS for the order, charged to the card on the merchant\'s own Toolbox POD account within the spending limit they set when connecting; with no spending limit on, the order waits for the merchant to pay. Once paid it is final (cancellation is usually not possible). If the result carries `hold_details`, the order was NOT confirmed: read get_order_details guidance. Also the recovery for a PROVIDER-FAILED order (get_order_details shows `needs_attention.kind` = `provider_failed` with `recovery_action` = `resubmit_to_fulfillment`): once the merchant has fixed the cause named in `needs_attention.reason` on their provider account, this confirms the SAME provider order again, never a second one, so nothing is charged twice; `resubmitted: true` in the result means it took and polling resumes. If the provider refuses again the tool fails with `provider_refused` carrying the provider\'s reason: do not retry, report it. A `conflict` with `order_already_submitted_to_provider` on a cancelled order means the merchant cancelled it after the failure; it cannot be resubmitted. PRINT SHOP orders (the account\'s linked local print shop) have no confirm step: submit_order_to_fulfillment sends them straight to the shop\'s production queue, and confirm answers a `conflict` with `confirm_not_needed` (its suggestion says whether to submit or that it is already sent).',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/confirm`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const out = actionResult(input.order_uuid, raw);
    if (isRecord(raw) && raw.provider_response !== undefined) out.provider_response = raw.provider_response;
    // A provider-failed order confirmed again in place reports it inside provider_response; lift it
    // so the agent reads one flag in one place whichever of the two recovery tools it used.
    const resubmitted = isRecord(raw) && isRecord(raw.provider_response) ? raw.provider_response.resubmitted : undefined;
    if (resubmitted === true) out.resubmitted = true;
    return out;
  },
});

export const submitOrderToFulfillment = defineTool({
  name: 'submit_order_to_fulfillment',
  description:
    'Manually submit an order to its fulfillment provider (Printful/Printify) as a DRAFT: nothing prints until it is confirmed. For sales-channel orders this auto-fetches the recipient from the channel. Use to un-stick a paid order that never got submitted, then call confirm_order to send the draft to production (the order is recorded as a draft at once, so confirm works right away). To release a HELD order, use approve_order instead: it submits and confirms in one call. An order going to a country its provider cannot deliver to (see `ships_to`) is refused and stays held with `hold_details` code `destination_unsupported`; resubmitting will not help. Also the recovery for a PROVIDER-FAILED order (`needs_attention.kind` = `provider_failed`, `recovery_action` = `resubmit_to_fulfillment`; the provider already holds the order and refused it, usually billing): once the merchant has fixed the cause in `needs_attention.reason` on their provider account, call this on the SAME order. It re-confirms the existing provider order, never creates a second one, so there is no double charge; the result carries `resubmitted: true` and `provider_external_id`, the order goes back to pending/submitted and polling resumes. If the provider refuses again the tool fails with `provider_refused` and the provider\'s reason: do not retry, report it to the user. An order the merchant cancelled after the failure is not recoverable (`conflict`, `order_already_submitted_to_provider`); only a new order can replace it.',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/submit-fulfillment`, {
      // A JSON body is required by deployed servers that predate
      // an internal platform fix; without it the request 500s before the order is
      // even looked up. Empty = use the stored/channel recipient.
      body: {},
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const out = actionResult(input.order_uuid, raw);
    const payload = orderPayload(raw);
    const fulfillment = isRecord(raw) ? raw.fulfillment : undefined;
    if (isRecord(raw) && raw.auto_submitted !== undefined) out.auto_submitted = raw.auto_submitted;
    // A provider-failed order confirmed again in place: top-level on the API body, mirrored in
    // `fulfillment`. Without it the agent cannot tell a recovery from a first submit.
    if (isRecord(raw) && (raw.resubmitted === true || (isRecord(fulfillment) && fulfillment.resubmitted === true))) {
      out.resubmitted = true;
    }
    const externalId =
      str(fulfillment, 'external_id') ?? str(payload, 'external_id', 'provider_external_id');
    if (externalId !== undefined) out.provider_external_id = externalId;
    return out;
  },
});

// ---------------------------------------------------------------------------
// Draft-order item edit (an internal platform ticket)
// ---------------------------------------------------------------------------

/** Relay the edit_method envelope so the caller knows if the order was re-created. */
function editResult(orderUuid: string, raw: unknown): Record<string, unknown> {
  const out = actionResult(orderUuid, raw);
  if (isRecord(raw)) {
    if (raw.edit_method !== undefined) out.edit_method = raw.edit_method;
    if (raw.in_place !== undefined) out.in_place = raw.in_place;
    if (raw.fulfillment_external_id !== undefined) out.fulfillment_external_id = raw.fulfillment_external_id;
    if (raw.previous_external_id !== undefined) out.previous_external_id = raw.previous_external_id;
  }
  return out;
}

export const addOrderItem = defineTool({
  name: 'add_order_item',
  description:
    'Add an item (e.g. another variant of the same product) to a DRAFT order, before it is confirmed to production. ' +
    'Optionally set custom_price (the new item\'s per-unit retail price) and/or shipping_cost (the order-level retail ' +
    'shipping the customer pays — NOT the provider\'s cost); omit them and the variant price / existing shipping are kept. ' +
    'Only works while the order is in "draft" status. Printful and Gelato edit the existing provider draft IN PLACE; ' +
    'Printify has no edit API, so it CANCELS + RE-CREATES the order — the result then carries edit_method="recreated" ' +
    'and a new fulfillment_external_id. Nothing is charged on a draft, so re-creation is safe. Returns 409 ' +
    '"order_not_editable" if the order was already confirmed/submitted to production.',
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The DRAFT order uuid (from list_my_orders / get_order_details).'),
    variant_uuid: z.string().min(1).describe('The product variant to add (e.g. another color/size of the same product).'),
    quantity: z.number().int().min(1).optional().describe('Quantity to add (default 1).'),
    custom_price: z.number().min(0).optional().describe('Per-unit retail price for the new item. Omit to use the variant\'s own price.'),
    shipping_cost: z.number().min(0).optional().describe('Order-level retail shipping price (what the customer pays, not the provider cost). Omit to keep the order\'s current shipping.'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts). Omit for Default.'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const body: Record<string, unknown> = { variant_uuid: input.variant_uuid, quantity: input.quantity ?? 1 };
    if (input.custom_price !== undefined) body.custom_price = input.custom_price;
    if (input.shipping_cost !== undefined) body.shipping_cost = input.shipping_cost;
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/items`, {
      body,
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return editResult(input.order_uuid, raw);
  },
});

export const removeOrderItem = defineTool({
  name: 'remove_order_item',
  description:
    'Remove a line item from a DRAFT order (the order must keep at least one item). Same provider semantics as ' +
    'add_order_item: Printful/Gelato edit in place, Printify cancels + re-creates. Only works while the order is a ' +
    'draft. Get the order_item_id from get_order_details (each item carries an id).',
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The DRAFT order uuid.'),
    order_item_id: z.number().int().describe('The order item id to remove (from get_order_details items[].id).'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.del(`orders/${enc(input.order_uuid)}/items/${input.order_item_id}`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return editResult(input.order_uuid, raw);
  },
});

export const checkOrderStatus = defineTool({
  name: 'check_order_status',
  description:
    'Poll the fulfillment provider for the latest status of an order and update it locally (including any design-approval holds). Read-mostly refresh, safe to call repeatedly. Use to see whether an order has shipped or is on hold at the provider. A result with `status` `cancelled` and `provider_status` `failed` is a PROVIDER-FAILED order: terminal on its own and no longer polled, but recoverable. Do not keep polling it; call get_order_details and read `needs_attention` (`reason`, `recovery_action`), then follow its guidance (fix the cause on the provider account, resubmit the SAME order with submit_order_to_fulfillment or confirm_order). A refresh never flips such an order back to on hold. This returns the order-level status only: for each package (what is in it, whether it was delivered, and whether one looks lost in transit) call get_order_details.',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/check-status`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return actionResult(input.order_uuid, raw);
  },
});

export const reconcileOrder = defineTool({
  name: 'reconcile_order',
  description:
    'Reconcile a sales-channel order with the channel it came from: pull payment / cancellation FROM the channel and push fulfillment status + tracking TO it. Only sales-channel orders can be reconciled (native orders return reconcilable=false). Use to re-sync an order that drifted (e.g. tracking not relayed to the storefront). It also decides the channel ORDER STATUS for the whole checkout (completed only when every item is delivered) and reports it as a `channel_status` change: applied=true only when it set the order completed. It never reopens a completed order; a premature completion comes back as detail.action=mismatch for the user to handle.',
  inputSchema: orderInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/reconcile`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const out: Record<string, unknown> = {
      order_uuid: input.order_uuid,
      view_url: viewUrl.order(input.order_uuid),
      reconcilable: (isRecord(raw) ? raw.reconcilable : undefined) ?? true,
      reason: str(raw, 'reason') ?? null,
      provider: str(raw, 'provider'),
      applied_count: num(raw, 'applied_count') ?? 0,
      changes: asArray(isRecord(raw) ? raw.changes : undefined),
      errors: asArray(isRecord(raw) ? raw.errors : undefined),
    };
    return out;
  },
});

// ---------------------------------------------------------------------------
// Destination holds: move an order its provider cannot deliver
// ---------------------------------------------------------------------------

export const rerouteOrder = defineTool({
  name: 'reroute_order',
  description:
    'Move an order that is held because its fulfillment provider cannot deliver to the address (get_order_details shows `hold_details.code` `destination_unsupported`) to the same design on a provider that ships there. Pass the product_uuid from `hold_details.suggested_reroute.product_uuid`; use a different product only if the user names it. The platform creates the order in the store that sells that product, sends it there as a draft, and closes the held original; the storefront link and tracking move with it. ' +
    'Allowed only when the target product\'s store is connected to the SAME storefront the order came from (an order entered by hand, with no storefront link, may move to any store). When `suggested_reroute` is null no move is allowed: do not call this, tell the user to cancel the order and refund the customer on their storefront. ' +
    'Refusals (HTTP 409) carry a merchant-readable `message`; relay it: not_destination_held, destination_unsupported, product_not_in_connected_store, reroute_variants_missing, recipient_unavailable, reroute_channel_mismatch. Ask the user before calling: it changes which provider prints and charges for the order.',
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The held order uuid (from list_my_orders / get_order_details).'),
    product_uuid: z
      .string()
      .min(1)
      .describe(
        'The product to fulfill the order with: hold_details.suggested_reroute.product_uuid, unless the user names another product with the same design.',
      ),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(`orders/${enc(input.order_uuid)}/reroute`, {
      body: { product_uuid: input.product_uuid },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const payload = orderPayload(raw);
    // The move produces a NEW order in the target store; report its uuid when the platform
    // returns one so the agent follows the order the merchant now has to watch.
    const newUuid = str(payload, 'uuid', 'order_uuid');
    const out: Record<string, unknown> = {
      held_order_uuid: input.order_uuid,
      ...actionResult(newUuid ?? input.order_uuid, raw),
      rerouted_to_product_uuid: input.product_uuid,
    };
    const warnings = isRecord(raw) ? asArray(raw.warnings) : [];
    if (warnings.length) out.warnings = warnings;
    return out;
  },
});

// ---------------------------------------------------------------------------
// Design-approval holds
// ---------------------------------------------------------------------------

export const listOrderHolds = defineTool({
  name: 'list_order_holds',
  description:
    "List the design-approval holds on an order (active and released). Set refresh=true to also poll the fulfillment provider for newly-discovered holds. Read-only. Use to see why an order is stuck at the provider and get the hold_uuid for approve_order_hold / request_hold_changes.",
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The order uuid to list holds for.'),
    refresh: z.boolean().optional().describe('Also poll the provider for new holds (default false).'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.get(`orders/${enc(input.order_uuid)}/holds`, {
      query: { refresh: input.refresh ? 'true' : undefined },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const holds = asArray(isRecord(raw) ? raw.holds : undefined).map(mapHold);
    return {
      order_uuid: input.order_uuid,
      supports_workflow: (isRecord(raw) ? raw.supports_workflow : undefined) ?? false,
      fulfillment_substatus: str(raw, 'fulfillment_substatus') ?? null,
      holds,
      total: total(raw, holds.length),
    };
  },
});

export const approveOrderHold = defineTool({
  name: 'approve_order_hold',
  description:
    "Approve a design-approval hold on an order so the provider can proceed. If the provider can't flip the hold via its API (Printful today), the result is deferred with a dashboard_url to finish the approval manually — the hold stays active until the provider's release fires. Get the hold_uuid from list_order_holds.",
  inputSchema: holdInput,
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(
      `orders/${enc(input.order_uuid)}/holds/${enc(input.hold_uuid)}/approve`,
      { workspace: input.workspace, signal: ctx.signal },
    );
    const out: Record<string, unknown> = {
      order_uuid: input.order_uuid,
      hold_uuid: str(raw, 'hold_uuid') ?? input.hold_uuid,
      view_url: viewUrl.order(input.order_uuid),
    };
    if (isRecord(raw) && raw.deferred) {
      out.deferred = true;
      out.dashboard_url = str(raw, 'dashboard_url');
      const message = str(raw, 'message');
      if (message !== undefined) out.message = message;
    } else {
      out.approved = true;
    }
    return out;
  },
});

export const requestHoldChanges = defineTool({
  name: 'request_hold_changes',
  description:
    "Request design changes on a held shipment instead of approving it. change_kind is 'minor' (notes REQUIRED — describe the edit) or 'full_replacement' (re-do the design). If the provider can't action it via API (Printful today), the result is deferred with a dashboard_url. Get the hold_uuid from list_order_holds.",
  inputSchema: z.object({
    order_uuid: z.string().min(1).describe('The order uuid the hold belongs to.'),
    hold_uuid: z.string().min(1).describe('The hold uuid (from list_order_holds).'),
    change_kind: z
      .enum(['minor', 'full_replacement'])
      .describe("'minor' = tweak the current design (notes required); 'full_replacement' = new design."),
    notes: z
      .string()
      .optional()
      .describe("What to change. Required when change_kind='minor'."),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.post(
      `orders/${enc(input.order_uuid)}/holds/${enc(input.hold_uuid)}/request-changes`,
      {
        body: { change_kind: input.change_kind, notes: input.notes },
        workspace: input.workspace,
        signal: ctx.signal,
      },
    );
    const out: Record<string, unknown> = {
      order_uuid: input.order_uuid,
      hold_uuid: str(raw, 'hold_uuid') ?? input.hold_uuid,
      change_kind: str(raw, 'change_kind') ?? input.change_kind,
      view_url: viewUrl.order(input.order_uuid),
    };
    if (isRecord(raw) && raw.deferred) {
      out.deferred = true;
      out.dashboard_url = str(raw, 'dashboard_url');
      const message = str(raw, 'message');
      if (message !== undefined) out.message = message;
    } else {
      out.changes_requested = true;
    }
    return out;
  },
});

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

const recipientSchema = z
  .object({
    name: z.string().min(1),
    address1: z.string().min(1),
    address2: z.string().optional(),
    city: z.string().min(1),
    state_code: z.string().optional().describe('State / province code where the country uses one, e.g. "IL".'),
    zip: z.string().min(1),
    country_code: z.string().min(2).describe('ISO 3166-1 alpha-2, e.g. "US".'),
    email: z.string().optional(),
    phone: z.string().optional(),
  })
  .describe('Who the order ships to. Field names are state_code / country_code (not state / country).');

export const createOrder = defineTool({
  name: 'create_order',
  description:
    'Create an order directly in a store (not from a sales channel). Two kinds, chosen by order_type: ' +
    '"product" = the store\'s own product variants, sent to its fulfillment provider to be MADE AND SHIPPED ' +
    '(needs recipient + items[].variant_uuid; get variant uuids from the product). "manual" = a ' +
    'BOOKKEEPING-ONLY record of a sale the merchant handles themselves: it is NEVER fulfilled, nothing is made ' +
    'or shipped, and items are free-form {name, quantity, price}. Never use manual to get something printed. ' +
    'A product order can cost the merchant money: some providers create a draft that needs confirm_order, ' +
    'others start production right away. So run estimate_order_costs first, show the user the total, and set ' +
    'user_confirmed: true only after they say yes. The order may come back held (negative profit, or a ' +
    'destination the provider does not ship to); read hold_reason and tell the user. shipping_cost and tax ' +
    'are what the merchant charged the customer, not the provider cost.',
  inputSchema: z.object({
    store_uuid: z.string().min(1).describe('The store the order belongs to.'),
    order_type: z
      .enum(['product', 'manual'])
      .describe('product = made and shipped by the fulfillment provider; manual = bookkeeping only, never fulfilled.'),
    recipient: recipientSchema.optional().describe('Required for a product order.'),
    items: z
      .array(
        z.object({
          variant_uuid: z.string().min(1).optional().describe('Product order: the variant to make.'),
          quantity: z.number().int().min(1),
          custom_price: z.number().min(0).optional().describe('Product order: retail price per unit (default the variant price).'),
          name: z.string().min(1).optional().describe('Manual order: what was sold.'),
          price: z.number().min(0).optional().describe('Manual order: price per unit.'),
        }),
      )
      .min(1),
    shipping_cost: z.number().min(0).optional().describe('Shipping the customer paid.'),
    tax: z.number().min(0).optional().describe('Tax the customer paid.'),
    currency: z.string().optional().describe('Defaults to USD.'),
    notes: z.string().optional(),
    payment_status: z
      .enum(['pending', 'paid', 'no_payment'])
      .optional()
      .describe('no_payment for an order nobody pays for (e.g. a sample).'),
    user_confirmed: z
      .boolean()
      .optional()
      .describe('Product orders only: true once the user approved placing it (after estimate_order_costs).'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts). Omit for Default.'),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const bad = (message: string, suggestion: string): AhError =>
      new AhError({ code: 'invalid_input', message, suggestion });
    if (input.order_type === 'product') {
      if (!input.recipient) {
        throw bad('A product order needs a recipient.', 'Pass recipient {name, address1, city, zip, country_code}.');
      }
      if (input.items.some((i) => !i.variant_uuid)) {
        throw bad('Every item on a product order needs a variant_uuid.', 'Use the variant uuids from the product.');
      }
      if (input.user_confirmed !== true) {
        throw bad(
          'Not placed: a product order can start production and cost the merchant money.',
          'Run estimate_order_costs, show the user the total, and call again with user_confirmed: true once they agree.',
        );
      }
    } else if (input.items.some((i) => i.variant_uuid || !i.name)) {
      throw bad(
        'A manual order is bookkeeping only and is never fulfilled; its items are {name, quantity, price}.',
        'To have products made and shipped, use order_type "product" with variant_uuid items.',
      );
    }
    const items = input.items.map((i) =>
      input.order_type === 'product'
        ? { variant_uuid: i.variant_uuid, quantity: i.quantity, ...(i.custom_price !== undefined ? { custom_price: i.custom_price } : {}) }
        : { name: i.name, quantity: i.quantity, price: i.price ?? 0 },
    );
    const body: Record<string, unknown> = { store_uuid: input.store_uuid, order_type: input.order_type, items };
    for (const k of ['recipient', 'shipping_cost', 'tax', 'currency', 'notes', 'payment_status'] as const) {
      if (input[k] !== undefined) body[k] = input[k];
    }
    const raw = await ctx.api.post('orders', { body, workspace: input.workspace, signal: ctx.signal });
    const order = orderPayload(raw);
    const uuid = str(order, 'uuid', 'order_uuid') ?? '';
    return {
      ...actionResult(uuid, raw),
      order_type: str(order, 'order_type') ?? input.order_type,
      total_price: num(order, 'total_price'),
    };
  },
});

export const orderTools: ToolDef[] = [
  createOrder,
  approveOrder,
  unapproveOrder,
  holdOrder,
  cancelOrder,
  confirmOrder,
  submitOrderToFulfillment,
  addOrderItem,
  removeOrderItem,
  checkOrderStatus,
  reconcileOrder,
  rerouteOrder,
  listOrderHolds,
  approveOrderHold,
  requestHoldChanges,
];
