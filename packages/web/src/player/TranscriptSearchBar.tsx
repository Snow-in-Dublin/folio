import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import type { TranscriptSearch } from './useTranscriptSearch.ts'
import shared from './playerShared.module.css'
import styles from './TranscriptTab.module.css'

/** Finds text in the transcript. Enter and the arrow keys walk through the matches. */
export function SearchBar({ search }: { search: TranscriptSearch }) {
  const { inputRef, query, position, matches, changeQuery, step, close } = search
  const none = matches.length === 0
  return (
    <div className={styles['subbar']}>
      <input
        ref={inputRef}
        type="text"
        aria-label={t('player2.searchSubtitlesAria')}
        data-testid="transcript-search-input"
        placeholder={t('player2.searchSubtitlesPlaceholder')}
        className={shared['searchInput']}
        value={query}
        onChange={event => changeQuery(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            close()
          } else if ((event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') && !none) {
            event.preventDefault()
            step(event.key === 'ArrowUp' || (event.key === 'Enter' && event.shiftKey) ? -1 : 1)
          }
        }}
      />
      {query.trim() !== '' && (
        <>
          <span className={shared['chRange']}>{none ? '0/0' : `${position + 1}/${matches.length}`}</span>
          <button
            type="button"
            className={shared['chip']}
            data-icon-only="true"
            disabled={none}
            aria-label={t('player2.prevMatchAria')}
            title={t('player2.prevMatchTitle')}
            data-testid="transcript-search-prev"
            onClick={() => step(-1)}
          >
            <Icon name="chevron-up" size="xs" />
          </button>
          <button
            type="button"
            className={shared['chip']}
            data-icon-only="true"
            disabled={none}
            aria-label={t('player2.nextMatchAria')}
            title={t('player2.nextMatchTitle')}
            data-testid="transcript-search-next"
            onClick={() => step(1)}
          >
            <Icon name="chevron-down" size="xs" />
          </button>
        </>
      )}
      <button type="button" className={shared['chip']} data-icon-only="true" aria-label={t('player2.closeSearchAria')} onClick={close}>
        <Icon name="close" size="xs" />
      </button>
    </div>
  )
}
