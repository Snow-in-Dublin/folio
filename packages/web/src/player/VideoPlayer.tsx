import { formatTimestamp } from '@folio/shared'
import { memo, useEffect, useRef, useState } from 'react'
import type { MouseEvent } from 'react'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import { t, useLocale } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { NoteTargetPicker } from '../notes/NoteTargetPicker.tsx'
import { activeTabOf } from '../state/editorGroups.ts'
import type { MaterialRow } from '../state/materials.ts'
import { ControlBar } from './ControlBar.tsx'
import { LoopPopover } from './LoopPopover.tsx'
import { MorePopover } from './MorePopover.tsx'
import type { Playback } from './playback.ts'
import { PreprocessDialog } from './PreprocessDialog.tsx'
import { ReadingPane } from './ReadingPane.tsx'
import type { ReadingPaneHandle } from './ReadingPane.tsx'
import { SpeedPopover } from './SpeedPopover.tsx'
import { SplitHandle } from './SplitHandle.tsx'
import { SubtitlePopover } from './SubtitlePopover.tsx'
import { Timeline } from './Timeline.tsx'
import { useBookmarks } from './useBookmarks.ts'
import { useEvent } from './useEvent.ts'
import { useMaterialOutline } from './useMaterialOutline.ts'
import { useNoteCapture } from './useNoteCapture.ts'
import { useCurrentChapter, usePlayback, usePlaybackState } from './usePlayback.ts'
import { usePlayerLayout } from './usePlayerLayout.ts'
import { usePlayerShortcuts, useSeekStep } from './usePlayerShortcuts.ts'
import { usePopovers } from './usePopovers.ts'
import { useSubtitleStyle } from './useSubtitleStyle.ts'
import { useTranscriptEditing } from './useTranscriptEditing.ts'
import { useTranscriptSource } from './useTranscriptSource.ts'
import type { ChapterSection } from './videoHelpers.ts'
import { VideoStage } from './VideoStage.tsx'
import { VolumePopover } from './VolumePopover.tsx'
import shared from './playerShared.module.css'
import styles from './VideoPlayer.module.css'

export {
  FALLBACK_ROW_HEIGHT,
  SEEK_STEPS,
  SEEK_STEP_STORAGE_KEY,
  VIRTUAL_THRESHOLD,
  computeTranscriptOffsets,
  computeVirtualRange,
  findRowAtOffset,
  pickSiblingVideos,
  readBookmarks,
  readSeekStep,
  shouldLoopAB,
  toggleBookmarkAt,
  writeBookmarks,
} from './videoHelpers.ts'
export type { SeekStep, VideoBookmark, VirtualRange } from './videoHelpers.ts'

export interface VideoPlayerProps {
  readonly path: string
  readonly material: MaterialRow
  /** The player's tab has the focus of the workbench, so its shortcuts work. */
  readonly active: boolean
  /** The player is on screen; playback pauses when it is not. */
  readonly visible?: boolean
  readonly registered?: boolean
}

/**
 * A video with its transcript, notes and library data. State lives in the hooks below, each of which
 * owns one concern; the playhead lives in `playback`, outside React, so a tick re-renders only what
 * shows the time. State is per material: render it with `key={material.id}`, as `VideoDocument` does.
 */
