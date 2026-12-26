import { PIPELINE_STAGES } from '@folio/shared'
import type { MaterialManifest, PipelineStage } from '@folio/shared'
import type { ExternalCallOperation } from '@folio/pipeline'
import type { PreprocessConfirmationKind, PreprocessConfirmationTarget } from '../gateway.ts'
import type { MaterialStore } from './materials.ts'
import type { ManifestReadResult, MaterialReadResult, TranscriptRevisionReadResult } from './preprocess-admission.ts'
import { TERMINAL_ITEM_STATES, type PersistedBatch, type PersistedQueueItem } from './preprocess-queue-store.ts'

export interface LiveExecutionView {
  itemId: string
  attempt: number
  runId: string
}

export interface PendingOutcomeMatch {
  itemId: string
  attempt: number
  runId: string
}

export interface ReconcileEvidence {
  material: MaterialReadResult
  manifest: ManifestReadResult
  transcriptRevision?: TranscriptRevisionReadResult
  presetChanged: boolean
  doneAndCompatible: boolean
  completedArtifactsValid: boolean
  inFlightCallProvenCommitted: boolean
  failedStageError?: {
    stage: PipelineStage
    errorCode: string
    error: string
  }
}

export interface ReconcileItemInput {
  item: PersistedQueueItem
  batch: PersistedBatch | undefined
  trigger: 'startup' | 'in-process' | 'shutdown' | 'rebind' | 'confirm'
  liveExecution: LiveExecutionView | undefined
  hasMatchingPendingOutcome: boolean
  evidence: ReconcileEvidence
}

export type ReconcileDecision =
  | { kind: 'keep'; countsAsUnfinished: boolean }
  | { kind: 'apply_pending_outcome' }
  | { kind: 'cancel'; reason: string }
  | { kind: 'succeed' }
  | { kind: 'fail'; errorCode: string; error: string }
  | { kind: 'clear_inflight_and_interrupt'; preferNext: boolean }
  | {
      kind: 'interrupt'
      needsConfirmation: boolean
      confirmationKind?: PreprocessConfirmationKind
      confirmationReason?: string
      confirmationTarget?: PreprocessConfirmationTarget
      errorCode?: string
      error?: string
      keepInFlightCall?: boolean
      preferNext?: boolean
    }

/** Verifies every `done` stage listed in `manifest` has readable, valid artifacts on disk. */
export async function verifyCompletedArtifactsOnStore(
  store: MaterialStore,
  materialId: string,
  manifest: MaterialManifest,
): Promise<boolean> {
  const hasAnyDone = PIPELINE_STAGES.some(stage => manifest.stages[stage]?.status === 'done')
  if (!hasAnyDone) return false
  for (const stage of PIPELINE_STAGES) {
    const st = manifest.stages[stage]?.status
    if (st !== 'done' && st !== 'skipped') return false
  }
  try {
    if (manifest.stages.subtitles?.status === 'done') {
      await store.readTranscript(materialId)
    }
    if (manifest.stages.frames?.status === 'done') {
      await store.readFramesIndex(materialId)
    }
    if (manifest.stages.understanding?.status === 'done') {
      for (const chunk of manifest.chunks) {
        if (chunk.status !== 'done') return false
        await store.readChunk(materialId, chunk.n)
      }
    }
    if (manifest.stages.summary?.status === 'done') {
      await store.readOutline(materialId)
      await store.readSummary(materialId)
    }
    if (manifest.stages.index?.status === 'done') {
      await store.readIndex(materialId)
    }
    return true
  } catch {
    return false
  }
}

/**
 * Checks whether an in-flight external AI/ASR call recorded in the queue already has a matching
 * committed operation id and readable output artifact on disk (architecture §6).
 */
