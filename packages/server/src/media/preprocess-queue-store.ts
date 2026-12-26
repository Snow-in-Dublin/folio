import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { PIPELINE_STAGES } from '@folio/shared'
import type { ExternalCallKind, ExternalCallOperation } from '@folio/pipeline'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { errnoOf } from '../fs/errno.ts'
import { userConfigDir } from '../settings/settings-store.ts'
import type {
  PreprocessBatchReceiptItem,
  PreprocessBatchView,
  PreprocessConfirmationKind,
  PreprocessConfirmationTarget,
  PreprocessQueueItemView,
  PreprocessQueueMode,
  PreprocessQueueSnapshot,
} from '../gateway.ts'

export const PREPROCESS_QUEUES_DIR = 'preprocess-queues'
export const PREPROCESS_QUEUE_DISK_VERSION = 2

const MAX_FINISHED_BATCHES = 50
const MAX_FINISHED_ITEMS = 500
const MAX_CONTROL_RECEIPTS = 100
const MAX_CREATE_RECEIPTS = 100
const MAX_ERROR_CHARS = 300

const OWNER_STALE_MS = 15_000
const OWNER_HEARTBEAT_MS = 2_000
const UNPARSEABLE_GRACE_MS = 5_000
const FUTURE_TOLERANCE_MS = 1_000

export function preprocessQueuesDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  return path.join(userConfigDir(env, platform), PREPROCESS_QUEUES_DIR)
}

function assertWorkspaceId(id: string): string {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`invalid workspaceId: ${id}`)
  return id
}

const pipelineStageSchema = z.enum(PIPELINE_STAGES)

const externalCallKindSchema = z.enum(['transcribe', 'subtitle-correction', 'chunk-understanding', 'summarize'])

const externalCallOperationSchema = z.object({
  opId: z.string().min(1).max(128),
  itemId: z.string().min(1).max(128).optional(),
  kind: externalCallKindSchema,
  stage: pipelineStageSchema,
  chunk: z.number().int().nonnegative().optional(),
  inputVersion: z.string().max(128).optional(),
  configSignature: z.string().max(128).optional(),
  startedAt: z.number().int().nonnegative().optional(),
})

const confirmationKindSchema = z.enum([
  'unknown_external_call',
  'transcript_conflict',
  'read_error',
  'checkpoint_missing',
  'checkpoint_corrupt',
  'checkpoint_unreadable',
  'checkpoint_archive_failed',
  'asr_config_changed',
  'legacy_migration_authorization',
])

const confirmationTargetSchema = z.object({
  transcriptRevision: z.string().max(128).optional(),
  asrConfigSignature: z.string().max(128).optional(),
  checkpointOpId: z.string().max(128).optional(),
})

const receiptItemSchema = z.object({
  materialId: z.string().min(1).max(64),
  title: z.string().max(512).optional(),
  path: z.string().max(4096).optional(),
  disposition: z.enum(['accepted', 'skipped', 'rejected']),
  itemId: z.string().max(128).optional(),
  existingItemId: z.string().max(128).optional(),
  existingBatchId: z.string().max(128).optional(),
  reasonCode: z
    .enum([
      'already_done',
      'already_in_queue',
      'duplicate_in_request',
      'not_found',
      'not_video',
      'missing_source',
      'stale_source',
      'corrupt_manifest',
      'unsupported_manifest',
      'manual_transcript_conflict',
      'transcript_conflict',
      'read_error',
      'untrusted',
      'invalid',
    ])
    .optional(),
  reason: z.string().max(MAX_ERROR_CHARS).optional(),
})

export const persistedBatchSchema = z.looseObject({
  id: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  requestDigest: z.string().min(1).max(128),
  title: z.string().max(120),
  source: z.enum(['batch', 'single', 'import']),
  createdAt: z.number().int().nonnegative(),
  presetId: z.string().min(1).max(128),
  presetRevision: z.string().min(1).max(128),
  correctSubtitles: z.boolean(),
  mode: z.enum(['continue', 'retry-failed', 'restart']),
  acceptedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  clearedSucceeded: z.number().int().nonnegative().optional(),
  clearedFailed: z.number().int().nonnegative().optional(),
  clearedCancelled: z.number().int().nonnegative().optional(),
  clearedSkipped: z.number().int().nonnegative().optional(),
  receipts: z.array(receiptItemSchema),
})

