import type { FsEntry } from '../gateway/types.ts'
import { isSameOrInside } from '../lib/files.ts'

/** What the explorer knows about the folders it has listed so far. */
export interface TreeState {
  /** Listing per folder path (`''` is the workspace root). */
  listings: Record<string, { entries: FsEntry[]; truncated: boolean }>
  /** Expanded folders. */
  expanded: Record<string, true>
  loading: Record<string, true>
  /** Folders whose listing failed. */
  errors: Record<string, string>
}

export const initialTree: TreeState = { listings: {}, expanded: {}, loading: {}, errors: {} }

export type TreeAction =
  | { type: 'loading'; dir: string }
  | { type: 'listed'; dir: string; entries: FsEntry[]; truncated: boolean }
  | { type: 'failed'; dir: string; error: string }
  | { type: 'expand'; dir: string }
  | { type: 'collapse'; dir: string }
  | { type: 'drop'; path: string }
  | { type: 'reset' }

function without<T>(record: Record<string, T>, drop: (key: string) => boolean): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !drop(key)))
}

export function treeReducer(state: TreeState, action: TreeAction): TreeState {
  switch (action.type) {
    case 'reset':
      return { listings: {}, expanded: {}, loading: {}, errors: {} }
    case 'loading':
      return { ...state, loading: { ...state.loading, [action.dir]: true } }
    case 'listed': {
      // Folders that disappeared from this listing take their own listing and expansion with them.
      const present = new Set(action.entries.map(e => e.path))
      const removed = (state.listings[action.dir]?.entries ?? []).filter(e => e.type === 'dir' && !present.has(e.path)).map(e => e.path)
      const inRemoved = (key: string): boolean => removed.some(path => isSameOrInside(key, path))
      return {
        listings: { ...without(state.listings, inRemoved), [action.dir]: { entries: action.entries, truncated: action.truncated } },
        expanded: without(state.expanded, inRemoved),
        loading: without(state.loading, key => key === action.dir || inRemoved(key)),
        errors: without(state.errors, key => key === action.dir || inRemoved(key)),
      }
    }
    case 'failed':
      return {
        ...state,
        loading: without(state.loading, key => key === action.dir),
        errors: { ...state.errors, [action.dir]: action.error },
      }
    case 'expand':
      if (state.expanded[action.dir] === true) return state
      return { ...state, expanded: { ...state.expanded, [action.dir]: true } }
    case 'collapse':
      return { ...state, expanded: without(state.expanded, key => key === action.dir) }
    case 'drop':
      return {
        listings: without(state.listings, key => key !== '' && isSameOrInside(key, action.path)),
        expanded: without(state.expanded, key => isSameOrInside(key, action.path)),
        loading: without(state.loading, key => isSameOrInside(key, action.path)),
        errors: without(state.errors, key => isSameOrInside(key, action.path)),
      }
  }
}

export interface TreeRow {
  entry: FsEntry
  /** 0 for entries in the workspace root. */
  depth: number
  expanded: boolean
}

/** The visible rows, depth-first: a folder's children follow it while it is expanded. */
export function visibleRows(state: TreeState): TreeRow[] {
  const rows: TreeRow[] = []
  const walk = (dir: string, depth: number): void => {
    for (const entry of state.listings[dir]?.entries ?? []) {
      const expanded = entry.type === 'dir' && state.expanded[entry.path] === true
      rows.push({ entry, depth, expanded })
      if (expanded) walk(entry.path, depth + 1)
    }
  }
  walk('', 0)
  return rows
}

/** Names already used in a folder (for duplicate checks). */
export function namesIn(state: TreeState, dir: string): string[] {
  return (state.listings[dir]?.entries ?? []).map(e => e.name)
}
