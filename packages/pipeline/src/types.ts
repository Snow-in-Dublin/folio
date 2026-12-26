import type {
  ChunkResult,
  ChunkState,
  ChunkUnderstandingOutput,
  CommittedOperation,
  ExecutionPhase,
  FramesIndex,
  MaterialIndex,
  MaterialManifest,
  Outline,
  PipelineStage,
  StagePreset,
  SummarizeOutput,
  Transcript,
} from '@folio/shared'
import type { TranscriptSegment } from '@folio/protocol'

/** What the store shows the runner. `MaterialStore.get` returns this shape. */
export interface MaterialView {
  id: string
  fingerprint: string
  path?: string
}

/**
 * Storage the pipeline needs. `MaterialStore` satisfies it structurally.
 * Optional methods are the ones FIX-F is adding; the runner falls back when they are absent.
 * `MaterialStore` has no `framePath`: pass `frameDir` on `RunnerOptions` instead.
 * `clearStage` must honour `{ force: true }` and reset a stage even when its status is `running`.
 */
export type ArchiveSubtitlesCheckpointResult =
  | { status: 'archived' | 'already_archived'; archivePath: string }
  | { status: 'missing' }
  | string
  | undefined

export interface PipelineStore {
  get(id: string): Promise<MaterialView | undefined>
  sourcePath(id: string): Promise<string>
  /** Throws when the manifest is missing (`not_ready`) or the material is unknown. The runner starts from `emptyManifest`. */
  readManifest(id: string): Promise<MaterialManifest>
  updateManifest(id: string, mutator: (m: MaterialManifest) => MaterialManifest | void): Promise<MaterialManifest>
  transcriptRevision?(id: string): Promise<string>
  publishTranscript?(
    id: string,
    revision: string,
    transcript: Transcript,
    original: Transcript,
    signal: AbortSignal,
    options?: { expectedRunId?: string },
  ): Promise<{ revision: string } | void>
  writeTranscript(id: string, t: Transcript): Promise<void>
  readTranscript(id: string): Promise<Transcript>
  /** Saves the uncorrected transcript once, so the UI can restore it. Optional: absent means no backup. */
  writeCorrectionBackup?(id: string, t: Transcript): Promise<void>
  /** Saves/reads/clears/archives an intermediate ASR checkpoint before subtitle correction so pause/resume avoids re-running ASR. */
  writeSubtitlesCheckpoint?(id: string, t: Transcript): Promise<void>
  readSubtitlesCheckpoint?(id: string): Promise<Transcript | undefined>
  clearSubtitlesCheckpoint?(id: string): Promise<void>
  archiveSubtitlesCheckpoint?(id: string, options?: { archiveKey?: string }): Promise<ArchiveSubtitlesCheckpointResult>
  writeFrames(id: string, entries: readonly { name: string; data: Buffer }[]): Promise<void>
  listFrames(id: string): Promise<string[]>
  /** Bytes of one kept frame, for rebuilding its signature on resume. Optional. */
  readFrame?(id: string, name: string): Promise<Buffer | undefined>
  deleteFrames(id: string, names?: readonly string[]): Promise<void>
  writeFramesIndex(id: string, f: FramesIndex): Promise<void>
  readFramesIndex(id: string): Promise<FramesIndex>
  readChunk(id: string, n: number): Promise<ChunkResult>
  writeChunk(id: string, c: ChunkResult): Promise<void>
  /** Preferred write: chunk file plus the matching manifest row (and committed op proof), in one store lock. */
  commitChunk?(
    id: string,
    c: ChunkResult,
    state?: Partial<ChunkState>,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation },
  ): Promise<void>
  /** FIX-F. Absent means the runner only uses `updateManifest`, which already starts from `emptyManifest`. */
  resetManifest?(id: string): Promise<void>
  writeOutline(id: string, o: Outline): Promise<void>
  readOutline?(id: string): Promise<Outline>
  writeSummary(id: string, text: string): Promise<void>
  readSummary?(id: string): Promise<string>
  /** Preferred write: outline + summary + manifest stage done + committed op proof, under one store lock. */
  commitSummary?(
    id: string,
    outline: Outline,
    summary: string,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation; stagePreset?: StagePreset; finishedAt?: string },
  ): Promise<void>
  readIndex?(id: string): Promise<MaterialIndex>
  clearStage(id: string, stage: PipelineStage, options?: { force?: boolean; keepFrames?: boolean; keepTranscript?: boolean }): Promise<void>
  /**
   * Compare-and-set under the store lock. `expected` sees the manifest just read;
   * `mutator` runs only when it returns true. Optional: without it the runner
   * checks and writes inside one `updateManifest` (atomic in a single process).
   */
  updateManifestIf?(id: string, expected: (manifest: MaterialManifest) => boolean, mutator: (manifest: MaterialManifest) => MaterialManifest | void): Promise<{ applied: boolean; manifest: MaterialManifest }>
  /** Drop artifacts after `stage` without touching `stage` itself. */
  clearDownstreamOf?(id: string, stage: PipelineStage): Promise<void>
  /** Rebuild chunk rows from the files that are actually on disk. */
  reconcileChunks?(id: string): Promise<void>
}

