import { useEffect, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { buildLandmarks, landmarkTarget } from './landmarks.ts'
import { chaptersByRow, chunksByRow } from './outline.ts'
import type { OutlineChunk } from './outline.ts'
import type { Playback } from './playback.ts'
import { useEvent } from './useEvent.ts'
import { FOLLOW_CLEARANCE, useFollowPlayback } from './useFollowPlayback.ts'
import type { MaterialOutline } from './useMaterialOutline.ts'
import { useCurrentChapter } from './usePlayback.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import { useTranscriptSearch } from './useTranscriptSearch.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import { useVirtualRows } from './useVirtualRows.ts'

const NO_ROWS: readonly number[] = []
const NO_CHUNKS: ReadonlyMap<number, OutlineChunk[]> = new Map()

/**
 * What the subtitles tab shows and where it is scrolled to. Lives in the reading pane rather than in the
 * tab, because folding the pane removes the tab while search, selection and follow state stay.
 */
export function useTranscriptView({
  playback,
  source,
  editing: { line, batch },
  outline,
  scrollerRef,
  mounted,
  visible,
}: {
  playback: Playback
  source: TranscriptSource
  editing: TranscriptEditing
  outline: MaterialOutline
  scrollerRef: RefObject<HTMLDivElement>
  /** The pane is unfolded. */
  mounted: boolean
  visible: boolean
}) {
  const { list } = source
  const [showKeyPoints, setShowKeyPoints] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(false)
  const chapterNodes = useRef(new Map<string, HTMLDivElement>())
  const jumpNodes = useRef(new Map<number, HTMLDivElement>())
  const topBeforeBatch = useRef(0)

  const rows = useVirtualRows({ count: list.length, scrollerRef, mounted, visible, keepHeight: line.editing?.index })
  const follow = useFollowPlayback({ playback, cues: list, rows, scrollerRef, visible, paused: batch.active || line.editing !== null })
  const search = useTranscriptSearch(list, row => {
    follow.stop()
    rows.scrollToRow(row, FOLLOW_CLEARANCE)
  })

  const currentChapterId = useCurrentChapter(playback, outline.chapters)?.id
  const chapterRows = useMemo(() => chaptersByRow(outline.chapters, list), [outline.chapters, list])
  const chunkRows = useMemo(() => (showKeyPoints ? chunksByRow(outline.chunks, list) : NO_CHUNKS), [outline.chunks, list, showKeyPoints])
  const matches = search.open ? search.matches : NO_ROWS
  const landmarks = useMemo(
    () => buildLandmarks({ cues: list, chapterRows, currentChapterId, matches, matchPosition: search.position }),
    [list, chapterRows, currentChapterId, matches, search.position],
  )

  const jumpToLandmark = useEvent((id: string): void => {
    const target = landmarkTarget(id)
    if (target.kind === 'cue') {
      search.select(target.row)
      return
    }
    const node = chapterNodes.current.get(target.id)
    if (node !== undefined) {
      rows.scrollTo(Math.max(0, node.offsetTop - 2), 'smooth')
      return
    }
    for (const [row, chapter] of chapterRows) {
      if (chapter.id === target.id) {
        follow.stop()
        rows.scrollToRow(row, 6)
        return
      }
    }
  })

  const toggleBatch = useEvent((): void => {
    if (source.revision === undefined) return
    const node = scrollerRef.current
    if (batch.active) {
      batch.exit()
      if (node !== null) rows.scrollTo(topBeforeBatch.current)
    } else {
      if (mounted && visible && node !== null) topBeforeBatch.current = node.scrollTop
      follow.stop()
      batch.enter()
    }
  })

  const toggleKeyPoints = useEvent((): void => setShowKeyPoints(!showKeyPoints))
  const toggleSummary = useEvent((): void => setSummaryOpen(!summaryOpen))

  // After an edit, keyboard focus goes back to the row. It may first have to be scrolled into existence.
  const { focusRow, focusDone } = line
  const { range, scrollToRow } = rows
  useEffect(() => {
    if (focusRow === null) return
    const node = jumpNodes.current.get(focusRow)
    if (node === undefined && mounted && focusRow < list.length) {
      scrollToRow(focusRow)
      return
    }
    node?.focus()
    focusDone()
  }, [focusRow, focusDone, list, mounted, range, scrollToRow])

  return {
    rows, follow, search, landmarks, chapterRows, chunkRows, chapterNodes, jumpNodes,
    showKeyPoints, toggleKeyPoints, summaryOpen, toggleSummary, jumpToLandmark, toggleBatch,
  }
}

export type TranscriptView = ReturnType<typeof useTranscriptView>
