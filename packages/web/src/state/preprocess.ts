import { PIPELINE_STAGES } from '@folio/shared'
import type { PipelineStage } from '@folio/shared'
import type {
  PreprocessBatchView,
  PreprocessQueueItemState,
  PreprocessQueueItemView,
  PreprocessQueueSnapshot,
  PreprocessStatus,
} from '../gateway/preprocess.ts'
import type { MessageKey } from '../i18n/index.ts'
import { t } from '../i18n/index.ts'

export type {
  PreprocessBatchView,
  PreprocessQueueItemState,
  PreprocessQueueItemView,
  PreprocessQueueSnapshot,
  PreprocessStatus,
}

const TERMINAL = new Set<PreprocessStatus['phase']>(['done', 'failed', 'cancelled'])

function runStamp(status: PreprocessStatus): number {
  if (status.startedAt === undefined) return Number.NEGATIVE_INFINITY
  const time = Date.parse(status.startedAt)
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
}

/** How far a non-terminal row has got: finished stages, then the current stage, then its fraction. */
function progressRank(status: PreprocessStatus): number {
  const byStage = new Map(status.stages.map(stage => [stage.stage, stage]))
  let finished = 0
  for (const stage of PIPELINE_STAGES) {
    const state = byStage.get(stage)?.status
    if (state === 'done' || state === 'skipped') finished += 1
  }
  const index = status.stage === undefined ? -1 : PIPELINE_STAGES.indexOf(status.stage)
  const current = status.stage === undefined ? undefined : byStage.get(status.stage)
  const progress = current?.progress
  const fraction = progress === undefined || progress.total <= 0 ? 0 : Math.min(1, progress.done / progress.total)
  return finished * (PIPELINE_STAGES.length + 1) + Math.max(0, index) + fraction
}

/** Order of two runs. Missing stamps do not count as newer. */
function runOrder(status: PreprocessStatus): number {
  const stamp = status.runStartedAt ?? status.startedAt
  if (stamp === undefined) return Number.NEGATIVE_INFINITY
  const time = Date.parse(stamp)
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
}

/** True when two rows of one run put `local` strictly ahead of `incoming`. */
function aheadInRun(local: PreprocessStatus, incoming: PreprocessStatus): boolean {
  const localDone = TERMINAL.has(local.phase)
  const incomingDone = TERMINAL.has(incoming.phase)
  if (localDone !== incomingDone) return localDone
  if (localDone) return false
  return progressRank(local) > progressRank(incoming)
}

/**
 * True when `local` is strictly ahead of a snapshot row for the same material.
 * Different `runId`s compare `runStartedAt` (then `startedAt`). A missing `runId` is an old server:
 * compare `startedAt`, and a missing stamp loses so a snapshot can replace a stale local row.
 */
export function isNewerStatus(local: PreprocessStatus, incoming: PreprocessStatus): boolean {
  const localId = local.runId
  const incomingId = incoming.runId
  if (localId !== undefined && localId !== '' && incomingId !== undefined && incomingId !== '') {
    if (localId !== incomingId) return runOrder(local) > runOrder(incoming)
    return aheadInRun(local, incoming)
  }
  if (local.startedAt === undefined || incoming.startedAt === undefined) return false
  const localRun = runStamp(local)
  const incomingRun = runStamp(incoming)
  if (localRun !== incomingRun) return localRun > incomingRun
  return aheadInRun(local, incoming)
}

/** Key for the one-shot "preprocessing finished" toast. A new `runId` toasts again. */
export function doneToastKey(materialId: string, status: PreprocessStatus, workspaceId = ''): string {
  const base = `${materialId}\u0000${status.runId ?? status.startedAt ?? ''}`
  return workspaceId === '' ? base : `${workspaceId}\u0000${base}`
}

