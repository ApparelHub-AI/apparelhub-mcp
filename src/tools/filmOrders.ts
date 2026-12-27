import { z } from 'zod';
import { AhError } from '../errors.js';
import { defineTool, type ToolDef } from './registry.js';
import { asArray, isRecord, total } from '../util/shape.js';

// Film orders: a merchant orders DTF transfer film (an exported gang sheet, or a
// single design at a size) from their linked print shop, and a shop's agent keeps
// the shop's film prices. Placing an order SPENDS MONEY (the shop prints it and
// invoices the merchant), so it needs the merchant's explicit OK after a quote.

const WORKSPACE = z.string().optional().describe('Workspace uuid. Omit for a single-workspace account.');
const enc = encodeURIComponent;
const BASE = 'orders/film';

const address = z.object({
  name: z.string().min(1),
  address1: z.string().min(1),
  address2: z.string().optional(),
  city: z.string().min(1),
  state_code: z.string().optional(),
  country_code: z.string().min(2).max(2),
  zip: z.string().min(1),
  phone: z.string().optional(),
  email: z.string().optional(),
});

const ship = z
  .union([
    z.object({ method: z.literal('ship'), address }),
    z.object({ method: z.literal('pickup') }),
    z.object({ use_saved: z.literal(true) }),
  ])
  .describe('Where the film goes: ship to an address, pick up at the shop, or the saved ship-to preference.');

const item = z
  .object({
    gang_sheet_uuid: z
      .string()
      .optional()
      .describe('An EXPORTED gang sheet (export_gang_sheet first). The order prints that exact file.'),
    design_uuid: z.string().optional().describe('Or a single design printed as one transfer.'),
    width_in: z.number().positive().optional().describe('Transfer width (single design only).'),
    height_in: z.number().positive().optional().describe('Or its height (single design only).'),
    quantity: z.number().int().min(1).max(500),
  })
  .describe('A gang sheet {gang_sheet_uuid, quantity} or a transfer {design_uuid, width_in | height_in, quantity}.');

const orderBody = {
  items: z.array(item).min(1).max(50),
  ship,
  provider_uuid: z.string().optional().describe("Film supplier. Omit for the merchant's own print shop."),
  confirm_warnings: z
    .boolean()
    .optional()
    .describe('Only after the merchant has seen and accepted the quote warnings.'),
};

function shapeQuote(raw: unknown): Record<string, unknown> {
  const q = isRecord(raw) ? raw : {};
  return {
    orderable: Boolean(q.orderable),
    lines: Array.isArray(q.lines) ? q.lines : [],
    subtotal_cents: q.subtotal_cents ?? null,
    shipping_cents: q.shipping_cents ?? null,
    total_cents: q.total_cents ?? null,
    turnaround_days: q.turnaround_days ?? null,
    fulfillment: q.fulfillment ?? null,
    payment: q.payment ?? null,
    findings: Array.isArray(q.findings) ? q.findings : [],
  };
}

