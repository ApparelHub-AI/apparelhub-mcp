import { z } from 'zod';
import { defineTool, type ToolDef } from './registry.js';
import { AhError } from '../errors.js';
import { asArray, isRecord, str } from '../util/shape.js';
import { runGenerationWithFallback } from '../image/generate.js';
import {
  augmentPromptForTransparency,
  buildIterationPrompt,
  COLLECTION_CAPABLE_SOURCES,
  EDIT_CAPABLE_SOURCES,
  fallbackLadder,
  MAX_CONCEPTS,
  normalizeSource,
} from '../knowledge/sources.js';
import type { ToolContext } from './context.js';

// Design workflows (tool spec §2 + §3.5). design_apparel is the atomic workflow (generate ->
// key transparency -> optional text check); generate_image / process_transparency /
// verify_design_text are the composable split primitives. The transparency + OCR steps run
// locally (spec §0); when the local toolchain is missing they degrade with a clear notice.

const sizeEnum = z.enum(['1024x1024', '1024x1792', '1792x1024']);
const styleEnum = z.enum(['photoreal', 'vector', 'abstract', 'auto']);

// Min long-side a keyed design is upscaled back to after the tight crop, so it clears the QC
// gate's low-resolution threshold (min side < 600 = block, < 1000 = warn) for typical aspects and
// matches ship_product's placed-path floor (so no double upscale). See processTransparencyImpl.
const RESOLUTION_FLOOR = 2000;

export async function resolveImageUrl(
  ctx: ToolContext,
  imageUuid: string,
  workspace?: string,
): Promise<string> {
  const raw = await ctx.api.get('images/generated', {
    query: { limit: 100 },
    workspace,
    signal: ctx.signal,
  });
  for (const img of asArray(raw, 'images', 'generated', 'designs')) {
    const uuid = str(img, 'uuid', 'design_uuid', 'id');
    if (uuid === imageUuid) {
      const url = str(img, 'url', 'full_url', 'image_url');
      if (url) return url;
    }
  }
  throw new AhError({
    code: 'not_found',
    message: `Could not resolve a URL for image ${imageUuid}.`,
    suggestion: 'Pass image_url explicitly, or verify the image_uuid with list_my_designs.',
  });
}

interface TransparencyOutcome {
  image_uuid: string;
  image_url: string;
  has_true_alpha: boolean;
  premultiplied_white: boolean;
  corners_clean: boolean;
  /** True only when the keyed result has clean (transparent) corners. False means the design
   *  may still print with part of its background: read `warning` before shipping it. */
  transparency_clean: boolean;
  /** Fraction of the keyed design that is transparent, when it could be measured. */
  transparent_ratio?: number;
  /** `none` = the design already had real transparency, so nothing was keyed (crop + size only). */
  keying_mode: 'box' | 'dominance' | 'none';
  note?: string;
  warning?: string;
}

/** Below this transparent fraction the keyer found no background at all (same floor the
 *  platform keyer uses before it refuses with `no_background_found`). */
const MIN_KEYED_TRANSPARENT_RATIO = 0.02;

interface TransparencyOptions {
  mode?: 'box' | 'dominance';
  force?: boolean;
}

