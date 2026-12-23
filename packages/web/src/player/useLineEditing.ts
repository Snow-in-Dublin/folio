import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import { describeError } from '../lib/errors.ts'
import { useEvent } from './useEvent.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'

export interface LineEditing {
  readonly editing: { readonly index: number; readonly draft: string } | null
  readonly saving: boolean
  /** Lines saved since this version was loaded, by row. */
  readonly changed: ReadonlyMap<number, string>
  /** Row that should take keyboard focus once it is on screen. */
  readonly focusRow: number | null
  /** Draft set aside because the transcript changed underneath it. */
  readonly keptDraft: string | undefined
  readonly textareaRef: { current: HTMLTextAreaElement | null }
  edit(index: number, draft: string): void
  save(index: number, text: string): void
  cancel(index: number): void
  focusDone(): void
  keepDraft(): void
  discardKeptDraft(): void
}

/** Editing one transcript line in place. */
export function useLineEditing({
  materialId,
  source,
  writable,
  onConflict,
}: {
  materialId: string
  source: TranscriptSource
  /** False while no complete version is loaded or a newer one is on its way. */
  writable: boolean
  onConflict: () => void
}): LineEditing {
  const { client, media, toast } = useApp()
  const { revision } = source
  const [editing, setEditing] = useState<{ index: number; draft: string } | null>(null)
  const [saving, setSaving] = useState(false)
  const [changed, setChanged] = useState<ReadonlyMap<number, string>>(() => new Map())
  const [focusRow, setFocusRow] = useState<number | null>(null)
  const [keptDraft, setKeptDraft] = useState<string>()
  const [refocus, setRefocus] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // Every load starts by clearing the revision; the marks belong to the version before it.
  useEffect(() => {
    if (revision === undefined) setChanged(new Map())
  }, [revision])

  // The textarea is disabled while saving, so focus can only return to it afterwards.
  useEffect(() => {
    if (saving || !refocus) return
    textareaRef.current?.focus()
    setRefocus(false)
  }, [saving, refocus])

  const cancel = useEvent((index: number): void => {
    setEditing(null)
    setFocusRow(index)
  })

  const save = useEvent((index: number, text: string): void => {
    if (saving || !writable || revision === undefined) return
    const trimmed = text.trim()
    if (trimmed === '') {
      cancel(index)
      return
    }
    const n = source.cues?.[index]?.n ?? index
    setSaving(true)
    void client.request('materials/transcript/edit', { revision, id: materialId, edits: [{ n, text: trimmed }] }).then(
      result => {
        if (!media.isCurrent()) return
        setSaving(false)
        setEditing(current => (current?.index === index ? null : current))
        const line = result.segments.find(segment => segment.n === n)
        source.applySaved(index, line?.text, result)
        if (line !== undefined) setChanged(current => new Map(current).set(index, line.text))
        setFocusRow(index)
      },
      (error: unknown) => {
        if (!media.isCurrent()) return
        setSaving(false)
        if (error instanceof GatewayRequestError && error.code === 'conflict') onConflict()
        setRefocus(true)
        toast(describeError(error), 'error')
      },
    )
  })

  const edit = useEvent((index: number, draft: string): void => setEditing({ index, draft }))
  const focusDone = useEvent((): void => setFocusRow(null))
  const keepDraft = useEvent((): void => {
    setKeptDraft(editing?.draft)
    setEditing(null)
  })
  const discardKeptDraft = useEvent((): void => setKeptDraft(undefined))

  return useMemo(
    () => ({ editing, saving, changed, focusRow, keptDraft, textareaRef, edit, save, cancel, focusDone, keepDraft, discardKeptDraft }),
    [editing, saving, changed, focusRow, keptDraft, edit, save, cancel, focusDone, keepDraft, discardKeptDraft],
  )
}
