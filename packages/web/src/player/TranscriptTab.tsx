import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import { MarkdownText } from '../agent/MarkdownText.tsx'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import type { Playback } from './playback.ts'
import { SubtitleScrollbar } from './SubtitleScrollbar.tsx'
import { BatchBar } from './TranscriptBatchBar.tsx'
import { TranscriptNotices } from './TranscriptNotices.tsx'
import { TranscriptRows } from './TranscriptRows.tsx'
import type { TranscriptRowsProps } from './TranscriptRows.tsx'
import { SearchBar } from './TranscriptSearchBar.tsx'
import type { MaterialOutline } from './useMaterialOutline.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import type { ChapterSection } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './TranscriptTab.module.css'

export interface TranscriptTabProps extends TranscriptRowsProps {
  readonly hidden: boolean
  readonly outline: MaterialOutline
}

/** The subtitles tab: summary, chapters, key points and cues in one scrolling list. */
export function TranscriptTab({ hidden, outline, ...rowsProps }: TranscriptTabProps) {
  const { playback, source, editing, notes, view, scrollerRef } = rowsProps
  const { follow, search, landmarks, showKeyPoints, summaryOpen, toggleSummary } = view
  const { list, cues, revision } = source
  const { chapters, summary, chunks } = outline

  return (
    <div className={shared['scrollWrap']} data-testid="script-page" hidden={hidden}>
      {search.open && list.length > 0 && <SearchBar search={search} />}
      {editing.batch.active && revision !== undefined && list.length > 0 && (
        <BatchBar source={source} editing={editing} onExcerpt={notes.excerptCues} />
      )}
      <TranscriptNotices source={source} editing={editing} noSubtitles={cues !== null && list.length === 0 && chapters.length === 0} />

      <div
        ref={scrollerRef}
        className={shared['scroller']}
        data-testid="transcript"
        data-total-cues={list.length}
        data-no-chapters={chapters.length === 0 || undefined}
        onScroll={event => follow.onScroll(event.currentTarget.scrollTop)}
      >
        {summary && <Overview text={summary} open={summaryOpen} onToggle={toggleSummary} />}
        {cues === null && <p className={shared['empty']}>{t('player.transcriptLoading')}</p>}
        {cues !== null && list.length === 0 && (
          chapters.length === 0 ? <NoSubtitles source={source} /> : <ChapterList chapters={chapters} playback={playback} />
        )}
        {source.fallback === 'corrupt' && list.length > 0 && (
          <p className={shared['notice']} data-testid="transcript-fallback">
            {t('player2.fallbackCorruptNotice')}
          </p>
        )}
        {list.length > 0 && <TranscriptRows {...rowsProps} />}
      </div>

      <SubtitleScrollbar
        scrollerRef={scrollerRef}
        landmarks={landmarks}
        onJumpLandmark={view.jumpToLandmark}
        contentKey={`${list.length}:${chapters.length}:${search.query}:${summaryOpen ? 1 : 0}:${showKeyPoints ? chunks.length : 0}`}
      />

      {!editing.batch.active && follow.astray && notes.receipt === null && (
        <button type="button" className={styles['follow']} data-testid="transcript-follow" onClick={follow.resume}>
          <Icon name="arrow-down" size="xs" />
          <span>{t('player.follow')}</span>
        </button>
      )}
    </div>
  )
}

const Overview = memo(function Overview({ text, open, onToggle }: { text: string; open: boolean; onToggle: () => void }) {
  const { openAnchor } = useApp()
  return (
    <div style={{ paddingTop: 8 }}>
      <button type="button" className={styles['chSumBtn']} style={{ marginBottom: open ? 4 : 6 }} onClick={onToggle}>
        <Icon name="ai" size="xs" />
        <span>{open ? t('player2.collapseOverview') : t('player2.expandOverview')}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size="xs" />
      </button>
      {open && (
        <div className={styles['summaryCard']}>
          <div className={styles['summaryCardHead']}>
            <span>{t('player2.overviewTitle')}</span>
          </div>
          <MarkdownText text={text} onOpenAnchor={anchor => openAnchor(anchor)} />
        </div>
      )}
    </div>
  )
})

/** Shown instead of rows for a video that has an outline but no subtitles. */
function ChapterList({ chapters, playback }: { chapters: readonly ChapterSection[]; playback: Playback }) {
  return (
    <div style={{ paddingTop: 6 }}>
      {chapters.map(chapter => (
        <div key={chapter.id} className={shared['listItem']}>
          <button type="button" className={shared['listJump']} onClick={() => playback.seek(chapter.start)}>
            <div className={shared['listHead']}>
              <span className={shared['chIdx']}>{chapter.index}</span>
              <span className={shared['listTitle']}>{chapter.title}</span>
              <span className={shared['listTime']}>{formatTimestamp(chapter.start)}</span>
            </div>
          </button>
        </div>
      ))}
    </div>
  )
}

/** Title and explanation for a transcript with nothing in it. */
function emptyText({ loadFailed, sidecarError, fallback }: TranscriptSource): readonly [title: string, description: string] {
  if (loadFailed) return [t('player2.noSubLoadFailedTitle'), t('player2.noSubLoadFailedDesc')]
  if (sidecarError === 'too_large') return [t('player2.noSubTooLargeTitle'), t('player2.noSubTooLargeDesc')]
  if (sidecarError === 'corrupt') return [t('player2.noSubCorruptTitle'), t('player2.noSubSidecarCorruptDesc')]
  if (fallback === 'corrupt') return [t('player2.noSubCorruptTitle'), t('player2.noSubFallbackCorruptDesc')]
  if (fallback === 'none') return [t('player2.noSubNoneTitle'), t('player2.noSubNoneDesc')]
  return [t('player2.noSubUnavailableTitle'), t('player2.noSubUnavailableDesc')]
}

function NoSubtitles({ source }: { source: TranscriptSource }) {
  const [title, description] = emptyText(source)
  return (
    <div className={styles['noSubBar']} data-testid="transcript-empty" data-fallback={source.loadFailed ? 'load_failed' : source.fallback}>
      <div className={styles['noSubText']}>
        <strong className={styles['noSubTitle']}>{title}</strong>
        <p className={styles['noSubDesc']}>{description}</p>
      </div>
      <Button size="sm" data-testid="transcript-reload" onClick={source.reload}>
        {t('player2.reloadTranscript')}
      </Button>
    </div>
  )
}
