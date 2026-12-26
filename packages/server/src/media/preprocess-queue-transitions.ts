import type { ExternalCallKind, ExternalCallOperation } from '@folio/pipeline'
import type { PipelineStage } from '@folio/shared'
import type { PreprocessConfirmationKind, PreprocessConfirmationTarget } from '../gateway.ts'
import { MaterialStoreError } from './materials.ts'
import {
  ACTIVE_ITEM_STATES,
  TERMINAL_ITEM_STATES,
  sanitizeQueueText,
  type PersistedQueueItem,
  type PersistedQueueState,
} from './preprocess-queue-store.ts'

const RERUN_ASR_CONFIRM_KINDS = new Set<PreprocessConfirmationKind>([
  'checkpoint_corrupt',
  'checkpoint_missing',
  'asr_config_changed',
  'checkpoint_archive_failed',
])

const RERUN_ASR_ERROR_CODES = new Set([
  'checkpoint_corrupt',
  'checkpoint_missing',
  'asr_config_changed',
  'checkpoint_archive_failed',
])

export const RECOVERABLE_PAUSE_REASONS = new Set([
  'auth_error',
  'quota_error',
  'config_error',
  'persist_error',
  'read_error',
])

export function hasOtherActiveItem(
  items: readonly PersistedQueueItem[],
  materialId: string,
  excludeItemId: string,
): boolean {
  return items.some(
    item => item.id !== excludeItemId && item.materialId === materialId && ACTIVE_ITEM_STATES.has(item.state),
  )
}

export function clearConfirmationPromptFields(row: PersistedQueueItem): void {
  row.needsConfirmation = undefined
  row.confirmationKind = undefined
  row.confirmationReason = undefined
  row.confirmationTarget = undefined
}

export function clearTransientItemFields(row: PersistedQueueItem): void {
  clearConfirmationPromptFields(row)
  row.inFlightCall = undefined
  row.inFlightExternalCall = undefined
  row.confirmedReRunAsr = undefined
  row.confirmedAsrConfigSignature = undefined
}

/**
 * Restores queue mode according to persisted `userPaused` intent after a transient fault
 * or recovery gate clears. Never automatically clears an explicit user pause.
 */
export function restoreQueueModeFromUserIntent(state: PersistedQueueState): void {
  if (state.userPaused === true) {
    state.mode = 'paused'
    state.pauseReason = state.userPauseReason ?? 'user'
    state.pauseDetail = state.pauseReason === 'workspace_switch' ? '为切换工作区暂停队列' : undefined
  } else {
    state.mode = 'running'
    state.pauseReason = undefined
    state.pauseDetail = undefined
  }
}

export function transitionItemToSucceeded(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
): void {
  row.state = 'succeeded'
  row.userPaused = false
  row.finishedAt = now
  row.updatedAt = now
  row.error = undefined
  row.errorCode = undefined
  row.skipReason = undefined
  row.legacyMigrationNeedsConfirm = undefined
  row.legacyRestartApplied = undefined
  clearTransientItemFields(row)
  if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
}

export function transitionItemToCancelled(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  skipReason?: string,
): void {
  row.state = 'cancelled'
  row.userPaused = false
  row.finishedAt = now
  row.updatedAt = now
  if (skipReason !== undefined) row.skipReason = sanitizeQueueText(skipReason)
  row.legacyMigrationNeedsConfirm = undefined
  row.legacyRestartApplied = undefined
  clearTransientItemFields(row)
  if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
}

export function transitionItemToFailed(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  options: { errorCode: string; error: string },
): void {
  row.state = 'failed'
  row.userPaused = false
  row.errorCode = options.errorCode
  row.error = sanitizeQueueText(options.error)
  row.finishedAt = now
  row.updatedAt = now
  row.legacyMigrationNeedsConfirm = undefined
  row.legacyRestartApplied = undefined
  clearTransientItemFields(row)
  if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
}

export function transitionItemToSkipped(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  skipReason: string,
): void {
  row.state = 'skipped'
  row.userPaused = false
  row.skipReason = sanitizeQueueText(skipReason)
  row.finishedAt = now
  row.updatedAt = now
  row.legacyMigrationNeedsConfirm = undefined
  row.legacyRestartApplied = undefined
  clearTransientItemFields(row)
  if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
}

export function transitionItemToPausedSafe(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  options: { stage?: PipelineStage } = {},
): void {
  clearTransientItemFields(row)
  row.updatedAt = now
  if (options.stage !== undefined) row.stage = options.stage
  if (row.userPaused) {
    row.state = 'paused'
    if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
  } else {
    row.state = 'queued'
    state.preferredNextItemId = row.id
  }
}

