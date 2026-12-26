import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../ui/Icon.tsx'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset } from '../gateway/preprocess.ts'
import { formatTimestamp } from '@folio/shared'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { dirname } from '../lib/files.ts'
import type { MaterialRow } from '../state/materials.ts'
import { phaseBadge, summarizeQueue } from '../state/preprocess.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { cx } from '../ui/cx.ts'
import { IconButton } from '../ui/IconButton.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import { Select } from '../ui/Select.tsx'
import { SidebarFilterBar } from '../ui/SidebarFilterBar.tsx'
import type { SelectOptionItem } from '../ui/Select.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import type { StatusTone } from '../ui/StatusBadge.tsx'
import { BatchPreprocessDialog } from './BatchPreprocessDialog.tsx'
import { useDurations } from './durations.ts'
import { isPreprocessing, removeMaterial } from './materialActions.ts'
import { ImportDialog } from './ImportDialog.tsx'
import { StaleNotice } from './StaleNotice.tsx'
import { TaskCard, readableArtifactsOf } from './TaskCard.tsx'
import styles from './Library.module.css'

type LibrarySort = 'recent' | 'title' | 'stale'
type BatchStatusFilter = 'all' | 'incomplete' | 'attention'

function statusChipOf(row: MaterialRow, status: PreprocessStatus | undefined): { label: string; tone: StatusTone } {
  if (row.stale) return { label: t('lib2.status.stale'), tone: 'warning' }
  if (status === undefined || status.phase === 'idle') return { label: t('lib2.status.idle'), tone: 'neutral' }
  if (status.phase === 'done') return { label: t('lib2.status.done'), tone: 'success' }
  if (status.phase === 'paused' || status.phase === 'pausing') return { label: phaseBadge(status), tone: 'warning' }
  if (status.phase === 'failed' || status.phase === 'interrupted') return { label: phaseBadge(status), tone: 'danger' }
  if (status.phase === 'running' || status.phase === 'queued') return { label: phaseBadge(status), tone: 'accent' }
  return { label: phaseBadge(status), tone: 'neutral' }
}

interface SavedBrowseState {
  openId: string | null
  filterQuery: string
  sortBy: LibrarySort
  scrollTop: number
}

