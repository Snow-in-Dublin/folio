import type { FsEntry } from '../gateway/types.ts'
import { fileKind, sortEntries } from '../lib/files.ts'
import type { Cue } from './transcript.ts'

/** Preset rates stacked vertically (fastest on top to match vertical slider mental model). */
export const SPEEDS_DESC = [2.5, 2, 1.75, 1.5, 1.25, 1, 0.75, 0.5] as const
export const RATE_RANGE = { min: 0.25, max: 4 } as const
export const STALL_MS = 8000
export const VIDEO_SPLIT_STORAGE_KEY = 'folio:video-split-ratio'
export const DEFAULT_VIDEO_SPLIT = 0.52
export const WIDE_SPLIT_STORAGE_KEY = 'folio:video-wide-split'
export const SEEK_STEP_STORAGE_KEY = 'folio:video-seek-step'
export const SEEK_STEPS = [5, 10, 15] as const
export type SeekStep = (typeof SEEK_STEPS)[number]
export const VIRTUAL_THRESHOLD = 200
export const FALLBACK_ROW_HEIGHT = 56
export const OVERSCAN_ROWS = 14
export const BOOKMARK_TOLERANCE_SEC = 1.5
export const MAX_BOOKMARKS = 200

export type TabId = 'subtitles' | 'bookmarks' | 'backlinks'
export type PopId = null | 'speed' | 'vol' | 'cc' | 'ab' | 'more'

export interface VideoBookmark {
  time: number
  label?: string
}

export interface OutlineItem {
  title: string
  start?: number
  end?: number
}

export interface ChapterSection {
  id: string
  index: string
  title: string
  start: number
  end?: number
}

export interface TranscriptResult {
  revision?: string
  cues: Cue[]
  fallback: 'none' | 'not_ready' | 'corrupt' | 'not_found'
  corrected?: { at: string; by: 'manual' | 'model' | 'pipeline' }
}

export type NoteInsert = { markdown: string; seconds: number; excerpt?: string }

export function readSeekStep(storage?: Pick<Storage, 'getItem'>): SeekStep {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = Number(store?.getItem(SEEK_STEP_STORAGE_KEY))
    if (raw === 5 || raw === 10 || raw === 15) return raw
  } catch {
    // ignore storage failures
  }
  return 10
}

