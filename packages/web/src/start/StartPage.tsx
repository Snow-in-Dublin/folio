import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileHistoryEntry, WorkspaceHistoryEntry } from '@folio/protocol'
import { useApp } from '../app/AppContext.tsx'
import { setLocale, t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { Select } from '../ui/Select.tsx'
import type { SelectOptionItem } from '../ui/Select.tsx'
import styles from './StartPage.module.css'

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return t('start.time.justNow')
  if (diffSec < 3600) return t('start.time.minutesAgo', { n: Math.floor(diffSec / 60) })
  if (diffSec < 86_400) return t('start.time.hoursAgo', { n: Math.floor(diffSec / 3600) })
  if (diffSec < 2 * 86_400) return t('start.time.yesterday')
  if (diffSec < 7 * 86_400) return t('start.time.daysAgo', { n: Math.floor(diffSec / 86_400) })
  const d = new Date(ts)
  return t('start.time.monthDay', { month: d.getMonth() + 1, day: d.getDate() })
}

function formatClock(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

function splitRelPath(relPath: string): { name: string; dir: string } {
  const norm = relPath.replaceAll('\\', '/')
  const idx = norm.lastIndexOf('/')
  if (idx === -1) return { name: norm, dir: t('start.rootDir') }
  return { name: norm.slice(idx + 1), dir: norm.slice(0, idx) }
}

function positionLabel(entry: FileHistoryEntry): string {
  if (entry.kind === 'video' && entry.time !== undefined) {
    return entry.duration !== undefined && entry.duration > 0
      ? `${formatClock(entry.time)} / ${formatClock(entry.duration)}`
      : formatClock(entry.time)
  }
  if (entry.lastLine !== undefined && entry.lastLine > 0) return t('start.lineNum', { line: entry.lastLine })
  return ''
}

function nextReqId(): string {
  return `hist-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export interface StartPageProps {
  /** True when the server has no workspace bound yet (cold unbound startup). */
  unbound: boolean
  onReturn(): void
  onOpenWorkspacePath(absPath: string, pendingFile?: FileHistoryEntry): void
  onPickWorkspace(): void
  onRelocateWorkspace(ws: WorkspaceHistoryEntry): void
  onNewNote(): void
  onOpenSampleWorkspace?(): void
}

/**
 * Start page: global recent files and full workspace history.
 */
export function StartPage({
  unbound,
  onReturn,
  onOpenWorkspacePath,
  onPickWorkspace,
  onRelocateWorkspace,
  onNewNote,
  onOpenSampleWorkspace,
}: StartPageProps) {
  const locale = useLocale()
  const { client, connection, workspaceId, toast } = useApp()
  const confirm = useConfirm()
  const searchRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const [query, setQuery] = useState('')
  const [scopeId, setScopeId] = useState('')
  const [sortOrder, setSortOrder] = useState<'recent' | 'name'>('recent')
  const [tab, setTab] = useState<'files' | 'workspaces'>('files')
  const [narrow, setNarrow] = useState(false)

  const [revision, setRevision] = useState(0)
  const [files, setFiles] = useState<FileHistoryEntry[]>([])
  const [filesTotal, setFilesTotal] = useState(0)
  const [filesNextCursor, setFilesNextCursor] = useState<string | undefined>()
  const [loadingMoreFiles, setLoadingMoreFiles] = useState(false)
  const [workspaces, setWorkspaces] = useState<WorkspaceHistoryEntry[]>([])
  const [wsTotal, setWsTotal] = useState(0)
  const [wsNextCursor, setWsNextCursor] = useState<string | undefined>()
  const [loadingMoreWs, setLoadingMoreWs] = useState(false)
  const [corruptError, setCorruptError] = useState<string | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [menu, setMenu] = useState<{ x: number; y: number; label: string; items: MenuItem[] } | null>(null)

  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const measure = () => setNarrow(el.clientWidth < 880)
    measure()
    const obs = new ResizeObserver(measure)
    obs.observe(el)
    return () => obs.disconnect()
  }, [])

  const reloadSeqRef = useRef(0)

  const reload = useCallback(async (): Promise<void> => {
    if (connection !== 'open') return
    const seq = ++reloadSeqRef.current
    try {
      const [wsRes, filesRes] = await Promise.all([
        client.request('history/list', { list: 'workspaces', order: sortOrder, limit: 200 }),
        client.request('history/list', {
          list: 'files',
          order: 'recent',
          limit: 100,
          ...(scopeId === '' ? {} : { workspaceId: scopeId }),
        }),
      ])
      if (seq !== reloadSeqRef.current) return
      setRevision(Math.max(wsRes.revision, filesRes.revision))
      setWorkspaces(wsRes.rows as WorkspaceHistoryEntry[])
      setWsTotal(wsRes.total)
      setWsNextCursor(wsRes.nextCursor)
      setFiles(filesRes.rows as FileHistoryEntry[])
      setFilesTotal(filesRes.total)
      setFilesNextCursor(filesRes.nextCursor)
      setLoadingMoreWs(false)
      setLoadingMoreFiles(false)
      setCorruptError(wsRes.corrupt === true || filesRes.corrupt === true ? (wsRes.error ?? filesRes.error ?? t('start.historyCorrupt')) : null)
      setLoadError(null)
    } catch (error) {
      if (seq !== reloadSeqRef.current) return
      setLoadError(describeError(error))
    } finally {
      if (seq === reloadSeqRef.current) setLoading(false)
    }
  }, [client, connection, scopeId, sortOrder])

  const loadMoreFiles = useCallback(async (): Promise<void> => {
    if (connection !== 'open' || filesNextCursor === undefined || loadingMoreFiles) return
    const seq = reloadSeqRef.current
    setLoadingMoreFiles(true)
    try {
      const res = await client.request('history/list', {
        list: 'files',
        order: 'recent',
        limit: 100,
        cursor: filesNextCursor,
        ...(scopeId === '' ? {} : { workspaceId: scopeId }),
      })
      if (seq !== reloadSeqRef.current) return
      setRevision(prev => Math.max(prev, res.revision))
      setFiles(prev => {
        const seen = new Set(prev.map(entry => `${entry.workspaceId}:${entry.relativePath}`))
        const fresh = (res.rows as FileHistoryEntry[]).filter(entry => !seen.has(`${entry.workspaceId}:${entry.relativePath}`))
        return [...prev, ...fresh]
      })
      setFilesTotal(res.total)
      setFilesNextCursor(res.nextCursor)
    } catch (error) {
      if (seq !== reloadSeqRef.current) return
      toast(describeError(error), 'warning')
      void reload()
    } finally {
      if (seq === reloadSeqRef.current) setLoadingMoreFiles(false)
    }
  }, [client, connection, filesNextCursor, loadingMoreFiles, reload, scopeId, toast])

  const loadMoreWorkspaces = useCallback(async (): Promise<void> => {
    if (connection !== 'open' || wsNextCursor === undefined || loadingMoreWs) return
    const seq = reloadSeqRef.current
    setLoadingMoreWs(true)
    try {
      const res = await client.request('history/list', {
        list: 'workspaces',
        order: sortOrder,
        limit: 200,
        cursor: wsNextCursor,
      })
      if (seq !== reloadSeqRef.current) return
      setRevision(prev => Math.max(prev, res.revision))
      setWorkspaces(prev => {
        const seen = new Set(prev.map(ws => ws.workspaceId))
        const fresh = (res.rows as WorkspaceHistoryEntry[]).filter(ws => !seen.has(ws.workspaceId))
        return [...prev, ...fresh]
      })
      setWsTotal(res.total)
      setWsNextCursor(res.nextCursor)
    } catch (error) {
      if (seq !== reloadSeqRef.current) return
      toast(describeError(error), 'warning')
      void reload()
    } finally {
      if (seq === reloadSeqRef.current) setLoadingMoreWs(false)
    }
  }, [client, connection, loadingMoreWs, reload, sortOrder, toast])

  useEffect(() => () => { reloadSeqRef.current += 1 }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    return client.subscribe(message => {
      if (message.type === 'history/changed' || message.type === 'hello' || message.type === 'home/hello') {
        void reload()
      }
    })
  }, [client, reload])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (menu !== null) return
      if (document.querySelector('dialog[open]') !== null) return
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.isComposing && document.activeElement !== searchRef.current) {
        const el = document.activeElement as HTMLElement | null
        const tag = el?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable) return
        event.preventDefault()
        searchRef.current?.focus()
      } else if (event.key === 'Escape') {
        if (query !== '') {
          event.preventDefault()
          setQuery('')
        } else if (!unbound) {
          event.preventDefault()
          onReturn()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [menu, onReturn, query, unbound])

  const normalizedQuery = query.trim().replaceAll('\\', '/').toLowerCase()

  const visibleFiles = useMemo(() => {
    if (normalizedQuery === '') return files
    return files.filter(entry => {
      const hay = `${entry.workspaceName ?? ''}/${entry.workspacePath ?? ''}/${entry.relativePath}`.replaceAll('\\', '/').toLowerCase()
      return hay.includes(normalizedQuery)
    })
  }, [files, normalizedQuery])

  const visibleWorkspaces = useMemo(() => {
    if (normalizedQuery === '') return workspaces
    return workspaces.filter(ws => `${ws.displayName}/${ws.canonicalPath}`.replaceAll('\\', '/').toLowerCase().includes(normalizedQuery))
  }, [workspaces, normalizedQuery])

  const scopeOptions = useMemo<SelectOptionItem[]>(() => [
    { value: '', label: t('start.allScope') },
    ...workspaces.map(ws => ({ value: ws.workspaceId, label: ws.displayName })),
  ], [workspaces, locale])

  const sortOptions = useMemo<SelectOptionItem[]>(() => [
    { value: 'recent', label: t('start.sortRecent') },
    { value: 'name', label: t('start.sortName') },
  ], [locale])

  const runEdit = async (payload: Parameters<typeof client.request<'history/update'>>[1], okText?: string): Promise<void> => {
    try {
      const res = await client.request('history/update', payload)
      setRevision(res.revision)
      if (okText !== undefined) toast(okText, 'success')
      await reload()
    } catch (error) {
      toast(describeError(error), 'error')
      await reload()
    }
  }

  const clearRecentFiles = async (): Promise<void> => {
    const choice = await confirm({
      title: t('start.clearFilesTitle'),
      message: t('start.clearFilesMessage'),
      confirmLabel: t('start.clearFilesConfirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    await runEdit({ op: 'clearFiles', baseRevision: revision, requestId: nextReqId() }, t('start.clearFilesDone'))
  }

  const recoverCorrupt = async (): Promise<void> => {
    try {
      await client.request('history/recover', {})
      toast(t('start.recoverDone'), 'success')
      await reload()
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }

  const openFileRow = (entry: FileHistoryEntry): void => {
    const ws = workspaces.find(w => w.workspaceId === entry.workspaceId)
    const targetPath = entry.workspacePath ?? ws?.canonicalPath
    if (targetPath === undefined) {
      toast(t('start.missingWorkspacePath'), 'error')
      return
    }
    if (ws?.available === false) {
      toast(t('start.workspaceUnavailable'), 'warning')
      onRelocateWorkspace(ws)
      return
    }
    onOpenWorkspacePath(targetPath, entry)
  }

  const openWorkspaceRow = (ws: WorkspaceHistoryEntry): void => {
    if (ws.available === false) {
      onRelocateWorkspace(ws)
      return
    }
    onOpenWorkspacePath(ws.canonicalPath)
  }

  const fileMenuAt = (event: React.MouseEvent<HTMLButtonElement>, entry: FileHistoryEntry) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const { name } = splitRelPath(entry.relativePath)
    setMenu({
      x: rect.right - 168,
      y: rect.bottom + 4,
      label: t('start.itemActions', { name }),
      items: [
        {
          label: t('start.openFile'),
          onSelect: () => openFileRow(entry),
        },
        ...(entry.workspacePath !== undefined
          ? [
              {
                label: t('start.copyFullPath'),
                onSelect: () => {
                  void navigator.clipboard.writeText(`${entry.workspacePath}/${entry.relativePath}`).then(
                    () => toast(t('start.copiedPath'), 'success'),
                    () => toast(t('tabs.copyFailed'), 'error'),
                  )
                },
              },
            ]
          : []),
        {
          label: t('start.removeFromRecent'),
          separator: true,
          danger: true,
          onSelect: () =>
            void runEdit({
              op: 'forgetFile',
              baseRevision: revision,
              requestId: nextReqId(),
              workspaceId: entry.workspaceId,
              relativePath: entry.relativePath,
            }),
        },
      ],
    })
  }

  const workspaceMenuAt = (event: React.MouseEvent<HTMLButtonElement>, ws: WorkspaceHistoryEntry) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const isCurrent = workspaceId !== null && ws.workspaceId === workspaceId
    setMenu({
      x: rect.right - 180,
      y: rect.bottom + 4,
      label: t('start.itemActions', { name: ws.displayName }),
      items: [
        {
          label: ws.pinned ? t('start.unpin') : t('start.pin'),
          onSelect: () =>
            void runEdit({
              op: 'pin',
              baseRevision: revision,
              requestId: nextReqId(),
              workspaceId: ws.workspaceId,
              pinned: !ws.pinned,
            }),
        },
        {
          label: t('tabs.copyPath'),
          onSelect: () => {
            void navigator.clipboard.writeText(ws.canonicalPath).then(
              () => toast(t('start.copiedPath'), 'success'),
              () => toast(t('tabs.copyFailed'), 'error'),
            )
          },
        },
        {
          label: t('start.filterWorkspaceFiles'),
          onSelect: () => {
            setScopeId(ws.workspaceId)
            setQuery('')
            setTab('files')
          },
        },
        {
          label: t('start.relocate'),
          separator: true,
          onSelect: () => onRelocateWorkspace(ws),
        },
        ...(!isCurrent
          ? [
              {
                label: t('start.removeFromList'),
                danger: true,
                separator: true,
                onSelect: () => {
                  void confirm({
                    title: t('start.removeWsTitle', { name: ws.displayName }),
                    message: t('start.removeWsMessage'),
                    confirmLabel: t('start.removeWsConfirm'),
                    danger: true,
                  }).then(choice => {
                    if (choice === 'confirm') {
                      void runEdit({
                        op: 'forgetWorkspace',
                        baseRevision: revision,
                        requestId: nextReqId(),
                        workspaceId: ws.workspaceId,
                      })
                    }
                  })
                },
              },
            ]
          : []),
      ],
    })
  }

  const showWelcome = unbound && workspaces.length === 0 && !loading
  const hasMoreForFilter = filesNextCursor !== undefined || wsNextCursor !== undefined

  const loadMoreForFilter = async (): Promise<void> => {
    await Promise.all([
      ...(filesNextCursor !== undefined ? [loadMoreFiles()] : []),
      ...(wsNextCursor !== undefined ? [loadMoreWorkspaces()] : []),
    ])
  }

  return (
    <div ref={rootRef} className={styles['page']} data-testid="start-page" data-narrow={narrow || undefined}>
      <div className={styles['inner']}>
        {!unbound && (
          <button type="button" className={styles['back']} data-testid="start-back" onClick={onReturn}>
            <Icon name="arrow-left" size="sm" />
            <span>{t('start.back')}</span>
          </button>
        )}

        <header className={styles['bar']}>
          <h1 className={styles['heading']}>{t('start.heading')}</h1>
          <div className={styles['tools']}>
            <Button
              variant="ghost"
              size="sm"
              data-testid="start-locale-toggle"
              onClick={() => setLocale(locale === 'zh-CN' ? 'en-US' : 'zh-CN')}
            >
              {locale === 'zh-CN' ? 'EN' : '中文'}
            </Button>
            {!unbound && (
              <Button
                icon={<Icon name="edit" size="sm" />}
                data-testid="start-new-note"
                onClick={onNewNote}
              >
                {t('start.newNote')}
              </Button>
            )}
            <Button
              variant="primary"
              icon={<Icon name="folder-open" size="sm" />}
              data-testid="start-open-workspace"
              onClick={onPickWorkspace}
            >
              {t('start.openWorkspace')}
            </Button>
          </div>
        </header>

        {corruptError !== null && (
          <div className={styles['banner']} data-tone="warn" role="alert" data-testid="start-corrupt-banner">
            <span>{t('start.corruptBanner')}</span>
            <Button size="sm" onClick={() => void recoverCorrupt()}>
              {t('start.corruptRecover')}
            </Button>
          </div>
        )}

        {loadError !== null && (
          <div className={styles['banner']} data-tone="error" role="alert" data-testid="start-load-error">
            <span>{t('start.loadFailed', { error: loadError })}</span>
            <Button size="sm" onClick={() => void reload()}>
              {t('start.retry')}
            </Button>
          </div>
        )}

        {showWelcome ? (
          <section className={styles['welcomeCard']} data-testid="start-welcome-card">
            <div className={styles['welcomeBadge']}>
              <Icon name="library" size="lg" />
            </div>
            <h2 className={styles['welcomeTitle']}>{t('start.welcomeTitle')}</h2>
            <p className={styles['welcomeDesc']}>
              {t('start.welcomeDesc')}
            </p>
            <div className={styles['welcomeActions']}>
              <Button
                variant="primary"
                icon={<Icon name="folder-open" size="sm" />}
                data-testid="start-welcome-open"
                onClick={onPickWorkspace}
              >
                {t('start.welcomeOpen')}
              </Button>
              {onOpenSampleWorkspace !== undefined && (
                <Button
                  variant="secondary"
                  icon={<Icon name="library" size="sm" />}
                  data-testid="start-welcome-sample"
                  onClick={onOpenSampleWorkspace}
                >
                  {t('start.welcomeSample')}
                </Button>
              )}
            </div>
            {onOpenSampleWorkspace === undefined && (
              <p className={styles['welcomeSub']}>
                {t('start.welcomeSub')}
              </p>
            )}
          </section>
        ) : (
          <>
            <div className={styles['queryBox']}>
              <Icon name="search" size="md" className={styles['searchIcon']} />
              <input
                ref={searchRef}
                type="search"
                className={styles['searchInput']}
                value={query}
                placeholder={t('start.searchPlaceholder')}
                aria-label={t('start.searchPlaceholder')}
                data-testid="start-search"
                onChange={event => setQuery(event.target.value)}
              />
              <kbd className={styles['kbd']}>/</kbd>
            </div>

            {normalizedQuery !== '' && hasMoreForFilter && (
              <div className={styles['filterHint']} role="status" data-testid="start-filter-partial-hint">
                <span>{t('start.filteredLoadedOnly')}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  busy={loadingMoreFiles || loadingMoreWs}
                  onClick={() => void loadMoreForFilter()}
                >
                  {t('start.loadMore')}
                </Button>
              </div>
            )}

            {narrow && (
              <div className={styles['tabs']} role="tablist" aria-label={t('start.tabsLabel')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'files'}
                  className={tab === 'files' ? styles['tabActive'] : styles['tab']}
                  onClick={() => setTab('files')}
                >
                  {t('start.tabRecentFiles')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={tab === 'workspaces'}
                  className={tab === 'workspaces' ? styles['tabActive'] : styles['tab']}
                  onClick={() => setTab('workspaces')}
                >
                  {t('start.tabAllWorkspaces', { count: wsTotal })}
                </button>
              </div>
            )}

            <div className={styles['cols']}>
              <section className={styles['section']} hidden={narrow && tab !== 'files'} aria-labelledby="start-files-title">
                <div className={styles['sectionHead']}>
                  <h2 id="start-files-title" className={styles['sectionTitle']}>
                    {t('start.recentFiles')}
                    {filesTotal > files.length && (
                      <small className={styles['count']}>{files.length} / {filesTotal}</small>
                    )}
                  </h2>
                  <div className={styles['sectionTools']}>
                    <Select
                      variant="compact"
                      ariaLabel={t('start.filterFilesLabel')}
                      testId="start-scope-select"
                      value={scopeId}
                      options={scopeOptions}
                      menuMinWidth={160}
                      onChange={setScopeId}
                    />
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={<Icon name="trash" size="xs" />}
                      aria-label={t('start.clearFilesLabel')}
                      title={t('start.clearFilesLabel')}
                      disabled={files.length === 0}
                      data-testid="start-clear-files"
                      onClick={() => void clearRecentFiles()}
                    >
                      {t('start.clear')}
                    </Button>
                  </div>
                </div>
            <div className={styles['rows']} data-testid="start-files-list">
              {loading ? (
                <p className={styles['empty']}>{t('start.loading')}</p>
              ) : visibleFiles.length === 0 ? (
                <p className={styles['empty']}>
                  {normalizedQuery !== '' ? t('start.emptyFilesQuery') : scopeId !== '' ? t('start.emptyFilesScope') : t('start.emptyFiles')}
                </p>
              ) : (
                visibleFiles.map((entry, idx) => {
                  const { name, dir } = splitRelPath(entry.relativePath)
                  const isVideo = entry.kind === 'video'
                  const pos = positionLabel(entry)
                  return (
                    <div
                      key={`${entry.workspaceId}:${entry.relativePath}`}
                      className={styles['row']}
                      data-first={idx === 0 || undefined}
                      data-testid="start-file-row"
                    >
                      <button
                        type="button"
                        className={styles['openBtn']}
                        title={`${entry.workspacePath ?? ''}/${entry.relativePath}`}
                        onClick={() => openFileRow(entry)}
                      >
                        {isVideo ? (
                          <Icon name="file-video" size="md" className={styles['iconViolet']} />
                        ) : (
                          <Icon name="file-note" size="md" className={styles['iconDoc']} />
                        )}
                        <span className={styles['rowText']}>
                          <b className={styles['rowTitle']}>{name}</b>
                          <small className={styles['rowSub']}>
                            {entry.workspaceName ?? t('start.workspaceFallback')} / {dir}
                          </small>
                        </span>
                        {pos !== '' && (
                          <span className={isVideo ? styles['posViolet'] : styles['pos']}>{pos}</span>
                        )}
                        <time className={styles['time']}>{formatRelativeTime(entry.lastOpened)}</time>
                      </button>
                      <button
                        type="button"
                        className={styles['moreBtn']}
                        aria-label={t('start.moreActions', { name })}
                        onClick={event => fileMenuAt(event, entry)}
                      >
                        <Icon name="more" size="md" />
                      </button>
                    </div>
                  )
                })
              )}
              {!loading && filesNextCursor !== undefined && (
                <div className={styles['loadMoreRow']}>
                  <Button
                    variant="ghost"
                    size="sm"
                    busy={loadingMoreFiles}
                    onClick={() => void loadMoreFiles()}
                  >
                    {t('start.loadMoreFiles')}
                  </Button>
                </div>
              )}
            </div>
          </section>

          <section className={styles['section']} hidden={narrow && tab !== 'workspaces'} aria-labelledby="start-ws-title">
            <div className={styles['sectionHead']}>
              <h2 id="start-ws-title" className={styles['sectionTitle']}>
                {t('start.allWorkspaces')}{' '}
                <small className={styles['count']} data-testid="start-ws-count">
                  {wsTotal > workspaces.length ? `${visibleWorkspaces.length} / ${wsTotal}` : visibleWorkspaces.length}
                </small>
              </h2>
              <Select
                variant="compact"
                ariaLabel={t('start.sortWorkspacesLabel')}
                testId="start-sort-select"
                value={sortOrder}
                options={sortOptions}
                menuMinWidth={120}
                onChange={v => setSortOrder(v === 'name' ? 'name' : 'recent')}
              />
            </div>
            <div className={styles['rows']} data-testid="start-ws-list">
              {loading ? (
                <p className={styles['empty']}>{t('start.loading')}</p>
              ) : visibleWorkspaces.length === 0 ? (
                <p className={styles['empty']}>
                  {normalizedQuery !== '' ? t('start.emptyWorkspacesQuery') : t('start.emptyWorkspaces')}
                </p>
              ) : (
                visibleWorkspaces.map(ws => {
                  const lost = ws.available === false
                  const here = workspaceId !== null && ws.workspaceId === workspaceId
                  return (
                    <div key={ws.workspaceId} className={styles['row']} data-testid="start-ws-row">
                      <button
                        type="button"
                        className={styles['openBtn']}
                        title={ws.canonicalPath}
                        onClick={() => openWorkspaceRow(ws)}
                      >
                        {lost ? (
                          <Icon name="warn" size="md" className={styles['iconWarn']} />
                        ) : here ? (
                          <Icon name="folder-open" size="md" className={styles['iconViolet']} />
                        ) : (
                          <Icon name="files" size="md" className={styles['iconSoft']} />
                        )}
                        <span className={styles['rowText']}>
                          <b className={styles['rowTitle']}>
                            {ws.displayName}
                            {ws.pinned && <Icon name="pin" size="xs" className={styles['pinIcon']} aria-label={t('start.pinned')} />}
                          </b>
                          <small className={styles['rowSub']}>{ws.canonicalPath}</small>
                        </span>
                        <time className={lost ? styles['timeWarn'] : styles['time']}>
                          {here ? (
                            <em className={styles['currentBadge']}>{t('start.current')}</em>
                          ) : lost ? (
                            t('start.relocate')
                          ) : (
                            formatRelativeTime(ws.lastOpened)
                          )}
                        </time>
                      </button>
                      <button
                        type="button"
                        className={styles['moreBtn']}
                        aria-label={t('start.moreActions', { name: ws.displayName })}
                        onClick={event => workspaceMenuAt(event, ws)}
                      >
                        <Icon name="more" size="md" />
                      </button>
                    </div>
                  )
                })
              )}
              {!loading && wsNextCursor !== undefined && (
                <div className={styles['loadMoreRow']}>
                  <Button
                    variant="ghost"
                    size="sm"
                    busy={loadingMoreWs}
                    onClick={() => void loadMoreWorkspaces()}
                  >
                    {t('start.loadMoreWorkspaces')}
                  </Button>
                </div>
              )}
            </div>
          </section>
        </div>
          </>
        )}
      </div>

      {menu !== null && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          label={menu.label}
          items={menu.items}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  )
}
