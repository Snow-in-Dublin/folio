import { createHash, randomUUID } from 'node:crypto'
import { PIPELINE_STAGES } from '@folio/shared'
import type { PipelineStage } from '@folio/shared'
import {
  DEFAULT_PIPELINE_PRESET,
  ExternalCallPersistError,
  LocalCommitError,
  PipelineRunner,
  SubtitlesCheckpointError,
  TranscriptConflictError,
  UnknownExternalCallError,
  hashStage,
  presetHash,
} from '@folio/pipeline'
import type {
  ExternalCallKind,
  ExternalCallOperation,
  ExternalCallPermitResult,
  PipelineEvent,
  PipelinePreset,
  RunSummary,
} from '@folio/pipeline'
import type {
  GatewayParams,
  GatewayResult,
  PreprocessBatchReceiptItem,
  PreprocessConfirmationKind,
  PreprocessQueueSnapshot,
  PreprocessStatus,
} from '../gateway.ts'
import { WorkspaceSwitchError } from '../workspace/workspace-switch.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { MaterialStore, MaterialStoreError } from './materials.ts'
import {
  admitMaterial,
  computeEffectivePreset,
  isManifestDoneAndCompatible,
  readManifestSafe,
  readMaterialSafe,
  readTranscriptRevisionSafe,
  readTranscriptSafe,
  wouldOverwriteManualTranscript,
  type AdmissionEnv,
} from './preprocess-admission.ts'
import {
  isInFlightCallCommittedOnDisk,
  reconcileItem,
  verifyCompletedArtifactsOnStore,
} from './preprocess-recovery.ts'
import {
  ACTIVE_ITEM_STATES,
  PreprocessQueueStore,
  TERMINAL_ITEM_STATES,
  emptyPersistedQueue,
  sanitizeQueueText,
  toQueueSnapshot,
  type PersistedBatch,
  type PersistedQueueItem,
  type PersistedQueueState,
  type QueueOwnerLease,
} from './preprocess-queue-store.ts'
import {
  clearRecoverablePauseIfNeeded,
  confirmItemForResume,
  hasOtherActiveItem,
  normalizeQueueModeAfterCancel,
  requeueItemForRetry,
  transitionItemToCancelled,
  transitionItemToFailed,
  transitionItemToInterrupted,
  transitionItemToPausedSafe,
  transitionItemToSkipped,
  transitionItemToSucceeded,
} from './preprocess-queue-transitions.ts'

export type BatchCreateParams = Omit<GatewayParams<'preprocess/batch/create'>, 'workspaceId' | 'workspaceEpoch' | 'backendInstanceId'>
export type QueueControlParams = Omit<GatewayParams<'preprocess/queue/control'>, 'workspaceId' | 'workspaceEpoch' | 'backendInstanceId'>

interface ActiveExecution {
  itemId: string
  batchId: string
  materialId: string
  attempt: number
  runId: string
  promise: Promise<void>
}

interface PendingItemOutcome {
  runId: string
  attempt: number
  settledRow: PersistedQueueItem
  preferredNext: boolean
}

export interface PreprocessQueueDeps {
  workspaceId: string
  workspace: () => Workspace
  materials: MaterialStore
  runner: PipelineRunner
  queueStore: PreprocessQueueStore
  trusted: boolean
  presetOf: (presetId: string | undefined, correctSubtitles: boolean) => PipelinePreset
  hasUnderstandingAi: () => boolean
  hasSummaryAi: () => boolean
  hasTranscribe: () => boolean
  asrConfigSignature?: () => string | undefined
  refreshAsr: () => Promise<void>
  describeError: (error: string) => string
  onQueueChanged: (snapshot: PreprocessQueueSnapshot) => void
  onMaterialStatusChanged: (materialId: string) => void
  log: (message: string) => void
}

function digestOf(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)
}

function classifyError(message: string): { code: string; pauseQueue: boolean } {
  if (/外部调用前持久化状态失败|清除外部调用标记失败|外部调用失败后清除调用标记失败|写入本地磁盘失败|ENOSPC|EROFS|EACCES|EPERM|no space left|read-only file system/i.test(message)) {
    return { code: 'persist_error', pauseQueue: true }
  }
  if (/\b401\b|\b403\b|unauthorized|forbidden|invalid[_ ]?api[_ ]?key|authentication required/i.test(message)) {
    return { code: 'auth_error', pauseQueue: true }
  }
  if (/\b429\b|insufficient_quota|quota exceeded|rate[_ ]?limit|billing/i.test(message)) {
    return { code: 'quota_error', pauseQueue: true }
  }
  if (/ffmpeg is not installed|ffprobe is not installed|ffmpeg.*not on PATH/i.test(message)) {
    return { code: 'config_error', pauseQueue: true }
  }
  return { code: 'item_failed', pauseQueue: false }
}

/**
 * Single workspace-scoped preprocessing queue scheduler with a single execution slot.
 * Persists every state change atomically BEFORE publishing events or dispatching runner jobs.
 */
export class PreprocessQueueCoordinator {
  readonly #deps: PreprocessQueueDeps
  #trusted: boolean
  #state: PersistedQueueState
  #loaded = false
  #closing = false
  #ownerLease: QueueOwnerLease | null = null
  #owned = false
  #corruptBackupPath: string | undefined
  #unsupportedVersion: { found: number; supported: number; filePath: string } | undefined
  #persistenceError: string | undefined
  #eventSeq = 0
  #active: ActiveExecution | undefined
  #opQueue: Promise<unknown> = Promise.resolve()
  #initPromise: Promise<void> | undefined
  readonly #pendingOutcomes = new Map<string, PendingItemOutcome>()
  readonly #liveStages = new Map<string, { stage?: PipelineStage; progress?: { done: number; total: number } }>()
  readonly #pauseWaiters = new Set<() => void>()
  readonly #cancelWaiters = new Map<string, Set<() => void>>()
  readonly #stopRunnerEvents: () => void

  constructor(deps: PreprocessQueueDeps) {
    this.#deps = deps
    this.#trusted = deps.trusted
    this.#state = emptyPersistedQueue(deps.workspaceId)
    this.#stopRunnerEvents = deps.runner.onEvent(event => this.#onRunnerEvent(event))
    if (this.#trusted) {
      this.#initPromise = this.#runOp(() => this.#initializeTrusted('startup'))
    }
  }

