import { describe, it, expect } from 'vitest';
import {
  listMyDesigns,
  listMyProducts,
  listMyOrders,
  getOrderDetails,
} from '../src/tools/read.js';
import { fakeContext } from './helpers/ctx.js';
import { apiReturning, apiRecording } from './helpers/fakeFetch.js';

describe('list_my_designs', () => {
  it('maps generated images and applies default limit + sort', async () => {
    const raw = {
      images: [
        {
          uuid: 'd1',
          prompt: 'saguaro sunset',
          thumbnail_url: 'https://cdn.example/t.png',
          url: 'https://cdn.example/f.png',
          source: 'Nano Banana',
          created: '2026-06-01',
          products_using: 2,
        },
      ],
      total: 1,
    };
    const { api, calls } = apiRecording(raw);
    const res = (await listMyDesigns.handler({}, fakeContext(api))) as any;
    expect(res.total).toBe(1);
    expect(res.designs[0]).toMatchObject({
      design_uuid: 'd1',
      title: 'saguaro sunset',
      full_url: 'https://cdn.example/f.png',
      source: 'Nano Banana',
      products_using: 2,
    });
    const url = calls[0]?.url ?? '';
    expect(url).toContain('limit=20');
    expect(url).toContain('sort=newest');
    // No filter unless asked for: omitted booleans must not appear at all.
    expect(url).not.toContain('on_products');
    expect(url).not.toContain('archived');
  });

  it('surfaces why a design failed, so an agent can tell retry from hopeless', async () => {
    // The platform returns the failure reason. Without these an agent sees a null full_url and no
    // reason, so it cannot distinguish a transient failure worth retrying from
    // a content block that will fail identically every time.
    const { api } = apiRecording({
      images: [
        {
          uuid: 'd-blocked',
          prompt: 'something the provider refused',
          url: null,
          processing_status: 'failed',
          processing_error: 'This prompt was blocked by the model provider.',
          processing_error_code: 'content_blocked',
        },
      ],
      total: 1,
    });
    const res = (await listMyDesigns.handler({}, fakeContext(api))) as any;
    expect(res.designs[0]).toMatchObject({
      design_uuid: 'd-blocked',
      processing_status: 'failed',
      processing_error: 'This prompt was blocked by the model provider.',
      processing_error_code: 'content_blocked',
    });
  });

  it('says a design is still in flight rather than looking like a failure', async () => {
    const { api } = apiRecording({
      images: [{ uuid: 'd-pending', url: null, processing_status: 'pending' }],
      total: 1,
    });
    const res = (await listMyDesigns.handler({}, fakeContext(api))) as any;
    expect(res.designs[0].processing_status).toBe('pending');
    // Nothing has gone wrong yet, so there is no reason to invent one.
    expect(res.designs[0]).not.toHaveProperty('processing_error');
  });

  it('keeps a healthy design lean — no failure keys at all', async () => {
    // The platform returns processing_status: null for a completed image.
    // Emitting the keys anyway would put three nulls on every row of every
    // design listing an agent reads.
    const { api } = apiRecording({
      images: [
        {
          uuid: 'd-ok',
          url: 'https://cdn.example/f.png',
          processing_status: null,
          processing_error: null,
          processing_error_code: null,
        },
      ],
      total: 1,
    });
    const res = (await listMyDesigns.handler({}, fakeContext(api))) as any;
    expect(res.designs[0].full_url).toBe('https://cdn.example/f.png');
    expect(res.designs[0]).not.toHaveProperty('processing_status');
    expect(res.designs[0]).not.toHaveProperty('processing_error');
    expect(res.designs[0]).not.toHaveProperty('processing_error_code');
  });

  it('passes on_products=false so orphan designs are discoverable', async () => {
    const { api, calls } = apiRecording({ images: [], total: 0 });
    await listMyDesigns.handler({ on_products: false }, fakeContext(api));
    // The backend compares the raw string, so it must serialize as "false", not "0"/"".
    expect(calls[0]?.url ?? '').toContain('on_products=false');
  });

  it('passes archived=true to list archived designs', async () => {
    const { api, calls } = apiRecording({ images: [], total: 0 });
    await listMyDesigns.handler({ archived: true }, fakeContext(api));
    expect(calls[0]?.url ?? '').toContain('archived=true');
  });
});

