import { describe, it, expect } from 'vitest';
import {
  listProductionJobs,
  getProductionJob,
  updateProductionJob,
  shipProductionJobs,
} from '../src/tools/production.js';
import { getProduct } from '../src/tools/read.js';
import { syncToChannel } from '../src/tools/product.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence } from './helpers/fakeFetch.js';

// A print shop's own agent works its production queue. Placeholder values only.

const job = (over: Record<string, unknown> = {}) => ({
  uuid: 'j1',
  job_kind: 'garment',
  state: 'new',
  order_ref: 'ORD-1',
  quantity: 2,
  snapshot: { style_name: 'Tee', color: 'Black', size: 'M' },
  placements: ['front'],
  allowed_actions: ['accept', 'problem', 'cancel'],
  ...over,
});

describe('list_production_jobs', () => {
  it('filters by state and never carries the ship-to or print files', async () => {
    const { api, calls } = apiSequence([
      { jobs: [job({ recipient: { name: 'Pat Example' }, print_files: { front: { url: 'https://signed.example/x' } } })], total: 1 },
    ]);
    const res = (await listProductionJobs.handler({ states: ['new', 'accepted'] } as any, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/jobs?');
    expect(calls[0]?.url).toContain('state=new%2Caccepted');
    expect(res.total).toBe(1);
    expect(res.jobs[0]).toMatchObject({ job_uuid: 'j1', job_kind: 'garment', state: 'new', quantity: 2,
      allowed_actions: ['accept', 'problem', 'cancel'] });
    expect(res.jobs[0].recipient).toBeUndefined();
    expect(res.jobs[0].print_files).toBeUndefined();
  });
});

describe('get_production_job', () => {
  it('returns the ship-to and the signed print-file links exactly as given', async () => {
    const files = { front: { url: 'https://signed.example/front?X-Amz-Expires=604800' } };
    const { api, calls } = apiSequence([{ job: job({ recipient: { name: 'Pat Example', city: 'Plano' }, print_files: files }) }]);
    const res = (await getProductionJob.handler({ job_uuid: 'j1' } as any, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/jobs/j1');
    expect(res.job.recipient).toEqual({ name: 'Pat Example', city: 'Plano' });
    expect(res.job.print_files).toEqual(files);
  });
});

describe('update_production_job', () => {
  it('posts the transition', async () => {
    const { api, calls } = apiSequence([{ jobs: [job({ state: 'accepted', allowed_actions: ['start'] })] }]);
    const res = (await updateProductionJob.handler({ job_uuid: 'j1', action: 'accept' } as any, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/jobs/j1/transition');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ action: 'accept' });
    expect(res.jobs[0].state).toBe('accepted');
  });

  it('refuses problem / cancel without a reason, before calling the platform', async () => {
    for (const action of ['problem', 'cancel']) {
      const { api, calls } = apiSequence([]);
      await expect(updateProductionJob.handler({ job_uuid: 'j1', action } as any, fakeContext(api))).rejects.toMatchObject({
        code: 'bad_request',
      });
      expect(calls).toHaveLength(0);
    }
  });

  it('passes a problem code only with a problem', async () => {
    const { api, calls } = apiSequence([{ jobs: [job({ state: 'problem' })] }]);
    await updateProductionJob.handler(
      { job_uuid: 'j1', action: 'problem', reason: 'Out of black in M', problem_code: 'out_of_stock' } as any,
      fakeContext(api),
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      action: 'problem', reason: 'Out of black in M', problem_code: 'out_of_stock',
    });
  });

  it('cannot ship (shipping has its own tool)', () => {
    const parsed = updateProductionJob.inputSchema.safeParse({ job_uuid: 'j1', action: 'ship' });
    expect(parsed.success).toBe(false);
  });
});

describe('ship_production_jobs', () => {
  it('ships the jobs in one parcel', async () => {
    const { api, calls } = apiSequence([
      { job: job({ uuid: 'j1', state: 'printed' }) },
      { job: job({ uuid: 'j2', state: 'printed' }) },
      { jobs: [job({ uuid: 'j1', state: 'shipped' }), job({ uuid: 'j2', state: 'shipped' })] },
    ]);
    const res = (await shipProductionJobs.handler(
      { job_uuids: ['j1', 'j2'], tracking_number: '1Z999', carrier: 'UPS' } as any,
      fakeContext(api),
    )) as any;
    expect(calls[2]?.url).toContain('/partner/jobs/ship');
    expect(JSON.parse(String(calls[2]?.init?.body))).toEqual({
      job_uuids: ['j1', 'j2'], tracking_number: '1Z999', carrier: 'UPS',
    });
    expect(res.shipped).toHaveLength(2);
    expect(res.already_shipped).toEqual([]);
  });

  it('is idempotent per tracking number: a retry ships nothing again', async () => {
    const { api, calls } = apiSequence([
      { job: job({ uuid: 'j1', state: 'shipped', tracking_number: '1Z999' }) },
    ]);
    const res = (await shipProductionJobs.handler(
      { job_uuids: ['j1'], tracking_number: '1Z999' } as any,
      fakeContext(api),
    )) as any;
    expect(calls).toHaveLength(1); // only the read, no second ship
    expect(res).toEqual({ shipped: [], already_shipped: ['j1'], tracking_number: '1Z999' });
  });

  it('ships only what is left when part of the parcel already went', async () => {
    const { api, calls } = apiSequence([
      { job: job({ uuid: 'j1', state: 'shipped', tracking_number: '1Z999' }) },
      { job: job({ uuid: 'j2', state: 'printed' }) },
      { jobs: [job({ uuid: 'j2', state: 'shipped' })] },
    ]);
    const res = (await shipProductionJobs.handler(
      { job_uuids: ['j1', 'j2'], tracking_number: '1Z999' } as any,
      fakeContext(api),
    )) as any;
    expect(JSON.parse(String(calls[2]?.init?.body)).job_uuids).toEqual(['j2']);
    expect(res.already_shipped).toEqual(['j1']);
  });

  it('refuses a job already shipped with a DIFFERENT tracking number', async () => {
    const { api, calls } = apiSequence([
      { job: job({ uuid: 'j1', state: 'shipped', tracking_number: 'OTHER' }) },
    ]);
    await expect(
      shipProductionJobs.handler({ job_uuids: ['j1'], tracking_number: '1Z999' } as any, fakeContext(api)),
    ).rejects.toMatchObject({ code: 'already_shipped_differently' });
    expect(calls).toHaveLength(1);
  });

  it('takes https tracking links only', () => {
    const bad = shipProductionJobs.inputSchema.safeParse({
      job_uuids: ['j1'], tracking_number: '1Z', tracking_url: 'http://carrier.example/t',
    });
    expect(bad.success).toBe(false);
  });
});

describe('get_product', () => {
  it("passes a print shop product's fulfillment constraints through", async () => {
    const fc = { provider_name: 'Acme Print Co', pickup_only: false, ships_to: ['US-TX'], turnaround_days: 5,
      notes: [{ code: 'ships_to_limited', severity: 'info', message: 'Acme Print Co ships to US-TX only.' }] };
    const { api, calls } = apiSequence([{ uuid: 'p1', name: 'Tee', variants: [{ name: 'Black M', color: 'Black', size: 'M', price: 25 }],
      fulfillment_constraints: fc }]);
    const res = (await getProduct.handler({ product_uuid: 'p1' } as any, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/product/p1');
    expect(res.product.fulfillment_constraints).toEqual(fc);
    expect(res.product.variants).toEqual([{ name: 'Black M', color: 'Black', size: 'M', price: 25 }]);
  });

  it('returns each variant_uuid, the id create_order takes', async () => {
    const { api } = apiSequence([{ uuid: 'p3', name: 'Tee',
      variants: [{ uuid: 'var-1', name: 'Black', color: 'Black', size: 'M', price: 29.99 }] }]);
    const res = (await getProduct.handler({ product_uuid: 'p3' } as any, fakeContext(api))) as any;
    expect(res.product.variants).toEqual([
      { variant_uuid: 'var-1', name: 'Black', color: 'Black', size: 'M', price: 29.99 },
    ]);
  });

  it('has no constraints block for other products', async () => {
    const { api } = apiSequence([{ uuid: 'p2', name: 'Mug', variants: [] }]);
    const res = (await getProduct.handler({ product_uuid: 'p2' } as any, fakeContext(api))) as any;
    expect(res.product.fulfillment_constraints).toBeUndefined();
  });
});

describe('sync_to_channel fulfillment warnings', () => {
  it('passes the listing fulfillment warnings through', async () => {
    const w = { code: 'pickup_only', severity: 'info', provider_name: 'Acme Print Co', message: 'Pickup only.' };
    const { api } = apiSequence([{ listing_url: 'https://shop.example/p', sync_details: { fulfillment_warnings: [w] } }]);
    const res = (await syncToChannel.handler(
      { product_uuid: 'p1', store_uuid: 's1', integration_uuid: 'i1' } as any,
      fakeContext(api),
    )) as any;
    expect(res.fulfillment_warnings).toEqual([w]);
  });

  it('has no key when there is nothing to say', async () => {
    const { api } = apiSequence([{ listing_url: 'https://shop.example/p', sync_details: {} }]);
    const res = (await syncToChannel.handler(
      { product_uuid: 'p1', store_uuid: 's1', integration_uuid: 'i1' } as any,
      fakeContext(api),
    )) as any;
    expect(res.fulfillment_warnings).toBeUndefined();
  });
});
