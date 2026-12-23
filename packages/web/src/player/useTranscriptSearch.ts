import { useMemo, useRef, useState } from 'react'
import { findCues } from './transcript.ts'
import type { Cue } from './transcript.ts'
import { useEvent } from './useEvent.ts'

/** The search bar above the transcript. `onMatch` is told which row to bring into view. */
export function useTranscriptSearch(cues: readonly Cue[], onMatch: (row: number) => void) {
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [position, setPosition] = useState(0)
  const matches = useMemo(() => findCues(cues, query), [cues, query])
  const clampedPosition = matches.length === 0 ? 0 : Math.min(position, matches.length - 1)

  const show = useEvent((): void => setOpen(true))
  const close = useEvent((): void => {
    setQuery('')
    setPosition(0)
    setOpen(false)
  })
  const changeQuery = useEvent((next: string): void => {
    setQuery(next)
    setPosition(0)
    const first = findCues(cues, next)[0]
    if (first !== undefined) onMatch(first)
  })
  const step = useEvent((direction: 1 | -1): void => {
    if (matches.length === 0) return
    const next = (clampedPosition + direction + matches.length) % matches.length
    setPosition(next)
    onMatch(matches[next]!)
  })
  const select = useEvent((row: number): void => {
    const next = matches.indexOf(row)
    if (next >= 0) setPosition(next)
    onMatch(row)
  })

  return useMemo(
    () => ({ inputRef, open, query, position: clampedPosition, matches, show, close, changeQuery, step, select }),
    [open, query, clampedPosition, matches, show, close, changeQuery, step, select],
  )
}

export type TranscriptSearch = ReturnType<typeof useTranscriptSearch>
