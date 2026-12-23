import { formatAnchorLink, formatTimestamp } from '@folio/shared'
import type { NoteBindingView } from '@folio/protocol'
import { useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { formatCueExcerpts } from '../notes/record.ts'
import { allTabs } from '../state/editorGroups.ts'
import type { MaterialRow } from '../state/materials.ts'
import type { Playback } from './playback.ts'
import type { Cue } from './transcript.ts'
import { useEvent } from './useEvent.ts'
import { useNoteInsertion } from './useNoteInsertion.ts'
import type { InsertReceipt } from './useNoteInsertion.ts'
import { useNoteTarget } from './useNoteTarget.ts'
import { stripNoteExt } from './videoHelpers.ts'
import type { NoteInsert } from './videoHelpers.ts'

/** Splitting the editor for a new note needs at least this much window. */
const SPLIT_MIN_WIDTH = 900

export interface NoteCapture {
  /** Name of the target note for labels. */
  readonly noteLabel: string
  /** A note is on screen next to the video. */
  readonly noteVisible: boolean
  readonly receipt: InsertReceipt | null
  /** Text waiting for the user to name a new note. */
  readonly pending: NoteInsert | null
  readonly pickerOpen: boolean
  insertTime(seconds: number): void
  excerptCue(cue: Cue, index: number): void
  excerptCues(cues: readonly (Cue & { index: number })[]): void
  excerptKeyPoint(point: { t: number; text: string }): void
  captureFrame(): void
  createNote(path: string): Promise<boolean>
  dismissPending(): void
  viewReceipt(): void
  undoReceipt(): void
  closeReceipt(): void
  openPicker(): void
  closePicker(): void
  bind(binding: NoteBindingView): void
}

/** Turns moments, transcript lines and frames of the video into note text. */
export function useNoteCapture(path: string, material: MaterialRow, playback: Playback): NoteCapture {
  const { app, client, dispatchEditor, docs, media, openFile, pluginSnapshot, toast, workspaceStamp } = useApp()
  const { note, noteVisible, setBinding } = useNoteTarget(path, material.id)
  const { receipt, closeReceipt, freeze, insert } = useNoteInsertion(path)
  const [pending, setPending] = useState<NoteInsert | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)

  const timeLink = (seconds: number): string =>
    formatAnchorLink({ kind: 'time', materialId: material.id, t: Math.round(seconds * 10) / 10 })

  const record = (entry: NoteInsert): void => {
    if (note) insert(note, entry.markdown)
    else setPending(entry)
  }

  const insertTime = useEvent((seconds: number): void => record({ markdown: `${timeLink(seconds)}\n`, seconds }))

  const excerptCue = useEvent((cue: Cue, index: number): void => {
    const defaultMarkdown = formatCueExcerpts(material.id, material.title, [{ ...cue, index }])
    let markdown = defaultMarkdown
    for (const formatter of pluginSnapshot.excerptFormatters) {
      try {
        const custom = formatter({ text: cue.text, start: cue.start, end: cue.end, materialId: material.id, defaultMarkdown })
        if (typeof custom === 'string' && custom.trim() !== '') {
          markdown = custom
          break
        }
      } catch {
        // ignore faulty plugin formatter
      }
    }
    record({ markdown, seconds: cue.start, excerpt: cue.text })
  })

  const excerptCues = useEvent((cues: readonly (Cue & { index: number })[]): void => {
    if (!note) setPickerOpen(true)
    else if (cues.length > 0) insert(note, formatCueExcerpts(material.id, material.title, cues))
  })

  const excerptKeyPoint = useEvent(({ t: seconds, text }: { t: number; text: string }): void =>
    record({ markdown: `- ${text} ${timeLink(seconds)}\n`, seconds, excerpt: text }))

  const capture = async (): Promise<void> => {
    if (!note) {
      setPickerOpen(true)
      return
    }
    const frozen = freeze(note)
    try {
      const frame = await client.request('notes/capture', {
        materialId: material.id,
        timeSec: playback.currentTime(),
        expectedFingerprint: material.fingerprint,
        notePath: note,
      })
      const alt = t('player2.frameAlt', { time: formatTimestamp(frame.timeSec) })
      insert(note, `\n![${alt}](${frame.relativePath ?? frame.url})\n${timeLink(frame.timeSec)}\n`, frozen)
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }
  const captureFrame = useEvent((): void => void capture())

  /** Creates the note, opens it next to the video when there is room, and writes the pending text. */
  const createNote = useEvent(async (target: string): Promise<boolean> => {
    if (pending === null || !workspaceStamp || !media.isCurrent()) return false
    const { markdown } = pending
    try {
      await client.request('fs/create', { ...workspaceStamp, path: target, content: '' })
      if (!media.isCurrent()) return false
      docs.open(target)
      const { groups, nextId } = app.store.getState().editor.groups
      const only = groups.length === 1 ? groups[0] : undefined
      if (only !== undefined && window.innerWidth >= SPLIT_MIN_WIDTH) {
        dispatchEditor({
          type: 'replace',
          state: {
            groups: [
              { id: only.id, tabs: only.tabs.filter(tab => tab !== target), active: path },
              { id: nextId, tabs: [target], active: target },
            ],
            activeGroup: only.id,
            nextId: nextId + 1,
          },
        })
      } else {
        openFile(target)
      }
      insert(target, markdown)
      return true
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
      return false
    }
  })

  const viewReceipt = useEvent((): void => {
    if (receipt !== null && allTabs(app.store.getState().editor.groups).includes(receipt.target)) dispatchEditor({ type: 'activate', tab: receipt.target })
  })
  const undoReceipt = useEvent((): void => {
    const undone = receipt?.undo?.()
    if (undone && !undone.ok && undone.reason) toast(undone.reason, 'info')
    closeReceipt()
  })
  const dismissPending = useEvent((): void => setPending(null))
  const openPicker = useEvent((): void => setPickerOpen(true))
  const closePicker = useEvent((): void => setPickerOpen(false))
  const bind = useEvent((next: NoteBindingView): void => setBinding(next))

  const noteLabel = note ? stripNoteExt(basename(note)) : t('player2.noteUnbound')
  return useMemo(
    () => ({
      noteLabel, noteVisible, receipt, pending, pickerOpen,
      insertTime, excerptCue, excerptCues, excerptKeyPoint, captureFrame, createNote, dismissPending,
      viewReceipt, undoReceipt, closeReceipt, openPicker, closePicker, bind,
    }),
    [
      noteLabel, noteVisible, receipt, pending, pickerOpen,
      insertTime, excerptCue, excerptCues, excerptKeyPoint, captureFrame, createNote, dismissPending,
      viewReceipt, undoReceipt, closeReceipt, openPicker, closePicker, bind,
    ],
  )
}
