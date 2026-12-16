import { describe, it, expect } from 'vitest';
import { updatePrintShopSettings } from '../src/tools/setup.js';
import { fakeContext } from './helpers/ctx.js';
import { apiSequence } from './helpers/fakeFetch.js';

// Platform ai#1718: the print shop edits its own settings. Placeholder values only (Rule 13).

describe('update_print_shop_settings', () => {
  it('PATCHes only the fields given and reports a pending production email', async () => {
    const { api, calls } = apiSequence([
      { role: 'shop', changed: ['turnaround_days'], production_email_pending: 'jobs@shop.example' },
    ]);
    const res = (await updatePrintShopSettings.handler(
      { turnaround_days: 3, production_email: 'jobs@shop.example' } as any,
      fakeContext(api),
    )) as any;
    expect(calls[0]?.url).toContain('/partner/me');
    expect(calls[0]?.init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      turnaround_days: 3,
      production_email: 'jobs@shop.example',
    });
    expect(res).toEqual({ changed: ['turnaround_days'], production_email_pending: 'jobs@shop.example' });
  });

  it('refuses an empty change without calling the platform', async () => {
    const { api, calls } = apiSequence([]);
    await expect(updatePrintShopSettings.handler({} as any, fakeContext(api))).rejects.toMatchObject({
      code: 'bad_request',
    });
    expect(calls).toHaveLength(0);
  });
});
