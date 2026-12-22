import { z } from 'zod'
import { FOLIO_METHODS, FOLIO_NOTIFICATIONS } from './constants.ts'
import type { WbMethodName } from './constants.ts'
import {
  jsonObjectSchema,
  modelRoleSchema,
  presetKindSchema,
  presetOverrideSchema,
  reasoningEffortSchema,
  requestIdSchema,
  taskKindSchema,
} from './common.ts'

/*
 * Request schemas come in two flavours:
 *  - `*InputSchema`  what a caller (browser gateway, pipeline) supplies;
 *  - `*ParamsSchema` what goes on the wire. For streaming methods this adds the
 *    `requestId` that the ACP client generates (the SDK client cannot see the
 *    JSON-RPC id of an in-flight request).
 * Schemas are plain (non-strict) objects: unknown keys are dropped on parse so
 * a newer peer can add fields without breaking an older one.
 */

// ───────────────────────── _folio/complete ─────────────────────────

export const completeInputSchema = z.object({
  /** Completion preset id. Omitted: the backend's default completion preset. */
  preset: z.string().min(1).optional(),
  /** Workspace override of that preset (§8). */
  presetOverride: presetOverrideSchema.optional(),
  /** Text before the cursor. */
  prefix: z.string(),
  /** Text after the cursor. */
  suffix: z.string().optional(),
  /** Context pack (style summary, reference snippets, terms), stable content first for prefix caching. */
  pack: z.string().optional(),
  /** Candidate snippets picked by the local BM25 search (3 per request, §9.1). */
  candidates: z
    .array(z.object({ source: z.string().optional(), text: z.string() }))
    .optional(),
  maxTokens: z.number().int().positive().max(8192).optional(),
  stop: z.array(z.string()).max(16).optional(),
  /** Model role name or a concrete backend model id; overrides the preset. */
  model: z.string().min(1).optional(),
  /** Omitted: `off` (see `DEFAULT_COMPLETE_REASONING_EFFORT`). `auto` leaves the field unset. */
  reasoningEffort: reasoningEffortSchema.optional(),
})
export const completeParamsSchema = completeInputSchema.extend({ requestId: requestIdSchema })
export const completeResultSchema = z.object({
  text: z.string(),
  stopReason: z.enum(['stop', 'max_tokens', 'cancelled']).optional(),
  /** Optional latency metrics for completion responses. */
  firstTokenMs: z.number().nonnegative().optional(),
  totalMs: z.number().nonnegative().optional(),
})
export type CompleteInput = z.infer<typeof completeInputSchema>
export type CompleteParams = z.infer<typeof completeParamsSchema>
export type CompleteResult = z.infer<typeof completeResultSchema>

// ───────────────────────── _folio/task ─────────────────────────

export const taskInputSchema = z.object({
  kind: taskKindSchema,
  preset: z.string().min(1).optional(),
  presetOverride: presetOverrideSchema.optional(),
  /** Kind specific input (screenshots + subtitles, chapter text, ...). Local file paths only (§3.3). */
  input: jsonObjectSchema,
  /** JSON Schema the `output` must satisfy. */
  outputSchema: jsonObjectSchema.optional(),
  model: z.string().min(1).optional(),
  /**
   * Omitted or `auto`: use the configured default model effort.
   * That default is `auto` when unset, and then the field is left off the model call.
   */
  reasoningEffort: reasoningEffortSchema.optional(),
})
export const taskParamsSchema = taskInputSchema.extend({ requestId: requestIdSchema })
export const taskResultSchema = z.object({
  /** Conforms to `outputSchema` when one was given. */
  output: z.unknown(),
})
export type TaskInput = z.infer<typeof taskInputSchema>
export type TaskParams = z.infer<typeof taskParamsSchema>
export type TaskResult = z.infer<typeof taskResultSchema>

// ───────────────────────── _folio/task: subtitle-correction ─────────────────────────
// Input and output of one correction batch. Lines are numbered from 0 inside the batch, so the
// caller decides what a number means; the model only echoes them.

/** At most this many lines travel in one `_folio/task` `subtitle-correction` request. */
export const SUBTITLE_CORRECTION_MAX_LINES = 200
/** At most this many characters of line text travel in one request; the caller pages past it. */
export const SUBTITLE_CORRECTION_MAX_CHARS = 12_000

