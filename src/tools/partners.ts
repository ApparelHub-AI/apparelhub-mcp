import { z } from 'zod';
import { defineTool, type ToolDef } from './registry.js';
import { isRecord } from '../util/shape.js';

// Print-shop partner program. A local print shop gets a partner account; its
// clients are separate ApparelHub accounts linked to the shop, and the shop
// produces their orders. Two tools, by side:
//
//   print_shop_link     the CLIENT side: see the link, look up an invite code,
//                       link this account to a shop, or leave it.
//   print_shop_console  the SHOP side: the shop's profile, its linked clients
//                       (aggregates only), and its invite links.
//
// Platform contract (api/partner.py, agent twins under /agents/v1/partner/*):
//   - Both act on the ACTIVE account: pass `workspace` to act inside a specific
//     workspace (a member of the shop account works the console that way).
//   - Linking or leaving needs an account owner or admin. One shop per account:
//     409 already_linked / linked_elsewhere; 409 own_shop for the shop itself.
//   - Any unusable invite code (unknown, revoked, expired, used up, shop not
//     live) is the same 404 invite_unavailable.
//   - The console needs a role that grants the capability: partner.clients.read
//     for overview/clients, partner.invites.manage for invites. 404 not_a_partner
//     when the active account isn't a shop.

const enc = encodeURIComponent;

const WORKSPACE = z
  .string()
  .min(1)
  .optional()
  .describe('Workspace uuid to act in (from list_my_workspaces). Omit for your default workspace.');

function rec(raw: unknown): Record<string, unknown> {
  return isRecord(raw) ? raw : { result: raw };
}