  async ready(): Promise<void> {
    if (this.#initPromise !== undefined) await this.#initPromise
  }

  get trusted(): boolean {
    return this.#trusted
  }

  async setTrusted(trusted: boolean): Promise<void> {
    if (this.#closing) return
    await this.ready()
    if (trusted === this.#trusted) return
    if (!trusted) {
      this.#trusted = false
      const active = this.#active
      await this.#runOp(async () => {
        if (!this.#loaded || !this.#owned || this.#corruptBackupPath !== undefined || this.#unsupportedVersion !== undefined) {
          return
        }
        const next = this.#cloneState()
        const hadActive = this.#active !== undefined
        if (next.items.some(item => ACTIVE_ITEM_STATES.has(item.state))) {
          next.mode = hadActive ? 'pausing' : 'paused'
          next.pauseReason = 'untrusted'
          next.pauseDetail = '工作区已撤销信任，已停止新的预处理执行'
          await this.#commitState(next).catch(error => this.#handlePersistenceFailure(error))
        }
      })
      if (active !== undefined) {
        await this.#deps.runner.pause(active.materialId)
        await Promise.race([
          active.promise.catch(() => undefined),
          new Promise<void>(resolve => setTimeout(resolve, 3_000)),
        ])
        if (this.#active?.runId === active.runId) {
          await this.#deps.runner.cancel(active.materialId)
          await active.promise.catch(() => undefined)
        }
      }
      await this.#runOp(async () => {
        await this.#releaseOwner()
        this.#loaded = false
        this.#corruptBackupPath = undefined
        this.#unsupportedVersion = undefined
        this.#persistenceError = undefined
        this.#pendingOutcomes.clear()
        this.#state = emptyPersistedQueue(this.#deps.workspaceId)
        this.#broadcastQueue()
      })
      return
    }
    this.#trusted = true
    this.#initPromise = this.#runOp(() => this.#initializeTrusted('rebind'))
    await this.#initPromise
  }

  busy(): boolean {
    if (this.#active !== undefined) return true
    if (!this.#trusted || !this.#loaded) return false
    if (this.#state.mode === 'pausing') return true
    if (this.#canScheduleNow()) {
      return this.#state.items.some(item => item.state === 'queued' && !item.userPaused && !item.needsConfirmation)
    }
    return false
  }

  hasActiveMaterial(materialId: string): boolean {
    if (!this.#trusted || !this.#loaded) return false
    return this.#state.items.some(item => item.materialId === materialId && ACTIVE_ITEM_STATES.has(item.state))
  }

  async snapshot(): Promise<PreprocessQueueSnapshot> {
    await this.ready()
    return this.#currentSnapshot()
  }

  /**
   * Overlays authoritative queue state onto a material's `PreprocessStatus` so Library, TaskCard,
   * and VideoPlayer stay consistent with queued, pausing, paused, interrupted, and failed items.
   */
  overlayStatus(status: PreprocessStatus): PreprocessStatus {
    if (!this.#trusted || !this.#loaded) return status
    const item = this.#latestItemForMaterial(status.materialId)
    if (item === undefined) return status
    const hasInFlight = item.inFlightCall !== undefined || item.inFlightExternalCall !== undefined
    const extra = {
      batchId: item.batchId,
      queueItemId: item.id,
      ...(item.userPaused ? { userPaused: true } : {}),
      ...(item.needsConfirmation === true ? { needsConfirmation: true } : {}),
      ...(item.confirmationKind === undefined ? {} : { confirmationKind: item.confirmationKind }),
      ...(item.confirmationReason === undefined ? {} : { confirmationReason: item.confirmationReason }),
      ...(item.confirmationTarget === undefined ? {} : { confirmationTarget: item.confirmationTarget }),
    }
    if (item.state === 'pausing') {
      return {
        ...status,
        ...extra,
        phase: 'pausing',
        ...(hasInFlight ? { waitingForInFlightRequest: true } : {}),
        retryable: false,
      }
    }
    if (item.state === 'paused') {
      return {
        ...status,
        ...extra,
        phase: 'paused',
        retryable: false,
      }
    }
    if (item.state === 'queued') {
      return {
        ...status,
        ...extra,
        phase: 'queued',
        retryable: false,
      }
    }
    if (item.state === 'interrupted') {
      return {
        ...status,
        ...extra,
        phase: 'interrupted',
        retryable: true,
      }
    }
    if (item.state === 'running') {
      return {
        ...status,
        ...extra,
        phase: status.phase === 'pausing' ? 'pausing' : 'running',
        ...(item.runId === undefined ? {} : { runId: item.runId }),
      }
    }
    if (item.state === 'failed' && status.phase !== 'failed') {
      return {
        ...status,
        ...extra,
        phase: 'failed',
        retryable: item.errorCode !== 'unsupported_manifest',
        ...(item.error === undefined ? {} : { error: item.error, errorDetail: item.error }),
      }
    }
    return { ...status, ...extra }
  }

  async createBatch(params: BatchCreateParams): Promise<GatewayResult<'preprocess/batch/create'>> {
    this.#assertTrusted()
    await this.ready()
    return this.#runOp(async () => {
      this.#assertOperational(!params.dryRun)
      await this.#deps.refreshAsr()
      const presetId = params.presetId ?? DEFAULT_PIPELINE_PRESET.id
      const correctSubtitles = params.correctSubtitles === true
      const mode = params.mode ?? 'continue'
      const source = params.source ?? 'batch'
      const basePreset = this.#deps.presetOf(presetId, correctSubtitles)
      const presetRevision = presetHash(basePreset)
      const requestDigest = digestOf({
        materialIds: params.materialIds,
        presetId,
        correctSubtitles,
        mode,
        source,
      })

      if (params.dryRun !== true) {
        const existingReceipt = this.#state.createReceipts.find(r => r.requestId === params.requestId)
        if (existingReceipt !== undefined) {
          if (existingReceipt.requestDigest !== requestDigest) {
            throw new MaterialStoreError('conflict', '相同的请求标识不能用于不同的视频清单或参数')
          }
          return {
            ...(existingReceipt.batchId === undefined ? {} : { batchId: existingReceipt.batchId }),
            revision: this.#state.revision,
            replayed: true,
            receipts: existingReceipt.receipts as PreprocessBatchReceiptItem[],
            acceptedCount: existingReceipt.acceptedCount,
            skippedCount: existingReceipt.skippedCount,
            rejectedCount: existingReceipt.rejectedCount,
            queue: this.#currentSnapshot(),
          }
        }
        const existingBatch = this.#state.batches.find(b => b.requestId === params.requestId)
        if (existingBatch !== undefined) {
          if (existingBatch.requestDigest !== requestDigest) {
            throw new MaterialStoreError('conflict', '相同的请求标识不能用于不同的视频清单或参数')
          }
          return {
            batchId: existingBatch.id,
            revision: this.#state.revision,
            replayed: true,
            receipts: existingBatch.receipts as PreprocessBatchReceiptItem[],
            acceptedCount: existingBatch.acceptedCount,
            skippedCount: existingBatch.skippedCount,
            rejectedCount: existingBatch.rejectedCount,
            queue: this.#currentSnapshot(),
          }
        }
      }

      const now = Date.now()
      const batchId = `batch-${randomUUID()}`
      const seenInRequest = new Set<string>()
      const receipts: PreprocessBatchReceiptItem[] = []
      const newItems: PersistedQueueItem[] = []
      let orderCursor = this.#state.nextOrder
      const env = this.#admissionEnv()

      for (const materialId of params.materialIds) {
        if (seenInRequest.has(materialId)) {
          receipts.push({
            materialId,
            disposition: 'skipped',
            reasonCode: 'duplicate_in_request',
            reason: '已在本次清单中选择',
          })
          continue
        }
        seenInRequest.add(materialId)

        const evaluated = await admitMaterial(env, {
          materialId,
          basePreset,
          mode,
          source,
          expectedTranscriptRevision: params.expectedTranscriptRevisions?.[materialId],
          state: this.#state,
          batchId,
          order: orderCursor,
          now,
        })
        if (evaluated.kind !== 'accepted') {
          receipts.push(evaluated.receipt)
          continue
        }
        orderCursor += 1
        receipts.push(evaluated.receipt)
        newItems.push(evaluated.item)
      }

      const acceptedCount = receipts.filter(r => r.disposition === 'accepted').length
      const skippedCount = receipts.filter(r => r.disposition === 'skipped').length
      const rejectedCount = receipts.filter(r => r.disposition === 'rejected').length

      if (params.dryRun === true) {
        return {
          revision: this.#state.revision,
          dryRun: true,
          receipts,
          acceptedCount,
          skippedCount,
          rejectedCount,
          queue: this.#currentSnapshot(),
        }
      }

      if (acceptedCount === 0) {
        return {
          revision: this.#state.revision,
          receipts,
          acceptedCount,
          skippedCount,
          rejectedCount,
          queue: this.#currentSnapshot(),
        }
      }

      const next = this.#cloneState()
      const title = params.title?.trim() || this.#deps.workspace().name || '批量预处理'
      const batch: PersistedBatch = {
        id: batchId,
        requestId: params.requestId,
        requestDigest,
        title: title.slice(0, 120),
        source,
        createdAt: now,
        presetId: basePreset.id,
        presetRevision,
        correctSubtitles,
        mode,
        acceptedCount,
        skippedCount,
        rejectedCount,
        receipts,
      }
      next.batches.push(batch)
      next.items.push(...newItems)
      next.nextOrder = orderCursor
      next.createReceipts.push({
        requestId: params.requestId,
        requestDigest,
        batchId,
        revision: next.revision + 1,
        acceptedCount,
        skippedCount,
        rejectedCount,
        receipts,
        at: now,
      })
      await this.#commitState(next)
      for (const item of newItems) this.#deps.onMaterialStatusChanged(item.materialId)
      this.#scheduleDispatch()

      return {
        batchId,
        revision: this.#state.revision,
        receipts,
        acceptedCount,
        skippedCount,
        rejectedCount,
        queue: this.#currentSnapshot(),
      }
    })
  }

  /**
   * Single-video entrypoint (`preprocess/start`). Shares `admitMaterial` with batch creation so
   * version freezing, deduplication, and authorization checks are unified.
   */
  async enqueueSingle(
    materialId: string,
    options?: {
      presetId?: string
      mode?: 'continue' | 'retry-failed' | 'restart'
      correctSubtitles?: boolean
      expectedTranscriptRevision?: string
    },
  ): Promise<{ itemId?: string; immediateError?: string }> {
    this.#assertTrusted()
    await this.ready()
    return this.#runOp(async () => {
      this.#assertOperational(true)
      await this.#deps.refreshAsr()
      const presetId = options?.presetId ?? DEFAULT_PIPELINE_PRESET.id
      const correctSubtitles = options?.correctSubtitles === true
      const mode = options?.mode ?? 'continue'
      const basePreset = this.#deps.presetOf(presetId, correctSubtitles)

      const now = Date.now()
      const batchId = `single-${randomUUID()}`
      const requestId = `single-${randomUUID()}`
      const evaluated = await admitMaterial(this.#admissionEnv(), {
        materialId,
        basePreset,
        mode,
        source: 'single',
        expectedTranscriptRevision: options?.expectedTranscriptRevision,
        state: this.#state,
        batchId,
        order: this.#state.nextOrder,
        now,
      })

      if (evaluated.kind === 'existing_active') {
        const existing = evaluated.existing
        if ((existing.state === 'paused' || existing.state === 'interrupted') && !existing.needsConfirmation) {
          const next = this.#cloneState()
          const row = next.items.find(i => i.id === existing.id)
          if (row !== undefined) {
            row.userPaused = false
            row.state = 'queued'
            row.updatedAt = Date.now()
            await this.#commitState(next)
            this.#deps.onMaterialStatusChanged(materialId)
            this.#scheduleDispatch()
          }
        }
        return { itemId: existing.id }
      }

      if (evaluated.kind !== 'accepted') {
        if (evaluated.throwError !== undefined) throw evaluated.throwError
        if (evaluated.immediateError !== undefined) return { immediateError: evaluated.immediateError }
        throw new MaterialStoreError('conflict', evaluated.receipt.reason ?? '无法受理预处理请求')
      }

      const next = this.#cloneState()
      next.nextOrder = evaluated.item.order + 1
      next.batches.push({
        id: batchId,
        requestId,
        requestDigest: digestOf({ materialId, presetId, correctSubtitles, mode, source: 'single' }),
        title: evaluated.material.title.slice(0, 120),
        source: 'single',
        createdAt: now,
        presetId: basePreset.id,
        presetRevision: presetHash(basePreset),
        correctSubtitles,
        mode,
        acceptedCount: 1,
        skippedCount: 0,
        rejectedCount: 0,
        receipts: [evaluated.receipt],
      })
      next.items.push(evaluated.item)
      await this.#commitState(next)
      this.#deps.onMaterialStatusChanged(materialId)
      this.#scheduleDispatch()
      return { itemId: evaluated.item.id }
    })
  }

  /** Legacy `preprocess/cancel` entrypoint: cancels any active/queued/paused/interrupted item for `materialId`. */
  async cancelMaterial(materialId: string, waitMs = 15_000): Promise<void> {
    await this.ready()
    if (!this.#trusted || !this.#loaded) {
      await this.#deps.runner.cancel(materialId)
      return
    }
    let activeToWait: ActiveExecution | undefined
    await this.#runOp(async () => {
      const item = this.#activeItemForMaterial(materialId)
      if (item === undefined) return
      if (this.#active?.itemId === item.id) {
        activeToWait = this.#active
        return
      }
      const next = this.#cloneState()
      const row = next.items.find(i => i.id === item.id)
      if (row !== undefined && ACTIVE_ITEM_STATES.has(row.state)) {
        transitionItemToCancelled(next, row, Date.now())
        normalizeQueueModeAfterCancel(next)
        await this.#commitState(next)
        this.#deps.onMaterialStatusChanged(materialId)
      }
    })
    if (activeToWait !== undefined) {
      await this.#deps.runner.cancel(materialId)
      await Promise.race([
        activeToWait.promise.catch(() => undefined),
        new Promise<void>(resolve => setTimeout(resolve, waitMs)),
      ])
    } else {
      await this.#deps.runner.cancel(materialId)
    }
  }

  async control(params: QueueControlParams): Promise<GatewayResult<'preprocess/queue/control'>> {
    this.#assertTrusted()
    await this.ready()

    const outcome = await this.#runOp(async () => {
      const digest = digestOf({
        target: params.target,
        action: params.action,
        reason: params.reason,
        confirmationContext: params.confirmationContext,
      })
      const replayed = this.#state.controlReceipts.find(r => r.requestId === params.requestId)
      if (replayed !== undefined) {
        if (replayed.digest !== digest) {
          throw new MaterialStoreError('conflict', '相同的控制请求标识不能用于不同的操作')
        }
        return {
          result: {
            revision: this.#state.revision,
            replayed: true,
            affectedItemIds: replayed.affectedItemIds,
            queue: this.#currentSnapshot(),
          },
          postActions: [] as Array<() => Promise<void>>,
          cancelExecsToAwait: [] as ActiveExecution[],
          waitPause: false,
        }
      }

      if (params.expectedRevision !== undefined && params.expectedRevision !== this.#state.revision) {
        throw new MaterialStoreError('conflict', '后台队列状态已更新，请刷新后重试')
      }

      const next = this.#cloneState()
      const now = Date.now()
      const affectedItemIds: string[] = []
      const notifyMaterials = new Set<string>()
      const postActions: Array<() => Promise<void>> = []
      const cancelExecsToAwait: ActiveExecution[] = []
      let waitPause = false

      if (params.action === 'dismiss-corrupt') {
        if (params.target.scope !== 'queue') {
          throw new MaterialStoreError('invalid_params', 'dismiss-corrupt 仅支持队列级别操作')
        }
        if (!this.#owned) {
          throw new MaterialStoreError('conflict', '另一个 Folio 服务进程正在管理该工作区的预处理队列')
        }
        if (this.#unsupportedVersion !== undefined) {
          throw new MaterialStoreError('conflict', '队列文件由更新版本写入，禁止按损坏文件重置，请升级后再操作')
        }
        if (this.#corruptBackupPath === undefined) {
          throw new MaterialStoreError('conflict', '当前队列未处于损坏状态，已忽略过期的重置请求')
        }
        if (this.#active !== undefined || this.#state.items.some(item => ACTIVE_ITEM_STATES.has(item.state))) {
          throw new MaterialStoreError('conflict', '当前已存在正常活动的预处理队列，拒绝覆盖重置')
        }
        await this.#deps.queueStore.archiveCorrupt(this.#deps.workspaceId)
        const fresh = emptyPersistedQueue(this.#deps.workspaceId)
        fresh.revision = this.#state.revision
        fresh.controlReceipts = [
          ...next.controlReceipts,
          { requestId: params.requestId, digest, revision: this.#state.revision + 1, affectedItemIds, at: now },
        ]
        await this.#commitState(fresh, { broadcast: false, clearPersistenceError: true })
        this.#corruptBackupPath = undefined
        this.#pendingOutcomes.clear()
        this.#broadcastQueue()
        return {
          result: { revision: this.#state.revision, affectedItemIds, queue: this.#currentSnapshot() },
          postActions,
          cancelExecsToAwait,
          waitPause: false,
        }
      }

      const isExplicitRecoveryAction =
        params.action === 'resume'
        || params.action === 'retry-failed'
        || params.action === 'confirm-item'
        || params.action === 'confirm-recovery'
      const allowsPersistRecovery =
        isExplicitRecoveryAction
        || params.action === 'cancel'
        || params.action === 'clear-finished'
        || params.action === 'pause'
      this.#assertOperational(!allowsPersistRecovery)

      // Reconcile pending outcomes and orphaned running/pausing items BEFORE mutating queue state.
      const inProcessReconcile = await this.#reconcileItemsLocked(next, 'in-process')
      for (const matId of inProcessReconcile.notifiedMaterials) notifyMaterials.add(matId)
      if (this.#active === undefined && next.mode === 'pausing') {
        next.mode = 'paused'
      }

      if (params.target.scope === 'queue') {
        switch (params.action) {
          case 'pause': {
            const hasRunning = this.#active !== undefined
            const pauseReason = params.reason === 'workspace_switch' ? 'workspace_switch' : 'user'
            next.userPaused = true
            next.userPauseReason = pauseReason
            if (next.mode !== 'paused' || hasRunning || next.pauseReason !== pauseReason) {
              next.mode = hasRunning ? 'pausing' : 'paused'
              next.pauseReason = pauseReason
              next.pauseDetail = pauseReason === 'workspace_switch' ? '为切换工作区暂停队列' : undefined
              if (this.#active !== undefined) {
                const activeRow = next.items.find(i => i.id === this.#active?.itemId)
                if (activeRow !== undefined && activeRow.state === 'running') {
                  activeRow.state = 'pausing'
                  activeRow.updatedAt = now
                  affectedItemIds.push(activeRow.id)
                  notifyMaterials.add(activeRow.materialId)
                }
                const targetMat = this.#active.materialId
                postActions.push(() => this.#deps.runner.pause(targetMat))
              }
            }
            waitPause = params.wait === true
            break
          }
          case 'resume': {
            if (next.mode === 'recovery-required') {
              throw new MaterialStoreError('conflict', '检测到重启待恢复任务，请先确认后再继续执行')
            }
            if (next.mode === 'pausing') {
              throw new MaterialStoreError('conflict', '当前步骤正在安全保存暂停中，请稍候完成后再继续')
            }
            next.userPaused = false
            next.userPauseReason = undefined
            next.mode = 'running'
            next.pauseReason = undefined
            next.pauseDetail = undefined
            // Re-queue non-confirmation interrupted items (e.g. cleared after committed op proof) on explicit resume.
            for (const row of next.items) {
              if (row.state === 'interrupted' && !row.userPaused && !row.needsConfirmation) {
                row.state = 'queued'
                row.updatedAt = now
                affectedItemIds.push(row.id)
                notifyMaterials.add(row.materialId)
              }
            }
            break
          }
          case 'confirm-recovery': {
            // `confirm-recovery` lifts only the queue-level recovery gate; items requiring individual
            // authorization (`needsConfirmation`) or individually paused (`userPaused`) stay protected.
            if (next.mode === 'recovery-required' || next.mode === 'paused') {
              next.userPaused = false
              next.userPauseReason = undefined
              next.mode = 'running'
              next.pauseReason = undefined
              next.pauseDetail = undefined
              for (const row of next.items) {
                if (row.state === 'interrupted' && !row.userPaused && !row.needsConfirmation) {
                  row.state = 'queued'
                  row.updatedAt = now
                  affectedItemIds.push(row.id)
                  notifyMaterials.add(row.materialId)
                }
              }
            }
            break
          }
          case 'clear-finished': {
            const remainingItems = next.items.filter(item => !TERMINAL_ITEM_STATES.has(item.state))
            const keptIds = new Set(remainingItems.map(item => item.id))
            const activeBatchIds = new Set(remainingItems.map(item => item.batchId))
            const batchById = new Map(next.batches.map(batch => [batch.id, batch]))
            for (const item of next.items) {
              if (keptIds.has(item.id)) continue
              affectedItemIds.push(item.id)
              if (activeBatchIds.has(item.batchId)) {
                const ownerBatch = batchById.get(item.batchId)
                if (ownerBatch !== undefined) {
                  if (item.state === 'succeeded') ownerBatch.clearedSucceeded = (ownerBatch.clearedSucceeded ?? 0) + 1
                  else if (item.state === 'failed') ownerBatch.clearedFailed = (ownerBatch.clearedFailed ?? 0) + 1
                  else if (item.state === 'cancelled') ownerBatch.clearedCancelled = (ownerBatch.clearedCancelled ?? 0) + 1
                  else if (item.state === 'skipped') ownerBatch.clearedSkipped = (ownerBatch.clearedSkipped ?? 0) + 1
                }
              }
            }
            next.items = remainingItems
            next.batches = next.batches.filter(batch => activeBatchIds.has(batch.id))
            break
          }
          default:
            throw new MaterialStoreError('invalid_params', `队列目标不支持操作：${params.action}`)
        }
      } else if (params.target.scope === 'batch') {
        const batchId = params.target.batchId
        const batch = next.batches.find(b => b.id === batchId)
        if (batch === undefined) throw new MaterialStoreError('not_found', `未找到批次：${batchId}`)
        const batchItems = next.items.filter(item => item.batchId === batchId)
        switch (params.action) {
          case 'cancel': {
            for (const row of batchItems) {
              if (!ACTIVE_ITEM_STATES.has(row.state)) continue
              affectedItemIds.push(row.id)
              notifyMaterials.add(row.materialId)
              if (this.#active?.itemId === row.id) {
                const matId = row.materialId
                cancelExecsToAwait.push(this.#active)
                postActions.push(() => this.#deps.runner.cancel(matId))
              } else {
                transitionItemToCancelled(next, row, now)
              }
            }
            normalizeQueueModeAfterCancel(next)
            break
          }
          case 'retry-failed': {
            let activeConflicts = 0
            for (const row of batchItems) {
              if ((row.state === 'failed' || row.state === 'interrupted') && !row.needsConfirmation) {
                if (hasOtherActiveItem(next.items, row.materialId, row.id)) {
                  activeConflicts += 1
                  continue
                }
                const revRead = await readTranscriptRevisionSafe(this.#deps.materials, row.materialId)
                const asrSig = this.#deps.hasTranscribe() ? this.#deps.asrConfigSignature?.() : undefined
                requeueItemForRetry(next, row, now, {
                  ...(revRead.kind === 'ok' ? { acceptedTranscriptRevision: revRead.revision } : {}),
                  ...(asrSig === undefined ? {} : { asrConfigSignature: asrSig }),
                })
                affectedItemIds.push(row.id)
                notifyMaterials.add(row.materialId)
              }
            }
            if (affectedItemIds.length === 0 && activeConflicts > 0) {
              throw new MaterialStoreError('conflict', '该批次中的失败视频当前已在后台队列中，未重复加入')
            }
            if (affectedItemIds.length > 0) {
              clearRecoverablePauseIfNeeded(next)
            }
            break
          }
          default:
            throw new MaterialStoreError('invalid_params', `批次目标不支持操作：${params.action}`)
        }
      } else {
        const itemId = params.target.itemId
        const row = next.items.find(i => i.id === itemId)
        if (row === undefined) throw new MaterialStoreError('not_found', `未找到任务项：${itemId}`)
        if (params.target.expectedAttempt !== undefined && row.attempt !== params.target.expectedAttempt) {
          throw new MaterialStoreError('conflict', '该任务项状态已变化，请刷新后重试')
        }
        switch (params.action) {
          case 'pause': {
            if (row.state === 'queued') {
              row.userPaused = true
              row.state = 'paused'
              row.updatedAt = now
              if (next.preferredNextItemId === row.id) next.preferredNextItemId = undefined
              affectedItemIds.push(row.id)
              notifyMaterials.add(row.materialId)
            } else if (row.state === 'running' && this.#active?.itemId === row.id) {
              row.userPaused = true
              row.state = 'pausing'
              row.updatedAt = now
              affectedItemIds.push(row.id)
              notifyMaterials.add(row.materialId)
              const matId = row.materialId
              postActions.push(() => this.#deps.runner.pause(matId))
            } else if (row.state === 'paused' || row.state === 'pausing') {
              row.userPaused = true
              row.updatedAt = now
              affectedItemIds.push(row.id)
            }
            break
          }
          case 'resume': {
            if (row.needsConfirmation) {
              throw new MaterialStoreError('conflict', '该任务项存在待确认冲突或未知外部调用，请先明确确认后再继续')
            }
            if (row.state === 'paused' || row.state === 'interrupted') {
              row.userPaused = false
              row.state = 'queued'
              row.updatedAt = now
              affectedItemIds.push(row.id)
              notifyMaterials.add(row.materialId)
            }
            break
          }
          case 'confirm-item': {
            await this.#deps.refreshAsr()
            const currentAsrConfigSignature = this.#deps.hasTranscribe() ? this.#deps.asrConfigSignature?.() : undefined
            let currentTranscriptRevision: string | undefined
            let checkpointAsrConfigSignature: string | undefined
            let materialReadable: boolean | undefined

            if (row.confirmationKind === 'transcript_conflict' || row.confirmationKind === 'legacy_migration_authorization') {
              const revRead = await readTranscriptRevisionSafe(this.#deps.materials, row.materialId)
              if (revRead.kind === 'error') {
                throw new MaterialStoreError('internal', `无法读取当前字幕版本：${revRead.message}`)
              }
              currentTranscriptRevision = revRead.revision
            } else if (row.confirmationKind === 'asr_config_changed') {
              const manifestRead = await readManifestSafe(this.#deps.materials, row.materialId)
              if (manifestRead.kind === 'ok') {
                checkpointAsrConfigSignature = manifestRead.manifest.subtitlesCheckpoint?.asrConfigSignature
              }
            } else if (row.confirmationKind === 'read_error') {
              const matRead = await readMaterialSafe(this.#deps.materials, row.materialId)
              if (matRead.kind === 'error') {
                materialReadable = false
              } else if (matRead.kind === 'missing') {
                transitionItemToCancelled(next, row, now, '资料已从资料库移除')
                normalizeQueueModeAfterCancel(next)
                affectedItemIds.push(row.id)
                notifyMaterials.add(row.materialId)
                break
              } else {
                materialReadable = true
              }
            }

            const confirmRes = confirmItemForResume(next, row, now, {
              requestedKind: params.confirmationContext?.kind,
              requestedTranscriptRevision: params.confirmationContext?.transcriptRevision,
              requestedAsrConfigSignature: params.confirmationContext?.asrConfigSignature,
              currentTranscriptRevision,
              currentAsrConfigSignature,
              checkpointAsrConfigSignature,
              materialReadable,
            })

            if (confirmRes.kind === 'refresh_conflict') {
              // Persist the refreshed confirmation target so UI updates immediately, then reject stale confirm.
              try {
                await this.#commitState(next)
              } catch (persistErr) {
                this.#handlePersistenceFailure(persistErr)
              }
              this.#deps.onMaterialStatusChanged(row.materialId)
              throw new MaterialStoreError('conflict', confirmRes.message)
            }

            // Re-run unified recovery reconciliation on this item so any remaining independent risk
            // (e.g. pending `inFlightCall` after `legacy_migration_authorization`, or
            // `legacy_migration_authorization` after `read_error`) is surfaced before allowing queueing!
            await this.#reconcileSingleItemLocked(next, row, 'confirm', now)

            affectedItemIds.push(row.id)
            notifyMaterials.add(row.materialId)
            break
          }
          case 'cancel': {
            if (TERMINAL_ITEM_STATES.has(row.state)) break
            const cancelReason =
              params.reason === 'keep_transcript'
                ? '已保留当前字幕'
                : params.reason === 'keep_original'
                  ? '已保留原有转写结果'
                  : undefined
            affectedItemIds.push(row.id)
            notifyMaterials.add(row.materialId)
            if (this.#active?.itemId === row.id) {
              const matId = row.materialId
              cancelExecsToAwait.push(this.#active)
              postActions.push(() => this.#deps.runner.cancel(matId))
            } else {
              transitionItemToCancelled(next, row, now, cancelReason)
              normalizeQueueModeAfterCancel(next)
            }
            break
          }
          case 'retry-failed': {
            if (row.needsConfirmation) {
              throw new MaterialStoreError('conflict', '该任务项存在待确认事项，请先在确认栏中选择处理方式')
            }
            if (row.state === 'failed' || row.state === 'interrupted' || row.state === 'cancelled') {
              if (hasOtherActiveItem(next.items, row.materialId, row.id)) {
                throw new MaterialStoreError('conflict', '该视频当前已在后台队列中，无需重复重试历史失败项')
              }
              const revRead = await readTranscriptRevisionSafe(this.#deps.materials, row.materialId)
              const asrSig = this.#deps.hasTranscribe() ? this.#deps.asrConfigSignature?.() : undefined
              requeueItemForRetry(next, row, now, {
                ...(revRead.kind === 'ok' ? { acceptedTranscriptRevision: revRead.revision } : {}),
                ...(asrSig === undefined ? {} : { asrConfigSignature: asrSig }),
              })
              affectedItemIds.push(row.id)
              notifyMaterials.add(row.materialId)
              clearRecoverablePauseIfNeeded(next)
            }
            break
          }
          default:
            throw new MaterialStoreError('invalid_params', `单项不支持操作：${params.action}`)
        }
      }

      next.controlReceipts.push({
        requestId: params.requestId,
        digest,
        revision: next.revision + 1,
        affectedItemIds,
        at: now,
      })

      // Architecture §4: commit pending outcomes first; clear persistence fault ONLY on explicit
      // recovery actions once all pending outcomes are flushed (an unrelated write never clears fault).
      const remainingPendingAfterCommit =
        this.#pendingOutcomes.size - inProcessReconcile.appliedPendingIds.length
      const shouldClearPersistError = isExplicitRecoveryAction && remainingPendingAfterCommit <= 0

      try {
        await this.#commitState(next, { clearPersistenceError: shouldClearPersistError })
        for (const reconciledId of inProcessReconcile.appliedPendingIds) {
          this.#pendingOutcomes.delete(reconciledId)
        }
      } catch (error) {
        this.#handlePersistenceFailure(error)
        throw error
      }
      for (const matId of notifyMaterials) this.#deps.onMaterialStatusChanged(matId)
      return {
        result: {
          revision: this.#state.revision,
          affectedItemIds,
          queue: this.#currentSnapshot(),
        },
        postActions,
        cancelExecsToAwait,
        waitPause,
      }
    })

    for (const action of outcome.postActions) {
      await action()
    }

    if (outcome.cancelExecsToAwait.length > 0) {
      await Promise.race([
        Promise.allSettled(outcome.cancelExecsToAwait.map(exec => exec.promise)),
        new Promise<void>(resolve => setTimeout(resolve, 10_000)),
      ])
      return {
        revision: this.#state.revision,
        affectedItemIds: outcome.result.affectedItemIds,
        queue: this.#currentSnapshot(),
      }
    }

    if (outcome.waitPause) {
      await this.#waitForSafePause(params.waitTimeoutMs ?? 15_000)
      return {
        revision: this.#state.revision,
        affectedItemIds: outcome.result.affectedItemIds,
        queue: this.#currentSnapshot(),
      }
    }

    this.#scheduleDispatch()
    return outcome.result
  }

  /**
   * Unified external-call permit & in-flight state tracker called by PipelineRunner before/after
   * every paid AI/ASR call (architecture §4 & §6).
   * - `active: true`: verifies all scheduling conditions (trusted, owned, running mode, not paused,
   *   no persist fault, matching active slot, no pending confirmation) BEFORE persisting the
   *   structured operation intent. Denies cleanly if paused/cancelled; throws on disk persist failure.
   * - `active: false`: permits clearing during `running` or `pausing` (allowing an already-sent
   *   request to commit its result), while refusing to resurrect cancelled/stale items.
   */
  async recordExternalCallState(event: {
    materialId: string
    runId: string
    itemId?: string
    attempt?: number
    kind: ExternalCallKind
    active: boolean
    operation?: ExternalCallOperation
  }): Promise<ExternalCallPermitResult> {
    if (event.active) {
      if (this.#closing) return { permitted: false, reason: 'paused', detail: '服务正在关闭' }
      if (!this.#trusted || !this.#loaded || !this.#owned) {
        return { permitted: false, reason: 'faulted', detail: '工作区队列未就绪或未持有所有权' }
      }
    } else if (this.#closing || !this.#trusted || !this.#loaded) {
      return undefined
    }

    return this.#runOp(async (): Promise<ExternalCallPermitResult> => {
      if (this.#active === undefined || this.#active.runId !== event.runId || this.#active.materialId !== event.materialId) {
        return event.active ? { permitted: false, reason: 'cancelled', detail: '执行身份已失效' } : undefined
      }
      if (event.itemId !== undefined && this.#active.itemId !== event.itemId) {
        return event.active ? { permitted: false, reason: 'cancelled', detail: '任务标识不匹配' } : undefined
      }
      if (event.attempt !== undefined && this.#active.attempt !== event.attempt) {
        return event.active ? { permitted: false, reason: 'cancelled', detail: '尝试次数不匹配' } : undefined
      }

      const currentRow = this.#state.items.find(i => i.id === this.#active?.itemId)
      if (currentRow === undefined || TERMINAL_ITEM_STATES.has(currentRow.state)) {
        return event.active ? { permitted: false, reason: 'cancelled', detail: '任务已取消或结束' } : undefined
      }

      if (event.active) {
        if (this.#corruptBackupPath !== undefined || this.#unsupportedVersion !== undefined || this.#persistenceError !== undefined) {
          return {
            permitted: false,
            reason: 'faulted',
            detail: this.#persistenceError ?? '队列存在未恢复的存储故障，已禁止新的外部请求',
          }
        }
        if (
          this.#state.mode !== 'running'
          || this.#state.userPaused === true
          || currentRow.userPaused
          || currentRow.state !== 'running'
          || currentRow.needsConfirmation === true
        ) {
          return { permitted: false, reason: 'paused', detail: '队列或单项已暂停或等待确认，已拦截新的外部请求' }
        }
      }

      const nextOp = event.active
        ? (event.operation ?? {
            opId: `op-${currentRow.id}-${currentRow.attempt}-${event.kind}`,
            itemId: currentRow.id,
            kind: event.kind,
            stage: event.kind === 'chunk-understanding' ? 'understanding' : event.kind === 'summarize' ? 'summary' : 'subtitles',
          })
        : undefined
      const nextKind = event.active ? event.kind : undefined

      if (currentRow.inFlightExternalCall === nextKind && currentRow.inFlightCall?.opId === nextOp?.opId) {
        return event.active ? { permitted: true } : undefined
      }

      const next = this.#cloneState()
      const row = next.items.find(i => i.id === currentRow.id)
      if (row === undefined) {
        return event.active ? { permitted: false, reason: 'cancelled' } : undefined
      }
      row.inFlightCall = nextOp
      row.inFlightExternalCall = nextKind
      row.updatedAt = Date.now()
      try {
        await this.#commitState(next)
      } catch (error) {
        this.#handlePersistenceFailure(error)
        throw error
      }
      return event.active ? { permitted: true } : undefined
    })
  }

  async close(): Promise<void> {
    if (this.#closing) return
    this.#closing = true
    this.#stopRunnerEvents()
    await this.ready().catch(() => undefined)
    // Close runner with graceful shutdown semantics: try safe pause briefly, then interrupt remaining.
    await this.#deps.runner.close(8_000, { reason: 'shutdown', pauseGraceMs: 1_500 }).catch(() => undefined)
    const active = this.#active
    if (active !== undefined) {
      await active.promise.catch(() => undefined)
    }
    await this.#runOp(async () => {
      // Ensure no leftover 'running'/'pausing' items remain persisted on clean shutdown.
      // Never block shutdown when persistence is faulted or file version is unsupported.
      if (
        this.#trusted
        && this.#loaded
        && this.#owned
        && this.#corruptBackupPath === undefined
        && this.#unsupportedVersion === undefined
        && this.#persistenceError === undefined
      ) {
        const next = this.#cloneState()
        const reconciled = await this.#reconcileItemsLocked(next, 'shutdown')
        if (reconciled.changed) {
          try {
            await this.#commitState(next, { broadcast: false })
            for (const reconciledId of reconciled.appliedPendingIds) {
              this.#pendingOutcomes.delete(reconciledId)
            }
          } catch {
            // Disk may remain unavailable during shutdown; startup reconciliation will re-check on next boot.
          }
        }
      }
      await this.#releaseOwner()
    }).catch(() => undefined)
    for (const resolve of this.#pauseWaiters) resolve()
    this.#pauseWaiters.clear()
    for (const waiters of this.#cancelWaiters.values()) {
      for (const resolve of waiters) resolve()
    }
    this.#cancelWaiters.clear()
  }

  // ───────────────────────── initialization, migration & recovery ─────────────────────────

  async #initializeTrusted(trigger: 'startup' | 'rebind'): Promise<void> {
    if (!this.#trusted || this.#closing) return
    const lease = await this.#deps.queueStore.acquireOwner(this.#deps.workspaceId)
    if (lease === null) {
      this.#owned = false
      this.#loaded = true
      this.#state = {
        ...emptyPersistedQueue(this.#deps.workspaceId),
        mode: 'paused',
        pauseReason: 'owned_elsewhere',
        pauseDetail: '另一个 Folio 服务进程正在管理该工作区的预处理队列，当前实例已暂停派发',
      }
      this.#broadcastQueue()
      return
    }
    this.#ownerLease = lease
    this.#owned = true

    let loaded: Awaited<ReturnType<PreprocessQueueStore['load']>>
    try {
      loaded = await this.#deps.queueStore.load(this.#deps.workspaceId)
    } catch (error) {
      this.#state = emptyPersistedQueue(this.#deps.workspaceId)
      this.#loaded = true
      this.#handlePersistenceFailure(error)
      return
    }

    if (loaded.kind === 'empty') {
      this.#state = emptyPersistedQueue(this.#deps.workspaceId)
      this.#loaded = true
      this.#broadcastQueue()
      return
    }
    if (loaded.kind === 'unsupported_version') {
      this.#unsupportedVersion = {
        found: loaded.foundVersion,
        supported: loaded.supportedVersion,
        filePath: loaded.filePath,
      }
      this.#corruptBackupPath = undefined
      this.#state = {
        ...emptyPersistedQueue(this.#deps.workspaceId),
        mode: 'paused',
        pauseReason: 'unsupported_version',
        pauseDetail: loaded.message,
      }
      this.#loaded = true
      this.#broadcastQueue()
      return
    }
    if (loaded.kind === 'corrupt') {
      this.#corruptBackupPath = loaded.filePath
      this.#unsupportedVersion = undefined
      this.#state = {
        ...emptyPersistedQueue(this.#deps.workspaceId),
        mode: 'paused',
        pauseReason: 'corrupt_queue',
        pauseDetail: loaded.message,
      }
      this.#loaded = true
      this.#broadcastQueue()
      return
    }

    let stateToReconcile = loaded.data
    let needsMigrationWrite = false
    if (loaded.diskVersion === 1) {
      // Architecture §7: own workspace first, atomically back up v1 before writing v2.
      // Migration write failure keeps the original v1 file untouched and blocks all dispatch (not corrupt!).
      try {
        const backupPath = await this.#deps.queueStore.backupForMigration(
          this.#deps.workspaceId,
          loaded.rawV1Text ?? `${JSON.stringify(loaded.data, null, 2)}\n`,
          1,
        )
        stateToReconcile = { ...stateToReconcile, migrationBackupPath: backupPath }
        needsMigrationWrite = true
      } catch (error) {
        this.#state = stateToReconcile
        this.#loaded = true
        this.#handlePersistenceFailure(
          new Error(`v1 队列备份迁移失败（原文件已保留，已阻止派发）：${error instanceof Error ? error.message : String(error)}`),
        )
        return
      }
    }

    const reconciled = await this.#reconcileLoadedState(stateToReconcile, trigger)
    if (needsMigrationWrite || reconciled.changed) {
      try {
        await this.#commitState(reconciled.state)
      } catch (error) {
        this.#state = reconciled.state
        this.#loaded = true
        this.#handlePersistenceFailure(
          needsMigrationWrite
            ? new Error(`v1 队列迁移写入 v2 失败（原文件已保留，已阻止派发）：${error instanceof Error ? error.message : String(error)}`)
            : error,
        )
        return
      }
    } else {
      this.#state = reconciled.state
      this.#broadcastQueue()
    }
    this.#loaded = true
  }

  async #reconcileLoadedState(
    loaded: PersistedQueueState,
    trigger: 'startup' | 'rebind',
  ): Promise<{ state: PersistedQueueState; changed: boolean }> {
    const next: PersistedQueueState = structuredClone(loaded)
    const reconciled = await this.#reconcileItemsLocked(next, trigger)
    let changed = reconciled.changed

    const hasRemainingActive = next.items.some(item => ACTIVE_ITEM_STATES.has(item.state))
    if (!hasRemainingActive) {
      if (next.userPaused === true) {
        const reason = next.userPauseReason ?? 'user'
        if (next.mode !== 'paused' || next.pauseReason !== reason || next.preferredNextItemId !== undefined) {
          next.mode = 'paused'
          next.pauseReason = reason
          next.pauseDetail = reason === 'workspace_switch' ? '为切换工作区暂停队列' : undefined
          next.preferredNextItemId = undefined
          changed = true
        }
      } else if (next.mode !== 'running' || next.pauseReason !== undefined || next.preferredNextItemId !== undefined) {
        next.mode = 'running'
        next.pauseReason = undefined
        next.pauseDetail = undefined
        next.preferredNextItemId = undefined
        changed = true
      }
    } else if (reconciled.hadInterruptedOrUnfinished) {
      const hasInterruptedOrNeedsConfirm = next.items.some(
        item => item.state === 'interrupted' || (ACTIVE_ITEM_STATES.has(item.state) && item.needsConfirmation === true),
      )
      const wasSafeUserPause =
        next.userPaused === true
        && loaded.mode === 'paused'
        && !hasInterruptedOrNeedsConfirm
      if (wasSafeUserPause) {
        const reason = next.userPauseReason ?? (loaded.pauseReason === 'workspace_switch' ? 'workspace_switch' : 'user')
        if (next.mode !== 'paused' || next.pauseReason !== reason) {
          next.mode = 'paused'
          next.pauseReason = reason
          changed = true
        }
      } else if (next.mode !== 'recovery-required' || next.pauseReason !== 'restart_recovery') {
        next.mode = 'recovery-required'
        next.pauseReason = 'restart_recovery'
        next.pauseDetail = '服务重启后已恢复队列清单，请确认后再继续执行可能产生费用的步骤'
        changed = true
      }
    }

    return { state: next, changed }
  }

  /**
   * Unified reconciliation loop invoking pure `reconcileItem` across startup, workspace rebind,
   * in-process persistence recovery, and graceful shutdown (architecture §5).
   */
  async #reconcileItemsLocked(
    next: PersistedQueueState,
    trigger: 'startup' | 'in-process' | 'shutdown' | 'rebind',
  ): Promise<{
    changed: boolean
    appliedPendingIds: string[]
    notifiedMaterials: Set<string>
    hadInterruptedOrUnfinished: boolean
  }> {
    const now = Date.now()
    let changed = false
    let hadInterruptedOrUnfinished = false
    const appliedPendingIds: string[] = []
    const notifiedMaterials = new Set<string>()
    const env = this.#admissionEnv()

    if (trigger === 'startup' || trigger === 'rebind') {
      await this.#deps.refreshAsr()
    }

    const liveExecution = this.#active === undefined
      ? undefined
      : { itemId: this.#active.itemId, attempt: this.#active.attempt, runId: this.#active.runId }

    for (let idx = 0; idx < next.items.length; idx += 1) {
      let row = next.items[idx]!
      if (!ACTIVE_ITEM_STATES.has(row.state)) continue

      const pending = this.#pendingOutcomes.get(row.id)
      const hasMatchingPending =
        trigger !== 'startup'
        && pending !== undefined
        && pending.runId === row.runId
        && pending.attempt === row.attempt

      if (hasMatchingPending) {
        const applied = structuredClone(pending.settledRow)
        next.items[idx] = applied
        row = applied
        if (pending.preferredNext) next.preferredNextItemId = row.id
        else if (next.preferredNextItemId === row.id) next.preferredNextItemId = undefined
        appliedPendingIds.push(row.id)
        notifiedMaterials.add(row.materialId)
        changed = true
        // If the applied pending outcome still carries an uncleared in-flight call marker
        // (e.g. persist_clear_failed followed by final-state write failure), fall through to
        // verify committed artifacts and clear the marker in the same recovery pass.
        if (applied.inFlightCall === undefined || applied.needsConfirmation === true) {
          continue
        }
      }

      if (
        liveExecution !== undefined
        && liveExecution.itemId === row.id
        && liveExecution.attempt === row.attempt
        && liveExecution.runId === row.runId
      ) {
        hadInterruptedOrUnfinished = true
        continue
      }

      const isOrphanedRunning = row.state === 'running' || row.state === 'pausing'
      const hasInFlightCall = row.inFlightCall !== undefined || row.inFlightExternalCall !== undefined
      const alreadyWaitingConfirm = row.state === 'interrupted' && row.needsConfirmation === true
      if (
        (trigger === 'in-process' || trigger === 'shutdown')
        && (!isOrphanedRunning && (!hasInFlightCall || alreadyWaitingConfirm))
      ) {
        hadInterruptedOrUnfinished = true
        continue
      }

      const single = await this.#reconcileSingleItemLocked(next, row, trigger, now, env)
      if (single.changed) changed = true
      if (single.notified) notifiedMaterials.add(row.materialId)
      if (single.hadInterruptedOrUnfinished) hadInterruptedOrUnfinished = true
    }

    return { changed, appliedPendingIds, notifiedMaterials, hadInterruptedOrUnfinished }
  }

  /** Evaluates evidence and applies `reconcileItem` for a single active queue item. */
  async #reconcileSingleItemLocked(
    next: PersistedQueueState,
    row: PersistedQueueItem,
    trigger: 'startup' | 'in-process' | 'shutdown' | 'rebind' | 'confirm',
    now: number,
    env: AdmissionEnv = this.#admissionEnv(),
  ): Promise<{ changed: boolean; notified: boolean; hadInterruptedOrUnfinished: boolean }> {
    const liveExecution = this.#active === undefined
      ? undefined
      : { itemId: this.#active.itemId, attempt: this.#active.attempt, runId: this.#active.runId }

    const batch = next.batches.find(b => b.id === row.batchId)
    const materialRead = await readMaterialSafe(this.#deps.materials, row.materialId)

    let manifestRead: Awaited<ReturnType<typeof readManifestSafe>> = { kind: 'missing' }
    let transcriptRevisionRead: Awaited<ReturnType<typeof readTranscriptRevisionSafe>> | undefined
    let presetChanged = false
    let doneAndCompatible = false
    let completedArtifactsValid = false
    let inFlightCallProvenCommitted = false
    let failedStageError: { stage: PipelineStage; errorCode: string; error: string } | undefined

    if (materialRead.kind === 'found') {
      const material = materialRead.material
      await this.#deps.materials.reconcileChunks(row.materialId).catch(() => undefined)
      manifestRead = await readManifestSafe(this.#deps.materials, row.materialId)

      if ((trigger === 'startup' || trigger === 'rebind') && manifestRead.kind === 'ok') {
        const loadedManifest = manifestRead.manifest
        const staleRunningStages = PIPELINE_STAGES.filter(s => loadedManifest.stages[s]?.status === 'running')
        const hasStaleRunningChunks = loadedManifest.chunks.some(c => c.status === 'running')
        if (staleRunningStages.length > 0 || hasStaleRunningChunks) {
          await this.#deps.materials.updateManifest(row.materialId, current => {
            for (const s of staleRunningStages) {
              const st = current.stages[s]
              if (st !== undefined && st.status === 'running') {
                st.heartbeatAt = new Date(0).toISOString()
              }
            }
            for (const chunk of current.chunks) {
              if (chunk.status === 'running') chunk.status = 'pending'
            }
          }).catch(() => undefined)
        }
      }

      if ((trigger === 'startup' || trigger === 'rebind' || trigger === 'confirm') && batch !== undefined) {
        try {
          const basePreset = this.#deps.presetOf(batch.presetId, batch.correctSubtitles)
          if (presetHash(basePreset) !== batch.presetRevision) presetChanged = true
        } catch {
          presetChanged = true
        }
      }

      if (manifestRead.kind === 'ok') {
        const manifest = manifestRead.manifest
        if (batch !== undefined && !presetChanged && !material.stale && material.fingerprint === row.sourceFingerprint) {
          try {
            const basePreset = this.#deps.presetOf(batch.presetId, batch.correctSubtitles)
            const effective = await computeEffectivePreset(env, material, manifest, basePreset)
            doneAndCompatible = isManifestDoneAndCompatible(env, material, manifest, effective)
          } catch {
            doneAndCompatible = false
          }
        }
        const matchingExec =
          manifest.execution?.itemId === row.id && manifest.execution?.attempt === row.attempt
            ? manifest.execution
            : undefined
        if (matchingExec?.phase === 'completed' || (doneAndCompatible && row.mode !== 'restart')) {
          completedArtifactsValid = await verifyCompletedArtifactsOnStore(this.#deps.materials, row.materialId, manifest)
        }
        if (row.inFlightCall !== undefined) {
          inFlightCallProvenCommitted = await isInFlightCallCommittedOnDisk(
            this.#deps.materials,
            row.materialId,
            manifest,
            row.inFlightCall,
          )
        }
        if (trigger === 'in-process') {
          const failedStage = PIPELINE_STAGES.find(s => manifest.stages[s]?.status === 'failed')
          if (failedStage !== undefined) {
            const rawErr = manifest.stages[failedStage]?.error ?? '预处理失败'
            failedStageError = {
              stage: failedStage,
              errorCode: classifyError(rawErr).code,
              error: this.#deps.describeError(rawErr),
            }
          }
        }
      }

      const needsRevCheck =
        row.legacyMigrationNeedsConfirm === true
        || row.acceptedTranscriptRevision !== undefined
        || row.mode === 'restart'
      if (needsRevCheck) {
        transcriptRevisionRead = await readTranscriptRevisionSafe(this.#deps.materials, row.materialId)
      }
    }

    const decision = reconcileItem({
      item: row,
      batch,
      trigger,
      liveExecution,
      hasMatchingPendingOutcome: false,
      evidence: {
        material: materialRead,
        manifest: manifestRead,
        transcriptRevision: transcriptRevisionRead,
        presetChanged,
        doneAndCompatible,
        completedArtifactsValid,
        inFlightCallProvenCommitted,
        failedStageError,
      },
    })

    switch (decision.kind) {
      case 'keep':
        return { changed: false, notified: false, hadInterruptedOrUnfinished: decision.countsAsUnfinished }
      case 'cancel':
        transitionItemToCancelled(next, row, now, decision.reason)
        return { changed: true, notified: true, hadInterruptedOrUnfinished: false }
      case 'succeed':
        transitionItemToSucceeded(next, row, now)
        return { changed: true, notified: true, hadInterruptedOrUnfinished: false }
      case 'fail':
        transitionItemToFailed(next, row, now, { errorCode: decision.errorCode, error: decision.error })
        return { changed: true, notified: true, hadInterruptedOrUnfinished: false }
      case 'clear_inflight_and_interrupt': {
        if (trigger === 'confirm') {
          // Confirmed item whose prior inFlightCall is already proven committed on disk can proceed cleanly.
          row.inFlightCall = undefined
          row.inFlightExternalCall = undefined
          row.state = row.userPaused ? 'paused' : 'queued'
          row.updatedAt = now
          if (decision.preferNext && !row.userPaused) next.preferredNextItemId = row.id
          return { changed: true, notified: true, hadInterruptedOrUnfinished: true }
        }
        transitionItemToInterrupted(next, row, now, {
          needsConfirmation: false,
          inFlightCall: undefined,
          inFlightExternalCall: undefined,
          preferNext: decision.preferNext,
        })
        return { changed: true, notified: true, hadInterruptedOrUnfinished: true }
      }
      case 'interrupt':
        transitionItemToInterrupted(next, row, now, {
          needsConfirmation: decision.needsConfirmation,
          confirmationKind: decision.confirmationKind,
          confirmationReason: decision.confirmationReason,
          confirmationTarget: decision.confirmationTarget,
          inFlightCall: decision.keepInFlightCall ? row.inFlightCall : undefined,
          inFlightExternalCall: decision.keepInFlightCall ? (row.inFlightCall?.kind ?? row.inFlightExternalCall) : undefined,
          errorCode: decision.errorCode,
          error: decision.error,
          preferNext: decision.preferNext,
        })
        return { changed: true, notified: true, hadInterruptedOrUnfinished: true }
      case 'apply_pending_outcome':
        return { changed: false, notified: false, hadInterruptedOrUnfinished: true }
    }
  }

  // ───────────────────────── dispatch & execution ─────────────────────────

  #canScheduleNow(): boolean {
    return (
      !this.#closing
      && this.#trusted
      && this.#loaded
      && this.#owned
      && this.#corruptBackupPath === undefined
      && this.#unsupportedVersion === undefined
      && this.#persistenceError === undefined
      && this.#state.mode === 'running'
      && this.#state.userPaused !== true
      && this.#active === undefined
    )
  }

  #scheduleDispatch(): void {
    if (!this.#canScheduleNow()) return
    void this.#runOp(() => this.#dispatchNextLocked()).catch(error => {
      this.#deps.log(`preprocess dispatch failed: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  async #dispatchNextLocked(): Promise<void> {
    const env = this.#admissionEnv()
    while (this.#canScheduleNow()) {
      const candidate = this.#pickNextRunnable()
      if (candidate === undefined) {
        if (this.#state.preferredNextItemId !== undefined) {
          const next = this.#cloneState()
          next.preferredNextItemId = undefined
          await this.#commitState(next).catch(error => this.#handlePersistenceFailure(error))
        }
        return
      }

      const batch = this.#state.batches.find(b => b.id === candidate.batchId)
      if (batch === undefined) {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'cancelled', { skipReason: '批次记录不存在' })
        if (!saved) return
        continue
      }

      await this.#deps.refreshAsr()
      if (!this.#canScheduleNow()) return

      const matRead = await readMaterialSafe(this.#deps.materials, candidate.materialId)
      if (!this.#canScheduleNow()) return
      if (matRead.kind === 'error') {
        await this.#markPreDispatchConflict(candidate.id, {
          confirmationKind: 'read_error',
          errorCode: 'read_error',
          error: `读取资料记录失败：${matRead.message}`,
          confirmationReason: `暂时无法读取资料记录（${matRead.message}），任务已保留，可重试读取或取消`,
          pauseQueue: { reason: 'read_error', detail: `读取资料记录失败，已暂停派发：${matRead.message}` },
        })
        return
      }
      if (matRead.kind === 'missing') {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'cancelled', { skipReason: '资料已从资料库移除' })
        if (!saved) return
        continue
      }
      const material = matRead.material

      if (material.stale || material.fingerprint !== candidate.sourceFingerprint) {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'failed', {
          errorCode: 'stale_source',
          error: '视频源文件已变化，已跳过自动处理以保护现有结果',
        })
        if (!saved) return
        continue
      }

      let basePreset: PipelinePreset
      try {
        basePreset = this.#deps.presetOf(batch.presetId, batch.correctSubtitles)
      } catch (error) {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'failed', {
          errorCode: 'invalid_preset',
          error: error instanceof Error ? error.message : '预设无效',
        })
        if (!saved) return
        continue
      }

      if (presetHash(basePreset) !== batch.presetRevision) {
        await this.#markPreDispatchOutcome(candidate.id, 'failed', {
          errorCode: 'preset_changed',
          error: '处理预设内容已变更，已停止自动执行，请重新提交确认',
          pauseQueue: { reason: 'config_error', detail: '处理预设已变更，已暂停队列以防按不同配置执行' },
        })
        return
      }

      const manifestRead = await readManifestSafe(this.#deps.materials, material.id)
      if (!this.#canScheduleNow()) return
      if (manifestRead.kind === 'io_error') {
        await this.#markPreDispatchConflict(candidate.id, {
          confirmationKind: 'read_error',
          errorCode: 'read_error',
          error: `读取预处理记录失败：${manifestRead.message}`,
          confirmationReason: `暂时无法读取预处理记录（${manifestRead.message}），任务已保留，可重试读取或取消`,
          pauseQueue: { reason: 'read_error', detail: `读取预处理记录失败，已暂停派发：${manifestRead.message}` },
        })
        return
      }
      if (manifestRead.kind === 'unsupported') {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'failed', {
          errorCode: 'unsupported_manifest',
          error: '预处理记录由更新版本写入，请升级后再处理',
        })
        if (!saved) return
        continue
      }
      if (manifestRead.kind === 'corrupt' && candidate.mode !== 'restart') {
        const saved = await this.#markPreDispatchOutcome(candidate.id, 'failed', {
          errorCode: 'corrupt_manifest',
          error: '预处理记录已损坏，请在单项详情中手动重新处理',
        })
        if (!saved) return
        continue
      }

      const manifest = manifestRead.kind === 'ok' ? manifestRead.manifest : undefined
      const matchingExec =
        manifest?.execution?.itemId === candidate.id && manifest.execution?.attempt === candidate.attempt
          ? manifest.execution
          : undefined

      // If this exact item+attempt already recorded `completed` and artifacts verify, promote to succeeded without invoking Runner.
      if (matchingExec?.phase === 'completed' && manifest !== undefined) {
        const valid = await verifyCompletedArtifactsOnStore(this.#deps.materials, material.id, manifest)
        if (!this.#canScheduleNow()) return
        if (valid) {
          const saved = await this.#markPreDispatchSucceeded(candidate.id)
          if (!saved) return
          continue
        }
      }

      // Architecture §3 Step 2: verify transcript revision BEFORE dispatch and destructive reset!
      const revRead = await readTranscriptRevisionSafe(this.#deps.materials, material.id)
      if (!this.#canScheduleNow()) return
      if (revRead.kind === 'error') {
        await this.#markPreDispatchConflict(candidate.id, {
          confirmationKind: 'read_error',
          errorCode: 'read_error',
          error: `读取字幕版本失败：${revRead.message}`,
          confirmationReason: `暂时无法读取字幕版本（${revRead.message}），任务已保留，可重试读取或取消`,
          pauseQueue: { reason: 'read_error', detail: `读取字幕版本失败，已暂停派发：${revRead.message}` },
        })
        return
      }
      const currentTranscriptRev = revRead.revision
      const effectivePreset = await computeEffectivePreset(env, material, manifest, basePreset)
      if (!this.#canScheduleNow()) return

      const alreadyPrepared = matchingExec?.phase === 'prepared'
      const baselineRev =
        matchingExec?.publishedTranscriptRevision
        ?? candidate.publishedTranscriptRevision
        ?? candidate.acceptedTranscriptRevision
      const subtitlesDoneWithSameHash =
        manifest !== undefined
        && manifest.stages.subtitles?.status === 'done'
        && manifest.stagePreset.subtitles?.hash === hashStage(effectivePreset, 'subtitles')
      const willTouchSubtitlesOrReset =
        (candidate.mode === 'restart' && !alreadyPrepared)
        || !subtitlesDoneWithSameHash

      if (baselineRev !== undefined && currentTranscriptRev !== baselineRev && willTouchSubtitlesOrReset) {
        const saved = await this.#markPreDispatchConflict(candidate.id, {
          confirmationKind: 'transcript_conflict',
          confirmationTarget: { transcriptRevision: currentTranscriptRev },
          errorCode: 'transcript_conflict',
          error: '字幕内容已在任务确认后发生变化，已保留当前字幕和备份',
          confirmationReason: '字幕内容已在任务确认后发生变化，已保留当前字幕和备份，请选择保留当前字幕或确认覆盖新版字幕',
        })
        if (!saved) return
        continue
      }

      if (batch.source !== 'single') {
        const trRead = await readTranscriptSafe(this.#deps.materials, material.id)
        if (!this.#canScheduleNow()) return
        if (trRead.kind === 'io_error') {
          await this.#markPreDispatchConflict(candidate.id, {
            confirmationKind: 'read_error',
            errorCode: 'read_error',
            error: `读取字幕失败：${trRead.message}`,
            confirmationReason: `暂时无法读取字幕文件（${trRead.message}），任务已保留，可重试读取或取消`,
            pauseQueue: { reason: 'read_error', detail: `读取字幕失败，已暂停派发：${trRead.message}` },
          })
          return
        }
        const transcript = trRead.kind === 'ok' ? trRead.transcript : undefined
        if (wouldOverwriteManualTranscript(material, manifest, transcript, effectivePreset, alreadyPrepared ? 'continue' : candidate.mode)) {
          const saved = await this.#markPreDispatchOutcome(candidate.id, 'failed', {
            errorCode: 'manual_transcript_conflict',
            error: '检测到人工校正字幕，当前配置会重写字幕，已跳过以保护人工修改',
          })
          if (!saved) return
          continue
        }
        if (candidate.mode === 'continue' && manifest !== undefined && isManifestDoneAndCompatible(env, material, manifest, effectivePreset)) {
          const saved = await this.#markPreDispatchOutcome(candidate.id, 'skipped', { skipReason: '已完成且配置兼容，已跳过' })
          if (!saved) return
          continue
        }
      }

      // Persist dispatch intent (`runId` + `running`) BEFORE invoking Runner.
      // Note: we NEVER set `restartApplied` here; Runner writes `manifest.execution` (`resetting -> prepared -> completed`).
      const runId = `run-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`
      const now = Date.now()
      const next = this.#cloneState()
      const row = next.items.find(i => i.id === candidate.id)
      if (row === undefined || row.state !== 'queued' || row.userPaused || row.needsConfirmation) return
      const currentAsrSig = this.#deps.hasTranscribe() ? this.#deps.asrConfigSignature?.() : undefined
      const allowReRunAsr =
        row.confirmedReRunAsr === true
        && (row.confirmedAsrConfigSignature === undefined || row.confirmedAsrConfigSignature === currentAsrSig)
      row.state = 'running'
      row.runId = runId
      row.dispatchedAt = now
      row.startedAt ??= now
      row.updatedAt = now
      row.error = undefined
      row.errorCode = undefined
      row.inFlightCall = undefined
      row.inFlightExternalCall = undefined
      row.confirmedReRunAsr = undefined
      row.confirmedAsrConfigSignature = undefined
      if (next.preferredNextItemId === row.id) next.preferredNextItemId = undefined

      try {
        await this.#commitState(next)
      } catch (error) {
        this.#handlePersistenceFailure(error)
        return
      }

      // Re-verify closing / ownership / trust / fault AFTER persisting dispatch intent (architecture §4).
      // If anything changed, leave the persisted dispatch intent for recovery and do not launch Runner.
      if (this.#closing || !this.#owned || !this.#trusted || this.#persistenceError !== undefined) {
        return
      }

      const resetCorruptManifest = row.mode === 'restart' && manifestRead.kind === 'corrupt'
      const attempt = row.attempt
      const itemId = row.id
      const batchId = row.batchId

      const execPromise = this.#executeItem({
        itemId,
        batchId,
        materialId: material.id,
        attempt,
        runId,
        preset: basePreset,
        presetRevision: batch.presetRevision,
        requestedMode: row.mode,
        transcriptRevision: baselineRev ?? currentTranscriptRev,
        resetCorruptManifest,
        allowReRunAsr,
      })
      this.#active = { itemId, batchId, materialId: material.id, attempt, runId, promise: execPromise }
      this.#deps.onMaterialStatusChanged(material.id)
      return
    }
  }

  async #executeItem(input: {
    itemId: string
    batchId: string
    materialId: string
    attempt: number
    runId: string
    preset: PipelinePreset
    presetRevision: string
    requestedMode: 'continue' | 'retry-failed' | 'restart'
    transcriptRevision: string
    resetCorruptManifest: boolean
    allowReRunAsr: boolean
  }): Promise<void> {
    let summary: RunSummary | undefined
    let caughtError: unknown
    try {
      summary = await this.#deps.runner.start(input.materialId, input.preset, {
        runId: input.runId,
        transcriptRevision: input.transcriptRevision,
        executionContext: {
          itemId: input.itemId,
          attempt: input.attempt,
          requestedMode: input.requestedMode,
          presetRevision: input.presetRevision,
        },
        ...(input.requestedMode === 'restart'
          ? { force: true, ...(input.resetCorruptManifest ? { resetCorruptManifest: true } : {}) }
          : {}),
        ...(input.requestedMode === 'retry-failed' ? { retryExhausted: true } : {}),
        ...(input.allowReRunAsr ? { allowReRunAsr: true } : {}),
      })
    } catch (error) {
      caughtError = error
    }

    await this.#runOp(async () => {
      if (this.#active?.runId === input.runId) {
        this.#active = undefined
      }
      this.#liveStages.delete(input.itemId)

      const next = this.#cloneState()
      const row = next.items.find(i => i.id === input.itemId)
      // Drop stale/late completions or completions for already-cancelled items (architecture §2 & §4).
      if (
        row === undefined
        || row.attempt !== input.attempt
        || row.runId !== input.runId
        || TERMINAL_ITEM_STATES.has(row.state)
      ) {
        this.#notifyPauseWaitersIfSettled()
        return
      }

      if (summary?.publishedTranscriptRevision !== undefined) {
        row.publishedTranscriptRevision = summary.publishedTranscriptRevision
      }

      const now = Date.now()
      const outcome = summary?.outcome ?? 'failed'

      if (outcome === 'done') {
        transitionItemToSucceeded(next, row, now)
        if (next.mode === 'pausing') {
          next.mode = 'paused'
        }
      } else if (outcome === 'paused') {
        transitionItemToPausedSafe(next, row, now, { stage: summary?.pausedStage })
        if (row.userPaused) {
          if (next.mode === 'pausing') next.mode = 'paused'
        } else {
          next.mode = 'paused'
        }
      } else if (outcome === 'cancelled') {
        transitionItemToCancelled(next, row, now)
        normalizeQueueModeAfterCancel(next)
        if (next.mode === 'pausing') {
          next.mode = 'paused'
        }
      } else if (outcome === 'interrupted') {
        const hasUnknown =
          summary?.errorCode === 'unknown_external_call'
          || summary?.externalCallInFlight !== undefined
          || summary?.externalCallOperation !== undefined
        const isUnknownNetwork = summary?.errorCode === 'unknown_external_call'
        transitionItemToInterrupted(next, row, now, {
          stage: summary?.pausedStage,
          needsConfirmation: hasUnknown,
          confirmationKind: hasUnknown ? 'unknown_external_call' : undefined,
          inFlightCall: summary?.externalCallOperation ?? (hasUnknown ? row.inFlightCall : undefined),
          inFlightExternalCall: summary?.externalCallInFlight ?? (hasUnknown ? row.inFlightExternalCall : undefined),
          ...(isUnknownNetwork
            ? {
                errorCode: 'unknown_external_call',
                error: sanitizeQueueText(this.#deps.describeError(summary?.error ?? '外部调用结果未知')),
              }
            : {}),
          confirmationReason: hasUnknown
            ? (isUnknownNetwork
                ? '外部 AI/语音请求超时或连接中断，结果未知（可能已计费）；已保留原操作标识，请核对后再确认是否继续'
                : '服务关闭时有外部 AI/语音请求尚未返回结果，请确认后再继续')
            : undefined,
          preferNext: !row.userPaused && !hasUnknown,
        })
        if (next.mode === 'pausing') {
          next.mode = 'paused'
        }
      } else {
        const rawMessage = summary?.error ?? (caughtError instanceof Error ? caughtError.message : String(caughtError ?? '预处理失败'))
        const friendly = sanitizeQueueText(this.#deps.describeError(rawMessage)) ?? '预处理失败'
        const isUnknownExternalCall =
          summary?.errorCode === 'unknown_external_call' || caughtError instanceof UnknownExternalCallError
        const isTranscriptConflict =
          summary?.errorCode === 'transcript_conflict' || caughtError instanceof TranscriptConflictError
        const isLocalCommitFailure =
          summary?.errorCode === 'local_commit_failed' || caughtError instanceof LocalCommitError
        const isPersistClearFailure =
          summary?.errorCode === 'persist_clear_failed'
          || (caughtError instanceof ExternalCallPersistError && caughtError.phase === 'clear')
        const checkpointErrorCode: PreprocessConfirmationKind | undefined =
          summary?.errorCode === 'checkpoint_missing'
          || summary?.errorCode === 'checkpoint_corrupt'
          || summary?.errorCode === 'checkpoint_unreadable'
          || summary?.errorCode === 'checkpoint_archive_failed'
          || summary?.errorCode === 'asr_config_changed'
            ? summary.errorCode
            : caughtError instanceof SubtitlesCheckpointError
              ? (caughtError.reason === 'config_changed'
                  ? 'asr_config_changed'
                  : (`checkpoint_${caughtError.reason}` as PreprocessConfirmationKind))
              : undefined
        const isPersistError =
          summary?.errorCode === 'persist_before_failed'
          || isPersistClearFailure
          || caughtError instanceof ExternalCallPersistError
          || this.#persistenceError !== undefined
          || classifyError(rawMessage).code === 'persist_error'

        if (isUnknownExternalCall) {
          const unknownOp =
            summary?.externalCallOperation
            ?? (caughtError instanceof UnknownExternalCallError ? caughtError.operation : row.inFlightCall)
          const unknownKind =
            summary?.externalCallInFlight
            ?? (caughtError instanceof UnknownExternalCallError ? caughtError.kind : row.inFlightExternalCall)
          transitionItemToInterrupted(next, row, now, {
            stage: summary?.failedStage ?? summary?.pausedStage ?? row.stage,
            needsConfirmation: true,
            confirmationKind: 'unknown_external_call',
            confirmationReason: '外部 AI/语音请求超时或连接中断，结果未知（可能已计费）；已保留原操作标识，请核对后再确认是否继续',
            inFlightCall: unknownOp,
            inFlightExternalCall: unknownKind,
            errorCode: 'unknown_external_call',
            error: friendly,
          })
          if (next.mode === 'pausing') next.mode = 'paused'
        } else if (isTranscriptConflict) {
          const currentRev =
            summary?.currentTranscriptRevision
            ?? (caughtError instanceof TranscriptConflictError ? caughtError.currentRevision : undefined)
            ?? (await readTranscriptRevisionSafe(this.#deps.materials, input.materialId).then(r => (r.kind === 'ok' ? r.revision : undefined)))
          transitionItemToInterrupted(next, row, now, {
            stage: summary?.failedStage ?? 'subtitles',
            needsConfirmation: true,
            confirmationKind: 'transcript_conflict',
            confirmationTarget: currentRev === undefined ? undefined : { transcriptRevision: currentRev },
            confirmationReason: '字幕内容已在任务执行期间更新，已保留当前字幕和备份，请选择保留当前字幕或确认覆盖新版字幕',
            errorCode: 'transcript_conflict',
            error: sanitizeQueueText(rawMessage) ?? '字幕版本冲突',
          })
          if (next.mode === 'pausing') next.mode = 'paused'
        } else if (isLocalCommitFailure) {
          const inflightKind =
            summary?.externalCallInFlight
            ?? (caughtError instanceof LocalCommitError ? caughtError.kind : row.inFlightExternalCall)
          transitionItemToInterrupted(next, row, now, {
            stage: summary?.failedStage ?? row.stage,
            needsConfirmation: true,
            confirmationKind: 'unknown_external_call',
            confirmationReason: '外部 AI/语音请求已返回结果，但写入本地磁盘失败；请释放磁盘空间并核对后再确认是否重新处理',
            inFlightCall: summary?.externalCallOperation ?? row.inFlightCall,
            inFlightExternalCall: inflightKind,
            errorCode: 'local_commit_failed',
            error: friendly,
          })
          next.mode = 'paused'
          next.pauseReason = 'persist_error'
          next.pauseDetail = sanitizeQueueText(`外部请求结果写入本地失败，已暂停队列以防重复计费：${friendly}`)
        } else if (isPersistClearFailure) {
          // Result was committed locally, but clearing the in-flight marker on the queue failed.
          // Block subsequent calls and keep `inFlightCall` so recovery verifies committed op & clears it.
          transitionItemToInterrupted(next, row, now, {
            stage: summary?.failedStage ?? row.stage,
            needsConfirmation: false,
            inFlightCall: row.inFlightCall,
            inFlightExternalCall: row.inFlightExternalCall,
            errorCode: 'persist_error',
            error: friendly,
            preferNext: !row.userPaused,
          })
          next.mode = 'paused'
          next.pauseReason = 'persist_error'
          next.pauseDetail = sanitizeQueueText(`清除外部调用标记失败，已停止后续调用并保留已提交结果：${this.#persistenceError ?? friendly}`)
        } else if (checkpointErrorCode !== undefined) {
          const cpMessage = sanitizeQueueText(rawMessage) ?? '已保存的语音转写中间结果需要确认'
          const currentAsrSig = this.#deps.hasTranscribe() ? this.#deps.asrConfigSignature?.() : undefined
          transitionItemToInterrupted(next, row, now, {
            stage: summary?.failedStage ?? 'subtitles',
            needsConfirmation: true,
            confirmationKind: checkpointErrorCode,
            confirmationTarget: currentAsrSig === undefined ? undefined : { asrConfigSignature: currentAsrSig },
            confirmationReason: cpMessage,
            errorCode: checkpointErrorCode,
            error: cpMessage,
          })
          if (next.mode === 'pausing') {
            next.mode = 'paused'
          }
        } else {
          const classified = isPersistError ? { code: 'persist_error', pauseQueue: true } : classifyError(rawMessage)
          transitionItemToFailed(next, row, now, { errorCode: classified.code, error: friendly })
          if (classified.pauseQueue) {
            next.mode = 'paused'
            next.pauseReason = classified.code
            next.pauseDetail = isPersistError
              ? sanitizeQueueText(`队列状态写入磁盘失败，已停止新派发以防重跑：${this.#persistenceError ?? friendly}`)
              : friendly
          } else if (next.mode === 'pausing') {
            next.mode = 'paused'
          }
        }
      }

      // Never auto-clear an active persistence fault during item settlement; explicit recovery clears it.
      try {
        await this.#commitState(next, { clearPersistenceError: false })
        this.#pendingOutcomes.delete(input.itemId)
      } catch (error) {
        this.#pendingOutcomes.set(input.itemId, {
          runId: input.runId,
          attempt: input.attempt,
          settledRow: structuredClone(row),
          preferredNext: next.preferredNextItemId === row.id,
        })
        this.#handlePersistenceFailure(error)
      }
      this.#deps.onMaterialStatusChanged(input.materialId)
      this.#notifyPauseWaitersIfSettled()
      this.#notifyCancelWaiters(input.materialId)
    })

    if (this.#canScheduleNow()) {
      this.#scheduleDispatch()
    }
  }

  /** Persists a pre-dispatch terminal outcome; returns `false` if saving failed so the dispatch loop stops immediately. */
  async #markPreDispatchOutcome(
    itemId: string,
    state: 'failed' | 'cancelled' | 'skipped',
    extra: {
      errorCode?: string
      error?: string
      skipReason?: string
      pauseQueue?: { reason: string; detail: string }
    },
  ): Promise<boolean> {
    const next = this.#cloneState()
    const row = next.items.find(i => i.id === itemId)
    if (row === undefined) return false
    const now = Date.now()
    if (state === 'failed') {
      transitionItemToFailed(next, row, now, {
        errorCode: extra.errorCode ?? 'item_failed',
        error: extra.error ?? '预处理失败',
      })
    } else if (state === 'cancelled') {
      transitionItemToCancelled(next, row, now, extra.skipReason)
    } else {
      transitionItemToSkipped(next, row, now, extra.skipReason ?? '已跳过')
    }
    if (extra.pauseQueue !== undefined) {
      next.mode = 'paused'
      next.pauseReason = extra.pauseQueue.reason
      next.pauseDetail = sanitizeQueueText(extra.pauseQueue.detail)
    }
    try {
      await this.#commitState(next)
    } catch (error) {
      this.#handlePersistenceFailure(error)
      return false
    }
    this.#deps.onMaterialStatusChanged(row.materialId)
    return true
  }

  async #markPreDispatchSucceeded(itemId: string): Promise<boolean> {
    const next = this.#cloneState()
    const row = next.items.find(i => i.id === itemId)
    if (row === undefined) return false
    transitionItemToSucceeded(next, row, Date.now())
    try {
      await this.#commitState(next)
    } catch (error) {
      this.#handlePersistenceFailure(error)
      return false
    }
    this.#deps.onMaterialStatusChanged(row.materialId)
    return true
  }

  async #markPreDispatchConflict(
    itemId: string,
    extra: {
      confirmationKind: PreprocessConfirmationKind
      confirmationTarget?: { transcriptRevision?: string; asrConfigSignature?: string; checkpointOpId?: string }
      confirmationReason: string
      errorCode: string
      error: string
      pauseQueue?: { reason: string; detail: string }
    },
  ): Promise<boolean> {
    const next = this.#cloneState()
    const row = next.items.find(i => i.id === itemId)
    if (row === undefined) return false
    transitionItemToInterrupted(next, row, Date.now(), {
      needsConfirmation: true,
      confirmationKind: extra.confirmationKind,
      confirmationTarget: extra.confirmationTarget,
      confirmationReason: extra.confirmationReason,
      errorCode: extra.errorCode,
      error: extra.error,
    })
    if (extra.pauseQueue !== undefined) {
      next.mode = 'paused'
      next.pauseReason = extra.pauseQueue.reason
      next.pauseDetail = sanitizeQueueText(extra.pauseQueue.detail)
    }
    try {
      await this.#commitState(next)
    } catch (error) {
      this.#handlePersistenceFailure(error)
      return false
    }
    this.#deps.onMaterialStatusChanged(row.materialId)
    return true
  }

  // ───────────────────────── internal helpers ─────────────────────────

  #admissionEnv(): AdmissionEnv {
    return {
      workspace: this.#deps.workspace,
      materials: this.#deps.materials,
      hasUnderstandingAi: this.#deps.hasUnderstandingAi,
      hasSummaryAi: this.#deps.hasSummaryAi,
      hasTranscribe: this.#deps.hasTranscribe,
      asrConfigSignature: this.#deps.asrConfigSignature,
    }
  }

  #onRunnerEvent(event: PipelineEvent): void {
    const active = this.#active
    if (active === undefined || event.materialId !== active.materialId) return
    if (event.runId !== undefined && event.runId !== active.runId) return
    const prev = this.#liveStages.get(active.itemId)
    const stage = event.stage ?? prev?.stage
    const progress = event.progress ?? (event.stage !== undefined && event.stage !== prev?.stage ? undefined : prev?.progress)
    this.#liveStages.set(active.itemId, {
      ...(stage === undefined ? {} : { stage }),
      ...(progress === undefined ? {} : { progress }),
    })
  }

  #pickNextRunnable(): PersistedQueueItem | undefined {
    const preferredId = this.#state.preferredNextItemId
    if (preferredId !== undefined) {
      const preferred = this.#state.items.find(
        item => item.id === preferredId && item.state === 'queued' && !item.userPaused && !item.needsConfirmation,
      )
      if (preferred !== undefined) return preferred
    }
    const sorted = this.#state.items
      .filter(item => item.state === 'queued' && !item.userPaused && !item.needsConfirmation)
      .sort((a, b) => a.order - b.order)
    return sorted[0]
  }

  #activeItemForMaterial(materialId: string): PersistedQueueItem | undefined {
    return this.#state.items.find(item => item.materialId === materialId && ACTIVE_ITEM_STATES.has(item.state))
  }

  #latestItemForMaterial(materialId: string): PersistedQueueItem | undefined {
    const active = this.#activeItemForMaterial(materialId)
    if (active !== undefined) return active
    let latest: PersistedQueueItem | undefined
    for (const item of this.#state.items) {
      if (item.materialId !== materialId) continue
      if (latest === undefined || item.order > latest.order) latest = item
    }
    return latest
  }

  #assertTrusted(): void {
    if (!this.#trusted) {
      throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能开始预处理')
    }
  }

  #assertOperational(requireWritable: boolean): void {
    if (!this.#owned) {
      throw new MaterialStoreError('conflict', '另一个 Folio 服务进程正在管理该工作区的预处理队列')
    }
    if (this.#unsupportedVersion !== undefined) {
      throw new MaterialStoreError(
        'unsupported',
        `队列文件版本（v${this.#unsupportedVersion.found}）高于当前支持的 v${this.#unsupportedVersion.supported}，原文件已保留，请升级后再操作`,
      )
    }
    if (this.#corruptBackupPath !== undefined) {
      throw new MaterialStoreError('corrupt', '预处理队列清单已损坏（原文件已保留），请先在后台任务中确认重置后再操作')
    }
    if (requireWritable && this.#persistenceError !== undefined) {
      throw new MaterialStoreError('internal', `预处理队列持久化失败，已停止新派发：${this.#persistenceError}`)
    }
  }

  #cloneState(): PersistedQueueState {
    return structuredClone(this.#state)
  }

  async #commitState(
    candidate: PersistedQueueState,
    options: { broadcast?: boolean; clearPersistenceError?: boolean } = {},
  ): Promise<void> {
    candidate.revision = this.#state.revision + 1
    const saved = await this.#deps.queueStore.save(this.#deps.workspaceId, candidate)
    if (options.clearPersistenceError === true) {
      this.#persistenceError = undefined
    }
    this.#state = saved
    if (options.broadcast !== false) this.#broadcastQueue()
  }

  /**
   * Stops scheduling immediately in memory and emits a fault notification with an incremented
   * instance-scoped `eventSeq`, WITHOUT forging an unpersisted disk `revision` or claiming pause
   * was persisted to disk (architecture §4).
   */
  #handlePersistenceFailure(error: unknown): void {
    const detail = sanitizeQueueText(error instanceof Error ? error.message : String(error)) ?? '写入队列文件失败'
    this.#persistenceError = detail
    this.#deps.log(`preprocess queue persistence failed: ${detail}`)
    this.#broadcastQueue()
  }

  #currentSnapshot(): PreprocessQueueSnapshot {
    return toQueueSnapshot(this.#state, {
      eventSeq: this.#eventSeq,
      ...(this.#active === undefined ? {} : { activeItemId: this.#active.itemId }),
      ...(this.#corruptBackupPath === undefined ? {} : { corruptBackupPath: this.#corruptBackupPath }),
      ...(this.#unsupportedVersion === undefined ? {} : { unsupportedVersion: this.#unsupportedVersion }),
      ...(this.#persistenceError === undefined ? {} : { persistenceError: this.#persistenceError }),
      liveStages: this.#liveStages,
    })
  }

  #broadcastQueue(): void {
    if (this.#closing) return
    this.#eventSeq += 1
    try {
      this.#deps.onQueueChanged(this.#currentSnapshot())
    } catch (error) {
      this.#deps.log(`preprocess queue listener failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  async #waitForSafePause(timeoutMs: number): Promise<void> {
    if ((this.#state.mode === 'paused' || this.#persistenceError !== undefined) && this.#active === undefined) return
    await new Promise<void>((resolve, reject) => {
      const done = (): void => {
        if ((this.#state.mode === 'paused' || this.#persistenceError !== undefined) && this.#active === undefined) {
          clearTimeout(timer)
          this.#pauseWaiters.delete(done)
          resolve()
        }
      }
      const timer = setTimeout(() => {
        this.#pauseWaiters.delete(done)
        reject(new MaterialStoreError('conflict', '暂停等待超时：当前步骤尚未保存完成，请继续等待或显式取消'))
      }, timeoutMs)
      this.#pauseWaiters.add(done)
      done()
    })
  }

  #notifyPauseWaitersIfSettled(): void {
    if ((this.#state.mode === 'paused' || this.#persistenceError !== undefined) && this.#active === undefined) {
      for (const resolve of [...this.#pauseWaiters]) resolve()
    }
  }

  #notifyCancelWaiters(materialId: string): void {
    const set = this.#cancelWaiters.get(materialId)
    if (set === undefined) return
    this.#cancelWaiters.delete(materialId)
    for (const resolve of set) resolve()
  }

  async #releaseOwner(): Promise<void> {
    const lease = this.#ownerLease
    this.#ownerLease = null
    this.#owned = false
    if (lease !== null) await lease.release().catch(() => undefined)
  }

  #runOp<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#opQueue.then(operation, operation)
    this.#opQueue = next.catch(() => undefined)
    return next
  }
}