export function transitionItemToInterrupted(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  options: {
    stage?: PipelineStage
    needsConfirmation?: boolean
    confirmationKind?: PreprocessConfirmationKind
    confirmationReason?: string
    confirmationTarget?: PreprocessConfirmationTarget
    inFlightCall?: ExternalCallOperation
    inFlightExternalCall?: ExternalCallKind
    errorCode?: string
    error?: string
    preferNext?: boolean
  } = {},
): void {
  row.state = row.userPaused ? 'paused' : 'interrupted'
  row.updatedAt = now
  if (options.stage !== undefined) row.stage = options.stage
  row.errorCode = options.errorCode
  row.error = sanitizeQueueText(options.error)
  row.inFlightCall = options.inFlightCall
  row.inFlightExternalCall = options.inFlightCall?.kind ?? options.inFlightExternalCall
  row.confirmedReRunAsr = undefined
  row.confirmedAsrConfigSignature = undefined
  if (options.needsConfirmation === true) {
    row.needsConfirmation = true
    row.confirmationKind = options.confirmationKind
    row.confirmationReason = sanitizeQueueText(options.confirmationReason)
    row.confirmationTarget = options.confirmationTarget
    if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
  } else {
    row.needsConfirmation = undefined
    row.confirmationKind = undefined
    row.confirmationReason = undefined
    row.confirmationTarget = undefined
    if (options.preferNext === true && !row.userPaused) {
      state.preferredNextItemId = row.id
    }
  }
}

export interface ConfirmItemVerification {
  requestedKind?: PreprocessConfirmationKind
  requestedTranscriptRevision?: string
  requestedAsrConfigSignature?: string
  currentTranscriptRevision?: string
  currentAsrConfigSignature?: string
  checkpointAsrConfigSignature?: string
  materialReadable?: boolean
}

export type ConfirmItemResult =
  | { kind: 'confirmed' }
  | { kind: 'refresh_conflict'; message: string }

/**
 * Validates and transitions a recoverable item awaiting user confirmation back into the queue.
 * Rejects terminal items (e.g. cancelled/succeeded), stale confirmations, duplicate active items,
 * and version/config drift that occurred while the confirmation prompt was open.
 */
