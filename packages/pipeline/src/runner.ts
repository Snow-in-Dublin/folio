import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
  MaterialParseError,
  MaterialVersionError,
  PIPELINE_STAGES,
  PIPELINE_VERSION,
  chunkUnderstandingOutputSchema,
  emptyManifest,
  parseChunkUnderstandingOutput,
  parseSummarizeOutput,
  partitionChunkAnchors,
  pendingStage,
  sha256Hex,
  summarizeOutputSchema,
} from '@folio/shared'
import type {
  ChunkResult,
  ChunkState,
  CommittedOperation,
  ExecutionPhase,
  FrameEntry,
  FramesIndex,
  MaterialManifest,
  PipelineStage,
  StageState,
  Transcript,
} from '@folio/shared'
import { MAX_CHUNKS, planChunks } from './chunking.ts'
import { buildTranscript, mergeCorrection, resolveSubtitles, windowText } from './subtitles.ts'
import type { SubtitleChoice } from './subtitles.ts'
import { decideRerun, stagesFrom } from './decide.ts'
import { execCommand } from './exec.ts'
import { frameName, parseShowinfoTimes, sampleTimes, selectChunkFrames } from './frames-plan.ts'
import { isDuplicate } from './media.ts'
import { defaultMedia } from './media.ts'
import { normalizeProbe, probeDurationByPackets } from './probe.ts'
import { PipelinePresetError, fillPrompt, hashStage, presetHash, resolvedParams, stagePresetOf } from './preset.ts'
import type {
  ChunkUnderstandingInput,
  ExecutionContext,
  ExternalCallKind,
  ExternalCallOperation,
  MediaTools,
  PipelineEvent,
  PipelinePhase,
  PipelinePreset,
  PipelineStatus,
  RunErrorCode,
  RunSummary,
  RunnerOptions,
} from './types.ts'
import type { PipelineStore } from './types.ts'

export class PipelineConflictError extends Error {
  override readonly name = 'PipelineConflictError'
  readonly code = 'conflict'
  constructor(message: string) {
    super(message)
  }
}

class PauseRequestedError extends Error {
  override readonly name = 'PauseRequestedError'
  constructor() {
    super('pause requested before external call')
  }
}

export class ExternalCallPersistError extends Error {
  override readonly name = 'ExternalCallPersistError'
  readonly code = 'persist_error'
  readonly phase: 'before' | 'clear'
  readonly kind: ExternalCallKind
  constructor(phase: 'before' | 'clear', kind: ExternalCallKind, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.phase = phase
    this.kind = kind
  }
}

export class LocalCommitError extends Error {
  override readonly name = 'LocalCommitError'
  readonly code = 'local_commit_failed'
  readonly kind: ExternalCallKind
  constructor(kind: ExternalCallKind, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.kind = kind
  }
}

export class UnknownExternalCallError extends Error {
  override readonly name = 'UnknownExternalCallError'
  readonly code = 'unknown_external_call'
  readonly kind: ExternalCallKind
  readonly operation: ExternalCallOperation
  constructor(kind: ExternalCallKind, operation: ExternalCallOperation, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.kind = kind
    this.operation = operation
  }
}

export type ExternalCallFailureClass = 'not_sent' | 'definite_rejection' | 'unknown_outcome'

const PROVEN_NOT_SENT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
  'ERR_INVALID_URL',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'EPROTO',
  'ENOENT',
])

const DEFINITE_REJECTION_CODES = new Set([
  'auth',
  'permission',
  'quota',
  'invalid_params',
  'model_output',
  'unsupported',
])

const UNKNOWN_OUTCOME_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'UND_ERR_SOCKET',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_ABORTED',
  'ABORT_ERR',
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_SOCKET_CLOSED',
])

/**
 * Classifies a failure during an external AI/ASR call into:
 * - `not_sent`: provably failed locally before any remote server could receive the request.
 * - `definite_rejection`: remote server returned a definite response/rejection or output validation failed.
 * - `unknown_outcome`: timeout, socket reset, lost response, or ambiguous upstream timeout where the
 *   remote server may already have executed and billed the request; must NEVER auto-retry.
 */
export function classifyExternalCallFailure(error: unknown, remoteCompleted: boolean): ExternalCallFailureClass {
  if (remoteCompleted) return 'definite_rejection'

  const stringCodes = new Set<string>()
  const numericCodes = new Set<number>()
  const httpStatuses = new Set<number>()
  const names = new Set<string>()
  const messageParts: string[] = []

  let cursor: unknown = error
  const seen = new Set<unknown>()
  for (let depth = 0; depth < 8 && cursor !== undefined && cursor !== null && !seen.has(cursor); depth += 1) {
    seen.add(cursor)
    if (typeof cursor === 'object') {
      const rec = cursor as {
        name?: unknown
        message?: unknown
        code?: unknown
        status?: unknown
        statusCode?: unknown
        cause?: unknown
      }
      if (typeof rec.name === 'string' && rec.name !== '') names.add(rec.name)
      if (typeof rec.message === 'string' && rec.message !== '') messageParts.push(rec.message)
      if (typeof rec.code === 'string' && rec.code !== '') stringCodes.add(rec.code)
      else if (typeof rec.code === 'number' && Number.isFinite(rec.code)) numericCodes.add(rec.code)
      if (typeof rec.status === 'number' && rec.status >= 100 && rec.status <= 599) httpStatuses.add(rec.status)
      if (typeof rec.statusCode === 'number' && rec.statusCode >= 100 && rec.statusCode <= 599) httpStatuses.add(rec.statusCode)
      cursor = rec.cause
    } else {
      messageParts.push(String(cursor))
      break
    }
  }

  const combinedMessage = messageParts.join(' | ')

  // 1. Proven NOT sent (local preflight, DNS, connection refused, TLS handshake rejection).
  for (const code of stringCodes) {
    if (PROVEN_NOT_SENT_CODES.has(code)) return 'not_sent'
  }
  if (/exceeds 25 MiB Whisper API limit|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEHOSTUNREACH\b|\bENETUNREACH\b/i.test(combinedMessage)) {
    return 'not_sent'
  }

  // Extract HTTP status codes embedded in server error strings (e.g. `HTTP 429`, `Whisper API 返回 401`).
  for (const match of combinedMessage.matchAll(/(?:HTTP|Whisper API 返回)\s*(\d{3})\b/gi)) {
    const num = Number(match[1])
    if (Number.isInteger(num) && num >= 400 && num <= 599) httpStatuses.add(num)
  }

  // 2. Definite remote rejection (explicit HTTP error except 408/504 timeouts, or explicit TaskError rejection).
  for (const status of httpStatuses) {
    if (status === 408 || status === 504) return 'unknown_outcome'
    if (status >= 400 && status <= 599) return 'definite_rejection'
  }
  for (const code of stringCodes) {
    if (DEFINITE_REJECTION_CODES.has(code)) return 'definite_rejection'
  }
  for (const num of numericCodes) {
    if (num === 401 || num === 403 || num === 429 || num === -32000 || (num <= -32600 && num >= -32603)) {
      return 'definite_rejection'
    }
  }

  // 3. Unknown post-send outcome (local timeout, socket reset, premature close, lost response, network drop).
  for (const code of stringCodes) {
    if (UNKNOWN_OUTCOME_CODES.has(code)) return 'unknown_outcome'
  }
  if (names.has('TimeoutError')) return 'unknown_outcome'
  if (names.has('TypeError') && messageParts.some(part => part.trim().toLowerCase() === 'fetch failed')) {
    return 'unknown_outcome'
  }
  if (
    /AI 调用超时|timed?\s*out|\btimeout\b|socket hang up|\bECONNRESET\b|\bETIMEDOUT\b|\bEPIPE\b|\bECONNABORTED\b|connection reset|premature close|unexpected end of (?:JSON|stream|file|input)|response lost|other side closed|broken pipe|stream closed|network error|\bterminated\b/i.test(
      combinedMessage,
    )
  ) {
    return 'unknown_outcome'
  }

  // 4. Other definite errors (e.g. validation, deterministic adapter/model failures).
  return 'definite_rejection'
}

export type SubtitlesCheckpointErrorReason = 'missing' | 'corrupt' | 'unreadable' | 'config_changed' | 'archive_failed'

export class SubtitlesCheckpointError extends Error {
  override readonly name = 'SubtitlesCheckpointError'
  readonly code = 'checkpoint_error'
  readonly reason: SubtitlesCheckpointErrorReason
  constructor(reason: SubtitlesCheckpointErrorReason, message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.reason = reason
  }
}

export class TranscriptConflictError extends Error {
  override readonly name = 'TranscriptConflictError'
  readonly code = 'transcript_conflict'
  readonly expectedRevision?: string
  readonly currentRevision?: string
  constructor(
    message: string,
    options?: { expectedRevision?: string; currentRevision?: string; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.expectedRevision = options?.expectedRevision
    this.currentRevision = options?.currentRevision
  }
}

export interface PipelineStartOptions {
  transcriptRevision?: string
  fromStage?: PipelineStage
  force?: boolean
  /** Reset attempts on chunks that already hit `maxAttempts` and run them again. */
  retryExhausted?: boolean
  /** Rebuild a corrupt manifest instead of throwing. Off by default. */
  resetCorruptManifest?: boolean
  /** Explicit user consent to archive/discard an invalid or mismatched ASR checkpoint and re-run ASR. */
  allowReRunAsr?: boolean
  /** Optional caller-chosen runId so an external queue coordinator correlates events 1-to-1. */
  runId?: string
  /** Authoritative queue item identity so manifest.execution tracks resetting -> prepared -> completed. */
  executionContext?: ExecutionContext
}

interface Job {
  transcriptRevision?: string
  publishedTranscriptRevision?: string
  materialId: string
  preset: PipelinePreset
  /** Preset plus the subtitle-source fingerprint. Every hash in the run uses this. */
  effective?: PipelinePreset
  fromStage?: PipelineStage
  force?: boolean
  retryExhausted?: boolean
  resetCorruptManifest?: boolean
  allowReRunAsr?: boolean
  executionContext?: ExecutionContext
  runId: string
  controller: AbortController
  pauseRequested: boolean
  shutdownRequested: boolean
  activeExternalCall?: ExternalCallKind
  activeExternalOperation?: ExternalCallOperation
  resolve: (summary: RunSummary) => void
  reject: (error: unknown) => void
  promise: Promise<RunSummary>
}

interface Finished {
  materialId: string
  phase: 'done' | 'failed' | 'cancelled' | 'paused' | 'interrupted'
  stage?: PipelineStage
  lastError?: string
  at: string
}

type StageOutcome = 'completed' | 'paused-mid-stage' | 'aborted'

const PROGRESS_MIN_MS = 250
const FRAME_BATCH = 8
const HISTORY_CAP = 50
const SAMPLE_CAP_MESSAGE = '采样点过多'

function stamp(now: () => Date): string {
  return now().toISOString()
}

function chunkOutputSchema(): Record<string, unknown> {
  return z.toJSONSchema(chunkUnderstandingOutputSchema) as Record<string, unknown>
}

function summaryOutputSchema(): Record<string, unknown> {
  return z.toJSONSchema(summarizeOutputSchema) as Record<string, unknown>
}

/**
 * One material at a time. A second `start` for the same id joins the running job
 * instead of starting another. Every manifest write goes through `updateManifest`.
 */
export class PipelineRunner {
  readonly #store: PipelineStore
  readonly #options: RunnerOptions
  readonly #media: MediaTools
  readonly #queue: Job[] = []
  readonly #jobs = new Map<string, Job>()
  readonly #listeners = new Set<(event: PipelineEvent) => void>()
  #active: Job | undefined
  #closed = false
  #pumping = false
  readonly #stage = new Map<string, PipelineStage>()
  readonly #progress = new Map<string, { done: number; total: number }>()
  readonly #lastProgressAt = new Map<string, number>()
  readonly #stageStartedAt = new Map<string, string>()
  readonly #currentChunk = new Map<string, number>()
  readonly #lastError = new Map<string, string>()
  readonly #history: Finished[] = []
  readonly #heartbeats = new Map<string, ReturnType<typeof setInterval>>()
  /** Jobs `close()` gave up on. Their `#run` finally must not resurrect them. */
  readonly #abandoned = new Set<string>()
  /** AI calls still in flight after a forced close. Their rejection is swallowed. */
  readonly #aiInflight = new Set<Promise<unknown>>()

  constructor(store: PipelineStore, options: RunnerOptions) {
    this.#store = store
    this.#options = options
    this.#media = options.media ?? defaultMedia()
  }

