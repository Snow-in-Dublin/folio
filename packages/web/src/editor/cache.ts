import type { EditorState, StateEffect } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { movePath } from '../lib/files.ts'

interface CachedEditor {
  state: EditorState
  /** Revision of the document entry the state was built from; a newer one means "reloaded from disk". */
  revision: number
  /** Document instance id; reopening a closed path in the same workspace gets a new entryId. */
  entryId: number
  scrollTop: number
  /** CodeMirror scroll anchor snapshot (`view.scrollSnapshot()`) for exact restoration across async layout/widgets. */
  scrollSnapshot?: StateEffect<unknown> | undefined
  /** Document length when `scrollSnapshot` was captured (guards against stale offsets after background edits). */
  scrollSnapshotDocLength?: number | undefined
}

export function createEditorRuntime() {
  const cache = new Map<string, CachedEditor>()
  const previewScrollMap = new Map<string, number>()
  const live = new Map<string, EditorView>()
  let workspaceGen = 1

  const editorCache = {
    currentGen: (): number => workspaceGen,
    get: (path: string, gen = workspaceGen): CachedEditor | undefined => (gen === workspaceGen ? cache.get(path) : undefined),
    set: (path: string, value: CachedEditor, gen = workspaceGen): void => {
      if (gen !== workspaceGen) return
      cache.set(path, value)
    },
    delete(path: string): void {
      cache.delete(path)
      previewScrollMap.delete(path)
    },
    clear(): void {
      workspaceGen += 1
      cache.clear()
      previewScrollMap.clear()
      live.clear()
    },
    /** The file or folder was renamed in the explorer. */
    rename(from: string, to: string): void {
      for (const [path, value] of [...cache]) {
        const moved = movePath(path, from, to)
        if (moved !== path) {
          cache.delete(path)
          cache.set(moved, value)
        }
      }
      for (const [path, scrollTop] of [...previewScrollMap]) {
        const moved = movePath(path, from, to)
        if (moved !== path) {
          previewScrollMap.delete(path)
          previewScrollMap.set(moved, scrollTop)
        }
      }
    },
  }

  /** Saved scroll position for Markdown Preview tabs, scoped to the active workspace generation. */
  const previewScroll = {
    currentGen: (): number => workspaceGen,
    get: (path: string, gen = workspaceGen): number | undefined =>
      gen === workspaceGen ? previewScrollMap.get(path) : undefined,
    set: (path: string, scrollTop: number, gen = workspaceGen): void => {
      if (gen !== workspaceGen) return
      previewScrollMap.set(path, Math.max(0, scrollTop))
    },
    delete: (path: string): void => void previewScrollMap.delete(path),
  }

  /** Mounted views, by file path (for reading the selection when a question is sent). */
  const liveEditors = {
    set: (path: string, view: EditorView): void => void live.set(path, view),
    /** Only removes the entry if it still points at `view` (a newer mount may have replaced it). */
    remove(path: string, view: EditorView): void {
      if (live.get(path) === view) live.delete(path)
    },
    get: (path: string): EditorView | undefined => live.get(path),
    entries: (): IterableIterator<[string, EditorView]> => live.entries(),
  }

  type Receipt = (view: EditorView, from: number, before: string, insertedLength: number) => void
  interface QueuedInsertItem {
    text: string
    receipt?: Receipt
  }
  const pendingInserts = new Map<string, QueuedInsertItem[]>()
  /** Selection to replace, captured when the view unmounts with a queued insert. */
  const pendingRanges = new Map<string, { from: number; to: number }>()
  /** Explicit user-placed cursor (collapsed or non-collapsed). Untouched initial 0:0 stays absent so inserts append cleanly. */
  const explicitCursors = new Map<string, { from: number; to: number }>()

  /**
   * Text waiting for the editor of `path` to mount (the note tab may not be visible yet).
   * One queue per file. Closing or deleting the file drops what was waiting for it.
   */
  const pendingEditorInsert = {
    queue(path: string, text: string, receipt?: Receipt): void {
      const queued = pendingInserts.get(path) ?? []
      queued.push(receipt ? { text, receipt } : { text })
      pendingInserts.set(path, queued)
    },
    /** Latest selection of a note, kept after its view unmounts so an insert can replace it. */
    rememberRange(path: string, from: number, to: number, gen = workspaceGen): void {
      if (gen !== workspaceGen) return
      explicitCursors.set(path, { from, to })
      if (from === to) pendingRanges.delete(path)
      else pendingRanges.set(path, { from, to })
    },
    /** Reads an explicit user-placed cursor/selection without consuming it. */
    peekCursor(path: string): { from: number; to: number } | undefined {
      return explicitCursors.get(path)
    },
    /** Reads the remembered selection without consuming it (used for background cached inserts). */
    peekRange(path: string): { from: number; to: number } | undefined {
      return pendingRanges.get(path)
    },
    /** Consumes the remembered selection after a background cached insert. */
    clearRange(path: string): void {
      pendingRanges.delete(path)
      explicitCursors.delete(path)
    },
    take(path: string): { text: string; receipt?: Receipt; from?: number; to?: number } | null {
      const queued = pendingInserts.get(path)
      if (queued === undefined || queued.length === 0) return null
      pendingInserts.delete(path)
      const range = pendingRanges.get(path)
      pendingRanges.delete(path)
      explicitCursors.delete(path)
      const combined = queued.map(item => item.text).join('')
      const lastReceipt = [...queued].reverse().find(item => item.receipt !== undefined)?.receipt
      return {
        ...(lastReceipt ? { receipt: (v: EditorView, from: number, before: string) => lastReceipt(v, from, before, combined.length) } : {}),
        text: combined,
        ...(range === undefined ? {} : range),
      }
    },
    /** The file was closed or deleted: nothing should land in it later. */
    drop(path: string): void {
      for (const map of [pendingInserts, pendingRanges, explicitCursors]) {
        for (const key of map.keys()) {
          if (key === path || key.startsWith(path + '/')) map.delete(key)
        }
      }
    },
    clear(): void {
      pendingInserts.clear()
      pendingRanges.clear()
      explicitCursors.clear()
    },
  }

  /** The selected text of an open editor, trimmed to `limit` characters; `''` when nothing is selected. */
  function selectedText(path: string, limit = 2000): string {
    const view = live.get(path)
    if (view === undefined) return ''
    const { from, to } = view.state.selection.main
    return from === to ? '' : view.state.sliceDoc(from, Math.min(to, from + limit))
  }

  return { editorCache, previewScroll, liveEditors, pendingEditorInsert, selectedText }
}

/** The document selection when it sits inside `root` (the transcript). `''` otherwise. */
export function selectionInside(root: HTMLElement | null, limit = 2000): string {
  if (root === null) return ''
  const selection = window.getSelection()
  if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return ''
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return ''
  return selection.toString().trim().slice(0, limit)
}
