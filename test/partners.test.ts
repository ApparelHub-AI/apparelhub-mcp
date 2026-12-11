import { describe, it, expect } from 'vitest';
import { printShopLink, printShopConsole, refreshProductMockups, partnerTools } from '../src/tools/partners.js';
import { allTools } from '../src/tools/index.js';
import { fakeContext } from './helpers/ctx.js';
import { apiRecording, apiSequence } from './helpers/fakeFetch.js';

// Generic placeholders only (public repo, Rule 13): p1 = partner uuid,
// i1 = invite uuid, w1 = workspace uuid, "Acme Prints" = a shop name.

describe('print_shop_link', () => {
  it('status reads both the role and the link, in the chosen workspace', async () => {
    const { api, calls } = apiSequence([
      { role: 'client', partner: { uuid: 'p1', display_name: 'Acme Prints' } },
      { link: { uuid: 'l1', status: 'active' } },
    ]);
    const res = (await printShopLink.handler({ action: 'status', workspace: 'w1' }, fakeContext(api))) as any;
    const urls = calls.map((c) => c.url);
    expect(urls.some((u) => u.includes('/partner/me') && u.includes('workspace=w1'))).toBe(true);
    expect(urls.some((u) => u.includes('/partner/link') && u.includes('workspace=w1'))).toBe(true);
    expect(res.me).toMatchObject({ role: 'client' });
  });

  it('join_info is a GET on the encoded code', async () => {
    const { api, calls } = apiRecording({ partner: { uuid: 'p1', display_name: 'Acme Prints', brand: null } });
    await printShopLink.handler({ action: 'join_info', code: 'ab/c?d' }, fakeContext(api));
    expect(calls[0]!.init?.method ?? 'GET').toBe('GET');
    expect(calls[0]!.url).toContain('/partner/join/ab%2Fc%3Fd');
  });

  it('accept POSTs the code and only sends via_signup when true', async () => {
    const { api, calls } = apiSequence([{ link: { uuid: 'l1' } }, { link: { uuid: 'l1' } }]);
    await printShopLink.handler({ action: 'accept', code: 'C0DE' }, fakeContext(api));
    expect(calls[0]!.init?.method).toBe('POST');
    expect(calls[0]!.url).toContain('/partner/link/accept');
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ code: 'C0DE' });
    await printShopLink.handler({ action: 'accept', code: 'C0DE', via_signup: true }, fakeContext(api));
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({ code: 'C0DE', via_signup: true });
  });

  it('accept and join_info refuse to run without a code', async () => {
    const { api, calls } = apiRecording({});
    await expect(printShopLink.handler({ action: 'accept' }, fakeContext(api))).rejects.toThrow(/code is required/);
    await expect(printShopLink.handler({ action: 'join_info' }, fakeContext(api))).rejects.toThrow(/code is required/);
    expect(calls).toHaveLength(0);
  });

  it('leave POSTs to unlink with the reason', async () => {
    const { api, calls } = apiRecording({ link: { status: 'unlinked' } });
    await printShopLink.handler({ action: 'leave', reason: 'moving on' }, fakeContext(api));
    expect(calls[0]!.url).toContain('/partner/link/unlink');
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ reason: 'moving on' });
  });
});

describe('print_shop_console', () => {
  it('clients passes the status filter and workspace', async () => {
    const { api, calls } = apiRecording({ clients: [] });
    await printShopConsole.handler({ action: 'clients', status: 'active', workspace: 'w1' }, fakeContext(api));
    expect(calls[0]!.url).toContain('/partner/clients');
    expect(calls[0]!.url).toContain('status=active');
    expect(calls[0]!.url).toContain('workspace=w1');
  });

  it('create_invite sends only the fields given, and keeps an explicit null expiry', async () => {
    const { api, calls } = apiRecording({ invite: { uuid: 'i1', code: 'C0DE' } });
    await printShopConsole.handler({ action: 'create_invite', label: 'Fair', expires_in_days: null }, fakeContext(api));
    expect(calls[0]!.init?.method).toBe('POST');
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ label: 'Fair', expires_in_days: null });
  });

  it('revoke_invite targets the invite and needs its uuid', async () => {
    const { api, calls } = apiRecording({ invite: { uuid: 'i1', state: 'revoked' } });
    await printShopConsole.handler({ action: 'revoke_invite', invite_uuid: 'i1' }, fakeContext(api));
    expect(calls[0]!.url).toContain('/partner/invites/i1/revoke');
    await expect(printShopConsole.handler({ action: 'revoke_invite' }, fakeContext(api))).rejects.toThrow(
      /invite_uuid is required/,
    );
  });

  it('overview and invites are GETs', async () => {
    const { api, calls } = apiSequence([{ partner: { uuid: 'p1' } }, { invites: [] }]);
    await printShopConsole.handler({ action: 'overview' }, fakeContext(api));
    await printShopConsole.handler({ action: 'invites' }, fakeContext(api));
    expect(calls.map((c) => c.url)).toEqual([
      expect.stringContaining('/partner/console'),
      expect.stringContaining('/partner/invites'),
    ]);
  });
});

