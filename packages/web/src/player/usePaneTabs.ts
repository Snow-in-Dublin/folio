import { useRef, useState } from 'react'
import type { RefObject } from 'react'
import { useEvent } from './useEvent.ts'
import type { TabId } from './videoHelpers.ts'

/**
 * Which tab of the reading pane is in front. Hidden tabs lose their scroll position, so it is saved on
 * the way out and handed to `restoreScroll` once the tab is visible again.
 */
export function usePaneTabs(
  scrollers: Readonly<Record<TabId, RefObject<HTMLElement | null>>>,
  restoreScroll: (tab: TabId, top: number) => void,
) {
  const [tab, setTab] = useState<TabId>('subtitles')
  /** A plugin tab covers the built-in one, which stays selected underneath. */
  const [pluginTab, setPluginTab] = useState<string | null>(null)
  const saved = useRef<Record<TabId, number>>({ subtitles: 0, bookmarks: 0, backlinks: 0 })

  const select = useEvent((next: TabId): void => {
    setPluginTab(null)
    if (next === tab) return
    const node = scrollers[tab].current
    if (node !== null) saved.current[tab] = node.scrollTop
    setTab(next)
    requestAnimationFrame(() => restoreScroll(next, saved.current[next]))
  })
  /** Brings the transcript to the front and leaves its scroll position to the caller. */
  const showSubtitles = useEvent((): void => {
    setPluginTab(null)
    setTab('subtitles')
  })

  return { tab, pluginTab, select, selectPlugin: setPluginTab, showSubtitles }
}
