import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import {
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
import type { ChunkResult, ChunkState, FrameEntry, FramesIndex, MaterialManifest, PipelineStage, StageState, Transcript } from '@folio/shared'
import { MAX_CHUNKS, planChunks } from './chunking.ts'
import { mergeCorrection } from './subtitles.ts'
import { decideRerun, stagesFrom } from './decide.ts'
import { execCommand } from './exec.ts'
import { frameName, parseShowinfoTimes, sampleTimes, selectChunkFrames } from './frames-plan.ts'
import { isDuplicate } from './media.ts'
import { defaultMedia, frameSignature } from './media.ts'
import { normalizeProbe, probeDurationByPackets } from './probe.ts'
import { PipelinePresetError, fillPrompt, presetHash, resolvedParams, stagePresetOf } from './preset.ts'
import { resolveSubtitles, windowText } from './subtitles.ts'
import type { ChunkUnderstandingInput, MediaTools, PipelineEvent, PipelinePhase, PipelinePreset, PipelineStatus, RunSummary, RunnerOptions } from './types.ts'
import type { PipelineStore } from './types.ts'

export class PipelineConflictError extends Error {
  override readonly name = 'PipelineConflictError'
  readonly code = 'conflict'
  constructor(message: string) {
    super(message)
  }
}

interface StartOptions {
  transcriptRevision?: string
  fromStage?: PipelineStage
  force?: boolean
  /** Reset attempts on chunks that already hit `maxAttempts` and run them again. */
  retryExhausted?: boolean
  /** Rebuild a corrupt manifest instead of throwing. Off by default. */
  resetCorruptManifest?: boolean
}

interface Job {
  transcriptRevision?: string
  materialId: string
  preset: PipelinePreset
  /** Preset plus the subtitle-source fingerprint. Every hash in the run uses this. */
  effective?: PipelinePreset
  fromStage?: PipelineStage
  force?: boolean
  retryExhausted?: boolean
  resetCorruptManifest?: boolean
  runId: string
  controller: AbortController
  resolve: (summary: RunSummary) => void
  reject: (error: unknown) => void
  promise: Promise<RunSummary>
}

interface Finished {
  materialId: string
  phase: 'done' | 'failed' | 'cancelled'
  stage?: PipelineStage
  lastError?: string
  at: string
}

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

  start(materialId: string, preset: PipelinePreset, options?: StartOptions): Promise<RunSummary> {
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
      runId: `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      controller,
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

  async cancel(materialId: string): Promise<void> {
    const job = this.#jobs.get(materialId)
    if (job === undefined) return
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
      const phase: PipelinePhase = this.#active?.materialId === job.materialId ? 'running' : 'queued'
      out.push(this.#statusOf(job.materialId, phase, job.controller.signal.aborted))
    }
    for (const finished of this.#history) {
      if (live.has(finished.materialId)) continue
      out.push({
        materialId: finished.materialId,
        phase: finished.phase,
        stage: finished.stage,
        ...(finished.lastError !== undefined ? { lastError: finished.lastError } : {}),
        retryable: finished.phase === 'failed',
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

  async close(timeoutMs = 10_000): Promise<void> {
    this.#closed = true
    const jobs = [...this.#jobs.values()]
    for (const job of jobs) job.controller.abort()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, timeoutMs)
    })
    const finished = await Promise.race([
      Promise.allSettled(jobs.map(job => job.promise)).then(() => true),
      timeout.then(() => false),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (finished) return
    // An AI call that ignores its signal is not actually stopped. The job is
    // still marked cancelled so another runner can take the material.
    for (const job of jobs) {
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
          state.status = 'cancelled'
          state.cancelRequested = true
          state.cancelledAt = this.#at()
          current.stages[stage] = state
        }).catch(() => undefined)
      }
      this.#remember(job.materialId, 'cancelled', stage)
      job.resolve({ materialId: job.materialId, runId: job.runId, outcome: 'cancelled' })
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
    job.transcriptRevision ??= await this.#store.transcriptRevision?.(materialId)
    let manifest = await this.#loadManifest(materialId, job.preset, job.resetCorruptManifest === true)
    const sourceFingerprint = await this.#fingerprint(materialId, manifest)
    const preset = await this.#effectivePreset(job, manifest)
    job.effective = preset
    resolvedParams(preset)
    const decision = decideRerun({
      manifest,
      preset,
      sourceFingerprint,
      nowMs: this.#now().getTime(),
      heartbeatIntervalMs: this.#heartbeatMs(),
      runId: job.runId,
    })
    if (decision.kind === 'conflict' && job.force !== true) {
      throw new PipelineConflictError(`material ${materialId} is already running in another process`)
    }
    let startAt: PipelineStage = job.force === true
      ? (job.fromStage ?? 'probe')
      : decision.kind === 'reset-all'
        ? 'probe'
        : (job.fromStage ?? (decision.kind === 'from' ? decision.stage : 'probe'))
    if (job.fromStage !== undefined) {
      const earliest = this.#earliestIncomplete(manifest, preset, job.fromStage)
      if (earliest !== undefined && PIPELINE_STAGES.indexOf(earliest) < PIPELINE_STAGES.indexOf(job.fromStage)) {
        throw new PipelinePresetError(`fromStage=${job.fromStage} 越过了未完成的 ${earliest}`)
      }
    }
    const claimed = await this.#acquire(materialId, startAt, manifest, decision.kind === 'conflict' ? false : true)
    if (!claimed) throw new PipelineConflictError(`material ${materialId} is already running in another process`)
    const understandingOnly = decision.kind === 'from' && job.force !== true && startAt === 'understanding'
      && manifest.stagePreset.understanding?.hash === stagePresetOf(preset, 'understanding').hash
    // A failed segment used to be the only thing the next start retried, so a later
    // cancel-and-start never left that segment. Redo the whole understanding stage.
    const redoUnderstanding = job.force !== true && startAt === 'understanding'
      && (manifest.stages.understanding?.status === 'failed' || manifest.chunks.some(chunk => chunk.status === 'failed'))
    const keepFrames = decision.kind !== 'reset-all' && job.force !== true && startAt === 'frames'
      && (manifest.stages.frames?.status === 'failed' || manifest.stages.frames?.status === 'cancelled' || manifest.stages.frames?.status === 'running')
    if (decision.kind === 'reset-all') {
      await this.#wipeAll(materialId)
    } else if (job.force === true) {
      await this.#resetFrom(materialId, startAt, false)
    } else if (redoUnderstanding) {
      await this.#restartUnderstanding(materialId)
    } else if (understandingOnly) {
      await this.#store.clearStage(materialId, 'summary', { force: true })
    } else if (decision.kind === 'from' && !this.#alreadyFresh(manifest, preset, startAt)) {
      await this.#resetFrom(materialId, startAt, keepFrames)
    }
    manifest = await this.#mutate(materialId, current => {
      current.pipelineVersion = PIPELINE_VERSION
      if (sourceFingerprint !== undefined) current.sourceFingerprint = sourceFingerprint
      current.preset = { id: preset.id, hash: this.#options.presetHash?.(preset) ?? presetHash(preset) }
      const state = current.stages[startAt] ?? pendingStage()
      if (state.runId !== job.runId) {
        state.status = 'running'
        state.runId = job.runId
        state.heartbeatAt = this.#at()
        current.stages[startAt] = state
      }
    })
    const order = stagesFrom(startAt)
    let heart: ReturnType<typeof setInterval> | undefined
    const beat = (): void => {
      const stage = this.#stage.get(materialId)
      if (stage === undefined) return
      void this.#mutate(materialId, current => {
        const state = current.stages[stage]
        if (state !== undefined && state.status === 'running') state.heartbeatAt = this.#at()
      }).catch(() => undefined)
    }
    heart = setInterval(beat, this.#heartbeatMs())
    this.#heartbeats.set(materialId, heart)
    try {
      for (const stage of order) {
        if (signal.aborted) return await this.#cancel(job, stage)
        const current = await this.#read(materialId)
        const status = current.stages[stage]?.status
        const hash = current.stagePreset[stage]?.hash
        if ((status === 'done' || status === 'skipped') && hash === stagePresetOf(this.#preset(job), stage).hash && job.force !== true) {
          continue
        }
        await this.#beginStage(job, stage)
        try {
          await this.#stageBody(job, stage)
          if (signal.aborted) return await this.#cancel(job, stage)
          await this.#finishStage(materialId, stage, preset)
        } catch (error) {
          if (signal.aborted) return await this.#cancel(job, stage)
          const message = (error instanceof Error ? error.message : String(error)).slice(0, 500)
          if (this.#abandoned.has(job.runId)) return { materialId, runId: job.runId, outcome: 'cancelled' }
          await this.#mutate(materialId, currentManifest => {
            const state = currentManifest.stages[stage] ?? pendingStage()
            state.status = 'failed'
            state.error = message
            state.finishedAt = this.#at()
            currentManifest.stages[stage] = state
          })
          this.#remember(materialId, 'failed', stage, message)
          this.#emit({ type: 'failed', materialId, stage, error: message, at: this.#at(), runId: job.runId })
          return { materialId, runId: job.runId, outcome: 'failed', failedStage: stage, error: message }
        }
      }
      this.#remember(materialId, 'done')
      this.#emit({ type: 'done', materialId, at: this.#at(), runId: job.runId })
      return { materialId, runId: job.runId, outcome: 'done' }
    } finally {
      if (heart !== undefined) clearInterval(heart)
      this.#heartbeats.delete(materialId)
      if (this.#abandoned.has(job.runId)) {
        // close() already wrote cancelled and resolved the job.
      }
    }
  }

  async #stageBody(job: Job, stage: PipelineStage): Promise<void> {
    switch (stage) {
      case 'probe': return this.#probe(job)
      case 'subtitles': return this.#subtitles(job)
      case 'frames': return this.#frames(job)
      case 'chunks': return this.#chunks(job)
      case 'understanding': return this.#understanding(job)
      case 'summary': return this.#summary(job)
      case 'index': return this.#index(job)
      default: return undefined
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

  async #subtitles(job: Job): Promise<void> {
    const manifest = await this.#read(job.materialId)
    const probe = manifest.probe
    if (probe === undefined) throw new Error('probe 尚未完成')
    const file = await this.#store.sourcePath(job.materialId)
    const view = await this.#store.get(job.materialId)
    const relative = this.#relativeVideo(view?.path, file)
    const params = resolvedParams(this.#preset(job))
    const transcribe = this.#options.ai.transcribe
    const choice = await resolveSubtitles({
      videoPath: relative,
      probe,
      entries: await this.#options.listDir(relative),
      readSubtitleFile: relativeName => this.#options.readSubtitleFile(relativeName),
      extractEmbedded: index => this.#media.extractEmbeddedSubtitle(file, index, job.controller.signal),
      ai: transcribe === undefined
        ? this.#options.ai
        : {
            ...this.#options.ai,
            transcribe: input => this.#aiCall(job, signal => Promise.resolve(transcribe(input, signal))),
          },
      extractAudio: this.#options.extractAudio === undefined ? undefined : signal => this.#options.extractAudio!(file, signal),
      preferredLanguages: params.preferredLanguages ?? [],
      signal: job.controller.signal,
    })
    const corrected = params.correctSubtitles ? await this.#correctSubtitles(job, choice.transcript) : undefined
    const result = corrected?.transcript ?? choice.transcript
    job.controller.signal.throwIfAborted()
    if (this.#store.publishTranscript !== undefined && job.transcriptRevision !== undefined) {
      await this.#store.publishTranscript(job.materialId, job.transcriptRevision, result, choice.transcript, job.controller.signal)
    } else {
      if (result.corrected !== undefined) await this.#keepOriginal(job.materialId, choice.transcript)
      await this.#store.writeTranscript(job.materialId, result)
    }
    await this.#mutate(job.materialId, current => {
      current.artifacts = {
        ...current.artifacts,
        transcript: 'transcript.json',
        ...(choice.used !== undefined ? { subtitleFiles: [choice.used] } : { subtitleFiles: [] }),
      }
      const state = current.stages.subtitles ?? pendingStage()
      if (corrected?.warning !== undefined) state.warning = corrected.warning
      else state.warning = undefined
      if (choice.skipped) state.status = 'skipped'
      current.stages.subtitles = state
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
   * limits), so the whole transcript goes in one call. A failure is a warning, never a failed run:
   * the uncorrected transcript stays usable.
   */
  async #correctSubtitles(job: Job, transcript: Transcript): Promise<{ transcript: Transcript; warning?: string }> {
    const correct = this.#options.ai.correctSubtitles
    if (correct === undefined || transcript.segments.length === 0) return { transcript }
    let answer: { segments: { n: number; text: string }[] }
    try {
      await this.#progressOf(job.materialId, 'subtitles', 0, 1)
      answer = await this.#aiCall(job, signal => Promise.resolve(correct({ segments: transcript.segments }, signal)))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { transcript, warning: `字幕纠错失败，保留了原字幕：${message}`.slice(0, 500) }
    }
    const { segments, changed } = mergeCorrection(transcript.segments, answer.segments)
    if (changed === 0) return { transcript }
    return { transcript: { ...transcript, segments, corrected: { at: this.#at(), by: 'pipeline' } } }
  }

  async #frames(job: Job): Promise<void> {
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
    for (let i = 0; i < times.length; ) {
      if (job.controller.signal.aborted) return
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
    await flush(true)
    const index: FramesIndex = { version: 1, intervalSec: interval, frames: entries, sourceFingerprint: fingerprint, maxWidth: params.maxWidth }
    await this.#store.writeFramesIndex(job.materialId, index)
    await this.#mutate(job.materialId, current => {
      current.artifacts = { ...current.artifacts, frames: 'frames.json' }
    })
    await this.#progressOf(job.materialId, 'frames', times.length, times.length, true)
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

  async #understanding(job: Job): Promise<void> {
    if (this.#options.ai.chunkUnderstanding === undefined) {
      await this.#skipStage(job.materialId, 'understanding')
      return
    }
    const params = resolvedParams(this.#preset(job))
    const concurrency = params.understandingConcurrency
    const maxAttempts = params.maxAttempts
    const manifest = await this.#read(job.materialId)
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
      if (chunk.status === 'pending') return true
      if (chunk.status === 'failed') {
        if (chunk.inputHash !== undefined && chunk.inputHash !== hash) return true
        return job.retryExhausted === true || chunk.attempts < maxAttempts
      }
      return false
    })
    let cursor = 0
    let finished = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = cursor
        cursor += 1
        const chunk = pending[index]
        if (chunk === undefined) return
        if (job.controller.signal.aborted) return
        this.#currentChunk.set(job.materialId, chunk.n)
        await this.#oneChunk(job, chunk, transcriptSegments, frames, frameDir, maxAttempts, params.maxFramesPerChunk, promptHash, wholeTranscript)
        finished += 1
        await this.#progressOf(job.materialId, 'understanding', finished, pending.length)
      }
    }
    await this.#progressOf(job.materialId, 'understanding', 0, pending.length)
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(pending.length, 1)) }, () => worker()))
    const after = await this.#read(job.materialId)
    const failed = after.chunks.find(chunk => chunk.status === 'failed')
    if (failed !== undefined) throw new Error(failed.error ?? `chunk ${failed.n} failed`)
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
      if (job.controller.signal.aborted) {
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
        const raw = await this.#aiCall(job, signal => understand(input, signal))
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
          await this.#failChunk(job, chunk.n, attempts, '无字幕且无有效截图的段落返回了空要点', inputHash)
          return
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
        if (this.#store.commitChunk !== undefined) await this.#store.commitChunk(job.materialId, result, state)
        else {
          await this.#store.writeChunk(job.materialId, result)
          await this.#mutate(job.materialId, current => {
            const row = current.chunks.find(item => item.n === chunk.n)
            if (row === undefined) return
            Object.assign(row, state)
          })
        }
        this.#emit({
          type: 'chunk',
          materialId: job.materialId,
          stage: 'understanding',
          chunk: chunk.n,
          at: this.#at(),
          ...(note.length > 0 ? { message: note.join('；') } : {}),
        })
        return
      } catch (error) {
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
    const output = parseSummarizeOutput(await this.#aiCall(job, signal => summarize({
      materialId: job.materialId,
      chunks,
      preset: {
        systemPrompt: fillPrompt(this.#preset(job).prompts.summarize, {
          materialId: job.materialId,
          start: 0,
          end: typeof manifest.probe?.durationSec === 'number' ? manifest.probe.durationSec : 0,
          hasTranscript: chunks.some(chunk => chunk.keyPoints.length > 0),
        }),
        params: { ...resolvedParams(this.#preset(job)) },
      },
      outputSchema: summaryOutputSchema(),
    }, signal)))
    await this.#progressOf(job.materialId, 'summary', 1, 1)
    await this.#store.writeOutline(job.materialId, { version: 1, outline: output.outline })
    await this.#store.writeSummary(job.materialId, output.summary)
    await this.#mutate(job.materialId, current => {
      current.artifacts = { ...current.artifacts, outline: 'outline.json', summary: 'summary.md' }
    })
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

  #statusOf(materialId: string, phase: PipelinePhase, cancelRequested: boolean): PipelineStatus {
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
      retryable: phase === 'failed',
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
  async #restartUnderstanding(id: string): Promise<void> {
    await this.#store.clearStage(id, 'understanding', { force: true })
    await this.#mutate(id, current => {
      current.chunks = current.chunks.map(chunk => ({
        n: chunk.n,
        start: chunk.start,
        end: chunk.end,
        status: 'pending' as const,
        attempts: 0,
        frames: [],
      }))
    })
  }

  /**
   * Resets `stagesFrom(start)`. `clearStage(start, { force: true })` deletes that
   * stage's artifacts and every downstream stage's (each stage maps to different
   * files; `clearStage('probe')` resets status only). One call, then one manifest
   * write puts the whole set back to `pending` — calling it per stage would let a
   * later clear wipe the earlier write. `from` of the run is `start`.
   */
  async #resetFrom(id: string, start: PipelineStage, keepFrames: boolean): Promise<void> {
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
    await this.#mutate(id, current => {
      for (const stage of stages) current.stages[stage] = pendingStage()
      const mine = current.stages[start] ?? pendingStage()
      mine.status = 'running'
      mine.runId = runId
      mine.heartbeatAt = this.#at()
      current.stages[start] = mine
      if (stages.includes('probe')) current.probe = undefined
      if (PIPELINE_STAGES.indexOf(start) <= PIPELINE_STAGES.indexOf('chunks')) current.chunks = []
    })
  }

  /** Disk first, then one manifest write. Does not trust `clearStage('probe')` to delete files. */
  async #wipeAll(id: string): Promise<void> {
    for (const stage of ['subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index', 'probe'] as const) {
      await this.#store.clearStage(id, stage, { force: true, keepTranscript: true })
    }
    const left = await this.#store.listFrames(id).catch(() => [] as string[])
    if (left.length > 0) await this.#store.deleteFrames(id)
    await this.#mutate(id, current => {
      for (const stage of PIPELINE_STAGES) current.stages[stage] = pendingStage()
      current.probe = undefined
      current.chunks = []
      const mine = current.stages.probe ?? pendingStage()
      mine.status = 'running'
      mine.heartbeatAt = this.#at()
      current.stages.probe = mine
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
    return {
      ...job.preset,
      subtitleSources: sources.hash.slice(0, 16),
      transcribe: this.#options.ai.transcribe !== undefined,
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
            reject(new Error(`AI 调用超时（${timeoutMs} ms）`))
          }, timeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      job.controller.signal.removeEventListener('abort', onAbort)
    }
  }
}