describe('list_my_products', () => {
  it('routes to the per-store endpoint when store_uuid is given and maps sync status', async () => {
    const raw = {
      products: [
        {
          uuid: 'p1',
          name: 'Cactus Tee',
          price: 27.99,
          display_image: 'https://cdn.example/p.png',
          status: 'active',
          created: '2026-07-09T05:35:25',
          updated: '2026-07-09T06:00:00',
          fulfillment_status: { provider_name: 'Printful', sync_status: 'Synced' },
          channel_statuses: [
            { integration_uuid: 'i1', channel_name: 'Shopify', sync_status: 'Synced', external_id: '999' },
          ],
        },
      ],
    };
    const { api, calls } = apiRecording(raw);
    const res = (await listMyProducts.handler({ store_uuid: 's1' }, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/store/s1/products');
    expect(res.products[0]).toMatchObject({
      product_uuid: 'p1',
      name: 'Cactus Tee',
      price: 27.99,
      created: '2026-07-09T05:35:25', // exposed so a reconciler can measure recency/stability
      updated: '2026-07-09T06:00:00',
      view_url: 'https://apparelhub.ai/merchandise/my-products/p1',
    });
    expect(res.products[0].fulfillment_status).toEqual({ provider: 'Printful', sync_status: 'Synced' });
    expect(res.products[0].channel_statuses[0]).toMatchObject({
      integration_uuid: 'i1',
      channel_name: 'Shopify',
      sync_status: 'Synced',
    });
  });

  it('uses the all-products endpoint when no store_uuid', async () => {
    const { api, calls } = apiRecording({ products: [] });
    await listMyProducts.handler({}, fakeContext(api));
    expect(calls[0]?.url).toMatch(/\/agents\/v1\/product(\?|$)/);
  });
});

describe('list_my_orders', () => {
  it('maps orders with items, shipments, and a view_url', async () => {
    const raw = {
      orders: [
        {
          uuid: 'o1',
          external_display_id: '1776',
          total: 61.06,
          status: 'shipped',
          channel: 'WooCommerce',
          line_items: [{ product_name: 'Cactus Tee', quantity: 1, sku: 'AH-1' }],
          shipments: [{ carrier: 'USPS', tracking_number: 'TRK1', status: 'in_transit' }],
        },
      ],
    };
    const res = (await listMyOrders.handler({}, fakeContext(apiReturning(raw)))) as any;
    expect(res.orders[0]).toMatchObject({
      order_uuid: 'o1',
      order_number: '1776',
      total: 61.06,
      status: 'shipped',
      channel: 'WooCommerce',
      view_url: 'https://apparelhub.ai/orders/o1',
    });
    expect(res.orders[0].items[0]).toEqual({ product_name: 'Cactus Tee', quantity: 1, sku: 'AH-1' });
    expect(res.orders[0].shipments[0]).toMatchObject({ carrier: 'USPS', tracking_number: 'TRK1' });
  });
});

describe('needs_attention (an internal platform ticket)', () => {
  const att = {
    kind: 'provider_failed',
    severity: 'error',
    title: 'The provider could not process this order',
    message: 'The provider rejected this order: No payment method added.',
  };

  it('list_my_orders passes it through, and omits it when null', async () => {
    const raw = {
      orders: [
        { uuid: 'o1', status: 'cancelled', needs_attention: att },
        { uuid: 'o2', status: 'cancelled', needs_attention: null },
      ],
    };
    const res = (await listMyOrders.handler({}, fakeContext(apiReturning(raw)))) as any;
    expect(res.orders[0].needs_attention).toEqual(att);
    expect('needs_attention' in res.orders[1]).toBe(false);
  });

  it('get_order_details passes it through', async () => {
    const raw = { order: { uuid: 'o9', status: 'cancelled', needs_attention: att } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect(res.order.needs_attention).toEqual(att);
  });
});

describe('ship_by_at (an internal platform ticket)', () => {
  it('passes the ship-by deadline through, and omits it when absent', async () => {
    const raw = {
      orders: [
        { uuid: 'o1', status: 'in_production', ship_by_at: '2026-10-21T06:59:59' },
        { uuid: 'o2', status: 'in_production', ship_by_at: null },
      ],
    };
    const res = (await listMyOrders.handler({}, fakeContext(apiReturning(raw)))) as any;
    expect(res.orders[0].ship_by_at).toBe('2026-10-21T06:59:59');
    expect('ship_by_at' in res.orders[1]).toBe(false);
  });

  it('get_order_details includes it', async () => {
    const raw = { order: { uuid: 'o9', ship_by_at: '2026-10-21T06:59:59' } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect(res.order.ship_by_at).toBe('2026-10-21T06:59:59');
  });
});

describe('fulfilled_by (an internal platform ticket)', () => {
  it("passes 'merchant' through, and omits it for ApparelHub-fulfilled orders", async () => {
    const raw = {
      orders: [
        { uuid: 'o1', status: 'pending', fulfilled_by: 'merchant' },
        { uuid: 'o2', status: 'pending', fulfilled_by: null },
      ],
    };
    const res = (await listMyOrders.handler({}, fakeContext(apiReturning(raw)))) as any;
    expect(res.orders[0].fulfilled_by).toBe('merchant');
    expect('fulfilled_by' in res.orders[1]).toBe(false);
  });

  it('forwards the fulfilled_by filter', async () => {
    const { api, calls } = apiRecording({ orders: [] });
    await listMyOrders.handler({ fulfilled_by: 'merchant' }, fakeContext(api));
    expect(new URL(calls[0].url).searchParams.get('fulfilled_by')).toBe('merchant');
  });

  it('get_order_details includes it', async () => {
    const raw = { order: { uuid: 'o9', fulfilled_by: 'merchant' } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect(res.order.fulfilled_by).toBe('merchant');
  });
});

describe('get_order_details', () => {
  it('unwraps a {order:...} envelope and includes payment/fulfillment fields', async () => {
    const raw = {
      order: {
        uuid: 'o9',
        order_number: '1824',
        total: 25,
        status: 'pending',
        payment_status: 'paid',
        payment_method: 'sales_channel',
        fulfillment_substatus: 'design_approval_pending',
      },
    };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect(res.order).toMatchObject({
      order_uuid: 'o9',
      order_number: '1824',
      payment_status: 'paid',
      payment_method: 'sales_channel',
      fulfillment_substatus: 'design_approval_pending',
      view_url: 'https://apparelhub.ai/orders/o9',
    });
  });
});

// ---------------------------------------------------------------------------
// Listing health on channel statuses (an internal platform ticket).
//
// An agent that reads only `sync_status` will keep reporting a listing as fine
// after the channel has taken it down — the whole point of surfacing health.
// ---------------------------------------------------------------------------
describe('list_my_products — listing health', () => {
  const productWith = (channel: Record<string, unknown>) => ({
    products: [
      {
        uuid: 'p1',
        name: 'Root Cause Tee',
        channel_statuses: [
          {
            integration_uuid: 'i1',
            provider_name: 'TikTok Shop',
            sync_status: 'Not Synced',
            ...channel,
          },
        ],
      },
    ],
  });

  it('surfaces health so a removed listing is not read as merely un-synced', async () => {
    const { api } = apiRecording(productWith({ health: 'Removed' }));
    const res = (await listMyProducts.handler({}, fakeContext(api))) as any;
    expect(res.products[0].channel_statuses[0].health).toBe('Removed');
  });

  it("carries the channel's own takedown reason when it gave one", async () => {
    const { api } = apiRecording(
      productWith({ health: 'Removed', health_detail: { channel_reason: 'Prohibited product' } }),
    );
    const res = (await listMyProducts.handler({}, fakeContext(api))) as any;
    expect(res.products[0].channel_statuses[0].health_reason).toBe('Prohibited product');
  });

  it('omits health_reason rather than emitting an empty one', async () => {
    const { api } = apiRecording(productWith({ health: 'Removed', health_detail: {} }));
    const res = (await listMyProducts.handler({}, fakeContext(api))) as any;
    expect(res.products[0].channel_statuses[0]).not.toHaveProperty('health_reason');
  });

  it('keeps a large channel product id as a string', async () => {
    // TikTok product ids exceed 2^53; as a JS number this value corrupts.
    const { api } = apiRecording(
      productWith({ external_id: '1732547368555024494', health: 'In Sync' }),
    );
    const res = (await listMyProducts.handler({}, fakeContext(api))) as any;
    const ext = res.products[0].channel_statuses[0].external_id;
    expect(typeof ext).toBe('string');
    expect(ext).toBe('1732547368555024494');
  });

  it('a never-checked listing reports no health rather than a false healthy', async () => {
    const { api } = apiRecording(productWith({ sync_status: 'Synced' }));
    const res = (await listMyProducts.handler({}, fakeContext(api))) as any;
    const ch = res.products[0].channel_statuses[0];
    expect(ch.sync_status).toBe('Synced');
    expect(ch.health).toBeUndefined();
  });
});

describe('profit and checkout_split (an internal platform ticket)', () => {
  const split = {
    order_count: 2,
    profit: 0.22,
    profit_complete: true,
    checkout_total: 76.29,
    orders: [
      { uuid: 'o9', profit: -7.11, is_current: true },
      { uuid: 'o8', profit: 7.33, is_current: false },
    ],
  };

  it('returns the order profit and the whole checkout profit for a split order', async () => {
    const raw = { order: { uuid: 'o9', cost_total: 22.82, profit_margin: -7.11, checkout_split: split } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect(res.order.cost).toBe(22.82);
    expect(res.order.profit).toBe(-7.11);
    expect(res.order.checkout_split).toEqual(split);
  });

  it('omits checkout_split for an order that was not split, and profit until priced', async () => {
    const raw = { order: { uuid: 'o9', cost_total: 0, profit_margin: 0, checkout_split: null } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect('checkout_split' in res.order).toBe(false);
    expect('profit' in res.order).toBe(false);
    expect('cost' in res.order).toBe(false);
  });
});

describe('list_my_products search filters for real', () => {
  const raw = {
    products: [
      { uuid: 'p1', name: 'Absolutely Fabulous Tee', description: 'cotton' },
      { uuid: 'p2', name: 'Plain Mug', description: 'mentions ABSOLUTELY here' },
      { uuid: 'p3', name: 'Accept All Changes Hoodie', description: 'warm' },
    ],
    total: 3,
  };

  it('passes search to the platform on the account-wide path', async () => {
    const { api, calls } = apiRecording(raw);
    await listMyProducts.handler({ search: 'absolutely' }, fakeContext(api));
    expect(calls[0]?.url).toContain('/product');
    expect(calls[0]?.url).toContain('search=absolutely');
  });

  it('filters on the store path too, where the platform ignores search', async () => {
    const { api } = apiRecording(raw);
    const res = (await listMyProducts.handler(
      { store_uuid: 's1', search: 'Absolutely' }, fakeContext(api))) as any;
    expect(res.products.map((p: any) => p.product_uuid)).toEqual(['p1', 'p2']);
    expect(res.total).toBe(2);
  });

  it('a store-scoped search with no match is empty, not the whole catalog', async () => {
    const { api } = apiRecording(raw);
    const res = (await listMyProducts.handler(
      { store_uuid: 's1', search: 'zzz-nothing' }, fakeContext(api))) as any;
    expect(res.products).toEqual([]);
    expect(res.total).toBe(0);
  });

  it('the descriptions no longer hedge with "where supported"', () => {
    expect(listMyProducts.inputSchema.shape.search.description).toContain('name or description');
    expect(listMyDesigns.inputSchema.shape.search.description).not.toContain('where supported');
  });
});

describe('packages, reprints and channel status (internal platform tickets)', () => {
  const pkg = {
    package_id: 'trk-1', carrier: 'UPS', tracking_number: 'trk-1', tracking_url: 'https://t.example/1',
    state: 'label_created', delivery_state: 'in_transit', estimated_delivery: '2026-11-06T04:49:08Z',
    delivered_at: null,
    stuck: { reason: 'no_carrier_movement', signal: 'carrier_never_scanned', since: '2026-10-30T19:33:21Z', issue_uuid: 'i1' },
    items: [{ order_item_id: 1, name: 'Tee', quantity: 1, delivered: false }],
  };

  it('get_order_details passes packages, items, delivery_summary, reprints and channel_status through', async () => {
    const raw = {
      order: {
        uuid: 'o9',
        shipments: [pkg],
        items: [{ id: 1, name: 'Tee', quantity: 1, package_id: 'trk-1', delivered: false }],
        delivery_summary: { packages: 2, delivered: 1, in_transit: 1, unknown: 0, delivered_at: null },
        reprints: [{ provider_order_id: 'r1', stage: 'created', order_item_ids: [1], tracking: [] }],
        channel_status: { current: 'completed', desired: 'processing', reason: 'x', checked_at: null, mismatch: true },
      },
    };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    const s = res.order.shipments[0];
    expect(s).toMatchObject({ package_id: 'trk-1', state: 'label_created', tracking_url: 'https://t.example/1' });
    expect(s.stuck.issue_uuid).toBe('i1');
    expect(s.items).toEqual(pkg.items);
    expect(res.order.items[0]).toMatchObject({ order_item_id: 1, package_id: 'trk-1', delivered: false });
    expect(res.order.delivery_summary.delivered).toBe(1);
    expect(res.order.reprints[0].stage).toBe('created');
    expect(res.order.channel_status.mismatch).toBe(true);
  });

  it('omits what the order does not have', async () => {
    const raw = { order: { uuid: 'o9', reprints: [] } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o9' }, fakeContext(apiReturning(raw)))) as any;
    expect('reprints' in res.order).toBe(false);
    expect('channel_status' in res.order).toBe(false);
  });

  it('forwards channel_mismatch=true, and nothing when not asked', async () => {
    const { api, calls } = apiRecording({ orders: [] });
    await listMyOrders.handler({ channel_mismatch: true }, fakeContext(api));
    expect(new URL(calls[0].url).searchParams.get('channel_mismatch')).toBe('true');
    const rec2 = apiRecording({ orders: [] });
    await listMyOrders.handler({}, fakeContext(rec2.api));
    expect(new URL(rec2.calls[0].url).searchParams.has('channel_mismatch')).toBe(false);
  });
});

describe('order tool descriptions (review follow-up)', () => {
  it('get_order_details names both places the lost-package issue uuid appears, and the plain state words', () => {
    expect(getOrderDetails.description).toContain('needs_attention.issue_uuid');
    expect(getOrderDetails.description).toContain('stuck.issue_uuid');
    expect(getOrderDetails.description).toContain('No delivery update yet');
  });
});

describe('expected_ship_by (platform ai#1672)', () => {
  it("get_order_details carries a print shop order's expected ship date, null included", async () => {
    const dated = { order: { uuid: 'o1', expected_ship_by: '2026-12-16T15:30:00Z' } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o1' }, fakeContext(apiReturning(dated)))) as any;
    expect(res.order.expected_ship_by).toBe('2026-12-16T15:30:00Z');
    const none = { order: { uuid: 'o2', expected_ship_by: null } };
    const res2 = (await getOrderDetails.handler({ order_uuid: 'o2' }, fakeContext(apiReturning(none)))) as any;
    expect(res2.order.expected_ship_by).toBeNull();
  });

  it('is absent for an order from any other provider', async () => {
    const raw = { order: { uuid: 'o3', status: 'pending' } };
    const res = (await getOrderDetails.handler({ order_uuid: 'o3' }, fakeContext(apiReturning(raw)))) as any;
    expect('expected_ship_by' in res.order).toBe(false);
  });
});