export function readBookmarks(materialId: string, storage?: Pick<Storage, 'getItem'>): VideoBookmark[] {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    const raw = store?.getItem(`folio:bookmarks:${materialId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is VideoBookmark => (
        typeof item === 'object'
        && item !== null
        && typeof (item as VideoBookmark).time === 'number'
        && Number.isFinite((item as VideoBookmark).time)
        && (item as VideoBookmark).time >= 0
      ))
      .map(item => ({
        time: Math.round(item.time * 10) / 10,
        ...(typeof item.label === 'string' && item.label.trim() !== '' ? { label: item.label.trim().slice(0, 80) } : {}),
      }))
      .sort((a, b) => a.time - b.time)
      .slice(0, MAX_BOOKMARKS)
  } catch {
    return []
  }
}

export function writeBookmarks(materialId: string, bookmarks: readonly VideoBookmark[], storage?: Pick<Storage, 'setItem'>): void {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined)
    store?.setItem(`folio:bookmarks:${materialId}`, JSON.stringify(bookmarks.slice(0, MAX_BOOKMARKS)))
  } catch {
    // ignore storage failures
  }
}

export function toggleBookmarkAt(
  bookmarks: readonly VideoBookmark[],
  timeSec: number,
  label?: string,
  toleranceSec = BOOKMARK_TOLERANCE_SEC,
): { next: VideoBookmark[]; action: 'added' | 'removed' } {
  const rounded = Math.max(0, Math.round(timeSec * 10) / 10)
  const existingIdx = bookmarks.findIndex(b => Math.abs(b.time - rounded) <= toleranceSec)
  if (existingIdx >= 0) {
    return {
      next: bookmarks.filter((_, idx) => idx !== existingIdx),
      action: 'removed',
    }
  }
  const cleanLabel = label?.trim().slice(0, 80)
  const entry: VideoBookmark = {
    time: rounded,
    ...(cleanLabel ? { label: cleanLabel } : {}),
  }
  const next = [...bookmarks, entry].sort((a, b) => a.time - b.time).slice(0, MAX_BOOKMARKS)
  return { next, action: 'added' }
}

/** Returns `loopA` when playback should wrap back to A, otherwise `null`. */
export function shouldLoopAB(currentTime: number, loopA: number | null, loopB: number | null): number | null {
  if (loopA === null || loopB === null) return null
  if (!Number.isFinite(currentTime) || !Number.isFinite(loopA) || !Number.isFinite(loopB)) return null
  if (loopB <= loopA + 0.1) return null
  return currentTime >= loopB ? loopA : null
}

/** Prefix-sum row top offsets (`length === count + 1`) for virtualized transcripts. */
export function computeTranscriptOffsets(
  count: number,
  measuredHeights: ReadonlyMap<number, number>,
  fallbackHeight = FALLBACK_ROW_HEIGHT,
): Float64Array {
  const offsets = new Float64Array(count + 1)
  let acc = 0
  for (let i = 0; i < count; i += 1) {
    offsets[i] = acc
    const measured = measuredHeights.get(i)
    acc += measured !== undefined && Number.isFinite(measured) && measured > 0 ? measured : fallbackHeight
  }
  offsets[count] = acc
  return offsets
}

/** Binary search for the row index containing vertical offset `y`. */
export function findRowAtOffset(offsets: ArrayLike<number>, y: number): number {
  const count = Math.max(0, offsets.length - 1)
  if (count === 0) return 0
  if (y <= 0) return 0
  const total = offsets[count] ?? 0
  if (y >= total) return count - 1
  let lo = 0
  let hi = count - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if ((offsets[mid] ?? 0) <= y) lo = mid
    else hi = mid - 1
  }
  return lo
}

export interface VirtualRange {
  start: number
  end: number
  topSpacer: number
  bottomSpacer: number
  totalHeight: number
}

export function computeVirtualRange(
  offsets: ArrayLike<number>,
  scrollTop: number,
  viewportHeight: number,
  overscan = OVERSCAN_ROWS,
): VirtualRange {
  const count = Math.max(0, offsets.length - 1)
  const totalHeight = offsets[count] ?? 0
  if (count === 0) return { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 }
  const firstVisible = findRowAtOffset(offsets, Math.max(0, scrollTop))
  const lastVisible = findRowAtOffset(offsets, Math.max(0, scrollTop) + Math.max(1, viewportHeight))
  const start = Math.max(0, firstVisible - overscan)
  const end = Math.min(count, lastVisible + overscan + 1)
  const topSpacer = offsets[start] ?? 0
  const bottomSpacer = Math.max(0, totalHeight - (offsets[end] ?? totalHeight))
  return { start, end, topSpacer, bottomSpacer, totalHeight }
}

/** Filters and naturally sorts sibling video files inside the same folder. */
export function pickSiblingVideos(
  entries: readonly Pick<FsEntry, 'path' | 'name' | 'type'>[],
  currentPath: string,
): { siblings: string[]; prev: string | null; next: string | null } {
  const sorted = sortEntries(entries as FsEntry[])
  const siblings = sorted
    .filter(entry => entry.type === 'file' && fileKind(entry.path) === 'video')
    .map(entry => entry.path)
  const idx = siblings.indexOf(currentPath)
  if (idx < 0) return { siblings, prev: null, next: null }
  return {
    siblings,
    prev: idx > 0 ? siblings[idx - 1]! : null,
    next: idx < siblings.length - 1 ? siblings[idx + 1]! : null,
  }
}

export function stripMediaExt(name: string): string {
  return name.replace(/\.(?:mp4|webm|mkv|mov)$/i, '')
}

export function stripNoteExt(name: string): string {
  return name.replace(/\.(?:md|markdown|txt)$/i, '')
}

export function readVideoSplit(): number {
  try {
    const raw = Number(window.localStorage.getItem(VIDEO_SPLIT_STORAGE_KEY))
    if (Number.isFinite(raw) && raw >= 0.3 && raw <= 0.76) return raw
  } catch {
    // ignore storage failures
  }
  return DEFAULT_VIDEO_SPLIT
}

/** Reads an on/off setting; anything but a stored `1` is off. */
export function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

/** Stores a setting for the next visit. Without storage it simply is not remembered. */
export function writeSetting(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore storage failures
  }
}

/** A typed rate rounded to hundredths, or `null` when it is no number inside `RATE_RANGE`. */
export function parseRate(input: string): number | null {
  const value = Number(input.trim())
  if (!Number.isFinite(value) || value < RATE_RANGE.min || value > RATE_RANGE.max) return null
  return Math.round(value * 100) / 100
}

/** Next preset above (`1`) or below (`-1`) the current rate; the rate itself when there is none. */
export function stepRate(rate: number, direction: 1 | -1): number {
  const next = direction === 1
    ? [...SPEEDS_DESC].reverse().find(speed => speed > rate + 0.001)
    : SPEEDS_DESC.find(speed => speed < rate - 0.001)
  return next ?? rate
}

export function keyTargetIgnored(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'SUMMARY') return true
  if (target.isContentEditable) return true
  return (
    target.closest(
      '[role="tree"], [role="tablist"], [role="tab"], [role="slider"], [role="combobox"], [role="listbox"], [role="dialog"], [role="menu"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], dialog, .cm-editor',
    ) !== null
  )
}

export async function sidecar(id: string): Promise<{ segments: Cue[]; file?: string; error?: 'too_large' | 'corrupt' }> {
  const response = await fetch(`/media/${encodeURIComponent(id)}/subtitles.json`)
  if (response.status === 413) return { segments: [], error: 'too_large' }
  if (response.status === 422) return { segments: [], error: 'corrupt' }
  if (!response.ok) return { segments: [] }
  const body = (await response.json()) as { segments?: Cue[]; file?: string }
  return { segments: body.segments ?? [], ...(body.file === undefined ? {} : { file: body.file }) }
}
