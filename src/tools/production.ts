import { z } from 'zod';
import { AhError } from '../errors.js';
import { defineTool, type ToolDef } from './registry.js';
import { asArray, isRecord, num, str, total } from '../util/shape.js';

// A print shop's agent works the shop's production queue: the jobs its clients'
// orders turn into. Generic names (production_job, job_kind) on purpose: a job
// is not always a garment.
//
// Two rules the descriptions carry, because the agent acts for a real shop with
// real buyers:
//   - Writes change what a buyer sees (status, tracking, a held order), so they
//     are confirmed with the user first.
//   - Print files are the short-lived signed links the platform returns, passed
//     through unchanged: never stored, re-hosted or shared publicly.

const enc = encodeURIComponent;

const WORKSPACE = z
  .string()
  .optional()
  .describe(
    "Workspace uuid of the print shop's account. Omit for a single-workspace shop; a team member of the shop account passes the shop's workspace.",
  );

const JOB_UUID = z.string().min(1).describe('Production job uuid (from list_production_jobs).');

const STATES = [
  'new',
  'accepted',
  'in_production',
  'printed',
  'shipped',
  'ready_for_pickup',
  'picked_up',
  'cancelled',
  'problem',
] as const;

/** Every action except `ship`, which has its own tool (tracking, one parcel, idempotent). */
const UPDATE_ACTIONS = [
  'accept',
  'start',
  'printed',
  'ready_for_pickup',
  'picked_up',
  'problem',
  'resume',
  'cancel',
] as const;

const PROBLEM_CODES = ['out_of_stock', 'file_unprintable', 'address_issue', 'other'] as const;

/** One job, as the agent needs it. `detail` adds the ship-to and the print files. */
function shapeJob(raw: unknown, detail = false): Record<string, unknown> {
  const j = isRecord(raw) ? raw : {};
  const snap = isRecord(j.snapshot) ? j.snapshot : {};
  const out: Record<string, unknown> = {
    job_uuid: str(j, 'uuid'),
    job_kind: str(j, 'job_kind') ?? 'garment',
    state: str(j, 'state'),
    order_ref: str(j, 'order_ref'),
    quantity: num(j, 'quantity'),
    // What to print, from the order's snapshot (style, color, size, print method).
    item: snap,
    placements: Array.isArray(j.placements) ? j.placements : [],
    // The ONLY actions valid now. Offer nothing else.
    allowed_actions: Array.isArray(j.allowed_actions) ? j.allowed_actions : [],
  };
  const tracking = str(j, 'tracking_number');
  if (tracking) {
    out.tracking = {
      tracking_number: tracking,
      carrier: str(j, 'carrier') ?? null,
      tracking_url: str(j, 'tracking_url') ?? null,
    };
  }
  const problem = str(j, 'problem_code');
  if (problem || str(j, 'problem_reason')) {
    out.problem = { code: problem ?? null, reason: str(j, 'problem_reason') ?? null };
  }
  if (detail) {
    // The only place the shop sees where to send it.
    out.recipient = isRecord(j.recipient) ? j.recipient : null;
    // Signed, short-lived links exactly as the platform returned them.
    out.print_files = isRecord(j.print_files) ? j.print_files : {};
  }
  return out;
}