export const persistedQueueItemSchema = z.looseObject({
  id: z.string().min(1).max(128),
  batchId: z.string().min(1).max(128),
  materialId: z.string().min(1).max(64),
  title: z.string().max(512),
  path: z.string().max(4096),
  order: z.number().int().nonnegative(),
  state: z.enum(['queued', 'running', 'pausing', 'paused', 'interrupted', 'succeeded', 'failed', 'cancelled', 'skipped']),
  userPaused: z.boolean(),
  attempt: z.number().int().positive(),
  runId: z.string().max(128).optional(),
  mode: z.enum(['continue', 'retry-failed', 'restart']),
  /** Legacy v1 field retained only for migration inspection; v2 relies on `manifest.execution`. */
  restartApplied: z.boolean().optional(),
  sourceFingerprint: z.string().max(256),
  /** Frozen transcript revision accepted when user confirmed this item. */
  acceptedTranscriptRevision: z.string().max(128).optional(),
  /** Transcript revision produced by this item's own `publishTranscript` call. */
  publishedTranscriptRevision: z.string().max(128).optional(),
  /** Non-secret ASR model/language signature captured at admission or confirmation. */
  asrConfigSignature: z.string().max(128).optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  dispatchedAt: z.number().int().nonnegative().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  finishedAt: z.number().int().nonnegative().optional(),
  stage: pipelineStageSchema.optional(),
  errorCode: z.string().max(64).optional(),
  error: z.string().max(MAX_ERROR_CHARS).optional(),
  needsConfirmation: z.boolean().optional(),
  confirmationKind: confirmationKindSchema.optional(),
  confirmationReason: z.string().max(MAX_ERROR_CHARS).optional(),
  confirmationTarget: confirmationTargetSchema.optional(),
  confirmedReRunAsr: z.boolean().optional(),
  confirmedAsrConfigSignature: z.string().max(128).optional(),
  skipReason: z.string().max(MAX_ERROR_CHARS).optional(),
  /** Structured logical operation identity of the currently in-flight external AI/ASR call. */
  inFlightCall: externalCallOperationSchema.optional(),
  /** Compatibility mirror of `inFlightCall?.kind`. */
  inFlightExternalCall: externalCallKindSchema.optional(),
  /** Set during v1 -> v2 migration when an active overwrite/restart lacks v2 authorization or manifest evidence. */
  legacyMigrationNeedsConfirm: z.boolean().optional(),
  legacyRestartApplied: z.boolean().optional(),
})

const controlReceiptSchema = z.object({
  requestId: z.string().min(1).max(128),
  digest: z.string().min(1).max(128),
  revision: z.number().int().nonnegative(),
  affectedItemIds: z.array(z.string().max(128)),
  at: z.number().int().nonnegative(),
})

const createReceiptSchema = z.object({
  requestId: z.string().min(1).max(128),
  requestDigest: z.string().min(1).max(128),
  batchId: z.string().min(1).max(128).optional(),
  revision: z.number().int().nonnegative(),
  acceptedCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  rejectedCount: z.number().int().nonnegative(),
  receipts: z.array(receiptItemSchema),
  at: z.number().int().nonnegative(),
})

const queueStateBaseShape = {
  workspaceId: z.string().regex(/^[0-9a-f]{64}$/),
  revision: z.number().int().nonnegative(),
  mode: z.enum(['running', 'pausing', 'paused', 'recovery-required']),
  pauseReason: z.string().max(64).optional(),
  pauseDetail: z.string().max(MAX_ERROR_CHARS).optional(),
  preferredNextItemId: z.string().max(128).optional(),
  nextOrder: z.number().int().nonnegative().default(1),
  batches: z.array(persistedBatchSchema),
  items: z.array(persistedQueueItemSchema),
  controlReceipts: z.array(controlReceiptSchema).default([]),
  createReceipts: z.array(createReceiptSchema).default([]),
}

export const persistedQueueStateV1Schema = z.looseObject({
  version: z.literal(1),
  ...queueStateBaseShape,
})

export const persistedQueueStateSchema = z.looseObject({
  version: z.literal(PREPROCESS_QUEUE_DISK_VERSION),
  ...queueStateBaseShape,
  /** Explicit user pause intent persisted independently of transient faults (persist/auth/quota/config). */
  userPaused: z.boolean().default(false),
  userPauseReason: z.enum(['user', 'workspace_switch']).optional(),
  migratedFromVersion: z.number().int().positive().optional(),
  migrationBackupPath: z.string().max(4096).optional(),
})

