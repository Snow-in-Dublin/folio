import type { GatewayClient } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import { buildPreprocessStartParams, preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { t } from '../i18n/index.ts'
import type { MediaActions } from '../state/media.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'

export function isPreprocessing(status: PreprocessStatus | undefined): boolean {
  return status?.phase === 'running' || status?.phase === 'queued'
}

export type RemoveOutcome = 'busy' | 'removed'

/** Removes a registered material. A running job is refused so the user cancels it first. */
export async function removeMaterial(client: GatewayClient, media: MediaActions, id: string, status?: PreprocessStatus): Promise<RemoveOutcome> {
  const latest = status ?? media.read().jobs.get(id)
  if (isPreprocessing(latest)) return 'busy'
  try {
    await client.request('materials/remove', { id })
  } catch (error) {
    if (error instanceof GatewayRequestError && error.code === 'conflict') {
      throw new Error(t('library.removeRunningPlain'))
    }
    throw error
  }
  media.dropMaterial(id)
  return 'removed'
}

export function staleCopy(): string {
  return t('library.stale')
}

/** Restart reprocesses (after the caller confirmed the cost). Ignore accepts the new fingerprint. */
export async function staleAction(
  client: GatewayClient,
  media: MediaActions,
  materialId: string,
  action: 'restart' | 'ignore',
  presets: readonly PreprocessPreset[],
): Promise<void> {
  if (action === 'restart') {
    const chosen = presets.find(preset => preset.isDefault) ?? presets[0]
    await preprocessRequest(
      client,
      'preprocess/start',
      buildPreprocessStartParams({
        materialId,
        mode: 'restart',
        presetId: chosen?.id,
      }),
    )
    return
  }
  await client.request('materials/refresh', { id: materialId })
  await media.reloadMaterials()
}