describe('print_shop_console money views', () => {
  it('terms, statements and one statement are GETs in the chosen workspace', async () => {
    const { api, calls } = apiSequence([{ in_force: null }, { statements: [] }, { statement: { uuid: 's/1' } }]);
    await printShopConsole.handler({ action: 'terms', workspace: 'w1' }, fakeContext(api));
    await printShopConsole.handler({ action: 'statements', workspace: 'w1' }, fakeContext(api));
    await printShopConsole.handler({ action: 'statement', statement_uuid: 's/1', workspace: 'w1' }, fakeContext(api));
    expect(calls.map((c) => c.init?.method ?? 'GET')).toEqual(['GET', 'GET', 'GET']);
    expect(calls[0]!.url).toContain('/partner/terms');
    expect(calls[1]!.url).toContain('/partner/statements');
    expect(calls[2]!.url).toContain('/partner/statements/s%2F1');
    expect(calls.every((c) => c.url.includes('workspace=w1'))).toBe(true);
  });

  it('statement refuses to run without an id', async () => {
    const { api, calls } = apiRecording({});
    await expect(printShopConsole.handler({ action: 'statement' }, fakeContext(api))).rejects.toThrow(/statement_uuid is required/);
    expect(calls).toHaveLength(0);
  });
});

describe('refresh_product_mockups', () => {
  it('list asks only for products with an update waiting', async () => {
    const { api, calls } = apiRecording([{ uuid: 'pr1', mockup_update_available: { blank_uuid: 'b1' } }]);
    const res = (await refreshProductMockups.handler({ action: 'list', workspace: 'w1' }, fakeContext(api))) as any;
    expect(calls[0]!.url).toContain('mockup_update=available');
    expect(calls[0]!.url).toContain('workspace=w1');
    expect(res.products).toHaveLength(1);
  });

  it('start sends the products; apply never asks for a sync unless told', async () => {
    const { api, calls } = apiSequence([{ jobs: [], errors: [] }, { applied: [], errors: [] }]);
    await refreshProductMockups.handler({ action: 'start', product_uuids: ['pr1'] }, fakeContext(api));
    expect(calls[0]!.url).toContain('/partner/products/refresh-mockups');
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ product_uuids: ['pr1'] });
    await refreshProductMockups.handler(
      { action: 'apply', items: [{ product_uuid: 'pr1', job_uuid: 'j1' }] },
      fakeContext(api),
    );
    expect(calls[1]!.url).toContain('/partner/products/refresh-mockups/apply');
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({
      items: [{ product_uuid: 'pr1', job_uuid: 'j1' }],
      resync_channels: false,
    });
  });

  it('dismiss posts the blank for that product; missing inputs refuse before any call', async () => {
    const { api, calls } = apiRecording({ dismissed: true });
    await refreshProductMockups.handler({ action: 'dismiss', product_uuid: 'pr/1', blank_uuid: 'b1' }, fakeContext(api));
    expect(calls[0]!.url).toContain('/partner/products/pr%2F1/mockup-update/dismiss');
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ blank_uuid: 'b1' });
    for (const action of ['start', 'apply', 'dismiss'] as const) {
      await expect(refreshProductMockups.handler({ action }, fakeContext(api))).rejects.toThrow(/is required/);
    }
    expect(calls).toHaveLength(1);
  });
});

describe('surface', () => {
  it('the partner tools are registered', () => {
    expect(partnerTools.map((t) => t.name)).toEqual(['print_shop_link', 'print_shop_console', 'refresh_product_mockups']);
    const names = new Set(allTools().map((t) => t.name));
    expect(['print_shop_link', 'print_shop_console', 'refresh_product_mockups'].every((n) => names.has(n))).toBe(true);
  });
});
