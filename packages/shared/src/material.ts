import { z } from 'zod'
import { sha256Hex } from './sha256.ts'
import {
  subtitleCorrectionOutputSchema,
  transcriptSegmentSchema,
} from '@folio/protocol'
import type { SubtitleCorrectionOutput, TranscriptSegment } from '@folio/protocol'
import { formatAnchor, isValidMaterialId, isWindowsReservedName, parseAnchor } from './anchor.ts'

export type { TranscriptSegment }

/**
 * On-disk contracts for materials (architecture §7, §9.2). Every JSON file
 * carries `version`. `parseXxx` throws `MaterialParseError` (with the file path
 * when one was given) instead of dropping bad data. A `version` greater than
 * `MATERIAL_VERSION` throws `MaterialVersionError` instead: the file was written
 * by a newer build and must not be rewritten by this one.
 *
 * Disk schemas are `z.looseObject`. A newer build may add fields; an older build
 * that reads the file and writes it back must keep those fields, not strip them.
 *
 * `MATERIAL_VERSION` goes up only when a required field changes or an existing
 * field changes meaning. Adding an optional field is not a new version: an older
 * build keeps the field because the object is loose.
 *
 *   .folio/materials.json
 *   .folio/materials/<id>/manifest.json
 *   .folio/materials/<id>/transcript.json
 *   .folio/materials/<id>/frames.json
 *   .folio/materials/<id>/chunks/<n>.json
 *   .folio/materials/<id>/outline.json
 */

/** Newest on-disk shape this build reads and writes. */
export const MATERIAL_VERSION = 1

export class MaterialParseError extends Error {
  override readonly name = 'MaterialParseError'
  constructor(what: string, source: string | undefined, detail: string) {
    const where = source === undefined || source === '' ? what : `${what} (${source})`
    super(`invalid ${where}: ${detail}`)
  }
}

export class MaterialVersionError extends Error {
  override readonly name = 'MaterialVersionError'
  readonly found: number
  readonly supported: number
  constructor(what: string, source: string | undefined, found: number) {
    const where = source === undefined || source === '' ? what : `${what} (${source})`
    super(`unsupported ${where} version ${found}; this build reads version ${MATERIAL_VERSION}`)
    this.found = found
    this.supported = MATERIAL_VERSION
  }
}

function assertSupportedVersion(what: string, data: unknown, source?: string): void {
  if (typeof data !== 'object' || data === null || !('version' in data)) return
  const version = data.version
  if (typeof version === 'number' && Number.isInteger(version) && version > MATERIAL_VERSION) {
    throw new MaterialVersionError(what, source, version)
  }
}