export const printShopLink = defineTool({
  name: 'print_shop_link',
  description:
    "Client side of the print-shop program. action=status shows whether this account is linked to a print shop (and whether you may leave). action=join_info shows which shop an invite code belongs to. action=accept links this account to that shop (account owner or admin; one shop per account; the account keeps its stores, products and billing). action=leave ends the link; orders already sent to the shop keep going until you change provider. Use print_shop_console instead if this account IS the shop.",
  inputSchema: z.object({
    action: z.enum(['status', 'join_info', 'accept', 'leave']),
    code: z.string().min(1).optional().describe('Invite code (join_info, accept). From the shop\'s join link /join/<code>.'),
    via_signup: z.boolean().optional().describe('accept: true when the account was just created through this invite.'),
    reason: z.string().max(255).optional().describe('leave: optional reason, kept for the record.'),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const workspace = input.workspace;
    switch (input.action) {
      case 'status': {
        const [me, link] = await Promise.all([
          ctx.api.get('partner/me', { workspace, signal: ctx.signal }),
          ctx.api.get('partner/link', { workspace, signal: ctx.signal }),
        ]);
        return { me: rec(me), ...rec(link) };
      }
      case 'join_info':
        if (!input.code) throw new Error('code is required for action=join_info');
        return rec(await ctx.api.get(`partner/join/${enc(input.code)}`, { signal: ctx.signal }));
      case 'accept':
        if (!input.code) throw new Error('code is required for action=accept');
        return rec(
          await ctx.api.post('partner/link/accept', {
            body: { code: input.code, ...(input.via_signup ? { via_signup: true } : {}) },
            workspace,
            signal: ctx.signal,
          }),
        );
      case 'leave':
        return rec(
          await ctx.api.post('partner/link/unlink', {
            body: input.reason ? { reason: input.reason } : {},
            workspace,
            signal: ctx.signal,
          }),
        );
    }
  },
});

export const printShopConsole = defineTool({
  name: 'print_shop_console',
  description:
    "Shop side of the print-shop program, for an account that IS a partner print shop. action=overview: profile, status and counts. action=clients: linked client accounts (name, plan, status, link dates only; never their stores or customers). action=invites / create_invite / revoke_invite: the shop's invite links (a code works only while the shop is live; the join page is /join/<code>). action=terms: the partner terms in force and their history (read-only; ApparelHub sets them). action=statements / statement: monthly statements (closed, approved, paid) and one statement's lines; the share is on subscription revenue only, never on print orders. Pass workspace when you're a member of the shop's account. Your role must allow the action (403 otherwise; terms and statements need a Director).",
  inputSchema: z.object({
    action: z.enum(['overview', 'clients', 'invites', 'create_invite', 'revoke_invite', 'terms', 'statements', 'statement']),
    status: z.enum(['active', 'unlinked']).optional().describe('clients: filter by link status.'),
    label: z.string().max(120).optional().describe('create_invite: a note for the shop, e.g. the event it was handed out at.'),
    max_uses: z.number().int().min(1).optional().describe('create_invite: stop after this many accounts link.'),
    expires_in_days: z
      .number()
      .int()
      .min(1)
      .max(3650)
      .nullable()
      .optional()
      .describe("create_invite: days until it expires. Omit for the shop's default; null for never."),
    invite_uuid: z.string().min(1).optional().describe('revoke_invite: the invite uuid (from action=invites).'),
    statement_uuid: z.string().min(1).optional().describe('statement: the statement uuid (from action=statements).'),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const workspace = input.workspace;
    switch (input.action) {
      case 'overview':
        return rec(await ctx.api.get('partner/console', { workspace, signal: ctx.signal }));
      case 'clients':
        return rec(
          await ctx.api.get('partner/clients', {
            query: input.status ? { status: input.status } : undefined,
            workspace,
            signal: ctx.signal,
          }),
        );
      case 'invites':
        return rec(await ctx.api.get('partner/invites', { workspace, signal: ctx.signal }));
      case 'create_invite': {
        const body: Record<string, unknown> = {};
        if (input.label !== undefined) body.label = input.label;
        if (input.max_uses !== undefined) body.max_uses = input.max_uses;
        if (input.expires_in_days !== undefined) body.expires_in_days = input.expires_in_days;
        return rec(await ctx.api.post('partner/invites', { body, workspace, signal: ctx.signal }));
      }
      case 'revoke_invite':
        if (!input.invite_uuid) throw new Error('invite_uuid is required for action=revoke_invite');
        return rec(
          await ctx.api.post(`partner/invites/${enc(input.invite_uuid)}/revoke`, { body: {}, workspace, signal: ctx.signal }),
        );
      case 'terms':
        return rec(await ctx.api.get('partner/terms', { workspace, signal: ctx.signal }));
      case 'statements':
        return rec(await ctx.api.get('partner/statements', { workspace, signal: ctx.signal }));
      case 'statement':
        if (!input.statement_uuid) throw new Error('statement_uuid is required for action=statement');
        return rec(await ctx.api.get(`partner/statements/${enc(input.statement_uuid)}`, { workspace, signal: ctx.signal }));
    }
  },
});

// After the shop approves a newer blank photo, the CLIENT decides whether to
// update its own products' mockups. Nothing changes in the client's account
// until it does, and storefront listings change only when it syncs.
//   - GET product?mockup_update=available lists products with an update waiting
//     (each carries mockup_update_available {blank_uuid, since, style, color}).
//   - start  POST partner/products/refresh-mockups {product_uuids <= 50}
//   - apply  POST partner/products/refresh-mockups/apply {items, resync_channels}
//            409 job_not_ready while rendering (wait, then apply again).
//   - dismiss POST partner/products/<uuid>/mockup-update/dismiss {blank_uuid}

export const refreshProductMockups = defineTool({
  name: 'refresh_product_mockups',
  description:
    "For an account linked to a print shop: when the shop approves a newer blank photo, your affected products can update their mockups. action=list shows those products. action=start begins new mockups (up to 50 product_uuids; one job per product, made in your account from each product's own design). action=apply uses finished jobs (items of {product_uuid, job_uuid}); a job still rendering returns job_not_ready, so wait a minute and apply again. action=dismiss keeps the current images for a product (a newer photo prompts again). Nothing is synced to your storefronts: with resync_channels=true, apply lists the storefronts to sync with sync_to_channel.",
  inputSchema: z.object({
    action: z.enum(['list', 'start', 'apply', 'dismiss']),
    product_uuids: z.array(z.string().min(1)).min(1).max(50).optional().describe('start: the products to refresh.'),
    items: z
      .array(z.object({ product_uuid: z.string().min(1), job_uuid: z.string().min(1) }))
      .min(1)
      .max(50)
      .optional()
      .describe('apply: the product and job pairs returned by start.'),
    resync_channels: z
      .boolean()
      .optional()
      .describe('apply: true to get back the storefronts each product is listed on. It never syncs by itself.'),
    product_uuid: z.string().min(1).optional().describe('dismiss: the product.'),
    blank_uuid: z.string().min(1).optional().describe('dismiss: the blank photo to ignore (from mockup_update_available).'),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  handler: async (input, ctx) => {
    const workspace = input.workspace;
    switch (input.action) {
      case 'list': {
        const raw = await ctx.api.get('product', {
          query: { mockup_update: 'available', fields: 'uuid,name,mockup_update_available' },
          workspace,
          signal: ctx.signal,
        });
        return { products: Array.isArray(raw) ? raw : [] };
      }
      case 'start':
        if (!input.product_uuids) throw new Error('product_uuids is required for action=start');
        return rec(
          await ctx.api.post('partner/products/refresh-mockups', {
            body: { product_uuids: input.product_uuids },
            workspace,
            signal: ctx.signal,
          }),
        );
      case 'apply':
        if (!input.items) throw new Error('items is required for action=apply');
        return rec(
          await ctx.api.post('partner/products/refresh-mockups/apply', {
            body: { items: input.items, resync_channels: input.resync_channels === true },
            workspace,
            signal: ctx.signal,
          }),
        );
      case 'dismiss':
        if (!input.product_uuid) throw new Error('product_uuid is required for action=dismiss');
        return rec(
          await ctx.api.post(`partner/products/${enc(input.product_uuid)}/mockup-update/dismiss`, {
            body: input.blank_uuid ? { blank_uuid: input.blank_uuid } : {},
            workspace,
            signal: ctx.signal,
          }),
        );
    }
  },
});

export const partnerTools: ToolDef[] = [printShopLink, printShopConsole, refreshProductMockups];