export function createRunNotifications() {
  const seenDone = new Set<string>()
  const importedRuns = new Set<string>()
  const pendingImportStarts = new Set<string>()
  const doneNotifiedRuns = new Set<string>()

  function beginImportStart(workspaceId: string, materialId: string): void {
    pendingImportStarts.add(`${workspaceId}\u0000${materialId}`)
  }

  function endImportStart(workspaceId: string, materialId: string): void {
    pendingImportStarts.delete(`${workspaceId}\u0000${materialId}`)
  }

  function consumePendingImport(workspaceId: string, materialId: string): boolean {
    const key = `${workspaceId}\u0000${materialId}`
    if (!pendingImportStarts.has(key)) return false
    pendingImportStarts.delete(key)
    return true
  }

  function markImportedRun(workspaceId: string, materialId: string, runId: string | undefined): void {
    if (runId === undefined || runId === '') return
    importedRuns.add(`${workspaceId}\u0000${materialId}\u0000${runId}`)
  }

  function consumeImportedRun(workspaceId: string, materialId: string, runId: string | undefined): boolean {
    if (runId === undefined || runId === '') return false
    const key = `${workspaceId}\u0000${materialId}\u0000${runId}`
    if (!importedRuns.has(key)) return false
    importedRuns.delete(key)
    return true
  }

  function markDoneNotified(workspaceId: string, materialId: string, runId: string | undefined): void {
    if (runId === undefined || runId === '') return
    doneNotifiedRuns.add(`${workspaceId}\u0000${materialId}\u0000${runId}`)
  }

  function hasDoneNotified(workspaceId: string, materialId: string, runId: string | undefined): boolean {
    if (runId === undefined || runId === '') return false
    return doneNotifiedRuns.has(`${workspaceId}\u0000${materialId}\u0000${runId}`)
  }

  return { seenDone, beginImportStart, endImportStart, consumePendingImport, markImportedRun, consumeImportedRun, markDoneNotified, hasDoneNotified }
}

/** Snapshot rows replace local ones unless the local row is from a newer run or further along. */
export function mergeSnapshot(current: ReadonlyMap<string, PreprocessStatus>, next: readonly PreprocessStatus[]): Map<string, PreprocessStatus> {
  const merged = new Map<string, PreprocessStatus>()
  for (const status of next) {
    const local = current.get(status.materialId)
    merged.set(status.materialId, local !== undefined && isNewerStatus(local, status) ? local : status)
  }
  return merged
}

const STAGE_WEIGHT: Record<PipelineStage, number> = {
  probe: 2,
  subtitles: 10,
  frames: 10,
  chunks: 3,
  understanding: 60,
  summary: 10,
  index: 5,
}

export function overallPercent(status: PreprocessStatus): number {
  const stages = status.stages
  if (stages.length === 0) return status.phase === 'done' ? 100 : 0
  let totalWeight = 0
  let completedWeight = 0
  for (const stage of stages) {
    const weight = STAGE_WEIGHT[stage.stage] ?? 1
    totalWeight += weight
    if (stage.status === 'done' || stage.status === 'skipped') completedWeight += weight
    else if (stage.status === 'running' && stage.progress !== undefined && stage.progress.total > 0) {
      completedWeight += weight * Math.min(1, stage.progress.done / stage.progress.total)
    }
  }
  if (totalWeight <= 0) return 0
  return Math.round((completedWeight / totalWeight) * 100)
}

const PHASE_BADGE: Record<PreprocessStatus['phase'], MessageKey> = {
  idle: 'preprocess.phase.idle',
  queued: 'preprocess.phase.queued',
  running: 'preprocess.phase.running',
  pausing: 'preprocess.phase.pausing',
  paused: 'preprocess.phase.paused',
  done: 'preprocess.phase.done',
  failed: 'preprocess.phase.failed',
  cancelled: 'preprocess.phase.cancelled',
  interrupted: 'preprocess.phase.interrupted',
}

/** Short label for the library badge. */
export function phaseBadge(status: PreprocessStatus | undefined): string {
  if (status === undefined || status.phase === 'idle') return t('preprocess.phase.idle')
  if (status.phase === 'queued') return t('preprocess.phase.queued')
  if (status.phase === 'pausing') return t('preprocess.phase.pausing')
  if (status.phase === 'paused') return t('preprocess.phase.paused')
  if (status.phase === 'running') return t('preprocess.phase.running', { n: overallPercent(status) })
  return t(PHASE_BADGE[status.phase])
}

export type PreprocessAction = 'start' | 'continue' | 'cancel' | 'retry-failed' | 'restart' | 'none'

/** Which primary button a phase shows. */
export function primaryAction(status: PreprocessStatus | undefined): PreprocessAction {
  const phase = status?.phase ?? 'idle'
  switch (phase) {
    case 'idle':
    case 'cancelled':
      return 'start'
    case 'interrupted':
    case 'paused':
      return 'continue'
    case 'failed':
      return 'retry-failed'
    case 'done':
      return 'restart'
    case 'running':
    case 'queued':
    case 'pausing':
      return 'cancel'
    default:
      return 'none'
  }
}

