import { defaultStore, readJson, writeJson } from '../lib/storage.ts'

/**
 * How the subtitle overlay looks, per material. A dragged position stays inside the stage because
 * offsets are fractions of its size, so a resized window keeps the same spot.
 */
export type SubtitleBackdrop = 'none' | 'glass' | 'solid' | 'outline'
export type SubtitleColor = 'white' | 'warm' | 'muted'

export interface SubtitlePrefs {
  visible: boolean
  /** Font size in CSS pixels. */
  size: number
  /** Centre of the overlay, as a fraction of the stage, from its top-left corner. */
  x: number
  y: number
  /** Overlay background style preset. */
  backdrop?: SubtitleBackdrop
  /** Subtitle text color preset. */
  color?: SubtitleColor
  /** Overlay opacity percentage (40–100). */
  opacity?: number
}

export const SUBTITLE_SIZE = { min: 12, max: 40, step: 1 } as const

const KEY = 'wb.subtitles.v1'
const DEFAULT: SubtitlePrefs = { visible: true, size: 15, x: 0.5, y: 0.90, backdrop: 'glass', color: 'white', opacity: 100 }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function sanitize(input: unknown): SubtitlePrefs {
  if (typeof input !== 'object' || input === null) return { ...DEFAULT }
  const record = input as Partial<SubtitlePrefs>
  const size = typeof record.size === 'number' && Number.isFinite(record.size) ? clamp(record.size, SUBTITLE_SIZE.min, SUBTITLE_SIZE.max) : DEFAULT.size
  const x = typeof record.x === 'number' && Number.isFinite(record.x) ? clamp(record.x, 0.04, 0.96) : DEFAULT.x
  const y = typeof record.y === 'number' && Number.isFinite(record.y) ? clamp(record.y, 0.04, 0.96) : DEFAULT.y
  const backdrop: SubtitleBackdrop =
    record.backdrop === 'none' || record.backdrop === 'solid' || record.backdrop === 'glass' || record.backdrop === 'outline'
      ? record.backdrop
      : 'glass'
  const color: SubtitleColor = record.color === 'warm' || record.color === 'muted' ? record.color : 'white'
  const opacity = typeof record.opacity === 'number' && Number.isFinite(record.opacity) ? Math.round(clamp(record.opacity, 40, 100)) : 100
  return { visible: record.visible !== false, size: Math.round(size), x, y, backdrop, color, opacity }
}

interface Stored {
  global: SubtitlePrefs
  byMaterial: Record<string, SubtitlePrefs>
}

function load(): Stored {
  const raw = readJson(KEY, defaultStore())
  if (typeof raw !== 'object' || raw === null) return { global: { ...DEFAULT }, byMaterial: {} }
  const record = raw as { global?: unknown; byMaterial?: unknown }
  const byMaterial: Record<string, SubtitlePrefs> = {}
  if (typeof record.byMaterial === 'object' && record.byMaterial !== null) {
    for (const [id, value] of Object.entries(record.byMaterial as Record<string, unknown>)) byMaterial[id] = sanitize(value)
  }
  return { global: sanitize(record.global), byMaterial }
}

export function createSubtitlePrefs() {
  let state: Stored = load()

  /**
   * Per-video subtitle settings. A material without its own entry starts from the last global
   * setting, so a new video inherits the size and place the user just chose.
   */
  return {
    get(materialId: string): SubtitlePrefs {
      return state.byMaterial[materialId] ?? { ...state.global }
    },
    set(materialId: string, patch: Partial<SubtitlePrefs>): SubtitlePrefs {
      const next = sanitize({ ...this.get(materialId), ...patch })
      state = { global: next, byMaterial: { ...state.byMaterial, [materialId]: next } }
      writeJson(KEY, state)
      return next
    },
    /** Drops the per-video entry; the next read starts from the global setting again. */
    reset(materialId: string): void {
      const { [materialId]: _removed, ...rest } = state.byMaterial
      state = { ...state, byMaterial: rest }
      writeJson(KEY, state)
    },
    defaults(): SubtitlePrefs {
      return { ...DEFAULT }
    },
  }
}

/** Actual object-fit:contain image, excluding letterboxing and the bottom control margin. */
export function subtitleBounds(width: number, height: number, ratio: number) {
  const w = ratio > 0 ? Math.min(width, height * ratio) : width
  const h = ratio > 0 ? Math.min(height, width / ratio) : height
  const inset = Math.min(8, w / 4, h / 4)
  return { left: (width - w) / 2 + inset, top: (height - h) / 2 + inset,
    width: w - 2 * inset, height: h - 3 * inset }
}

export function constrainCenter(value: number, start: number, length: number, size: number) {
  const half = Math.min(length, size) / 2
  return clamp(value, start + half, start + length - half)
}
