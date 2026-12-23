import { memo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { TabId } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './ReadingPane.module.css'

export interface PluginTab {
  readonly key: string
  readonly label: string
}

export interface PaneTabBarProps {
  /** Key of the tab in front. */
  readonly selected: string
  readonly chapterCount: number
  readonly bookmarkCount: number
  /** `undefined` until backlinks were loaded once. */
  readonly backlinkCount: number | undefined
  readonly pluginTabs: readonly PluginTab[]
  readonly folded: boolean
  /** State of the search button, `undefined` when there is nothing to search. */
  readonly searchOpen: boolean | undefined
  /** State of the batch correction button, `undefined` when the transcript cannot be corrected. */
  readonly batchActive: boolean | undefined
  readonly batchDisabled: boolean
  readonly onSelect: (tab: TabId) => void
  readonly onSelectPlugin: (key: string) => void
  readonly onToggleSearch: () => void
  readonly onToggleBatch: () => void
  readonly onToggleFold: () => void
}

/** Tabs of the reading pane, with the transcript tools and the fold button at the end. */
export const PaneTabBar = memo(function PaneTabBar({
  selected,
  chapterCount,
  bookmarkCount,
  backlinkCount,
  pluginTabs,
  folded,
  searchOpen,
  batchActive,
  batchDisabled,
  onSelect,
  onSelectPlugin,
  onToggleSearch,
  onToggleBatch,
  onToggleFold,
}: PaneTabBarProps) {
  useLocale()
  const tabs: readonly { key: TabId; label: string; count: string | number | undefined }[] = [
    { key: 'subtitles', label: t('player2.tabSubtitles'), count: chapterCount > 0 ? t('player2.chapterCount', { n: chapterCount }) : undefined },
    { key: 'bookmarks', label: t('player2.tabBookmarks'), count: bookmarkCount },
    { key: 'backlinks', label: t('player2.tabBacklinks'), count: backlinkCount },
  ]
  const foldLabel = folded ? t('player2.expandTranscript') : t('player2.collapseTranscript')
  return (
    <div className={styles['tabsBar']}>
      <nav className={styles['tabs']} role="tablist" aria-label={t('player2.tabsAria')}>
        {tabs.map(({ key, label, count }) => (
          <TabButton key={key} label={label} count={count} selected={key === selected} onClick={() => onSelect(key)} />
        ))}
        {pluginTabs.map(({ key, label }) => (
          <TabButton key={key} label={label} selected={key === selected} onClick={() => onSelectPlugin(key)} />
        ))}
      </nav>

      <div className={styles['tabTools']}>
        {searchOpen !== undefined && (
          <button
            type="button"
            className={shared['chip']}
            data-icon-only="true"
            data-active={searchOpen || undefined}
            aria-label={t('player2.searchSubtitlesShortcut')}
            title={t('player2.searchSubtitlesShortcut')}
            data-testid="transcript-search-toggle"
            onClick={onToggleSearch}
          >
            <Icon name="search" size="xs" />
          </button>
        )}
        {batchActive !== undefined && (
          <button
            type="button"
            className={shared['chip']}
            data-icon-only="true"
            data-active={batchActive || undefined}
            aria-label={batchActive ? t('player.batchExit') : t('player.batchEnter')}
            title={t('player2.batchCorrectTitle')}
            disabled={batchDisabled}
            onClick={onToggleBatch}
          >
            <Icon name="checklist" size="xs" />
          </button>
        )}
        <button
          type="button"
          className={shared['chip']}
          data-icon-only="true"
          data-testid="transcript-collapse"
          aria-expanded={!folded}
          aria-label={foldLabel}
          title={foldLabel}
          onClick={onToggleFold}
        >
          <Icon name={folded ? 'chevron-up' : 'chevron-down'} size="xs" />
        </button>
      </div>
    </div>
  )
})

function TabButton({
  label,
  count,
  selected,
  onClick,
}: {
  label: string
  /** Text of the pill after the label. */
  count?: string | number | undefined
  selected: boolean
  onClick: () => void
}) {
  return (
    <button type="button" role="tab" aria-selected={selected} data-active={selected} className={styles['tab']} onClick={onClick}>
      <span className={styles['tabLabel']} data-text={label}>{label}</span>
      {count !== undefined && <span className={styles['tabCount']}>{count}</span>}
    </button>
  )
}
