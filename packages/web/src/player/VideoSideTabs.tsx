import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import type { RefObject } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import type { Playback } from './playback.ts'
import { SubtitleScrollbar } from './SubtitleScrollbar.tsx'
import type { ScrollLandmark } from './SubtitleScrollbar.tsx'
import type { Backlinks } from './useBacklinks.ts'
import type { Bookmarks } from './useBookmarks.ts'
import { usePlaybackClock } from './usePlayback.ts'
import shared from './playerShared.module.css'
import styles from './VideoSideTabs.module.css'

const NO_LANDMARKS: readonly ScrollLandmark[] = []
const ignoreLandmark = (): void => undefined

interface SideTabProps {
  readonly hidden: boolean
  readonly scrollerRef: RefObject<HTMLDivElement>
  readonly playback: Playback
}

export const BookmarksTab = memo(function BookmarksTab({
  hidden,
  scrollerRef,
  playback,
  bookmarks: { items, toggle, remove, clear },
}: SideTabProps & { readonly bookmarks: Bookmarks }) {
  useLocale()
  return (
    <div className={shared['scrollWrap']} data-testid="bookmarks-tab" hidden={hidden}>
      <div ref={scrollerRef} className={shared['scroller']}>
        <div className={styles['sectionTop']}>
          <Button size="sm" variant="secondary" icon={<Icon name="plus" size="xs" />} onClick={toggle}>
            <AddBookmarkLabel playback={playback} />
          </Button>
          {items.length > 0 && (
            <Button size="sm" variant="ghost" onClick={clear}>
              {t('player2.clear')}
            </Button>
          )}
        </div>
        {items.length === 0 ? (
          <p className={shared['empty']}>{t('player2.bookmarksEmpty')}</p>
        ) : (
          items.map(({ time, label }) => (
            <div key={time} className={shared['listItem']}>
              <button type="button" className={shared['listJump']} onClick={() => playback.seek(time)}>
                <div className={shared['listHead']}>
                  <span className={shared['listTime']}>{formatTimestamp(time)}</span>
                </div>
                {label && <span className={styles['listSub']}>{label}</span>}
              </button>
              <button
                type="button"
                className={shared['chip']}
                data-icon-only="true"
                aria-label={t('player2.bookmarkRemoveAria', { time: formatTimestamp(time) })}
                onClick={() => remove(time)}
              >
                <Icon name="close" size="xs" />
              </button>
            </div>
          ))
        )}
      </div>
      <SubtitleScrollbar scrollerRef={scrollerRef} landmarks={NO_LANDMARKS} onJumpLandmark={ignoreLandmark} contentKey={items.length} />
    </div>
  )
})

function AddBookmarkLabel({ playback }: { playback: Playback }) {
  return t('player2.bookmarkAddAt', { time: usePlaybackClock(playback) })
}

export const BacklinksTab = memo(function BacklinksTab({
  hidden,
  scrollerRef,
  playback,
  backlinks,
}: SideTabProps & { readonly backlinks: Backlinks }) {
  const { openFile } = useApp()
  const { scope, anchor, hits, status, loading, error, query, possible, changeScope, rebuild, changeQuery, searchPossible } = backlinks
  return (
    <div className={shared['scrollWrap']} data-testid="backlinks-tab" hidden={hidden}>
      <div ref={scrollerRef} className={shared['scroller']}>
        <div className={styles['sectionTop']} style={{ flexWrap: 'wrap' }}>
          <div className={styles['scopePills']} role="group" aria-label={t('player2.backlinksScopeAria')}>
            <button type="button" className={styles['scopePill']} data-active={scope === 'all'} onClick={() => changeScope('all')}>
              {t('player2.backlinksScopeAll')}
            </button>
            <button type="button" className={styles['scopePill']} data-active={scope === 'time'} onClick={() => changeScope('time')}>
              {scope === 'time'
                ? t('player2.backlinksScopeCurrent', { time: formatTimestamp(anchor) })
                : <CurrentScopeLabel playback={playback} />}
            </button>
            <button type="button" className={styles['scopePill']} data-active={scope === 'window'} onClick={() => changeScope('window')}>
              ±15s
            </button>
          </div>
          <Button size="sm" variant="ghost" busy={loading} icon={<Icon name="refresh" size="xs" />} onClick={rebuild}>
            {t('player2.rebuildIndex')}
          </Button>
        </div>

        {status !== null && (
          <p className={shared['chRange']} style={{ marginBottom: 8 }}>
            {t('player2.backlinksStatus', { scanned: status.scanned, skipped: status.skipped, broken: status.broken })}
            {status.truncated ? t('player2.backlinksTruncated') : ''}
          </p>
        )}

        {error !== null && <p className={shared['modalError']} role="alert">{error}</p>}

        {hits.length === 0 && !loading ? (
          <p className={shared['empty']}>{t('player2.backlinksEmpty')}</p>
        ) : (
          hits.map((hit, idx) => (
            <div key={`${hit.noteId}:${hit.line}:${idx}`} className={shared['listItem']}>
              <button type="button" className={shared['listJump']} onClick={() => openFile(hit.path, { focus: true, line: hit.line })}>
                <div className={shared['listHead']}>
                  <span className={shared['listTitle']}>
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

        <div className={shared['popDivider']} style={{ margin: '12px 0 8px' }} />
        <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
          <input
            type="text"
            className={shared['searchInput']}
            value={query}
            placeholder={t('player2.possibleSourcesPlaceholder')}
            onChange={event => changeQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              searchPossible()
            }}
          />
          <Button size="sm" variant="secondary" onClick={searchPossible}>{t('player2.search')}</Button>
        </div>
        {possible.map((hit, idx) => (
          <div key={`pos:${idx}`} className={shared['listItem']}>
            <div className={shared['listJump']} style={{ cursor: 'default' }}>
              <span className={shared['listTitle']}>{t('player2.possibleSourceTitle', { title: hit.title })}</span>
              <span className={styles['listSub']}>{hit.snippet}</span>
            </div>
          </div>
        ))}
      </div>
      <SubtitleScrollbar
        scrollerRef={scrollerRef}
        landmarks={NO_LANDMARKS}
        onJumpLandmark={ignoreLandmark}
        contentKey={`${hits.length}:${possible.length}`}
      />
    </div>
  )
})

function CurrentScopeLabel({ playback }: { playback: Playback }) {
  return t('player2.backlinksScopeCurrent', { time: usePlaybackClock(playback) })
}