export type PersistedBatch = z.infer<typeof persistedBatchSchema>
export type PersistedQueueItem = z.infer<typeof persistedQueueItemSchema>
export type PersistedControlReceipt = z.infer<typeof controlReceiptSchema>
export type PersistedCreateReceipt = z.infer<typeof createReceiptSchema>
export type PersistedQueueStateV1 = z.infer<typeof persistedQueueStateV1Schema>
export type PersistedQueueState = z.infer<typeof persistedQueueStateSchema>

export const ACTIVE_ITEM_STATES = new Set<PersistedQueueItem['state']>(['queued', 'running', 'pausing', 'paused', 'interrupted'])
export const TERMINAL_ITEM_STATES = new Set<PersistedQueueItem['state']>(['succeeded', 'failed', 'cancelled', 'skipped'])

export function emptyPersistedQueue(workspaceId: string): PersistedQueueState {
  return {
    version: PREPROCESS_QUEUE_DISK_VERSION,
    workspaceId: assertWorkspaceId(workspaceId),
    revision: 0,
    mode: 'running',
    userPaused: false,
    nextOrder: 1,
    batches: [],
    items: [],
    controlReceipts: [],
    createReceipts: [],
  }
}

function stageForCallKind(kind: ExternalCallKind): 'subtitles' | 'understanding' | 'summary' {
  if (kind === 'transcribe' || kind === 'subtitle-correction') return 'subtitles'
  if (kind === 'chunk-understanding') return 'understanding'
  return 'summary'
}

/**
 * Pure in-memory conversion from v1 disk queue format to v2.
 * Preserves receipts, order, pause intent, cleared counts, and in-flight calls.
 * Flags active v1 overwrite/restart items lacking v2 transcript authorization or execution evidence.
 */
export function migrateV1ToV2(v1: PersistedQueueStateV1): PersistedQueueState {
  const batchById = new Map(v1.batches.map(b => [b.id, b]))
  const userPaused =
    (v1.mode === 'paused' || v1.mode === 'pausing')
    && (v1.pauseReason === 'user' || v1.pauseReason === 'workspace_switch')
  const userPauseReason = userPaused
    ? (v1.pauseReason as 'user' | 'workspace_switch')
    : undefined

  const items: PersistedQueueItem[] = v1.items.map(raw => {
    const item: PersistedQueueItem = structuredClone(raw)
    if (item.inFlightCall === undefined && item.inFlightExternalCall !== undefined) {
      item.inFlightCall = {
        opId: `legacy-${item.id}-${item.attempt}-${item.inFlightExternalCall}`,
        itemId: item.id,
        kind: item.inFlightExternalCall,
        stage: stageForCallKind(item.inFlightExternalCall),
      }
    } else if (item.inFlightCall !== undefined && item.inFlightExternalCall === undefined) {
      item.inFlightExternalCall = item.inFlightCall.kind
    }

    if (ACTIVE_ITEM_STATES.has(item.state)) {
      const batch = batchById.get(item.batchId)
      const isLegacyRestart = item.mode === 'restart'
      const isLegacySubRewrite = batch?.correctSubtitles === true
      if ((isLegacyRestart || isLegacySubRewrite) && item.acceptedTranscriptRevision === undefined) {
        item.legacyMigrationNeedsConfirm = true
        if (item.restartApplied === true) {
          item.legacyRestartApplied = true
        }
      }
    }
    return item
  })

  return {
    ...v1,
    version: PREPROCESS_QUEUE_DISK_VERSION,
    userPaused,
    ...(userPauseReason === undefined ? {} : { userPauseReason }),
    migratedFromVersion: 1,
    items,
  }
}

export function sanitizeQueueText(text: string | undefined): string | undefined {
  if (text === undefined || text === '') return undefined
  // Never persist bearer tokens, Authorization headers, or raw multiline payloads.
  const cleaned = text
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer [redacted]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|api[_-]?key\s*[:=]\s*\S+)/gi, '[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return cleaned.slice(0, MAX_ERROR_CHARS)
}

