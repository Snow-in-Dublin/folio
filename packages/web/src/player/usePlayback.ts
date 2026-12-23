import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useStore } from 'zustand'
import { formatTimestamp } from '@folio/shared'
import { useApp } from '../app/AppContext.tsx'
import type { MaterialRow } from '../state/materials.ts'
import { chapterAt } from './outline.ts'
import { createPlayback } from './playback.ts'
import type { Playback, PlaybackDeps, PlaybackState } from './playback.ts'
import type { ChapterSection } from './videoHelpers.ts'

/** Creates the playback of one mounted player and ties it to the element, visibility and registration. */
export function usePlayback({
  path,
  material,
  visible,
  registered,
  transcriptRef,
}: {
  path: string
  material: MaterialRow
  visible: boolean
  registered: boolean
  transcriptRef: RefObject<HTMLElement | null>
}): Playback {
  const { media, runtime: { videos }, flushWorkspaceState } = useApp()
  const deps: PlaybackDeps = {
    video: { path, materialId: material.id, title: material.title, fingerprint: material.fingerprint },
    media,
    videos,
    flush: flushWorkspaceState,
  }
  const latestDeps = useRef(deps)
  latestDeps.current = deps
  const [playback] = useState(() => createPlayback(() => latestDeps.current))
  const sourceVersion = usePlaybackState(playback, state => state.sourceVersion)

  useEffect(() => {
    if (!visible) playback.pause()
  }, [playback, visible])

  useEffect(() => {
    if (!registered) playback.unload()
  }, [playback, registered])

  useEffect(() => {
    if (registered) playback.syncElement()
  }, [playback, registered, sourceVersion])

  // Declared before the attach effect: attaching can run a pending jump, which must survive the reset.
  useEffect(() => {
    if (registered) playback.resetSource()
  }, [playback, path, material.id, registered, sourceVersion])

  useEffect(
    () => playback.attach(() => transcriptRef.current),
    [playback, transcriptRef, videos, media, path, material.id, sourceVersion],
  )

  return playback
}

export function usePlaybackState<T>(playback: Playback, selector: (state: PlaybackState) => T): T {
  return useStore(playback.store, selector)
}

/** The playhead as `m:ss`; re-renders once a second instead of on every tick. */
export function usePlaybackClock(playback: Playback): string {
  return usePlaybackState(playback, state => formatTimestamp(state.time))
}

export function useCurrentChapter(playback: Playback, chapters: readonly ChapterSection[]): ChapterSection | undefined {
  return usePlaybackState(playback, state => chapterAt(chapters, state.time))
}