export function confirmItemForResume(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  verification: ConfirmItemVerification = {},
): ConfirmItemResult {
  if (TERMINAL_ITEM_STATES.has(row.state)) {
    throw new MaterialStoreError('conflict', '该任务项已结束，无法通过过期确认重新加入队列')
  }
  if (row.needsConfirmation !== true && row.state !== 'interrupted') {
    throw new MaterialStoreError('conflict', '该任务项当前无需确认或状态已变化')
  }
  if (hasOtherActiveItem(state.items, row.materialId, row.id)) {
    throw new MaterialStoreError('conflict', '该视频当前已在后台队列中，无法重复激活')
  }

  const kind = row.confirmationKind
  if (verification.requestedKind !== undefined && kind !== undefined && verification.requestedKind !== kind) {
    throw new MaterialStoreError('conflict', '该任务项的确认原因已变化，请刷新后重试')
  }

  // Re-verify live transcript revision for transcript overwrite or legacy migration confirmations.
  if (kind === 'transcript_conflict' || kind === 'legacy_migration_authorization') {
    const liveRev = verification.currentTranscriptRevision
    if (liveRev === undefined) {
      throw new MaterialStoreError('conflict', '无法读取当前字幕版本，请稍后重试')
    }
    const expectedFromReq = verification.requestedTranscriptRevision
    const expectedFromRow = row.confirmationTarget?.transcriptRevision
    if (
      (expectedFromReq !== undefined && expectedFromReq !== liveRev)
      || (expectedFromRow !== undefined && expectedFromRow !== liveRev)
    ) {
      row.confirmationTarget = { ...(row.confirmationTarget ?? {}), transcriptRevision: liveRev }
      row.confirmationReason = sanitizeQueueText('字幕版本在确认期间再次发生变化，请核对新版字幕后重新确认')
      row.updatedAt = now
      return {
        kind: 'refresh_conflict',
        message: '字幕版本在确认期间再次发生变化，已刷新提示，请核对新版字幕后重新确认',
      }
    }
    row.acceptedTranscriptRevision = liveRev
    row.legacyMigrationNeedsConfirm = undefined
    row.legacyRestartApplied = undefined
  }

  // Re-verify live ASR config signature for ASR config-change confirmations.
  // If the user restored the checkpoint's original ASR config, allow resuming immediately WITHOUT
  // granting `confirmedReRunAsr` so the existing checkpoint is reused with zero extra ASR calls.
  // If the config drifted to a DIFFERENT new config while the prompt was open, refresh & reject.
  let restoredOriginalAsrConfig = false
  if (kind === 'asr_config_changed') {
    const liveSig = verification.currentAsrConfigSignature
    const checkpointSig = verification.checkpointAsrConfigSignature
    if (checkpointSig !== undefined && liveSig === checkpointSig) {
      restoredOriginalAsrConfig = true
    } else {
      const expectedFromReq = verification.requestedAsrConfigSignature
      const expectedFromRow = row.confirmationTarget?.asrConfigSignature
      if (
        (expectedFromReq !== undefined && expectedFromReq !== liveSig)
        || (expectedFromRow !== undefined && expectedFromRow !== liveSig)
      ) {
        row.confirmationTarget = {
          ...(row.confirmationTarget ?? {}),
          ...(liveSig === undefined ? {} : { asrConfigSignature: liveSig }),
        }
        row.confirmationReason = sanitizeQueueText('语音转写配置在确认期间再次发生变化，请核对当前配置后重新确认')
        row.updatedAt = now
        return {
          kind: 'refresh_conflict',
          message: '语音转写配置在确认期间再次发生变化，已刷新提示，请核对当前配置后重新确认',
        }
      }
    }
  }

  // Temporary read errors only authorize retrying reads; verify storage is readable if checked.
  if (kind === 'read_error' && verification.materialReadable === false) {
    throw new MaterialStoreError('conflict', '资料存储仍暂时不可读，请恢复访问后重试读取')
  }

  const grantsReRunAsr =
    !restoredOriginalAsrConfig
    && (
      (kind !== undefined && RERUN_ASR_CONFIRM_KINDS.has(kind))
      || (kind === undefined && row.errorCode !== undefined && RERUN_ASR_ERROR_CODES.has(row.errorCode))
    )

  // Scoped confirmation: clear ONLY the prompt fields and the exact underlying risk that this
  // confirmation resolved. Unrelated pending facts (e.g. an unresolved `inFlightCall` on a legacy
  // migrated item, or `legacyMigrationNeedsConfirm` after resolving `read_error`) MUST stay intact
  // so the caller's post-confirm reconciliation surfaces each remaining risk independently!
  clearConfirmationPromptFields(row)
  row.confirmedReRunAsr = undefined
  row.confirmedAsrConfigSignature = undefined

  const clearsInFlightCall =
    kind === 'unknown_external_call'
    || (kind === undefined && !grantsReRunAsr && (row.inFlightCall !== undefined || row.inFlightExternalCall !== undefined))
  if (clearsInFlightCall) {
    row.inFlightCall = undefined
    row.inFlightExternalCall = undefined
  }
  if (grantsReRunAsr) {
    row.confirmedReRunAsr = true
    row.confirmedAsrConfigSignature = verification.currentAsrConfigSignature
  }
  row.error = undefined
  row.errorCode = undefined
  row.state = row.userPaused ? 'paused' : 'queued'
  row.updatedAt = now

  if (state.mode === 'paused' && (state.pauseReason === 'persist_error' || state.pauseReason === 'read_error')) {
    restoreQueueModeFromUserIntent(state)
  }
  return { kind: 'confirmed' }
}

export function requeueItemForRetry(
  state: PersistedQueueState,
  row: PersistedQueueItem,
  now: number,
  options: { acceptedTranscriptRevision?: string; asrConfigSignature?: string } = {},
): void {
  const wasFailed = row.state === 'failed'
  row.attempt += 1
  row.state = 'queued'
  row.userPaused = false
  row.mode = wasFailed ? 'retry-failed' : 'continue'
  row.error = undefined
  row.errorCode = undefined
  row.skipReason = undefined
  row.finishedAt = undefined
  row.legacyMigrationNeedsConfirm = undefined
  row.legacyRestartApplied = undefined
  if (options.acceptedTranscriptRevision !== undefined) {
    row.acceptedTranscriptRevision = options.acceptedTranscriptRevision
  }
  if (options.asrConfigSignature !== undefined) {
    row.asrConfigSignature = options.asrConfigSignature
  }
  clearTransientItemFields(row)
  row.updatedAt = now
  if (state.preferredNextItemId === row.id) state.preferredNextItemId = undefined
}

export function clearRecoverablePauseIfNeeded(state: PersistedQueueState): void {
  if (state.mode === 'paused' && state.pauseReason !== undefined && RECOVERABLE_PAUSE_REASONS.has(state.pauseReason)) {
    restoreQueueModeFromUserIntent(state)
  }
}

export function normalizeQueueModeAfterCancel(state: PersistedQueueState): void {
  const hasRemainingActive = state.items.some(item => ACTIVE_ITEM_STATES.has(item.state))
  if (!hasRemainingActive && state.mode === 'recovery-required') {
    restoreQueueModeFromUserIntent(state)
    state.preferredNextItemId = undefined
  }
}
