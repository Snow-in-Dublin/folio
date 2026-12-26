import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat as fsStat, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { FOLIO_METHODS } from '@folio/protocol'
import type { TaskKind } from '@folio/protocol'
import {
  PIPELINE_STAGES,
  chunkUnderstandingOutputSchema,
  frameFileNameSchema,
  materialPath,
  parseChunkUnderstandingOutput,
  parseSummarizeOutput,
  summarizeOutputSchema,
} from '@folio/shared'
import type { ChunkResult, MaterialManifest, PipelineStage, StageState, Transcript } from '@folio/shared'
import {
  DEFAULT_PIPELINE_PRESET,
  PipelineRunner,
  buildBm25,
  documentsFrom,
} from '@folio/pipeline'
import type { AiTasks, ChunkUnderstandingInput, PipelineEvent, PipelinePreset, PipelineStatus, SummarizeInput } from '@folio/pipeline'
import { isStrictlyInside } from '../fs/containment.ts'
import type { AiBackend } from '../agent/ai-backend.ts'
import type { LearningPort } from '../learning/index.ts'
import { MaterialStore, MaterialStoreError, readSubtitleFile } from './materials.ts'
import { correctSegments } from './subtitle-correction.ts'
import type { GatewayResult, PreprocessQueueSnapshot, PreprocessStatus } from '../gateway.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { workspaceIdForRoot } from '../workspace/workspace-switch.ts'
import type { TranscriptSegment } from '@folio/protocol'
import { PreprocessQueueCoordinator, type BatchCreateParams, type QueueControlParams } from './preprocess-queue.ts'
import { PreprocessQueueStore } from './preprocess-queue-store.ts'

const HEARTBEAT_MS = 5_000
const CANCEL_WAIT_MS = 15_000

export interface PreprocessService {
  start(
    materialId: string,
    options?: {
      presetId?: string
      mode?: 'continue' | 'retry-failed' | 'restart'
      correctSubtitles?: boolean
      expectedTranscriptRevision?: string
    },
  ): Promise<PreprocessStatus>
  cancel(materialId: string): Promise<PreprocessStatus>
  status(materialId?: string): Promise<PreprocessStatus[]>
  createBatch(params: BatchCreateParams): Promise<GatewayResult<'preprocess/batch/create'>>
  queueStatus(): Promise<PreprocessQueueSnapshot>
  controlQueue(params: QueueControlParams): Promise<GatewayResult<'preprocess/queue/control'>>
  /** True while a job is active/pausing or runnable in a running queue. Safe pause clears this. */
  busy(): boolean
  /** True when the material has an unfinished item (queued/running/pausing/paused/interrupted) in the queue. */
  hasActiveMaterial(materialId: string): boolean
  setTrusted(trusted: boolean): Promise<void>
  presets(): { id: string; title: string; isDefault: boolean }[]
  onEvent(listener: (status: PreprocessStatus) => void): () => void
  onQueueEvent(listener: (snapshot: PreprocessQueueSnapshot) => void): () => void
  close(): Promise<void>
}

const execFileAsync = promisify(execFile)

export interface AsrApiConfig {
  baseUrl?: string
  apiKey?: string
  model?: string
  language?: string
}

/**
 * Credential-free compatibility signature for ASR configuration (model + language only).
 * Deliberately excludes `apiKey` and endpoint secrets so checkpoint checks never persist or hash credentials.
 */
export function asrConfigSignatureOf(cfg: AsrApiConfig | undefined): string | undefined {
  if (!cfg?.baseUrl?.trim() || !cfg?.apiKey?.trim()) return undefined
  const model = cfg.model?.trim() || 'whisper-1'
  const language = cfg.language?.trim() || ''
  return createHash('sha256').update(JSON.stringify({ model, language })).digest('hex').slice(0, 16)
}

