import { useEffect, useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { useBatchCorrection } from './useBatchCorrection.ts'
import type { BatchCorrection } from './useBatchCorrection.ts'
import { useEvent } from './useEvent.ts'
import { useLineEditing } from './useLineEditing.ts'
import type { LineEditing } from './useLineEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'

export interface TranscriptEditing {
  readonly line: LineEditing
  readonly batch: BatchCorrection
  /** A line can be opened for editing right now. */
  readonly canEdit: boolean
  /** Entering or leaving batch mode is blocked by work in progress. */
  readonly busy: boolean
  /** The transcript changed elsewhere while a line is being edited; the user decides what happens to the draft. */
  readonly draftConflict: boolean
}

/**
 * Line editing and batch correction, plus the rule they share: when the stored transcript changes,
 * reload it, but never underneath an open draft or a running request.
 */
export function useTranscriptEditing(materialId: string, source: TranscriptSource): TranscriptEditing {
  const { client } = useApp()
  const { revision, reload } = source
  /** Version announced by the server, or a reason to reload when the version is not known. */
  const [announced, setAnnounced] = useState<string>()
  const writable = revision !== undefined && announced === undefined

  const onRewritten = useEvent((): void => setAnnounced(previous => previous ?? 'refresh'))
  const onConflict = useEvent((): void => setAnnounced('conflict'))
  const line = useLineEditing({ materialId, source, writable, onConflict })
  const batch = useBatchCorrection({ materialId, source, writable, onRewritten })

  useEffect(() => client.subscribe(message => {
    if (message.type === 'materials/transcriptChanged' && message.id === materialId) setAnnounced(message.revision)
    else if (message.type === 'hello') setAnnounced('reconnect')
  }), [client, materialId])

  const editing = line.editing !== null
  const working = line.saving || batch.correcting || batch.restoring
  useEffect(() => {
    if (announced === undefined || working) return
    if (announced !== revision) {
      if (editing) return
      reload()
    }
    setAnnounced(undefined)
  }, [announced, revision, editing, working, reload])

  const busy = working || editing
  const canEdit = revision !== undefined && !batch.active && !busy
  const draftConflict = announced !== undefined && editing && !line.saving
  return useMemo(() => ({ line, batch, canEdit, busy, draftConflict }), [line, batch, canEdit, busy, draftConflict])
}
