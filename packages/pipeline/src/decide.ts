import { PIPELINE_STAGES } from '@folio/shared'
import type { MaterialManifest, PipelineStage } from '@folio/shared'
import { hashStage } from './preset.ts'
import type { PipelinePreset } from './types.ts'

export type RerunAction =
  | { kind: 'conflict' }
  | { kind: 'reset-all' }
  | { kind: 'from'; stage: PipelineStage }

const ORDER = PIPELINE_STAGES

function indexOf(stage: PipelineStage): number {
  return ORDER.indexOf(stage)
}

/**
 * Where `start` should resume.
 * - source fingerprint changed → every stage
 * - a `done` stage whose hash still matches, and no upstream reset → skip
 * - hash changed → that stage and everything after it
 * - `running` with a different `runId` and a fresh heartbeat → conflict
 * - `running` with a stale heartbeat, `failed`, or `cancelled` → continue there
 */
export function decideRerun(input: {
  manifest: MaterialManifest
  preset: PipelinePreset
  sourceFingerprint: string | undefined
  nowMs: number
  heartbeatIntervalMs: number
  runId: string
}): RerunAction {
  const { manifest, preset } = input
  if (manifest.sourceFingerprint !== undefined && input.sourceFingerprint !== undefined && manifest.sourceFingerprint !== input.sourceFingerprint) {
    return { kind: 'reset-all' }
  }
  let from: PipelineStage | undefined
  for (const stage of ORDER) {
    const state = manifest.stages[stage]
    const status = state?.status ?? 'pending'
    const hash = manifest.stagePreset[stage]?.hash
    const current = hashStage(preset, stage)
    const hashMissing = (hash === undefined || hash === '') && (status === 'done' || status === 'skipped')
    const hashMismatch = hashMissing || (hash !== undefined && hash !== current)
    if (from !== undefined) break
    if (hashMismatch && (status === 'done' || status === 'skipped')) {
      from = stage
      break
    }
    if (status === 'done' || status === 'skipped') continue
    if (status === 'running') {
      const own = state?.runId === input.runId
      if (own) {
        from = stage
        break
      }
      const beat = state?.heartbeatAt === undefined ? 0 : Date.parse(state.heartbeatAt)
      const stale = !Number.isFinite(beat) || input.nowMs - beat > 2 * input.heartbeatIntervalMs
      if (!stale) return { kind: 'conflict' }
      from = stage
      break
    }
    from = stage
    break
  }
  if (from === undefined) return { kind: 'from', stage: 'index' }
  return { kind: 'from', stage: from }
}

/** Stages at and after `stage`, in order. */
export function stagesFrom(stage: PipelineStage): PipelineStage[] {
  return ORDER.slice(indexOf(stage))
}

/** True when every stage is `done` or `skipped` and the action would not rerun anything. */
export function nothingToRun(action: RerunAction, manifest: MaterialManifest): boolean {
  if (action.kind !== 'from') return false
  return stagesFrom(action.stage).every(stage => {
    const status = manifest.stages[stage]?.status
    return status === 'done' || status === 'skipped'
  })
}