export interface ChunkUnderstandingInput {
  materialId: string
  n: number
  start: number
  end: number
  /** Window lines, each prefixed with `[mm:ss]`. */
  transcript: string
  /** Absolute local paths. The protocol only accepts local paths. */
  frames: { t: number; path: string }[]
  preset: { systemPrompt: string; params: Record<string, unknown> }
  /** JSON Schema of `chunkUnderstandingOutputSchema` (`z.toJSONSchema`). */
  outputSchema: Record<string, unknown>
}

export interface SummarizeInput {
  materialId: string
  /** Compact key points, terms and on-screen text from every chunk. */
  chunks: { n: number; start: number; end: number; keyPoints: string[]; terms: string[]; onScreenText: string[] }[]
  preset: { systemPrompt: string; params: Record<string, unknown> }
  outputSchema: Record<string, unknown>
}

/**
 * AI steps. The server wires these to `_folio/task` and `_folio/transcribe`.
 * This package only ever sees a fake in tests.
 */
export interface AiTasks {
  /** Absent when the backend has no `chunk-understanding` task. The stage is then `skipped`. */
  chunkUnderstanding?(input: ChunkUnderstandingInput, signal: AbortSignal): Promise<ChunkUnderstandingOutput>
  /** Absent when the backend has no `summarize` task. The stage is then `skipped`. */
  summarize?(input: SummarizeInput, signal: AbortSignal): Promise<SummarizeOutput>
  transcribe?(input: { audioPath: string; language?: string }, signal: AbortSignal): Promise<{ segments: TranscriptSegment[]; language?: string }>
  /**
   * Corrects subtitles. The caller receives the whole transcript; the implementation pages the
   * request (200 lines / ~12k characters) itself. `n` in the answer is the index into `segments`,
   * and only changed lines come back. Absent when the backend has no `subtitle-correction` task.
   */
  correctSubtitles?(input: { segments: TranscriptSegment[] }, signal: AbortSignal): Promise<{ segments: { n: number; text: string }[] }>
}

export interface ProbeStream {
  codec_type?: string
  codec_name?: string
  width?: number
  height?: number
  avg_frame_rate?: string
  r_frame_rate?: string
  duration?: string
  start_time?: string
  bit_rate?: string
  index?: number
  channels?: number
  sample_rate?: string
  tags?: { language?: string; title?: string }
  disposition?: { default?: number; forced?: number }
}

export interface FfprobeJson {
  format?: { duration?: string; format_name?: string; bit_rate?: string }
  streams?: ProbeStream[]
}

export interface MediaTools {
  probe(path: string, signal?: AbortSignal): Promise<FfprobeJson>
  /** PNG plus its 16×16 gray signature, from one ffmpeg process when the default media is used. */
  extractFrame(path: string, t: number, options: { maxWidth: number; signal?: AbortSignal }): Promise<{ png: Buffer; signature: Uint8Array }>
  /** 16×16 gray raw bytes of a PNG already on disk (resume dedup). */
  frameSignature(png: Buffer, signal?: AbortSignal): Promise<Uint8Array>
  extractEmbeddedSubtitle(path: string, streamIndex: number, signal?: AbortSignal): Promise<string>
}

export interface PipelineParams {
  intervalSec?: number
  sceneThreshold?: number
  dedupeThreshold?: number
  maxWidth?: number
  maxFramesPerChunk?: number
  chunkTargetSec?: number
  chunkMinSec?: number
  chunkMaxSec?: number
  understandingConcurrency?: number
  maxAttempts?: number
  preferredLanguages?: string[]
  /**
   * Run `subtitle-correction` once after the subtitles stage and write the result back.
   * Part of the subtitles stage hash, so toggling it reruns subtitles and everything after.
   */
  correctSubtitles?: boolean
}

export interface PipelinePreset {
  id: string
  params: PipelineParams
  prompts: { chunkUnderstanding: string; summarize: string }
  /**
   * Fingerprint of sidecar files, embedded streams and whether ASR is available.
   * Not written to the preset file. The runner fills a copy before hashing.
   */
  subtitleSources?: string
  /** True when `AiTasks.transcribe` exists. Internal; not written to the preset file. */
  transcribe?: boolean
  /** Credential-free hash of non-secret ASR config (e.g. model + language). Internal; not written to the preset file. */
  asrConfigSignature?: string
  /** True when `RunnerOptions.buildIndex` exists. Internal; not written to the preset file. */
  buildIndex?: boolean
}

export type ExternalCallKind = 'transcribe' | 'subtitle-correction' | 'chunk-understanding' | 'summarize'

