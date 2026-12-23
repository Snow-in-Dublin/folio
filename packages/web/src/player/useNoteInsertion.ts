import { isolateHistory } from '@codemirror/commands'
import type { EditorState } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { useEffect, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { applyFrozenInsert, captureInsertTarget } from '../notes/record.ts'
import type { FrozenInsertTarget, InsertOutcome, LiveInsertContext } from '../notes/record.ts'
import { allTabs } from '../state/editorGroups.ts'
import { useEvent } from './useEvent.ts'
import { stripNoteExt } from './videoHelpers.ts'

const RECEIPT_MS = 6500

/** Confirms an insert into a note, with a way to look at it and to take it back. */
export interface InsertReceipt {
  readonly target: string
  readonly label: string
  readonly undo?: () => { ok: boolean; reason?: string }
}

const REFUSED: Partial<Record<NonNullable<InsertOutcome['reason']>, MessageKey>> = {
  stale_scope: 'player2.insertStaleScope',
  version_changed: 'player2.insertVersionChanged',
}

/** Writes Markdown into a note, whether it is on screen, in a background tab, or not open yet. */
export function useNoteInsertion(videoPath: string) {
  const { app, docs, dispatchEditor, media, openFile, runtime, toast } = useApp()
  const { liveEditors, editorCache, pendingEditorInsert } = runtime.editors
  const [receipt, setReceipt] = useState<InsertReceipt | null>(null)
  const receiptTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => clearTimeout(receiptTimer.current), [])

  const context = (): LiveInsertContext => ({
    docs,
    liveEditors: liveEditors as unknown as Map<string, EditorView>,
    editorCache: editorCache as unknown as Map<string, { entryId: number; revision: number; state: EditorState }>,
    pendingEditorInsert,
    openTabs: () => allTabs(app.store.getState().editor.groups),
    currentStamp: () => docs.workspaceStamp,
    activateTab: tab => dispatchEditor({ type: 'activate', tab }),
  })

  const showReceipt = (target: string, undo?: InsertReceipt['undo']): void => {
    clearTimeout(receiptTimer.current)
    setReceipt({
      target,
      label: t('player2.receiptSavedTo', { name: stripNoteExt(basename(target)) }),
      ...(undo === undefined ? {} : { undo }),
    })
    receiptTimer.current = setTimeout(() => setReceipt(null), RECEIPT_MS)
  }

  /** Remembers what `target` looks like now, so an insert that finishes later can tell whether it still fits. */
  const freeze = useEvent((target: string): FrozenInsertTarget | null => captureInsertTarget(context(), target))

  const insert = useEvent((target: string, markdown: string, frozen: FrozenInsertTarget | null = freeze(target)): void => {
    // Runs once the editor of a queued note has mounted and taken the text.
    const onQueued = (view: EditorView, from: number, before: string, insertedLength = markdown.length): void => {
      const insertedDoc = view.state.doc
      const entryId = docs.get(target)?.entryId
      showReceipt(target, () => {
        const live = liveEditors.get(target)
        if (!media.isCurrent() || docs.get(target)?.entryId !== entryId || !live || live.state.doc !== insertedDoc) {
          return { ok: false, reason: t('player2.undoConflict') }
        }
        live.dispatch({
          changes: { from, to: from + insertedLength, insert: before },
          annotations: isolateHistory.of('full'),
        })
        return { ok: true }
      })
    }
    if (frozen === null) {
      const { groups } = app.store.getState().editor
      if (allTabs(groups).includes(target)) {
        toast(t('player2.noteLoading'), 'warning')
        return
      }
      pendingEditorInsert.queue(target, markdown, onQueued)
      const otherGroup = groups.groups.find(group => group.active !== videoPath)
      openFile(target, otherGroup ? { group: otherGroup.id, focus: false } : { focus: false })
      return
    }
    const outcome = applyFrozenInsert(context(), frozen, markdown, onQueued)
    if (!outcome.ok) toast(t((outcome.reason && REFUSED[outcome.reason]) ?? 'player2.insertNoteClosed'), 'warning')
    else if (outcome.reason !== 'queued') showReceipt(target, outcome.undo)
  })

  const closeReceipt = useEvent((): void => setReceipt(null))

  return { receipt, closeReceipt, freeze, insert }
}