export function trimPersistedQueue(state: PersistedQueueState): PersistedQueueState {
  const activeItems = state.items.filter(item => ACTIVE_ITEM_STATES.has(item.state))
  const finishedItems = state.items.filter(item => !ACTIVE_ITEM_STATES.has(item.state))
  const droppedCount = Math.max(0, finishedItems.length - MAX_FINISHED_ITEMS)
  const droppedFinishedItems = droppedCount > 0 ? finishedItems.slice(0, droppedCount) : []
  const keptFinishedItems = droppedCount > 0 ? finishedItems.slice(droppedCount) : finishedItems
  const keptItems = [...activeItems, ...keptFinishedItems].sort((a, b) => a.order - b.order)
  const referencedBatchIds = new Set(keptItems.map(item => item.batchId))

  const droppedCountsByBatch = new Map<string, { succeeded: number; failed: number; cancelled: number; skipped: number }>()
  for (const item of droppedFinishedItems) {
    if (!referencedBatchIds.has(item.batchId)) continue
    const counts = droppedCountsByBatch.get(item.batchId) ?? { succeeded: 0, failed: 0, cancelled: 0, skipped: 0 }
    if (item.state === 'succeeded') counts.succeeded += 1
    else if (item.state === 'failed') counts.failed += 1
    else if (item.state === 'cancelled') counts.cancelled += 1
    else if (item.state === 'skipped') counts.skipped += 1
    droppedCountsByBatch.set(item.batchId, counts)
  }

  const activeBatches = state.batches.filter(batch => referencedBatchIds.has(batch.id))
  const unreferencedBatches = state.batches.filter(batch => !referencedBatchIds.has(batch.id))
  const remainingSlots = Math.max(0, MAX_FINISHED_BATCHES - activeBatches.length)
  const keptUnreferenced = unreferencedBatches.length > remainingSlots
    ? unreferencedBatches.slice(unreferencedBatches.length - remainingSlots)
    : unreferencedBatches
  const keptBatches = [...activeBatches, ...keptUnreferenced].sort((a, b) => a.createdAt - b.createdAt)

  const keptControlReceipts = state.controlReceipts.length > MAX_CONTROL_RECEIPTS
    ? state.controlReceipts.slice(state.controlReceipts.length - MAX_CONTROL_RECEIPTS)
    : state.controlReceipts
  const keptCreateReceipts = (state.createReceipts ?? []).length > MAX_CREATE_RECEIPTS
    ? state.createReceipts.slice(state.createReceipts.length - MAX_CREATE_RECEIPTS)
    : (state.createReceipts ?? [])

  return {
    ...state,
    version: PREPROCESS_QUEUE_DISK_VERSION,
    userPaused: state.userPaused === true,
    ...(state.pauseDetail === undefined ? {} : { pauseDetail: sanitizeQueueText(state.pauseDetail) }),
    batches: keptBatches.map(batch => {
      const dropped = droppedCountsByBatch.get(batch.id)
      const clearedSucceeded = (batch.clearedSucceeded ?? 0) + (dropped?.succeeded ?? 0)
      const clearedFailed = (batch.clearedFailed ?? 0) + (dropped?.failed ?? 0)
      const clearedCancelled = (batch.clearedCancelled ?? 0) + (dropped?.cancelled ?? 0)
      const clearedSkipped = (batch.clearedSkipped ?? 0) + (dropped?.skipped ?? 0)
      return {
        ...batch,
        ...(clearedSucceeded > 0 ? { clearedSucceeded } : {}),
        ...(clearedFailed > 0 ? { clearedFailed } : {}),
        ...(clearedCancelled > 0 ? { clearedCancelled } : {}),
        ...(clearedSkipped > 0 ? { clearedSkipped } : {}),
        receipts: batch.receipts.map(r => ({
          ...r,
          ...(r.reason === undefined ? {} : { reason: sanitizeQueueText(r.reason) }),
        })),
      }
    }),
    items: keptItems.map(item => ({
      ...item,
      ...(item.inFlightCall !== undefined ? { inFlightExternalCall: item.inFlightCall.kind } : {}),
      ...(item.error === undefined ? {} : { error: sanitizeQueueText(item.error) }),
      ...(item.confirmationReason === undefined ? {} : { confirmationReason: sanitizeQueueText(item.confirmationReason) }),
      ...(item.skipReason === undefined ? {} : { skipReason: sanitizeQueueText(item.skipReason) }),
    })),
    controlReceipts: keptControlReceipts,
    createReceipts: keptCreateReceipts.map(receipt => ({
      ...receipt,
      receipts: receipt.receipts.map(r => ({
        ...r,
        ...(r.reason === undefined ? {} : { reason: sanitizeQueueText(r.reason) }),
      })),
    })),
  }
}

