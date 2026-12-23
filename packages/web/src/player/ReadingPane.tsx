import { forwardRef, memo, useImperativeHandle, useMemo, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { PluginPlayerSideTabView } from '../plugins/PluginSlots.tsx'
import type { MaterialRow } from '../state/materials.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { NewNoteInlinePanel } from './NewNoteInlinePanel.tsx'
import { PaneTabBar } from './PaneTabBar.tsx'
import { PaneToolStrip } from './PaneToolStrip.tsx'
import type { Playback } from './playback.ts'
import { ReceiptBar } from './ReceiptBar.tsx'
import { TranscriptTab } from './TranscriptTab.tsx'
import { useBacklinks } from './useBacklinks.ts'
import type { Bookmarks } from './useBookmarks.ts'
import { useEvent } from './useEvent.ts'
import type { MaterialOutline } from './useMaterialOutline.ts'
import type { NoteCapture } from './useNoteCapture.ts'
import { usePaneTabs } from './usePaneTabs.ts'
import type { PlayerLayout } from './usePlayerLayout.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import { useTranscriptView } from './useTranscriptView.ts'
import { stripMediaExt } from './videoHelpers.ts'
import type { TabId } from './videoHelpers.ts'
import { BacklinksTab, BookmarksTab } from './VideoSideTabs.tsx'
import shared from './playerShared.module.css'
import styles from './ReadingPane.module.css'

export interface ReadingPaneHandle {
  /** Opens the transcript search and focuses it. */
  openSearch(): void
  /** Enters or leaves batch correction, showing the transcript. */
  toggleBatch(): void
}

export interface ReadingPaneProps {
  readonly path: string
  readonly material: MaterialRow
  readonly registered: boolean
  readonly job: PreprocessStatus | undefined
  readonly preprocessOpen: boolean
  readonly onOpenPreprocess: () => void
  readonly playback: Playback
  readonly layout: Pick<PlayerLayout, 'folded' | 'toggleFold' | 'unfold'>
  /** The transcript's scroller, which the chat reads selected text from. */
  readonly transcriptRef: RefObject<HTMLDivElement>
  readonly source: TranscriptSource
  readonly editing: TranscriptEditing
  readonly outline: MaterialOutline
  readonly notes: NoteCapture
  readonly bookmarks: Bookmarks
}

/** Transcript, bookmarks, backlinks and plugin tabs next to or below the video. */
export const ReadingPane = memo(forwardRef<ReadingPaneHandle, ReadingPaneProps>(function ReadingPane(
  { path, material, registered, job, preprocessOpen, onOpenPreprocess, playback, layout, transcriptRef, source, editing, outline, notes, bookmarks },
  ref,
) {
  const { pluginSnapshot } = useApp()
  const { folded, toggleFold, unfold } = layout
  const bookmarksRef = useRef<HTMLDivElement>(null)
  const backlinksRef = useRef<HTMLDivElement>(null)
  const scrollers = { subtitles: transcriptRef, bookmarks: bookmarksRef, backlinks: backlinksRef }

  const { tab, pluginTab, select, selectPlugin, showSubtitles } = usePaneTabs(scrollers, (next, top) => {
    if (next === 'subtitles') view.rows.scrollTo(top)
    else if (scrollers[next].current !== null) scrollers[next].current.scrollTop = top
  })
  const { playerSideTabs } = pluginSnapshot
  const pluginTabs = useMemo(
    () => playerSideTabs.map(plugin => ({ key: `${plugin.pluginId}:${plugin.tabId}`, label: plugin.title, plugin })),
    [playerSideTabs],
  )
  const activePlugin = pluginTabs.find(item => item.key === pluginTab)?.plugin
  const selected = activePlugin === undefined ? tab : `${activePlugin.pluginId}:${activePlugin.tabId}`

  const view = useTranscriptView({
    playback, source, editing, outline, scrollerRef: transcriptRef, mounted: !folded, visible: selected === 'subtitles',
  })
  const backlinks = useBacklinks(material.id, playback, selected === 'backlinks')
  const { search } = view
  const { batch, busy } = editing

  const selectTab = useEvent((next: TabId): void => {
    if (next === 'backlinks' && selected !== 'backlinks') backlinks.anchorHere()
    select(next)
    if (folded) toggleFold()
  })
  const selectPluginTab = useEvent((key: string): void => {
    selectPlugin(key)
    if (folded) unfold()
  })
  const openSearch = useEvent((): void => {
    // The input must exist before this returns, or the next keys typed go to whatever had the focus.
    flushSync(() => {
      unfold()
      showSubtitles()
      search.show()
    })
    search.inputRef.current?.focus()
  })
  const toggleSearch = useEvent((): void => {
    if (search.open) {
      unfold()
      search.close()
    } else {
      openSearch()
    }
  })
  const toggleBatch = useEvent((): void => {
    if (!batch.active) {
      unfold()
      showSubtitles()
    }
    view.toggleBatch()
  })
  const toggleKeyPoints = useEvent((): void => {
    showSubtitles()
    view.toggleKeyPoints()
  })
  useImperativeHandle(ref, () => ({ openSearch, toggleBatch }), [openSearch, toggleBatch])

  // Plugins mount again whenever this object changes, so it must outlive playback ticks.
  const pluginContext = useMemo(
    () => ({ materialId: material.id, currentTime: playback.currentTime, seek: (seconds: number) => playback.seek(seconds) }),
    [material.id, playback],
  )

  const searchable = selected === 'subtitles' && source.list.length > 0

  return (
    <section className={styles['pane']}>
      <PaneTabBar
        selected={selected}
        chapterCount={outline.chapters.length}
        bookmarkCount={bookmarks.items.length}
        backlinkCount={backlinks.status === null ? undefined : backlinks.hits.length}
        pluginTabs={pluginTabs}
        folded={folded}
        searchOpen={searchable ? search.open : undefined}
        batchActive={searchable && source.revision !== undefined ? batch.active : undefined}
        batchDisabled={busy}
        onSelect={selectTab}
        onSelectPlugin={selectPluginTab}
        onToggleSearch={toggleSearch}
        onToggleBatch={toggleBatch}
        onToggleFold={toggleFold}
      />
      {!registered && <RemovedNotice path={path} />}
      {!folded && (
        <>
          {registered && (
            <PaneToolStrip
              keyPointsShown={view.showKeyPoints}
              onToggleKeyPoints={toggleKeyPoints}
              job={job}
              stale={material.stale}
              preprocessOpen={preprocessOpen}
              onOpenPreprocess={onOpenPreprocess}
            />
          )}
          {notes.pending !== null && (
            <NewNoteInlinePanel
              insert={notes.pending}
              defaultName={t('player2.defaultNoteName', { name: stripMediaExt(basename(path)) })}
              onSubmit={notes.createNote}
              onClose={notes.dismissPending}
            />
          )}
          <TranscriptTab
            hidden={selected !== 'subtitles'}
            path={path}
            material={material}
            playback={playback}
            source={source}
            editing={editing}
            outline={outline}
            notes={notes}
            view={view}
            scrollerRef={transcriptRef}
          />
          <BookmarksTab hidden={selected !== 'bookmarks'} scrollerRef={bookmarksRef} playback={playback} bookmarks={bookmarks} />
          <BacklinksTab hidden={selected !== 'backlinks'} scrollerRef={backlinksRef} playback={playback} backlinks={backlinks} />
          {activePlugin !== undefined && (
            <div className={shared['scroller']} data-testid={`plugin-player-tab-${activePlugin.pluginId}-${activePlugin.tabId}`}>
              <PluginPlayerSideTabView tab={activePlugin} mountContext={pluginContext} />
            </div>
          )}
          <ReceiptBar notes={notes} />
        </>
      )}
    </section>
  )
}))

/** The video is no longer in the library; its transcript stays readable until it is added again. */
function RemovedNotice({ path }: { path: string }) {
  const { client, media, toast } = useApp()
  const [adding, setAdding] = useState(false)
  const register = (): void => {
    if (adding) return
    setAdding(true)
    void client.request('materials/register', { path }).then(
      () => { if (media.isCurrent()) setAdding(false) },
      () => {
        if (!media.isCurrent()) return
        setAdding(false)
        toast(t('player.mediaGeneric'), 'error')
      },
    )
  }
  return (
    <p className={shared['notice']} data-testid="player-removed">
      {t('player.removed')}
      <Button size="sm" busy={adding} onClick={register} className={shared['inlineBtn']}>
        {t('player.reregister')}
      </Button>
    </p>
  )
}
