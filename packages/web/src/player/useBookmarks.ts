import { formatTimestamp } from '@folio/shared'
import { useMemo, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import type { Playback } from './playback.ts'
import { activeCoveringCueIndex } from './transcript.ts'
import type { Cue } from './transcript.ts'
import { useEvent } from './useEvent.ts'
import { readBookmarks, toggleBookmarkAt, writeBookmarks } from './videoHelpers.ts'
import type { VideoBookmark } from './videoHelpers.ts'

export interface Bookmarks {
  readonly items: readonly VideoBookmark[]
  /** Adds a bookmark at the playhead, or removes the one already there. */
  toggle(): void
  remove(time: number): void
  clear(): void
}

/** Bookmarks of one video, kept in local storage. */
export function useBookmarks(materialId: string, playback: Playback, cues: readonly Cue[]): Bookmarks {
  const { toast } = useApp()
  const [items, setItems] = useState<readonly VideoBookmark[]>(() => readBookmarks(materialId))
  const latest = useRef(items)

  const save = (next: readonly VideoBookmark[]): void => {
    latest.current = next
    setItems(next)
    writeBookmarks(materialId, next)
  }

  const toggle = useEvent((): void => {
    const now = playback.currentTime()
    if (!Number.isFinite(now)) return
    const { next, action } = toggleBookmarkAt(latest.current, now, cues[activeCoveringCueIndex(cues, now)]?.text)
    save(next)
    toast(t(action === 'added' ? 'player2.bookmarkAdded' : 'player2.bookmarkRemoved', { time: formatTimestamp(now) }), 'info')
  })
  const remove = useEvent((time: number): void => save(latest.current.filter(bookmark => bookmark.time !== time)))
  const clear = useEvent((): void => save([]))

  return useMemo(() => ({ items, toggle, remove, clear }), [items, toggle, remove, clear])
}
