import { createHash, randomUUID } from 'node:crypto'
import path from 'node:path'
import { PIPELINE_STAGES } from '@folio/shared'
import type { MaterialManifest, Transcript } from '@folio/shared'
import { decideRerun, hashStage, nothingToRun } from '@folio/pipeline'
import type { PipelinePreset } from '@folio/pipeline'
import type { PreprocessBatchReceiptItem } from '../gateway.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { MaterialStore, MaterialStoreError, type RegisteredMaterial } from './materials.ts'
import {
  ACTIVE_ITEM_STATES,
  type PersistedQueueItem,
  type PersistedQueueState,
} from './preprocess-queue-store.ts'

export type MaterialReadResult =
  | { kind: 'found'; material: RegisteredMaterial }
  | { kind: 'missing' }
  | { kind: 'error'; message: string; error: unknown }

export type ManifestReadResult =
  | { kind: 'ok'; manifest: MaterialManifest }
  | { kind: 'missing' }
  | { kind: 'corrupt'; message: string }
  | { kind: 'unsupported'; message: string }
  | { kind: 'io_error'; message: string; error: unknown }

export type TranscriptReadResult =
  | { kind: 'ok'; transcript: Transcript }
  | { kind: 'missing' }
  | { kind: 'corrupt'; message: string }
  | { kind: 'io_error'; message: string; error: unknown }

export type TranscriptRevisionReadResult =
  | { kind: 'ok'; revision: string }
  | { kind: 'error'; message: string; error: unknown }

/** Distinguishes confirmed missing materials from temporary I/O or registry read errors. */
export async function readMaterialSafe(store: MaterialStore, materialId: string): Promise<MaterialReadResult> {
  try {
    const material = await store.get(materialId)
    if (material === undefined) return { kind: 'missing' }
    return { kind: 'found', material }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'error', message, error }
  }
}

/** Distinguishes absent, corrupt, newer-version, and transient I/O errors when reading manifest.json. */
export async function readManifestSafe(store: MaterialStore, materialId: string): Promise<ManifestReadResult> {
  try {
    return { kind: 'ok', manifest: await store.readManifest(materialId) }
  } catch (error) {
    if (error instanceof MaterialStoreError) {
      if (error.code === 'not_found' || error.code === 'not_ready') return { kind: 'missing' }
      if (error.code === 'corrupt') return { kind: 'corrupt', message: error.message }
      if (error.code === 'unsupported') return { kind: 'unsupported', message: error.message }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'io_error', message, error }
  }
}

export async function readTranscriptSafe(store: MaterialStore, materialId: string): Promise<TranscriptReadResult> {
  try {
    return { kind: 'ok', transcript: await store.readTranscript(materialId) }
  } catch (error) {
    if (error instanceof MaterialStoreError) {
      if (error.code === 'not_found' || error.code === 'not_ready') return { kind: 'missing' }
      if (error.code === 'corrupt' || error.code === 'unsupported') return { kind: 'corrupt', message: error.message }
    }
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'io_error', message, error }
  }
}

/** Reads `transcriptRevision(materialId)` without ever swallowing failures. */
export async function readTranscriptRevisionSafe(store: MaterialStore, materialId: string): Promise<TranscriptRevisionReadResult> {
  try {
    const revision = await store.transcriptRevision(materialId)
    return { kind: 'ok', revision }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { kind: 'error', message, error }
  }
}

export interface AdmissionEnv {
  workspace: () => Workspace
  materials: MaterialStore
  hasUnderstandingAi: () => boolean
  hasSummaryAi: () => boolean
  hasTranscribe: () => boolean
  asrConfigSignature?: () => string | undefined
}

