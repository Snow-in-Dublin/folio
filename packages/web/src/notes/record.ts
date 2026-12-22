import { isolateHistory } from '@codemirror/commands'
import type { EditorView } from '@codemirror/view'
import type { EditorState } from '@codemirror/state'
import { formatAnchorLink } from '@folio/shared'
import type { Anchor } from '@folio/shared'
import { sameStamp } from '../gateway/client.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import type { DocumentStore } from '../state/documents.ts'

export interface FrozenInsertTarget {
  readonly operationId: string
  readonly stamp: WorkspaceStamp
  readonly targetPath: string
  readonly entryId: number
  readonly revision: number
  readonly editSeq?: number
  readonly bookmark?: { from: number; to: number }
  readonly expectedSlice?: string
}

export interface LiveInsertContext {
  readonly docs: DocumentStore
  readonly liveEditors: Map<string, EditorView>
  readonly editorCache: Map<string, { entryId: number; revision: number; state: EditorState }>
  readonly pendingEditorInsert: {
    peekCursor?(path: string): { from: number; to: number } | undefined
    peekRange(path: string): { from: number; to: number } | undefined
    clearRange(path: string): void
    queue(path: string, text: string, cb: (view: EditorView, from: number, before: string) => void): void
  }
  readonly openTabs: () => readonly string[]
  readonly currentStamp: () => WorkspaceStamp | null
  readonly activateTab: (path: string) => void
}

export interface InsertOutcome {
  readonly ok: boolean
  readonly appendedToEnd?: boolean
  readonly reason?: 'stale_scope' | 'closed' | 'version_changed' | 'queued'
  readonly undo?: () => { ok: boolean; reason?: string }
}

