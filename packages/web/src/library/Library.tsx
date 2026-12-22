import { useEffect, useMemo, useState } from 'react'
import { Icon } from '../ui/Icon.tsx'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { formatTimestamp } from '@folio/shared'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import type { MaterialRow } from '../state/materials.ts'
import { phaseBadge } from '../state/preprocess.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { cx } from '../ui/cx.ts'
import { IconButton } from '../ui/IconButton.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import { Select } from '../ui/Select.tsx'
import { SidebarFilterBar } from '../ui/SidebarFilterBar.tsx'
import type { SelectOptionItem } from '../ui/Select.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import type { StatusTone } from '../ui/StatusBadge.tsx'
import { useDurations } from './durations.ts'
import { isPreprocessing, removeMaterial } from './materialActions.ts'
import { ImportDialog } from './ImportDialog.tsx'
import { StaleNotice } from './StaleNotice.tsx'
import { TaskCard, readableArtifactsOf } from './TaskCard.tsx'
import styles from './Library.module.css'

type LibrarySort = 'recent' | 'title' | 'stale'

function statusChipOf(row: MaterialRow, status: PreprocessStatus | undefined): { label: string; tone: StatusTone } {
  if (row.stale) return { label: t('lib2.status.stale'), tone: 'warning' }
  if (status === undefined || status.phase === 'idle') return { label: t('lib2.status.idle'), tone: 'neutral' }
  if (status.phase === 'done') return { label: t('lib2.status.done'), tone: 'success' }
  if (status.phase === 'failed' || status.phase === 'interrupted') return { label: phaseBadge(status), tone: 'danger' }
  if (status.phase === 'running' || status.phase === 'queued') return { label: phaseBadge(status), tone: 'accent' }
  return { label: phaseBadge(status), tone: 'neutral' }
}