export function toQueueSnapshot(
  state: PersistedQueueState,
  extras: {
    eventSeq?: number
    activeItemId?: string
    corruptBackupPath?: string
    unsupportedVersion?: { found: number; supported: number; filePath: string }
    persistenceError?: string
    liveStages?: ReadonlyMap<string, { stage?: PersistedQueueItem['stage']; progress?: { done: number; total: number } }>
  } = {},
): PreprocessQueueSnapshot {
  const batches: PreprocessBatchView[] = state.batches.map(batch => ({
    id: batch.id,
    requestId: batch.requestId,
    title: batch.title,
    source: batch.source,
    createdAt: batch.createdAt,
    presetId: batch.presetId,
    presetRevision: batch.presetRevision,
    correctSubtitles: batch.correctSubtitles,
    mode: batch.mode,
    acceptedCount: batch.acceptedCount,
    skippedCount: batch.skippedCount,
    rejectedCount: batch.rejectedCount,
    ...(batch.clearedSucceeded !== undefined && batch.clearedSucceeded > 0 ? { clearedSucceeded: batch.clearedSucceeded } : {}),
    ...(batch.clearedFailed !== undefined && batch.clearedFailed > 0 ? { clearedFailed: batch.clearedFailed } : {}),
    ...(batch.clearedCancelled !== undefined && batch.clearedCancelled > 0 ? { clearedCancelled: batch.clearedCancelled } : {}),
    ...(batch.clearedSkipped !== undefined && batch.clearedSkipped > 0 ? { clearedSkipped: batch.clearedSkipped } : {}),
    receipts: batch.receipts as PreprocessBatchReceiptItem[],
  }))
  const items: PreprocessQueueItemView[] = state.items.map(item => {
    const live = extras.liveStages?.get(item.id)
    const stage = live?.stage ?? item.stage
    const stageProgress = live?.progress
    const hasInFlight = item.inFlightCall !== undefined || item.inFlightExternalCall !== undefined
    return {
      id: item.id,
      batchId: item.batchId,
      materialId: item.materialId,
      title: item.title,
      path: item.path,
      order: item.order,
      state: item.state,
      userPaused: item.userPaused,
      attempt: item.attempt,
      ...(item.runId === undefined ? {} : { runId: item.runId }),
      mode: item.mode,
      sourceFingerprint: item.sourceFingerprint,
      ...(item.acceptedTranscriptRevision === undefined ? {} : { acceptedTranscriptRevision: item.acceptedTranscriptRevision }),
      ...(item.publishedTranscriptRevision === undefined ? {} : { publishedTranscriptRevision: item.publishedTranscriptRevision }),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(item.startedAt === undefined ? {} : { startedAt: item.startedAt }),
      ...(item.finishedAt === undefined ? {} : { finishedAt: item.finishedAt }),
      ...(stage === undefined ? {} : { stage }),
      ...(stageProgress === undefined ? {} : { stageProgress }),
      ...(item.errorCode === undefined ? {} : { errorCode: item.errorCode }),
      ...(item.error === undefined ? {} : { error: item.error }),
      ...(item.needsConfirmation === true ? { needsConfirmation: true } : {}),
      ...(item.confirmationKind === undefined ? {} : { confirmationKind: item.confirmationKind as PreprocessConfirmationKind }),
      ...(item.confirmationReason === undefined ? {} : { confirmationReason: item.confirmationReason }),
      ...(item.confirmationTarget === undefined ? {} : { confirmationTarget: item.confirmationTarget as PreprocessConfirmationTarget }),
      ...(item.skipReason === undefined ? {} : { skipReason: item.skipReason }),
      ...(item.state === 'pausing' && hasInFlight ? { waitingForInFlightRequest: true } : {}),
    }
  })

  // Transient persistence faults stop dispatch in memory without pretending the pause was persisted
  // to disk or advancing the persisted disk revision.
  const hasPersistFault = extras.persistenceError !== undefined
  const effectiveMode: PreprocessQueueMode = hasPersistFault
    ? 'paused'
    : (state.mode as PreprocessQueueMode)
  const effectivePauseReason = hasPersistFault ? 'persist_error' : state.pauseReason
  const effectivePauseDetail = hasPersistFault
    ? sanitizeQueueText(`队列状态写入磁盘失败，已停止新派发以防重跑：${extras.persistenceError}`)
    : state.pauseDetail

  return {
    version: 1,
    workspaceId: state.workspaceId,
    revision: state.revision,
    ...(extras.eventSeq === undefined ? {} : { eventSeq: extras.eventSeq }),
    mode: effectiveMode,
    userPaused: state.userPaused === true,
    ...(effectivePauseReason === undefined ? {} : { pauseReason: effectivePauseReason }),
    ...(effectivePauseDetail === undefined ? {} : { pauseDetail: effectivePauseDetail }),
    ...(extras.corruptBackupPath === undefined ? {} : { corruptBackupPath: extras.corruptBackupPath }),
    ...(extras.unsupportedVersion === undefined ? {} : { unsupportedVersion: extras.unsupportedVersion }),
    ...(state.migrationBackupPath === undefined ? {} : { migrationBackupPath: state.migrationBackupPath }),
    ...(extras.persistenceError === undefined ? {} : { persistenceError: extras.persistenceError }),
    ...(extras.activeItemId === undefined ? {} : { activeItemId: extras.activeItemId }),
    batches,
    items,
  }
}

