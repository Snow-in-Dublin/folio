import { formatTimestamp } from '@folio/shared'
import type { NoteBacklinkHit } from '@folio/protocol'
import type { RefObject } from 'react'
import { t } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import { SubtitleScrollbar } from './SubtitleScrollbar.tsx'
import type { VideoBookmark } from './videoHelpers.ts'
import styles from './VideoPlayer.module.css'

export interface VideoBookmarksTabProps {
  readonly hidden: boolean
  readonly scrollerRef: RefObject<HTMLDivElement>
  readonly time: number
  readonly bookmarks: readonly VideoBookmark[]
  readonly onToggleBookmark: () => void
  readonly onClearBookmarks: () => void
  readonly onSeek: (time: number) => void
  readonly onRemoveBookmark: (time: number) => void
}

export function VideoBookmarksTab(props: VideoBookmarksTabProps) {
  const { hidden, scrollerRef, time, bookmarks, onToggleBookmark, onClearBookmarks, onSeek, onRemoveBookmark } = props
  return (
    <div className={styles['scrollWrap']} data-testid="bookmarks-tab" hidden={hidden}>
      <div ref={scrollerRef} className={styles['scroller']}>
        <div className={styles['sectionTop']}>
          <Button size="sm" variant="secondary" icon={<Icon name="plus" size="xs" />} onClick={onToggleBookmark}>
            {t('player2.bookmarkAddAt', { time: formatTimestamp(time) })}
          </Button>
          {bookmarks.length > 0 && (
            <Button size="sm" variant="ghost" onClick={onClearBookmarks}>
              {t('player2.clear')}
            </Button>
          )}
        </div>
        {bookmarks.length === 0 ? (
          <p className={styles['empty']}>{t('player2.bookmarksEmpty')}</p>
        ) : (
          bookmarks.map(bm => (
            <div key={bm.time} className={styles['listItem']}>
              <button type="button" className={styles['listJump']} onClick={() => onSeek(bm.time)}>
                <div className={styles['listHead']}>
                  <span className={styles['listTime']}>{formatTimestamp(bm.time)}</span>
                </div>
                {bm.label && <span className={styles['listSub']}>{bm.label}</span>}
              </button>
              <button
                type="button"
                className={styles['chip']}
                data-icon-only="true"
                aria-label={t('player2.bookmarkRemoveAria', { time: formatTimestamp(bm.time) })}
                onClick={() => onRemoveBookmark(bm.time)}
              >
                <Icon name="close" size="xs" />
              </button>
            </div>
          ))
        )}
      </div>
      <SubtitleScrollbar scrollerRef={scrollerRef} landmarks={[]} onJumpLandmark={() => undefined} contentKey={bookmarks.length} />
    </div>
  )
}

export interface VideoBacklinksTabProps {
  readonly hidden: boolean
  readonly scrollerRef: RefObject<HTMLDivElement>
  readonly time: number
  readonly currentVideoTime: () => number
  readonly scope: 'all' | 'time' | 'window'
  readonly anchorTime: number
  readonly loading: boolean
  readonly status: { scanned: number; skipped: number; broken: number; truncated: boolean } | null
  readonly error: string | null
  readonly hits: readonly NoteBacklinkHit[]
  readonly query: string
  readonly possible: readonly { title: string; snippet: string }[]
  readonly onScopeChange: (scope: 'all' | 'time' | 'window', anchorTime?: number) => void
  readonly onRebuild: () => void
  readonly onOpenFile: (path: string, line: number) => void
  readonly onQueryChange: (query: string) => void
  readonly onSearchPossible: () => void
}

export function VideoBacklinksTab(props: VideoBacklinksTabProps) {
  const {
    hidden,
    scrollerRef,
    time,
    currentVideoTime,
    scope,
    anchorTime,
    loading,
    status,
    error,
    hits,
    query,
    possible,
    onScopeChange,
    onRebuild,
    onOpenFile,
    onQueryChange,
    onSearchPossible,
  } = props

  return (
    <div className={styles['scrollWrap']} data-testid="backlinks-tab" hidden={hidden}>
      <div ref={scrollerRef} className={styles['scroller']}>
        <div className={styles['sectionTop']} style={{ flexWrap: 'wrap' }}>
          <div className={styles['scopePills']} role="group" aria-label={t('player2.backlinksScopeAria')}>
            <button
              type="button"
              className={styles['scopePill']}
              data-active={scope === 'all'}
              onClick={() => onScopeChange('all')}
            >
              {t('player2.backlinksScopeAll')}
            </button>
            <button
              type="button"
              className={styles['scopePill']}
              data-active={scope === 'time'}
              onClick={() => onScopeChange('time', Math.floor(currentVideoTime()))}
            >
              {t('player2.backlinksScopeCurrent', { time: formatTimestamp(scope === 'time' ? anchorTime : time) })}
            </button>
            <button
              type="button"
              className={styles['scopePill']}
              data-active={scope === 'window'}
              onClick={() => onScopeChange('window', Math.floor(currentVideoTime()))}
            >
              ±15s
            </button>
          </div>
          <Button size="sm" variant="ghost" busy={loading} icon={<Icon name="refresh" size="xs" />} onClick={onRebuild}>
            {t('player2.rebuildIndex')}
          </Button>
        </div>

        {status !== null && (
          <p className={styles['chRange']} style={{ marginBottom: 8 }}>
            {t('player2.backlinksStatus', { scanned: status.scanned, skipped: status.skipped, broken: status.broken })}
            {status.truncated ? t('player2.backlinksTruncated') : ''}
          </p>
        )}

        {error !== null && <p className={styles['modalError']} role="alert">{error}</p>}

        {hits.length === 0 && !loading ? (
          <p className={styles['empty']}>{t('player2.backlinksEmpty')}</p>
        ) : (
          hits.map((hit, idx) => (
            <div key={`${hit.noteId}:${hit.line}:${idx}`} className={styles['listItem']}>
              <button
                type="button"
                className={styles['listJump']}
                onClick={() => onOpenFile(hit.path, hit.line)}
              >
                <div className={styles['listHead']}>
                  <span className={styles['listTitle']}>
                    {hit.title}
                    {hit.heading ? ` · ${hit.heading}` : ''}
                    {hit.isDraft ? t('player2.draftSuffix') : ''}
                  </span>
                  <Icon name="external" size="xs" className={styles['listExternalIcon']} />
                </div>
                <span className={styles['listSub']}>{hit.snippet}</span>
              </button>
            </div>
          ))
        )}

        <div className={styles['popDivider']} style={{ margin: '12px 0 8px' }} />
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          <input
            type="text"
            className={styles['searchInput']}
            value={query}
            placeholder={t('player2.possibleSourcesPlaceholder')}
            onChange={event => onQueryChange(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                onSearchPossible()
              }
            }}
          />
          <Button size="sm" variant="secondary" onClick={onSearchPossible}>{t('player2.search')}</Button>
        </div>
        {possible.map((hit, idx) => (
          <div key={`pos:${idx}`} className={styles['listItem']}>
            <div className={styles['listJump']} style={{ cursor: 'default' }}>
              <span className={styles['listTitle']}>{t('player2.possibleSourceTitle', { title: hit.title })}</span>
              <span className={styles['listSub']}>{hit.snippet}</span>
            </div>
          </div>
        ))}
      </div>
      <SubtitleScrollbar scrollerRef={scrollerRef} landmarks={[]} onJumpLandmark={() => undefined} contentKey={`${hits.length}:${possible.length}`} />
    </div>
  )
}
