// Structured error contract (tool spec §9). Tools never throw raw exceptions across
// the MCP boundary — every failure becomes one of these shapes. Error codes are kept
// intentionally BROAD (spec §12 Q2): enough for an agent to decide "retry vs. surface
// to the user", not 40 codes nobody remembers.

export interface ToolErrorShape {
  code: string;
  message: string;
  retry_after?: number;
  suggestion?: string;
  /** For model_rate_limited: the MODEL whose provider throttled (e.g. "Nano Banana"). */
  source?: string;
}

export interface AhErrorInit {
  code: string;
  message: string;
  retryAfter?: number;
  suggestion?: string;
  httpStatus?: number;
  /** For model_rate_limited: the model name whose provider is throttling. */
  source?: string;
  /**
   * The API's own error code, when the broad `code` above deliberately generalises
   * it (e.g. every 409 maps to `conflict`). Lets a tool branch on the specific
   * condition without narrowing the broad code that other callers already match.
   * INTERNAL: not part of the agent-facing error payload.
   */
  apiCode?: string;
}

export class AhError extends Error {
  readonly code: string;
  readonly retryAfter?: number;
  readonly suggestion?: string;
  readonly httpStatus?: number;
  readonly source?: string;
  /** The API's specific error code when `code` is a deliberate generalisation. */
  readonly apiCode?: string;

  constructor(init: AhErrorInit) {
    super(init.message);
    this.name = 'AhError';
    this.code = init.code;
    this.retryAfter = init.retryAfter;
    this.suggestion = init.suggestion;
    this.httpStatus = init.httpStatus;
    this.source = init.source;
    this.apiCode = init.apiCode;
  }

  toPayload(): { error: ToolErrorShape } {
    const error: ToolErrorShape = { code: this.code, message: this.message };
    if (this.retryAfter !== undefined) error.retry_after = this.retryAfter;
    if (this.suggestion) error.suggestion = this.suggestion;
    if (this.source) error.source = this.source;
    return { error };
  }
}