export async function isInFlightCallCommittedOnDisk(
  store: MaterialStore,
  materialId: string,
  manifest: MaterialManifest | undefined,
  call: ExternalCallOperation | undefined,
): Promise<boolean> {
  if (manifest === undefined || call === undefined) return false
  const key = call.chunk === undefined ? call.kind : `${call.kind}:${call.chunk}`
  const committed = manifest.committedOperations?.[key]
  if (committed !== undefined && committed.opId === call.opId) {
    try {
      if (call.kind === 'chunk-understanding' && call.chunk !== undefined) {
        const row = manifest.chunks.find(c => c.n === call.chunk)
        if (row?.status !== 'done') return false
        await store.readChunk(materialId, call.chunk)
        return true
      }
      if (call.kind === 'summarize') {
        if (manifest.stages.summary?.status !== 'done') return false
        await store.readOutline(materialId)
        await store.readSummary(materialId)
        return true
      }
      if (call.kind === 'transcribe') {
        if (manifest.subtitlesCheckpoint?.opId === call.opId) {
          const cp = await store.readSubtitlesCheckpoint(materialId)
          if (cp !== undefined) return true
        }
        if (manifest.stages.subtitles?.status === 'done') {
          await store.readTranscript(materialId)
          return true
        }
        return false
      }
      if (call.kind === 'subtitle-correction') {
        if (manifest.stages.subtitles?.status !== 'done') return false
        await store.readTranscript(materialId)
        return true
      }
    } catch {
      return false
    }
  }
  // Fallback for transcribe checkpoints written right before committedOperations was recorded.
  if (call.kind === 'transcribe' && manifest.subtitlesCheckpoint?.opId === call.opId) {
    try {
      const cp = await store.readSubtitlesCheckpoint(materialId)
      return cp !== undefined
    } catch {
      return false
    }
  }
  return false
}

/**
 * Unified pure recovery decision function shared by startup recovery, in-process persistence recovery,
 * workspace rebinding, and graceful shutdown (architecture §5).
 */
