import { useEffect, useState } from 'react'
import type { NoteBindingView } from '@folio/protocol'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { fileKind } from '../lib/files.ts'
import { allTabs } from '../state/editorGroups.ts'

const isNote = (path: string): boolean => {
  const kind = fileKind(path)
  return kind === 'markdown' || kind === 'text'
}

/** The note that excerpts from this video go to. */
export function useNoteTarget(videoPath: string, materialId: string) {
  const { app, client, connection, editor } = useApp()
  const lastNote = useStore(app.store, state => state.media.lastNote)
  const [binding, setBinding] = useState<NoteBindingView | null>(null)

  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void client.request('notes/bindings/get', { materialId }).then(
      view => { if (!cancelled) setBinding(view) },
      () => undefined,
    )
    return () => { cancelled = true }
  }, [client, connection, materialId])

  // A note visible next to the video wins over the bound one and over whatever tab was used last.
  const visibleNote = editor.groups.length > 1
    ? editor.groups.flatMap(group => (group.active !== videoPath && group.active !== null ? [group.active] : [])).find(isNote)
    : undefined
  const openNotes = allTabs(editor).filter(isNote)
  const note = visibleNote ?? binding?.defaultNotePath ?? (lastNote && openNotes.includes(lastNote) ? lastNote : openNotes[0])
  return { note, noteVisible: visibleNote !== undefined, setBinding }
}