  start(materialId: string, preset: PipelinePreset, options?: PipelineStartOptions): Promise<RunSummary> {
    if (this.#closed) return Promise.reject(new Error('runner is closed'))
    const existing = this.#jobs.get(materialId)
    if (existing !== undefined) return existing.promise
    const controller = new AbortController()
    let resolve!: (summary: RunSummary) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<RunSummary>((res, rej) => {
      resolve = res
      reject = rej
    })
    const job: Job = {
      materialId,
      preset,
      fromStage: options?.fromStage,
      force: options?.force,
      transcriptRevision: options?.transcriptRevision,
      retryExhausted: options?.retryExhausted,
      resetCorruptManifest: options?.resetCorruptManifest,
      allowReRunAsr: options?.allowReRunAsr,
      executionContext: options?.executionContext,
      runId: options?.runId ?? `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      controller,
      pauseRequested: false,
      shutdownRequested: false,
      resolve,
      reject,
      promise,
    }
    this.#jobs.set(materialId, job)
    this.#lastError.delete(materialId)
    this.#forgetHistory(materialId)
    this.#queue.push(job)
    this.#emit({ type: 'stage', materialId, at: this.#at(), message: 'queued' })
    void this.#pump()
    return promise
  }

  async pause(materialId: string): Promise<void> {
    const job = this.#jobs.get(materialId)
    if (job === undefined || job.controller.signal.aborted) return
    job.pauseRequested = true
    if (this.#active?.materialId !== materialId) {
      const index = this.#queue.indexOf(job)
      if (index >= 0) this.#queue.splice(index, 1)
      this.#jobs.delete(materialId)
      this.#remember(materialId, 'paused')
      job.resolve({ materialId, runId: job.runId, outcome: 'paused' })
      this.#emit({ type: 'paused', materialId, at: this.#at(), runId: job.runId })
      return
    }
    this.#emit({
      type: 'pausing',
      materialId,
      stage: this.#stage.get(materialId),
      waitingForExternalCall: job.activeExternalCall !== undefined,
      at: this.#at(),
      runId: job.runId,
    })
  }

  async cancel(materialId: string): Promise<void> {
    const job = this.#jobs.get(materialId)
    if (job === undefined) return
    job.shutdownRequested = false
    job.controller.abort()
    if (this.#active?.materialId !== materialId) {
      const index = this.#queue.indexOf(job)
      if (index >= 0) this.#queue.splice(index, 1)
      this.#jobs.delete(materialId)
      job.resolve({ materialId, runId: job.runId, outcome: 'cancelled' })
      this.#emit({ type: 'cancelled', materialId, at: this.#at(), runId: job.runId })
    }
  }

  status(): PipelineStatus[] {
    const live = new Set<string>()
    const out: PipelineStatus[] = []
    for (const job of this.#jobs.values()) {
      live.add(job.materialId)
      const isActive = this.#active?.materialId === job.materialId
      const phase: PipelinePhase = !isActive
        ? 'queued'
        : job.pauseRequested && !job.controller.signal.aborted
          ? 'pausing'
          : 'running'
      out.push(this.#statusOf(job.materialId, phase, job.controller.signal.aborted, job.pauseRequested, job.activeExternalCall !== undefined))
    }
    for (const finished of this.#history) {
      if (live.has(finished.materialId)) continue
      out.push({
        materialId: finished.materialId,
        phase: finished.phase,
        stage: finished.stage,
        ...(finished.lastError !== undefined ? { lastError: finished.lastError } : {}),
        retryable: finished.phase === 'failed' || finished.phase === 'interrupted',
      })
    }
    return out
  }

  onEvent(listener: (event: PipelineEvent) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  async close(timeoutMs = 10_000, options?: { reason?: 'cancel' | 'shutdown'; pauseGraceMs?: number }): Promise<void> {
    this.#closed = true
    const reason = options?.reason ?? 'cancel'
    const jobs = [...this.#jobs.values()]
    if (reason === 'shutdown') {
      // Stop non-active queued jobs immediately as interrupted (not cancelled).
      for (const job of jobs) {
        if (this.#active?.runId === job.runId) continue
        const idx = this.#queue.indexOf(job)
        if (idx >= 0) this.#queue.splice(idx, 1)
        this.#jobs.delete(job.materialId)
        this.#remember(job.materialId, 'interrupted')
        job.resolve({ materialId: job.materialId, runId: job.runId, outcome: 'interrupted' })
        this.#emit({ type: 'interrupted', materialId: job.materialId, at: this.#at(), runId: job.runId })
      }
      const active = this.#active
      if (active !== undefined) {
        active.shutdownRequested = true
        active.pauseRequested = true
        const pauseGraceMs = Math.max(0, Math.min(options?.pauseGraceMs ?? Math.min(2_000, Math.floor(timeoutMs / 2)), timeoutMs))
        if (pauseGraceMs > 0) {
          let graceTimer: ReturnType<typeof setTimeout> | undefined
          const grace = new Promise<void>(resolve => { graceTimer = setTimeout(resolve, pauseGraceMs) })
          await Promise.race([active.promise.then(() => undefined, () => undefined), grace])
          if (graceTimer !== undefined) clearTimeout(graceTimer)
        }
        if (this.#jobs.has(active.materialId)) active.controller.abort()
      }
    } else {
      for (const job of jobs) job.controller.abort()
    }
    const remaining = [...this.#jobs.values()]
    if (remaining.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs)
    })
    const finished = await Promise.race([
      Promise.allSettled(remaining.map(job => job.promise)).then(() => true),
      timeout.then(() => false),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (finished) return
    // An AI call that ignores its signal is not actually stopped. Mark abandoned so another runner can take over.
    for (const job of remaining) {
      if (!this.#jobs.has(job.materialId)) continue
      this.#abandoned.add(job.runId)
      const beat = this.#heartbeats.get(job.materialId)
      if (beat !== undefined) clearInterval(beat)
      this.#heartbeats.delete(job.materialId)
      const stage = this.#stage.get(job.materialId)
      this.#jobs.delete(job.materialId)
      const queued = this.#queue.indexOf(job)
      if (queued >= 0) this.#queue.splice(queued, 1)
      if (this.#active?.runId === job.runId) this.#active = undefined
      if (stage !== undefined) {
        await this.#mutate(job.materialId, current => {
          const state = current.stages[stage] ?? pendingStage()
          if (reason === 'shutdown') {
            state.status = 'running'
            state.heartbeatAt = new Date(0).toISOString()
          } else {
            state.status = 'cancelled'
            state.cancelRequested = true
            state.cancelledAt = this.#at()
          }
          current.stages[stage] = state
        }).catch(() => undefined)
      }
      const outcome = reason === 'shutdown' ? 'interrupted' : 'cancelled'
      this.#remember(job.materialId, outcome, stage)
      job.resolve({
        materialId: job.materialId,
        runId: job.runId,
        outcome,
        ...(stage === undefined ? {} : { pausedStage: stage }),
        ...(reason === 'shutdown' && job.activeExternalCall !== undefined ? { externalCallInFlight: job.activeExternalCall } : {}),
        ...(reason === 'shutdown' && job.activeExternalOperation !== undefined ? { externalCallOperation: job.activeExternalOperation } : {}),
      })
    }
    for (const pending of this.#aiInflight) pending.catch(() => undefined)
  }

  async #pump(): Promise<void> {
    if (this.#pumping) return
    this.#pumping = true
    try {
      while (this.#queue.length > 0) {
        const job = this.#queue.shift()
        if (job === undefined) break
        this.#active = job
        try {
          const summary = await this.#run(job)
          job.resolve(summary)
        } catch (error) {
          job.reject(error)
        } finally {
          if (!this.#abandoned.has(job.runId)) this.#jobs.delete(job.materialId)
          this.#stage.delete(job.materialId)
          this.#progress.delete(job.materialId)
          this.#stageStartedAt.delete(job.materialId)
          this.#currentChunk.delete(job.materialId)
          if (this.#active?.runId === job.runId) this.#active = undefined
        }
      }
    } finally {
      this.#pumping = false
    }
  }

  async #run(job: Job): Promise<RunSummary> {
    const { materialId } = job
    const signal = job.controller.signal
    this.#checkStartOptions()
    let manifest = await this.#loadManifest(materialId, job.preset, job.resetCorruptManifest === true)
    const sourceFingerprint = await this.#fingerprint(materialId, manifest)
    const preset = await this.#effectivePreset(job, manifest)
    job.effective = preset
    resolvedParams(preset)

    const ctx = job.executionContext
    const matchingExec =
      ctx !== undefined
      && manifest.execution?.itemId === ctx.itemId
      && manifest.execution?.attempt === ctx.attempt
        ? manifest.execution
        : undefined

    // If this exact item+attempt already recorded `publishedTranscriptRevision`, use it as the baseline
    // for subsequent checks so resuming after subtitles succeeded does not falsely conflict with itself.
    if (matchingExec?.publishedTranscriptRevision !== undefined) {
      job.transcriptRevision = matchingExec.publishedTranscriptRevision
      job.publishedTranscriptRevision = matchingExec.publishedTranscriptRevision
    }
    if (job.transcriptRevision === undefined && ctx === undefined) {
      job.transcriptRevision = await this.#store.transcriptRevision?.(materialId)
    }

    // Already completed for this exact item+attempt: verify readable artifacts and finish without re-running.
    if (matchingExec?.phase === 'completed') {
      const valid = await this.#verifyCompletedArtifacts(materialId, manifest)
      if (valid) {
        this.#remember(materialId, 'done')
        this.#emit({ type: 'done', materialId, at: this.#at(), runId: job.runId })
        return {
          materialId,
          runId: job.runId,
          outcome: 'done',
          executionPhase: 'completed',
          ...(matchingExec.publishedTranscriptRevision === undefined
            ? {}
            : { publishedTranscriptRevision: matchingExec.publishedTranscriptRevision }),
        }
      }
    }

    const alreadyPreparedForItem = matchingExec?.phase === 'prepared'
    const resumingResettingForItem = matchingExec?.phase === 'resetting'
    const effectiveForce = job.force === true && !alreadyPreparedForItem

    const decision = decideRerun({
      manifest,
      preset,
      sourceFingerprint,
      nowMs: this.#now().getTime(),
      heartbeatIntervalMs: this.#heartbeatMs(),
      runId: job.runId,
    })
    if (decision.kind === 'conflict' && !effectiveForce && !resumingResettingForItem) {
      throw new PipelineConflictError(`material ${materialId} is already running in another process`)
    }
    const startAt: PipelineStage = resumingResettingForItem
      ? (matchingExec?.resetFromStage ?? job.fromStage ?? 'probe')
      : effectiveForce
        ? (job.fromStage ?? 'probe')
        : decision.kind === 'reset-all'
          ? 'probe'
          : (job.fromStage ?? (decision.kind === 'from' ? decision.stage : 'probe'))
    if (job.fromStage !== undefined && !resumingResettingForItem) {
      const earliest = this.#earliestIncomplete(manifest, preset, job.fromStage)
      if (earliest !== undefined && PIPELINE_STAGES.indexOf(earliest) < PIPELINE_STAGES.indexOf(job.fromStage)) {
        throw new PipelinePresetError(`fromStage=${job.fromStage} 越过了未完成的 ${earliest}`)
      }
    }

    // Verify transcript revision authorization BEFORE acquiring/wiping whenever subtitles may be rewritten
    // or a destructive reset has not yet completed.
    const subIdx = PIPELINE_STAGES.indexOf('subtitles')
    const startIdx = PIPELINE_STAGES.indexOf(startAt)
    const subtitlesDoneWithSameHash =
      manifest.stages.subtitles?.status === 'done'
      && manifest.stagePreset.subtitles?.hash === stagePresetOf(preset, 'subtitles').hash
    const willTouchSubtitlesOrReset =
      resumingResettingForItem
      || effectiveForce
      || decision.kind === 'reset-all'
      || (startIdx <= subIdx && !subtitlesDoneWithSameHash)
    if (job.transcriptRevision !== undefined && willTouchSubtitlesOrReset && this.#store.transcriptRevision !== undefined) {
      const currentRev = await this.#store.transcriptRevision(materialId)
      if (currentRev !== job.transcriptRevision) {
        const message = '字幕版本已在确认后发生变化，已保留当前字幕和备份，未执行破坏性重置'
        this.#remember(materialId, 'failed', 'subtitles', message)
        this.#emit({ type: 'failed', materialId, stage: 'subtitles', error: message, at: this.#at(), runId: job.runId })
        return {
          materialId,
          runId: job.runId,
          outcome: 'failed',
          failedStage: 'subtitles',
          errorCode: 'transcript_conflict',
          currentTranscriptRevision: currentRev,
          error: message,
        }
      }
    }

    const claimed = await this.#acquire(materialId, startAt, manifest, decision.kind === 'conflict' ? false : true)
    if (!claimed) throw new PipelineConflictError(`material ${materialId} is already running in another process`)

    const understandingOnly = !alreadyPreparedForItem && decision.kind === 'from' && !effectiveForce && startAt === 'understanding'
      && manifest.stagePreset.understanding?.hash === stagePresetOf(preset, 'understanding').hash
    // A failed segment used to be the only thing the next start retried, so a later
    // cancel-and-start never left that segment. Redo the whole understanding stage.
    const redoUnderstanding = !effectiveForce && startAt === 'understanding'
      && (manifest.stages.understanding?.status === 'failed' || manifest.chunks.some(chunk => chunk.status === 'failed'))
    const keepFrames = decision.kind !== 'reset-all' && !effectiveForce && !resumingResettingForItem && startAt === 'frames'
      && (manifest.stages.frames?.status === 'pending' || manifest.stages.frames?.status === 'failed' || manifest.stages.frames?.status === 'cancelled' || manifest.stages.frames?.status === 'running')

    const needsWipeAll = !alreadyPreparedForItem && (
      decision.kind === 'reset-all'
      || ((effectiveForce || resumingResettingForItem) && startAt === 'probe')
    )
    const needsForceReset = !alreadyPreparedForItem && !needsWipeAll && (effectiveForce || resumingResettingForItem)
    const needsFromReset = !alreadyPreparedForItem && !needsWipeAll && !needsForceReset && !redoUnderstanding && !understandingOnly
      && decision.kind === 'from' && !this.#alreadyFresh(manifest, preset, startAt)
    const needsDestructiveReset = needsWipeAll || needsForceReset || needsFromReset || redoUnderstanding || understandingOnly

    const fullPresetHash = this.#options.presetHash?.(preset) ?? presetHash(preset)
    const buildExecutionRecord = (phase: ExecutionPhase, prev?: MaterialManifest['execution']): MaterialManifest['execution'] => {
      if (ctx === undefined) return prev
      const published = job.publishedTranscriptRevision ?? prev?.publishedTranscriptRevision
      return {
        itemId: ctx.itemId,
        attempt: ctx.attempt,
        runId: job.runId,
        requestedMode: ctx.requestedMode,
        phase,
        ...(needsDestructiveReset || phase === 'resetting' ? { resetFromStage: startAt } : (prev?.resetFromStage === undefined ? {} : { resetFromStage: prev.resetFromStage })),
        ...(sourceFingerprint === undefined ? {} : { sourceFingerprint }),
        presetRevision: ctx.presetRevision ?? fullPresetHash,
        ...(job.transcriptRevision === undefined ? {} : { acceptedTranscriptRevision: prev?.acceptedTranscriptRevision ?? job.transcriptRevision }),
        ...(published === undefined ? {} : { publishedTranscriptRevision: published }),
        updatedAt: this.#at(),
      }
    }

    // Step 2 (architecture §5): record `resetting` BEFORE deleting any derived artifact so crashes during
    // cleanup are distinguishable from old completed manifests and can be idempotently finished on recovery.
    if (ctx !== undefined && needsDestructiveReset) {
      manifest = await this.#mutate(materialId, current => {
        current.execution = buildExecutionRecord('resetting', current.execution)
      })
    }

    const finalizePrepared = (current: MaterialManifest): void => {
      current.pipelineVersion = PIPELINE_VERSION
      if (sourceFingerprint !== undefined) current.sourceFingerprint = sourceFingerprint
      current.preset = { id: preset.id, hash: fullPresetHash }
      if (ctx !== undefined) {
        current.execution = buildExecutionRecord('prepared', current.execution)
      }
      const state = current.stages[startAt] ?? pendingStage()
      if (state.runId !== job.runId) {
        state.status = 'running'
        state.runId = job.runId
        state.heartbeatAt = this.#at()
        current.stages[startAt] = state
      }
    }

    // Step 3 (architecture §5): run idempotent disk cleanup while preserving execution record, transcript,
    // backup, and unarchived checkpoint; then atomically commit initial stage states together with `prepared`.
    if (needsWipeAll) {
      manifest = await this.#wipeAll(materialId, finalizePrepared)
    } else if (needsForceReset) {
      manifest = await this.#resetFrom(materialId, startAt, false, finalizePrepared)
    } else if (redoUnderstanding) {
      manifest = await this.#restartUnderstanding(materialId, finalizePrepared)
    } else if (understandingOnly) {
      await this.#store.clearStage(materialId, 'summary', { force: true })
      manifest = await this.#mutate(materialId, finalizePrepared)
    } else if (needsFromReset) {
      manifest = await this.#resetFrom(materialId, startAt, keepFrames, finalizePrepared)
    } else {
      manifest = await this.#mutate(materialId, finalizePrepared)
    }
    const order = stagesFrom(startAt)
    const beat = (): void => {
      const stage = this.#stage.get(materialId)
      if (stage === undefined) return
      void this.#mutate(materialId, current => {
        const state = current.stages[stage]
        if (state !== undefined && state.status === 'running') state.heartbeatAt = this.#at()
      }).catch(() => undefined)
    }
    const heart = setInterval(beat, this.#heartbeatMs())
    this.#heartbeats.set(materialId, heart)
    try {
      for (const stage of order) {
        if (signal.aborted) return await this.#stopAborted(job, stage)
        if (job.pauseRequested) return await this.#pauseBetweenStages(job, stage)
        const current = await this.#read(materialId)
        const status = current.stages[stage]?.status
        const hash = current.stagePreset[stage]?.hash
        // Once `prepared` has been written for this item, already-completed stages are reused across pauses/restarts.
        if ((status === 'done' || status === 'skipped') && hash === stagePresetOf(this.#preset(job), stage).hash && !effectiveForce) {
          continue
        }
        await this.#beginStage(job, stage)
        try {
          const outcome = await this.#stageBody(job, stage)
          if (signal.aborted || outcome === 'aborted') return await this.#stopAborted(job, stage)
          if (outcome === 'paused-mid-stage') return await this.#pauseMidStage(job, stage)
          await this.#finishStage(materialId, stage, preset)
          if (job.pauseRequested) {
            const nextStage = order[order.indexOf(stage) + 1]
            if (nextStage !== undefined) return await this.#pauseBetweenStages(job, nextStage)
          }
        } catch (error) {
          if (signal.aborted) return await this.#stopAborted(job, stage)
          if (error instanceof PauseRequestedError) return await this.#pauseMidStage(job, stage)
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
          if (this.#abandoned.has(job.runId)) return { materialId, runId: job.runId, outcome: job.shutdownRequested ? 'interrupted' : 'cancelled' }
          if (error instanceof UnknownExternalCallError) {
            // Preserve already-committed stage/chunk artifacts and keep inFlightCall intact for explicit confirmation.
            await this.#mutate(job.materialId, currentManifest => {
              const state = currentManifest.stages[stage]
              if (state !== undefined && state.status === 'running') {
                state.status = 'pending'
                state.runId = undefined
                state.heartbeatAt = undefined
                currentManifest.stages[stage] = state
              }
            }).catch(() => undefined)
            this.#remember(job.materialId, 'interrupted', stage, message)
            this.#emit({ type: 'interrupted', materialId: job.materialId, stage, error: message, at: this.#at(), runId: job.runId })
            return {
              materialId,
              runId: job.runId,
              outcome: 'interrupted',
              pausedStage: stage,
              externalCallInFlight: error.kind,
              externalCallOperation: error.operation,
              errorCode: 'unknown_external_call',
              ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
              error: message,
            }
          }
          if (
            error instanceof ExternalCallPersistError
            || error instanceof LocalCommitError
            || error instanceof SubtitlesCheckpointError
            || error instanceof TranscriptConflictError
          ) {
            // Preserve already-committed stage/chunk/checkpoint artifacts: never mark stage 'failed'
            // (which would trigger destructive redoUnderstanding on resume) and never overwrite an already-'done' stage.
            await this.#mutate(materialId, currentManifest => {
              const state = currentManifest.stages[stage]
              if (state !== undefined && state.status === 'running') {
                state.status = 'pending'
                state.runId = undefined
                state.heartbeatAt = undefined
                currentManifest.stages[stage] = state
              }
            }).catch(() => undefined)
            const errorCode: RunErrorCode =
              error instanceof ExternalCallPersistError
                ? (error.phase === 'before' ? 'persist_before_failed' : 'persist_clear_failed')
                : error instanceof LocalCommitError
                  ? 'local_commit_failed'
                  : error instanceof TranscriptConflictError
                    ? 'transcript_conflict'
                    : (error.reason === 'config_changed'
                        ? 'asr_config_changed'
                        : error.reason === 'archive_failed'
                          ? 'checkpoint_archive_failed'
                          : (`checkpoint_${error.reason}` as 'checkpoint_missing' | 'checkpoint_corrupt' | 'checkpoint_unreadable'))
            const externalCallInFlight =
              error instanceof LocalCommitError ? error.kind : undefined
            const externalCallOperation =
              error instanceof LocalCommitError ? job.activeExternalOperation : undefined
            const currentTranscriptRevision =
              error instanceof TranscriptConflictError ? error.currentRevision : undefined
            this.#remember(materialId, 'failed', stage, message)
            this.#emit({ type: 'failed', materialId, stage, error: message, at: this.#at(), runId: job.runId })
            return {
              materialId,
              runId: job.runId,
              outcome: 'failed',
              failedStage: stage,
              errorCode,
              ...(externalCallInFlight === undefined ? {} : { externalCallInFlight }),
              ...(externalCallOperation === undefined ? {} : { externalCallOperation }),
              ...(currentTranscriptRevision === undefined ? {} : { currentTranscriptRevision }),
              ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
              error: message,
            }
          }
          await this.#mutate(materialId, currentManifest => {
            const state = currentManifest.stages[stage] ?? pendingStage()
            state.status = 'failed'
            state.error = message
            state.finishedAt = this.#at()
            currentManifest.stages[stage] = state
          }).catch(() => undefined)
          this.#remember(materialId, 'failed', stage, message)
          this.#emit({ type: 'failed', materialId, stage, error: message, at: this.#at(), runId: job.runId })
          return {
            materialId,
            runId: job.runId,
            outcome: 'failed',
            failedStage: stage,
            ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
            error: message,
          }
        }
      }

      // Step 4 (architecture §5): verify completed artifacts are readable before recording `completed`.
      const finalManifest = await this.#read(materialId)
      const verified = await this.#verifyCompletedArtifacts(materialId, finalManifest)
      if (!verified) {
        const message = '最终产物可读性校验未通过，未标记为已完成'
        this.#remember(materialId, 'failed', 'index', message)
        this.#emit({ type: 'failed', materialId, stage: 'index', error: message, at: this.#at(), runId: job.runId })
        return { materialId, runId: job.runId, outcome: 'failed', failedStage: 'index', error: message }
      }
      if (ctx !== undefined) {
        await this.#mutate(materialId, current => {
          current.execution = buildExecutionRecord('completed', current.execution)
        })
      }
      this.#remember(materialId, 'done')
      this.#emit({ type: 'done', materialId, at: this.#at(), runId: job.runId })
      return {
        materialId,
        runId: job.runId,
        outcome: 'done',
        ...(ctx === undefined ? {} : { executionPhase: 'completed' }),
        ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
      }
    } finally {
      clearInterval(heart)
      this.#heartbeats.delete(materialId)
      if (this.#abandoned.has(job.runId)) {
        // close() already wrote terminal state and resolved the job.
      }
    }
  }

  async #stageBody(job: Job, stage: PipelineStage): Promise<StageOutcome> {
    switch (stage) {
      case 'probe': await this.#probe(job); return 'completed'
      case 'subtitles': return this.#subtitles(job)
      case 'frames': return this.#frames(job)
      case 'chunks': await this.#chunks(job); return 'completed'
      case 'understanding': return this.#understanding(job)
      case 'summary': await this.#summary(job); return 'completed'
      case 'index': await this.#index(job); return 'completed'
      default: return 'completed'
    }
  }

  async #probe(job: Job): Promise<void> {
    const file = await this.#store.sourcePath(job.materialId)
    const json = await this.#media.probe(file, job.controller.signal)
    let probe = normalizeProbe(json)
    if (typeof probe.durationSec !== 'number' || probe.durationSec <= 0) {
      const fps = typeof probe.video?.fps === 'number' ? probe.video.fps : undefined
      const estimated = await probeDurationByPackets(file, fps, job.controller.signal)
      if (estimated !== undefined && estimated > 0) probe = { ...probe, durationSec: estimated, durationSource: 'packets' }
    }
    if (probe.video === undefined) throw new Error('没有视频流')
    if (typeof probe.durationSec !== 'number' || probe.durationSec <= 0) {
      throw new Error('视频时长缺失或为 0，probe 无法继续')
    }
    await this.#mutate(job.materialId, current => {
      current.probe = probe
    })
  }

  async #subtitles(job: Job): Promise<StageOutcome> {
    const manifest = await this.#read(job.materialId)
    const probe = manifest.probe
    if (probe === undefined) throw new Error('probe 尚未完成')
    const file = await this.#store.sourcePath(job.materialId)
    const view = await this.#store.get(job.materialId)
    const relative = this.#relativeVideo(view?.path, file)
    const effective = this.#preset(job)
    const params = resolvedParams(effective)
    const duration = typeof probe.durationSec === 'number' ? probe.durationSec : undefined
    const subStageHash = hashStage(effective, 'subtitles')
    const asrConfigSignature = effective.asrConfigSignature
    const sourceFingerprint = view?.fingerprint ?? manifest.sourceFingerprint
    const currentTranscriptRev = job.transcriptRevision ?? await this.#store.transcriptRevision?.(job.materialId)
    const existingTranscript = await this.#store.readTranscript(job.materialId).catch(() => undefined)
    const hasManualTranscript = existingTranscript?.corrected?.by === 'manual'

    let choice = await this.#resolveReusableSubtitlesCheckpoint(job, manifest, {
      sourceFingerprint,
      subStageHash,
      asrConfigSignature,
      currentTranscriptRev,
      hasManualTranscript,
    })
    let publishedDuringExternalCall = false

    if (choice === undefined) {
      const transcribe = this.#options.ai.transcribe
      try {
        choice = await resolveSubtitles({
          videoPath: relative,
          probe,
          entries: await this.#options.listDir(relative),
          readSubtitleFile: relativeName => this.#options.readSubtitleFile(relativeName),
          extractEmbedded: index => this.#media.extractEmbeddedSubtitle(file, index, job.controller.signal),
          ai: transcribe === undefined
            ? this.#options.ai
            : {
                ...this.#options.ai,
                transcribe: input =>
                  this.#externalCall(job, 'transcribe', {
                    stage: 'subtitles',
                    inputVersion: `${sourceFingerprint ?? ''}:${subStageHash}`,
                    configSignature: asrConfigSignature,
                    call: signal => Promise.resolve(transcribe(input, signal)),
                    commit: async (res, op) => {
                      const asrTranscript = buildTranscript(res.segments, 'asr', duration, res.language)
                      if (params.correctSubtitles) {
                        await this.#saveSubtitlesCheckpoint(job.materialId, {
                          sourceFingerprint,
                          stageHash: subStageHash,
                          asrConfigSignature,
                          transcriptRevision: currentTranscriptRev,
                          opId: op.opId,
                          skipped: false,
                          transcript: asrTranscript,
                        }, op)
                      } else {
                        await this.#publishSubtitlesResult(job, asrTranscript, { transcript: asrTranscript, skipped: false }, undefined, true, op)
                        publishedDuringExternalCall = true
                      }
                    },
                  }),
              },
          extractAudio: this.#options.extractAudio === undefined ? undefined : signal => this.#options.extractAudio!(file, signal),
          shouldPause: () => job.pauseRequested,
          preferredLanguages: params.preferredLanguages ?? [],
          signal: job.controller.signal,
        })
      } catch (error) {
        if (error instanceof PauseRequestedError) return 'paused-mid-stage'
        throw error
      }
      if (job.controller.signal.aborted) return 'aborted'
      if (job.pauseRequested && !publishedDuringExternalCall) {
        return 'paused-mid-stage'
      }
    }

    if (publishedDuringExternalCall) return 'completed'

    if (params.correctSubtitles) {
      if (job.pauseRequested) return 'paused-mid-stage'
      let publishedByCorrection = false
      const corrected = await this.#correctSubtitles(job, choice.transcript, async (finalTranscript, op) => {
        await this.#publishSubtitlesResult(job, finalTranscript, choice!, undefined, true, op)
        publishedByCorrection = true
      })
      if (publishedByCorrection) return 'completed'
      job.controller.signal.throwIfAborted()
      await this.#publishSubtitlesResult(job, corrected.transcript, choice, corrected.warning, true)
      return 'completed'
    }

    job.controller.signal.throwIfAborted()
    await this.#publishSubtitlesResult(job, choice.transcript, choice, undefined, true)
    return 'completed'
  }

  async #resolveReusableSubtitlesCheckpoint(
    job: Job,
    manifest: MaterialManifest,
    ctx: {
      sourceFingerprint?: string
      subStageHash: string
      asrConfigSignature?: string
      currentTranscriptRev?: string
      hasManualTranscript: boolean
    },
  ): Promise<SubtitleChoice | undefined> {
    const checkpoint = manifest.subtitlesCheckpoint
    if (checkpoint === undefined || ctx.hasManualTranscript) return undefined

    let saved: Transcript | undefined = checkpoint.transcript
    let invalidReason: SubtitlesCheckpointErrorReason | undefined
    let invalidMessage = ''
    let invalidCause: unknown

    if (saved === undefined) {
      if (this.#store.readSubtitlesCheckpoint === undefined) {
        invalidReason = 'missing'
        invalidMessage = '已记录的语音转写中间结果缺失；重新转写将再次调用语音识别并可能产生费用，请确认后再继续'
      } else {
        try {
          saved = await this.#store.readSubtitlesCheckpoint(job.materialId)
          if (saved === undefined) {
            invalidReason = 'missing'
            invalidMessage = '已记录的语音转写中间结果文件缺失；重新转写将再次调用语音识别并可能产生费用，请确认后再继续'
          }
        } catch (error) {
          invalidCause = error
          const errCode = error !== null && typeof error === 'object' && 'code' in error
            ? String((error as { code?: unknown }).code)
            : ''
          const isCorrupt =
            error instanceof MaterialParseError
            || error instanceof MaterialVersionError
            || error instanceof SyntaxError
            || errCode === 'corrupt'
            || errCode === 'unsupported'
          if (isCorrupt) {
            invalidReason = 'corrupt'
            invalidMessage = '已保存的语音转写中间结果已损坏（原文件已保留）；重新转写将再次调用语音识别并可能产生费用，请确认后再继续'
          } else {
            const detail = error instanceof Error ? error.message : String(error)
            invalidReason = 'unreadable'
            invalidMessage = `暂时无法读取已保存的语音转写中间结果（原文件已保留）：${detail}。修复后可点击重试读取，无需重新转写`
          }
        }
      }
    }

    if (invalidReason === undefined) {
      if (checkpoint.asrConfigSignature !== ctx.asrConfigSignature) {
        invalidReason = 'config_changed'
        invalidMessage = '检测到语音转写配置（模型或语言）已变更，已暂停以保护既有转写结果并避免隐式重复计费；确认重新转写将按新配置执行，也可恢复原配置后继续'
      } else if (checkpoint.sourceFingerprint !== ctx.sourceFingerprint) {
        invalidReason = 'config_changed'
        invalidMessage = '视频源文件已变化，既有转写中间结果不再匹配；确认重新转写将可能产生费用'
      } else if (checkpoint.stageHash !== ctx.subStageHash) {
        invalidReason = 'config_changed'
        invalidMessage = '字幕预处理配置已变更，既有转写中间结果不再匹配；确认重新转写将可能产生费用'
      } else if (ctx.currentTranscriptRev !== undefined && checkpoint.transcriptRevision !== ctx.currentTranscriptRev) {
        invalidReason = 'config_changed'
        invalidMessage = '字幕版本已更新，既有转写中间结果不再匹配；确认继续将重新处理'
      }
    }

    if (invalidReason !== undefined) {
      // Temporary read errors NEVER authorize overwriting or re-transcribing; only re-read is allowed.
      if (job.allowReRunAsr === true && invalidReason !== 'unreadable') {
        if (invalidReason === 'missing') {
          // Confirmed missing file: handle separately without attempting to copy a non-existent file.
          await this.#mutate(job.materialId, current => {
            current.subtitlesCheckpoint = undefined
          })
          return undefined
        }
        // Crash-safe checkpoint replacement (architecture §6):
        // 1. Write verifiable archive copy named by opId (original file untouched).
        // 2. Persist archive reference in manifest.
        // 3. Delete active checkpoint path.
        // 4. Clear manifest.subtitlesCheckpoint.
        // Any failure preserves the original file and manifest reference and blocks new ASR!
        const archiveKey =
          checkpoint.opId
          ?? createHash('sha256')
            .update(JSON.stringify({
              fp: checkpoint.sourceFingerprint ?? '',
              hash: checkpoint.stageHash,
              sig: checkpoint.asrConfigSignature ?? '',
              rev: checkpoint.transcriptRevision ?? '',
            }))
            .digest('hex')
            .slice(0, 16)
        if (this.#store.archiveSubtitlesCheckpoint !== undefined) {
          let archivePath: string | undefined
          try {
            const archived = await this.#store.archiveSubtitlesCheckpoint(job.materialId, { archiveKey })
            if (typeof archived === 'string') {
              archivePath = archived
            } else if (archived !== undefined && typeof archived === 'object') {
              if (archived.status === 'missing') {
                // File vanished after confirmation; reuse prior archivedPath if already recorded.
                archivePath = checkpoint.archivedPath
              } else {
                archivePath = archived.archivePath
              }
            }
          } catch (archiveErr) {
            const detail = archiveErr instanceof Error ? archiveErr.message : String(archiveErr)
            throw new SubtitlesCheckpointError(
              'archive_failed',
              `归档旧语音转写检查点失败（原文件与引用已保留，未重新转写）：${detail}`,
              { cause: archiveErr },
            )
          }
          try {
            if (archivePath !== undefined) {
              const archivedAt = this.#at()
              await this.#mutate(job.materialId, current => {
                if (current.subtitlesCheckpoint !== undefined) {
                  current.subtitlesCheckpoint = { ...current.subtitlesCheckpoint, archivedPath: archivePath }
                }
                const list = current.archivedSubtitlesCheckpoints ?? []
                if (!list.some(entry => entry.archivePath === archivePath)) {
                  current.archivedSubtitlesCheckpoints = [
                    ...list,
                    {
                      ...(checkpoint.opId === undefined ? {} : { opId: checkpoint.opId }),
                      archivePath,
                      archivedAt,
                      ...(checkpoint.sourceFingerprint === undefined ? {} : { sourceFingerprint: checkpoint.sourceFingerprint }),
                      ...(checkpoint.asrConfigSignature === undefined ? {} : { asrConfigSignature: checkpoint.asrConfigSignature }),
                    },
                  ]
                }
              })
            }
            if (this.#store.clearSubtitlesCheckpoint !== undefined) {
              await this.#store.clearSubtitlesCheckpoint(job.materialId)
            }
            await this.#mutate(job.materialId, current => {
              current.subtitlesCheckpoint = undefined
            })
          } catch (cleanupErr) {
            const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)
            throw new SubtitlesCheckpointError(
              'archive_failed',
              `更新转写检查点归档引用失败（原文件与归档已保留，未重新转写）：${detail}`,
              { cause: cleanupErr },
            )
          }
          return undefined
        }
        // Fallback for stores without separate checkpoint files (e.g. inline test checkpoint).
        await this.#mutate(job.materialId, current => {
          current.subtitlesCheckpoint = undefined
        })
        return undefined
      }
      throw new SubtitlesCheckpointError(
        invalidReason,
        invalidMessage,
        invalidCause === undefined ? undefined : { cause: invalidCause },
      )
    }

    return {
      transcript: saved!,
      ...(checkpoint.used === undefined ? {} : { used: checkpoint.used }),
      skipped: checkpoint.skipped,
    }
  }

  async #saveSubtitlesCheckpoint(
    id: string,
    input: {
      sourceFingerprint?: string
      stageHash: string
      asrConfigSignature?: string
      transcriptRevision?: string
      opId?: string
      used?: string
      skipped: boolean
      transcript: Transcript
    },
    op?: ExternalCallOperation,
  ): Promise<void> {
    if (this.#store.writeSubtitlesCheckpoint !== undefined) {
      await this.#store.writeSubtitlesCheckpoint(id, input.transcript)
    }
    await this.#mutate(id, current => {
      current.subtitlesCheckpoint = {
        ...(input.sourceFingerprint === undefined ? {} : { sourceFingerprint: input.sourceFingerprint }),
        stageHash: input.stageHash,
        ...(input.asrConfigSignature === undefined ? {} : { asrConfigSignature: input.asrConfigSignature }),
        ...(input.transcriptRevision === undefined ? {} : { transcriptRevision: input.transcriptRevision }),
        ...(input.opId === undefined ? {} : { opId: input.opId }),
        ...(input.used === undefined ? {} : { used: input.used }),
        skipped: input.skipped,
        ...(this.#store.writeSubtitlesCheckpoint === undefined ? { transcript: input.transcript } : {}),
      }
      if (op !== undefined) {
        current.committedOperations = {
          ...(current.committedOperations ?? {}),
          [this.#operationKey(op)]: this.#toCommittedOperation(op),
        }
      }
    })
  }

  async #publishSubtitlesResult(
    job: Job,
    result: Transcript,
    choice: SubtitleChoice,
    warning?: string,
    markStageDone = false,
    op?: ExternalCallOperation,
  ): Promise<void> {
    job.controller.signal.throwIfAborted()
    let publishedRevision: string | undefined
    if (this.#store.publishTranscript !== undefined && job.transcriptRevision !== undefined) {
      try {
        const pub = await this.#store.publishTranscript(
          job.materialId,
          job.transcriptRevision,
          result,
          choice.transcript,
          job.controller.signal,
          { expectedRunId: job.runId },
        )
        if (pub !== undefined && typeof pub === 'object' && 'revision' in pub && typeof pub.revision === 'string') {
          publishedRevision = pub.revision
        }
      } catch (error) {
        const errCode = error !== null && typeof error === 'object' && 'code' in error
          ? String((error as { code?: unknown }).code)
          : ''
        if (errCode === 'conflict') {
          const currentRevision = await this.#store.transcriptRevision?.(job.materialId).catch(() => undefined)
          const msg = error instanceof Error ? error.message : '字幕已更新，保留当前版本'
          throw new TranscriptConflictError(msg, {
            expectedRevision: job.transcriptRevision,
            currentRevision,
            cause: error,
          })
        }
        throw error
      }
    } else {
      if (result.corrected !== undefined) await this.#keepOriginal(job.materialId, choice.transcript)
      await this.#store.writeTranscript(job.materialId, result)
      publishedRevision = await this.#store.transcriptRevision?.(job.materialId).catch(() => undefined)
    }
    if (publishedRevision !== undefined) {
      job.transcriptRevision = publishedRevision
      job.publishedTranscriptRevision = publishedRevision
    }
    await this.#store.clearSubtitlesCheckpoint?.(job.materialId).catch(() => undefined)
    const preset = this.#preset(job)
    await this.#mutate(job.materialId, current => {
      current.artifacts = {
        ...current.artifacts,
        transcript: 'transcript.json',
        ...(choice.used !== undefined ? { subtitleFiles: [choice.used] } : { subtitleFiles: [] }),
      }
      current.subtitlesCheckpoint = undefined
      if (
        publishedRevision !== undefined
        && current.execution !== undefined
        && (job.executionContext === undefined
          || (current.execution.itemId === job.executionContext.itemId
            && current.execution.attempt === job.executionContext.attempt))
      ) {
        current.execution.publishedTranscriptRevision = publishedRevision
        current.execution.updatedAt = this.#at()
      }
      if (op !== undefined) {
        current.committedOperations = {
          ...(current.committedOperations ?? {}),
          [this.#operationKey(op)]: this.#toCommittedOperation(op),
        }
      }
      const state = current.stages.subtitles ?? pendingStage()
      state.warning = warning
      if (choice.skipped) {
        state.status = 'skipped'
      } else if (markStageDone) {
        state.status = 'done'
        state.error = undefined
        state.finishedAt = this.#at()
        state.heartbeatAt = undefined
      }
      current.stages.subtitles = state
      if (markStageDone || choice.skipped) {
        current.stagePreset.subtitles = stagePresetOf(preset, 'subtitles')
      }
    })
  }

  /**
   * Keeps the uncorrected transcript as `transcript.original.json`. A store without that method
   * skips it: the correction still lands, the UI just cannot offer "restore".
   */
  async #keepOriginal(id: string, transcript: Transcript): Promise<void> {
    const keep = this.#store.writeCorrectionBackup
    if (keep === undefined) return
    try {
      await keep.call(this.#store, id, transcript)
    } catch {
      // Best effort: a missing backup must not fail the subtitles stage.
    }
  }

  /**
   * Optional step of the subtitles stage. Batching is the server's job (it owns the request size
   * limits), so the whole transcript goes in one call. A model failure is a warning, never a failed
   * run: the uncorrected transcript stays usable. Pause, local commit, and persist errors propagate.
   */
  async #correctSubtitles(
    job: Job,
    transcript: Transcript,
    onCommit?: (finalTranscript: Transcript, op: ExternalCallOperation) => Promise<void>,
  ): Promise<{ transcript: Transcript; warning?: string }> {
    const correct = this.#options.ai.correctSubtitles
    if (correct === undefined || transcript.segments.length === 0) return { transcript }
    let finalTranscript = transcript
    const inputVersion = createHash('sha256').update(JSON.stringify(transcript.segments)).digest('hex').slice(0, 16)
    try {
      await this.#progressOf(job.materialId, 'subtitles', 0, 1)
      await this.#externalCall(job, 'subtitle-correction', {
        stage: 'subtitles',
        inputVersion,
        configSignature: hashStage(this.#preset(job), 'subtitles').slice(0, 16),
        call: signal => Promise.resolve(correct({ segments: transcript.segments }, signal)),
        validate: answer => {
          const { segments, changed } = mergeCorrection(transcript.segments, answer.segments)
          return changed === 0
            ? transcript
            : { ...transcript, segments, corrected: { at: this.#at(), by: 'pipeline' as const } }
        },
        commit: async (validated, op) => {
          finalTranscript = validated
          if (onCommit !== undefined) await onCommit(validated, op)
        },
      })
    } catch (error) {
      if (
        error instanceof PauseRequestedError
        || error instanceof ExternalCallPersistError
        || error instanceof LocalCommitError
        || error instanceof UnknownExternalCallError
        || error instanceof TranscriptConflictError
        || job.controller.signal.aborted
      ) {
        throw error
      }
      const message = error instanceof Error ? error.message : String(error)
      return { transcript, warning: `字幕纠错失败，保留了原字幕：${message}`.slice(0, 500) }
    }
    return { transcript: finalTranscript }
  }

  async #frames(job: Job): Promise<StageOutcome> {
    const params = resolvedParams(this.#preset(job))
    const manifest = await this.#read(job.materialId)
    const duration = manifest.probe?.durationSec
    if (typeof duration !== 'number' || !(duration > 0)) throw new Error('视频时长未知，无法截图')
    const file = await this.#store.sourcePath(job.materialId)
    const interval = params.intervalSec
    let times: number[]
    try {
      times = sampleTimes(duration, interval)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(message.includes('上限') ? message : `${SAMPLE_CAP_MESSAGE}: ${message}`)
    }
    const scene = new Set<number>()
    if (params.sceneThreshold > 0) {
      const detected = await this.#sceneTimes(file, params.sceneThreshold, duration, job.controller.signal)
      for (const t of detected.times) scene.add(t)
      if (detected.warning !== undefined) {
        await this.#mutate(job.materialId, current => {
          const state = current.stages.frames ?? pendingStage()
          state.warning = detected.warning
          current.stages.frames = state
        })
        this.#emit({ type: 'progress', materialId: job.materialId, stage: 'frames', message: `场景检测失败，已跳过：${detected.warning}`, at: this.#at() })
      }
      times = [...new Set([...times, ...detected.times])].sort((a, b) => a - b)
    }
    let existingIndex: FramesIndex | undefined
    try {
      existingIndex = await this.#store.readFramesIndex(job.materialId)
    } catch {
      existingIndex = undefined
    }
    const fingerprint = manifest.sourceFingerprint
    const recorded = existingIndex as (FramesIndex & { sourceFingerprint?: string; maxWidth?: number }) | undefined
    const sameParams = recorded !== undefined
      && recorded.intervalSec === interval
      && recorded.maxWidth === params.maxWidth
      && recorded.sourceFingerprint !== undefined
      && recorded.sourceFingerprint === fingerprint
    const onDisk = new Set(await this.#store.listFrames(job.materialId))
    if (!sameParams) {
      if (onDisk.size > 0) await this.#store.deleteFrames(job.materialId)
      onDisk.clear()
    }
    const entries: FrameEntry[] = sameParams ? (recorded?.frames.slice() ?? []) : []
    // A crash between the file write and the index write leaves an orphan named by its time.
    for (const name of onDisk) {
      if (entries.some(entry => entry.file === name)) continue
      const t = this.#timeOfFrame(name)
      if (t === undefined) {
        await this.#store.deleteFrames(job.materialId, [name])
        onDisk.delete(name)
        continue
      }
      entries.push({ t, file: name, hash: 'sha256:orphan', keep: true })
    }
    const missing = entries.filter(entry => entry.keep && !onDisk.has(entry.file))
    for (const entry of missing) entry.keep = false
    const doneTimes = new Set(entries.filter(entry => entry.keep && onDisk.has(entry.file)).map(entry => entry.t))
    let keptSignature: Uint8Array | undefined
    const lastKept = [...entries].reverse().find(entry => entry.keep && onDisk.has(entry.file))
    if (lastKept !== undefined) {
      const previous = await this.#readKeptFrame(job.materialId, lastKept.file)
      if (previous !== undefined) keptSignature = await this.#media.frameSignature(previous, job.controller.signal)
    }
    const grabbed = new Map<number, { png: Buffer; signature: Uint8Array }>()
    const concurrency = this.#frameConcurrency()
    let produced = 0
    const pending: { name: string; data: Buffer }[] = []
    const flush = async (force: boolean): Promise<void> => {
      if (pending.length === 0) return
      if (!force && pending.length < FRAME_BATCH) return
      const writing = pending.splice(0, pending.length)
      await this.#store.writeFrames(job.materialId, writing)
      const index: FramesIndex = { version: 1, intervalSec: interval, frames: entries.slice(), sourceFingerprint: fingerprint, maxWidth: params.maxWidth }
      await this.#store.writeFramesIndex(job.materialId, index)
    }
    let pausedEarly = false
    for (let i = 0; i < times.length; ) {
      if (job.controller.signal.aborted) return 'aborted'
      if (job.pauseRequested) {
        pausedEarly = true
        break
      }
      const slice: number[] = []
      while (slice.length < concurrency && i < times.length) {
        const t = times[i] ?? 0
        i += 1
        if (doneTimes.has(t)) {
          produced += 1
          continue
        }
        slice.push(t)
      }
      const frames = await Promise.all(slice.map(async t => {
        const once = (): Promise<{ png: Buffer; signature: Uint8Array }> =>
          this.#media.extractFrame(file, t, { maxWidth: params.maxWidth, signal: job.controller.signal })
        try {
          return { t, ...(await once()) }
        } catch (error) {
          if (job.controller.signal.aborted || !/timed out/i.test(error instanceof Error ? error.message : String(error))) throw error
          return { t, ...(await once()) }
        }
      }))
      for (const frame of frames.sort((a, b) => a.t - b.t)) grabbed.set(frame.t, frame)
      for (const t of [...grabbed.keys()].sort((a, b) => a - b)) {
        const frame = grabbed.get(t)
        if (frame === undefined) continue
        grabbed.delete(t)
        const name = frameName(t)
        const duplicate = isDuplicate(keptSignature, frame.signature, params.dedupeThreshold)
        const entry: FrameEntry = {
          t,
          file: name,
          hash: `sha256:${sha256Hex(frame.png)}`,
          keep: !duplicate,
          ...(scene.has(t) ? { scene: true } : {}),
        }
        if (!duplicate) {
          keptSignature = frame.signature
          pending.push({ name, data: frame.png })
          await flush(false)
        }
        const previous = entries.findIndex(item => item.file === name)
        if (previous >= 0) entries[previous] = entry
        else entries.push(entry)
        produced += 1
      }
      if (produced < times.length) await this.#progressOf(job.materialId, 'frames', produced, times.length)
    }
    if (job.controller.signal.aborted) return 'aborted'
    await flush(true)
    const index: FramesIndex = { version: 1, intervalSec: interval, frames: entries, sourceFingerprint: fingerprint, maxWidth: params.maxWidth }
    await this.#store.writeFramesIndex(job.materialId, index)
    await this.#mutate(job.materialId, current => {
      current.artifacts = { ...current.artifacts, frames: 'frames.json' }
    })
    if (pausedEarly && produced < times.length) {
      await this.#progressOf(job.materialId, 'frames', produced, times.length, true)
      return 'paused-mid-stage'
    }
    await this.#progressOf(job.materialId, 'frames', times.length, times.length, true)
    return 'completed'
  }

  async #sceneTimes(file: string, threshold: number, durationSec: number, signal: AbortSignal): Promise<{ times: number[]; warning?: string }> {
    if (typeof threshold !== 'number' || !Number.isFinite(threshold)) throw new PipelinePresetError('预设字段 sceneThreshold 必须是有限数字')
    const shown = threshold.toFixed(4)
    const timeoutMs = Math.max(120_000, durationSec * 0.05 * 1000)
    try {
      const result = await execCommand('ffmpeg', [
        '-v', 'info', '-protocol_whitelist', 'file', '-i', file, '-vf', `select='gt(scene,${shown})',showinfo`, '-an', '-f', 'null', '-',
      ], { timeoutMs, signal, maxBuffer: 4 * 1024 * 1024 })
      return { times: parseShowinfoTimes(result.stderr) }
    } catch (error) {
      if (signal.aborted) throw error
      const message = error instanceof Error ? error.message : String(error)
      return { times: [], warning: message.slice(0, 300) }
    }
  }

  async #chunks(job: Job): Promise<void> {
    const manifest = await this.#read(job.materialId)
    const rawDuration = manifest.probe?.durationSec
    const duration = typeof rawDuration === 'number' ? rawDuration : 0
    let segments: { start: number; end: number; text: string }[] = []
    try {
      segments = (await this.#store.readTranscript(job.materialId)).segments
    } catch {
      segments = []
    }
    if (manifest.stages.probe?.status !== 'done' && manifest.probe === undefined) throw new Error('probe 尚未完成，无法分段')
    const params = resolvedParams(this.#preset(job))
    let plans
    try {
      plans = planChunks(duration, segments, {
        targetSec: params.chunkTargetSec,
        minSec: params.chunkMinSec,
        maxSec: params.chunkMaxSec,
      })
    } catch (error) {
      if (error instanceof RangeError && error.message.includes(String(MAX_CHUNKS))) {
        throw new PipelinePresetError(error.message)
      }
      throw error
    }
    await this.#progressOf(job.materialId, 'chunks', 0, plans.length)
    await this.#mutate(job.materialId, current => {
      current.chunks = plans.map(plan => ({
        n: plan.n,
        start: plan.start,
        end: plan.end,
        status: 'pending' as const,
        attempts: 0,
        frames: [],
      }))
      current.artifacts = { ...current.artifacts, chunkDir: 'chunks' }
    })
    await this.#progressOf(job.materialId, 'chunks', plans.length, plans.length)
  }

  async #understanding(job: Job): Promise<StageOutcome> {
    if (this.#options.ai.chunkUnderstanding === undefined) {
      await this.#skipStage(job.materialId, 'understanding')
      return 'completed'
    }
    const params = resolvedParams(this.#preset(job))
    const concurrency = params.understandingConcurrency
    const maxAttempts = params.maxAttempts
    if (job.retryExhausted === true) {
      await this.#mutate(job.materialId, current => {
        for (const chunk of current.chunks) {
          if (chunk.status === 'failed' && chunk.attempts >= maxAttempts) {
            chunk.attempts = 0
            chunk.status = 'pending'
            chunk.error = undefined
          }
        }
      })
    }
    const beforeReset = await this.#read(job.materialId)
    if (beforeReset.chunks.some(chunk => chunk.status === 'running')) {
      await this.#mutate(job.materialId, current => {
        for (const chunk of current.chunks) {
          if (chunk.status === 'running') chunk.status = 'pending'
        }
      })
    }
    const fresh = await this.#read(job.materialId)
    if (fresh.stages.chunks?.status !== 'done' || fresh.stages.frames?.status !== 'done') {
      throw new Error('understanding 需要 chunks 与 frames 都已完成')
    }
    const promptHash = sha256Hex(Buffer.from(this.#preset(job).prompts.chunkUnderstanding)).slice(0, 16)
    let wholeTranscript = false
    let transcriptSegments: { start: number; end: number; text: string }[] = []
    try {
      const transcript = await this.#store.readTranscript(job.materialId)
      transcriptSegments = transcript.segments
      wholeTranscript = transcript.segments.length > 0
    } catch {
      transcriptSegments = []
    }
    let frames: FramesIndex['frames'] = []
    try {
      frames = (await this.#store.readFramesIndex(job.materialId)).frames
    } catch {
      frames = []
    }
    const frameDir = await this.#options.frameDir(job.materialId)
    const pending = fresh.chunks.filter(chunk => {
      const hash = this.#chunkInputHash(chunk, transcriptSegments, frames, promptHash, params.maxFramesPerChunk)
      if (chunk.status === 'done') return chunk.inputHash !== hash
      if (chunk.status === 'pending' || chunk.status === 'running') return true
      if (chunk.status === 'failed') {
        if (chunk.inputHash !== undefined && chunk.inputHash !== hash) return true
        return job.retryExhausted === true || chunk.attempts < maxAttempts
      }
      return false
    })
    const totalChunks = fresh.chunks.length
    const alreadyDone = Math.max(0, totalChunks - pending.length)
    let cursor = 0
    let finished = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (job.controller.signal.aborted || job.pauseRequested) return
        const index = cursor
        cursor += 1
        const chunk = pending[index]
        if (chunk === undefined) return
        this.#currentChunk.set(job.materialId, chunk.n)
        await this.#oneChunk(job, chunk, transcriptSegments, frames, frameDir, maxAttempts, params.maxFramesPerChunk, promptHash, wholeTranscript)
        finished += 1
        await this.#progressOf(job.materialId, 'understanding', alreadyDone + finished, totalChunks)
      }
    }
    await this.#progressOf(job.materialId, 'understanding', alreadyDone, totalChunks)
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(pending.length, 1)) }, () => worker()))
    if (job.controller.signal.aborted) return 'aborted'
    const after = await this.#read(job.materialId)
    if (job.pauseRequested) {
      const allDone = after.chunks.every(chunk => chunk.status === 'done')
      if (!allDone) {
        const doneNow = after.chunks.filter(chunk => chunk.status === 'done').length
        await this.#progressOf(job.materialId, 'understanding', doneNow, totalChunks, true)
        return 'paused-mid-stage'
      }
    }
    const failed = after.chunks.find(chunk => chunk.status === 'failed')
    if (failed !== undefined) throw new Error(failed.error ?? `chunk ${failed.n} failed`)
    await this.#progressOf(job.materialId, 'understanding', totalChunks, totalChunks, true)
    return 'completed'
  }

  async #oneChunk(
    job: Job,
    chunk: ChunkState,
    segments: readonly { start: number; end: number; text: string }[],
    frames: FramesIndex['frames'],
    frameDir: string,
    maxAttempts: number,
    maxFrames: number,
    promptHash: string,
    wholeTranscript: boolean,
  ): Promise<void> {
    const inWindow = frames.filter(frame => frame.keep && frame.t >= chunk.start && frame.t < chunk.end)
    const kept = selectChunkFrames(inWindow, maxFrames)
    const transcript = windowText(segments, chunk.start, chunk.end)
    const windowHasTranscript = transcript.length > 0
    const inputHash = this.#chunkInputHash(chunk, segments, frames, promptHash, maxFrames)
    const warnings: string[] = []
    if (kept.length === 0) warnings.push('该段没有可用截图')
    const input: ChunkUnderstandingInput = {
      materialId: job.materialId,
      n: chunk.n,
      start: chunk.start,
      end: chunk.end,
      transcript,
      frames: kept.map(frame => ({ t: frame.t, path: path.join(frameDir, frame.file) })),
      preset: {
        systemPrompt: fillPrompt(this.#preset(job).prompts.chunkUnderstanding, {
          materialId: job.materialId,
          start: chunk.start,
          end: chunk.end,
          hasTranscript: wholeTranscript,
          windowHasTranscript,
        }),
        params: { ...resolvedParams(this.#preset(job)) },
      },
      outputSchema: chunkOutputSchema(),
    }
    let lastError = ''
    for (;;) {
      if (job.controller.signal.aborted || job.pauseRequested) {
        await this.#mutate(job.materialId, current => {
          const row = current.chunks.find(item => item.n === chunk.n)
          if (row !== undefined && row.status !== 'done') row.status = 'pending'
        })
        return
      }
      const rowNow = (await this.#read(job.materialId)).chunks.find(item => item.n === chunk.n)
      const soFar = rowNow?.attempts ?? chunk.attempts
      if (soFar >= maxAttempts) {
        await this.#failChunk(job, chunk.n, soFar, '已达到最大重试次数', inputHash)
        return
      }
      const attempts = soFar + 1
      await this.#mutate(job.materialId, current => {
        const row = current.chunks.find(item => item.n === chunk.n)
        if (row === undefined) return
        row.status = 'running'
        row.attempts = attempts
      })
      try {
        const understand = this.#options.ai.chunkUnderstanding
        if (understand === undefined) throw new Error('chunk understanding is not available')
        let chunkNote: string[] = []
        let failedEmpty = false
        await this.#externalCall(job, 'chunk-understanding', {
          stage: 'understanding',
          chunk: chunk.n,
          inputVersion: inputHash,
          configSignature: hashStage(this.#preset(job), 'understanding').slice(0, 16),
          call: signal => understand(input, signal),
          validate: raw => {
            const parsed = parseChunkUnderstandingOutput(raw)
            const partitioned = partitionChunkAnchors(
              parsed,
              job.materialId,
              { start: chunk.start, end: chunk.end },
            )
            const dropped = partitioned.dropped.map(item => `${item.anchor}: ${item.reason}`)
            const note = [...warnings, ...dropped].slice(0, 10)
            if (windowHasTranscript && partitioned.output.keyPoints.length === 0) {
              throw new Error(note.length > 0 ? `要点为空：${note.join('；')}` : '有字幕的窗口返回了空要点')
            }
            if (!windowHasTranscript && kept.length === 0 && !wholeTranscript) {
              note.push('该段没有任何字幕或截图')
            } else if (!windowHasTranscript && partitioned.output.keyPoints.length === 0) {
              return { failedEmpty: true as const, note }
            }
            const result: ChunkResult = {
              version: 1,
              n: chunk.n,
              start: chunk.start,
              end: chunk.end,
              keyPoints: partitioned.output.keyPoints,
              onScreenText: parsed.onScreenText,
              terms: parsed.terms,
              frames: kept.map(frame => ({ t: frame.t, file: frame.file })),
              ...(note.length > 0 ? { warnings: note } : {}),
            }
            const state: Partial<ChunkState> = {
              status: 'done',
              attempts,
              frames: kept.map(frame => frame.file),
              inputHash,
              ...(note.length > 0 ? { warnings: note } : {}),
            }
            return { failedEmpty: false as const, note, result, state }
          },
          commit: async (validated, op) => {
            chunkNote = validated.note
            if (validated.failedEmpty) {
              await this.#failChunk(job, chunk.n, attempts, '无字幕且无有效截图的段落返回了空要点', inputHash)
              failedEmpty = true
              return
            }
            const committedOperation = this.#toCommittedOperation(op)
            if (this.#store.commitChunk !== undefined) {
              await this.#store.commitChunk(job.materialId, validated.result, validated.state, {
                expectedRunId: job.runId,
                committedOperation,
              })
            } else {
              await this.#store.writeChunk(job.materialId, validated.result)
              await this.#mutate(job.materialId, current => {
                const row = current.chunks.find(item => item.n === chunk.n)
                if (row !== undefined) Object.assign(row, validated.state)
                current.committedOperations = {
                  ...(current.committedOperations ?? {}),
                  [this.#operationKey(op)]: committedOperation,
                }
              })
            }
          },
        })
        if (failedEmpty) return
        this.#emit({
          type: 'chunk',
          materialId: job.materialId,
          stage: 'understanding',
          chunk: chunk.n,
          at: this.#at(),
          ...(chunkNote.length > 0 ? { message: chunkNote.join('；') } : {}),
        })
        return
      } catch (error) {
        if (
          error instanceof ExternalCallPersistError
          || error instanceof LocalCommitError
          || error instanceof UnknownExternalCallError
        ) {
          await this.#mutate(job.materialId, current => {
            const row = current.chunks.find(item => item.n === chunk.n)
            if (row !== undefined && row.status !== 'done') {
              row.status = 'pending'
              row.attempts = Math.max(0, row.attempts - 1)
            }
          }).catch(() => undefined)
          throw error
        }
        if (error instanceof PauseRequestedError) {
          await this.#mutate(job.materialId, current => {
            const row = current.chunks.find(item => item.n === chunk.n)
            if (row !== undefined && row.status !== 'done') {
              row.status = 'pending'
              row.attempts = Math.max(0, row.attempts - 1)
            }
          }).catch(() => undefined)
          return
        }
        if (job.controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
          await this.#mutate(job.materialId, current => {
            const row = current.chunks.find(item => item.n === chunk.n)
            if (row !== undefined && row.status !== 'done') {
              row.status = 'pending'
              row.attempts = Math.max(0, row.attempts - 1)
            }
          })
          return
        }
        lastError = error instanceof Error ? error.message : String(error)
        if (job.pauseRequested) {
          await this.#mutate(job.materialId, current => {
            const row = current.chunks.find(item => item.n === chunk.n)
            if (row !== undefined && row.status !== 'done') row.status = 'pending'
          })
          return
        }
        const used = (await this.#read(job.materialId)).chunks.find(item => item.n === chunk.n)?.attempts ?? attempts
        if (used >= maxAttempts) break
        if (this.#options.backoff !== undefined) await this.#options.backoff(used)
      }
    }
    const used = (await this.#read(job.materialId)).chunks.find(item => item.n === chunk.n)?.attempts ?? maxAttempts
    await this.#failChunk(job, chunk.n, used, used >= maxAttempts && lastError === '' ? '已达到最大重试次数' : lastError, inputHash)
  }

  async #summary(job: Job): Promise<void> {
    if (this.#options.ai.summarize === undefined) {
      await this.#skipStage(job.materialId, 'summary')
      return
    }
    const manifest = await this.#read(job.materialId)
    if (manifest.chunks.length === 0 || manifest.chunks.some(chunk => chunk.status !== 'done')) {
      throw new Error('summary 需要全部分段为 done 且可读')
    }
    const chunks: { n: number; start: number; end: number; keyPoints: string[]; terms: string[]; onScreenText: string[] }[] = []
    for (const chunk of manifest.chunks) {
      let result: ChunkResult | undefined
      try {
        result = await this.#store.readChunk(job.materialId, chunk.n)
      } catch {
        throw new Error(`summary 读不到分段 ${chunk.n}`)
      }
      chunks.push({
        n: chunk.n,
        start: chunk.start,
        end: chunk.end,
        keyPoints: result?.keyPoints.map(point => point.text) ?? [],
        terms: result?.terms ?? [],
        onScreenText: result?.onScreenText ?? [],
      })
    }
    await this.#progressOf(job.materialId, 'summary', 0, 1)
    const summarize = this.#options.ai.summarize
    if (summarize === undefined) throw new Error('summarize is not available')
    const preset = this.#preset(job)
    const summaryInputVersion = createHash('sha256')
      .update(JSON.stringify(manifest.chunks.map(c => [c.n, c.inputHash ?? ''])))
      .digest('hex')
      .slice(0, 16)
    await this.#externalCall(job, 'summarize', {
      stage: 'summary',
      inputVersion: summaryInputVersion,
      configSignature: hashStage(preset, 'summary').slice(0, 16),
      call: signal => summarize({
        materialId: job.materialId,
        chunks,
        preset: {
          systemPrompt: fillPrompt(preset.prompts.summarize, {
            materialId: job.materialId,
            start: 0,
            end: typeof manifest.probe?.durationSec === 'number' ? manifest.probe.durationSec : 0,
            hasTranscript: chunks.some(chunk => chunk.keyPoints.length > 0),
          }),
          params: { ...resolvedParams(preset) },
        },
        outputSchema: summaryOutputSchema(),
      }, signal),
      validate: raw => parseSummarizeOutput(raw),
      commit: async (output, op) => {
        const committedOperation = this.#toCommittedOperation(op)
        const stagePreset = stagePresetOf(preset, 'summary')
        const finishedAt = this.#at()
        if (this.#store.commitSummary !== undefined) {
          await this.#store.commitSummary(
            job.materialId,
            { version: 1, outline: output.outline },
            output.summary,
            { expectedRunId: job.runId, committedOperation, stagePreset, finishedAt },
          )
        } else {
          await this.#store.writeOutline(job.materialId, { version: 1, outline: output.outline })
          await this.#store.writeSummary(job.materialId, output.summary)
          await this.#mutate(job.materialId, current => {
            current.artifacts = { ...current.artifacts, outline: 'outline.json', summary: 'summary.md' }
            const state = current.stages.summary ?? pendingStage()
            state.status = 'done'
            state.error = undefined
            state.finishedAt = finishedAt
            state.heartbeatAt = undefined
            current.stages.summary = state
            current.stagePreset.summary = stagePreset
            current.committedOperations = {
              ...(current.committedOperations ?? {}),
              [this.#operationKey(op)]: committedOperation,
            }
          })
        }
      },
    })
    await this.#progressOf(job.materialId, 'summary', 1, 1)
  }

  async #skipStage(id: string, stage: PipelineStage): Promise<void> {
    await this.#mutate(id, current => {
      const state = current.stages[stage] ?? pendingStage()
      state.status = 'skipped'
      state.error = undefined
      current.stages[stage] = state
    })
  }

  async #index(job: Job): Promise<void> {
    if (this.#options.buildIndex === undefined && this.#preset(job).buildIndex !== true) {
      await this.#mutate(job.materialId, current => {
        const state = current.stages.index ?? pendingStage()
        state.status = 'skipped'
        current.stages.index = state
      })
      return
    }
    const build = this.#options.buildIndex
    if (build === undefined) return
    await this.#progressOf(job.materialId, 'index', 0, 1)
    await build({ materialId: job.materialId, signal: job.controller.signal })
    await this.#progressOf(job.materialId, 'index', 1, 1)
    await this.#mutate(job.materialId, current => {
      current.artifacts = { ...current.artifacts, index: 'index.json' }
    })
  }

  async #stopAborted(job: Job, stage: PipelineStage): Promise<RunSummary> {
    if (job.shutdownRequested) {
      await this.#mutate(job.materialId, current => {
        const state: StageState = current.stages[stage] ?? pendingStage()
        if (state.status === 'running') {
          state.heartbeatAt = new Date(0).toISOString()
          current.stages[stage] = state
        }
        if (stage === 'understanding') {
          for (const chunk of current.chunks) {
            if (chunk.status === 'running') {
              chunk.status = 'pending'
              chunk.attempts = Math.max(0, chunk.attempts - 1)
            }
          }
        }
      })
      this.#remember(job.materialId, 'interrupted', stage)
      this.#emit({ type: 'interrupted', materialId: job.materialId, stage, at: this.#at(), runId: job.runId })
      return {
        materialId: job.materialId,
        runId: job.runId,
        outcome: 'interrupted',
        pausedStage: stage,
        ...(job.activeExternalCall !== undefined ? { externalCallInFlight: job.activeExternalCall } : {}),
        ...(job.activeExternalOperation !== undefined ? { externalCallOperation: job.activeExternalOperation } : {}),
        ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
      }
    }
    return this.#cancel(job, stage)
  }

  async #pauseMidStage(job: Job, stage: PipelineStage): Promise<RunSummary> {
    await this.#mutate(job.materialId, current => {
      const state: StageState = current.stages[stage] ?? pendingStage()
      if (state.status === 'running') {
        state.status = 'pending'
        state.runId = undefined
        state.heartbeatAt = undefined
        state.cancelRequested = undefined
        state.cancelledAt = undefined
        current.stages[stage] = state
      }
      if (stage === 'understanding') {
        for (const chunk of current.chunks) {
          if (chunk.status === 'running') {
            chunk.status = 'pending'
            chunk.attempts = Math.max(0, chunk.attempts - 1)
          }
        }
      }
    })
    const outcome = job.shutdownRequested ? 'interrupted' : 'paused'
    this.#remember(job.materialId, outcome, stage)
    this.#emit({ type: outcome, materialId: job.materialId, stage, at: this.#at(), runId: job.runId })
    return {
      materialId: job.materialId,
      runId: job.runId,
      outcome,
      pausedStage: stage,
      ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
    }
  }

  async #pauseBetweenStages(job: Job, nextStage: PipelineStage): Promise<RunSummary> {
    await this.#mutate(job.materialId, current => {
      const state = current.stages[nextStage]
      if (state !== undefined && state.status === 'running' && state.runId === job.runId) {
        state.status = 'pending'
        state.runId = undefined
        state.heartbeatAt = undefined
        current.stages[nextStage] = state
      }
    })
    const outcome = job.shutdownRequested ? 'interrupted' : 'paused'
    this.#remember(job.materialId, outcome, nextStage)
    this.#emit({ type: outcome, materialId: job.materialId, stage: nextStage, at: this.#at(), runId: job.runId })
    return {
      materialId: job.materialId,
      runId: job.runId,
      outcome,
      pausedStage: nextStage,
      ...(job.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: job.publishedTranscriptRevision }),
    }
  }

  async #cancel(job: Job, stage: PipelineStage): Promise<RunSummary> {
    await this.#mutate(job.materialId, current => {
      const state: StageState = current.stages[stage] ?? pendingStage()
      state.status = 'cancelled'
      state.cancelRequested = true
      state.cancelledAt = this.#at()
      current.stages[stage] = state
      if (stage === 'understanding') {
        for (const chunk of current.chunks) {
          if (chunk.status === 'running') {
            chunk.status = 'pending'
            chunk.attempts = Math.max(0, chunk.attempts - 1)
          }
        }
      }
    })
    this.#remember(job.materialId, 'cancelled', stage)
    this.#emit({ type: 'cancelled', materialId: job.materialId, stage, at: this.#at(), runId: job.runId })
    return { materialId: job.materialId, runId: job.runId, outcome: 'cancelled' }
  }

  #preset(job: Job): PipelinePreset {
    return job.effective ?? job.preset
  }

  async #beginStage(job: Job, stage: PipelineStage): Promise<void> {
    this.#stage.set(job.materialId, stage)
    const started = this.#at()
    this.#stageStartedAt.set(job.materialId, started)
    await this.#mutate(job.materialId, current => {
      const state = current.stages[stage] ?? pendingStage()
      state.status = 'running'
      state.runId = job.runId
      state.startedAt = started
      state.heartbeatAt = started
      state.error = undefined
      state.warning = undefined
      state.attempts = (state.attempts ?? 0) + 1
      current.stages[stage] = state
      current.stagePreset[stage] = stagePresetOf(this.#preset(job), stage)
    })
    this.#emit({ type: 'stage', materialId: job.materialId, stage, at: this.#at() })
  }

  async #finishStage(id: string, stage: PipelineStage, preset: PipelinePreset): Promise<void> {
    await this.#mutate(id, current => {
      const state = current.stages[stage] ?? pendingStage()
      if (state.status === 'skipped') {
        state.finishedAt = this.#at()
        current.stages[stage] = state
        current.stagePreset[stage] = stagePresetOf(preset, stage)
        return
      }
      state.status = 'done'
      state.finishedAt = this.#at()
      state.error = undefined
      current.stages[stage] = state
      current.stagePreset[stage] = stagePresetOf(preset, stage)
    })
  }

  async #progressOf(id: string, stage: PipelineStage, done: number, total: number, terminal = false): Promise<void> {
    this.#progress.set(id, { done, total })
    const key = `${id}:${stage}`
    const now = this.#now().getTime()
    const last = this.#lastProgressAt.get(key) ?? 0
    if (!terminal && done < total && now - last < PROGRESS_MIN_MS) return
    this.#lastProgressAt.set(key, now)
    await this.#mutate(id, current => {
      const state = current.stages[stage]
      if (state !== undefined) state.progress = { done, total }
    })
    this.#emit({ type: 'progress', materialId: id, stage, progress: { done, total }, at: this.#at() })
  }

  async #loadManifest(id: string, preset: PipelinePreset, resetCorrupt: boolean): Promise<MaterialManifest> {
    try {
      return await this.#store.readManifest(id)
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'corrupt' || code === 'unsupported') {
        if (resetCorrupt && code === 'corrupt' && this.#store.resetManifest !== undefined) {
          await this.#store.resetManifest(id)
          return emptyManifest(id, { id: preset.id, hash: presetHash(preset) }, this.#at())
        }
        throw new Error(code === 'corrupt'
          ? `素材 ${id} 的 manifest 已损坏，未自动重置；需要时传入 resetCorruptManifest`
          : `素材 ${id} 的 manifest 版本不受支持`)
      }
      if (code !== undefined && code !== 'not_ready' && code !== 'not_found') throw error
      return emptyManifest(id, { id: preset.id, hash: presetHash(preset) }, this.#at())
    }
  }

  async #read(id: string): Promise<MaterialManifest> {
    return this.#store.readManifest(id)
  }

  async #mutate(id: string, mutator: (manifest: MaterialManifest) => void): Promise<MaterialManifest> {
    return this.#store.updateManifest(id, manifest => {
      mutator(manifest)
      manifest.updatedAt = this.#at()
    })
  }

  async #fingerprint(id: string, manifest: MaterialManifest): Promise<string | undefined> {
    if (this.#options.fingerprint !== undefined) return this.#options.fingerprint(id)
    const view = await this.#store.get(id)
    return view?.fingerprint ?? manifest.sourceFingerprint
  }

  #heartbeatMs(): number {
    const value = this.#options.heartbeatIntervalMs ?? 5000
    return value
  }

  #checkStartOptions(): void {
    const value = this.#options.heartbeatIntervalMs
    if (value !== undefined && (!Number.isFinite(value) || value < 250)) {
      throw new PipelinePresetError('预设字段 heartbeatIntervalMs 必须 ≥ 250')
    }
    this.#frameConcurrency()
    const timeout = this.#options.aiTimeoutMs
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 1000)) {
      throw new PipelinePresetError('aiTimeoutMs 必须 ≥ 1000')
    }
  }

  #frameConcurrency(): number {
    const value = this.#options.frameConcurrency ?? 3
    if (!Number.isInteger(value) || value < 1 || value > 8) throw new PipelinePresetError('frameConcurrency 必须是 1 到 8 的整数')
    return value
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date()
  }

  #at(): string {
    return stamp(this.#now.bind(this))
  }

  #emit(event: PipelineEvent): void {
    const runId = event.runId ?? this.#jobs.get(event.materialId)?.runId
    const stamped = runId === undefined || runId === '' ? event : { ...event, runId }
    for (const listener of this.#listeners) {
      try {
        const result = listener(stamped) as unknown
        if (result !== null && typeof result === 'object' && 'then' in result) {
          Promise.resolve(result).catch(error => { this.#options.onListenerError?.(error) })
        }
      } catch (error) {
        this.#options.onListenerError?.(error)
      }
    }
  }

  #statusOf(
    materialId: string,
    phase: PipelinePhase,
    cancelRequested: boolean,
    pauseRequested = false,
    waitingForExternalCall = false,
  ): PipelineStatus {
    const progress = this.#progress.get(materialId)
    const lastError = this.#lastError.get(materialId)
    return {
      materialId,
      phase,
      stage: this.#stage.get(materialId),
      ...(progress !== undefined ? { progress, stageProgress: progress } : {}),
      ...(this.#currentChunk.has(materialId) ? { currentChunk: this.#currentChunk.get(materialId) } : {}),
      ...(this.#stageStartedAt.has(materialId) ? { stageStartedAt: this.#stageStartedAt.get(materialId) } : {}),
      ...(lastError !== undefined ? { lastError } : {}),
      ...(cancelRequested ? { cancelRequested: true } : {}),
      ...(pauseRequested ? { pauseRequested: true } : {}),
      ...(waitingForExternalCall ? { waitingForExternalCall: true } : {}),
      retryable: phase === 'failed' || phase === 'interrupted',
      ...(this.#jobs.get(materialId)?.runId !== undefined ? { runId: this.#jobs.get(materialId)?.runId } : {}),
    }
  }

  #remember(materialId: string, phase: Finished['phase'], stage?: PipelineStage, lastError?: string): void {
    if (lastError !== undefined) this.#lastError.set(materialId, lastError)
    this.#forgetHistory(materialId)
    this.#history.push({ materialId, phase, stage, lastError, at: this.#at() })
    while (this.#history.length > HISTORY_CAP) this.#history.shift()
  }

  #forgetHistory(materialId: string): void {
    const index = this.#history.findIndex(item => item.materialId === materialId)
    if (index >= 0) this.#history.splice(index, 1)
  }

  /**
   * Drops every segment result and runs 逐段理解 from the first window.
   * Probe, subtitles, frames and the windows themselves stay.
   */
  async #restartUnderstanding(id: string, onPrepared?: (current: MaterialManifest) => void): Promise<MaterialManifest> {
    await this.#store.clearStage(id, 'understanding', { force: true })
    return this.#mutate(id, current => {
      current.chunks = current.chunks.map(chunk => ({
        n: chunk.n,
        start: chunk.start,
        end: chunk.end,
        status: 'pending' as const,
        attempts: 0,
        frames: [],
      }))
      onPrepared?.(current)
    })
  }

  /**
   * Resets `stagesFrom(start)`. `clearStage(start, { force: true })` deletes that
   * stage's artifacts and every downstream stage's (each stage maps to different
   * files; `clearStage('probe')` resets status only). One call, then one manifest
   * write puts the whole set back to `pending` together with `execution.phase = 'prepared'`.
   */
  async #resetFrom(
    id: string,
    start: PipelineStage,
    keepFrames: boolean,
    onPrepared?: (current: MaterialManifest) => void,
  ): Promise<MaterialManifest> {
    const stages = stagesFrom(start)
    const runId = this.#activeRun(id)
    if (start === 'frames' && keepFrames) {
      // `clearStage('frames')` deletes frames/ even with an unknown option.
      // Downstream of frames starts at chunks, which does not touch frames or frames.json.
      if (this.#store.clearDownstreamOf !== undefined) await this.#store.clearDownstreamOf(id, 'frames')
      else await this.#store.clearStage(id, 'chunks', { force: true, keepFrames: true })
    } else {
      await this.#store.clearStage(id, start, { force: true, keepTranscript: true })
    }
    return this.#mutate(id, current => {
      for (const stage of stages) current.stages[stage] = pendingStage()
      const mine = current.stages[start] ?? pendingStage()
      mine.status = 'running'
      mine.runId = runId
      mine.heartbeatAt = this.#at()
      current.stages[start] = mine
      if (stages.includes('probe')) current.probe = undefined
      if (PIPELINE_STAGES.indexOf(start) <= PIPELINE_STAGES.indexOf('chunks')) current.chunks = []
      if (current.committedOperations !== undefined) {
        const drop = new Set<PipelineStage>(stages)
        current.committedOperations = Object.fromEntries(
          Object.entries(current.committedOperations).filter(([, op]) => !drop.has(op.stage)),
        )
      }
      onPrepared?.(current)
    })
  }

  /** Disk first, then one manifest write. Does not trust `clearStage('probe')` to delete files. */
  async #wipeAll(id: string, onPrepared?: (current: MaterialManifest) => void): Promise<MaterialManifest> {
    for (const stage of ['subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index', 'probe'] as const) {
      await this.#store.clearStage(id, stage, { force: true, keepTranscript: true })
    }
    const left = await this.#store.listFrames(id).catch(() => [] as string[])
    if (left.length > 0) await this.#store.deleteFrames(id)
    return this.#mutate(id, current => {
      for (const stage of PIPELINE_STAGES) current.stages[stage] = pendingStage()
      current.probe = undefined
      current.chunks = []
      current.committedOperations = undefined
      const mine = current.stages.probe ?? pendingStage()
      mine.status = 'running'
      mine.heartbeatAt = this.#at()
      current.stages.probe = mine
      onPrepared?.(current)
    })
  }

  /**
   * One compare-and-set before any reset. A fresh foreign heartbeat loses.
   * A stale `running` runId must still be the one we observed, otherwise someone
   * else already took the stage.
   */
  async #acquire(id: string, stage: PipelineStage, manifest: MaterialManifest, _allowStale: boolean): Promise<boolean> {
    const observed = manifest.stages[stage]
    const observedId = observed?.status === 'running' ? (observed.runId ?? '') : ''
    const staleTakeover = observed?.status === 'running' && !this.#heartbeatFresh(observed)
    if (observed?.status === 'running' && this.#heartbeatFresh(observed) && observedId !== '') return false
    const accept = (current: MaterialManifest): boolean => {
      const row = current.stages[stage]
      const rowId = row?.status === 'running' ? (row.runId ?? '') : ''
      if (row?.status === 'running' && this.#heartbeatFresh(row) && rowId !== '') return false
      if (staleTakeover && rowId !== observedId) return false
      return true
    }
    const stamp = (current: MaterialManifest): void => {
      const next = current.stages[stage] ?? pendingStage()
      next.status = 'running'
      next.runId = this.#activeRun(id)
      next.heartbeatAt = this.#at()
      current.stages[stage] = next
    }
    if (this.#store.updateManifestIf !== undefined) {
      const result = await this.#store.updateManifestIf(id, accept, current => { stamp(current) })
      return result.applied && result.manifest.stages[stage]?.runId === this.#activeRun(id)
    }
    let applied = false
    await this.#mutate(id, current => {
      if (!accept(current)) return
      stamp(current)
      applied = true
    })
    return applied
  }

  #heartbeatFresh(state: { status?: string; heartbeatAt?: string } | undefined): boolean {
    if (state?.heartbeatAt === undefined) return false
    const beat = Date.parse(state.heartbeatAt)
    return Number.isFinite(beat) && this.#now().getTime() - beat <= 2 * this.#heartbeatMs()
  }

  #activeRun(id: string): string {
    return this.#jobs.get(id)?.runId ?? ''
  }

  #earliestIncomplete(manifest: MaterialManifest, preset: PipelinePreset, from: PipelineStage): PipelineStage | undefined {
    for (const stage of PIPELINE_STAGES) {
      if (PIPELINE_STAGES.indexOf(stage) >= PIPELINE_STAGES.indexOf(from)) break
      const status = manifest.stages[stage]?.status
      const hash = manifest.stagePreset[stage]?.hash
      const fresh = (status === 'done' || status === 'skipped') && hash === stagePresetOf(preset, stage).hash
      if (!fresh) return stage
    }
    return undefined
  }

  async #readKeptFrame(id: string, name: string): Promise<Buffer | undefined> {
    if (this.#store.readFrame !== undefined) return this.#store.readFrame(id, name)
    const dir = await this.#options.frameDir(id)
    return readFile(path.join(dir, name)).catch(() => undefined)
  }

  #timeOfFrame(name: string): number | undefined {
    const match = /^f(\d{9})\.png$/.exec(name)
    if (match === null) return undefined
    return Number(match[1]) / 1000
  }

  #alreadyFresh(manifest: MaterialManifest, preset: PipelinePreset, start: PipelineStage): boolean {
    return stagesFrom(start).every(stage => {
      const status = manifest.stages[stage]?.status
      return (status === 'done' || status === 'skipped') && manifest.stagePreset[stage]?.hash === stagePresetOf(preset, stage).hash
    })
  }

  #relativeVideo(viewPath: string | undefined, absoluteFile: string): string {
    if (viewPath !== undefined && !path.isAbsolute(viewPath)) return viewPath
    return path.basename(absoluteFile)
  }

  async #effectivePreset(job: Job, manifest: MaterialManifest): Promise<PipelinePreset> {
    const file = await this.#store.sourcePath(job.materialId).catch(() => '')
    const view = await this.#store.get(job.materialId)
    const relative = this.#relativeVideo(view?.path, file)
    const sources = await this.#subtitleSources(relative, manifest.probe).catch(() => ({ hash: '' }))
    const asrSig = this.#options.asrConfigSignature?.()
    return {
      ...job.preset,
      subtitleSources: sources.hash.slice(0, 16),
      transcribe: this.#options.ai.transcribe !== undefined,
      ...(asrSig === undefined ? {} : { asrConfigSignature: asrSig }),
      buildIndex: this.#options.buildIndex !== undefined,
    }
  }

  async #subtitleSources(relativeVideo: string, probe: MaterialManifest['probe']): Promise<{ hash: string }> {
    const entries = await this.#options.listDir(relativeVideo)
    const stats = this.#options.statSidecar
    const described: { name: string; size: number; mtimeMs: number }[] = []
    if (stats !== undefined) {
      const slash = relativeVideo.lastIndexOf('/')
      const stem = (slash < 0 ? relativeVideo : relativeVideo.slice(slash + 1)).replace(/\.[^.]+$/, '').toLowerCase()
      for (const name of entries) {
        if (!name.toLowerCase().startsWith(stem)) continue
        if (!/\.(srt|vtt|ass|ssa)$/i.test(name)) continue
        const dir = slash < 0 ? name : `${relativeVideo.slice(0, slash)}/${name}`
        described.push({ name: dir, ...(await stats(dir)) })
      }
    }
    const embedded = (probe?.subtitles ?? []).map(stream => ({ index: stream.index, codec: stream.codec, language: stream.language }))
    const hash = createHash('sha256').update(JSON.stringify({ described, embedded, asr: this.#options.ai.transcribe !== undefined })).digest('hex')
    return { hash }
  }

  #chunkInputHash(
    chunk: { start: number; end: number },
    segments: readonly { start: number; end: number; text: string }[],
    frames: FramesIndex['frames'],
    promptHash: string,
    maxFrames: number,
  ): string {
    const text = windowText(segments, chunk.start, chunk.end)
    const selected = selectChunkFrames(frames.filter(frame => frame.keep && frame.t >= chunk.start && frame.t < chunk.end), maxFrames)
    const body = JSON.stringify({ start: chunk.start, end: chunk.end, text, frames: selected.map(frame => frame.hash), promptHash })
    return sha256Hex(Buffer.from(body)).slice(0, 16)
  }

  async #failChunk(job: Job, n: number, attempts: number, error: string, inputHash?: string): Promise<void> {
    await this.#mutate(job.materialId, current => {
      const row = current.chunks.find(item => item.n === n)
      if (row === undefined) return
      row.status = 'failed'
      row.attempts = attempts
      row.error = error.slice(0, 500)
      if (inputHash !== undefined) row.inputHash = inputHash
    })
    this.#emit({ type: 'chunk', materialId: job.materialId, stage: 'understanding', chunk: n, error, at: this.#at() })
  }

  #makeOperation(
    job: Job,
    kind: ExternalCallKind,
    meta: { stage: PipelineStage; chunk?: number; inputVersion?: string; configSignature?: string },
  ): ExternalCallOperation {
    const itemId = job.executionContext?.itemId
    const attempt = job.executionContext?.attempt ?? 1
    const digest = createHash('sha256')
      .update(JSON.stringify({
        itemId: itemId ?? job.materialId,
        attempt,
        kind,
        stage: meta.stage,
        chunk: meta.chunk ?? null,
        inputVersion: meta.inputVersion ?? '',
        configSignature: meta.configSignature ?? '',
      }))
      .digest('hex')
      .slice(0, 20)
    return {
      opId: `op-${digest}`,
      ...(itemId === undefined ? {} : { itemId }),
      kind,
      stage: meta.stage,
      ...(meta.chunk === undefined ? {} : { chunk: meta.chunk }),
      ...(meta.inputVersion === undefined ? {} : { inputVersion: meta.inputVersion }),
      ...(meta.configSignature === undefined ? {} : { configSignature: meta.configSignature }),
      startedAt: this.#now().getTime(),
    }
  }

  #operationKey(op: ExternalCallOperation): string {
    return op.chunk === undefined ? op.kind : `${op.kind}:${op.chunk}`
  }

  #toCommittedOperation(op: ExternalCallOperation): CommittedOperation {
    return {
      opId: op.opId,
      ...(op.itemId === undefined ? {} : { itemId: op.itemId }),
      kind: op.kind,
      stage: op.stage,
      ...(op.chunk === undefined ? {} : { chunk: op.chunk }),
      ...(op.inputVersion === undefined ? {} : { inputVersion: op.inputVersion }),
      ...(op.configSignature === undefined ? {} : { configSignature: op.configSignature }),
      committedAt: this.#at(),
    }
  }

  /** Verifies that every `done` stage has readable, valid artifacts on disk before recording `completed`. */
  async #verifyCompletedArtifacts(id: string, manifest: MaterialManifest): Promise<boolean> {
    const hasDone = PIPELINE_STAGES.some(stage => manifest.stages[stage]?.status === 'done')
    if (!hasDone) return false
    for (const stage of PIPELINE_STAGES) {
      const st = manifest.stages[stage]?.status
      if (st !== 'done' && st !== 'skipped') return false
    }
    try {
      if (manifest.stages.subtitles?.status === 'done') {
        await this.#store.readTranscript(id)
      }
      if (manifest.stages.frames?.status === 'done') {
        await this.#store.readFramesIndex(id)
      }
      if (manifest.stages.understanding?.status === 'done') {
        for (const chunk of manifest.chunks) {
          if (chunk.status !== 'done') return false
          await this.#store.readChunk(id, chunk.n)
        }
      }
      if (manifest.stages.summary?.status === 'done') {
        if (this.#store.readOutline !== undefined) await this.#store.readOutline(id)
        if (this.#store.readSummary !== undefined) await this.#store.readSummary(id)
      }
      if (manifest.stages.index?.status === 'done') {
        if (this.#store.readIndex !== undefined) await this.#store.readIndex(id)
      }
      return true
    } catch {
      return false
    }
  }

  /**
   * Unified external-call lifecycle with strict phase separation:
   * 1. Pre-call scheduling permit + persist (`active: true`) — denial pauses cleanly; failure aborts before any remote call.
   * 2. Remote call + output validation — failures are retryable remote/model errors.
   * 3. Local commit — retried locally once on transient I/O error without re-invoking the model;
   *    persistent commit failure throws `LocalCommitError` and keeps `inFlightExternalCall` active.
   *    Transcript version conflicts propagate as `TranscriptConflictError` without retrying or clobbering user edits.
   * 4. Post-commit clear (`active: false`) — failure throws `ExternalCallPersistError('clear')`
   *    to block any subsequent paid call while preserving already-committed local artifacts.
   */
  async #externalCall<T, V = T>(
    job: Job,
    kind: ExternalCallKind,
    steps: {
      stage: PipelineStage
      chunk?: number
      inputVersion?: string
      configSignature?: string
      call: (signal: AbortSignal) => Promise<T>
      validate?: (raw: T) => V
      commit?: (validated: V, op: ExternalCallOperation) => Promise<void>
    },
  ): Promise<T> {
    if (job.controller.signal.aborted) job.controller.signal.throwIfAborted()
    if (job.pauseRequested) throw new PauseRequestedError()
    const operation = this.#makeOperation(job, kind, steps)
    job.activeExternalCall = kind
    job.activeExternalOperation = operation
    try {
      const permit = await this.#options.onExternalCallState?.({
        materialId: job.materialId,
        runId: job.runId,
        ...(job.executionContext === undefined ? {} : { itemId: job.executionContext.itemId, attempt: job.executionContext.attempt }),
        kind,
        active: true,
        operation,
      })
      if (permit !== undefined && permit.permitted === false) {
        job.activeExternalCall = undefined
        job.activeExternalOperation = undefined
        if (permit.reason === 'cancelled') {
          job.controller.abort()
          job.controller.signal.throwIfAborted()
        }
        if (permit.reason === 'paused') {
          job.pauseRequested = true
          throw new PauseRequestedError()
        }
        throw new ExternalCallPersistError('before', kind, permit.detail ?? '外部调用许可被拒绝')
      }
    } catch (error) {
      job.activeExternalCall = undefined
      job.activeExternalOperation = undefined
      if (error instanceof PauseRequestedError || error instanceof ExternalCallPersistError || job.controller.signal.aborted) {
        throw error
      }
      const msg = error instanceof Error ? error.message : String(error)
      throw new ExternalCallPersistError('before', kind, `外部调用前持久化状态失败：${msg}`, { cause: error })
    }

    let raw: T
    let validated: V
    let remoteCompleted = false
    try {
      raw = await this.#aiCall(job, steps.call)
      remoteCompleted = true
      validated = steps.validate !== undefined ? steps.validate(raw) : (raw as unknown as V)
    } catch (error) {
      const stillUnknownOnShutdown = !remoteCompleted && job.shutdownRequested && job.controller.signal.aborted
      const isUserCancel = job.controller.signal.aborted && !job.shutdownRequested
      const failureClass =
        stillUnknownOnShutdown
          ? 'unknown_outcome'
          : isUserCancel
            ? 'definite_rejection'
            : classifyExternalCallFailure(error, remoteCompleted)

      if (failureClass === 'unknown_outcome') {
        // Keep job.activeExternalCall, job.activeExternalOperation, and persisted inFlightCall intact:
        // the remote provider may already have executed/billed this call, so auto-retry is forbidden.
        if (stillUnknownOnShutdown) throw error
        const msg = error instanceof Error ? error.message : String(error)
        throw new UnknownExternalCallError(
          kind,
          operation,
          `外部调用超时或连接中断，结果未知（可能已执行）：${msg}`,
          { cause: error },
        )
      }

      job.activeExternalCall = undefined
      job.activeExternalOperation = undefined
      try {
        await this.#options.onExternalCallState?.({
          materialId: job.materialId,
          runId: job.runId,
          ...(job.executionContext === undefined ? {} : { itemId: job.executionContext.itemId, attempt: job.executionContext.attempt }),
          kind,
          active: false,
          operation,
        })
      } catch (clearError) {
        if (!job.controller.signal.aborted) {
          const msg = clearError instanceof Error ? clearError.message : String(clearError)
          throw new ExternalCallPersistError('clear', kind, `外部调用失败后清除调用标记失败：${msg}`, { cause: clearError })
        }
        this.#options.onListenerError?.(clearError)
      }
      throw error
    }

    if (steps.commit !== undefined) {
      let lastCommitError: unknown
      let committed = false
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await steps.commit(validated, operation)
          committed = true
          break
        } catch (error) {
          if (error instanceof TranscriptConflictError) {
            // Version conflict is not a disk commit failure; clear in-flight call marker (best-effort) and propagate conflict.
            job.activeExternalCall = undefined
            job.activeExternalOperation = undefined
            await Promise.resolve(this.#options.onExternalCallState?.({
              materialId: job.materialId,
              runId: job.runId,
              ...(job.executionContext === undefined ? {} : { itemId: job.executionContext.itemId, attempt: job.executionContext.attempt }),
              kind,
              active: false,
              operation,
            })).catch(() => undefined)
            throw error
          }
          if (job.controller.signal.aborted || error instanceof PauseRequestedError || error instanceof ExternalCallPersistError) {
            throw error
          }
          lastCommitError = error
        }
      }
      if (!committed) {
        // Keep job.activeExternalCall & persisted inFlightExternalCall active because the paid call succeeded
        // but its output could not be durably saved locally.
        const msg = lastCommitError instanceof Error ? lastCommitError.message : String(lastCommitError)
        throw new LocalCommitError(kind, `外部请求已返回结果，但写入本地磁盘失败：${msg}`, { cause: lastCommitError })
      }
    }

    job.activeExternalCall = undefined
    job.activeExternalOperation = undefined
    try {
      await this.#options.onExternalCallState?.({
        materialId: job.materialId,
        runId: job.runId,
        ...(job.executionContext === undefined ? {} : { itemId: job.executionContext.itemId, attempt: job.executionContext.attempt }),
        kind,
        active: false,
        operation,
      })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new ExternalCallPersistError('clear', kind, `提交结果后清除外部调用标记失败：${msg}`, { cause: error })
    }
    return raw
  }

  async #aiCall<T>(job: Job, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = this.#options.aiTimeoutMs ?? 120_000
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) throw new PipelinePresetError('aiTimeoutMs 必须 ≥ 1000')
    job.controller.signal.throwIfAborted()
    const controller = new AbortController()
    let rejectAbort: ((reason?: unknown) => void) | undefined
    const aborted = new Promise<T>((_resolve, reject) => {
      rejectAbort = reject
    })
    const onAbort = (): void => {
      controller.abort()
      rejectAbort?.(job.controller.signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    job.controller.signal.addEventListener('abort', onAbort, { once: true })
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const pending = call(controller.signal)
      this.#aiInflight.add(pending)
      pending.catch(() => undefined)
      return await Promise.race([
        pending.finally(() => { this.#aiInflight.delete(pending) }),
        aborted,
        new Promise<T>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort()
            reject(Object.assign(new Error(`AI 调用超时（${timeoutMs} ms）`), { code: 'ETIMEDOUT' }))
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      job.controller.signal.removeEventListener('abort', onAbort)
    }
  }
}