/** Wires `PipelineRunner` to the material store, the workspace and `_folio/task`. */
export function createPreprocessService(options: {
  workspace: Workspace
  workspaceId?: string
  materials: MaterialStore
  backend: AiBackend
  learning?: LearningPort
  queueStore?: PreprocessQueueStore
  trusted?: boolean
  getAsrConfig?: () => Promise<AsrApiConfig | undefined>
  log?: (message: string) => void
  /** Read on each call, so a hot-switched workspace is the one a job runs against. */
  current?: () => { workspace: Workspace; materials: MaterialStore }
}): PreprocessService {
  const log = options.log ?? ((): void => undefined)
  const workspace = (): Workspace => options.current?.().workspace ?? options.workspace
  const workspaceId = options.workspaceId ?? workspaceIdForRoot(options.workspace.root)
  const store = options.materials
  let cachedAsr: AsrApiConfig | undefined
  const refreshAsr = async (): Promise<void> => {
    cachedAsr = await options.getAsrConfig?.().catch(() => undefined)
  }
  const ai = aiTasks(options.backend, workspace, log, options.learning, () => cachedAsr)
  const queueBox: { current?: PreprocessQueueCoordinator } = {}
  const runner = new PipelineRunner(store, {
    ai,
    heartbeatIntervalMs: HEARTBEAT_MS,
    onExternalCallState: event => queueBox.current?.recordExternalCallState(event),
    asrConfigSignature: () => asrConfigSignatureOf(cachedAsr),
    extractAudio: async (videoPath, signal) => {
      const outPath = path.join(os.tmpdir(), `folio-asr-${randomUUID()}.mp3`)
      try {
        await execFileAsync(
          'ffmpeg',
          ['-y', '-protocol_whitelist', 'file', '-i', videoPath, '-vn', '-ac', '1', '-ar', '16000', '-b:a', '64k', outPath],
          { signal, maxBuffer: 8 * 1024 * 1024 },
        )
        return outPath
      } catch (error) {
        await unlink(outPath).catch(() => undefined)
        throw error
      }
    },
    listDir: async videoPath => {
      const dir = path.posix.dirname(videoPath)
      const listing = await workspace().list(dir === '.' ? '' : dir)
      return listing.entries.map(entry => entry.name)
    },
    statSidecar: async relativePath => {
      const file = await workspace().read(relativePath, 'base64')
      return { size: file.size, mtimeMs: file.mtimeMs }
    },
    readSubtitleFile: async relativePath => {
      const absolute = await workspace().resolveFile(relativePath)
      return readSubtitleFile(await readFile(absolute), undefined, relativePath)
    },
    frameDir: async id => {
      const parent = await workspace().resolveFile(materialPath(id, 'manifest')).catch(() => workspace().root)
      const base = parent === workspace().root ? workspace().root : path.dirname(parent)
      return path.join(base, 'frames')
    },
    fingerprint: async id => (await store.get(id))?.fingerprint,
    buildIndex: async ({ materialId }) => {
      const transcript = await readMaybe(store.readTranscript(materialId))
      const manifest = await store.readManifest(materialId)
      const chunks: ChunkResult[] = []
      for (const row of manifest.chunks) {
        if (row.status !== 'done') continue
        const chunk = await readMaybe(store.readChunk(materialId, row.n))
        if (chunk !== undefined) chunks.push(chunk)
      }
      const built = buildBm25(materialId, documentsFrom(materialId, transcript, chunks), new Date().toISOString())
      try {
        await store.writeIndex(materialId, built.index)
      } catch (error) {
        log(`index write failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
        throw error
      }
    },
  })
  const listeners = new Set<(status: PreprocessStatus) => void>()
  const queueListeners = new Set<(snapshot: PreprocessQueueSnapshot) => void>()
  /** Last start failure that never landed in a live run or a readable manifest (corrupt file, rejected start). */
  const startErrors = new Map<string, string>()
  // One chain per material keeps pushes in event order even though each one awaits a manifest read.
  const chains = new Map<string, Promise<void>>()
  const enqueuePublish = (materialId: string, work: () => Promise<void>): void => {
    const next = (chains.get(materialId) ?? Promise.resolve())
      .then(work)
      .catch(error => log(`preprocess push failed: ${error instanceof Error ? error.message : String(error)}`))
    chains.set(materialId, next)
    void next.then(() => {
      if (chains.get(materialId) === next) chains.delete(materialId)
    })
  }
  runner.onEvent(event => {
    enqueuePublish(event.materialId, () => publish(event))
  })

  // Pushes carry the per-stage state from the manifest, like `status()` does. Without it every
  // stage except the live one reads `pending`, and the final push leaves the card all `pending`.
  const hasTaskKind = (kind: TaskKind): boolean =>
    options.backend.state().features.taskKinds.includes(kind)
    || (options.learning !== undefined
      && options.backend.state().features.aiAvailable
      && options.learning.availableTaskKinds().includes(kind))

  const hasPreprocess = (): boolean =>
    options.backend.state().features.aiPreprocess
    || (options.learning !== undefined
      && options.backend.state().features.aiAvailable
      && options.learning.availableTaskKinds().some(k => k === 'chunk-understanding' || k === 'summarize'))

  function emitStatus(status: PreprocessStatus): void {
    for (const listener of listeners) {
      try {
        listener(status)
      } catch (error) {
        log(`preprocess listener failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  async function publish(event: PipelineEvent): Promise<void> {
    const live = runner.status().find(row => row.materialId === event.materialId)
    const terminal =
      event.type === 'done'
      || event.type === 'failed'
      || event.type === 'cancelled'
      || event.type === 'paused'
      || event.type === 'interrupted'
    const manifest = await readManifest(store, event.materialId)
    const base = toStatus(
      event.materialId,
      terminal || event.type === 'pausing' ? eventStatus(event) : (live ?? eventStatus(event)),
      manifest,
      hasPreprocess(),
      startErrors.get(event.materialId),
    )
    emitStatus(queue.overlayStatus(base))
  }

  function presetOf(presetId: string | undefined, correctSubtitles: boolean): PipelinePreset {
    if (presetId !== undefined && presetId !== DEFAULT_PIPELINE_PRESET.id) {
      throw new MaterialStoreError('not_found', `unknown preprocess preset: ${presetId}`)
    }
    return { ...DEFAULT_PIPELINE_PRESET, params: { ...DEFAULT_PIPELINE_PRESET.params, correctSubtitles } }
  }

  async function one(materialId: string): Promise<PreprocessStatus> {
    const live = runner.status().find(row => row.materialId === materialId)
    const manifest = await readManifest(store, materialId)
    const transcriptRevision = await store.transcriptRevision(materialId).catch(() => undefined)
    const base = toStatus(materialId, live, manifest, hasPreprocess(), startErrors.get(materialId))
    return queue.overlayStatus({
      ...base,
      ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
    })
  }

  const queue = new PreprocessQueueCoordinator({
    workspaceId,
    workspace,
    materials: store,
    runner,
    queueStore: options.queueStore ?? new PreprocessQueueStore(),
    trusted: options.trusted !== false,
    presetOf,
    hasUnderstandingAi: () => hasTaskKind('chunk-understanding'),
    hasSummaryAi: () => hasTaskKind('summarize'),
    hasTranscribe: () => Boolean(cachedAsr?.baseUrl?.trim() && cachedAsr?.apiKey?.trim()),
    asrConfigSignature: () => asrConfigSignatureOf(cachedAsr),
    refreshAsr,
    describeError: describePreprocessError,
    onQueueChanged: snapshot => {
      for (const listener of queueListeners) {
        try {
          listener(snapshot)
        } catch (error) {
          log(`preprocess queue listener failed: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    },
    onMaterialStatusChanged: materialId => {
      enqueuePublish(materialId, async () => {
        emitStatus(await one(materialId))
      })
    },
    log,
  })
  queueBox.current = queue

  return {
    async start(materialId, startOptions) {
      startErrors.delete(materialId)
      const outcome = await queue.enqueueSingle(materialId, startOptions)
      if (outcome.immediateError !== undefined) {
        startErrors.set(materialId, outcome.immediateError)
      }
      return one(materialId)
    },
    async cancel(materialId) {
      const known = await store.get(materialId)
      if (known === undefined) throw new MaterialStoreError('not_found', `no such material: ${materialId}`)
      await queue.cancelMaterial(materialId, CANCEL_WAIT_MS)
      return one(materialId)
    },
    async status(materialId) {
      await queue.ready()
      if (materialId !== undefined) {
        const known = await store.get(materialId)
        if (known === undefined) throw new MaterialStoreError('not_found', `no such material: ${materialId}`)
        return [await one(materialId)]
      }
      const materials = await store.list()
      const items: PreprocessStatus[] = []
      for (const material of materials) items.push(await one(material.id))
      return items
    },
    createBatch: params => queue.createBatch(params),
    queueStatus: () => queue.snapshot(),
    controlQueue: params => queue.control(params),
    busy: () => queue.busy(),
    hasActiveMaterial: materialId => queue.hasActiveMaterial(materialId),
    setTrusted: trusted => queue.setTrusted(trusted),
    presets: () => [{ id: DEFAULT_PIPELINE_PRESET.id, title: '视频默认', isDefault: true }],
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    onQueueEvent(listener) {
      queueListeners.add(listener)
      return () => queueListeners.delete(listener)
    },
    close: () => queue.close(),
  }
}

function aiTasks(
  backend: AiBackend,
  workspace: () => Workspace,
  log: (message: string) => void,
  learning?: LearningPort,
  getAsr?: () => AsrApiConfig | undefined,
): AiTasks {
  const hasWb = (kind: TaskKind): boolean => backend.state().features.taskKinds.includes(kind)
  const hasLearning = (kind: TaskKind): boolean =>
    learning !== undefined && backend.state().features.aiAvailable && learning.availableTaskKinds().includes(kind)
  const has = (kind: TaskKind): boolean => hasWb(kind) || hasLearning(kind)
  const call = async (kind: 'chunk-understanding' | 'summarize', input: ChunkUnderstandingInput | SummarizeInput, signal: AbortSignal): Promise<unknown> => {
    if (!hasWb(kind) && learning !== undefined) {
      const body = kind === 'chunk-understanding'
        ? {
            materialId: (input as ChunkUnderstandingInput).materialId,
            n: (input as ChunkUnderstandingInput).n,
            start: (input as ChunkUnderstandingInput).start,
            end: (input as ChunkUnderstandingInput).end,
            transcript: (input as ChunkUnderstandingInput).transcript,
            frames: (input as ChunkUnderstandingInput).frames.map(f => ({ t: f.t, file: path.basename(f.path) })),
          }
        : summarizeBody(input as SummarizeInput)
      const result = await learning.task({ kind, input: body }, signal)
      return result.output
    }
    const body = kind === 'chunk-understanding' ? await taskBody(input as ChunkUnderstandingInput, workspace, log) : summarizeBody(input as SummarizeInput)
    const result = await backend.transport().wb(
      FOLIO_METHODS.task,
      {
        requestId: randomUUID(),
        kind: kind satisfies TaskKind,
        input: body,
        outputSchema: (kind === 'chunk-understanding' ? chunkUnderstandingOutputSchema : summarizeOutputSchema).toJSONSchema() as Record<string, unknown>,
      },
      signal,
    )
    return result.output
  }
  const tasks: AiTasks = {}
  Object.defineProperties(tasks, {
    chunkUnderstanding: {
      enumerable: true,
      get: () => (has('chunk-understanding') ? (input: ChunkUnderstandingInput, signal: AbortSignal) => call('chunk-understanding', input, signal).then(output => parseChunkUnderstandingOutput(output)) : undefined),
    },
    summarize: {
      enumerable: true,
      get: () => (has('summarize') ? (input: SummarizeInput, signal: AbortSignal) => call('summarize', input, signal).then(output => parseSummarizeOutput(output)) : undefined),
    },
    // One batch per call. The pipeline pages through `correctionBatches`, so batching lives in one
    // place and both the pipeline and the gateway use it.
    correctSubtitles: {
      enumerable: true,
      get: () => (has('subtitle-correction')
        ? (input: { segments: TranscriptSegment[] }, signal: AbortSignal) => correctSegments(backend, input.segments, signal, { learning })
          .then(rows => ({ segments: rows.map(row => ({ n: row.n, text: row.text })) }))
        : undefined),
    },
    transcribe: {
      enumerable: true,
      get: () => {
        const cfg = getAsr?.()
        const baseUrl = cfg?.baseUrl?.trim()
        const apiKey = cfg?.apiKey?.trim()
        if (!baseUrl || !apiKey) return undefined
        return async (input: { audioPath: string; language?: string }, signal: AbortSignal) => {
          try {
            let parsedBase: URL
            try {
              parsedBase = new URL(baseUrl)
            } catch {
              throw new Error('Invalid Whisper API baseUrl')
            }
            if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
              throw new Error('Whisper API baseUrl must use http or https')
            }
            const audioStat = await fsStat(input.audioPath)
            const MAX_ASR_AUDIO_BYTES = 25 * 1024 * 1024
            if (audioStat.size > MAX_ASR_AUDIO_BYTES) {
              throw new Error(`Audio file exceeds 25 MiB Whisper API limit (${Math.round(audioStat.size / (1024 * 1024))} MiB)`)
            }
            const bytes = await readFile(input.audioPath)
            const form = new FormData()
            form.append('file', new Blob([bytes], { type: 'audio/mpeg' }), 'audio.mp3')
            form.append('model', cfg?.model?.trim() || 'whisper-1')
            form.append('response_format', 'verbose_json')
            const lang = input.language ?? cfg?.language?.trim()
            if (lang) form.append('language', lang)
            const endpoint = `${baseUrl.replace(/\/$/, '')}/audio/transcriptions`
            const res = await fetch(endpoint, {
              method: 'POST',
              headers: { Authorization: `Bearer ${apiKey}` },
              body: form,
              signal,
            })
            if (!res.ok) {
              const detail = (await res.text().catch(() => '')).slice(0, 200)
              throw new Error(`Whisper API 返回 ${res.status}: ${detail}`)
            }
            const json = (await res.json()) as {
              language?: string
              text?: string
              segments?: { start?: number; end?: number; text?: string }[]
            }
            const rawSegments = Array.isArray(json.segments) ? json.segments : []
            const segments: TranscriptSegment[] = rawSegments
              .map(s => ({
                start: typeof s.start === 'number' && Number.isFinite(s.start) ? Math.max(0, s.start) : 0,
                end: typeof s.end === 'number' && Number.isFinite(s.end) ? Math.max(0, s.end) : 0,
                text: typeof s.text === 'string' ? s.text.trim() : '',
              }))
              .filter(s => s.text !== '')
            if (segments.length === 0 && typeof json.text === 'string' && json.text.trim() !== '') {
              segments.push({ start: 0, end: 0, text: json.text.trim() })
            }
            return { segments, ...(typeof json.language === 'string' ? { language: json.language } : {}) }
          } finally {
            await unlink(input.audioPath).catch(() => undefined)
          }
        }
      },
    },
  })
  return tasks
}

async function taskBody(input: ChunkUnderstandingInput, workspace: () => Workspace, log: (message: string) => void): Promise<Record<string, unknown>> {
  const rootDir = workspace()
  const frames: { t: number; path: string }[] = []
  const root = path.join(rootDir.root, materialPath(input.materialId, 'frames'))
  for (const frame of input.frames) {
    const name = path.basename(frame.path)
    if (!frameFileNameSchema.safeParse(name).success) {
      log(`skipping frame with an illegal name: ${name}`)
      continue
    }
    let real: string
    try {
      const relative = frame.path.startsWith(rootDir.root) ? path.relative(rootDir.root, frame.path) : frame.path
      real = await rootDir.resolveFile(relative.split(path.sep).join('/'))
    } catch {
      log(`skipping frame outside the workspace: ${frame.path}`)
      continue
    }
    if (!isStrictlyInside(root, real) || path.dirname(path.relative(root, real)) !== '.') {
      log(`skipping frame outside ${input.materialId}/frames: ${frame.path}`)
      continue
    }
    frames.push({ t: frame.t, path: real })
  }
  return {
    systemPrompt: input.preset.systemPrompt,
    materialId: input.materialId,
    n: input.n,
    start: input.start,
    end: input.end,
    transcript: input.transcript,
    frames,
  }
}

function summarizeBody(input: SummarizeInput): Record<string, unknown> {
  return {
    systemPrompt: input.preset.systemPrompt,
    materialId: input.materialId,
    chunks: input.chunks,
  }
}

export function toStatus(
  materialId: string,
  live: PipelineStatus | undefined,
  manifest: ManifestView | undefined,
  aiAvailable: boolean,
  recordedError?: string,
): PreprocessStatus {
  const readable = manifest?.readError === undefined ? manifest : undefined
  const stages = PIPELINE_STAGES.map(stage => {
    const row = readable?.stages[stage]
    const progress = row?.progress
    const warning = row?.warning
    return {
      stage,
      status: stageStatus(stage, row, live),
      ...(progress === undefined ? {} : { progress }),
      ...(warning === undefined ? {} : { warning }),
    }
  })
  const chunkRows = readable?.chunks ?? []
  const chunks = chunkRows.length === 0
    ? undefined
    : {
        done: chunkRows.filter(row => row.status === 'done').length,
        failed: chunkRows.filter(row => row.status === 'failed').length,
        total: chunkRows.length,
      }
  const readError = manifest?.readError
  const phase = live === undefined && (readError !== undefined || (recordedError !== undefined && recordedError !== ''))
    ? 'failed'
    : phaseOf(live, readable)
  const stage = live?.stage ?? currentStage(readable)
  const error = live?.lastError ?? (readError === 'corrupt'
    ? '预处理记录已损坏，点‘重新处理’会清空旧结果后重来'
    : readError === 'unsupported'
      ? '预处理记录由更新版本的工作台写入，请升级后再处理'
      : recordedError !== undefined && recordedError !== '' && live === undefined
        ? recordedError
        : failedError(readable))
  const startedAt = readable === undefined ? undefined : firstStarted(readable)
  const run = runOf(live, readable)
  const finishedAt = phase === 'done' || phase === 'failed' || phase === 'cancelled' ? readable?.updatedAt : undefined
  return {
    materialId,
    phase,
    ...(stage === undefined ? {} : { stage }),
    stages,
    ...(live?.currentChunk === undefined ? {} : { currentChunk: live.currentChunk }),
    ...(chunks === undefined ? {} : { chunks }),
    ...(error === undefined || phase === 'done' ? {} : { error: describePreprocessError(error) }),
    ...(error === undefined || phase === 'done' ? {} : { errorDetail: error }),
    ...(live?.waitingForExternalCall === true ? { waitingForInFlightRequest: true } : {}),
    retryable: readError === 'unsupported' ? false : phase === 'failed' || phase === 'interrupted',
    aiAvailable,
    ...(startedAt === undefined ? {} : { startedAt }),
    ...(run.runId === undefined ? {} : { runId: run.runId }),
    ...(run.runStartedAt === undefined ? {} : { runStartedAt: run.runStartedAt }),
    ...(finishedAt === undefined ? {} : { finishedAt }),
  }
}

/** Chinese text for the card. The original stays in `errorDetail`. */
export function describePreprocessError(error: string): string {
  if (/timed out/i.test(error) && /ffmpeg|截帧|frame/i.test(error)) {
    return '截取视频画面超时（电脑较忙时会发生），已完成的部分会保留，可以点‘重试失败的部分’'
  }
  if (/ffprobe is not installed|ffmpeg is not installed|ffmpeg.*not on PATH|ENOENT/i.test(error)) {
    return '找不到 ffmpeg，请先安装 ffmpeg 并加入 PATH'
  }
  if (/upstream fetch failed|Connection error|ECONNREFUSED/i.test(error)) {
    return 'AI 服务暂时连不上，已完成的段落会保留，稍后点‘重试失败的部分’'
  }
  if (/401|403|unauthorized|forbidden/i.test(error)) {
    return 'AI 接口的密钥无效或没有权限，请到设置里检查'
  }
  return `预处理失败：${error}`
}

function stageStatus(stage: PipelineStage, row: StageState | undefined, live: PipelineStatus | undefined): PreprocessStatus['stages'][number]['status'] {
  if (live !== undefined && live.stage === stage && (live.phase === 'running' || live.phase === 'queued' || live.phase === 'pausing')) return 'running'
  return row?.status ?? 'pending'
}

function eventStatus(event: PipelineEvent): PipelineStatus {
  const phase =
    event.type === 'done'
      ? 'done'
      : event.type === 'failed'
        ? 'failed'
        : event.type === 'cancelled'
          ? 'cancelled'
          : event.type === 'paused'
            ? 'paused'
            : event.type === 'pausing'
              ? 'pausing'
              : event.type === 'interrupted'
                ? 'interrupted'
                : 'running'
  return {
    materialId: event.materialId,
    phase,
    ...(event.stage === undefined ? {} : { stage: event.stage }),
    ...(event.progress === undefined ? {} : { progress: event.progress }),
    ...(event.chunk === undefined ? {} : { currentChunk: event.chunk }),
    ...(event.error === undefined ? {} : { lastError: event.error }),
    ...(event.waitingForExternalCall === true ? { waitingForExternalCall: true } : {}),
    ...(event.runId === undefined || event.runId === '' ? {} : { runId: event.runId }),
  }
}

/** Live run id while a job is queued or running; otherwise the stage that started last. */
function runOf(live: PipelineStatus | undefined, manifest: MaterialManifest | undefined): { runId?: string; runStartedAt?: string } {
  const liveId = live !== undefined && (live.phase === 'running' || live.phase === 'queued') ? live.runId : undefined
  if (manifest === undefined) return liveId === undefined || liveId === '' ? {} : { runId: liveId }
  let latest: { runId?: string; startedAt?: string } | undefined
  for (const stage of PIPELINE_STAGES) {
    const row = manifest.stages[stage]
    if (row?.startedAt === undefined) continue
    if (latest?.startedAt === undefined || row.startedAt >= latest.startedAt) latest = { runId: row.runId, startedAt: row.startedAt }
  }
  const runId = liveId !== undefined && liveId !== '' ? liveId : latest?.runId
  const same = runId !== undefined && runId !== '' ? runId : undefined
  const times = PIPELINE_STAGES.map(stage => manifest.stages[stage])
    .filter(row => row?.startedAt !== undefined && (same === undefined ? row?.runId === latest?.runId : row?.runId === same))
    .map(row => row?.startedAt)
    .filter((value): value is string => value !== undefined)
    .sort()
  return {
    ...(same === undefined ? {} : { runId: same }),
    ...(times[0] === undefined ? {} : { runStartedAt: times[0] }),
  }
}

function phaseOf(live: PipelineStatus | undefined, manifest: ManifestView | undefined): PreprocessStatus['phase'] {
  if (live !== undefined) return live.phase
  if (manifest === undefined || manifest.readError !== undefined) return 'idle'
  const rows = PIPELINE_STAGES.map(stage => manifest.stages[stage]).filter(row => row !== undefined)
  if (rows.length === 0) return 'idle'
  const running = PIPELINE_STAGES.find(stage => manifest.stages[stage]?.status === 'running')
  if (running !== undefined) {
    const beat = manifest.stages[running]?.heartbeatAt
    const fresh = beat !== undefined && Date.now() - Date.parse(beat) <= 2 * HEARTBEAT_MS
    return fresh ? 'running' : 'interrupted'
  }
  if (PIPELINE_STAGES.some(stage => manifest.stages[stage]?.status === 'failed')) return 'failed'
  if (PIPELINE_STAGES.some(stage => manifest.stages[stage]?.status === 'cancelled')) return 'cancelled'
  const settled = PIPELINE_STAGES.every(stage => {
    const status = manifest.stages[stage]?.status
    return status === 'done' || status === 'skipped'
  })
  if (settled && rows.some(row => row?.status === 'done')) return 'done'
  if (rows.every(row => row?.status === 'pending')) return 'idle'
  return 'idle'
}

function currentStage(manifest: ManifestView | undefined): PipelineStage | undefined {
  if (manifest === undefined || manifest.readError !== undefined) return undefined
  return PIPELINE_STAGES.find(stage => {
    const status = manifest.stages[stage]?.status
    return status === 'running' || status === 'failed' || status === 'cancelled'
  })
}

function failedError(manifest: ManifestView | undefined): string | undefined {
  if (manifest === undefined || manifest.readError !== undefined) return undefined
  for (const stage of PIPELINE_STAGES) {
    const row = manifest.stages[stage]
    if (row?.status === 'failed' && row.error !== undefined && row.error !== '') return row.error
  }
  return undefined
}

function firstStarted(manifest: MaterialManifest): string | undefined {
  const times = PIPELINE_STAGES.map(stage => manifest.stages[stage]?.startedAt).filter((value): value is string => value !== undefined)
  return times.sort()[0]
}

type ManifestView = MaterialManifest & { readError?: 'corrupt' | 'unsupported' }

/** Missing manifests are absent. A corrupt or newer-version file is returned with `readError` so status can say so. */
async function readManifest(materials: MaterialStore, materialId: string): Promise<ManifestView | undefined> {
  try {
    return await materials.readManifest(materialId)
  } catch (error) {
    if (error instanceof MaterialStoreError && (error.code === 'not_found' || error.code === 'not_ready')) return undefined
    if (error instanceof MaterialStoreError && (error.code === 'corrupt' || error.code === 'unsupported')) {
      return { readError: error.code } as ManifestView
    }
    throw error
  }
}

async function readMaybe<T>(pending: Promise<T>): Promise<T | undefined> {
  try {
    return await pending
  } catch (error) {
    if (error instanceof MaterialStoreError && (error.code === 'not_found' || error.code === 'not_ready' || error.code === 'corrupt')) return undefined
    throw error
  }
}

export type { Transcript }