export function Library() {
  useLocale()
  const { app, media, client, connection, openFile, dispatchLayout, toast } = useApp()
  const sortOptions: SelectOptionItem[] = [
    { value: 'recent', label: t('lib2.sort.recent') },
    { value: 'title', label: t('lib2.sort.title') },
    { value: 'stale', label: t('lib2.sort.stale') },
  ]
  const index = useStore(app.store, state => state.media.index)
  const registryError = useStore(app.store, state => state.media.registryError)
  const jobs = useStore(app.store, state => state.media.jobs)
  const queue = useStore(app.store, state => state.media.queue)
  const acknowledgedFailedKeys = useStore(app.store, state => state.media.acknowledgedFailedKeys)
  const focusedTaskId = useStore(app.store, state => state.media.focusedTask)

  const [openId, setOpenId] = useState<string | null>(null)
  const [filterQuery, setFilterQuery] = useState('')
  const [sortBy, setSortBy] = useState<LibrarySort>('recent')
  const [retrying, setRetrying] = useState(false)
  const [moreMenu, setMoreMenu] = useState<{ x: number; y: number } | null>(null)

  // Batch selection mode state (internal to Library, never alters workbench shell layout).
  const [selecting, setSelecting] = useState(false)
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set())
  const [dirFilter, setDirFilter] = useState('')
  const [statusFilter, setStatusFilter] = useState<BatchStatusFilter>('all')
  const [confirmBatchOpen, setConfirmBatchOpen] = useState(false)
  const savedBrowseRef = useRef<SavedBrowseState | null>(null)
  const listRef = useRef<HTMLUListElement>(null)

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
  const videoRows = useMemo(() => allRows.filter(row => row.kind === 'video'), [allRows])
  const queueSummary = useMemo(
    () => summarizeQueue(queue, acknowledgedFailedKeys),
    [queue, acknowledgedFailedKeys],
  )

  const directories = useMemo(() => {
    const dirs = new Set<string>()
    for (const row of videoRows) {
      const dir = dirname(row.path)
      if (dir !== '') {
        const parts = dir.split('/')
        for (let i = 1; i <= parts.length; i += 1) {
          dirs.add(parts.slice(0, i).join('/'))
        }
      }
    }
    return [...dirs].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))
  }, [videoRows])

  const normalizedFilter = filterQuery.trim().toLowerCase()
  const rows = useMemo(() => {
    const base = selecting ? videoRows : allRows
    const filtered = base.filter(row => {
      if (normalizedFilter !== '' && !row.title.toLowerCase().includes(normalizedFilter) && !row.path.toLowerCase().includes(normalizedFilter)) {
        return false
      }
      if (selecting) {
        if (dirFilter !== '') {
          const dir = dirname(row.path)
          if (dir !== dirFilter && !dir.startsWith(`${dirFilter}/`)) return false
        }
        if (statusFilter !== 'all') {
          const phase = jobs.get(row.id)?.phase ?? 'idle'
          if (statusFilter === 'incomplete' && phase === 'done' && !row.stale) return false
          if (statusFilter === 'attention' && phase !== 'failed' && phase !== 'interrupted' && !row.stale) return false
        }
      }
      return true
    })
    return [...filtered].sort((a, b) => {
      if (selecting && sortBy === 'title') {
        return a.path.localeCompare(b.path, 'zh-Hans-CN', { numeric: true })
      }
      if (sortBy === 'stale') {
        if (a.stale !== b.stale) return a.stale ? -1 : 1
        return a.path.localeCompare(b.path, 'zh-Hans-CN', { numeric: true })
      }
      if (sortBy === 'recent') {
        const aTime = Date.parse(a.addedAt)
        const bTime = Date.parse(b.addedAt)
        if (Number.isFinite(aTime) && Number.isFinite(bTime) && aTime !== bTime) {
          return bTime - aTime
        }
        return b.addedAt.localeCompare(a.addedAt)
      }
      return a.title.localeCompare(b.title, 'zh-Hans-CN', { numeric: true })
    })
  }, [allRows, videoRows, selecting, normalizedFilter, dirFilter, statusFilter, sortBy, jobs])

  // Drop deleted materials from selection cleanly.
  useEffect(() => {
    if (!selecting || selectedIds.size === 0) return
    const valid = new Set(videoRows.map(r => r.id))
    let pruned = false
    for (const id of selectedIds) {
      if (!valid.has(id)) {
        pruned = true
        break
      }
    }
    if (pruned) {
      setSelectedIds(prev => new Set([...prev].filter(id => valid.has(id))))
    }
  }, [selecting, selectedIds, videoRows])

  const durations = useDurations(
    client,
    allRows.map(row => row.id),
  )

  useEffect(() => {
    if (connection !== 'open' || media.generation === 0) return
    void media.reloadMaterials().catch(() => undefined)
  }, [client, connection, media])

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

  const enterSelectionMode = () => {
    savedBrowseRef.current = {
      openId,
      filterQuery,
      sortBy,
      scrollTop: listRef.current?.scrollTop ?? 0,
    }
    setOpenId(null)
    setSelectedIds(new Set())
    setDirFilter('')
    setStatusFilter('all')
    setSortBy('title')
    setSelecting(true)
  }

  const exitSelectionMode = () => {
    const saved = savedBrowseRef.current
    savedBrowseRef.current = null
    setConfirmBatchOpen(false)
    setSelecting(false)
    setSelectedIds(new Set())
    setDirFilter('')
    setStatusFilter('all')
    if (saved !== null) {
      setOpenId(saved.openId)
      setFilterQuery(saved.filterQuery)
      setSortBy(saved.sortBy)
      window.requestAnimationFrame(() => {
        if (listRef.current !== null) listRef.current.scrollTop = saved.scrollTop
      })
    }
  }

  const toggleItemSelection = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const filteredIds = useMemo(() => rows.map(r => r.id), [rows])
  const filteredSelectedCount = useMemo(
    () => filteredIds.filter(id => selectedIds.has(id)).length,
    [filteredIds, selectedIds],
  )
  const allFilteredSelected = filteredIds.length > 0 && filteredSelectedCount === filteredIds.length
  const someFilteredSelected = filteredSelectedCount > 0 && filteredSelectedCount < filteredIds.length
  const hiddenSelectedCount = Math.max(0, selectedIds.size - filteredSelectedCount)

  const toggleSelectAllFiltered = () => {
    if (filteredIds.length === 0) return
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (allFilteredSelected) {
        for (const id of filteredIds) next.delete(id)
      } else {
        for (const id of filteredIds) next.add(id)
      }
      return next
    })
  }

  const selectedMaterials = useMemo(
    () => videoRows.filter(row => selectedIds.has(row.id)),
    [videoRows, selectedIds],
  )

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

  const tasksBadgeSummary = (() => {
    if (queue?.mode === 'recovery-required' && queueSummary.totalRemaining > 0) {
      return `${queueSummary.totalRemaining}`
    }
    if (queueSummary.headlineBatch !== undefined && queueSummary.hasActiveOrPaused) {
      return `${queueSummary.headlineBatch.finished}/${queueSummary.headlineBatch.total}`
    }
    if (queueSummary.failedItems.length > 0) {
      return `${queueSummary.failedItems.length}`
    }
    return undefined
  })()

  const moreDotTone: 'danger' | 'warning' | 'accent' | null =
    queue?.corruptBackupPath !== undefined || queue?.unsupportedVersion !== undefined || queue?.persistenceError !== undefined || queueSummary.unreadFailedCount > 0
      ? 'danger'
      : queue?.mode === 'recovery-required' || queue?.mode === 'paused' || queue?.mode === 'pausing'
        ? (queueSummary.totalRemaining > 0 ? 'warning' : null)
        : queueSummary.hasActiveOrPaused
          ? 'accent'
          : null

  const moreMenuItems: MenuItem[] = [
    {
      label: t('batch.menuPreprocess'),
      disabled: videoRows.length === 0,
      onSelect: enterSelectionMode,
    },
    {
      label:
        tasksBadgeSummary !== undefined
          ? t('batch.menuTasksWithCount', { summary: tasksBadgeSummary })
          : t('batch.menuTasks'),
      onSelect: () => media.openTasksPopover('library'),
    },
  ]

  return (
    <div className={styles['library']}>
      <PanelHeader
        title={selecting ? t('batch.selectTitle') : t('library.title')}
        actions={
          selecting ? (
            <Button size="sm" variant="ghost" data-testid="batch-cancel-select-btn" onClick={exitSelectionMode}>
              {t('common.cancel')}
            </Button>
          ) : (
            <>
              <span className={styles['moreWrap']}>
                <IconButton
                  label={t('batch.menuLabel')}
                  aria-haspopup="menu"
                  data-testid="library-more-btn"
                  icon={<Icon name="more" size="sm" />}
                  onClick={e => {
                    const rect = e.currentTarget.getBoundingClientRect()
                    setMoreMenu({ x: rect.left, y: rect.bottom + 4 })
                  }}
                />
                {moreDotTone !== null && (
                  <span className={styles['moreDot']} data-tone={moreDotTone} aria-hidden />
                )}
              </span>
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
          )
        }
      />

      {(allRows.length > 0 || selecting) && (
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

      {selecting && (
        <div className={styles['selectionControls']} data-testid="batch-selection-controls">
          <div className={styles['selectionFilterRow']}>
            {directories.length > 0 && (
              <Select
                variant="compact"
                ariaLabel={t('batch.filterDirLabel')}
                value={dirFilter}
                options={[
                  { value: '', label: t('batch.filterDirAll') },
                  ...directories.map(dir => ({ value: dir, label: dir })),
                ]}
                onChange={setDirFilter}
              />
            )}
            <Select
              variant="compact"
              ariaLabel={t('batch.filterStatusLabel')}
              value={statusFilter}
              options={[
                { value: 'all', label: t('batch.filterStatusAll') },
                { value: 'incomplete', label: t('batch.filterStatusIncomplete') },
                { value: 'attention', label: t('batch.filterStatusAttention') },
              ]}
              onChange={v => setStatusFilter(v === 'incomplete' || v === 'attention' ? v : 'all')}
            />
          </div>

          <div className={styles['selectAllRow']}>
            <label className={styles['selectAllLabel']}>
              <Checkbox
                checked={allFilteredSelected ? true : someFilteredSelected ? 'indeterminate' : false}
                disabled={filteredIds.length === 0}
                testId="batch-select-all"
                ariaLabel={t('batch.selectAllFiltered')}
                onCheckedChange={toggleSelectAllFiltered}
              />
              <span>{t('batch.selectAllFiltered')}</span>
            </label>
            {selectedIds.size > 0 && (
              <button
                type="button"
                className={styles['clearBtn']}
                data-testid="batch-clear-selection"
                onClick={() => setSelectedIds(new Set())}
              >
                {t('batch.clearSelection')}
              </button>
            )}
          </div>

          {hiddenSelectedCount > 0 && (
            <p className={styles['hiddenHint']} role="status" data-testid="batch-hidden-selection-hint">
              {t('batch.hiddenSelectionHint', { total: selectedIds.size, hidden: hiddenSelectedCount })}
            </p>
          )}
        </div>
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
        <ul ref={listRef} className={styles['list']} aria-label={t('library.list')}>
          {rows.map(row => {
            const status = jobs.get(row.id)
            const duplicateTitle = (titleCounts.get(row.title) ?? 0) > 1
            const chip = statusChipOf(row, status)
            if (selecting) {
              const checked = selectedIds.has(row.id)
              return (
                <li key={row.id} className={styles['item']} data-phase={status?.phase ?? 'idle'}>
                  <div
                    role="button"
                    tabIndex={0}
                    className={styles['selectRow']}
                    data-selected={checked}
                    data-testid={`batch-row-${row.id}`}
                    aria-pressed={checked}
                    aria-label={t('batch.selectItemAria', { title: duplicateTitle ? row.path : row.title })}
                    onClick={() => toggleItemSelection(row.id)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        toggleItemSelection(row.id)
                      }
                    }}
                  >
                    <Checkbox
                      checked={checked}
                      ariaLabel={t('batch.selectItemAria', { title: duplicateTitle ? row.path : row.title })}
                      onCheckedChange={() => toggleItemSelection(row.id)}
                    />
                    <span className={styles['selectRowName']} title={row.path}>
                      {row.title}
                    </span>
                    <StatusBadge tone={chip.tone} data-phase={status?.phase ?? 'idle'}>
                      {chip.label}
                    </StatusBadge>
                    {duplicateTitle && <span className={styles['selectRowPath']}>{row.path}</span>}
                  </div>
                </li>
              )
            }
            const expanded = openId === row.id
            const duration = durations.get(row.id)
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
            return (
              <li key={row.id} className={styles['item']} data-phase={status?.phase ?? 'idle'}>
                <div className={cx(styles['row'], expanded && styles['open'])}>
                  <button
                    type="button"
                    className={styles['name']}
                    aria-label={t('library.open', { title: row.title })}
                    onClick={() => openFile(row.path)}
                  >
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

      {selecting && (
        <div className={styles['selectionFooter']} data-testid="batch-selection-footer">
          <span className={styles['selectionCount']} data-testid="batch-selected-count">
            {t('batch.selectedCount', { n: selectedIds.size })}
          </span>
          <Button
            size="sm"
            variant="primary"
            disabled={selectedIds.size === 0}
            data-testid="batch-next-btn"
            onClick={() => setConfirmBatchOpen(true)}
          >
            {t('batch.nextStep')}
          </Button>
        </div>
      )}

      {moreMenu !== null && (
        <ContextMenu
          x={moreMenu.x}
          y={moreMenu.y}
          label={t('batch.menuLabel')}
          items={moreMenuItems}
          onClose={() => setMoreMenu(null)}
        />
      )}

      {confirmBatchOpen && selectedMaterials.length > 0 && (
        <BatchPreprocessDialog
          selectedMaterials={selectedMaterials}
          jobs={jobs}
          presets={presets}
          onSubmittedAll={exitSelectionMode}
          onClose={() => setConfirmBatchOpen(false)}
        />
      )}

      {importOpen && <ImportDialog onClose={() => setImportOpen(false)} />}
    </div>
  )
}