export function reconcileItem(input: ReconcileItemInput): ReconcileDecision {
  const { item, batch, trigger, liveExecution, hasMatchingPendingOutcome, evidence } = input

  // 1. Terminal states stay terminal.
  if (TERMINAL_ITEM_STATES.has(item.state)) {
    return { kind: 'keep', countsAsUnfinished: false }
  }

  // 2. Active executor in this process still owns this item.
  if (
    liveExecution !== undefined
    && liveExecution.itemId === item.id
    && liveExecution.attempt === item.attempt
    && liveExecution.runId === item.runId
  ) {
    return { kind: 'keep', countsAsUnfinished: true }
  }

  // 3. Pending outcome in memory must be committed before any re-dispatch.
  if (hasMatchingPendingOutcome) {
    return { kind: 'apply_pending_outcome' }
  }

  // For non-startup/non-rebind/non-confirm triggers (in-process fault recovery / shutdown),
  // only orphaned `running`/`pausing` items or items with unresolved `inFlightCall` that are NOT
  // already awaiting user confirmation need immediate reconciliation. Leaving already-prompted items
  // untouched during `in-process` ensures a pending `confirm-item` validates against the exact prompt shown.
  const isOrphanedRunning = item.state === 'running' || item.state === 'pausing'
  const hasInFlightCall = item.inFlightCall !== undefined || item.inFlightExternalCall !== undefined
  const alreadyWaitingConfirm = item.state === 'interrupted' && item.needsConfirmation === true
  if (
    (trigger === 'in-process' || trigger === 'shutdown')
    && (!isOrphanedRunning && (!hasInFlightCall || alreadyWaitingConfirm))
  ) {
    return { kind: 'keep', countsAsUnfinished: true }
  }

  // 4. Missing batch record.
  if (batch === undefined) {
    return { kind: 'cancel', reason: '批次记录不存在' }
  }

  // 5. Material registry check: ONLY confirmed missing cancels as removed; read errors keep the item!
  if (evidence.material.kind === 'missing') {
    return { kind: 'cancel', reason: '资料已从资料库移除' }
  }
  if (evidence.material.kind === 'error') {
    return {
      kind: 'interrupt',
      needsConfirmation: true,
      confirmationKind: 'read_error',
      errorCode: 'read_error',
      error: `读取资料记录失败：${evidence.material.message}`,
      confirmationReason: `暂时无法读取资料记录（${evidence.material.message}），任务已保留，可重试读取或取消`,
      keepInFlightCall: hasInFlightCall,
    }
  }
  const material = evidence.material.material

  // 6. Manifest I/O error keeps the item and prompts retry read.
  if (evidence.manifest.kind === 'io_error') {
    return {
      kind: 'interrupt',
      needsConfirmation: true,
      confirmationKind: 'read_error',
      errorCode: 'read_error',
      error: `读取预处理记录失败：${evidence.manifest.message}`,
      confirmationReason: `暂时无法读取预处理记录（${evidence.manifest.message}），任务已保留，可重试读取或取消`,
      keepInFlightCall: hasInFlightCall,
    }
  }

  // 7. Startup/rebind/confirm preset drift check.
  if ((trigger === 'startup' || trigger === 'rebind' || trigger === 'confirm') && evidence.presetChanged) {
    return {
      kind: 'fail',
      errorCode: 'preset_changed',
      error: '重启后检测到处理预设已变更或失效，已停止自动执行，请重新提交确认',
    }
  }

  // 8. Startup/rebind/confirm source fingerprint drift check.
  if ((trigger === 'startup' || trigger === 'rebind' || trigger === 'confirm') && (material.stale || material.fingerprint !== item.sourceFingerprint)) {
    return {
      kind: 'fail',
      errorCode: 'stale_source',
      error: '重启后检测到视频源文件已变化，请先确认处理方式',
    }
  }

  const manifest = evidence.manifest.kind === 'ok' ? evidence.manifest.manifest : undefined
  const matchingExecution =
    manifest?.execution !== undefined
    && manifest.execution.itemId === item.id
    && manifest.execution.attempt === item.attempt
      ? manifest.execution
      : undefined

  // 9. v1 -> v2 migration authorization check (architecture §7).
  // Legacy restart/overwrite items without v2 authorization or execution evidence must wait for explicit confirmation.
  if (item.legacyMigrationNeedsConfirm === true && matchingExecution === undefined) {
    if (evidence.transcriptRevision?.kind === 'error') {
      return {
        kind: 'interrupt',
        needsConfirmation: true,
        confirmationKind: 'read_error',
        errorCode: 'read_error',
        error: `读取字幕版本失败：${evidence.transcriptRevision.message}`,
        confirmationReason: `迁移后暂时无法读取字幕版本（${evidence.transcriptRevision.message}），请重试读取或取消任务`,
        keepInFlightCall: hasInFlightCall,
      }
    }
    const liveRev = evidence.transcriptRevision?.kind === 'ok' ? evidence.transcriptRevision.revision : undefined
    return {
      kind: 'interrupt',
      needsConfirmation: true,
      confirmationKind: 'legacy_migration_authorization',
      errorCode: 'legacy_migration_authorization',
      confirmationTarget: liveRev === undefined ? undefined : { transcriptRevision: liveRev },
      confirmationReason: item.legacyRestartApplied === true
        ? '旧版本队列迁移：该重新处理任务缺少本轮执行记录与字幕覆盖授权，未自动清理或判成功，请核对后确认是否继续'
        : '旧版本队列迁移：该覆盖或字幕改写任务缺少字幕版本授权，请核对当前字幕后再确认是否继续',
      keepInFlightCall: hasInFlightCall,
    }
  }

  // 10. Pending external call check (architecture §5 & §6).
  if (hasInFlightCall) {
    if (evidence.inFlightCallProvenCommitted) {
      if (matchingExecution?.phase === 'completed' && evidence.completedArtifactsValid) {
        return { kind: 'succeed' }
      }
      return {
        kind: 'clear_inflight_and_interrupt',
        preferNext: !item.userPaused,
      }
    }
    return {
      kind: 'interrupt',
      needsConfirmation: true,
      confirmationKind: 'unknown_external_call',
      confirmationReason:
        trigger === 'shutdown'
          ? '服务关闭时有外部 AI/语音请求尚未返回结果，请确认后再继续'
          : trigger === 'in-process'
            ? '上一次状态写入磁盘失败时存在未确认的外部请求，请核对后再确认是否继续'
            : '服务异常退出时有外部 AI/语音请求尚未返回结果，请核对后再确认是否继续',
      keepInFlightCall: true,
    }
  }

  // 11. This item+attempt already has authoritative `manifest.execution` evidence!
  if (matchingExecution !== undefined) {
    if (matchingExecution.phase === 'completed' && evidence.completedArtifactsValid) {
      return { kind: 'succeed' }
    }

    // Check transcript revision consistency before resuming resetting or unfinished subtitles.
    const baselineRev =
      matchingExecution.publishedTranscriptRevision
      ?? item.publishedTranscriptRevision
      ?? item.acceptedTranscriptRevision
    const subtitlesUnfinished = manifest?.stages.subtitles?.status !== 'done' && manifest?.stages.subtitles?.status !== 'skipped'
    if (baselineRev !== undefined && (matchingExecution.phase === 'resetting' || subtitlesUnfinished)) {
      if (evidence.transcriptRevision?.kind === 'error') {
        return {
          kind: 'interrupt',
          needsConfirmation: true,
          confirmationKind: 'read_error',
          errorCode: 'read_error',
          error: `读取字幕版本失败：${evidence.transcriptRevision.message}`,
          confirmationReason: `暂时无法读取字幕版本（${evidence.transcriptRevision.message}），请重试读取或取消任务`,
        }
      }
      if (evidence.transcriptRevision?.kind === 'ok' && evidence.transcriptRevision.revision !== baselineRev) {
        return {
          kind: 'interrupt',
          needsConfirmation: true,
          confirmationKind: 'transcript_conflict',
          errorCode: 'transcript_conflict',
          confirmationTarget: { transcriptRevision: evidence.transcriptRevision.revision },
          confirmationReason: '字幕内容已在任务确认后发生变化，已保留当前字幕和备份，请选择保留当前字幕或确认覆盖新版字幕',
        }
      }
    }

    if (isOrphanedRunning) {
      if (trigger === 'in-process' && evidence.failedStageError !== undefined) {
        return {
          kind: 'fail',
          errorCode: evidence.failedStageError.errorCode,
          error: evidence.failedStageError.error,
        }
      }
      // Both `resetting` (finish idempotent cleanup without external calls) and `prepared` (resume remaining stages)
      // return safely to interrupted/preferNext for recovery confirmation or resume.
      return {
        kind: 'interrupt',
        needsConfirmation: false,
        preferNext: !item.userPaused,
      }
    }
    return { kind: 'keep', countsAsUnfinished: true }
  }

  // 12. NO `manifest.execution` matching this `(item.id, item.attempt)`.
  if (item.mode === 'restart') {
    // CRITICAL INVARIANT (architecture §1 & §5): an old completed manifest NEVER proves a new `restart` succeeded!
    if (isOrphanedRunning || trigger === 'confirm') {
      // Dispatch intent was saved, but Runner crashed before writing `resetting`, or we are re-checking after a scoped confirm.
      // If storage is corrupt/unsupported or transcript cannot be verified, require confirmation;
      // otherwise preserve `mode: 'restart'` so Runner acquires and starts this round's reset.
      if (evidence.manifest.kind === 'corrupt' || evidence.manifest.kind === 'unsupported') {
        return {
          kind: 'interrupt',
          needsConfirmation: true,
          confirmationKind: 'read_error',
          errorCode: evidence.manifest.kind === 'corrupt' ? 'corrupt_manifest' : 'unsupported_manifest',
          confirmationReason: `无法判定旧预处理记录状态（${evidence.manifest.message}），请核对后再确认是否继续`,
        }
      }
      if (evidence.transcriptRevision?.kind === 'error') {
        return {
          kind: 'interrupt',
          needsConfirmation: true,
          confirmationKind: 'read_error',
          errorCode: 'read_error',
          error: `读取字幕版本失败：${evidence.transcriptRevision.message}`,
          confirmationReason: `暂时无法读取字幕版本（${evidence.transcriptRevision.message}），请重试读取或取消任务`,
        }
      }
      if (
        item.acceptedTranscriptRevision !== undefined
        && evidence.transcriptRevision?.kind === 'ok'
        && evidence.transcriptRevision.revision !== item.acceptedTranscriptRevision
      ) {
        return {
          kind: 'interrupt',
          needsConfirmation: true,
          confirmationKind: 'transcript_conflict',
          errorCode: 'transcript_conflict',
          confirmationTarget: { transcriptRevision: evidence.transcriptRevision.revision },
          confirmationReason: '字幕内容已在确认重做后发生变化，已保留当前字幕和备份，请选择保留当前字幕或确认覆盖新版字幕',
        }
      }
      if (isOrphanedRunning) {
        return {
          kind: 'interrupt',
          needsConfirmation: false,
          preferNext: !item.userPaused,
        }
      }
    }
    // Unstarted queued/paused/interrupted restart item stays waiting with its restart intent intact.
    return { kind: 'keep', countsAsUnfinished: true }
  }

  // Ordinary `continue` / `retry-failed` item without matching `manifest.execution`.
  if (isOrphanedRunning) {
    if (evidence.doneAndCompatible && evidence.completedArtifactsValid) {
      return { kind: 'succeed' }
    }
    if (trigger === 'in-process' && evidence.failedStageError !== undefined) {
      return {
        kind: 'fail',
        errorCode: evidence.failedStageError.errorCode,
        error: evidence.failedStageError.error,
      }
    }
    return {
      kind: 'interrupt',
      needsConfirmation: false,
      preferNext: !item.userPaused,
    }
  }

  return { kind: 'keep', countsAsUnfinished: true }
}