async function processTransparencyImpl(
  ctx: ToolContext,
  imageUuid: string,
  imageUrl: string | undefined,
  workspace: string | undefined,
  opts: TransparencyOptions = {},
): Promise<TransparencyOutcome> {
  const url = imageUrl ?? (await resolveImageUrl(ctx, imageUuid, workspace));
  await ctx.progress.report(25, 'Downloading design...');
  const inPath = await ctx.imaging.downloadToTemp(url);
  await ctx.progress.report(50, 'Keying background to transparency...');

  let keyingMode: 'box' | 'dominance' | 'none' = opts.mode ?? 'box';
  let note: string | undefined;
  let t;
  // The platform now removes the background at generation, and not always a green one: it picks
  // a key colour that contrasts with the artwork (magenta behind a green subject). Such a design
  // arrives here already transparent. Keying it AGAIN is not a no-op: its transparent corners
  // fail the green sanity check, the dominance fallback below then sweeps every green-dominant
  // pixel, and the green subject the platform deliberately preserved is cleared. An image model
  // cannot produce real alpha, so transparent corners mean the background is already gone and
  // only the crop + resolution steps are still wanted. An explicit mode or force is respected.
  const pre =
    opts.mode === undefined && !opts.force ? await ctx.imaging.imageStats(inPath) : undefined;
  const alreadyTransparent =
    pre !== undefined &&
    pre.has_alpha &&
    pre.transparent_ratio >= MIN_KEYED_TRANSPARENT_RATIO &&
    pre.corner_alpha.length > 0 &&
    pre.corner_alpha.every((a) => a === 0);
  try {
    if (alreadyTransparent) {
      keyingMode = 'none';
      note =
        'This design already had a transparent background (the platform removes it at generation), so nothing was keyed. It was cropped to the artwork and sized for print.';
      t = await ctx.imaging.makeTransparent(inPath, { cropOnly: true });
    } else {
      t = await ctx.imaging.makeTransparent(inPath, { mode: opts.mode ?? 'box', force: opts.force });
    }
  } catch (err) {
    // Self-heal the single most common failure: the AI produced a tinted / muted green (not pure
    // #00FF00), so the box keyer's sanity check refused it. Green-DOMINANCE keying strips a tinted
    // green screen safely — it only clears pixels where green clearly outweighs red AND blue, so
    // charcoal / white / warm art is preserved. Only auto-fall-back when the caller didn't pin a
    // mode or force (respect an explicit choice). This keeps an unattended run from dead-ending.
    if (
      err instanceof AhError &&
      err.code === 'chroma_background' &&
      opts.mode === undefined &&
      !opts.force
    ) {
      keyingMode = 'dominance';
      // Only claimed below once the result is verified clean (an internal platform ticket).
      note =
        'The generator produced a tinted/muted green background (not pure #00FF00), so the standard keyer was blocked. Re-keyed in green-dominance mode, which strips a tinted green screen safely. If the design contains intentionally bright-green or lime elements, verify they were not affected (verify_design_quality).';
      await ctx.progress.report(55, 'Tinted background — re-keying in dominance mode...');
      t = await ctx.imaging.makeTransparent(inPath, { mode: 'dominance' });
    } else {
      await ctx.imaging.cleanup([inPath]);
      throw err;
    }
  }

  // Verify the key actually happened BEFORE anything is uploaded (an internal platform ticket). The
  // keyer exits 3 ("written, corners not clear") for both a mostly-keyed design whose artwork
  // touches a corner AND a design where it removed nothing at all. The second case is real:
  // a yellow-lime screen (#CBCD5C) is not green-dominant (G barely exceeds R), so the
  // dominance fallback cleared 0 pixels, and the old code upscaled + uploaded the untouched
  // opaque square and returned a success payload claiming it had been re-keyed safely.
  const stats = await ctx.imaging.imageStats(t.outputPath);
  const transparentRatio = stats?.transparent_ratio;
  const nothingKeyed =
    transparentRatio !== undefined
      ? transparentRatio < MIN_KEYED_TRANSPARENT_RATIO
      : !t.cornersClean; // could not measure: unclean corners are the only evidence we have
  if (nothingKeyed) {
    await ctx.imaging.cleanup([inPath, t.outputPath]);
    const pct = transparentRatio !== undefined ? `${(transparentRatio * 100).toFixed(1)}%` : 'unmeasured';
    throw new AhError({
      code: 'transparency_not_applied',
      message:
        `Background removal did not remove the background: after ${keyingMode}-mode keying the design is still opaque ` +
        `(transparent: ${pct}, corners not clear). Nothing was uploaded; the original design is unchanged.`,
      suggestion:
        keyingMode === 'none'
          ? 'The design reported transparency but none survived the crop. Regenerate it, or upload an already-transparent file with upload_design.'
          : keyingMode === 'dominance'
          ? 'The background is likely not green at all (for example a yellow-lime), so green-dominance keying cannot see it. Regenerate the design on a pure #00FF00 background, or upload an already-transparent file with upload_design.'
          : 'The background does not match the key colour. Regenerate the design on a pure #00FF00 background, retry with background_mode=dominance for a tinted green, or upload an already-transparent file with upload_design.',
    });
  }
  let warning: string | undefined;
  if (!t.cornersClean) {
    // Partially keyed. Usable, but never framed as a clean success.
    warning =
      'Transparency is NOT clean: at least one corner of the keyed design is still opaque, so part of the background may print as a visible block. Inspect it (verify_design_quality) before using it on a product.';
    note = undefined; // the note asserts a clean result, which this one does not show
  }

  // Resolution floor after keying: the flood-fill + tight-crop can shrink a design below the QC
  // gate's low-resolution threshold (a 1024x1024 design keyed + cropped to its artwork bbox came
  // out 847x596 — min side 596 < 600, which made verify_design_quality BLOCK and an unattended run
  // SKIP the NORWAY passport wallet forever). Upscale the keyed result to a usable floor (Lanczos,
  // white-premultiplied) so QC passes and the design is print-ready; ship_product bumps it further
  // for large print areas. No-op + no extra work when the crop stayed large enough.
  const outPaths = [inPath, t.outputPath];
  let keyedPath = t.outputPath;
  try {
    const hi = await ctx.imaging.ensureResolution(t.outputPath, RESOLUTION_FLOOR);
    if (hi.upscaled) {
      keyedPath = hi.outputPath;
      outPaths.push(hi.outputPath);
    }
  } catch {
    // A resolution upscale is best-effort — never fail transparency over it; ship_product's
    // placed-path resolution net is the backstop.
  }

  await ctx.progress.report(80, 'Uploading transparent design...');
  const bytes = await ctx.imaging.readBytes(keyedPath);
  const form = new FormData();
  // Uint8Array.from gives an ArrayBuffer-backed view (a valid BlobPart under TS 6's narrowed types).
  form.append('image', new Blob([Uint8Array.from(bytes)], { type: 'image/png' }), 'transparent.png');
  const res = await ctx.api.post(`images/generated/${encodeURIComponent(imageUuid)}/transform`, {
    multipart: form,
    workspace,
    signal: ctx.signal,
  });
  await ctx.imaging.cleanup(outPaths);
  await ctx.progress.report(100, 'Transparency complete.');
  return {
    image_uuid: str(res, 'image_uuid', 'uuid') ?? imageUuid,
    image_url: str(res, 'url', 'image_url') ?? url,
    has_true_alpha: stats ? stats.has_alpha && stats.transparent_ratio > 0 : true,
    premultiplied_white: true,
    corners_clean: t.cornersClean,
    transparency_clean: t.cornersClean,
    ...(transparentRatio !== undefined ? { transparent_ratio: transparentRatio } : {}),
    keying_mode: keyingMode,
    ...(note ? { note } : {}),
    ...(warning ? { warning } : {}),
  };
}

