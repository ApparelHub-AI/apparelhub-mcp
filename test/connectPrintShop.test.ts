import { describe, it, expect } from 'vitest';
import { connectPrintShop, setupTools } from '../src/tools/setup.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence } from './helpers/fakeFetch.js';

// Platform ai#1664: a print shop's client had no MCP tool to attach the shop to a
// store (connect_fulfillment_provider wants a token the shop does not have).
// Generic placeholder values only (Rule 13).

const SHOP = 'Acme Print Co';
const STORE = 'store-1';
const SHOP_PROVIDER = 'shop-provider-1';
const OTHER = 'other-provider-1';
const linked = { role: 'client', partner: { display_name: 'Acme Legal Name', brand: { display_name: SHOP } } };
const providers = { providers: [{ uuid: OTHER, name: 'Printful' }, { uuid: SHOP_PROVIDER, name: SHOP }] };

describe('connect_print_shop', () => {
  it('is registered as a setup tool', () => {
    expect(setupTools).toContain(connectPrintShop);
  });

  it("attaches the shop's provider (found by the shop's brand name) to the store", async () => {
    const { api, calls } = apiSequence([linked, providers, { message: 'ok' }]);
    const res = (await connectPrintShop.handler({ store_uuid: STORE }, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/me');
    expect(calls[1]?.url).toContain('/merchandise/providers');
    expect(calls[2]?.url).toContain(`/store/create/merchandise_provider/${SHOP_PROVIDER}`);
    expect(calls[2]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({ store_uuid: STORE });
    expect(res).toMatchObject({ connected: true, store_uuid: STORE, provider_uuid: SHOP_PROVIDER,
      provider_name: SHOP });
    expect(res.view_url).toContain(STORE);
  });

  it('falls back to the single allowed provider when the name does not match', async () => {
    const me = { ...linked, allowed_provider_uuids: [SHOP_PROVIDER] };
    const { api, calls } = apiSequence([me, { providers: [{ uuid: SHOP_PROVIDER, name: 'Your print shop' }] }, {}]);
    const res = (await connectPrintShop.handler({ store_uuid: STORE }, fakeContext(api))) as any;
    expect(res.provider_uuid).toBe(SHOP_PROVIDER);
    expect(calls[2]?.url).toContain(SHOP_PROVIDER);
  });

  it('refuses for an account with no print shop and connects nothing', async () => {
    const { api, calls } = apiSequence([{ role: 'none' }]);
    await expect(connectPrintShop.handler({ store_uuid: STORE }, fakeContext(api))).rejects.toMatchObject({
      code: 'not_a_print_shop_client',
    });
    expect(calls).toHaveLength(1);
  });

  it('refuses when the shop provider cannot be identified, never guessing another provider', async () => {
    const { api, calls } = apiSequence([linked, { providers: [{ uuid: OTHER, name: 'Printful' }] }]);
    await expect(connectPrintShop.handler({ store_uuid: STORE }, fakeContext(api))).rejects.toMatchObject({
      code: 'print_shop_provider_not_found',
    });
    expect(calls).toHaveLength(2);
  });
});
