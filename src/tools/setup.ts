import { z } from 'zod';
import { defineTool } from './registry.js';
import { asArray, isRecord, str, viewUrl } from '../util/shape.js';
import { AhError } from '../errors.js';

// First-time account setup (platform epic: agent-guided setup).
//
// Until these existed the server exposed ~97 tools and not one of them
// CONNECTED anything. `create_store` and `activate_store` were both present,
// but `activate_store` requires a fulfillment connection that no tool could
// create — so an agent driving a brand-new user hit a wall immediately and had
// to send them to the web dashboard. Setup was the only stage of the pipeline
// an agent could not drive.
//
// The shape of the problem, which these tools are built around:
//
//   Four of the eight connectable providers need NO browser. Printify and
//   Gelato take an API token, WooCommerce and Wix take API keys, and all four
//   can be completed entirely in the conversation.
//
//   The other four (Printful, Shopify, TikTok Shop, Fourthwall) need a consent
//   screen. For those the agent's job is not to complete the connection but to
//   BRACKET it: dispatch a link, then poll until the connection appears. That
//   is what makes a chat session better than the web wizard — the web OAuth
//   round trip is a fragile one-shot, so a user who bounces off to go create a
//   Printful account loses the flow. In chat they just say "ok, made it" and
//   the agent hands over a fresh link.
//
// These are deliberately THIN. Which providers exist, which connect in chat,
// what is still missing and what to do next are all decided by the platform's
// readiness endpoint, so the rules can be corrected server-side without an npm
// release and every surface (these tools, the web consent page) reads the same
// answer. Do not reimplement that logic here.
//
// One hard rule throughout: never echo a submitted credential back, including
// in error paths. A token pasted into a chat is already in a transcript; it
// must not also come back in a tool result.

const enc = encodeURIComponent;

const STORE_UUID = z
  .string()
  .min(1)
  .describe('Store uuid (from list_my_stores or create_store).');

const PROVIDER_UUID = z
  .string()
  .min(1)
  .describe('Provider uuid (from list_connectable_providers).');

// Every call in this file is scoped to a workspace server-side, and when it is
// omitted the platform scopes to the account's DEFAULT workspace. That default
// is wrong for any agency / multi-brand account working in another workspace,
// and it fails in a way that reads like something else entirely:
//
//   - connect_* and start_channel_connect refuse a store that is plainly
//     visible in list_my_stores, saying "Store not found or access denied" —
//     the credential is never even looked at, so a correct credential and a
//     typo'd one produce the identical error.
//   - check_setup_readiness / check_connection_status silently answer about
//     the WRONG workspace, so a connect that really did land reports false and
//     the agent polls until it times out.
//
// So it is threaded through every tool here, exactly as the store / product /
// order / design tools already do. Pass the workspace the STORE lives in — the
// one list_my_stores reported for it — not whichever one happens to be default.
const WORKSPACE = z
  .string()
  .optional()
  .describe(
    "Workspace uuid the store lives in (agency accounts) — use the store's workspace.uuid from list_my_stores. Omit only for single-workspace accounts; omitting it on a multi-workspace account targets the Default workspace and the call will fail to find a store that lives elsewhere.",
  );

function rec(raw: unknown): Record<string, unknown> {
  return isRecord(raw) ? raw : { result: raw };
}

/**
 * Turn readiness into a single sentence the model can act on.
 *
 * The payload already carries ordered next_steps; this just surfaces the head
 * of that list so the model never has to infer priority from an array.
 */
function guidanceFor(readiness: Record<string, unknown>): string {
  const steps = Array.isArray(readiness.next_steps) ? readiness.next_steps : [];
  if (steps.length === 0) {
    return 'Nothing is missing. This account can design, fulfill and sell.';
  }
  const head = isRecord(steps[0]) ? steps[0] : {};
  const reason = typeof head.reason === 'string' ? head.reason : '';
  const step = typeof head.step === 'string' ? head.step : 'continue setup';
  const blocked = head.blocked === true;
  if (blocked) {
    return `Next: ${step}. ${reason} This is BLOCKED by a plan limit — surface the upgrade path rather than retrying.`;
  }
  return `Next: ${step}. ${reason}`;
}