export type QueueLoadResult =
  | { kind: 'empty' }
  | { kind: 'ok'; data: PersistedQueueState; diskVersion: 1 | 2; rawV1Text?: string }
  | { kind: 'unsupported_version'; filePath: string; foundVersion: number; supportedVersion: number; message: string }
  | { kind: 'corrupt'; filePath: string; message: string }

export type { ExternalCallOperation }

// ───────────────────────── multi-process owner lock ─────────────────────────

interface OwnerLockBody {
  pid: number
  hostname: string
  bootId: string
  startTime: string
  token: string
  acquiredAt: number
  heartbeatAt: number
}

const mono = (): number => Number(process.hrtime.bigint() / 1_000_000n)

let cachedBootId: string | undefined
async function readBootId(): Promise<string> {
  if (cachedBootId !== undefined) return cachedBootId
  cachedBootId = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8').catch(() => '')).trim()
  return cachedBootId
}

async function readProcessStartTime(pid: number): Promise<string> {
  const text = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '')
  const end = text.lastIndexOf(')')
  if (end < 0) return ''
  return text.slice(end + 2).split(' ')[19] ?? ''
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return errnoOf(error) !== 'ESRCH'
  }
}

function parseOwnerBody(text: string): OwnerLockBody | undefined {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof data !== 'object' || data === null) return undefined
  const row = data as Record<string, unknown>
  if (typeof row['pid'] !== 'number' || !Number.isInteger(row['pid']) || row['pid'] <= 0) return undefined
  if (typeof row['hostname'] !== 'string' || typeof row['bootId'] !== 'string' || typeof row['startTime'] !== 'string') return undefined
  if (typeof row['token'] !== 'string' || row['token'] === '') return undefined
  if (typeof row['acquiredAt'] !== 'number' || typeof row['heartbeatAt'] !== 'number') return undefined
  return {
    pid: row['pid'],
    hostname: row['hostname'],
    bootId: row['bootId'],
    startTime: row['startTime'],
    token: row['token'],
    acquiredAt: row['acquiredAt'],
    heartbeatAt: row['heartbeatAt'],
  }
}

function sameOwnerBody(a: OwnerLockBody, b: OwnerLockBody): boolean {
  return (
    a.pid === b.pid
    && a.hostname === b.hostname
    && a.bootId === b.bootId
    && a.startTime === b.startTime
    && a.token === b.token
    && a.acquiredAt === b.acquiredAt
  )
}

async function isStaleOwnerLock(lockPath: string): Promise<string | undefined> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>
  let text: string
  try {
    stat = await fs.lstat(lockPath)
    text = await fs.readFile(lockPath, 'utf8')
  } catch {
    return undefined
  }
  const body = parseOwnerBody(text)
  if (body === undefined) {
    return Date.now() - stat.mtimeMs > UNPARSEABLE_GRACE_MS ? text : undefined
  }
  if (body.hostname !== '' && body.hostname !== os.hostname()) {
    return mono() - body.heartbeatAt > OWNER_STALE_MS ? text : undefined
  }
  if (!isPidAlive(body.pid)) return text
  const [liveStart, liveBoot] = await Promise.all([readProcessStartTime(body.pid), readBootId()])
  if (body.startTime !== '' && liveStart !== '' && body.startTime !== liveStart) return text
  if (body.bootId !== '' && liveBoot !== '' && body.bootId !== liveBoot) return text
  const age = mono() - body.heartbeatAt
  return age > OWNER_STALE_MS || age < -FUTURE_TOLERANCE_MS ? text : undefined
}