interface TextOutcome {
  /** `null` = UNKNOWN (OCR could not run), not "no text". See verifyTextImpl. */
  has_text: boolean | null;
  detected_text: string;
  spelled_correctly: boolean | null;
  confidence: number;
  note?: string;
}

/** Below this mean OCR confidence (0-100) we report the text but refuse to
 *  return a spelling verdict. Chosen from measured separation: garbage on a
 *  distorted design scored 24, clean reads 96. */
const OCR_VERDICT_MIN_CONFIDENCE = 70;

function normalizeText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export async function verifyTextImpl(
  ctx: ToolContext,
  imageUuid: string,
  imageUrl: string | undefined,
  expectedText: string | undefined,
  workspace: string | undefined,
): Promise<TextOutcome> {
  const url = imageUrl ?? (await resolveImageUrl(ctx, imageUuid, workspace));
  const p = await ctx.imaging.downloadToTemp(url);
  const ocr = await ctx.imaging.ocr(p);
  await ctx.imaging.cleanup([p]);
  const detected = ocr.text;
  const hasText = normalizeText(detected).length > 0;

  if (!ocr.available) {
    // UNKNOWN, not false. When tesseract is missing, `detected` is '' and the
    // old code derived has_text=false from it — asserting "this design contains no
    // text" when we never looked. An agent then skipped spell-checking a design
    // that plainly had text on it, which is worse than saying nothing: a confident
    // wrong answer is acted on, an honest null is checked.
    return {
      has_text: null,
      detected_text: '',
      spelled_correctly: null,
      confidence: 0,
      note: 'Local OCR (tesseract) is not available here, so it is UNKNOWN whether this design contains text — this is not a "no text" result. Install tesseract, or have the calling agent read the design image directly to verify any spelling.',
    };
  }
  // A low score means the engine read SOMETHING but could not read it well --
  // typically the stylized display and script faces merch designs are built
  // from. Measured on a distorted design: garbage came back at 24, correct
  // reads at 96. Turning a 24 into `spelled_correctly: false` would assert a
  // misspelling on a perfectly good design, which is the same confident-wrong
  // failure the UNKNOWN branch above exists to prevent -- just inverted. An
  // agent acts on a confident wrong answer; it re-checks an honest null.
  const conf = typeof ocr.confidence === 'number' ? ocr.confidence : null;
  const unreliable = hasText && conf !== null && conf < OCR_VERDICT_MIN_CONFIDENCE;
  if (unreliable) {
    return {
      has_text: true,
      detected_text: detected,
      spelled_correctly: null,
      confidence: conf / 100,
      note:
        `OCR read this design at ${Math.round(conf)}% confidence, too low to judge spelling from ` +
        '— stylized lettering commonly reads as gibberish. This is UNKNOWN, not a misspelling: ' +
        'read the design image yourself to confirm the text.',
    };
  }

  let spelledCorrectly: boolean | null = null;
  let note: string | undefined;
  if (expectedText) {
    spelledCorrectly = normalizeText(detected).includes(normalizeText(expectedText));
  } else if (hasText) {
    note = 'No expected_text provided; detected text is returned for the agent to verify.';
  }
  return {
    has_text: hasText,
    detected_text: detected,
    spelled_correctly: spelledCorrectly,
    confidence: conf !== null ? conf / 100 : 0.7,
    note,
  };
}

/** What the platform decided and did at generation, passed through as-is, plus one plain
 *  sentence when it generated from its own rewrite instead of the caller's words. */