export const subtitleCorrectionLineSchema = z.object({
  n: z.number().int().nonnegative(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
})
export type SubtitleCorrectionLine = z.infer<typeof subtitleCorrectionLineSchema>

export const subtitleCorrectionInputSchema = z.object({
  segments: z.array(subtitleCorrectionLineSchema).min(1).max(SUBTITLE_CORRECTION_MAX_LINES),
})
export type SubtitleCorrectionInput = z.infer<typeof subtitleCorrectionInputSchema>

/** Only the lines the model changed. An empty list means every line was already correct. */
export const subtitleCorrectionOutputSchema = z.object({
  segments: z.array(z.object({ n: z.number().int().nonnegative(), text: z.string().min(1) })).max(SUBTITLE_CORRECTION_MAX_LINES),
})
export type SubtitleCorrectionOutput = z.infer<typeof subtitleCorrectionOutputSchema>

// ───────────────────────── _folio/transcribe ─────────────────────────

export const transcribeInputSchema = z.object({
  /** Local path of the audio (or video) file. */
  path: z.string().min(1),
  language: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
})
export const transcribeParamsSchema = transcribeInputSchema.extend({ requestId: requestIdSchema })
export const transcriptSegmentSchema = z.object({
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  text: z.string(),
})
export const transcribeResultSchema = z.object({
  segments: z.array(transcriptSegmentSchema),
  language: z.string().optional(),
})
export type TranscribeInput = z.infer<typeof transcribeInputSchema>
export type TranscribeParams = z.infer<typeof transcribeParamsSchema>
export type TranscriptSegment = z.infer<typeof transcriptSegmentSchema>
export type TranscribeResult = z.infer<typeof transcribeResultSchema>

// ───────────────────────── _folio/ocr ─────────────────────────

export const ocrParamsSchema = z.object({
  /** Local path of the image. */
  path: z.string().min(1),
  language: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
})
/** Pixels in the source image, origin at the top-left corner. */
export const boundingBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number().nonnegative(),
  height: z.number().nonnegative(),
})
export const ocrBlockSchema = z.object({
  text: z.string(),
  bbox: boundingBoxSchema,
  confidence: z.number().min(0).max(1).optional(),
})
export const ocrResultSchema = z.object({ blocks: z.array(ocrBlockSchema) })
export type OcrParams = z.infer<typeof ocrParamsSchema>
export type OcrBlock = z.infer<typeof ocrBlockSchema>
export type OcrResult = z.infer<typeof ocrResultSchema>

// ───────────────────────── _folio/presets/* ─────────────────────────

export const presetsListParamsSchema = z.object({ kind: presetKindSchema.optional() })
export const presetInfoSchema = z.object({
  id: z.string().min(1),
  kind: presetKindSchema,
  name: z.string(),
  description: z.string().optional(),
})
export const presetsListResultSchema = z.object({ presets: z.array(presetInfoSchema) })
export const presetsGetParamsSchema = z.object({ kind: presetKindSchema, id: z.string().min(1) })
export const presetsGetResultSchema = z.object({
  preset: presetInfoSchema.extend({
    /**
     * The preset file that is in effect: Markdown with YAML frontmatter and `## ` sections (§8).
     * A workspace override replaces this; otherwise it is the built-in preset.
     */
    content: z.string(),
    /** Built-in preset file, present when it differs from `content`. Used by "restore default". */
    builtinContent: z.string().optional(),
  }),
})
export type PresetsListParams = z.infer<typeof presetsListParamsSchema>
export type PresetInfo = z.infer<typeof presetInfoSchema>
export type PresetsListResult = z.infer<typeof presetsListResultSchema>
export type PresetsGetParams = z.infer<typeof presetsGetParamsSchema>
export type PresetsGetResult = z.infer<typeof presetsGetResultSchema>

// ───────────────────────── _folio/models/list, _folio/roles/set ─────────────────────────

export const modelsListParamsSchema = z.object({})
export const modelInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  provider: z.string().optional(),
  capabilities: z.object({
    image: z.boolean().optional(),
    audio: z.boolean().optional(),
    reasoning: z.boolean().optional(),
    tools: z.boolean().optional(),
  }),
  contextWindow: z.number().int().positive().optional(),
})
export const modelRolesSchema = z.partialRecord(modelRoleSchema, z.string().min(1))
export const modelsListResultSchema = z.object({
  models: z.array(modelInfoSchema),
  /** Current role assignment, if the backend tracks one. */
  roles: modelRolesSchema.optional(),
})
export const rolesSetParamsSchema = z.object({ roles: modelRolesSchema })
export const rolesSetResultSchema = z.object({})
export type ModelsListParams = z.infer<typeof modelsListParamsSchema>
export type ModelInfo = z.infer<typeof modelInfoSchema>
export type ModelRoles = z.infer<typeof modelRolesSchema>
export type ModelsListResult = z.infer<typeof modelsListResultSchema>
export type RolesSetParams = z.infer<typeof rolesSetParamsSchema>
export type RolesSetResult = z.infer<typeof rolesSetResultSchema>

