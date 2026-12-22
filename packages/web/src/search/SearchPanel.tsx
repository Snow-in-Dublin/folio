import { useCallback, useEffect, useRef, useState } from 'react'
import type { SearchHit } from '@folio/protocol'
import { formatTimestamp } from '@folio/shared'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename, dirname } from '../lib/files.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import { SidebarFilterBar } from '../ui/SidebarFilterBar.tsx'
import styles from './SearchPanel.module.css'

function highlightText(text: string, needle: string) {
  const q = needle.trim()
  if (q === '') return text
  const lower = text.toLowerCase()
  const qLower = q.toLowerCase()
  const parts: (string | JSX.Element)[] = []
  let pos = 0
  let matchIdx = lower.indexOf(qLower, pos)
  if (matchIdx < 0) return text
  while (matchIdx >= 0) {
    if (matchIdx > pos) parts.push(text.slice(pos, matchIdx))
    parts.push(
      <mark key={matchIdx} className={styles['mark']}>
        {text.slice(matchIdx, matchIdx + q.length)}
      </mark>,
    )
    pos = matchIdx + q.length
    matchIdx = lower.indexOf(qLower, pos)
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return <>{parts}</>
}

export function SearchPanel({ active = true }: { active?: boolean } = {}) {
  useLocale()
  const { client, connection, docs, workspaceStamp, openFile, openAnchor } = useApp()
  const inputRef = useRef<HTMLInputElement>(null)
  const reqSeqRef = useRef(0)

  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<SearchHit[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>()
  const [skippedCount, setSkippedCount] = useState(0)
  const [oversizedOverlays, setOversizedOverlays] = useState<string[]>([])
  const [searching, setSearching] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (active) inputRef.current?.focus()
  }, [active])

  useEffect(() => () => { reqSeqRef.current += 1 }, [])

  const wsKey = workspaceStamp === null ? '' : `${workspaceStamp.workspaceId}:${workspaceStamp.workspaceEpoch}`
  useEffect(() => {
    reqSeqRef.current += 1
    setHits([])
    setNextCursor(undefined)
    setSkippedCount(0)
    setOversizedOverlays([])
    setSearching(false)
    setError(null)
  }, [wsKey])

  const runSearch = useCallback(async (q: string, cursor?: string, append = false) => {
    const trimmed = q.trim()
    if (trimmed === '' || connection !== 'open' || workspaceStamp === null) {
      reqSeqRef.current += 1
      setHits([])
      setNextCursor(undefined)
      setSkippedCount(0)
      setOversizedOverlays([])
      setSearching(false)
      setError(null)
      return
    }
    const seq = ++reqSeqRef.current
    setSearching(true)
    setError(null)
    try {
      const overlays: Record<string, string> = {}
      const skippedDirty: string[] = []
      for (const dirtyPath of docs.dirtyPaths()) {
        const text = docs.getText(dirtyPath)
        if (text === undefined) continue
        if (text.length <= 512_000) overlays[dirtyPath] = text
        else skippedDirty.push(dirtyPath)
      }
      const res = await client.request('search/query', {
        ...workspaceStamp,
        requestId: `sq-${seq}`,
        q: trimmed,
        limit: 50,
        ...(cursor === undefined ? {} : { cursor }),
        ...(Object.keys(overlays).length === 0 ? {} : { overlays }),
      })
      if (seq !== reqSeqRef.current) return
      setOversizedOverlays(skippedDirty)
      setSkippedCount(res.skipped?.length ?? 0)
      setHits(prev => {
        if (!append) return [...res.rows]
        const seen = new Set(prev.map(h => `${h.fileId}:${h.line ?? ''}:${h.column ?? ''}:${h.seconds ?? ''}`))
        const fresh = res.rows.filter(h => !seen.has(`${h.fileId}:${h.line ?? ''}:${h.column ?? ''}:${h.seconds ?? ''}`))
        return [...prev, ...fresh]
      })
      setNextCursor(res.nextCursor)
    } catch (cause) {
      if (seq === reqSeqRef.current) setError(describeError(cause))
    } finally {
      if (seq === reqSeqRef.current) setSearching(false)
    }
  }, [client, connection, docs, workspaceStamp])

  useEffect(() => {
    const timer = setTimeout(() => void runSearch(query), query.trim() === '' ? 0 : 180)
    return () => clearTimeout(timer)
  }, [query, runSearch])

  return (
    <div className={styles['panel']} data-testid="workspace-search-panel">
      <PanelHeader title={t('ws2.search.title')} icon={<Icon name="search" size="sm" />} />
      <SidebarFilterBar
        inputRef={inputRef}
        value={query}
        onChange={setQuery}
        ariaLabel={t('ws2.search.ariaLabel')}
        testId="workspace-search-input"
        placeholder={t('ws2.search.placeholder')}
      />
      <div className={styles['results']} data-testid="workspace-search-results">
        {searching && query.trim() !== '' && (
          <p role="status" className={styles['status']}>
            {t('ws2.search.searching')}
          </p>
        )}
        {error !== null && (
          <p role="alert" className={styles['error']}>
            {error}
          </p>
        )}
        {(skippedCount > 0 || oversizedOverlays.length > 0) && query.trim() !== '' && (
          <p className={styles['notice']}>
            {skippedCount > 0 ? t('ws2.search.skipped', { count: skippedCount }) : ''}
            {oversizedOverlays.length > 0
              ? t('ws2.search.oversized', { paths: oversizedOverlays.join(t('ws2.search.oversizedSep')) })
              : ''}
          </p>
        )}
        {query.trim() === '' && <p className={styles['empty']}>{t('ws2.search.emptyPrompt')}</p>}
        {query.trim() !== '' && !searching && hits.length === 0 && error === null && (
          <p className={styles['empty']}>{t('ws2.search.noResults')}</p>
        )}
        {hits.map((hit, idx) => (
          <button
            key={`${hit.fileId}:${hit.line ?? hit.seconds ?? idx}:${hit.column ?? idx}`}
            type="button"
            className={styles['hit']}
            onClick={() => {
              if (hit.materialId !== undefined && hit.seconds !== undefined) {
                openAnchor({ kind: 'time', materialId: hit.materialId, t: hit.seconds })
              } else {
                openFile(hit.relativePath, { focus: true, line: hit.line, column: hit.column })
              }
            }}
          >
            {hit.kind === 'video' || hit.kind === 'subtitle' ? (
              <Icon name="file-video" size="sm" className={styles['iconVideo']} />
            ) : (
              <Icon name="file-note" size="sm" className={styles['iconNote']} />
            )}
            <span className={styles['hitBody']}>
              <strong className={styles['hitTitle']}>
                {basename(hit.relativePath)}
                <span className={styles['hitLoc']}>
                  {hit.seconds !== undefined
                    ? formatTimestamp(hit.seconds)
                    : hit.line !== undefined
                      ? t('ws2.search.lineNumber', { line: hit.line })
                      : ''}
                </span>
              </strong>
              <small className={styles['hitExcerpt']}>
                {dirname(hit.relativePath) || t('ws2.search.rootDir')} · {highlightText(hit.excerpt.replace(/[*_`#]+/g, ''), query)}
              </small>
            </span>
          </button>
        ))}
        {nextCursor !== undefined && (
          <div className={styles['moreWrap']}>
            <Button size="sm" variant="ghost" busy={searching} onClick={() => void runSearch(query, nextCursor, true)}>
              {t('ws2.search.loadMore')}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