export const VideoPlayer = memo(function VideoPlayer({ path, material, active, visible = active, registered = true }: VideoPlayerProps) {
  const { app, connection, media } = useApp()
  const job = useStore(app.store, state => state.media.jobs.get(material.id))
  const transcriptRef = useRef<HTMLDivElement>(null)
  const pane = useRef<ReadingPaneHandle>(null)
  const [preprocessOpen, setPreprocessOpen] = useState(false)
  const [previewing, setPreviewing] = useState(false)

  const playback = usePlayback({ path, material, visible, registered, transcriptRef })
  const duration = usePlaybackState(playback, state => state.duration)
  const source = useTranscriptSource(material.id, path)
  const editing = useTranscriptEditing(material.id, source)
  const outline = useMaterialOutline({ materialId: material.id, registered, job, duration })
  const bookmarks = useBookmarks(material.id, playback, source.list)
  const notes = useNoteCapture(path, material, playback)
  const subtitle = useSubtitleStyle(material.id)
  const noSubtitles = source.cues !== null && source.list.length === 0 && outline.chapters.length === 0
  const layout = usePlayerLayout({ materialId: material.id, playback, active, noSubtitles })
  const popovers = usePopovers(layout.rootRef)
  const [seekStep, setSeekStep] = useSeekStep()

  useEffect(() => {
    if (connection === 'open') void media.reloadMaterials().catch(() => undefined)
  }, [media, connection, path])

  usePlayerShortcuts({
    active,
    rootRef: layout.rootRef,
    playback,
    seekStep,
    commands: {
      insertTime: notes.insertTime,
      toggleSubtitle: () => subtitle.update({ visible: !subtitle.prefs.visible }),
      toggleFullscreen: layout.toggleFullscreen,
      toggleBookmark: bookmarks.toggle,
      openSearch: source.list.length > 0 ? () => pane.current?.openSearch() : undefined,
    },
  })

  const toggleBatch = useEvent((): void => pane.current?.toggleBatch())
  const openPreprocess = useEvent((): void => setPreprocessOpen(true))
  const closePreprocess = useEvent((): void => setPreprocessOpen(false))
  const src = registered ? `/media/${encodeURIComponent(material.id)}` : undefined

  return (
    <div
      ref={layout.rootRef}
      className={styles['player']}
      data-testid="video-player"
      data-active={active}
      data-folded={layout.folded || undefined}
      data-wide-split={layout.sideBySide || undefined}
      data-no-sub={noSubtitles || undefined}
    >
      <div className={styles['body']}>
        <section ref={layout.mediaColRef} className={styles['mediaCol']} data-fullscreen={layout.fullscreen || undefined}>
          <VideoStage
            playback={playback}
            stageRef={layout.stageRef}
            src={src}
            height={layout.stageHeight}
            canvas={layout.canvas}
            cues={source.list}
            chapters={outline.chapters}
            subtitle={subtitle}
            subtitleHidden={previewing}
            onToggleFullscreen={layout.toggleFullscreen}
          />
          <div ref={layout.controlsRef} className={styles['controls']} onClick={releaseFocus}>
            <Timeline
              playback={playback}
              src={src}
              cues={source.list}
              chapters={outline.chapters}
              bookmarks={bookmarks.items}
              playerWidth={layout.playerWidth}
              onPreviewChange={setPreviewing}
            />
            <ControlBar
              playback={playback}
              popovers={popovers}
              layout={layout}
              subtitleVisible={subtitle.prefs.visible}
              onCaptureFrame={notes.noteVisible ? notes.captureFrame : undefined}
            />
          </div>
          <WideMeta title={material.title} duration={duration} playback={playback} chapters={outline.chapters} cueCount={source.list.length} />
        </section>

        {!noSubtitles && !layout.folded && !layout.sideBySide && (
          <SplitHandle ratio={layout.splitRatio} available={layout.splitHeight} onChange={layout.setSplitRatio} />
        )}

        <ReadingPane
          ref={pane}
          path={path}
          material={material}
          registered={registered}
          job={job}
          preprocessOpen={preprocessOpen}
          onOpenPreprocess={openPreprocess}
          playback={playback}
          layout={layout}
          transcriptRef={transcriptRef}
          source={source}
          editing={editing}
          outline={outline}
          notes={notes}
          bookmarks={bookmarks}
        />
      </div>

      <LoopPopover playback={playback} popovers={popovers} />
      <SpeedPopover playback={playback} popovers={popovers} />
      <VolumePopover playback={playback} popovers={popovers} />
      <SubtitlePopover popovers={popovers} subtitle={subtitle} />
      <MorePopover
        playback={playback}
        popovers={popovers}
        layout={layout}
        path={path}
        material={material}
        registered={registered}
        source={source}
        editing={editing}
        seekStep={seekStep}
        onSeekStep={setSeekStep}
        onOpenPicker={notes.openPicker}
        onOpenPreprocess={openPreprocess}
        onToggleBatch={toggleBatch}
      />
      <PreprocessDialog open={preprocessOpen} material={material} job={job} onClose={closePreprocess} />
      {notes.pickerOpen && (
        <NoteTargetPicker
          materialId={material.id}
          materialTitle={material.title}
          defaultNewName={`${basename(path)}.md`}
          onBound={notes.bind}
          onClose={notes.closePicker}
        />
      )}
    </div>
  )
})

