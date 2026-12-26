/**
 * Typed access to the `preprocess/*` contract from `@folio/server/gateway`.
 */
import type {
  GatewayParams,
  GatewayResult,
  PreprocessBatchItemDisposition,
  PreprocessBatchReasonCode,
  PreprocessBatchReceiptItem,
  PreprocessBatchView,
  PreprocessConfirmationKind,
  PreprocessConfirmationTarget,
  PreprocessPreset,
  PreprocessProgressMessage,
  PreprocessQueueChangedMessage,
  PreprocessQueueItemState,
  PreprocessQueueItemView,
  PreprocessQueueMode,
  PreprocessQueueSnapshot,
  PreprocessResults,
  PreprocessStatus,
} from '@folio/server/gateway'
import type { GatewayClient } from './client.ts'

export type {
  PreprocessBatchItemDisposition,
  PreprocessBatchReasonCode,
  PreprocessBatchReceiptItem,
  PreprocessBatchView,
  PreprocessConfirmationKind,
  PreprocessConfirmationTarget,
  PreprocessPreset,
  PreprocessProgressMessage,
  PreprocessQueueChangedMessage,
  PreprocessQueueItemState,
  PreprocessQueueItemView,
  PreprocessQueueMode,
  PreprocessQueueSnapshot,
  PreprocessStatus,
}

export type PreprocessMethod = keyof PreprocessResults

export function isPreprocessProgress(message: { type: string }): message is PreprocessProgressMessage {
  return message.type === 'preprocess/progress'
}

export function isPreprocessQueueChanged(message: { type: string }): message is PreprocessQueueChangedMessage {
  return message.type === 'preprocess/queue/changed'
}

export type PreprocessStartMode = 'continue' | 'retry-failed' | 'restart'

export interface PreprocessStartInput {
  materialId: string
  presetId?: string
  mode?: PreprocessStartMode
  correctSubtitles?: boolean
  expectedTranscriptRevision?: string
}

/** Builds `preprocess/start` params consistently across TaskCard, StaleNotice and ImportDialog. */
export function buildPreprocessStartParams(input: PreprocessStartInput): {
  materialId: string
  presetId?: string
  mode?: PreprocessStartMode
  correctSubtitles?: boolean
  expectedTranscriptRevision?: string
} {
  return {
    materialId: input.materialId,
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(input.presetId === undefined ? {} : { presetId: input.presetId }),
    ...(input.correctSubtitles === undefined ? {} : { correctSubtitles: input.correctSubtitles }),
    ...(input.expectedTranscriptRevision === undefined ? {} : { expectedTranscriptRevision: input.expectedTranscriptRevision }),
  }
}

export async function preprocessRequest<M extends PreprocessMethod>(
  client: GatewayClient,
  method: M,
  params: GatewayParams<M>,
): Promise<GatewayResult<M>> {
  return client.request(method, params)
}