export const checkSetupReadiness = defineTool({
  name: 'check_setup_readiness',
  description:
    'What this account already has, what it still needs, and the single next action to take. Returns ready_to_design / ready_to_fulfill / ready_to_sell, a per-store breakdown, and an ordered next_steps list. Start here for any first-time setup, and call it again after each connection to confirm the state actually changed. Read-only, makes no provider calls, and is safe to poll. For a store on a PRINT SHOP, its fulfillment carries `constraints` (where the shop ships, pickup only, turnaround, with ready-made `notes`): tell the user before they sell outside it.',
  inputSchema: z.object({ workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = rec(
      await ctx.api.get('onboarding/readiness', {
        workspace: input.workspace,
        signal: ctx.signal,
      }),
    );
    return { ...raw, guidance: guidanceFor(raw) };
  },
});

export const listConnectableProviders = defineTool({
  name: 'list_connectable_providers',
  description:
    'Fulfillment providers and sales channels this account may connect, each marked with how it connects: connect_mode "in_chat" means you can complete it here by asking for a credential, "browser" means you must dispatch an authorization link with start_channel_connect and poll. Also returns where the merchant generates the credential, when there is one. Use this before asking a user for anything, so you ask for the right thing. Toolbox POD (a US print shop) connects by browser sign-in only: never ask for a Toolbox POD key. A provider whose `ships_to` lists countries (Toolbox POD: US) can only deliver orders to those countries; mention it when the user sells to buyers elsewhere.',
  inputSchema: z.object({ workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    // Readiness already computes both lists, gated to what this caller may
    // actually connect. Reusing it keeps one source of truth and avoids
    // offering a provider the user would then be refused.
    const raw = rec(
      await ctx.api.get('onboarding/readiness', {
        workspace: input.workspace,
        signal: ctx.signal,
      }),
    );
    const options = isRecord(raw.options) ? raw.options : {};
    const fulfillment = Array.isArray(options.fulfillment) ? options.fulfillment : [];
    const channels = Array.isArray(options.sales_channels) ? options.sales_channels : [];
    const inChat = [...fulfillment, ...channels].filter(
      (p) => isRecord(p) && p.connect_mode === 'in_chat',
    ).length;
    return {
      fulfillment_providers: fulfillment,
      sales_channels: channels,
      guidance:
        `${inChat} of ${fulfillment.length + channels.length} can be connected without leaving this conversation. ` +
        'For connect_mode "browser", use start_channel_connect and then poll check_connection_status.',
    };
  },
});

export const connectFulfillmentProvider = defineTool({
  name: 'connect_fulfillment_provider',
  description:
    'Connect an API-token fulfillment provider (Printify, Gelato) to a store, entirely in chat. Validates the token first, so a bad token fails before anything is stored. If the token maps to more than one shop the result asks you to pick one and lists them — call again with shop_id set. For Printful and Toolbox POD use start_channel_connect instead: they connect by browser sign-in, and Toolbox POD has no token to paste. For a client of a local print shop use connect_print_shop (no token). Never repeat the token back to the user.',
  inputSchema: z.object({
    store_uuid: STORE_UUID,
    provider_uuid: PROVIDER_UUID,
    api_token: z
      .string()
      .min(1)
      .describe(
        "The merchant's provider API token. Get the generation URL from list_connectable_providers (credential_url). Treat as a secret: do not echo it.",
      ),
    shop_id: z
      .string()
      .optional()
      .describe('Which shop to connect, when the token maps to several. Omit on the first call.'),
    workspace: WORKSPACE,
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const base = `store/${enc(input.store_uuid)}/merchandise_provider/${enc(input.provider_uuid)}`;

    // Validate before connecting: a bad token should fail without persisting
    // anything, and the same call is what surfaces a multi-shop token.
    //
    // The wire fields are `pat` and `external_store_id`, NOT this tool's own
    // input names. Sending the wrong names did not fail loudly: the platform
    // reads the body directly on the agent surface, so the token resolved to
    // nothing, the provider was called with no credential at all, and its 401
    // came back to the agent as "Invalid token" -- pointing the merchant at the
    // one thing that was not wrong. The body-shape assertions in
    // test/setup.test.ts exist so a rename cannot go quiet again.
    const validated = rec(
      await ctx.api.post(`${base}/validate-pat`, {
        body: { pat: input.api_token },
        workspace: input.workspace,
        signal: ctx.signal,
      }),
    );

    const shops = Array.isArray(validated.shops) ? validated.shops : [];
    if (!input.shop_id && shops.length > 1) {
      return {
        connected: false,
        needs_shop_selection: true,
        shops,
        guidance:
          'This token has access to more than one shop. Ask the user which one, then call again with shop_id.',
      };
    }

    const body: Record<string, unknown> = { pat: input.api_token };
    if (input.shop_id) body.external_store_id = input.shop_id;

    const connected = rec(
      await ctx.api.post(`${base}/connect-pat`, {
        body,
        workspace: input.workspace,
        signal: ctx.signal,
      }),
    );

    return {
      connected: true,
      // Deliberately does NOT include the token, on any path.
      provider: str(connected, 'provider_name', 'provider') ?? undefined,
      result: connected,
      guidance:
        'Fulfillment is connected. Activate the store with activate_store if it is not already active, then check_setup_readiness to confirm.',
    };
  },
});

export const connectSalesChannel = defineTool({
  name: 'connect_sales_channel',
  description:
    'Connect an API-key sales channel (WooCommerce, Wix) to a store, entirely in chat. For Shopify and TikTok Shop use start_channel_connect instead: they need a browser. Credentials are write-only and are never returned.',
  inputSchema: z.object({
    store_uuid: STORE_UUID,
    provider_uuid: PROVIDER_UUID,
    credentials: z
      .record(z.string(), z.unknown())
      .describe(
        'Channel credentials, e.g. WooCommerce { store_url, consumer_key, consumer_secret }; Wix { api_key, site_id }. Treat as secrets: do not echo them.',
      ),
    workspace: WORKSPACE,
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = rec(
      await ctx.api.post(
        `store/${enc(input.store_uuid)}/ecommerce/${enc(input.provider_uuid)}/connect-api-key`,
        { body: input.credentials, workspace: input.workspace, signal: ctx.signal },
      ),
    );
    return {
      connected: true,
      result: raw,
      guidance:
        'Sales channel connected. Use check_setup_readiness to confirm, then sync_to_channel to list products on it.',
    };
  },
});

export const startChannelConnect = defineTool({
  name: 'start_channel_connect',
  description:
    'Begin a browser-based connection (Printful, Toolbox POD, Shopify, TikTok Shop, Fourthwall). Toolbox POD: the user signs in to (or creates) their own Toolbox POD account, picks which of their Toolbox POD stores to connect, and approves; they pay Toolbox POD directly, and should set a spending limit on that consent screen, because until purchasing is on with a limit, orders wait for them to pay. After it connects, call check_fulfillment_connection and relay any `fixes` to the user word for word. Shopify additionally requires shop_url, the merchant myshopify domain — ask for it before calling. Returns an authorization URL to give the user. THE CONNECTION IS NOT FINISHED WHEN THIS RETURNS. You must keep polling check_connection_status (passing the same provider_uuid) until it reports connected, then tell the user. The browser tab where they authorize is NOT this conversation and cannot report back to you, so polling is the only way you or they will learn it worked. Poll every few seconds, up to about two minutes, and if it has not landed by then ask whether they finished authorizing rather than giving up silently. If they need to create an upstream account first, let them, then call this again for a fresh link.',
  inputSchema: z.object({
    provider_uuid: PROVIDER_UUID,
    kind: z
      .enum(['fulfillment', 'sales_channel'])
      .describe('Which family this provider belongs to (from list_connectable_providers.family).'),
    store_uuid: z
      .string()
      .optional()
      .describe(
        'Store to attach to. Required for sales_channel. For fulfillment, pass it whenever the account already has a store (see list_my_stores): the provider is connected into that store and no second store is created. Omit it only to create a NEW store, and then store_name is required.',
      ),
    store_name: z
      .string()
      .optional()
      .describe('Name for a NEW store. Required, and not blank, when connecting fulfillment without store_uuid. Not used when store_uuid is given.'),
    // Shopify cannot build an authorize URL without knowing WHICH shop: the
    // consent screen lives on the merchant's own domain
    // (https://<shop>.myshopify.com/admin/oauth/authorize). Every other
    // provider has one global authorize host, so nothing needed this until
    // Shopify. Without it the call fails before the user ever sees a link.
    shop_url: z
      .string()
      .optional()
      .describe(
        "Required for Shopify only: the merchant's myshopify domain, e.g. your-store.myshopify.com. Ask the user for it; it is the domain in their Shopify admin URL, not their custom storefront domain. Omit for every other provider.",
      ),
    callback_url: z
      .string()
      .optional()
      .describe(
        'OMIT THIS. The platform fills in the callback registered with the provider, and for Shopify that registered URL is the only one that works — anything else is refused, either by us or by Shopify with an error naming neither what was sent nor what was wanted. Set it only if you have been given a specific URL to use.',
      ),
    // Also decides WHERE a new store is created on the fulfillment branch
    // below, not just which store is reachable on the sales_channel branch.
    workspace: WORKSPACE,
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    let raw: Record<string, unknown>;

    if (input.kind === 'sales_channel') {
      if (!input.store_uuid) {
        return {
          started: false,
          error: 'store_uuid is required to connect a sales channel.',
          guidance: 'Create or pick a store first, then call again with store_uuid.',
        };
      }
      const body: Record<string, unknown> = {};
      if (input.callback_url) body.callback_url = input.callback_url;
      if (input.shop_url) body.shop_url = input.shop_url;
      raw = rec(
        await ctx.api.post(
          `store/${enc(input.store_uuid)}/ecommerce/${enc(input.provider_uuid)}/initiate`,
          { body, workspace: input.workspace, signal: ctx.signal },
        ),
      );
    } else {
      const body: Record<string, unknown> = {};
      const storeName = input.store_name?.trim();
      if (input.store_uuid) body.store_uuid = input.store_uuid;
      else if (storeName) body.name = storeName;
      else {
        // Without a store_uuid this call CREATES a store, and the platform refuses one with no
        // name. Answer here, with the choice the agent actually has, rather than spend a round
        // trip on a refusal. Same shape as the missing-store_uuid answer above.
        return {
          started: false,
          error_code: 'store_name_required',
          error: 'Connecting fulfillment without store_uuid creates a new store, and a new store needs a name.',
          guidance:
            'If the account already has the store the user means, call list_my_stores and call again with its store_uuid: the provider is connected into that store and no second store is created. Only when the user wants a NEW store, ask what to call it and pass store_name.',
        };
      }
      if (input.callback_url) body.callback_url = input.callback_url;
      raw = rec(
        await ctx.api.post(`store/create/merchandise_provider/${enc(input.provider_uuid)}`, {
          body,
          workspace: input.workspace,
          signal: ctx.signal,
        }),
      );
    }

    const authUrl =
      str(raw, 'auth_url', 'redirect_url', 'authorization_url', 'oauth_url') ?? undefined;

    return {
      started: true,
      authorization_url: authUrl,
      store_uuid: str(raw, 'uuid', 'store_uuid') ?? input.store_uuid,
      result: raw,
      // Structured, because a sentence is easy for a model to skip and this
      // step is the one that decides whether the user ever learns the outcome.
      next_action: authUrl ? 'poll_check_connection_status' : 'retry_start_channel_connect',
      guidance: authUrl
        ? 'Give the user this link and ask them to authorize in a browser. Then KEEP POLLING check_connection_status — passing this same provider_uuid — until connected is true, and tell them when it lands. Do not stop after handing over the link: the tab where they authorize cannot report back to this conversation, so your poll is the only way the result reaches them. Poll every few seconds for about two minutes; if it has not landed, ask whether they finished authorizing.'
        : 'The provider did not return an authorization URL. Re-check the provider and store, then try again.',
    };
  },
});

export const checkConnectionStatus = defineTool({
  name: 'check_connection_status',
  description:
    'Poll whether a dispatched connection has completed. Call this repeatedly after start_channel_connect while the user authorizes in their browser, and announce the result when it lands: they cannot see this conversation from the tab they authorized in, so if you do not tell them, nobody does. Read-only, makes no provider call, and is safe to poll every few seconds. connected true means say so and continue setup. connected false means keep waiting. needs_reconnect means retrying will never work and you must dispatch a fresh link with start_channel_connect.',
  inputSchema: z.object({
    store_uuid: z
      .string()
      .optional()
      .describe('Narrow the answer to one store. Omit to get the whole account.'),
    provider_uuid: z
      .string()
      .optional()
      .describe(
        'The provider you are waiting for — pass the same provider_uuid you gave start_channel_connect. REQUIRED in practice when waiting on a sales channel (Shopify, TikTok Shop): without it this answers only about fulfillment and will report false however long you poll. It also prevents a false positive, where an unrelated existing connection makes this look successful.',
      ),
    // Same failure shape as the missing provider_uuid above: readiness answers
    // for ONE workspace, so polling the default while the store lives in
    // another reports false for as long as you are willing to poll.
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    // Readiness is the poll target on purpose: it reads persisted connection
    // state and makes NO provider call, so polling it cannot burn a provider
    // rate limit no matter how eager the model is.
    const raw = rec(
      await ctx.api.get('onboarding/readiness', {
        workspace: input.workspace,
        signal: ctx.signal,
      }),
    );
    const stores = Array.isArray(raw.stores) ? raw.stores : [];
    const scoped = input.store_uuid
      ? stores.filter((s) => isRecord(s) && s.uuid === input.store_uuid)
      : stores;

    // Sales channels were invisible here before: this only ever read
    // `fulfillment.connected`, so a Shopify or TikTok connect could complete
    // and the poll would report false forever. The agent would wait out its
    // timeout and ask the user whether they had really authorized -- while the
    // channel sat connected. Readiness has always carried `sales_channels`;
    // nothing looked at it.
    const providerUuid = input.provider_uuid;

    const fulfillmentConnected = (s: Record<string, unknown>) =>
      isRecord(s.fulfillment) && s.fulfillment.connected === true;

    const channelsOf = (s: Record<string, unknown>) =>
      (Array.isArray(s.sales_channels) ? s.sales_channels : []).filter(isRecord);

    // Scoped to ONE provider when we know which one we are waiting for. A poll
    // that answers "is anything connected" says true the moment ANY prior
    // connection exists, which for a second provider is a false positive --
    // the agent would announce success for something that never happened.
    const matchesProvider = (holder: Record<string, unknown>) =>
      isRecord(holder.provider) && holder.provider.uuid === providerUuid;

    const connectedChannels = scoped.flatMap((s) =>
      isRecord(s) ? channelsOf(s).filter((c) => c.connected === true) : [],
    );

    const connected = providerUuid
      ? scoped.some(
          (s) =>
            isRecord(s) &&
            ((isRecord(s.fulfillment) &&
              s.fulfillment.connected === true &&
              matchesProvider(s.fulfillment)) ||
              channelsOf(s).some((c) => c.connected === true && matchesProvider(c))),
        )
      : // Unscoped keeps the original meaning exactly, so the fulfillment flow
        // that is already working in production does not change behaviour.
        scoped.some((s) => isRecord(s) && fulfillmentConnected(s));

    const needsReconnect = scoped.filter(
      (s) =>
        isRecord(s) &&
        isRecord(s.fulfillment) &&
        s.fulfillment.connection_state === 'reconnect_required' &&
        (!providerUuid || matchesProvider(s.fulfillment)),
    );

    // A named store that readiness does not report at all is not "not yet" —
    // readiness answers for one workspace, so the store lives in a different
    // one and no amount of polling will ever turn this true. Say so, instead
    // of letting the agent burn its whole poll budget on a wrong-workspace
    // question and then ask the user whether they really authorized.
    const storeMissingFromWorkspace = Boolean(input.store_uuid) && scoped.length === 0;

    return {
      connected,
      stores: scoped,
      wrong_workspace: storeMissingFromWorkspace || undefined,
      // Surfaced even when unscoped, so an agent polling after a channel
      // connect without passing provider_uuid still has something true to read
      // rather than a bare false.
      connected_sales_channels: connectedChannels.map((c) => ({
        provider: isRecord(c.provider) ? c.provider.name : undefined,
        integration_uuid: c.integration_uuid,
      })),
      needs_reconnect: needsReconnect.length > 0,
      guidance: storeMissingFromWorkspace
        ? `No store ${input.store_uuid} exists in the workspace this answered for, so polling will never report connected. Get that store's workspace.uuid from list_my_stores and call again passing workspace=<uuid>.`
        : needsReconnect.length
        ? 'A fulfillment connection has stopped working. Retrying will not fix it — dispatch start_channel_connect again so the user can re-authorize.'
        : connected
          ? 'Connected. Continue with check_setup_readiness for the next step.'
          : // "poll again" must survive on BOTH branches. It is the instruction
            // that keeps the agent polling at all (#136); dropping it to make
            // room for the provider_uuid hint would trade one silent failure
            // for another.
            'Not connected yet. If the user has authorized in their browser, wait a few seconds and poll again.' +
            (providerUuid
              ? ''
              : ' If you are waiting on a sales channel, pass provider_uuid — without it this reports only on fulfillment.'),
    };
  },
});

export const checkFulfillmentConnection = defineTool({
  name: 'check_fulfillment_connection',
  description:
    'Live check of one store\'s fulfillment provider connection: does the credential still work, and is anything on the provider side blocking orders. `healthy` is true (working), false (the merchant must act) or null (could not tell: the provider was throttling or unreachable; do NOT ask the user to reconnect on null). ' +
    'Some providers (Toolbox POD) also return an itemised report: `checks` (token, me, scopes, mode, purchasing, webhook), each with `ok` true, false or null (unknown), and `fixes`, plain sentences telling the merchant exactly what to switch on. Relay every `fixes` entry to the user word for word. `checks.purchasing.ok` false means no spending limit is set, so paid orders will wait until the merchant turns purchasing on in their Toolbox POD account. `mode` "test" is a sandbox connection that never charges or prints. ' +
    'Use after connecting a provider, and whenever orders are stuck before production. Read-only on the merchant\'s data, but it does call the provider (an OAuth probe may refresh the stored access token), so do not poll it: use check_connection_status for polling.',
  inputSchema: z.object({
    store_uuid: STORE_UUID,
    provider_uuid: PROVIDER_UUID,
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = rec(
      await ctx.api.get(
        `store/${enc(input.store_uuid)}/merchandise_provider/${enc(input.provider_uuid)}/connection/health`,
        { workspace: input.workspace, signal: ctx.signal },
      ),
    );
    const fixes = Array.isArray(raw.fixes)
      ? raw.fixes.filter((f): f is string => typeof f === 'string')
      : [];
    return {
      ...raw,
      guidance:
        raw.healthy === null
          ? 'Could not tell: the provider was busy or unreachable. This says nothing about the connection; try again later and do not ask the user to reconnect.'
          : fixes.length
            ? `Tell the user what to fix: ${fixes.join(' ')}`
            : raw.healthy === false
              ? 'The connection needs the merchant. If `remedy` is reauthorize, dispatch start_channel_connect for a fresh sign-in link.'
              : 'The connection is working.',
    };
  },
});

export const updatePrintShopSettings = defineTool({
  name: 'update_print_shop_settings',
  description:
    "For a PRINT SHOP account (get_print_shop role `shop`, Director role): set where the shop ships (`ships_to`), its turnaround in business days, pickup-only and the pickup address, and the production email job mail goes to. Send only the fields to change. A new `production_email` is NOT applied straight away: a confirmation link is emailed to the new address and jobs keep going to the current one until it is opened (`production_email_pending` in the result); tell the user to open that email. Status, terms, capabilities and the shop's address/host are ApparelHub's to change (`admin_only_field`).",
  inputSchema: z.object({
    ships_to: z
      .object({
        countries: z.array(z.string().length(2)),
        regions: z.record(z.string().length(2), z.array(z.string())).optional(),
      })
      .nullable()
      .optional()
      .describe('Countries (ISO-2) and optional regions per country, e.g. {"countries":["US"],"regions":{"US":["NC","SC"]}}.'),
    turnaround_days: z.number().int().min(0).max(365).nullable().optional(),
    pickup_only: z.boolean().optional(),
    pickup_address: z
      .object({
        name: z.string().optional(),
        address1: z.string(),
        address2: z.string().optional(),
        city: z.string(),
        state: z.string().optional(),
        zip: z.string().optional(),
        country: z.string().length(2).optional(),
        hours: z.string().optional(),
        notes: z.string().optional(),
      })
      .nullable()
      .optional(),
    production_email: z.string().email().nullable().optional(),
    workspace: WORKSPACE,
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    // PATCH /partner/me (shop self-serve).
    const { workspace, ...fields } = input;
    const body = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    if (Object.keys(body).length === 0) {
      throw new AhError({ code: 'bad_request', message: 'Send at least one setting to change.' });
    }
    const raw = await ctx.api.patch('partner/me', { body, workspace, signal: ctx.signal });
    return {
      changed: isRecord(raw) && Array.isArray(raw.changed) ? raw.changed : [],
      production_email_pending: isRecord(raw) ? (str(raw, 'production_email_pending') ?? null) : null,
    };
  },
});

export const getPrintShop = defineTool({
  name: 'get_print_shop',
  description:
    "Whether this account works with a local PRINT SHOP: `role` is `client` (linked to a shop that prints its orders), `shop` (this account IS the print shop) or `none`. For a client or shop it returns the shop's name (call it that, never \"partner shop\"), the shop's own white-label address `host_url` where its clients sign in (null while it has none), and, for a client, the provider uuids it may choose (`allowed_provider_uuids`) and whether it may leave the shop. For the shop itself, `pending_transfer` is a waiting transfer of the shop to another account (`to_email` masked, `expires_at`, and `accept_after`, the earliest that account can accept), or null. The shop stays with this account unless that account accepts. If the user didn't expect it, tell them to use the \"This wasn't us\" button in the transfer email (it stops the transfer straight away, no sign-in needed), or contact ApparelHub support. Read-only.",
  inputSchema: z.object({ workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    // /partner/me carries the shop's address (host_url); no tool showed it.
    const me = await ctx.api.get('partner/me', { workspace: input.workspace, signal: ctx.signal });
    const role = isRecord(me) ? str(me, 'role') ?? 'none' : 'none';
    if (role !== 'client' && role !== 'shop') return { role: 'none' };
    const partner = isRecord(me) && isRecord(me.partner) ? me.partner : {};
    const brand = isRecord(partner.brand) ? partner.brand : {};
    const out: Record<string, unknown> = {
      role,
      shop_name: str(brand, 'display_name') ?? str(partner, 'display_name') ?? 'Your print shop',
      host_url: str(partner, 'host_url') ?? null,
    };
    if (role === 'client' && isRecord(me)) {
      out.allowed_provider_uuids = Array.isArray(me.allowed_provider_uuids) ? me.allowed_provider_uuids : [];
      if (typeof me.can_unlink === 'boolean') out.can_unlink = me.can_unlink;
    }
    if (role === 'shop' && isRecord(me) && typeof me.status === 'string') out.status = me.status;
    if (role === 'shop' && isRecord(me) && 'pending_transfer' in me) {
      // A transfer of this shop to another account, waiting for that account
      // to accept. Only the masked target and the expiry: never an id to act on.
      const t = isRecord(me.pending_transfer) ? me.pending_transfer : null;
      out.pending_transfer = t
        ? { to_email: str(t, 'to_email') ?? null, expires_at: str(t, 'expires_at') ?? null,
            accept_after: str(t, 'accept_after') ?? null }
        : null;
    }
    return out;
  },
});

export const connectPrintShop = defineTool({
  name: 'connect_print_shop',
  description:
    "Connect a store to the account's PRINT SHOP as its fulfillment provider (for a client linked to a local print shop, or the shop itself). No token or sign-in: the shop's production is already linked to the account. After this, build products on the shop's garments (browse_catalog / find_garments with the shop's name) and orders go to the shop's production queue. Returns not_a_print_shop_client when the account works with no print shop.",
  inputSchema: z.object({
    store_uuid: STORE_UUID,
    workspace: WORKSPACE,
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    // connect_fulfillment_provider needs an API token, and the print shop
    // has none, so an agent had no tool to attach the shop to a store.
    const me = await ctx.api.get('partner/me', { workspace: input.workspace, signal: ctx.signal });
    if (!isRecord(me) || (me.role !== 'client' && me.role !== 'shop')) {
      throw new AhError({
        code: 'not_a_print_shop_client',
        message: 'This account does not work with a print shop.',
        suggestion: 'Use connect_fulfillment_provider or start_channel_connect for other providers.',
      });
    }
    const partner = isRecord(me.partner) ? me.partner : {};
    const brand = isRecord(partner.brand) ? partner.brand : {};
    const shopName = str(brand, 'display_name') ?? str(partner, 'display_name');
    const raw = await ctx.api.get('merchandise/providers', { workspace: input.workspace, signal: ctx.signal });
    const providers = asArray(raw, 'providers', 'merchandise_providers').filter(isRecord);
    const allowed = asArray(isRecord(me) ? me.allowed_provider_uuids : undefined).map(String);
    // The platform names the print-shop provider after the shop for this account.
    const byName = providers.filter((p) => shopName && str(p, 'name') === shopName);
    const pick = byName.length === 1 ? byName[0] : providers.find((p) => allowed.length === 1 &&
      str(p, 'uuid') === allowed[0]);
    const providerUuid = pick ? str(pick, 'uuid') : undefined;
    if (!providerUuid) {
      throw new AhError({
        code: 'print_shop_provider_not_found',
        message: "The print shop's provider is not available to this account.",
        suggestion: 'Check with the print shop that its program is live, then try again.',
      });
    }
    await ctx.api.post(`store/create/merchandise_provider/${encodeURIComponent(providerUuid)}`, {
      body: { store_uuid: input.store_uuid },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return {
      connected: true,
      store_uuid: input.store_uuid,
      provider_uuid: providerUuid,
      provider_name: str(pick!, 'name') ?? shopName,
      view_url: viewUrl.store(input.store_uuid),
    };
  },
});

export const setupTools = [
  checkSetupReadiness,
  listConnectableProviders,
  connectFulfillmentProvider,
  connectPrintShop,
  getPrintShop,
  updatePrintShopSettings,
  connectSalesChannel,
  startChannelConnect,
  checkConnectionStatus,
  checkFulfillmentConnection,
];
