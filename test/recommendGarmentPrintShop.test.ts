import { describe, it, expect } from 'vitest';
import { recommendGarmentTool } from '../src/tools/catalog.js';
import { ApiClient } from '../src/http/client.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence, jsonResponse, noSleep, queueFetch } from './helpers/fakeFetch.js';

// Platform ai#1684: recommend_garment was a static table, so a print shop's
// linked client's agent was steered to Printful/Printify picks instead of the
// garments its shop actually prints. Generic placeholder values only (Rule 13).

const SHOP = 'Acme Print Co';
const linked = { role: 'client', partner: { display_name: SHOP, brand: { display_name: SHOP } } };

describe('recommend_garment for a print shop client', () => {
  it("recommends from the shop's own catalog, a tee first", async () => {
    const { api, calls } = apiSequence([
      linked,
      {
        results: [
          { provider: SHOP, product_ref_id: 'style-hoodie', name: 'Heavyweight Hoodie', brand: 'Example Co',
            decoration_method: ['dtg'] },
          { provider: SHOP, product_ref_id: 'style-tee', name: 'Unisex Jersey Tee', brand: 'Example Co',
            decoration_method: ['dtg', 'screen'] },
        ],
      },
    ]);
    const res = (await recommendGarmentTool.handler({}, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/me');
    expect(calls[1]?.url).toContain('/merchandise/find-garments');
    expect(new URL(calls[1]!.url).searchParams.get('providers')).toBe(SHOP);
    expect(res.print_shop).toBe(SHOP);
    expect(res.recommendation).toMatchObject({ provider: SHOP, product_ref_id: 'style-tee' });
    expect(res.alternatives.map((a: any) => a.product_ref_id)).toEqual(['style-hoodie']);
    expect(JSON.stringify(res)).not.toMatch(/Printful|Printify|Comfort Colors/);
  });

  it('never falls back to a generic supplier when the shop has no garments', async () => {
    const { api } = apiSequence([linked, { results: [] }]);
    const res = (await recommendGarmentTool.handler({}, fakeContext(api))) as any;
    expect(res.recommendation).toBeNull();
    expect(res.rationale).toContain(SHOP);
    expect(JSON.stringify(res)).not.toMatch(/Printful|Printify|Comfort Colors|Bella/);
  });

  it('the shop itself also gets its own catalog', async () => {
    const { api } = apiSequence([
      { role: 'shop', partner: { display_name: SHOP, brand: { display_name: SHOP } } },
      { results: [{ provider: SHOP, product_ref_id: 's1', name: 'Tee', brand: 'Example Co' }] },
    ]);
    const res = (await recommendGarmentTool.handler({}, fakeContext(api))) as any;
    expect(res.recommendation.product_ref_id).toBe('s1');
  });
});

describe('recommend_garment for everyone else is unchanged', () => {
  it('an unlinked account gets the static guide', async () => {
    const { api, calls } = apiSequence([{ role: 'none', partner: null }]);
    const res = (await recommendGarmentTool.handler({ target_audience: 'premium' }, fakeContext(api))) as any;
    expect(calls).toHaveLength(1);
    expect(res.recommendation.brand).toBe('Comfort Colors');
  });

  it('a failed partner lookup falls back to the static guide, never an error', async () => {
    const { fetchImpl } = queueFetch([jsonResponse(404, { message: 'not found' })]);
    const api = new ApiClient({ apiKey: 'k', baseUrl: 'https://api.example.test/agents/v1', userAgent: 't',
                                fetchImpl, sleepImpl: noSleep });
    const res = (await recommendGarmentTool.handler({}, fakeContext(api))) as any;
    expect(res.recommendation.brand).toBeTruthy();
  });
});