export async function computeEffectivePreset(
  env: AdmissionEnv,
  material: RegisteredMaterial,
  manifest: MaterialManifest | undefined,
  basePreset: PipelinePreset,
): Promise<PipelinePreset> {
  const relativeVideo = material.path
  const dir = path.posix.dirname(relativeVideo)
  const entries = await env
    .workspace()
    .list(dir === '.' ? '' : dir)
    .then(listing => listing.entries.map(e => e.name))
    .catch(() => [] as string[])
  const slash = relativeVideo.lastIndexOf('/')
  const stem = (slash < 0 ? relativeVideo : relativeVideo.slice(slash + 1)).replace(/\.[^.]+$/, '').toLowerCase()
  const described: { name: string; size: number; mtimeMs: number }[] = []
  for (const name of entries) {
    if (!name.toLowerCase().startsWith(stem)) continue
    if (!/\.(srt|vtt|ass|ssa)$/i.test(name)) continue
    const rel = slash < 0 ? name : `${relativeVideo.slice(0, slash)}/${name}`
    try {
      const file = await env.workspace().read(rel, 'base64')
      described.push({ name: rel, size: file.size, mtimeMs: file.mtimeMs })
    } catch {
      // Ignore unreadable sidecar in preflight hash.
    }
  }
  const embedded = (manifest?.probe?.subtitles ?? []).map(stream => ({
    index: stream.index,
    codec: stream.codec,
    language: stream.language,
  }))
  const hasAsr = env.hasTranscribe()
  const asrSig = hasAsr ? env.asrConfigSignature?.() : undefined
  const hash = createHash('sha256')
    .update(JSON.stringify({ described, embedded, asr: hasAsr }))
    .digest('hex')
  return {
    ...basePreset,
    subtitleSources: hash.slice(0, 16),
    transcribe: hasAsr,
    ...(asrSig === undefined ? {} : { asrConfigSignature: asrSig }),
    buildIndex: true,
  }
}

export function isManifestDoneAndCompatible(
  env: Pick<AdmissionEnv, 'hasUnderstandingAi' | 'hasSummaryAi'>,
  material: RegisteredMaterial,
  manifest: MaterialManifest,
  effectivePreset: PipelinePreset,
): boolean {
  if (manifest.sourceFingerprint !== undefined && manifest.sourceFingerprint !== material.fingerprint) return false
  const hasAnyDone = PIPELINE_STAGES.some(stage => manifest.stages[stage]?.status === 'done')
  if (!hasAnyDone) return false
  for (const stage of PIPELINE_STAGES) {
    const status = manifest.stages[stage]?.status
    if (status !== 'done' && status !== 'skipped') return false
    const recordedHash = manifest.stagePreset[stage]?.hash
    if (recordedHash === undefined || recordedHash !== hashStage(effectivePreset, stage)) return false
    if (stage === 'understanding' && status === 'skipped' && env.hasUnderstandingAi()) return false
    if (stage === 'summary' && status === 'skipped' && env.hasSummaryAi()) return false
  }
  const decision = decideRerun({
    manifest,
    preset: effectivePreset,
    sourceFingerprint: material.fingerprint,
    nowMs: Date.now(),
    heartbeatIntervalMs: 5_000,
    runId: 'preflight',
  })
  return nothingToRun(decision, manifest)
}

export function wouldOverwriteManualTranscript(
  material: RegisteredMaterial,
  manifest: MaterialManifest | undefined,
  transcript: Transcript | undefined,
  effectivePreset: PipelinePreset,
  mode: 'continue' | 'retry-failed' | 'restart',
): boolean {
  if (transcript?.corrected?.by !== 'manual') return false
  if (mode === 'restart') return true
  if (manifest === undefined) return true
  const decision = decideRerun({
    manifest,
    preset: effectivePreset,
    sourceFingerprint: material.fingerprint,
    nowMs: Date.now(),
    heartbeatIntervalMs: 5_000,
    runId: 'preflight',
  })
  if (decision.kind === 'reset-all') return true
  if (decision.kind === 'from') {
    const subIdx = PIPELINE_STAGES.indexOf('subtitles')
    const startIdx = PIPELINE_STAGES.indexOf(decision.stage)
    if (startIdx <= subIdx) {
      const subStatus = manifest.stages.subtitles?.status
      const subHash = manifest.stagePreset.subtitles?.hash
      if (subStatus !== 'done' || subHash !== hashStage(effectivePreset, 'subtitles')) return true
    }
  }
  return false
}

export interface AdmitMaterialInput {
  materialId: string
  basePreset: PipelinePreset
  mode: 'continue' | 'retry-failed' | 'restart'
  source: 'batch' | 'single' | 'import'
  expectedTranscriptRevision?: string
  state: PersistedQueueState
  batchId: string
  order: number
  now: number
}