const STAGE_LABEL: Record<PipelineStage, MessageKey> = {
  probe: 'preprocess.stage.probe',
  subtitles: 'preprocess.stage.subtitles',
  frames: 'preprocess.stage.frames',
  chunks: 'preprocess.stage.chunks',
  understanding: 'preprocess.stage.understanding',
  summary: 'preprocess.stage.summary',
  index: 'preprocess.stage.index',
}

export function stageLabel(stage: PipelineStage): string {
  return t(STAGE_LABEL[stage])
}

const STAGE_STATUS_KEY: Record<PreprocessStatus['stages'][number]['status'], MessageKey> = {
  pending: 'preprocess.step.pending',
  running: 'preprocess.step.running',
  done: 'preprocess.step.done',
  failed: 'preprocess.step.failed',
  skipped: 'preprocess.step.skipped',
  cancelled: 'preprocess.step.cancelled',
}

export function stageStatusLabel(status: PreprocessStatus['stages'][number]['status']): string {
  return t(STAGE_STATUS_KEY[status])
}

/** Elapsed time between two ISO timestamps, or until `now`. */
export function formatElapsed(startedAt: string | undefined, finishedAt: string | undefined, now = Date.now()): string {
  if (startedAt === undefined) return ''
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start)) return ''
  const end = finishedAt === undefined ? now : Date.parse(finishedAt)
  const ms = Math.max(0, (Number.isFinite(end) ? end : now) - start)
  const total = Math.floor(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (n: number): string => String(n).padStart(2, '0')
  if (hours > 0) return t('preprocess.elapsed.hms', { h: hours, m: pad(minutes), s: pad(seconds) })
  return t('preprocess.elapsed.ms', { m: minutes, s: pad(seconds) })
}

/** The seven pipeline stages, filled with `pending` when the server omitted one. */
export function stagesOf(status: PreprocessStatus | undefined): PreprocessStatus['stages'] {
  const byStage = new Map((status?.stages ?? []).map(stage => [stage.stage, stage]))
  return PIPELINE_STAGES.map(stage => byStage.get(stage) ?? { stage, status: 'pending' as const })
}

export const ACTIVE_QUEUE_ITEM_STATES: ReadonlySet<PreprocessQueueItemState> = new Set([
  'queued',
  'running',
  'pausing',
  'paused',
  'interrupted',
])

export const TERMINAL_QUEUE_ITEM_STATES: ReadonlySet<PreprocessQueueItemState> = new Set([
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
])

export function isConfirmableQueueItem(item: Pick<PreprocessQueueItemView, 'state' | 'needsConfirmation'>): boolean {
  return item.needsConfirmation === true && ACTIVE_QUEUE_ITEM_STATES.has(item.state)
}

export function queueFailureKey(item: Pick<PreprocessQueueItemView, 'id' | 'attempt'>): string {
  return `${item.id}:${item.attempt}`
}

export interface BatchProgressSummary {
  batch: PreprocessBatchView
  items: PreprocessQueueItemView[]
  total: number
  finished: number
  succeeded: number
  failed: number
  cancelled: number
  skipped: number
  remaining: number
  paused: number
  interrupted: number
  needsConfirm: number
  runningItem?: PreprocessQueueItemView
}

export interface QueueSummary {
  activeItem?: PreprocessQueueItemView
  queuedItems: PreprocessQueueItemView[]
  pausedItems: PreprocessQueueItemView[]
  interruptedItems: PreprocessQueueItemView[]
  needsConfirmItems: PreprocessQueueItemView[]
  failedItems: PreprocessQueueItemView[]
  finishedItems: PreprocessQueueItemView[]
  unreadFailedCount: number
  totalRemaining: number
  hasActiveOrPaused: boolean
  hasRecoveryOrError: boolean
  shouldShowTopbarEntry: boolean
  headlineBatch?: BatchProgressSummary
  batchSummaries: BatchProgressSummary[]
}