function parseWith<T>(schema: z.ZodType<T>, what: string, data: unknown, source?: string): T {
  const result = schema.safeParse(data)
  if (!result.success) {
    const detail = result.error.issues.map(issue => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')
    throw new MaterialParseError(what, source, detail)
  }
  return result.data
}

function parseVersioned<T>(schema: z.ZodType<T>, what: string, data: unknown, source?: string): T {
  assertSupportedVersion(what, data, source)
  return parseWith(schema, what, data, source)
}

// ─────────────────────── kind ───────────────────────

/** Only video is imported today. `pdf` and `epub` are reserved for the book pipeline (M5). */
export const MATERIAL_KINDS = ['video', 'pdf', 'epub'] as const
export const materialKindSchema = z.enum(MATERIAL_KINDS)
export type MaterialKind = z.infer<typeof materialKindSchema>

/**
 * Workspace-relative path. `\` is a separator. Rejects absolute paths (`/…`,
 * `C:\`, `C:/`, UNC), empty segments, `.` and `..`, a leading `.folio/`
 * (any case), and control characters.
 */
const relativePathSchema = z.string().min(1).refine(value => {
  if (/[\u0000-\u001f]/.test(value)) return false
  if (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\') || value.startsWith('/')) return false
  const parts = value.split(/[\\/]/)
  if (parts.some(part => part.length === 0 || part !== part.trim() || part === '.' || part === '..')) return false
  if ((parts[0] ?? '').toLowerCase() === '.folio') return false
  return true
}, 'must be a workspace-relative path')

// ─────────────────────── registry ───────────────────────

/** `size` + `mtimeMs` + sha256 of the first 64 KiB, first 16 hex chars. */
export const FINGERPRINT_PREFIX_BYTES = 64 * 1024

export function materialFingerprint(stat: { size: number; mtimeMs: number }, prefix: Uint8Array): string {
  const hash = sha256Hex(prefix).slice(0, 16)
  return `${stat.size}:${stat.mtimeMs}:${hash}`
}

const ID_SAFE = /[^A-Za-z0-9_-]+/g

/**
 * Stable id from a workspace-relative path. The path is NFC-normalized, then
 * lowercased, before hashing, so `Lecture.mp4` and `lecture.mp4` share one id
 * even when the stem is not usable. The stem is kept when it is already a valid
 * id. Otherwise characters outside `[A-Za-z0-9_-]` are stripped, but only when
 * fewer than half of them are discarded and at least 3 remain (`café` → `caf`;
 * `线代 第4讲` falls back to the hash, not `4`). Windows reserved device names
 * (`CON`, `PRN`, `AUX`, `NUL`, `COM1`-`COM9`, `LPT1`-`LPT9`, with or without an
 * extension) are never an id. The fallback is `m-` plus 8 hex chars of
 * sha256(NFC + lowercase path). A clash (case-insensitive) appends `-2`, `-3`, ...
 */
export function materialIdFor(filePath: string, existingIds: readonly string[]): string {
  const normalized = filePath.normalize('NFC').replaceAll('\\', '/').toLowerCase()
  const baseName = normalized.split('/').at(-1) ?? ''
  const stem = baseName.replace(/\.[^.]+$/, '')
  let base: string
  if (!isWindowsReservedName(baseName) && !isWindowsReservedName(stem) && isValidMaterialId(stem)) {
    base = stem
  } else {
    const stripped = stem.replace(ID_SAFE, '').replace(/^[-_]+/, '')
    const dropped = [...stem].length - [...stripped].length
    const clipped = stripped.slice(0, 64)
    const usable = dropped * 2 <= [...stem].length && clipped.length >= 3 && !isWindowsReservedName(clipped) && isValidMaterialId(clipped)
    base = usable ? clipped : `m-${sha256Hex(new TextEncoder().encode(normalized)).slice(0, 8)}`
  }
  const taken = new Set(existingIds.map(id => id.toLowerCase()))
  if (!taken.has(base)) return base
  for (let n = 2; ; n++) {
    const suffix = `-${n}`
    const candidate = `${base.slice(0, 64 - suffix.length)}${suffix}`
    if (!taken.has(candidate)) return candidate
  }
}

export const materialRecordSchema = z.looseObject({
  id: z.string().refine(isValidMaterialId, 'invalid material id'),
  kind: materialKindSchema,
  /** Workspace-relative path of the source file. The original is never deleted with the material. */
  path: relativePathSchema,
  title: z.string(),
  /** ISO-8601. */
  addedAt: z.string().min(1),
  /** See `materialFingerprint`. A mismatch means the source changed and preprocessing is stale. */
  fingerprint: z.string().min(1),
})
export type MaterialRecord = z.infer<typeof materialRecordSchema>

const fileVersionSchema = z.number().int().positive()

export const materialsRegistrySchema = z.looseObject({
  version: fileVersionSchema,
  materials: z.array(materialRecordSchema),
  /** Ids of deleted materials. Never reused: anchors in notes point at them. */
  retired: z.array(z.string()).default([]),
})
export type MaterialsRegistry = z.infer<typeof materialsRegistrySchema>

export function parseMaterialsRegistry(data: unknown, source?: string): MaterialsRegistry {
  return parseVersioned(materialsRegistrySchema, 'materials registry', data, source)
}

export function emptyMaterialsRegistry(): MaterialsRegistry {
  return { version: 1, materials: [], retired: [] }
}

// ─────────────────────── probe ───────────────────────

export const probeSubtitleSchema = z.looseObject({
  index: z.number().int().nonnegative(),
  codec: z.string(),
  language: z.string().optional(),
  title: z.string().optional(),
  default: z.boolean().optional(),
  forced: z.boolean().optional(),
})

/** ffprobe prints `N/A` or JSON `null` for a field it could not measure. Both become "absent". */
const na = (schema: z.ZodType) => z.preprocess(
  value => (value === null || value === 'N/A' || value === 'n/a' ? undefined : value),
  schema.optional(),
)

export const probeResultSchema = z.looseObject({
  /** Absent when ffprobe reports `N/A` (some MPEG-TS). */
  durationSec: na(z.number().nonnegative()),
  /** Which ffprobe field `durationSec` came from. */
  durationSource: na(z.enum(['format', 'stream', 'packets', 'unknown'])),
  container: z.string(),
  video: z.looseObject({
    codec: z.string(),
    width: z.number().positive(),
    height: z.number().positive(),
    /** Absent when ffprobe reports `N/A` or `0/0`. */
    fps: na(z.number().nonnegative()),
    streamIndex: na(z.number().int().nonnegative()),
    startTimeSec: na(z.number()),
    bitrate: na(z.number().nonnegative()),
  }).optional(),
  audio: z.looseObject({ codec: z.string(), channels: z.number().int().positive(), sampleRate: z.number().positive() }).optional(),
  subtitles: z.array(probeSubtitleSchema),
})
export type ProbeResult = z.infer<typeof probeResultSchema>

export function parseProbeResult(data: unknown, source?: string): ProbeResult {
  return parseWith(probeResultSchema, 'probe result', data, source)
}

// ─────────────────────── manifest ───────────────────────

/** Stages of the video pipeline (architecture §9.2). Each is checkpointed so a restart can resume. */
export const PIPELINE_STAGES = ['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'] as const
export const pipelineStageSchema = z.enum(PIPELINE_STAGES)
export type PipelineStage = z.infer<typeof pipelineStageSchema>

export const stageStatusSchema = z.enum(['pending', 'running', 'done', 'failed', 'skipped', 'cancelled'])
export type StageStatus = z.infer<typeof stageStatusSchema>

export const stageStateSchema = z.looseObject({
  status: stageStatusSchema,
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  /** The only failure text. `lastError` is not a field. */
  error: z.string().optional(),
  /**
   * A step inside the stage that did not work but did not fail the stage (for example the optional
   * subtitle correction). The stage status stays `done`.
   */
  warning: z.string().optional(),
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  /** Includes the first attempt: 1 means it ran once. */
  attempts: z.number().int().nonnegative().default(0),
  /** Id of the pipeline run that owns this stage. */
  runId: z.string().optional(),
  /** ISO-8601. A running stage refreshes this so a crash is visible. */
  heartbeatAt: z.string().optional(),
  cancelRequested: z.boolean().optional(),
  /** ISO-8601. */
  cancelledAt: z.string().optional(),
}).transform(state => {
  const { lastError: _dropped, ...rest } = state
  return rest
})
export type StageState = z.infer<typeof stageStateSchema>

export const chunkStateSchema = z.looseObject({
  n: z.number().int().nonnegative(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  status: stageStatusSchema,
  /** The only failure text. `lastError` is not a field. */
  error: z.string().optional(),
  /** Includes the first attempt: 1 means it ran once. */
  attempts: z.number().int().nonnegative().default(0),
  /** Hash of the chunk input, so a changed transcript or preset reruns it. */
  inputHash: z.string().optional(),
  /** Frame file names this chunk used. */
  frames: z.array(z.string()).default([]),
}).transform(state => {
  const { lastError: _dropped, ...rest } = state
  return rest
})
export type ChunkState = z.infer<typeof chunkStateSchema>

/**
 * Preset snapshot for one pipeline stage, so a param change reruns only that
 * stage and its downstream. `id` and `hash` are absent until the stage has run;
 * an empty string is not the "unset" value.
 */
export const stagePresetSchema = z.looseObject({
  id: z.string().min(1).optional(),
  hash: z.string().min(1).optional(),
  params: z.record(z.string(), z.unknown()).optional(),
})
export type StagePreset = z.infer<typeof stagePresetSchema>

/** A fresh preset snapshot. Not a shared object: mutating one stage must not touch the others. */
export function emptyStagePreset(): StagePreset {
  return {}
}

/** Written into `pipelineVersion` the first time the pipeline runs. Not filled by `emptyManifest`. */
export const PIPELINE_VERSION = '1'

/** Paths of artifacts a stage produced, relative to the material directory. Unknown keys are kept. */
export const manifestArtifactsSchema = z.looseObject({
  subtitleFiles: z.array(z.string()).optional(),
  transcript: z.string().optional(),
  frames: z.string().optional(),
  chunkDir: z.string().optional(),
  outline: z.string().optional(),
  summary: z.string().optional(),
  index: z.string().optional(),
})
export type ManifestArtifacts = z.infer<typeof manifestArtifactsSchema>

export function pendingStage(): StageState {
  return { status: 'pending', attempts: 0 }
}

function defaultStagePresets(): Record<string, StagePreset> {
  return Object.fromEntries(PIPELINE_STAGES.map(stage => [stage, emptyStagePreset()]))
}

// ─────────────────────── transcript ───────────────────────

/** Who corrected a transcript: a manual edit, the model on demand, or the subtitles stage of a run. */
export const CORRECTION_SOURCES = ['manual', 'model', 'pipeline'] as const
export const correctionSourceSchema = z.enum(CORRECTION_SOURCES)
export type CorrectionSource = z.infer<typeof correctionSourceSchema>

/** Last correction applied to `transcript.json`. The corrected text itself lives in `segments`. */
export const transcriptCorrectionSchema = z.looseObject({
  /** ISO-8601. */
  at: z.string().min(1),
  by: correctionSourceSchema,
})
export type TranscriptCorrection = z.infer<typeof transcriptCorrectionSchema>

export const transcriptSchema = z.looseObject({
  version: fileVersionSchema,
  language: z.string().optional(),
  /** `external` sidecar, `embedded` stream, or `asr` when neither exists. */
  source: z.enum(['external', 'embedded', 'asr']),
  segments: z.array(transcriptSegmentSchema),
  /** Seconds the subtitles actually cover. */
  coverageEnd: z.number().nonnegative().optional(),
  videoDurationSec: z.number().nonnegative().optional(),
  /** Present once the subtitles have been corrected; a rerun of the subtitles stage drops it. */
  corrected: transcriptCorrectionSchema.optional(),
})
export type Transcript = z.infer<typeof transcriptSchema>

export function parseTranscript(data: unknown, source?: string): Transcript {
  return parseVersioned(transcriptSchema, 'transcript', data, source)
}

/** Intermediate ASR result saved between transcription and optional subtitle correction so pause/resume never repeats ASR. */
export const subtitlesCheckpointSchema = z.looseObject({
  sourceFingerprint: z.string().min(1).optional(),
  stageHash: z.string().min(1),
  /** Credential-free signature of non-secret ASR config (model + language) used to produce this checkpoint. */
  asrConfigSignature: z.string().min(1).optional(),
  transcriptRevision: z.string().optional(),
  /** Logical external-call operation id that produced this checkpoint, used for verifiable archiving and recovery. */
  opId: z.string().min(1).max(128).optional(),
  /** Verified archive copy path written before clearing the active checkpoint path on a confirmed rerun. */
  archivedPath: z.string().min(1).optional(),
  used: z.string().optional(),
  skipped: z.boolean(),
  /** Inline fallback for stores without a separate checkpoint file (e.g. in-memory test store). */
  transcript: transcriptSchema.optional(),
})
export type SubtitlesCheckpoint = z.infer<typeof subtitlesCheckpointSchema>

export const archivedSubtitlesCheckpointSchema = z.looseObject({
  opId: z.string().min(1).max(128).optional(),
  archivePath: z.string().min(1),
  archivedAt: z.string().min(1),
  sourceFingerprint: z.string().min(1).optional(),
  asrConfigSignature: z.string().min(1).optional(),
})
export type ArchivedSubtitlesCheckpoint = z.infer<typeof archivedSubtitlesCheckpointSchema>

/** Authoritative runner execution phase persisted in manifest.json so recovery distinguishes old artifacts from a new run. */
export const executionPhaseSchema = z.enum(['resetting', 'prepared', 'completed'])
export type ExecutionPhase = z.infer<typeof executionPhaseSchema>

export const executionRecordSchema = z.looseObject({
  itemId: z.string().min(1).max(128),
  attempt: z.number().int().positive(),
  runId: z.string().min(1).max(128),
  requestedMode: z.enum(['continue', 'retry-failed', 'restart']),
  phase: executionPhaseSchema,
  resetFromStage: pipelineStageSchema.optional(),
  sourceFingerprint: z.string().min(1).optional(),
  presetRevision: z.string().min(1).optional(),
  acceptedTranscriptRevision: z.string().optional(),
  publishedTranscriptRevision: z.string().optional(),
  updatedAt: z.string().min(1),
})
export type ExecutionRecord = z.infer<typeof executionRecordSchema>

/** Proof that a logical external AI/ASR call's output was durably committed locally. */
export const committedOperationSchema = z.looseObject({
  opId: z.string().min(1).max(128),
  itemId: z.string().min(1).max(128).optional(),
  kind: z.string().min(1).max(64),
  stage: pipelineStageSchema,
  chunk: z.number().int().nonnegative().optional(),
  inputVersion: z.string().max(128).optional(),
  configSignature: z.string().max(128).optional(),
  committedAt: z.string().min(1),
})
export type CommittedOperation = z.infer<typeof committedOperationSchema>

function defaultStages(): Record<string, StageState> {
  return Object.fromEntries(PIPELINE_STAGES.map(stage => [stage, pendingStage()]))
}

export const materialManifestSchema = z.looseObject({
  version: fileVersionSchema,
  materialId: z.string().refine(isValidMaterialId, 'invalid material id'),
  preset: z.looseObject({
    id: z.string().min(1),
    /** Hash of the preset text this run used, so a preset edit can invalidate the run. */
    hash: z.string().min(1),
  }),
  /** Fingerprint of the source file the artifacts were built from. Absent until the first run. */
  sourceFingerprint: z.string().min(1).optional(),
  /** Absent until the first run, which writes `PIPELINE_VERSION`. */
  pipelineVersion: z.string().min(1).optional(),
  /** One entry per known stage, plus any stage a newer build added. Each parse builds fresh objects. */
  stagePreset: z.record(z.string(), stagePresetSchema).default(defaultStagePresets),
  probe: probeResultSchema.optional(),
  /** A known stage that is missing becomes `pending`. A stage this build does not know is kept. */
  stages: z.record(z.string(), stageStateSchema).default(defaultStages).transform(stages => ({
    ...defaultStages(),
    ...stages,
  })),
  artifacts: manifestArtifactsSchema.optional(),
  /** Authoritative record of the current/last queue-item execution lifecycle (resetting -> prepared -> completed). */
  execution: executionRecordSchema.optional(),
  /** Map of logical operation keys (e.g. `chunk-understanding:0`, `summarize`) to committed operation ids. */
  committedOperations: z.record(z.string(), committedOperationSchema).optional(),
  /** Intermediate ASR checkpoint pending subtitle correction; cleared once subtitles stage finishes. */
  subtitlesCheckpoint: subtitlesCheckpointSchema.optional(),
  /** References to verified archived ASR checkpoints created before confirmed re-transcription. */
  archivedSubtitlesCheckpoints: z.array(archivedSubtitlesCheckpointSchema).optional(),
  /** Per-chunk checkpoint. Preprocessing stages skip entries whose status is `done`. */
  chunks: z.array(chunkStateSchema),
  updatedAt: z.string().min(1),
})
export type MaterialManifest = z.infer<typeof materialManifestSchema>

export function emptyManifest(materialId: string, preset: { id: string; hash: string }, updatedAt: string): MaterialManifest {
  return {
    version: 1,
    materialId,
    preset,
    stagePreset: defaultStagePresets(),
    stages: defaultStages(),
    chunks: [],
    updatedAt,
  }
}

export function parseMaterialManifest(data: unknown, source?: string): MaterialManifest {
  return parseVersioned(materialManifestSchema, 'material manifest', data, source)
}

// ─────────────────────── subtitle correction ───────────────────────
// Wire schemas live in the protocol package (like `transcriptSegmentSchema`); re-exported here
// because the server, the pipeline and the backend all read them.

export {
  SUBTITLE_CORRECTION_MAX_CHARS,
  SUBTITLE_CORRECTION_MAX_LINES,
  subtitleCorrectionInputSchema,
  subtitleCorrectionLineSchema,
  subtitleCorrectionOutputSchema,
} from '@folio/protocol'
export type { SubtitleCorrectionInput, SubtitleCorrectionLine, SubtitleCorrectionOutput } from '@folio/protocol'

export function parseSubtitleCorrectionOutput(data: unknown, source?: string): SubtitleCorrectionOutput {
  return parseWith(subtitleCorrectionOutputSchema, 'subtitle correction output', data, source)
}

// ─────────────────────── frames ───────────────────────

const WINDOWS_RESERVED_FILE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.[^.]+)?$/i

/**
 * One path segment: no slash, backslash, `.`, `..`, control character, Windows
 * reserved device name, or trailing dot or space.
 */
export const frameFileNameSchema = z.string().min(1).refine(value => {
  if (value === '.' || value === '..') return false
  if (/[\\/\u0000-\u001f]/.test(value)) return false
  if (value.endsWith('.') || value.endsWith(' ')) return false
  return !WINDOWS_RESERVED_FILE.test(value)
}, 'must be a file name')

export const frameEntrySchema = z.looseObject({
  /** Seconds from the start of the video. */
  t: z.number().nonnegative(),
  /** File name relative to `frames/`, not a path. */
  file: frameFileNameSchema,
  /** `sha256:<hex>` of the raw PNG bytes. */
  hash: z.string().min(1),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** Set when this frame was kept because the shot changed, not only because the interval elapsed. */
  scene: z.boolean().optional(),
  /** False when dedup dropped the frame. A dropped frame is not written, so there is no file on disk. */
  keep: z.boolean(),
})
export type FrameEntry = z.infer<typeof frameEntrySchema>

export const framesIndexSchema = z.looseObject({
  version: fileVersionSchema,
  intervalSec: z.number().nonnegative(),
  /** Source fingerprint the frames were extracted from. Resume refuses a mismatch. */
  sourceFingerprint: z.string().optional(),
  /** `maxWidth` the frames were scaled to. Resume refuses a mismatch. */
  maxWidth: z.number().int().positive().optional(),
  frames: z.array(frameEntrySchema),
})
export type FramesIndex = z.infer<typeof framesIndexSchema>

export function parseFramesIndex(data: unknown, source?: string): FramesIndex {
  return parseVersioned(framesIndexSchema, 'frames index', data, source)
}

// ─────────────────────── chunk understanding ───────────────────────

/** Model output of `_folio/task` `chunk-understanding`. The pipeline wraps this into `chunkResultSchema`. */
export const chunkUnderstandingOutputSchema = z.looseObject({
  keyPoints: z.array(z.looseObject({
    text: z.string(),
    /** `folio://m/<id>?t=` (see `formatAnchor`). Must parse as an anchor. */
    anchor: z.string().min(1).refine(value => parseAnchor(value) !== undefined, 'must be a folio://m/<id> anchor'),
  })),
  onScreenText: z.array(z.string()),
  terms: z.array(z.string()),
})
export type ChunkUnderstandingOutput = z.infer<typeof chunkUnderstandingOutputSchema>

export function parseChunkUnderstandingOutput(data: unknown, source?: string): ChunkUnderstandingOutput {
  return parseWith(chunkUnderstandingOutputSchema, 'chunk understanding output', data, source)
}

/**
 * Same parse as `parseChunkUnderstandingOutput`, then every anchor must name `materialId`.
 * A model often invents an id; that output is not usable.
 */
export function validateChunkAnchors(output: unknown, materialId: string, source?: string): ChunkUnderstandingOutput {
  const parsed = parseChunkUnderstandingOutput(output, source)
  for (const point of parsed.keyPoints) {
    const anchor = parseAnchor(point.anchor)
    if (anchor === undefined || anchor.materialId !== materialId) {
      throw new MaterialParseError('chunk understanding output', source, `anchor points at another material: ${point.anchor}`)
    }
  }
  return parsed
}

const ANCHOR_TOLERANCE_SEC = 2

export interface DroppedAnchor {
  text: string
  anchor: string
  reason: string
}

/**
 * Keeps key points whose anchor is a time anchor, names `materialId` exactly,
 * and whose `t` is a finite second inside `range` (±2 s). Everything else is
 * dropped with a reason. A substring check is not enough: `clip2`, `t=1e21`
 * and `page=3` all contain pieces of a real anchor.
 */
export function partitionChunkAnchors(
  output: ChunkUnderstandingOutput,
  materialId: string,
  range?: { start: number; end: number },
): { output: ChunkUnderstandingOutput; dropped: DroppedAnchor[] } {
  const kept: ChunkUnderstandingOutput['keyPoints'] = []
  const dropped: DroppedAnchor[] = []
  for (const point of output.keyPoints) {
    const anchor = parseAnchor(point.anchor)
    if (point.text.length > 512) {
      dropped.push({ text: point.text.slice(0, 80), anchor: clip(point.anchor, 80), reason: '要点超过 512 字符' })
      continue
    }
    const reason = anchorReason(anchor, point.anchor, materialId, range)
    if (reason === undefined) kept.push(point)
    else dropped.push({ text: clip(point.text, 80), anchor: clip(point.anchor, 80), reason: clip(reason, 200) })
  }
  return { output: { ...output, keyPoints: kept }, dropped }
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

function anchorReason(
  anchor: ReturnType<typeof parseAnchor>,
  raw: string,
  materialId: string,
  range: { start: number; end: number } | undefined,
): string | undefined {
  if (anchor === undefined) return '不是合法锚点'
  if (anchor.kind !== 'time') return `锚点类型是 ${anchor.kind}，需要时间锚点`
  if (anchor.materialId !== materialId) return `素材 id「${anchor.materialId}」与「${materialId}」不一致`
  if (!Number.isFinite(anchor.t)) return '时间不是有限数字'
  if (range !== undefined && (anchor.t < range.start - ANCHOR_TOLERANCE_SEC || anchor.t > range.end + ANCHOR_TOLERANCE_SEC)) {
    return `时间 ${anchor.t} 不在 ${range.start}–${range.end} 秒内`
  }
  if (!raw.startsWith(`folio://m/${materialId}?`)) return '锚点没有逐字使用素材 id'
  if (raw !== formatAnchor(anchor)) return '锚点与规范化形式不一致'
  return undefined
}

const chunkFrameSchema = z.looseObject({ t: z.number().nonnegative(), file: frameFileNameSchema })

/**
 * Envelope plus model output. The pipeline fills `version`, `n`, `start`, `end` and `frames`.
 * `frames` is only `{ t, file }`: a bare file name is rejected, not read as time 0.
 */
export const chunkResultSchema = z.looseObject({
  version: fileVersionSchema,
  n: z.number().int().nonnegative(),
  start: z.number().nonnegative(),
  end: z.number().nonnegative(),
  keyPoints: chunkUnderstandingOutputSchema.shape.keyPoints,
  onScreenText: z.array(z.string()),
  terms: z.array(z.string()),
  /** Screenshots used for this chunk, with the time they were taken. */
  frames: z.array(chunkFrameSchema),
})
export type ChunkResult = z.infer<typeof chunkResultSchema>

export function parseChunkResult(data: unknown, source?: string): ChunkResult {
  return parseVersioned(chunkResultSchema, 'chunk result', data, source)
}

// ─────────────────────── outline / summary ───────────────────────

const outlineItemSchema = z.looseObject({
  title: z.string(),
  start: z.number().nonnegative().optional(),
  end: z.number().nonnegative().optional(),
})

/** Model output of `_folio/task` `summarize`. */
export const summarizeOutputSchema = z.looseObject({
  outline: z.array(outlineItemSchema),
  summary: z.string(),
})
export type SummarizeOutput = z.infer<typeof summarizeOutputSchema>

export function parseSummarizeOutput(data: unknown, source?: string): SummarizeOutput {
  return parseWith(summarizeOutputSchema, 'summarize output', data, source)
}

export const outlineSchema = z.looseObject({
  version: fileVersionSchema,
  outline: z.array(outlineItemSchema),
})
export type Outline = z.infer<typeof outlineSchema>

export function parseOutline(data: unknown, source?: string): Outline {
  return parseVersioned(outlineSchema, 'outline', data, source)
}

// ─────────────────────── index ───────────────────────

const INDEX_DOC_LIMIT = 100_000
const INDEX_TEXT_LIMIT = 4_000

const indexDocumentSchema = z.looseObject({
  id: z.string(),
  materialId: z.string(),
  start: z.number(),
  end: z.number(),
  text: z.string().max(INDEX_TEXT_LIMIT),
  source: z.enum(['transcript', 'keypoint', 'onScreenText', 'term']),
  length: z.number(),
})

const indexPostingSchema = z.object({
  doc: z.number().int().nonnegative(),
  tf: z.number().finite().positive(),
})

/** `.folio/materials/<id>/index.json`. Documents and postings are checked so a forged file cannot smuggle arbitrary rows. */
export const indexSchema = z.looseObject({
  version: fileVersionSchema,
  algorithm: z.literal('bm25'),
  tokenizer: z.string().min(1),
  tokenizerVersion: z.string().min(1),
  /** ISO-8601. */
  builtAt: z.string().min(1),
  docCount: z.number().int().nonnegative(),
  documents: z.array(indexDocumentSchema).max(INDEX_DOC_LIMIT).optional(),
  postings: z.record(z.string(), z.array(indexPostingSchema)).optional(),
}).superRefine((index, ctx) => {
  // A posting must point at a stored document; a forged index that points past the end is corrupt.
  const count = index.documents?.length ?? 0
  for (const [token, list] of Object.entries(index.postings ?? {})) {
    for (const [i, posting] of list.entries()) {
      if (posting.doc >= count) {
        ctx.addIssue({ code: 'custom', path: ['postings', token, i, 'doc'], message: `doc ${posting.doc} is outside ${count} documents` })
        return
      }
    }
  }
})
export type MaterialIndex = z.infer<typeof indexSchema>

export function parseIndex(data: unknown, source?: string): MaterialIndex {
  return parseVersioned(indexSchema, 'index', data, source)
}
