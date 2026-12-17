import { describe, it, expect } from 'vitest';
import { findGarments, getGarmentDetails } from '../src/tools/catalog.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence } from './helpers/fakeFetch.js';

// Platform ai#1588: a print shop's blank says so, with the exact print_method values
// create_product / update_product accept. Generic placeholder values only (Rule 13).

describe('print shop fields (platform ai#1588)', () => {
  it('find_garments passes partner_shop + print_methods through for a print shop blank only', async () => {
    const { api } = apiSequence([
      {
        results: [
          { provider: 'Acme Print Co', product_ref_id: 's1', name: 'Tee', partner_shop: true,
            print_methods: ['dtg', 'screen'] },
          { provider: 'Printful', product_ref_id: '71', name: 'Tee', partner_shop: false, print_methods: null },
        ],
      },
    ]);
    const res = (await findGarments.handler({}, fakeContext(api))) as any;
    expect(res.results[0]).toMatchObject({ partner_shop: true, print_methods: ['dtg', 'screen'] });
    expect('partner_shop' in res.results[1]).toBe(false);
    expect('print_methods' in res.results[1]).toBe(false);
  });

  it('get_garment_details passes them through', async () => {
    const { api } = apiSequence([
      { providers: [{ uuid: 'prov-1', name: 'Acme Print Co' }] },
      { name: 'Tee', partner_shop: true, print_methods: ['embroidery'], variants: [] },
    ]);
    const res = (await getGarmentDetails.handler({ provider: 'Acme Print Co', product_ref_id: 's1' } as any,
      fakeContext(api))) as any;
    expect(res.garment).toMatchObject({ partner_shop: true, print_methods: ['embroidery'] });
  });
});