export function Library() {
  const locale = useLocale()
  const { app, media, client, connection, openFile, dispatchLayout, toast } = useApp()
  const sortOptions = useMemo<SelectOptionItem[]>(
    () => [
      { value: 'recent', label: t('lib2.sort.recent') },
      { value: 'title', label: t('lib2.sort.title') },
      { value: 'stale', label: t('lib2.sort.stale') },
    ],
    [locale],
  )
  const index = useStore(app.store, state => state.media.index)
  const registryError = useStore(app.store, state => state.media.registryError)
  const jobs = useStore(app.store, state => state.media.jobs)
  const focusedTaskId = useStore(app.store, state => state.media.focusedTask)
  const [openId, setOpenId] = useState<string | null>(null)
  const [filterQuery, setFilterQuery] = useState('')
  const [sortBy, setSortBy] = useState<LibrarySort>('recent')
  const [retrying, setRetrying] = useState(false)

  useEffect(() => {
    if (focusedTaskId === null) return
    setOpenId(focusedTaskId)
    media.focusTask(null)
  }, [focusedTaskId, media])
  const [presets, setPresets] = useState<PreprocessPreset[]>([])
  const [removing, setRemoving] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const confirm = useConfirm()

  const allRows = useMemo(() => [...index.byId.values()], [index.byId])
  const normalizedFilter = filterQuery.trim().toLowerCase()
  const rows = useMemo(() => {
    const filtered = normalizedFilter === ''
      ? allRows
      : allRows.filter(row =>
          row.title.toLowerCase().includes(normalizedFilter) ||
          row.path.toLowerCase().includes(normalizedFilter),
        )
    return [...filtered].sort((a, b) => {
      if (sortBy === 'stale') {
        if (a.stale !== b.stale) return a.stale ? -1 : 1
        return a.title.localeCompare(b.title, 'zh-Hans-CN')
      }
      if (sortBy === 'recent') {
        const aTime = Date.parse(a.addedAt)
        const bTime = Date.parse(b.addedAt)
        if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
          return bTime - aTime
        }
        return b.addedAt.localeCompare(a.addedAt)
      }
      return a.title.localeCompare(b.title, 'zh-Hans-CN')
    })
  }, [allRows, normalizedFilter, sortBy])

  const durations = useDurations(
    client,
    allRows.map(row => row.id),
  )

  useEffect(() => {
    if (connection !== 'open' || media.generation === 0) return
    void media.reloadMaterials().catch(() => undefined)
  }, [client, connection, media])

  const retryLoad = async (): Promise<void> => {
    if (retrying) return
    setRetrying(true)
    try {
      await media.reloadMaterials()
    } catch {
      // registryError stays visible from store
    } finally {
      setRetrying(false)
    }
  }

  const remove = async (row: MaterialRow, status: PreprocessStatus | undefined): Promise<void> => {
    if (removing !== null) return
    if (isPreprocessing(status)) {
      toast(t('library.removeRunning', { title: row.title }), 'info')
      return
    }
    const choice = await confirm({
      title: t('library.removeTitle'),
      message: t('library.removeMessage', { title: row.title }),
      confirmLabel: t('library.remove'),
      danger: true,
    })
    if (choice !== 'confirm' || !media.isCurrent()) return
    setRemoving(row.id)
    try {
      const result = await removeMaterial(client, media, row.id)
      if (!media.isCurrent()) return
      if (result === 'busy') {
        toast(t('library.removeRunning', { title: row.title }), 'info')
        return
      }
      setOpenId(current => (current === row.id ? null : current))
      toast(t('library.removed', { title: row.title }), 'info')
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
    } finally {
      setRemoving(null)
    }
  }

  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void preprocessRequest(client, 'preprocess/presets', {}).then(
      result => {
        if (!cancelled) setPresets(result.presets)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [client, connection, media])

  const notice = registryError === undefined ? null : (
    <div className={styles['registryError']} role="alert">
      <span className={styles['registryErrorText']}>{registryError}</span>
      <Button
        size="sm"
        variant="ghost"
        busy={retrying}
        icon={<Icon name="refresh" size="xs" />}
        onClick={() => void retryLoad()}
      >
        {t('common.retry')}
      </Button>
    </div>
  )

  const titleCounts = new Map<string, number>()
  for (const row of allRows) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1)

  return (
    <div className={styles['library']}>
      <PanelHeader
        title={t('library.title')}
        actions={
          <>
            <IconButton
              label={t('import.open')}
              icon={<Icon name="plus" size="sm" />}
              onClick={() => setImportOpen(true)}
            />
            <IconButton
              label={t('lib2.collapseSidebar')}
              icon={<Icon name="sidebar" size="sm" />}
              onClick={() => dispatchLayout({ type: 'toggleSide' })}
            />
          </>
        }
      />
      {allRows.length > 0 && (
        <SidebarFilterBar
          value={filterQuery}
          onChange={setFilterQuery}
          ariaLabel={t('lib2.filterLabel')}
          placeholder={t('lib2.filterPlaceholder')}
          clearLabel={t('lib2.clearFilter')}
          actions={
            <Select
              variant="compact"
              ariaLabel={t('lib2.sortLabel')}
              value={sortBy}
              options={sortOptions}
              menuMinWidth={112}
              onChange={v => setSortBy(v === 'title' || v === 'stale' ? v : 'recent')}
            />
          }
        />
      )}
      {notice}
      {allRows.length === 0 ? (
        <div className={styles['empty']}>
          <p>{t('library.empty')}</p>
          <p className={styles['hint']}>{t('library.emptyHint')}</p>
          <Button
            size="sm"
            variant="primary"
            icon={<Icon name="plus" size="xs" />}
            className={styles['emptyCta']}
            onClick={() => setImportOpen(true)}
          >
            {t('import.open')}
          </Button>
        </div>
      ) : rows.length === 0 ? (
        <div className={styles['empty']}>
          <p>{t('lib2.noMatches')}</p>
        </div>
      ) : (
        <ul className={styles['list']} aria-label={t('library.list')}>
          {rows.map(row => {
            const status = jobs.get(row.id)
            const expanded = openId === row.id
            const duration = durations.get(row.id)
            const duplicateTitle = (titleCounts.get(row.title) ?? 0) > 1
            const readable = readableArtifactsOf(status)
            const readableText = [
              ...(readable.transcript ? [t('preprocess.readableTranscript')] : []),
              ...(readable.outline ? [t('preprocess.readableOutline')] : []),
            ].join(' / ')
            const secondary =
              duplicateTitle || expanded
                ? row.path
                : !expanded && readableText !== ''
                  ? readableText
                  : typeof duration === 'number'
                    ? formatTimestamp(duration)
                    : undefined
            const chip = statusChipOf(row, status)
            return (
              <li key={row.id} className={styles['item']} data-phase={status?.phase ?? 'idle'}>
                <div className={cx(styles['row'], expanded && styles['open'])}>
                  <button type="button" className={styles['name']} aria-label={t('library.open', { title: row.title })} onClick={() => openFile(row.path)}>
                    {row.title}
                  </button>
                  <button
                    type="button"
                    className={styles['expand']}
                    aria-expanded={expanded}
                    aria-label={t(expanded ? 'library.collapse' : 'library.expand', { title: row.title })}
                    onClick={() => setOpenId(current => (current === row.id ? null : row.id))}
                  >
                    <span className={styles['chevron']} data-open={expanded} aria-hidden />
                  </button>
                  <StatusBadge tone={chip.tone} data-phase={status?.phase ?? 'idle'}>
                    {chip.label}
                  </StatusBadge>
                  {secondary !== undefined && <span className={styles['path']}>{secondary}</span>}
                </div>
                {expanded && (
                  <>
                    {row.stale && <StaleNotice materialId={row.id} title={row.title} presets={presets} />}
                    <TaskCard
                      materialId={row.id}
                      title={row.title}
                      status={status}
                      presets={presets}
                      onOpenMaterial={() => openFile(row.path)}
                    />
                    <div className={styles['footer']}>
                      <button
                        type="button"
                        className={styles['remove']}
                        disabled={removing === row.id}
                        onClick={() => void remove(row, status)}
                      >
                        {t('library.remove')}
                      </button>
                    </div>
                  </>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {importOpen && <ImportDialog onClose={() => setImportOpen(false)} />}
    </div>
  )
}