export const listProductionJobs = defineTool({
  name: 'list_production_jobs',
  description:
    "For a PRINT SHOP account (get_print_shop role `shop`): the shop's production queue, oldest first. Each job is one order line to print: what to print (`item`), quantity, placements, state, and `allowed_actions`, the only actions valid now. Filter with `states` (e.g. [\"new\"] for work not yet accepted). The ship-to address and print files are NOT in the list: open a job with get_production_job. Read-only.",
  inputSchema: z.object({
    states: z
      .array(z.enum(STATES))
      .optional()
      .describe('Only jobs in these states. Omit for every state.'),
    limit: z.number().int().min(1).max(200).optional(),
    offset: z.number().int().min(0).optional(),
    workspace: WORKSPACE,
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.get('partner/jobs', {
      query: {
        state: input.states && input.states.length ? input.states.join(',') : undefined,
        limit: input.limit,
        offset: input.offset,
      },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    const jobs = asArray(raw, 'jobs').map((j) => shapeJob(j));
    return { jobs, total: total(raw, jobs.length) };
  },
});

export const getProductionJob = defineTool({
  name: 'get_production_job',
  description:
    "For a PRINT SHOP account: one production job in full, including the buyer's ship-to address (`recipient`) and the print files (`print_files`). The print-file links are signed and short-lived (about 7 days): use them to download the artwork for printing, and never post, store or share them anywhere public. The ship-to address is the buyer's personal data: use it only to send this order. Read-only.",
  inputSchema: z.object({ job_uuid: JOB_UUID, workspace: WORKSPACE }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const raw = await ctx.api.get(`partner/jobs/${enc(input.job_uuid)}`, {
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return { job: shapeJob(isRecord(raw) ? raw.job : undefined, true) };
  },
});

export const updateProductionJob = defineTool({
  name: 'update_production_job',
  description:
    "For a PRINT SHOP account: move one production job forward. `action` must be one of the job's `allowed_actions`: accept, start, printed, ready_for_pickup (pickup-only shops), picked_up, problem (needs `reason`; puts the buyer's order ON HOLD with that reason), resume (clears a problem), cancel (needs `reason`; the job will not be made). The buyer's order status follows right away. CONFIRM WITH THE USER before `problem` or `cancel`, and before marking a job done that wasn't. To ship, use ship_production_jobs (it takes the tracking number). Returns 409 invalid_transition when the action isn't allowed now.",
  inputSchema: z.object({
    job_uuid: JOB_UUID,
    action: z.enum(UPDATE_ACTIONS),
    reason: z
      .string()
      .min(1)
      .max(500)
      .optional()
      .describe('Required for problem and cancel: what is wrong, in words the buyer can read.'),
    problem_code: z.enum(PROBLEM_CODES).optional().describe('For problem only. Default other.'),
    workspace: WORKSPACE,
  }),
  annotations: { destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    if ((input.action === 'problem' || input.action === 'cancel') && !input.reason) {
      throw new AhError({
        code: 'bad_request',
        message: `${input.action} needs a reason.`,
        suggestion: 'Ask the user what is wrong, then pass it as reason.',
      });
    }
    const raw = await ctx.api.post(`partner/jobs/${enc(input.job_uuid)}/transition`, {
      body: {
        action: input.action,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.action === 'problem' && input.problem_code ? { problem_code: input.problem_code } : {}),
      },
      workspace: input.workspace,
      signal: ctx.signal,
    });
    return { jobs: asArray(raw, 'jobs').map((j) => shapeJob(j)) };
  },
});

export const shipProductionJobs = defineTool({
  name: 'ship_production_jobs',
  description:
    "For a PRINT SHOP account: mark one or more jobs SHIPPED in one parcel with its tracking number. The buyer's order shows the tracking right away. CONFIRM the tracking number (and carrier) with the user first: it is sent to the buyer. All or nothing. Safe to retry: jobs already shipped with the SAME tracking number are left as they are (`already_shipped`); a job shipped with a DIFFERENT tracking number is refused. Pickup-only shops don't ship: use update_production_job with ready_for_pickup.",
  inputSchema: z.object({
    job_uuids: z.array(JOB_UUID).min(1).max(50).describe('Jobs in this parcel.'),
    tracking_number: z.string().trim().min(1).max(100),
    carrier: z.string().trim().min(1).max(60).optional().describe('e.g. USPS, UPS, FedEx.'),
    tracking_url: z
      .string()
      .url()
      .startsWith('https://')
      .optional()
      .describe('Carrier tracking link (https only).'),
    workspace: WORKSPACE,
  }),
  annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    // Idempotent per tracking number: the platform refuses to ship an already
    // shipped job, so a retry would fail. Read each job first and ship only the
    // ones still to go.
    const uuids = [...new Set(input.job_uuids)];
    const alreadyShipped: string[] = [];
    const toShip: string[] = [];
    for (const uuid of uuids) {
      const raw = await ctx.api.get(`partner/jobs/${enc(uuid)}`, {
        workspace: input.workspace,
        signal: ctx.signal,
      });
      const job = isRecord(raw) && isRecord(raw.job) ? raw.job : {};
      if (str(job, 'state') === 'shipped') {
        if (str(job, 'tracking_number') === input.tracking_number) {
          alreadyShipped.push(uuid);
          continue;
        }
        throw new AhError({
          code: 'already_shipped_differently',
          message: `Job ${uuid} was already shipped with a different tracking number.`,
          suggestion: 'Check the parcel with the user; a shipped job keeps its tracking number.',
        });
      }
      toShip.push(uuid);
    }
    let shipped: Record<string, unknown>[] = [];
    if (toShip.length) {
      const raw = await ctx.api.post('partner/jobs/ship', {
        body: {
          job_uuids: toShip,
          tracking_number: input.tracking_number,
          ...(input.carrier ? { carrier: input.carrier } : {}),
          ...(input.tracking_url ? { tracking_url: input.tracking_url } : {}),
        },
        workspace: input.workspace,
        signal: ctx.signal,
      });
      shipped = asArray(raw, 'jobs').map((j) => shapeJob(j));
    }
    return {
      shipped,
      already_shipped: alreadyShipped,
      tracking_number: input.tracking_number,
    };
  },
});

const DTF_ACTIONS = ['preview', 'batch', 'list', 'get', 'unbatch', 'mark_printed', 'export'] as const;

function shapeIndex(row: unknown): Record<string, unknown> {
  const r = isRecord(row) ? row : {};
  return {
    index: num(r, 'index') ?? null,
    job_uuid: str(r, 'job_uuid') ?? null,
    order_ref: str(r, 'order_ref') ?? null,
    placement: str(r, 'placement') ?? null,
    copy: num(r, 'copy') ?? null,
    item: str(r, 'item') ?? null,
  };
}

function shapeSheet(s: unknown): Record<string, unknown> {
  const r = isRecord(s) ? s : {};
  const exp = isRecord(r.export) ? r.export : {};
  const prev = isRecord(r.preview) ? r.preview : {};
  const out: Record<string, unknown> = {
    sheet_uuid: str(r, 'uuid') ?? null,
    length_in: num(r, 'length_in') ?? null,
    utilization_pct: num(r, 'utilization_pct') ?? null,
    export_state: str(exp, 'state') ?? null,
    index: asArray(r, 'index').map(shapeIndex),
  };
  // Short-lived signed links, passed through, never stored. The preview shows
  // each transfer's "#n" so the shop can match it to the index.
  const file = str(exp, 'url');
  if (file) out.print_file_url = file;
  const preview = str(prev, 'url');
  if (preview) out.preview_url = preview;
  return out;
}

function shapeBatch(b: unknown): Record<string, unknown> {
  const r = isRecord(b) ? b : {};
  return {
    batch_uuid: str(r, 'batch_uuid') ?? null,
    state: str(r, 'state') ?? null,
    jobs: asArray(r, 'jobs'),
    sheets: asArray(r, 'sheets').map(shapeSheet),
  };
}

export const batchDtfJobs = defineTool({
  name: 'batch_dtf_jobs',
  description:
    "For a PRINT SHOP account that presses with DTF: lay the shop's ACCEPTED DTF production jobs onto gang sheets so they print together. `action`: `preview` shows the plan (sheets and the numbered index of which job each transfer belongs to) and changes nothing; `batch` makes the sheets and moves those jobs to in_production; `list` / `get` (needs `batch_uuid`) show batches; `unbatch` undoes a batch that isn't printed yet (its jobs go back to accepted); `mark_printed` marks the sheet printed (its jobs become printed; can't be undone afterwards); `export` queues the 300 dpi print file (pass `confirm_warnings` only after showing the user any warnings), then `get` it later for `print_file_url`, a short-lived link to hand to the user, never stored. Only DTF jobs are ever included; `job_uuids` limits it to some jobs. Each transfer is numbered top to bottom so the shop can match pressed transfers to jobs. CONFIRM WITH THE USER before `batch`, `unbatch` and `mark_printed`: they change job status the shop's clients see.",
  inputSchema: z.object({
    action: z.enum(DTF_ACTIONS),
    job_uuids: z
      .array(z.string().min(1))
      .min(1)
      .max(200)
      .optional()
      .describe('preview/batch only: just these accepted DTF jobs. Omit for all of them.'),
    batch_uuid: z.string().min(1).optional().describe('get / unbatch / mark_printed / export: the batch.'),
    sheet_uuid: z.string().min(1).optional().describe('export only: one sheet of the batch. Omit for all.'),
    confirm_warnings: z.boolean().optional().describe('export only: true after the user saw the warnings.'),
    workspace: WORKSPACE,
  }),
  annotations: { destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    const opts = { workspace: input.workspace, signal: ctx.signal };
    const needsBatch = ['get', 'unbatch', 'mark_printed', 'export'].includes(input.action);
    if (needsBatch && !input.batch_uuid) {
      throw new AhError({
        code: 'bad_request',
        message: `${input.action} needs batch_uuid.`,
        suggestion: "Call batch_dtf_jobs with action 'list' to find the batch.",
      });
    }
    const id = enc(input.batch_uuid ?? '');
    switch (input.action) {
      case 'preview':
      case 'batch': {
        const raw = await ctx.api.post('partner/dtf-batches', {
          body: { dry_run: input.action === 'preview', ...(input.job_uuids ? { job_uuids: input.job_uuids } : {}) },
          ...opts,
        });
        if (input.action === 'preview') {
          const r = isRecord(raw) ? raw : {};
          return {
            preview: true,
            jobs: asArray(r, 'jobs'),
            film: isRecord(r.film) ? r.film : null,
            sheets: asArray(r, 'sheets').map((s) => {
              const sr = isRecord(s) ? s : {};
              return {
                length_in: num(sr, 'length_in') ?? null,
                utilization_pct: num(sr, 'utilization_pct') ?? null,
                index: asArray(sr, 'index').map(shapeIndex),
              };
            }),
          };
        }
        return { batch: shapeBatch(isRecord(raw) ? raw.batch : null) };
      }
      case 'list': {
        const raw = await ctx.api.get('partner/dtf-batches', opts);
        return { batches: asArray(raw, 'batches').map(shapeBatch) };
      }
      case 'get': {
        const raw = await ctx.api.get(`partner/dtf-batches/${id}`, opts);
        return { batch: shapeBatch(isRecord(raw) ? raw.batch : null) };
      }
      case 'unbatch': {
        const raw = await ctx.api.post(`partner/dtf-batches/${id}/unbatch`, { body: {}, ...opts });
        const r = isRecord(raw) ? raw : {};
        return { unbatched: r.unbatched === true, jobs_returned: asArray(r, 'jobs_returned') };
      }
      case 'mark_printed': {
        const raw = await ctx.api.post(`partner/dtf-batches/${id}/printed`, { body: {}, ...opts });
        return { batch: shapeBatch(isRecord(raw) ? raw.batch : null) };
      }
      case 'export': {
        const raw = await ctx.api.post(`partner/dtf-batches/${id}/export`, {
          body: {
            ...(input.sheet_uuid ? { sheet_uuid: input.sheet_uuid } : {}),
            ...(input.confirm_warnings ? { confirm_warnings: true } : {}),
          },
          ...opts,
        });
        return { exports: asArray(raw, 'exports') };
      }
    }
  },
});

export const productionTools: ToolDef[] = [
  listProductionJobs,
  getProductionJob,
  updateProductionJob,
  shipProductionJobs,
  batchDtfJobs,
];
