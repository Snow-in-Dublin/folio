/**
 * Typed access to the `preprocess/*` contract appended at the end of `gateway.ts`.
 * Those methods are not in `GatewayMethod` yet (the server branch merges them), so the
 * web client sends them through this wrapper instead of the generated union.
 */
import type {
  PreprocessPreset,
  PreprocessProgressMessage,
  PreprocessResults,
  PreprocessStatus,
} from '@folio/server/gateway'
import type { GatewayClient } from './client.ts'
export type { PreprocessPreset, PreprocessProgressMessage, PreprocessStatus }

export type PreprocessMethod = keyof PreprocessResults

export function isPreprocessProgress(message: { type: string }): message is PreprocessProgressMessage {
  return message.type === 'preprocess/progress'
}


export type PreprocessStartMode = 'continue' | 'retry-failed' | 'restart'

export interface PreprocessStartInput {
  materialId: string
  presetId?: string
  mode?: PreprocessStartMode
  correctSubtitles?: boolean
}

/** Builds `preprocess/start` params consistently across TaskCard, StaleNotice and ImportDialog. */
export function buildPreprocessStartParams(input: PreprocessStartInput): {
  materialId: string
  presetId?: string
  mode?: PreprocessStartMode
  correctSubtitles?: boolean
} {
  return {
    materialId: input.materialId,
    ...(input.mode === undefined ? {} : { mode: input.mode }),
    ...(input.presetId === undefined ? {} : { presetId: input.presetId }),
    ...(input.correctSubtitles === undefined ? {} : { correctSubtitles: input.correctSubtitles }),
  }
}

export async function preprocessRequest<M extends PreprocessMethod>(
  client: GatewayClient,
  method: M,
  params: M extends 'preprocess/start'
    ? { materialId: string; presetId?: string; mode?: 'continue' | 'retry-failed' | 'restart'; correctSubtitles?: boolean }
    : M extends 'preprocess/cancel'
      ? { materialId: string }
      : M extends 'preprocess/status'
        ? { materialId?: string }
        : Record<string, never>,
): Promise<PreprocessResults[M]> {
  return client.request(method as never, params as never) as Promise<PreprocessResults[M]>
}