export function createOperationId(): string {
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Formats text cleanly when appending to the end of an existing note:
 * avoids triple blank lines and avoids gluing a timestamp/excerpt onto the previous line.
 */
function normalizeAppendText(existingTail: string, markdown: string, isDocEmpty: boolean): string {
  const trimmedStart = markdown.replace(/^\n+/, '')
  if (isDocEmpty) return trimmedStart
  const isBlockquote = trimmedStart.startsWith('>')
  const trailingNewlines = (existingTail.match(/\n*$/)?.[0] ?? '').length
  if (isBlockquote) {
    const needed = Math.max(0, 2 - trailingNewlines)
    return '\n'.repeat(needed) + trimmedStart
  }
  const needed = Math.max(0, 1 - trailingNewlines)
  return '\n'.repeat(needed) + trimmedStart
}

export function captureInsertTarget(
  ctx: LiveInsertContext,
  targetPath: string,
): FrozenInsertTarget | null {
  const stamp = ctx.currentStamp()
  const entry = ctx.docs.get(targetPath)
  if (stamp === null || entry === undefined) return null
  const live = ctx.liveEditors.get(targetPath)
  const cached = ctx.editorCache.get(targetPath)
  const explicit = ctx.pendingEditorInsert.peekCursor?.(targetPath)
  let bookmark: { from: number; to: number } | undefined
  let expectedSlice: string | undefined
  if (live !== undefined) {
    const sel = live.state.selection.main
    // Honor active non-collapsed selection or an explicit user-placed cursor; otherwise append to end.
    if (sel.from !== sel.to) {
      bookmark = { from: sel.from, to: sel.to }
      expectedSlice = live.state.sliceDoc(bookmark.from, bookmark.to)
    } else if (explicit !== undefined && explicit.to <= live.state.doc.length) {
      bookmark = { from: explicit.from, to: explicit.to }
      expectedSlice = live.state.sliceDoc(bookmark.from, bookmark.to)
    }
  } else if (cached !== undefined && cached.entryId === entry.entryId && cached.revision === entry.revision) {
    const remembered = ctx.pendingEditorInsert.peekRange(targetPath)
    const candidate =
      remembered !== undefined && remembered.to <= cached.state.doc.length
        ? remembered
        : explicit !== undefined && explicit.to <= cached.state.doc.length
          ? explicit
          : undefined
    if (candidate !== undefined) {
      bookmark = { from: candidate.from, to: candidate.to }
      expectedSlice = cached.state.sliceDoc(bookmark.from, bookmark.to)
    }
  }
  return {
    operationId: createOperationId(),
    stamp,
    targetPath,
    entryId: entry.entryId,
    revision: entry.revision,
    editSeq: entry.editSeq,
    ...(bookmark === undefined ? {} : { bookmark }),
    ...(expectedSlice === undefined ? {} : { expectedSlice }),
  }
}

/**
 * Single unified insertion operation for time links, excerpts, and screenshots.
 * Checks frozen scope, doc instance, revision, editSeq, and target slice BEFORE every
 * write branch (live, cached, queued) so late async results NEVER overwrite newer user text.
 */
export function applyFrozenInsert(
  ctx: LiveInsertContext,
  frozen: FrozenInsertTarget,
  markdown: string,
  onQueued?: (view: EditorView, from: number, before: string, insertedLength?: number) => void,
): InsertOutcome {
  const nowStamp = ctx.currentStamp()
  if (nowStamp === null || !sameStamp(frozen.stamp, nowStamp)) {
    return { ok: false, reason: 'stale_scope' }
  }
  const entry = ctx.docs.get(frozen.targetPath)
  if (entry === undefined || entry.entryId !== frozen.entryId || !ctx.openTabs().includes(frozen.targetPath)) {
    return { ok: false, reason: 'closed' }
  }
  if (entry.revision !== frozen.revision || (frozen.editSeq !== undefined && entry.editSeq !== frozen.editSeq)) {
    return { ok: false, reason: 'version_changed' }
  }

  const makeUndo = (insertedDoc: unknown, from: number, before: string, insertedLength: number) => () => {
    const curStamp = ctx.currentStamp()
    const curEntry = ctx.docs.get(frozen.targetPath)
    if (curStamp === null || !sameStamp(frozen.stamp, curStamp) || curEntry?.entryId !== frozen.entryId) {
      return { ok: false, reason: t('notes2.record.undoScopeChanged') }
    }
    const live = ctx.liveEditors.get(frozen.targetPath)
    if (live !== undefined) {
      if (live.state.doc !== insertedDoc) {
        return { ok: false, reason: t('notes2.record.undoContentChanged') }
      }
      live.dispatch({
        changes: { from, to: from + insertedLength, insert: before },
        annotations: isolateHistory.of('full'),
      })
      return { ok: true }
    }
    const cached = ctx.editorCache.get(frozen.targetPath)
    if (cached === undefined || cached.state.doc !== insertedDoc) {
      return { ok: false, reason: t('notes2.record.undoContentChanged') }
    }
    const undone = cached.state.update({
      changes: { from, to: from + insertedLength, insert: before },
      annotations: isolateHistory.of('full'),
    }).state
    ctx.editorCache.set(frozen.targetPath, { ...cached, state: undone })
    ctx.docs.registerBuffer(frozen.targetPath, () => undone.doc.toString(), frozen.entryId)
    return { ok: true }
  }

  const live = ctx.liveEditors.get(frozen.targetPath)
  if (live !== undefined) {
    const docLen = live.state.doc.length
    const hasBookmark = frozen.bookmark !== undefined && frozen.bookmark.to <= docLen
    if (frozen.bookmark !== undefined && !hasBookmark) return { ok: false, reason: 'version_changed' }
    const from = hasBookmark ? frozen.bookmark!.from : docLen
    const to = hasBookmark ? frozen.bookmark!.to : docLen
    const before = live.state.sliceDoc(from, to)
    if (frozen.expectedSlice !== undefined && before !== frozen.expectedSlice) {
      return { ok: false, reason: 'version_changed' }
    }
    const insertText = hasBookmark
      ? markdown
      : normalizeAppendText(live.state.sliceDoc(Math.max(0, docLen - 4), docLen), markdown, docLen === 0)
    live.dispatch({
      changes: { from, to, insert: insertText },
      selection: { anchor: from + insertText.length },
      annotations: isolateHistory.of('full'),
    })
    return { ok: true, appendedToEnd: !hasBookmark, undo: makeUndo(live.state.doc, from, before, insertText.length) }
  }

  const cached = ctx.editorCache.get(frozen.targetPath)
  if (cached !== undefined && cached.entryId === frozen.entryId && cached.revision === entry.revision) {
    const docLen = cached.state.doc.length
    const hasBookmark = frozen.bookmark !== undefined && frozen.bookmark.to <= docLen
    if (frozen.bookmark !== undefined && !hasBookmark) return { ok: false, reason: 'version_changed' }
    const from = hasBookmark ? frozen.bookmark!.from : docLen
    const to = hasBookmark ? frozen.bookmark!.to : docLen
    const before = cached.state.sliceDoc(from, to)
    if (frozen.expectedSlice !== undefined && before !== frozen.expectedSlice) {
      return { ok: false, reason: 'version_changed' }
    }
    const insertText = hasBookmark
      ? markdown
      : normalizeAppendText(cached.state.sliceDoc(Math.max(0, docLen - 4), docLen), markdown, docLen === 0)
    const nextState = cached.state.update({
      changes: { from, to, insert: insertText },
      selection: { anchor: from + insertText.length },
      annotations: isolateHistory.of('full'),
    }).state
    ctx.pendingEditorInsert.clearRange(frozen.targetPath)
    ctx.editorCache.set(frozen.targetPath, { ...cached, state: nextState })
    ctx.docs.registerBuffer(frozen.targetPath, () => nextState.doc.toString(), frozen.entryId)
    ctx.docs.bumpEdit(frozen.targetPath)
    return { ok: true, appendedToEnd: !hasBookmark, undo: makeUndo(nextState.doc, from, before, insertText.length) }
  }

  ctx.pendingEditorInsert.queue(frozen.targetPath, markdown, (v, from, before) => {
    if (onQueued !== undefined) {
      onQueued(v, from, before, markdown.length)
    } else {
      void makeUndo(v.state.doc, from, before, markdown.length)
    }
  })
  ctx.activateTab(frozen.targetPath)
  return { ok: true, reason: 'queued' }
}

/** Formats one or more non-contiguous subtitle selections as separate blockquote groups (T06). */
export function formatCueExcerpts(
  materialId: string,
  materialTitle: string,
  cues: readonly { index: number; start: number; end: number; text: string }[],
): string {
  if (cues.length === 0) return ''
  const sorted = [...cues].sort((a, b) => a.index - b.index)
  const groups: Array<typeof sorted> = []
  for (const cue of sorted) {
    const prevGroup = groups[groups.length - 1]
    if (prevGroup !== undefined && cue.index === prevGroup[prevGroup.length - 1]!.index + 1) {
      prevGroup.push(cue)
    } else {
      groups.push([cue])
    }
  }
  return groups
    .map(group => {
      const start = group[0]!.start
      const end = group[group.length - 1]!.end
      const anchor: Anchor = {
        kind: 'time',
        materialId,
        t: Math.round(start * 10) / 10,
        ...(end > start ? { end: Math.round(end * 10) / 10 } : {}),
      }
      const link = formatAnchorLink(anchor)
      const quoted = group.map(c => `> ${c.text}`).join('\n')
      return `\n${quoted}\n> — ${materialTitle} ${link}\n`
    })
    .join('\n')
}