export const getFilmOfferings = defineTool({
  name: 'get_film_offerings',
  description:
    "What film the merchant's print shop sells: sheet sizes, by-the-inch rolls and single transfers, with prices, minimum and maximum lengths, turnaround, where it ships and whether pickup is available. Read this before quoting so sizes match what the shop offers. Read-only.",
  inputSchema: z.object({ provider_uuid: z.string().optional(), workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) =>
    ctx.api.get(`${BASE}/offerings`, {
      query: { provider_uuid: input.provider_uuid },
      workspace: input.workspace,
      signal: ctx.signal,
    }),
});

export const quoteFilmOrder = defineTool({
  name: 'quote_film_order',
  description:
    "Price a film order without placing it: lines (including the length each sheet is billed at), subtotal, shipping, total, turnaround and findings. `orderable: false` means an ERROR finding must be fixed first (each names the item or field). Warnings need the merchant's OK; info findings (e.g. \"billed as a 22 x 24 sheet\") should be shown. Gang sheets must be exported for their current layout first. Writes nothing; costs nothing. ALWAYS quote, and show the merchant the total, before order_gang_sheet.",
  inputSchema: z.object({ ...orderBody, workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const { workspace, ...body } = input;
    const raw = await ctx.api.post(`${BASE}/quote`, { body, workspace, signal: ctx.signal });
    return shapeQuote(raw);
  },
});

export const orderGangSheet = defineTool({
  name: 'order_gang_sheet',
  description:
    "PLACE a film order (gang sheets and/or single transfers) with the merchant's print shop. This SPENDS MONEY: the shop prints it and invoices the merchant, and it can't be taken back once the shop starts. Only call it after quote_film_order, after showing the merchant the total, turnaround and any warnings, and after the merchant says yes: pass merchant_confirmed: true only then. Pass a fresh client_reference per intended order and reuse it on a retry, so a retry never places a second order (a replay returns replayed: true). If the shop refuses or wants confirmation, the result carries the findings and the quote instead of an order: show them; never set confirm_warnings on the merchant's behalf.",
  inputSchema: z.object({
    ...orderBody,
    merchant_confirmed: z
      .boolean()
      .describe("true ONLY after the merchant has seen the quote's total and agreed to place the order."),
    client_reference: z
      .string()
      .min(1)
      .max(64)
      .optional()
      .describe('Idempotency key: new per order, the same on a retry.'),
    store_uuid: z.string().optional().describe('Required when the account has more than one store.'),
    save_ship_to: z.boolean().optional().describe('Also save this ship-to as the preference.'),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    if (input.merchant_confirmed !== true) {
      throw new AhError({
        code: 'invalid_input',
        message: 'Not placed: a film order spends the merchant\'s money.',
        suggestion: 'Run quote_film_order, show the merchant the total, and call again with merchant_confirmed: true once they agree.',
      });
    }
    const { workspace, merchant_confirmed: _ok, ...body } = input;
    try {
      const raw = await ctx.api.post(BASE, { body, workspace, signal: ctx.signal });
      return { placed: true, order: isRecord(raw) ? raw : {} };
    } catch (e) {
      // The refusal body (findings + quote) doesn't survive the generic error, so
      // re-quote (writes nothing) to hand the agent the same findings.
      if (e instanceof AhError && (e.httpStatus === 409 || e.httpStatus === 422) && e.apiCode !== 'partner_shop_not_live') {
        const { client_reference: _r, store_uuid: _s, save_ship_to: _v, ...quoteBody } = body;
        const quote = shapeQuote(await ctx.api.post(`${BASE}/quote`, { body: quoteBody, workspace, signal: ctx.signal }));
        const confirm = e.httpStatus === 409;
        return {
          placed: false,
          needs_confirmation: confirm,
          refused: !confirm,
          quote,
          findings: quote.findings,
          next_step: confirm
            ? 'Show the merchant the warnings. Only if they accept, call again with confirm_warnings: true (same client_reference).'
            : 'Fix the ERROR findings (each names the item or field), quote again, then order.',
        };
      }
      throw e;
    }
  },
});

export const listFilmOrders = defineTool({
  name: 'list_film_orders',
  description: "The merchant's film orders, newest first. Read-only.",
  inputSchema: z.object({
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).optional(),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.get(BASE, {
      query: { limit: input.limit, offset: input.offset },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const orders = asArray(raw, 'orders');
    return { orders, total: total(raw, orders.length) };
  },
});

export const getFilmOrder = defineTool({
  name: 'get_film_order',
  description:
    'One film order: status, items, totals, ship or pickup, and the shop\'s production jobs with tracking or pickup state. Read-only.',
  inputSchema: z.object({ order_uuid: z.string().min(1), workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) =>
    ctx.api.get(`${BASE}/${enc(input.order_uuid)}`, { workspace: input.workspace, signal: ctx.signal }),
});

// --- Print shop side: the shop's own film prices ----------------------------
const KINDS = ['sheet', 'linear', 'transfer'] as const;

export const listFilmPrices = defineTool({
  name: 'list_film_prices',
  description:
    "For a PRINT SHOP account: the film the shop sells to its clients (sheets, by-the-inch rolls, transfers) with prices and turnaround, and whether film is enabled. Read-only.",
  inputSchema: z.object({ workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) =>
    ctx.api.get('partner/film-prices', { workspace: input.workspace, signal: ctx.signal }),
});

export const setFilmPrice = defineTool({
  name: 'set_film_price',
  description:
    "For a PRINT SHOP account: add a film price (omit film_price_uuid) or change one (pass it). Clients see and are invoiced at these prices, so CONFIRM the exact numbers with the shop owner first. sheet and transfer need width_in + length_in; linear (by the inch) takes width_in plus optional min/max length and increment. Prices are in cents; the shop keeps all of it.",
  inputSchema: z.object({
    film_price_uuid: z.string().optional(),
    kind: z.enum(KINDS).optional().describe('Required when adding; cannot be changed later.'),
    label: z.string().max(120).optional(),
    width_in: z.number().positive().optional(),
    length_in: z.number().positive().optional(),
    min_length_in: z.number().positive().optional(),
    max_length_in: z.number().positive().optional(),
    length_increment_in: z.number().positive().optional(),
    price_cents: z.number().int().min(0).optional(),
    turnaround_days: z.number().int().min(0).max(60).optional(),
    active: z.boolean().optional(),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  handler: async (input, ctx) => {
    const { workspace, film_price_uuid, ...fields } = input;
    if (film_price_uuid) {
      const { kind: _k, ...patch } = fields;
      return ctx.api.patch(`partner/film-prices/${enc(film_price_uuid)}`, { body: patch, workspace, signal: ctx.signal });
    }
    if (!fields.kind || fields.width_in === undefined || fields.price_cents === undefined) {
      throw new AhError({
        code: 'invalid_input',
        message: 'A new film price needs kind, width_in and price_cents.',
        suggestion: 'sheet and transfer also need length_in.',
      });
    }
    return ctx.api.post('partner/film-prices', { body: fields, workspace, signal: ctx.signal });
  },
});

export const deleteFilmPrice = defineTool({
  name: 'delete_film_price',
  description:
    'For a PRINT SHOP account: remove a film price so clients can no longer order it. Confirm with the shop owner first; set_film_price with active: false hides it instead.',
  inputSchema: z.object({ film_price_uuid: z.string().min(1), workspace: WORKSPACE }),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) =>
    ctx.api.del(`partner/film-prices/${enc(input.film_price_uuid)}`, { workspace: input.workspace, signal: ctx.signal }),
});

export const filmOrderTools: ToolDef[] = [
  getFilmOfferings,
  quoteFilmOrder,
  orderGangSheet,
  listFilmOrders,
  getFilmOrder,
  listFilmPrices,
  setFilmPrice,
  deleteFilmPrice,
] as ToolDef[];