function platformReport(g: {
  print_ready?: Record<string, unknown>;
  design_intent?: Record<string, unknown>;
  background_state?: string;
  prompt_improvement?: Record<string, unknown>;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (g.design_intent) out.design_intent = g.design_intent;
  if (g.print_ready) out.print_ready = g.print_ready;
  if (g.background_state) out.background_state = g.background_state;
  if (g.prompt_improvement?.applied === true) {
    out.prompt_rewritten =
      'The prompt named or depicted the product, so the image model was sent prompt_improvement.improved_prompt instead of your wording (naming a product makes image models draw the product). Judge this design against improved_prompt. The product you named is in design_intent.garment.';
  }
  return out;
}

/** print_ready reasons after which there is no key-colour background left to remove. Returns
 *  the warning to attach, or undefined when keying may proceed. */
function unkeyableReason(printReady: Record<string, unknown> | undefined): string | undefined {
  const reason = str(printReady, 'reason');
  if (reason === 'fake_transparency_checkerboard') {
    const message = str(printReady, 'message');
    return (
      'Not print-ready (fake_transparency_checkerboard): a checkered "transparency" pattern is drawn into this design and would print on the product. ' +
      (message ? `${message} ` : '') +
      'Generate again, describing only the artwork. Transparency was not applied.'
    );
  }
  if (reason === 'scene_on_key_cropped' || reason === 'full_scene_intent') {
    return (
      `The platform stored this design as a full scene (${reason}), so it is opaque on purpose and will print as a rectangle. ` +
      'Transparency was not applied. If isolated artwork was wanted, generate again describing only the subject.'
    );
  }
  return undefined;
}

// --- Split primitives ---

export const generateImage = defineTool({
  name: 'generate_image',
  description:
    'Generate a design image (split primitive of design_apparel). The platform decides the background from the prompt and reports it: isolated artwork (a logo, lettering, a character) comes back with its background already removed, while a full scene, poster or all-over pattern is left exactly as written. Read print_ready, background_state and design_intent on the result, and call process_transparency only when the design needs a transparent background and print_ready.applied is not true. Rate-limit errors are classified (model_rate_limited = one model\'s provider vs platform_rate_limited = this key\'s ApparelHub throttle vs request_not_sent = the call never reached ApparelHub), and fallback_trail shows any model substitutions. ' +
    'When the platform has advice on the prompt it is returned as prompt_improvement. It is advice with one exception: when the prompt names or depicts the product ("a hoodie with a wolf on it"), the image model is sent improved_prompt instead of your wording, because naming a product makes image models draw the product. The result then has prompt_improvement.applied true and a prompt_rewritten note; pass prompt_improvement "skip" to keep your wording. If its issues include "brand_brief", the prompt describes a whole brand, collection or storefront rather than one design, and improved_prompt is the single strongest design EXTRACTED from it: either generate that one design, or keep the brief and call again with concepts (4 is a good default) to get a themed set from one generation. To keep the brief, send prompt_improvement.cleaned_brief as the prompt when it is present: it is the whole brief rewritten as artwork, with the garment and product words removed, because a brief that describes the shirt gets pictures of shirts back. Without one, the platform replaces product words in a brief or concepts request before generating. If print_ready.garment_prompt is true, the prompt still named the product: check that the design is artwork, not a picture of the product, before building from it. ' +
    'With concepts > 1 this still returns ONE image; the other designs from the same generation are saved to the workspace and read with get_design_collection(image_uuid).',
  inputSchema: z.object({
    prompt: z.string().min(1),
    source: z
      .string()
      .optional()
      .describe('Explicit model name, or omit to auto-pick (Nano Banana; OpenAI for abstract).'),
    size: sizeEnum
      .optional()
      .describe(
        'Output shape. 1024x1024 = square; 1024x1792 = tall/portrait (phone cases, posters, banners); 1792x1024 = wide/landscape (mugs, laptop sleeves, wide banners). Pick to match the product\'s print area — full-bleed goods like phone cases want a tall design that fills the whole area, or the mockup pads/crops it. To re-shape an EXISTING design without spending another generation, use fit_aspect instead.',
      ),
    style: styleEnum.optional(),
    augment_prompt_for_transparency: z
      .boolean()
      .optional()
      .describe('Add the solid-green-background hint so the background can be keyed out (default true).'),
    prompt_improvement: z
      .enum(['advisory', 'skip'])
      .optional()
      .describe(
        'Leave unset (advisory) for ordinary work. "skip" keeps your exact wording when the prompt names or depicts the product; a background instruction may still be added and the background is still removed for isolated artwork. Use it when the wording itself was approved by the user.',
      ),
    auto_key: z
      .boolean()
      .optional()
      .describe(
        'Leave unset for ordinary work. false sends the prompt exactly as written and removes no background: use it for an all-over or full-bleed design, or when you want the raw image. It also turns off the green-background hint unless augment_prompt_for_transparency is set true.',
      ),
    no_fallback: z
      .boolean()
      .optional()
      .describe(
        'Disable the model-fallback ladder. By default a rate-limited/transient model transparently retries with a different model (see fallback_trail); set true to fail on the chosen source alone.',
      ),
    concepts: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe(
        `How many distinct design concepts to ask ONE generation for. Leave unset (1) for ordinary work. Raise it when the prompt is a whole brand or collection brief you want to keep (prompt_improvement reports "brand_brief"): the model is asked for a themed set instead of one image. Send prompt_improvement.cleaned_brief as the prompt when present. Capped at ${MAX_CONCEPTS} (ask for more and you get ${MAX_CONCEPTS}); the model may return fewer. Only sources whose supports_collection is true can do it (Nano Banana today); on any other source, including one the fallback ladder moved to, it is silently reduced to 1 and this tool says so in a warning. Costs ONE image generation either way, because it is one model call; the extra designs cost nothing. Each extra design carries the product name and retail description the model wrote for it.`,
      ),
    workspace: z.string().optional(),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const concepts =
      input.concepts !== undefined && input.concepts > 1 ? Math.min(input.concepts, MAX_CONCEPTS) : undefined;
    // auto_key: false means "as written, nothing removed". Appending the green hint by default
    // would then produce a green-framed image that nothing keys, so the default flips with it.
    const augment = input.augment_prompt_for_transparency ?? input.auto_key !== false;
    const prompt = augment ? augmentPromptForTransparency(input.prompt) : input.prompt;
    // Normalize a near-miss source (case/spelling) to its canonical name, or reject it clearly (#70).
    const source = input.source !== undefined ? normalizeSource(input.source) : undefined;
    const sources = fallbackLadder({ style: input.style, source });
    const started = Date.now();
    const g = await runGenerationWithFallback(
      ctx.api,
      {
        prompt,
        source: sources[0]!,
        sources,
        size: input.size,
        workspace: input.workspace,
        noFallback: input.no_fallback,
        concepts,
        autoKey: input.auto_key,
        promptImprovement: input.prompt_improvement,
      },
      { progress: ctx.progress, signal: ctx.signal },
    );
    const out: Record<string, unknown> = {
      image_uuid: g.image_uuid,
      image_url: g.image_url,
      source_used: g.source_used,
      fallback_trail: g.fallback_trail,
      generation_latency_ms: Date.now() - started,
    };
    if (g.prompt_improvement) out.prompt_improvement = g.prompt_improvement;
    Object.assign(out, platformReport(g));
    if (concepts !== undefined) {
      out.concepts_requested = concepts;
      if (COLLECTION_CAPABLE_SOURCES.has(g.source_used)) {
        // The worker marks the primary complete BEFORE it saves the siblings, so a read made the
        // instant this returns can come back short. Say so rather than let an empty list read as
        // "the model made one design".
        out.collection_note =
          'The other designs from this generation are saved separately. Read them with get_design_collection(image_uuid). They are written just after this design completes, so if the list is empty or short right now, wait a few seconds and read again before concluding the model made fewer.';
      } else {
        out.warning =
          `${g.source_used} cannot answer with a collection, so concepts was reduced to 1 and this is a single design.` +
          (g.fallback_trail.length > 0
            ? ' The fallback ladder moved off the collection-capable model; retry with source "Nano Banana" and no_fallback: true if the set matters.'
            : ' Use source "Nano Banana" for a collection.');
      }
    }
    return out;
  },
});

export const processTransparency = defineTool({
  name: 'process_transparency',
  description:
    'Key a solid background out of a generated image to true RGBA transparency (flood-fill + enclosed-region sweep + tight crop) and upload the result. Runs server-side (Python + Pillow). If the generator produced a tinted/muted green instead of pure #00FF00, it auto-recovers by re-keying in green-dominance mode (safe for art with no bright-green/lime elements). Returns a NEW image_uuid plus keying_mode.',
  inputSchema: z.object({
    image_uuid: z.string().min(1),
    image_url: z.string().url().optional().describe('The image URL, if known (else resolved from the uuid).'),
    background_mode: z
      .enum(['auto', 'box', 'dominance'])
      .optional()
      .describe(
        'How to detect the background. auto (default): box-key a pure-green screen, else auto-recover in dominance mode for a tinted/muted green. box: strict pure-#00FF00 keying (best for colorful designs with warm/lime elements). dominance: green-dominance keying, robust to tinted green screens (safe when the design has no bright-green/lime elements).',
      ),
    force: z
      .boolean()
      .optional()
      .describe(
        'Bypass the pure-green safety check and box-key anyway. Use only when you have visually confirmed the palette has no colors near the green background.',
      ),
    workspace: z.string().optional(),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const mode = input.background_mode === 'auto' ? undefined : input.background_mode;
    return processTransparencyImpl(ctx, input.image_uuid, input.image_url, input.workspace, {
      mode,
      force: input.force,
    });
  },
});

export const verifyDesignText = defineTool({
  name: 'verify_design_text',
  description:
    'Read the text in a design with local OCR (tesseract) when available, so the agent can confirm spelling. Advisory: pass expected_text to get a match verdict, otherwise the detected text is returned for visual review. has_text is null when OCR is unavailable, meaning UNKNOWN — not "no text"; read the design image yourself in that case.',
  inputSchema: z.object({
    image_uuid: z.string().min(1),
    image_url: z.string().url().optional(),
    expected_text: z.string().optional(),
    workspace: z.string().optional(),
  }),
  annotations: { readOnlyHint: true, openWorldHint: true },
  handler: async (input, ctx) =>
    verifyTextImpl(ctx, input.image_uuid, input.image_url, input.expected_text, input.workspace),
});

// --- Atomic workflows ---

export const designApparel = defineTool({
  name: 'design_apparel',
  description:
    'End-to-end apparel design with the platform lessons baked in: solid-green-background prompt, transparency keying, and (optionally) a local text check. Returns ready-to-use design(s). Streams progress. Set needs_transparency=false for all-over-print products. Rate-limit errors are classified (model_rate_limited = one model\'s provider vs platform_rate_limited = this key\'s ApparelHub throttle vs request_not_sent = the call never reached ApparelHub), and each design\'s fallback_trail shows any model substitutions. This GENERATES new artwork — when the merchant already owns the file (a logo, a brand mark, a cleared cover), use upload_design instead and do not regenerate their mark.',
  inputSchema: z.object({
    prompt: z.string().min(1),
    count: z.number().int().positive().max(4).optional(),
    garment_type: z.string().optional().describe('Hints source selection.'),
    style: styleEnum.optional(),
    needs_transparency: z.boolean().optional(),
    verify_text: z.boolean().optional(),
    source: z.string().optional(),
    no_fallback: z
      .boolean()
      .optional()
      .describe(
        'Disable the model-fallback ladder. By default a rate-limited/transient model transparently retries with a different model (per-design fallback_trail); set true to fail on the chosen source alone.',
      ),
    workspace: z.string().optional(),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    const count = input.count ?? 1;
    const needsTransparency = input.needs_transparency ?? true;
    const verifyText = input.verify_text ?? true;
    // Normalize a near-miss source (case/spelling) to its canonical name, or reject it clearly (#70).
    const source = input.source !== undefined ? normalizeSource(input.source) : undefined;
    const sources = fallbackLadder({ style: input.style, source });
    const designs: Record<string, unknown>[] = [];

    for (let i = 0; i < count; i += 1) {
      await ctx.progress.report(Math.round((i / count) * 100), `Design ${i + 1} of ${count}...`);
      // Ask for the green background ONLY when we are going to key it out.
      // This was unconditional, so `needs_transparency: false` — the
      // all-over-print case the tool description explicitly tells you to use —
      // produced a green-framed image that nothing then keyed, and the merchant
      // got a design with a green border printed edge to edge. It also made our
      // own boilerplate the bulk of the prompt for designs that never needed it,
      // which is half of the prompt-length problem.
      const prompt = needsTransparency
        ? augmentPromptForTransparency(input.prompt)
        : input.prompt.trim();
      const gen = await runGenerationWithFallback(
        ctx.api,
        {
          prompt,
          source: sources[0]!,
          sources,
          workspace: input.workspace,
          noFallback: input.no_fallback,
          // needs_transparency=false is this tool's all-over-print switch. The platform now
          // decides the background from the prompt, so a bare "sleeping cat illustration" meant
          // for a pillow would be read as isolated artwork and come back keyed, printing as a
          // cat on bare white fabric. Saying all_over keeps the prompt and the background as
          // they are, which is what this branch has always promised.
          ...(needsTransparency ? {} : { intent: 'all_over' as const }),
        },
        { progress: ctx.progress, signal: ctx.signal },
      );

      const design: Record<string, unknown> = {
        design_uuid: gen.image_uuid,
        design_url: gen.image_url,
        source_used: gen.source_used,
        fallback_trail: gen.fallback_trail,
        transparency_clean: false,
        ...(gen.prompt_improvement ? { prompt_improvement: gen.prompt_improvement } : {}),
        ...platformReport(gen),
      };

      // The platform stored an opaque scene, or flagged a painted checkerboard. Neither has a
      // key-colour background left to remove, and the local keyer's green-dominance fallback
      // would clear foliage or grass out of a scene and report a re-key. Keep the design as the
      // platform stored it and say why.
      const unkeyable = needsTransparency ? unkeyableReason(gen.print_ready) : undefined;
      if (unkeyable) {
        design.warning = unkeyable;
      } else if (needsTransparency) {
        try {
          const t = await processTransparencyImpl(ctx, gen.image_uuid, gen.image_url, input.workspace);
          design.design_uuid = t.image_uuid;
          design.design_url = t.image_url;
          design.transparency_clean = t.corners_clean;
          design.keying_mode = t.keying_mode;
          if (t.note) design.transparency_note = t.note;
          if (t.warning) design.warning = t.warning;
        } catch (err) {
          // Never abort an otherwise-good design over the keying step in an unattended run.
          // process_transparency already auto-recovers a tinted-green background (dominance mode),
          // so reaching here means the keyer genuinely couldn't finish (missing toolchain, or a
          // hard keyer failure) — keep the raw design + a clear flag so the pipeline continues and
          // the agent can decide. Transient / auth errors (platform_rate_limited,
          // upstream_unavailable, auth_required, download_failed, ...) still surface so a
          // scheduled run RETRIES rather than silently shipping an unkeyed design.
          const degradable =
            err instanceof AhError &&
            (err.code === 'local_tool_unavailable' ||
              err.code === 'transparency_failed' ||
              err.code === 'transparency_not_applied');
          if (degradable) {
            const e = err as AhError;
            design.transparency_clean = false;
            design.keying_mode = 'box';
            design.warning = `Transparency not applied (${e.code}): ${e.message} ${e.suggestion ?? ''}`.trim();
          } else {
            throw err;
          }
        }
      }

      if (verifyText) {
        const v = await verifyTextImpl(
          ctx,
          String(design.design_uuid),
          String(design.design_url),
          undefined,
          input.workspace,
        );
        design.text_verified = {
          has_text: v.has_text,
          detected_text: v.detected_text,
          spelled_correctly: v.spelled_correctly,
        };
      }

      designs.push(design);
    }

    await ctx.progress.report(100, 'Done.');
    return { designs };
  },
});

export const iterateDesign = defineTool({
  name: 'iterate_design',
  description:
    'Generate a variation of an existing design via img2img (e.g. "make the cactus blue"). Almost every source supports editing; only Google Imagen 4 is text-to-image-only (rejected). Multi-reference edits (several source images) work on Seedream, Flux 2 Pro, and Wan; slow-model edits return 202 and are polled automatically.',
  inputSchema: z.object({
    source_design_uuid: z.string().min(1),
    change_description: z.string().min(1),
    preserve: z.array(z.enum(['composition', 'subject', 'style'])).optional(),
    source: z.string().optional().describe('Editing source (default Nano Banana).'),
    no_fallback: z
      .boolean()
      .optional()
      .describe(
        'Disable the model-fallback ladder. By default a rate-limited/transient editing model transparently retries with another edit-capable model (see fallback_trail); set true to fail on the chosen source alone.',
      ),
    workspace: z.string().optional(),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    // Normalize a near-miss source (case/spelling) to its canonical name, or reject it clearly (#70).
    const source = normalizeSource(input.source ?? 'Nano Banana');
    // Almost every source can edit; only a text-to-image-only source (Google Imagen 4) is a hard
    // error, not a silent switch, so the user learns their choice is invalid for editing.
    if (!EDIT_CAPABLE_SOURCES.has(source)) {
      throw new AhError({
        code: 'unprocessable',
        message: `Source "${source}" is text-to-image only and cannot edit. Pick any other source (e.g. Nano Banana, Seedream, Flux).`,
      });
    }
    const preserve = input.preserve ?? ['composition', 'subject'];
    const prompt = buildIterationPrompt(input.change_description, preserve);
    // Edit-only ladder: the two edit-capable models, chosen source first.
    const sources = fallbackLadder({ source, edit: true });
    const g = await runGenerationWithFallback(
      ctx.api,
      {
        prompt,
        source: sources[0]!,
        sources,
        sourceImageUuid: input.source_design_uuid,
        workspace: input.workspace,
        noFallback: input.no_fallback,
      },
      { progress: ctx.progress, signal: ctx.signal },
    );
    return {
      design_uuid: g.image_uuid,
      design_url: g.image_url,
      source_used: g.source_used,
      fallback_trail: g.fallback_trail,
    };
  },
});

// Common aspect ratios for print-on-demand goods. A plain string is also accepted (the platform
// validates "W:H"), but the enum steers the agent to the shapes real products need.
const aspectEnum = z.enum(['1:1', '9:16', '16:9', '4:5', '3:4', '4:3', '2:3', '3:2']);

export const fitAspect = defineTool({
  name: 'fit_aspect',
  description:
    'Fit an EXISTING design image to a target aspect ratio without generating a new one. mode="pad" letterboxes it onto a background (keeps the whole design, nothing cropped); mode="crop" center-crops (trims the edges to fill the shape). QUOTA-FREE: this reshapes an existing image and does NOT consume an image-generation credit. Use to adapt a square design to a product\'s print area (e.g. a tall 9:16 for a phone case or poster, a wide 16:9 for a mug or banner). Returns a NEW design (image uuid + url). Note: for an AI-generated EXTENSION of the borders (outpainting) instead of a flat pad/crop, generate a new image with generate_image at the target size — that DOES use the image-generation quota.',
  inputSchema: z.object({
    image_uuid: z.string().min(1).describe('The uuid of an existing design to reshape (from generate_image / list_my_designs).'),
    aspect: z
      .union([aspectEnum, z.string().regex(/^\d+:\d+$/, 'Use "W:H", e.g. "9:16".')])
      .describe('Target aspect ratio as "W:H". Common: 9:16 tall (phone cases, posters), 16:9 wide (mugs, banners), 1:1 square, 4:5 portrait.'),
    mode: z
      .enum(['pad', 'crop'])
      .default('pad')
      .describe('pad (default): letterbox onto a background, keeping the whole design (nothing lost). crop: center-crop to fill the shape, trimming the edges.'),
    background: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/, 'Use a #RRGGBB hex color, e.g. "#FFFFFF".')
      .optional()
      .describe('Fill color for the padded bars as #RRGGBB (pad mode only; ignored for crop). Defaults to transparent/white on the platform when omitted.'),
    workspace: z.string().optional(),
  }),
  annotations: { openWorldHint: true },
  handler: async (input, ctx) => {
    // Default in the handler body (not only via the zod .default) so the mode is correct whether
    // called through the registry's safeParse dispatch or directly — matches the repo's pattern of
    // resolving defaults in-handler (e.g. augment_prompt_for_transparency ?? true).
    const mode = input.mode ?? 'pad';
    const res = await ctx.api.post(
      `images/generated/${encodeURIComponent(input.image_uuid)}/fit-aspect`,
      {
        body: {
          aspect: input.aspect,
          mode,
          ...(input.background ? { background: input.background } : {}),
        },
        workspace: input.workspace,
        signal: ctx.signal,
      },
    );
    // The route returns { image: { uuid, url, title, created }, source_image_uuid, aspect, mode, dimensions }.
    const image = isRecord(res) && isRecord(res.image) ? res.image : res;
    return {
      image_uuid: str(image, 'uuid', 'image_uuid', 'id'),
      image_url: str(image, 'url', 'image_url', 'full_url'),
      source_image_uuid: str(res, 'source_image_uuid') ?? input.image_uuid,
      aspect: str(res, 'aspect') ?? input.aspect,
      mode: str(res, 'mode') ?? mode,
      dimensions: isRecord(res) ? res.dimensions : undefined,
    };
  },
});

// ---------------------------------------------------------------------------
// Design lifecycle: archive / restore / delete
//
// Parity with the product lifecycle (archive_product / restore_product / delete_product).
// Archiving is a PATCH with {archived: bool}; deletion is refused with 409 while any live
// product still uses the design, so archive is the safe default for retiring one.
// ---------------------------------------------------------------------------

const enc = encodeURIComponent;

async function setDesignArchived(
  ctx: ToolContext,
  designUuid: string,
  archived: boolean,
  workspace?: string,
): Promise<Record<string, unknown>> {
  const raw = await ctx.api.patch(`images/generated/${enc(designUuid)}`, {
    body: { archived },
    workspace,
    signal: ctx.signal,
  });
  const image = isRecord(raw) && isRecord(raw.image) ? raw.image : raw;
  return {
    design_uuid: str(image, 'uuid', 'image_uuid', 'id') ?? designUuid,
    archived,
    title: str(image, 'title'),
  };
}

export const archiveDesign = defineTool({
  name: 'archive_design',
  description:
    'Archive a design so it stops showing in the default gallery listing. Reversible with ' +
    'restore_design, and safe: it never touches products that already use the design. This is ' +
    'the right way to retire an unwanted or orphan design. Prefer it over delete_design unless ' +
    'the design must be removed permanently. Find orphan designs first with ' +
    'list_my_designs(on_products=false).',
  inputSchema: z.object({
    design_uuid: z.string().min(1).describe('The design uuid to archive.'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => setDesignArchived(ctx, input.design_uuid, true, input.workspace),
});

export const restoreDesign = defineTool({
  name: 'restore_design',
  description:
    'Restore a previously archived design so it appears in the default gallery listing again. ' +
    'List archived designs with list_my_designs(archived=true).',
  inputSchema: z.object({
    design_uuid: z.string().min(1).describe('The design uuid to restore.'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { idempotentHint: true, openWorldHint: true },
  handler: async (input, ctx) => setDesignArchived(ctx, input.design_uuid, false, input.workspace),
});

export const deleteDesign = defineTool({
  name: 'delete_design',
  description:
    'Permanently delete a design and its stored files. Irreversible. Refused with ' +
    'design_in_use if any live product still uses the design, in which case archive_design is ' +
    'the safe alternative. Use archive_design unless the design genuinely must be erased.',
  inputSchema: z.object({
    design_uuid: z.string().min(1).describe('The design uuid to delete permanently.'),
    workspace: z.string().optional().describe('Workspace uuid (agency accounts).'),
  }),
  annotations: { destructiveHint: true, openWorldHint: true },
  handler: async (input, ctx) => {
    let raw: unknown;
    try {
      raw = await ctx.api.del(`images/generated/${enc(input.design_uuid)}`, {
        workspace: input.workspace,
        signal: ctx.signal,
      });
    } catch (err) {
      // The platform refuses the delete (409) while a live product references the design.
      // Re-code it so the agent gets the actionable remedy instead of a generic conflict.
      if (err instanceof AhError && err.httpStatus === 409) {
        throw new AhError({
          httpStatus: 409,
          code: 'design_in_use',
          message: err.message,
          suggestion:
            'A live product still uses this design, so it was not deleted. Call ' +
            'archive_design to retire it safely, or remove it from those products first.',
        });
      }
      throw err;
    }
    const out: Record<string, unknown> = { design_uuid: input.design_uuid, deleted: true };
    const freed = isRecord(raw) ? raw.freed_bytes : undefined;
    if (typeof freed === 'number') out.freed_bytes = freed;
    return out;
  },
});

export const designTools: ToolDef[] = [
  generateImage,
  processTransparency,
  verifyDesignText,
  designApparel,
  iterateDesign,
  fitAspect,
  archiveDesign,
  restoreDesign,
  deleteDesign,
];