async function publishLockFile(lockPath: string, body: OwnerLockBody): Promise<'acquired' | 'busy'> {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(4).toString('hex')}`
  const handle = await fs.open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(`${JSON.stringify(body)}\n`)
  } finally {
    await handle.close()
  }
  try {
    await fs.link(tmp, lockPath)
    return 'acquired'
  } catch (error) {
    const code = errnoOf(error)
    if (code === 'EEXIST') return 'busy'
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS' || code === 'EOPNOTSUPP') {
      const exists = await fs.lstat(lockPath).then(() => true, () => false)
      if (exists) return 'busy'
      await fs.rename(tmp, lockPath)
      return 'acquired'
    }
    throw error
  } finally {
    await fs.unlink(tmp).catch(() => undefined)
  }
}

/** Held locks in this process so two instances in one process cannot share one queue file either. */
const inProcessOwners = new Set<string>()

export interface QueueOwnerLease {
  readonly lockPath: string
  release(): Promise<void>
}

export class PreprocessQueueStore {
  readonly #dir: string

  constructor(options: { dir?: string } = {}) {
    this.#dir = options.dir ?? preprocessQueuesDir()
  }

  get dir(): string {
    return this.#dir
  }

  fileFor(workspaceId: string): string {
    return path.join(this.#dir, `${assertWorkspaceId(workspaceId)}.json`)
  }

  lockFileFor(workspaceId: string): string {
    return path.join(this.#dir, `${assertWorkspaceId(workspaceId)}.owner.lock`)
  }

  async acquireOwner(workspaceId: string): Promise<QueueOwnerLease | null> {
    const lockPath = this.lockFileFor(workspaceId)
    if (inProcessOwners.has(lockPath)) return null
    inProcessOwners.add(lockPath)
    try {
      await fs.mkdir(this.#dir, { recursive: true, mode: 0o700 })
      const [startTime, boot] = await Promise.all([readProcessStartTime(process.pid), readBootId()])
      const now = mono()
      const body: OwnerLockBody = {
        pid: process.pid,
        hostname: os.hostname(),
        bootId: boot,
        startTime,
        token: randomBytes(8).toString('hex'),
        acquiredAt: now,
        heartbeatAt: now,
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        body.acquiredAt = body.heartbeatAt = mono()
        const outcome = await publishLockFile(lockPath, body)
        if (outcome === 'acquired') {
          let released = false
          let lost = false
          let inflightBeat: Promise<void> | undefined
          const beat = setInterval(() => {
            if (released || lost || inflightBeat !== undefined) return
            inflightBeat = (async () => {
              const before = parseOwnerBody(await fs.readFile(lockPath, 'utf8').catch(() => ''))
              if (released || before === undefined || !sameOwnerBody(before, body)) {
                if (!released) lost = true
                return
              }
              body.heartbeatAt = mono()
              const tmp = `${lockPath}.hb.${process.pid}.${randomBytes(4).toString('hex')}`
              try {
                await fs.writeFile(tmp, `${JSON.stringify(body)}\n`, { flag: 'wx', mode: 0o600 })
                if (released) return
                const latest = parseOwnerBody(await fs.readFile(lockPath, 'utf8').catch(() => ''))
                if (latest === undefined || !sameOwnerBody(latest, body)) {
                  lost = true
                  return
                }
                await fs.rename(tmp, lockPath)
              } finally {
                await fs.unlink(tmp).catch(() => undefined)
              }
            })()
              .catch(() => undefined)
              .finally(() => {
                inflightBeat = undefined
              })
          }, OWNER_HEARTBEAT_MS)
          beat.unref()
          return {
            lockPath,
            async release() {
              if (released) return
              released = true
              clearInterval(beat)
              if (inflightBeat !== undefined) await inflightBeat
              if (!lost) {
                const current = parseOwnerBody(await fs.readFile(lockPath, 'utf8').catch(() => ''))
                if (current !== undefined && sameOwnerBody(current, body)) {
                  await fs.unlink(lockPath).catch(() => undefined)
                }
              }
              inProcessOwners.delete(lockPath)
            },
          }
        }
        const staleText = await isStaleOwnerLock(lockPath)
        if (staleText !== undefined) {
          const current = await fs.readFile(lockPath, 'utf8').catch(() => undefined)
          if (current === staleText) {
            const aside = `${lockPath}.reclaim.${process.pid}.${randomBytes(4).toString('hex')}`
            await fs.rename(lockPath, aside).catch(() => undefined)
            await fs.unlink(aside).catch(() => undefined)
          }
          continue
        }
        break
      }
      inProcessOwners.delete(lockPath)
      return null
    } catch (error) {
      inProcessOwners.delete(lockPath)
      throw error
    }
  }

  async load(workspaceId: string): Promise<QueueLoadResult> {
    const filePath = this.fileFor(workspaceId)
    let raw: string
    try {
      raw = await fs.readFile(filePath, 'utf8')
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return { kind: 'empty' }
      throw error
    }
    if (raw.trim() === '') {
      return { kind: 'corrupt', filePath, message: '队列文件为空或写入不完整，原文件已保留' }
    }
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch {
      return { kind: 'corrupt', filePath, message: '队列文件 JSON 格式损坏，原文件已保留，未自动重建' }
    }
    if (typeof json !== 'object' || json === null) {
      return { kind: 'corrupt', filePath, message: '队列文件结构无效，原文件已保留，未自动重建' }
    }
    const version = (json as { version?: unknown }).version
    if (typeof version === 'number' && Number.isInteger(version) && version > PREPROCESS_QUEUE_DISK_VERSION) {
      return {
        kind: 'unsupported_version',
        filePath,
        foundVersion: version,
        supportedVersion: PREPROCESS_QUEUE_DISK_VERSION,
        message: `队列文件版本（v${version}）高于当前支持的 v${PREPROCESS_QUEUE_DISK_VERSION}，原文件已保留，请升级后再操作`,
      }
    }
    if (version === 1) {
      const parsedV1 = persistedQueueStateV1Schema.safeParse(json)
      if (!parsedV1.success) {
        const issue = parsedV1.error.issues[0]
        const detail = issue === undefined ? '结构无效' : `${issue.path.join('.') || 'root'}: ${issue.message}`
        return { kind: 'corrupt', filePath, message: `队列文件 v1 校验失败（${detail}），原文件已保留，未自动重建` }
      }
      if (parsedV1.data.workspaceId !== workspaceId) {
        return { kind: 'corrupt', filePath, message: '队列文件所属工作区标识与当前目录不匹配，原文件已保留' }
      }
      return {
        kind: 'ok',
        diskVersion: 1,
        data: migrateV1ToV2(parsedV1.data),
        rawV1Text: raw,
      }
    }
    if (version !== PREPROCESS_QUEUE_DISK_VERSION) {
      return { kind: 'corrupt', filePath, message: `队列文件版本无效（${String(version)}），原文件已保留，未自动重建` }
    }
    const parsed = persistedQueueStateSchema.safeParse(json)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const detail = issue === undefined ? '结构无效' : `${issue.path.join('.') || 'root'}: ${issue.message}`
      return { kind: 'corrupt', filePath, message: `队列文件校验失败（${detail}），原文件已保留，未自动重建` }
    }
    if (parsed.data.workspaceId !== workspaceId) {
      return { kind: 'corrupt', filePath, message: '队列文件所属工作区标识与当前目录不匹配，原文件已保留' }
    }
    return { kind: 'ok', diskVersion: 2, data: parsed.data }
  }

  /** Atomically writes a traceable backup of an older disk queue before upgrading to v2. */
  async backupForMigration(workspaceId: string, rawText: string, fromVersion = 1): Promise<string> {
    const id = assertWorkspaceId(workspaceId)
    const backupPath = path.join(this.#dir, `${id}.v${fromVersion}-backup-${Date.now()}.json`)
    await writePrivateFileAtomic(backupPath, rawText)
    return backupPath
  }

  async save(workspaceId: string, state: PersistedQueueState): Promise<PersistedQueueState> {
    const trimmed = trimPersistedQueue(state)
    const checked = persistedQueueStateSchema.parse(trimmed)
    await writePrivateFileAtomic(this.fileFor(workspaceId), `${JSON.stringify(checked, null, 2)}\n`)
    return checked
  }

  async archiveCorrupt(workspaceId: string): Promise<string | undefined> {
    const filePath = this.fileFor(workspaceId)
    const backup = path.join(this.#dir, `${assertWorkspaceId(workspaceId)}.corrupt-${Date.now()}.json`)
    try {
      await fs.rename(filePath, backup)
      return backup
    } catch (error) {
      if (errnoOf(error) === 'ENOENT') return undefined
      throw error
    }
  }
}
