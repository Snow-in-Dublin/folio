import { useMemo, useRef } from 'react'
import type { RefObject } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { formatTimestamp } from '@folio/shared'
import { selectionInside } from '../editor/cache.ts'
import { t } from '../i18n/index.ts'
import type { MaterialRow } from '../state/materials.ts'
import type { CueRowActions } from './CueRow.tsx'
import type { Playback } from './playback.ts'
import type { Cue } from './transcript.ts'
import { useEvent } from './useEvent.ts'
import type { NoteCapture } from './useNoteCapture.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptView } from './useTranscriptView.ts'

/** Connects transcript rows to playback, editing, notes and the chat. The result never changes identity. */
export function useCueRowActions({
  path,
  material,
  playback,
  editing: { line, batch, canEdit },
  notes,
  view: { rows, chapterNodes, jumpNodes },
  scrollerRef,
}: {
  path: string
  material: MaterialRow
  playback: Playback
  editing: TranscriptEditing
  notes: NoteCapture
  view: TranscriptView
  scrollerRef: RefObject<HTMLElement | null>
}): CueRowActions {
  const { app, dispatchLayout, layout, toast } = useApp()
  const dragged = useRef(false)

  const jump = useEvent((index: number, start: number): void => {
    // Dragging across a line selects its text; that must not move the playhead.
    if (dragged.current && selectionInside(scrollerRef.current) !== '') return
    if (line.editing !== null) return
    if (!batch.active) playback.seek(start)
    else if (!batch.correcting && !batch.restoring) batch.toggleRow(index)
  })
  const startEdit = useEvent((index: number, text: string): void => {
    if (canEdit) line.edit(index, text)
  })
  const insertTime = useEvent((cue: Cue): void => notes.insertTime(cue.start))
  const sendToChat = useEvent((cue: Cue): void => {
    app.addChatTimeNode({ materialId: material.id, materialTitle: material.title, path, t: cue.start, endT: cue.end, quote: cue.text })
    if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
    toast(t('player2.insertedToChatToast', { time: formatTimestamp(cue.start) }), 'info')
  })

  const { textareaRef, edit, save, cancel } = line
  const { toggleRow } = batch
  const { excerptCue } = notes
  const { setRow } = rows
  return useMemo(
    () => ({
      setRow,
      setChapter: (chapterId, node) => {
        if (node === null) chapterNodes.current.delete(chapterId)
        else chapterNodes.current.set(chapterId, node)
      },
      setJump: (index, node) => {
        if (node === null) jumpNodes.current.delete(index)
        else jumpNodes.current.set(index, node)
      },
      textareaRef,
      toggleSelected: toggleRow,
      jump,
      seek: start => playback.seek(start),
      startEdit,
      changeDraft: edit,
      save,
      cancelEdit: cancel,
      insertTime,
      excerpt: excerptCue,
      sendToChat,
      pointerDown: () => { dragged.current = false },
      pointerMove: () => { dragged.current = true },
    }),
    [setRow, chapterNodes, jumpNodes, textareaRef, toggleRow, jump, playback, startEdit, edit, save, cancel, insertTime, excerptCue, sendToChat],
  )
}
