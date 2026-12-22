import type { GatewayResult } from '../gateway/types.ts'
import { defaultStore, writeJson } from '../lib/storage.ts'

export type MaterialRow = GatewayResult<'materials/list'>['materials'][number]

/** Path (workspace-relative) to the registered material, and the reverse. */
export interface MaterialIndex {
  byPath: ReadonlyMap<string, MaterialRow>
  byId: ReadonlyMap<string, MaterialRow>
}

export function indexMaterials(rows: readonly MaterialRow[]): MaterialIndex {
  const byPath = new Map<string, MaterialRow>()
  const byId = new Map<string, MaterialRow>()
  for (const row of rows) {
    byPath.set(row.path, row)
    byId.set(row.id, row)
  }
  return { byPath, byId }
}

const PLAYBACK_KEY = 'wb.playback.v1'

export interface PlaybackPrefs {
  /** Last rate used; a video without its own entry starts here. */
  rate: number
  volume: number
  muted: boolean
  /** Per-material rates, keyed by material id. The user asked each video to remember its own. */
  rates?: Record<string, number>
}

const DEFAULT_PREFS: PlaybackPrefs = { rate: 1, volume: 1, muted: false }

export function readPrefs(): PlaybackPrefs {
  try {
    const raw = defaultStore()?.getItem(PLAYBACK_KEY)
    if (raw === null || raw === undefined) return { ...DEFAULT_PREFS }
    const parsed = JSON.parse(raw) as Partial<PlaybackPrefs>
    return {
      rate: typeof parsed.rate === 'number' && Number.isFinite(parsed.rate) && parsed.rate > 0 ? parsed.rate : 1,
      rates: parseRates(parsed.rates),
      volume: typeof parsed.volume === 'number' && Number.isFinite(parsed.volume) ? Math.min(1, Math.max(0, parsed.volume)) : 1,
      muted: parsed.muted === true,
    }
  } catch {
    return { ...DEFAULT_PREFS }
  }
}

function parseRates(input: unknown): Record<string, number> | undefined {
  if (typeof input !== 'object' || input === null) return undefined
  const out: Record<string, number> = {}
  for (const [id, value] of Object.entries(input as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 16) out[id] = value
  }
  return Object.keys(out).length === 0 ? undefined : out
}

export function writePrefs(prefs: PlaybackPrefs): void {
  writeJson(PLAYBACK_KEY, prefs)
}

/** The video the user was last looking at, kept after its tab loses focus. */
export interface LastVideo {
  materialId: string
  title?: string
  path: string
  t: number
  sourceVersion?: string
}
