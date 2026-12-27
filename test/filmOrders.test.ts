import { describe, it, expect } from 'vitest';
import {
  getFilmOfferings,
  quoteFilmOrder,
  orderGangSheet,
  listFilmOrders,
  getFilmOrder,
  setFilmPrice,
  deleteFilmPrice,
  listFilmPrices,
} from '../src/tools/filmOrders.js';
import { allTools } from '../src/tools/index.js';
import { ApiClient } from '../src/http/client.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence, jsonResponse, noSleep, queueFetch } from './helpers/fakeFetch.js';

// Film orders. Placeholder values only (public repo).

const ship = { method: 'ship', address: { name: 'Pat Example', address1: '1 Main St', city: 'Springfield', country_code: 'US', zip: '00000' } };
const items = [{ gang_sheet_uuid: 'gs1', quantity: 2 }];
const quote = {
  orderable: true,
  lines: [{ ref: 'gs1', kind: 'sheet', quantity: 2, billed_length_in: 24, line_total_cents: 3000 }],
  subtotal_cents: 3000, shipping_cents: 800, total_cents: 3800, turnaround_days: 3,
  fulfillment: 'ship', payment: { method: 'partner_invoice' },
  findings: [{ code: 'billed_minimum', severity: 'info', message: 'Billed as a 22 x 24 sheet.' }],
};

function apiResponses(rs: Response[]) {
  const { fetchImpl, calls } = queueFetch(rs);
  return {
    api: new ApiClient({ apiKey: 'k', baseUrl: 'https://api.example.test/agents/v1', userAgent: 't', fetchImpl, sleepImpl: noSleep }),
    calls,
  };
}

describe('film order tool surface', () => {
  it('registers every tool, with order_gang_sheet named per D22', () => {
    const names = new Set(allTools().map((t) => t.name));
    for (const n of ['get_film_offerings', 'quote_film_order', 'order_gang_sheet', 'list_film_orders',
      'get_film_order', 'list_film_prices', 'set_film_price', 'delete_film_price']) {
      expect(names.has(n), n).toBe(true);
    }
  });

  it('the order tool is advertised as able to change data and says it spends money', () => {
    expect(orderGangSheet.annotations?.readOnlyHint).toBe(false);
    expect(orderGangSheet.description).toMatch(/SPENDS MONEY/);
    expect(orderGangSheet.description).toMatch(/after the merchant says yes/);
    expect(quoteFilmOrder.annotations?.readOnlyHint).toBe(true);
  });
});

describe('quote_film_order', () => {
  it('posts items + ship and shapes the quote', async () => {
    const { api, calls } = apiSequence([quote]);
    const res = (await quoteFilmOrder.handler({ items, ship, workspace: 'ws1' } as any, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/orders/film/quote');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ items, ship });
    expect(res).toMatchObject({ orderable: true, total_cents: 3800, turnaround_days: 3 });
    expect(res.findings[0].code).toBe('billed_minimum');
  });
});

describe('order_gang_sheet', () => {
  it('refuses without the merchant\'s explicit OK and calls nothing', async () => {
    const { api, calls } = apiSequence([]);
    await expect(orderGangSheet.handler({ items, ship, merchant_confirmed: false } as any, fakeContext(api)))
      .rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls.length).toBe(0);
  });

  it('places the order with the idempotency key and never sends merchant_confirmed', async () => {
    const { api, calls } = apiSequence([{ uuid: 'o1', order_kind: 'film', status: 'pending', total_cents: 3800 }]);
    const res = (await orderGangSheet.handler(
      { items, ship, merchant_confirmed: true, client_reference: 'ref-1' } as any, fakeContext(api),
    )) as any;
    const body = JSON.parse(String(calls[0]?.init?.body));
    expect(calls[0]?.url).toMatch(/\/orders\/film(\?|$)/);
    expect(body).toEqual({ items, ship, client_reference: 'ref-1' });
    expect(res).toMatchObject({ placed: true, order: { uuid: 'o1' } });
  });

  it('a 409 returns needs_confirmation with the re-quoted findings, not an error', async () => {
    const warn = { ...quote, findings: [{ code: 'long_turnaround', severity: 'warning', message: '9 days.' }] };
    const { api, calls } = apiResponses([
      jsonResponse(409, { error: 'confirmation_required', message: 'Warnings.', findings: warn.findings, quote: warn }),
      jsonResponse(200, warn),
    ]);
    const res = (await orderGangSheet.handler({ items, ship, merchant_confirmed: true, client_reference: 'r' } as any,
      fakeContext(api))) as any;
    expect(res).toMatchObject({ placed: false, needs_confirmation: true, refused: false });
    expect(res.findings[0].code).toBe('long_turnaround');
    // The re-quote carries no ordering fields.
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ items, ship });
  });

  it('a 422 returns refused with the findings', async () => {
    const bad = { ...quote, orderable: false, findings: [{ code: 'sheet_not_exported', severity: 'error', item_ref: 'gs1' }] };
    const { api } = apiResponses([
      jsonResponse(422, { error: 'film_order_refused', message: 'Refused.', findings: bad.findings }),
      jsonResponse(200, bad),
    ]);
    const res = (await orderGangSheet.handler({ items, ship, merchant_confirmed: true } as any, fakeContext(api))) as any;
    expect(res).toMatchObject({ placed: false, refused: true });
    expect(res.findings[0].item_ref).toBe('gs1');
  });
});

describe('reads and shop prices', () => {
  it('offerings, list and get hit the documented paths', async () => {
    const { api, calls } = apiSequence([{ offerings: [] }, { orders: [{ uuid: 'o1' }], total: 1 }, { uuid: 'o1' }]);
    const ctx = fakeContext(api);
    await getFilmOfferings.handler({} as any, ctx);
    const list = (await listFilmOrders.handler({ limit: 5 } as any, ctx)) as any;
    await getFilmOrder.handler({ order_uuid: 'o1' } as any, ctx);
    expect(calls[0]?.url).toContain('/orders/film/offerings');
    expect(calls[1]?.url).toContain('/orders/film?limit=5');
    expect(calls[2]?.url).toContain('/orders/film/o1');
    expect(list.total).toBe(1);
  });

  it('set_film_price adds with POST, edits with PATCH (never sending kind), deletes with DELETE', async () => {
    const { api, calls } = apiSequence([{ film_price: {} }, { film_price: {} }, { deleted: true }, { film_prices: [] }]);
    const ctx = fakeContext(api);
    await setFilmPrice.handler({ kind: 'sheet', width_in: 22, length_in: 24, price_cents: 1500 } as any, ctx);
    await setFilmPrice.handler({ film_price_uuid: 'fp1', kind: 'linear', price_cents: 1400 } as any, ctx);
    await deleteFilmPrice.handler({ film_price_uuid: 'fp1' } as any, ctx);
    await listFilmPrices.handler({} as any, ctx);
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[1]?.init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({ price_cents: 1400 });
    expect(calls[2]?.init?.method).toBe('DELETE');
    expect(calls[3]?.url).toContain('/partner/film-prices');
  });

  it('a new price without the required fields is refused before any call', async () => {
    const { api, calls } = apiSequence([]);
    await expect(setFilmPrice.handler({ kind: 'sheet' } as any, fakeContext(api))).rejects.toMatchObject({ code: 'invalid_input' });
    expect(calls.length).toBe(0);
  });
});
