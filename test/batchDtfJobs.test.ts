import { describe, it, expect } from 'vitest';
import { batchDtfJobs, productionTools } from '../src/tools/production.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence } from './helpers/fakeFetch.js';

// A print shop's agent batches its accepted DTF jobs onto gang sheets.
// Generic placeholder values only.

const row = { index: 1, job_uuid: 'job-1', order_ref: 'order-1', placement: 'front', copy: 1, item: 'Tee',
  x_in: 0, y_in: 0, w_in: 12, h_in: 16, rotated: false };
const sheet = { uuid: 'sheet-1', length_in: 16.25, utilization_pct: 53.7, index: [row],
  export: { state: 'done', url: 'https://signed.example/print.png' }, preview: { url: 'https://signed.example/p.png' },
  placements: [{ print_file_key: 'u/1.png' }] };
const batch = { batch_uuid: 'batch-1', state: 'open', jobs: ['job-1'], sheets: [sheet] };

describe('batch_dtf_jobs', () => {
  it('is a production tool and marked destructive', () => {
    expect(productionTools).toContain(batchDtfJobs);
    expect(batchDtfJobs.annotations?.destructiveHint).toBe(true);
  });

  it('preview is a dry run and returns the numbered index', async () => {
    const { api, calls } = apiSequence([{ dry_run: true, jobs: ['job-1'], film: { width_in: 22 },
      sheets: [{ length_in: 16.25, utilization_pct: 53.7, index: [row] }] }]);
    const res = (await batchDtfJobs.handler({ action: 'preview' }, fakeContext(api))) as any;
    expect(calls[0]?.url).toContain('/partner/dtf-batches');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ dry_run: true });
    expect(res.preview).toBe(true);
    expect(res.sheets[0].index[0]).toEqual({ index: 1, job_uuid: 'job-1', order_ref: 'order-1', placement: 'front',
      copy: 1, item: 'Tee' });
  });

  it('batch sends only the chosen jobs and returns the batch with its links, never storage keys', async () => {
    const { api, calls } = apiSequence([{ batch }]);
    const res = (await batchDtfJobs.handler({ action: 'batch', job_uuids: ['job-1'] }, fakeContext(api))) as any;
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ dry_run: false, job_uuids: ['job-1'] });
    expect(res.batch.batch_uuid).toBe('batch-1');
    expect(res.batch.sheets[0].print_file_url).toBe('https://signed.example/print.png');
    expect(res.batch.sheets[0].preview_url).toBe('https://signed.example/p.png');
    expect(res.batch.sheets[0].export_state).toBe('done');
    expect(JSON.stringify(res)).not.toContain('u/1.png');
  });

  it('get / unbatch / mark_printed / export address the batch, and need batch_uuid', async () => {
    for (const action of ['get', 'unbatch', 'mark_printed', 'export'] as const) {
      await expect(batchDtfJobs.handler({ action }, fakeContext(apiSequence([]).api))).rejects.toMatchObject({
        code: 'bad_request',
      });
    }
    const { api, calls } = apiSequence([{ batch }, { unbatched: true, jobs_returned: ['job-1'] },
      { batch: { ...batch, state: 'printed' } }, { batch_uuid: 'batch-1', exports: [{ sheet_uuid: 'sheet-1' }] }]);
    const ctx = fakeContext(api);
    await batchDtfJobs.handler({ action: 'get', batch_uuid: 'batch-1' }, ctx);
    const un = (await batchDtfJobs.handler({ action: 'unbatch', batch_uuid: 'batch-1' }, ctx)) as any;
    const pr = (await batchDtfJobs.handler({ action: 'mark_printed', batch_uuid: 'batch-1' }, ctx)) as any;
    await batchDtfJobs.handler({ action: 'export', batch_uuid: 'batch-1', confirm_warnings: true }, ctx);
    expect(calls.map((c) => c.url.split('/agents/v1/')[1] ?? c.url)).toEqual([
      expect.stringContaining('partner/dtf-batches/batch-1'),
      expect.stringContaining('partner/dtf-batches/batch-1/unbatch'),
      expect.stringContaining('partner/dtf-batches/batch-1/printed'),
      expect.stringContaining('partner/dtf-batches/batch-1/export'),
    ]);
    expect(un).toEqual({ unbatched: true, jobs_returned: ['job-1'] });
    expect(pr.batch.state).toBe('printed');
    expect(JSON.parse(String(calls[3]?.init?.body))).toEqual({ confirm_warnings: true });
  });
});