// ───────────────────────── notifications ─────────────────────────

/** `_folio/complete/delta`: one streamed piece of a completion. */
export const completeDeltaSchema = z.object({
  requestId: requestIdSchema,
  index: z.number().int().nonnegative(),
  text: z.string(),
})
/** `_folio/task/progress`: progress of `_folio/task` and `_folio/transcribe`. */
export const taskProgressSchema = z.object({
  requestId: requestIdSchema,
  stage: z.string().optional(),
  /** 0..1 */
  progress: z.number().min(0).max(1).optional(),
  message: z.string().optional(),
})
/**
 * `_folio/message/abandoned`: the backend retried, so the message already streamed
 * under `messageId` must be discarded (ACP v1 cannot retract chunks).
 */
export const messageAbandonedSchema = z.object({
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  reason: z.string().optional(),
})
export type CompleteDelta = z.infer<typeof completeDeltaSchema>
export type TaskProgress = z.infer<typeof taskProgressSchema>
export type MessageAbandoned = z.infer<typeof messageAbandonedSchema>

// ───────────────────────── registries ─────────────────────────

/** Typed map from method name to its params and result. */
export interface WbMethodMap {
  '_folio/complete': { params: CompleteParams; result: CompleteResult }
  '_folio/task': { params: TaskParams; result: TaskResult }
  '_folio/transcribe': { params: TranscribeParams; result: TranscribeResult }
  '_folio/ocr': { params: OcrParams; result: OcrResult }
  '_folio/presets/list': { params: PresetsListParams; result: PresetsListResult }
  '_folio/presets/get': { params: PresetsGetParams; result: PresetsGetResult }
  '_folio/models/list': { params: ModelsListParams; result: ModelsListResult }
  '_folio/roles/set': { params: RolesSetParams; result: RolesSetResult }
}

export type WbParams<M extends WbMethodName> = WbMethodMap[M]['params']
export type WbResult<M extends WbMethodName> = WbMethodMap[M]['result']

/** Wire schemas of every `_folio/*` request; the mapped type keeps them in sync with `WbMethodMap`. */
export const wbMethodSchemas: {
  [M in WbMethodName]: { params: z.ZodType<WbParams<M>>; result: z.ZodType<WbResult<M>> }
} = {
  [FOLIO_METHODS.complete]: { params: completeParamsSchema, result: completeResultSchema },
  [FOLIO_METHODS.task]: { params: taskParamsSchema, result: taskResultSchema },
  [FOLIO_METHODS.transcribe]: { params: transcribeParamsSchema, result: transcribeResultSchema },
  [FOLIO_METHODS.ocr]: { params: ocrParamsSchema, result: ocrResultSchema },
  [FOLIO_METHODS.presetsList]: { params: presetsListParamsSchema, result: presetsListResultSchema },
  [FOLIO_METHODS.presetsGet]: { params: presetsGetParamsSchema, result: presetsGetResultSchema },
  [FOLIO_METHODS.modelsList]: { params: modelsListParamsSchema, result: modelsListResultSchema },
  [FOLIO_METHODS.rolesSet]: { params: rolesSetParamsSchema, result: rolesSetResultSchema },
}

/** Notifications that carry a `requestId` (streamed answers of a request). */
export const wbNotificationSchemas = {
  [FOLIO_NOTIFICATIONS.completeDelta]: completeDeltaSchema,
  [FOLIO_NOTIFICATIONS.taskProgress]: taskProgressSchema,
  [FOLIO_NOTIFICATIONS.messageAbandoned]: messageAbandonedSchema,
} as const

/** Methods whose params carry a `requestId` and which stream notifications. */
export const STREAMING_METHODS: readonly WbMethodName[] = [
  FOLIO_METHODS.complete,
  FOLIO_METHODS.task,
  FOLIO_METHODS.transcribe,
]

export function isStreamingMethod(method: WbMethodName): boolean {
  return STREAMING_METHODS.includes(method)
}