/**
 * Buttons keep the focus after a mouse click, and a focused button swallows the player's shortcuts.
 * Popover buttons keep it: closing the popover returns the focus to them.
 */
function releaseFocus(event: MouseEvent): void {
  if (event.detail === 0 || !(event.target instanceof Element)) return
  const button = event.target.closest('button')
  if (button !== null && button.getAttribute('aria-haspopup') === null) button.blur()
}

/** Title card under the video, visible in the side-by-side layout. */
const WideMeta = memo(function WideMeta({
  title,
  duration,
  playback,
  chapters,
  cueCount,
}: {
  title: string
  duration: number
  playback: Playback
  chapters: readonly ChapterSection[]
  cueCount: number
}) {
  useLocale()
  const chapter = useCurrentChapter(playback, chapters)
  return (
    <div className={styles['wideMeta']}>
      <div className={styles['wideMetaHead']}>
        <span className={styles['wideMetaTitle']} title={title}>{title}</span>
        <span className={shared['chRange']}>{formatTimestamp(duration || 0)}</span>
      </div>
      <div className={styles['wideMetaSub']}>
        {chapter !== undefined ? t('player2.currentChapterMeta', { index: chapter.index, title: chapter.title }) : t('player2.totalCuesMeta', { n: cueCount })}
      </div>
    </div>
  )
})

/** Opens a video file as a material, then renders the player. Registration errors stay on screen. */
export function VideoDocument({ path, visible }: { path: string; visible?: boolean }) {
  const { client, editor, app, media } = useApp()
  const registered = useStore(app.store, state => state.media.index.byPath.get(path))
  const [row, setRow] = useState<MaterialRow | undefined>(registered)
  const [detached, setDetached] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const wasRegistered = useRef(registered !== undefined)
  const active = activeTabOf(editor) === path
  const isVisible = visible ?? active

  useEffect(() => {
    if (registered) {
      setRow(registered)
      setDetached(false)
    } else if (row && wasRegistered.current) {
      setDetached(true)
    }
    wasRegistered.current = registered !== undefined
  }, [registered, row])

  useEffect(() => {
    if (registered || detached || row || !media.isCurrent()) {
      setError(null)
      setErrorCode(null)
      return
    }
    let cancelled = false
    void client.request('materials/register', { path }).then(
      result => {
        if (!cancelled) {
          setRow(result.material)
          setError(null)
        }
      },
      (caught: unknown) => {
        if (cancelled) return
        const code = caught instanceof GatewayRequestError ? caught.code : null
        setErrorCode(code)
        setError(code === 'not_found' || code === 'outside_workspace' || code === 'invalid_path' ? t('player.outside') : t('player.mediaGeneric'))
      },
    )
    return () => {
      cancelled = true
    }
  }, [client, detached, path, registered, row, media])

  if (error !== null && row === undefined) {
    return (
      <div className={styles['error']} data-testid="video-error" data-code={errorCode ?? ''}>
        {error}
      </div>
    )
  }
  if (row === undefined) return <div className={styles['error']}>{t('player.opening')}</div>
  return <VideoPlayer key={row.id} path={path} material={row} active={active} visible={isVisible} registered={!detached} />
}