export type AdmitMaterialResult =
  | {
      kind: 'accepted'
      material: RegisteredMaterial
      item: PersistedQueueItem
      receipt: PreprocessBatchReceiptItem
    }
  | {
      kind: 'existing_active'
      existing: PersistedQueueItem
      receipt: PreprocessBatchReceiptItem
    }
  | {
      kind: 'skipped' | 'rejected'
      receipt: PreprocessBatchReceiptItem
      /** Used by legacy `preprocess/start` for corrupt/unsupported manifest immediate status reporting. */
      immediateError?: string
      /** When set on single-video admission, throws this error instead of silently continuing. */
      throwError?: MaterialStoreError
    }

/**
 * Unified admission & authorization check shared by single-video (`preprocess/start`)
 * and batch/import (`preprocess/batch/create`) entrypoints.
 * Freezes `acceptedTranscriptRevision` and non-secret `asrConfigSignature` at admission time.
 */
export async function admitMaterial(
  env: AdmissionEnv,
  input: AdmitMaterialInput,
): Promise<AdmitMaterialResult> {
  const { materialId, basePreset, mode, source, expectedTranscriptRevision, state, batchId, order, now } = input

  const matRead = await readMaterialSafe(env.materials, materialId)
  if (matRead.kind === 'error') {
    const reason = `读取资料记录失败：${matRead.message}`
    return {
      kind: 'rejected',
      receipt: { materialId, disposition: 'rejected', reasonCode: 'read_error', reason },
      throwError: new MaterialStoreError('internal', reason),
    }
  }
  if (matRead.kind === 'missing') {
    return {
      kind: 'rejected',
      receipt: { materialId, disposition: 'rejected', reasonCode: 'not_found', reason: '资料不存在或已移除' },
      throwError: new MaterialStoreError('not_found', `no such material: ${materialId}`),
    }
  }
  const material = matRead.material

  if (material.kind !== 'video') {
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'not_video',
        reason: '仅支持批量预处理视频资料',
      },
      throwError: new MaterialStoreError('not_a_video', `not a video material: ${materialId}`),
    }
  }

  // Deduplicate against any existing active item in this workspace queue.
  const active = state.items.find(item => item.materialId === materialId && ACTIVE_ITEM_STATES.has(item.state))
  if (active !== undefined) {
    return {
      kind: 'existing_active',
      existing: active,
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'skipped',
        existingItemId: active.id,
        existingBatchId: active.batchId,
        reasonCode: 'already_in_queue',
        reason: '已在后台队列中',
      },
    }
  }

  // Check source file availability for batch/import (single video checks source during execution / route).
  if (source !== 'single') {
    try {
      await env.materials.sourcePath(materialId)
    } catch {
      return {
        kind: 'rejected',
        receipt: {
          materialId,
          title: material.title,
          path: material.path,
          disposition: 'rejected',
          reasonCode: 'missing_source',
          reason: '找不到视频源文件，请先重新定位或检查文件',
        },
      }
    }
    if (material.stale) {
      return {
        kind: 'rejected',
        receipt: {
          materialId,
          title: material.title,
          path: material.path,
          disposition: 'rejected',
          reasonCode: 'stale_source',
          reason: '视频源文件已变化，请先在资料库中确认保留或重新处理',
        },
      }
    }
  }

  const manifestRead = await readManifestSafe(env.materials, materialId)
  if (manifestRead.kind === 'io_error') {
    const reason = `暂时无法读取预处理记录：${manifestRead.message}`
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'read_error',
        reason,
      },
      throwError: new MaterialStoreError('internal', reason),
    }
  }
  if (manifestRead.kind === 'unsupported') {
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'unsupported_manifest',
        reason: '预处理记录由更新版本写入，请升级后再处理',
      },
      immediateError: `素材 ${materialId} 的 manifest 版本不受支持`,
    }
  }
  if (manifestRead.kind === 'corrupt' && (source !== 'single' || mode !== 'restart')) {
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'corrupt_manifest',
        reason: '预处理记录已损坏，请在单项详情中手动重新处理',
      },
      immediateError: `素材 ${materialId} 的 manifest 已损坏，未自动重置；需要时传入 resetCorruptManifest`,
    }
  }

  // Architecture §3 Step 1: read `MaterialStore.transcriptRevision(id)` and freeze it into the item.
  // Failure to read transcript revision must fail admission rather than proceeding unguarded.
  const revRead = await readTranscriptRevisionSafe(env.materials, materialId)
  if (revRead.kind === 'error') {
    const reason = `读取字幕版本失败，已阻止任务受理：${revRead.message}`
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'read_error',
        reason,
      },
      throwError: new MaterialStoreError('internal', reason),
    }
  }
  const currentTranscriptRevision = revRead.revision

  const trRead = await readTranscriptSafe(env.materials, materialId)
  if (trRead.kind === 'io_error') {
    const reason = `读取字幕文件失败：${trRead.message}`
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'read_error',
        reason,
      },
      throwError: new MaterialStoreError('internal', reason),
    }
  }
  const transcript = trRead.kind === 'ok' ? trRead.transcript : undefined
  const hasExistingTranscript = trRead.kind === 'ok' || trRead.kind === 'corrupt'

  const manifest = manifestRead.kind === 'ok' ? manifestRead.manifest : undefined
  const effectivePreset = await computeEffectivePreset(env, material, manifest, basePreset)

  // Architecture §3 (U2): any destructive restart/overwrite that would replace an existing transcript
  // MUST carry the user-confirmed `expectedTranscriptRevision`. Missing or stale versions are rejected
  // without creating a queue item or starting destructive reset.
  const requiresTranscriptAuthorization =
    (mode === 'restart' && hasExistingTranscript)
    || (source === 'single' && wouldOverwriteManualTranscript(material, manifest, transcript, effectivePreset, mode))
  const normalizedExpectedRev = expectedTranscriptRevision?.trim()
  if (requiresTranscriptAuthorization && (normalizedExpectedRev === undefined || normalizedExpectedRev === '')) {
    const reason = '重新处理会覆盖现有字幕，缺少字幕版本授权，请先读取当前字幕版本后再确认'
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'transcript_conflict',
        reason,
      },
      throwError: new MaterialStoreError('conflict', reason),
    }
  }

  if (normalizedExpectedRev !== undefined && normalizedExpectedRev !== '' && normalizedExpectedRev !== currentTranscriptRevision) {
    const reason = '字幕版本已在确认弹窗打开期间更新，请核对新版字幕后重新确认'
    return {
      kind: 'rejected',
      receipt: {
        materialId,
        title: material.title,
        path: material.path,
        disposition: 'rejected',
        reasonCode: 'transcript_conflict',
        reason,
      },
      throwError: new MaterialStoreError('conflict', reason),
    }
  }

  // Ordinary batch/import protects manual subtitles and never borrows single-item overwrite permission.
  if (source !== 'single') {
    if (wouldOverwriteManualTranscript(material, manifest, transcript, effectivePreset, mode)) {
      return {
        kind: 'rejected',
        receipt: {
          materialId,
          title: material.title,
          path: material.path,
          disposition: 'rejected',
          reasonCode: 'manual_transcript_conflict',
          reason: '包含人工校正字幕，当前配置会重新生成字幕，请先在视频中确认处理',
        },
      }
    }
    if (mode === 'continue' && manifest !== undefined && isManifestDoneAndCompatible(env, material, manifest, effectivePreset)) {
      return {
        kind: 'skipped',
        receipt: {
          materialId,
          title: material.title,
          path: material.path,
          disposition: 'skipped',
          reasonCode: 'already_done',
          reason: '已完成且配置兼容，已跳过',
        },
      }
    }
  }

  const itemId = `item-${randomUUID()}`
  const asrSig = env.hasTranscribe() ? env.asrConfigSignature?.() : undefined
  const item: PersistedQueueItem = {
    id: itemId,
    batchId,
    materialId,
    title: material.title,
    path: material.path,
    order,
    state: 'queued',
    userPaused: false,
    attempt: 1,
    mode,
    sourceFingerprint: material.fingerprint,
    acceptedTranscriptRevision: currentTranscriptRevision,
    ...(asrSig === undefined ? {} : { asrConfigSignature: asrSig }),
    createdAt: now,
    updatedAt: now,
  }

  return {
    kind: 'accepted',
    material,
    item,
    receipt: {
      materialId,
      title: material.title,
      path: material.path,
      disposition: 'accepted',
      itemId,
    },
  }
}
