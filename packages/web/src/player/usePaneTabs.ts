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

  const saveCurrent = (): void => {
    if (pluginTab !== null) return
    const node = scrollers[tab].current
    if (node !== null) saved.current[tab] = node.scrollTop
  }

  const select = useEvent((next: TabId): void => {
    const leavingPlugin = pluginTab !== null
    if (!leavingPlugin && next === tab) return
    saveCurrent()
    setPluginTab(null)
    setTab(next)
    requestAnimationFrame(() => restoreScroll(next, saved.current[next]))
  })

  const selectPlugin = useEvent((key: string): void => {
    if (pluginTab === key) return
    saveCurrent()
    setPluginTab(key)
  })

  /** Brings the transcript to the front and restores its saved scroll position unless the caller positions it. */
  const showSubtitles = useEvent((restore = true): void => {
    if (pluginTab === null && tab === 'subtitles') return
    saveCurrent()
    setPluginTab(null)
    setTab('subtitles')
    if (restore) requestAnimationFrame(() => restoreScroll('subtitles', saved.current.subtitles))
  })

  return { tab, pluginTab, select, selectPlugin, showSubtitles }
}
