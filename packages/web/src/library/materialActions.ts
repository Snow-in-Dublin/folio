import type { GatewayClient } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import { buildPreprocessStartParams, preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { t } from '../i18n/index.ts'
import type { MediaActions } from '../state/media.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'

export function isPreprocessing(status: PreprocessStatus | undefined): boolean {
  return status?.phase === 'running' || status?.phase === 'queued' || status?.phase === 'pausing' || status?.phase === 'paused'
}

export type RemoveOutcome = 'busy' | 'removed'

/** Removes a registered material. A queued, running, paused, or recoverable job is refused so the user cancels it first. */
export async function removeMaterial(client: GatewayClient, media: MediaActions, id: string, status?: PreprocessStatus): Promise<RemoveOutcome> {
  const state = media.read()
  const latest = status ?? state.jobs.get(id)
  const activeInQueue = state.queue?.items.some(
    item =>
      item.materialId === id
      && (item.state === 'queued' || item.state === 'running' || item.state === 'pausing' || item.state === 'paused' || item.state === 'interrupted'),
  ) === true
  if (isPreprocessing(latest) || activeInQueue) return 'busy'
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

/**
 * Reads the live `transcriptRevision` before opening a destructive restart confirmation modal.
 * Retries once on transient metadata fetch failure; falls back to cached revision only if both
 * live attempts fail, and returns `undefined` if no version is available so callers never submit
 * an unversioned destructive restart.
 */
export async function resolveRestartTranscriptRevision(
  client: Pick<GatewayClient, 'request'>,
  materialId: string,
  cachedRevision?: string,
): Promise<{ revision?: string; error?: unknown }> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const snapshot = await client.request('materials/get', { id: materialId })
      if (typeof snapshot.transcriptRevision === 'string' && snapshot.transcriptRevision.trim() !== '') {
        return { revision: snapshot.transcriptRevision.trim() }
      }
    } catch (error) {
      lastError = error
    }
  }
  const cached = cachedRevision?.trim()
  if (cached !== undefined && cached !== '') {
    return { revision: cached }
  }
  return { ...(lastError === undefined ? {} : { error: lastError }) }
}

/** Restart reprocesses (after the caller confirmed the cost). Ignore accepts the new fingerprint. */
export async function staleAction(
  client: GatewayClient,
  media: MediaActions,
  materialId: string,
  action: 'restart' | 'ignore',
  presets: readonly PreprocessPreset[],
  expectedTranscriptRevision?: string,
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
        expectedTranscriptRevision,
      }),
    )
    return
  }
  await client.request('materials/refresh', { id: materialId })
  await media.reloadMaterials()
}