export function toErrorPayload(err: unknown): { error: ToolErrorShape } {
  if (err instanceof AhError) return err.toPayload();
  const message = err instanceof Error ? err.message : String(err);
  return { error: { code: 'internal_error', message } };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

function extractField(body: unknown, key: string): string | undefined {
  if (isRecord(body) && typeof body[key] === 'string') {
    const s = (body[key] as string).trim();
    return s || undefined;
  }
  return undefined;
}

function extractNumber(body: unknown, key: string): number | undefined {
  if (isRecord(body) && typeof body[key] === 'number' && Number.isFinite(body[key])) {
    return body[key] as number;
  }
  return undefined;
}

function extractMessage(body: unknown): string | undefined {
  if (typeof body === 'string' && body.trim()) return body.trim();
  if (isRecord(body)) {
    for (const k of ['message', 'error', 'detail', 'description']) {
      const v = body[k];
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
  }
  return undefined;
}

export function parseRetryAfter(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const asNumber = Number(header);
  if (Number.isFinite(asNumber)) return Math.max(0, asNumber);
  const asDate = Date.parse(header);
  if (!Number.isNaN(asDate)) return Math.max(0, Math.round((asDate - Date.now()) / 1000));
  return undefined;
}

// Some 400s are STRUCTURED refusals rather than malformed requests: the platform
// names a specific condition and returns the data needed to satisfy it. For these
// the generic "check field names and values" advice is actively wrong — there is
// no offending field — and collapsing them to `bad_request` throws away the one
// thing an agent could branch on. Each entry below states the REAL next step.
const STRUCTURED_BAD_REQUESTS: Record<string, { suggestion: string; fallbackMessage: string }> = {
  empty_variant_selection: {
    fallbackMessage: 'No variants were selected.',
    suggestion:
      'You sent an empty variant list. Pick from `available_variants` in the response body and ' +
      'retry with 2-3 specific variant ids. If your own filter produced the empty list, fix that ' +
      'first — resending the same request will fail identically.',
  },
  no_buildable_variants: {
    fallbackMessage: 'None of the requested variants are buildable.',
    suggestion:
      'Re-pick from `available_colors` / `available_sizes` / `available_variants` in the response ' +
      'body and retry.',
  },
  placement_constraint: {
    fallbackMessage: 'The provider refuses this combination of print placements.',
    suggestion:
      'Retry with fewer placements, front first. `requested_placements`, `attempted_placements` ' +
      'and `max_placements` in the body describe what is allowed. Do not resend the same set.',
  },
  knit_options_unavailable: {
    fallbackMessage: 'This garment is knitted, and yarn colours could not be read from the design.',
    suggestion:
      'This garment is KNITTED, not printed: the artwork is reproduced in yarn, so it must have ' +
      'clear, solid areas of colour (gradients and fine detail do not survive). Use a simpler, ' +
      'higher-contrast design within `max_colors`, or choose a printed garment. `available_colors` ' +
      'in the body lists the yarns the provider offers.',
  },
  store_name_required: {
    fallbackMessage: 'A store name is required to create a new store.',
    suggestion:
      'No store was created. If the account already has the store the user means (list_my_stores), ' +
      'connect into it by passing its store_uuid instead of creating another. Only when the user ' +
      'wants a NEW store: ask them what to call it and retry with that name. Do not invent one.',
  },
};

// Map an HTTP status + parsed body into a broad, memorable AhError (api-contract §5).
export function mapHttpError(
  status: number,
  body: unknown,
  retryAfterHeader?: string | null,
): AhError {
  const message = extractMessage(body);
  const errorCode = extractField(body, 'error'); // sometimes a code string like "workspace_forbidden"
  const capability = extractField(body, 'capability');

  if (status === 400) {
    // `error_code` is read as well as `error`: the API is not uniform about which key carries
    // the code (see the 409 branch), and matching one spelling silently loses the other.
    const badRequestCode = [errorCode, extractField(body, 'error_code')].find(
      (c) => c !== undefined && STRUCTURED_BAD_REQUESTS[c] !== undefined,
    );
    const structured = badRequestCode ? STRUCTURED_BAD_REQUESTS[badRequestCode] : undefined;
    if (structured) {
      return new AhError({
        httpStatus: status,
        code: badRequestCode as string,
        message: message ?? structured.fallbackMessage,
        suggestion: structured.suggestion,
      });
    }
    return new AhError({
      httpStatus: status,
      code: 'bad_request',
      message: message ?? 'The request was rejected as malformed.',
      suggestion: 'Check field names and values; the API usually names the offending field.',
    });
  }
  if (status === 401) {
    return new AhError({
      httpStatus: status,
      code: 'auth_required',
      message: message ?? 'API key missing or invalid.',
      suggestion:
        'Verify APPARELHUB_API_KEY (generate one at https://apparelhub.ai/developer/api-keys). Keys are environment-scoped.',
    });
  }
  if (status === 402) {
    // The account is frozen read-only because the owner's plan lapsed. An agent
    // cannot resolve this itself, and WHERE the owner resolves it depends on who
    // bills them: sending a Shopify-billed merchant to apparelhub.ai is a dead
    // end, because we never took their card. Read the provider off the body
    // rather than assuming (an internal platform epic).
    const billingProvider = extractField(body, 'billing_provider');
    const billingUrl = extractField(body, 'billing_url');
    const where =
      billingProvider === 'shopify'
        ? `their Shopify admin${billingUrl ? ` (${billingUrl})` : ''}`
        : `Billing on ApparelHub${billingUrl ? ` (${billingUrl})` : ''}`;
    return new AhError({
      httpStatus: status,
      code: 'account_suspended',
      message: message ?? 'This account is read-only: its plan is not active.',
      suggestion:
        'Do not retry: a 402 does not clear until the plan is fixed. Reads still work, so you ' +
        'can keep inspecting stores, products, designs, and orders. Tell the ACCOUNT OWNER to ' +
        `sort the plan out in ${where}. Inbound storefront orders are held, not dropped, and ` +
        'release automatically once the plan is active.',
    });
  }
  if (status === 403 && errorCode === 'seat_limit_reached') {
    // Not a permissions problem, so the generic "this key lacks scope" advice
    // would send the caller looking in entirely the wrong place.
    return new AhError({
      httpStatus: status,
      code: 'seat_limit_reached',
      message: message ?? 'This plan has no seats left.',
      suggestion:
        'The plan includes a fixed number of seats and they are all in use, counting pending ' +
        'invites. Remove a member to free one, or have the account owner move to a plan with ' +
        'more seats. Retrying the invite will keep failing.',
    });
  }
  if (status === 403 && errorCode === 'workspace_forbidden') {
    return new AhError({
      httpStatus: status,
      code: 'workspace_forbidden',
      message: 'This key or account cannot act in the requested workspace.',
      suggestion: 'Target a workspace this account can act in (see list_my_workspaces).',
    });
  }
  if (status === 403 && errorCode === 'feature_unavailable') {
    // A PLAN entitlement gate, not a permissions problem: the key and its role are
    // fine, the account's tier simply does not include the feature. "This key lacks
    // scope" would send the caller to audit key scopes that were never involved.
    return new AhError({
      httpStatus: status,
      code: 'feature_unavailable',
      message: message ?? "This account's plan does not include the requested feature.",
      suggestion:
        'Not a key or permissions problem — do not audit key scopes and do not retry with a ' +
        'different key or workspace. The feature is not in this account\'s plan; the ACCOUNT ' +
        'OWNER has to upgrade. Retrying identically will keep failing.',
    });
  }
  if (status === 403 && (errorCode === 'forbidden' || capability)) {
    return new AhError({
      httpStatus: status,
      code: 'forbidden',
      message: capability
        ? `This key's workspace role lacks the "${capability}" capability.`
        : (message ?? 'Forbidden.'),
      suggestion: 'The role assigned to this key does not permit this action.',
    });
  }
  if (status === 403 && !errorCode && !capability) {
    // The API's own 403s ALWAYS carry an `error` code. A 403 whose body has only a
    // `message` did not come from the API at all — an edge layer (WAF / CDN / gateway)
    // rejected the request before it ever arrived. The most common trigger is a large
    // binary upload body being pattern-matched as an attack.
    //
    // This is the same trap the seat_limit_reached branch above guards against, and it
    // has bitten a real user: the tool reported a scope problem, so the API key's
    // permissions were audited while the request was actually being dropped at the edge.
    // Nothing about the key, role, or workspace is wrong, so none of the usual
    // permission remedies apply.
    return new AhError({
      httpStatus: status,
      code: 'blocked_upstream',
      message: message ?? 'The request was blocked before it reached ApparelHub.',
      suggestion:
        'NOT a key or permissions problem — do not audit key scopes and do not retry with a ' +
        'different key or workspace. An edge security layer rejected the request before it ' +
        'reached the API, most often a large binary upload body. Retrying it identically will ' +
        'keep failing. If this was an image upload, a smaller image may succeed. Report it with ' +
        'the tool name and the approximate payload size.',
    });
  }
  if (status === 403) {
    // An `error` code we do not have a branch for. Report what the API said rather than
    // asserting a specific cause — the code and message are the reliable signal.
    return new AhError({
      httpStatus: status,
      code: 'forbidden',
      message: message ?? 'Forbidden.',
      suggestion:
        `The API refused this action${errorCode ? ` (${errorCode})` : ''}. Read the message for ` +
        'the specific reason before changing anything — it is usually a role or scope limit on ' +
        'this key, but confirm that from the message rather than assuming it.',
    });
  }
  if (status === 404 && errorCode === 'workspace_not_found') {
    return new AhError({
      httpStatus: status,
      code: 'workspace_not_found',
      message: 'The requested workspace does not exist.',
      suggestion: 'Resolve the workspace uuid from list_my_workspaces before scoping with workspace=.',
    });
  }
  if (status === 404) {
    return new AhError({
      httpStatus: status,
      code: 'not_found',
      message: message ?? 'The requested resource was not found.',
    });
  }
  if (status === 409) {
    // Preserve the API's own conflict code when it gave one. Collapsing every 409
    // to `conflict` threw away the only thing a caller could branch on, and the
    // code was doubly unrecoverable: it was folded into `message` ONLY when the
    // body had no message of its own, so the discriminator vanished precisely in
    // the well-formed case. An optimistic-concurrency refusal and "this design is
    // still in use" are different conditions with different remedies.
    //
    // `error_code` is read as well as `error` because the API is not uniform: the
    // structured 400s use `error`, while newer endpoints report `error_code`.
    // Matching only one spelling makes the branch silently stop working.
    const conflictCode = errorCode ?? extractField(body, 'error_code');
    return new AhError({
      httpStatus: status,
      // The broad code is UNCHANGED on purpose. Callers already branch on
      // `conflict` (a resumed upload treats it as benign), so narrowing it here
      // would silently reroute existing behaviour.
      code: 'conflict',
      message: message ?? conflictCode ?? 'The request conflicts with the current state.',
      apiCode: conflictCode,
      // The platform's own suggestion wins when it sent one (ai#1687: a print-shop
      // confirm_not_needed says to submit instead, which the generic advice hid).
      suggestion:
        extractField(body, 'suggestion') ??
        'Inspect the conflict and surface it to the user; do not force past it.',
    });
  }
  if (status === 422) {
    return new AhError({
      httpStatus: status,
      code: 'unprocessable',
      message: message ?? 'The request was semantically rejected.',
    });
  }
  if (status === 429) {
    // Honest attribution (epic #66 phase 2): a 429 is one of THREE different things, and an agent
    // must be able to tell them apart.
    if (errorCode === 'provider_rate_limited') {
      // A FULFILLMENT PROVIDER (Printify, Gelato) throttled a credential check or
      // catalog call (platform contract:
      // {"error": "provider_rate_limited", "provider": "<name>", "retry_after": <seconds>}).
      // ApparelHub accepted the request fine and this key is not throttled, so
      // backing off the key -- the advice the platform_rate_limited branch gives --
      // would be acting on a wrong diagnosis.
      const provider = extractField(body, 'provider');
      return new AhError({
        httpStatus: status,
        code: 'provider_rate_limited',
        source: provider,
        message: provider
          ? `${provider} is rate limiting us right now.`
          : (message ?? 'The fulfillment provider is rate limiting us right now.'),
        retryAfter: extractNumber(body, 'retry_after') ?? parseRetryAfter(retryAfterHeader),
        suggestion:
          'Wait retry_after seconds and retry the SAME request. Do not ask the user for a new credential: this is the provider throttling us, not a bad token and not ApparelHub\'s request throttle.',
      });
    }
    if (errorCode === 'model_rate_limited') {
      // A specific MODEL's upstream provider throttled the generation (platform contract:
      // {"error": "model_rate_limited", "source": "<model name>", "retry_after": <seconds>}).
      // ApparelHub itself accepted the request fine.
      const source = extractField(body, 'source');
      return new AhError({
        httpStatus: status,
        code: 'model_rate_limited',
        source,
        message: source
          ? `The "${source}" model's provider is rate limiting generations right now.`
          : (message ?? 'A model provider is rate limiting generations right now.'),
        retryAfter: extractNumber(body, 'retry_after') ?? parseRetryAfter(retryAfterHeader),
        suggestion:
          'Retry with a DIFFERENT source — the built-in fallback ladder does this automatically. This is the model provider throttling, not ApparelHub\'s request throttle.',
      });
    }
    // ApparelHub's own per-key request throttle (the API Gateway usage plan on this key).
    return new AhError({
      httpStatus: status,
      code: 'platform_rate_limited',
      message: message ?? 'This API key hit ApparelHub\'s request-rate limit.',
      retryAfter: parseRetryAfter(retryAfterHeader) ?? 1,
      suggestion:
        'Back off and retry after the retry_after window. Switching models will NOT help: every model call rides the same key and endpoint. Do not keep hammering.',
    });
  }
  if (status === 502 && extractField(body, 'error_code') === 'provider_resubmit_refused') {
    // A provider-failed order was resubmitted (submit_order_to_fulfillment / confirm_order)
    // and the fulfillment provider refused it AGAIN. The 502 status is the API being honest
    // about where the refusal came from, not a gateway hiccup: the generic 5xx branch below
    // would tell the agent to "retry shortly", and retrying without a change on the
    // provider account fails identically. The order is unchanged and still flagged, nothing
    // was charged, no second provider order exists.
    return new AhError({
      httpStatus: status,
      code: 'provider_refused',
      message: message ?? 'The fulfillment provider refused to take the order again.',
      apiCode: 'provider_resubmit_refused',
      suggestion:
        'Not transient: do NOT retry. The message is the provider\'s own reason (usually billing, ' +
        'e.g. no payment method on the merchant\'s provider account). The order is unchanged, still ' +
        'flagged with needs_attention, and nothing was charged. Tell the user the reason, let them fix ' +
        'it on their provider account, then resubmit the SAME order once they say it is done.',
    });
  }
  if (status >= 500) {
    return new AhError({
      httpStatus: status,
      code: 'upstream_unavailable',
      message: message ?? `The ApparelHub API returned ${status}.`,
      suggestion: 'Transient upstream issue; retry shortly.',
    });
  }
  return new AhError({
    httpStatus: status,
    code: 'http_error',
    message: message ?? `Unexpected HTTP ${status}.`,
  });
}