export function summarizeQueue(
  queue: PreprocessQueueSnapshot | null,
  acknowledgedFailedKeys: ReadonlySet<string> = new Set(),
): QueueSummary {
  if (queue === null) {
    return {
      queuedItems: [],
      pausedItems: [],
      interruptedItems: [],
      needsConfirmItems: [],
      failedItems: [],
      finishedItems: [],
      unreadFailedCount: 0,
      totalRemaining: 0,
      hasActiveOrPaused: false,
      hasRecoveryOrError: false,
      shouldShowTopbarEntry: false,
      batchSummaries: [],
    }
  }
  const items = queue.items
  const activeItem = items.find(i => i.state === 'running' || i.state === 'pausing')
  const queuedItems = items.filter(i => i.state === 'queued')
  const pausedItems = items.filter(i => i.state === 'paused')
  const interruptedItems = items.filter(i => i.state === 'interrupted')
  const needsConfirmItems = items.filter(isConfirmableQueueItem)
  const failedItems = items.filter(i => i.state === 'failed')
  const finishedItems = items.filter(i => i.state === 'succeeded' || i.state === 'skipped' || i.state === 'cancelled')
  const unreadFailedCount = failedItems.filter(i => !acknowledgedFailedKeys.has(queueFailureKey(i))).length

  const byBatch = new Map<string, PreprocessQueueItemView[]>()
  for (const item of items) {
    const list = byBatch.get(item.batchId)
    if (list === undefined) byBatch.set(item.batchId, [item])
    else list.push(item)
  }

  const batchSummaries: BatchProgressSummary[] = [...queue.batches]
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(batch => {
      const bItems = (byBatch.get(batch.id) ?? []).slice().sort((a, b) => a.order - b.order)
      const succeeded = bItems.filter(i => i.state === 'succeeded').length + (batch.clearedSucceeded ?? 0)
      const failed = bItems.filter(i => i.state === 'failed').length + (batch.clearedFailed ?? 0)
      const cancelled = bItems.filter(i => i.state === 'cancelled').length + (batch.clearedCancelled ?? 0)
      const skipped = bItems.filter(i => i.state === 'skipped').length + (batch.clearedSkipped ?? 0)
      const paused = bItems.filter(i => i.state === 'paused').length
      const interrupted = bItems.filter(i => i.state === 'interrupted').length
      const needsConfirm = bItems.filter(isConfirmableQueueItem).length
      const finished = succeeded + failed + cancelled + skipped
      const remaining = bItems.filter(i => ACTIVE_QUEUE_ITEM_STATES.has(i.state)).length
      const total = Math.max(batch.acceptedCount, finished + remaining)
      const runningItem = bItems.find(i => i.state === 'running' || i.state === 'pausing')
      return {
        batch,
        items: bItems,
        total,
        finished,
        succeeded,
        failed,
        cancelled,
        skipped,
        remaining,
        paused,
        interrupted,
        needsConfirm,
        ...(runningItem === undefined ? {} : { runningItem }),
      }
    })

  const headlineBatch =
    (activeItem !== undefined ? batchSummaries.find(b => b.batch.id === activeItem.batchId) : undefined)
    ?? batchSummaries.find(b => b.remaining > 0)
    ?? batchSummaries.find(b => b.failed > 0)
    ?? batchSummaries[0]

  const totalRemaining = (activeItem ? 1 : 0) + queuedItems.length + pausedItems.length + interruptedItems.length
  const hasActiveOrPaused = totalRemaining > 0 || queue.mode === 'pausing'
  const hasRecoveryOrError =
    queue.mode === 'recovery-required'
    || queue.corruptBackupPath !== undefined
    || queue.unsupportedVersion !== undefined
    || queue.persistenceError !== undefined
    || needsConfirmItems.length > 0
  const shouldShowTopbarEntry = hasActiveOrPaused || hasRecoveryOrError || unreadFailedCount > 0

  return {
    ...(activeItem === undefined ? {} : { activeItem }),
    queuedItems,
    pausedItems,
    interruptedItems,
    needsConfirmItems,
    failedItems,
    finishedItems,
    unreadFailedCount,
    totalRemaining,
    hasActiveOrPaused,
    hasRecoveryOrError,
    shouldShowTopbarEntry,
    ...(headlineBatch === undefined ? {} : { headlineBatch }),
    batchSummaries,
  }
}

const HIDE_TOPBAR_PREFIX = 'folio:hide-tasks-topbar:'

/** Per-workspace, per-window preference for hiding the TitleBar tasks shortcut. */
export function readHideTopbarTasks(workspaceId: string | null): boolean {
  if (workspaceId === null || typeof window === 'undefined') return false
  try {
    return window.sessionStorage.getItem(`${HIDE_TOPBAR_PREFIX}${workspaceId}`) === '1'
  } catch {
    return false
  }
}

export function writeHideTopbarTasks(workspaceId: string | null, hidden: boolean): void {
  if (workspaceId === null || typeof window === 'undefined') return
  try {
    const key = `${HIDE_TOPBAR_PREFIX}${workspaceId}`
    if (hidden) window.sessionStorage.setItem(key, '1')
    else window.sessionStorage.removeItem(key)
  } catch {
    // Ignore storage errors in restricted environments.
  }
}