/** Credential-free logical identity of one external AI/ASR call. */
export interface ExternalCallOperation {
  opId: string
  itemId?: string
  kind: ExternalCallKind
  stage: PipelineStage
  chunk?: number
  inputVersion?: string
  configSignature?: string
  startedAt?: number
}

export interface ExecutionContext {
  itemId: string
  attempt: number
  requestedMode: 'continue' | 'retry-failed' | 'restart'
  presetRevision?: string
}

export type ExternalCallPermitResult =
  | void
  | { permitted: true }
  | { permitted: false; reason: 'paused' | 'cancelled' | 'faulted'; detail?: string }

export type PipelinePhase = 'queued' | 'running' | 'pausing' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted'

export interface PipelineStatus {
  materialId: string
  phase: PipelinePhase
  stage?: PipelineStage
  progress?: { done: number; total: number }
  stageProgress?: { done: number; total: number }
  currentChunk?: number
  stageStartedAt?: string
  lastError?: string
  cancelRequested?: boolean
  pauseRequested?: boolean
  waitingForExternalCall?: boolean
  retryable?: boolean
  /** Id of the run that produced this status. Absent on history rows recorded before runs had ids. */
  runId?: string
}

export interface PipelineEvent {
  type: 'stage' | 'chunk' | 'progress' | 'pausing' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  materialId: string
  stage?: PipelineStage
  progress?: { done: number; total: number }
  chunk?: number
  error?: string
  message?: string
  waitingForExternalCall?: boolean
  at: string
  /** Run that emitted this event. */
  runId?: string
}

export type RunErrorCode =
  | 'persist_before_failed'
  | 'persist_clear_failed'
  | 'local_commit_failed'
  | 'unknown_external_call'
  | 'checkpoint_missing'
  | 'checkpoint_corrupt'
  | 'checkpoint_unreadable'
  | 'checkpoint_archive_failed'
  | 'asr_config_changed'
  | 'transcript_conflict'

export interface RunSummary {
  materialId: string
  runId: string
  outcome: 'done' | 'failed' | 'cancelled' | 'paused' | 'interrupted'
  failedStage?: PipelineStage
  pausedStage?: PipelineStage
  externalCallInFlight?: ExternalCallKind
  externalCallOperation?: ExternalCallOperation
  publishedTranscriptRevision?: string
  currentTranscriptRevision?: string
  executionPhase?: ExecutionPhase
  errorCode?: RunErrorCode
  error?: string
}

export interface RunnerOptions {
  ai: AiTasks
  /**
   * Directory listing of the video's folder (file names only).
   * `videoPath` is workspace-relative (`MaterialView.path`), never an absolute path.
   */
  listDir(videoPath: string): Promise<string[]>
  /** Size and mtime of a workspace-relative sidecar. Included in the subtitles preset hash. */
  statSidecar?(relativePath: string): Promise<{ size: number; mtimeMs: number }>
  /**
   * Reads and decodes a sidecar. The argument is workspace-relative.
   * The server implementation joins it onto the workspace root; the pipeline never passes an absolute path.
   */
  readSubtitleFile(relativePath: string): Promise<string>
  /** Absolute directory of `frames/`. MaterialStore has no `framePath`. */
  frameDir(id: string): Promise<string>
  media?: MediaTools
  /** Defaults to comparing `manifest.sourceFingerprint` with `store.get(id).fingerprint`. */
  fingerprint?(id: string): Promise<string | undefined>
  /** Whole-preset hash written into `manifest.preset.hash`. */
  presetHash?(preset: PipelinePreset): string
  now?: () => Date
  /** At least 250. A smaller value is rejected when `start` runs. */
  heartbeatIntervalMs?: number
  /** Parallel frame grabs. Dedup stays in time order. Default 3, range 1–8. */
  frameConcurrency?: number
  /** AI call timeout. Default 120000. Must be ≥ 1000. A timeout is a retryable failure. */
  aiTimeoutMs?: number
  /** A listener threw. Defaults to swallowing the error so the run continues. */
  onListenerError?(error: unknown): void
  /** Injected so tests do not sleep. Receives the attempt number (1-based of the failure). */
  backoff?(attempt: number): Promise<void>
  buildIndex?(ctx: { materialId: string; signal: AbortSignal }): Promise<void>
  /** Extracts audio for ASR. Only called when `AiTasks.transcribe` exists and no subtitles were found. */
  extractAudio?(videoPath: string, signal: AbortSignal): Promise<string>
  /** Credential-free signature of active non-secret ASR config (model/language), excluding API keys. */
  asrConfigSignature?(): string | undefined
  /**
   * Called before and after an external AI/ASR call so the coordinator can verify scheduling permit,
   * persist the in-flight operation intent before calling out, and clear it after local commit.
   */
  onExternalCallState?(event: {
    materialId: string
    runId: string
    itemId?: string
    attempt?: number
    kind: ExternalCallKind
    active: boolean
    operation?: ExternalCallOperation
  }): ExternalCallPermitResult | Promise<ExternalCallPermitResult>
}
