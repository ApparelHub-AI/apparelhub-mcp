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
    "Shop side of the print-shop program, for an account that IS a partner print shop. action=overview: profile, status and counts. action=clients: linked client accounts (name, plan, status, link dates only; never their stores or customers). action=invites / create_invite / revoke_invite: the shop's invite links (a code works only while the shop is live; the join page is /join/<code>). Pass workspace when you're a member of the shop's account. Your role must allow the action (403 otherwise).",
  inputSchema: z.object({
    action: z.enum(['overview', 'clients', 'invites', 'create_invite', 'revoke_invite']),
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
    }
  },
});

export const partnerTools: ToolDef[] = [printShopLink, printShopConsole];
