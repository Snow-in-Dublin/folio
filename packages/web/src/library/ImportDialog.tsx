import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { Icon } from '../ui/Icon.tsx'
import { useApp } from '../app/AppContext.tsx'
import type { FsEntry } from '../gateway/types.ts'
import { preprocessRequest } from '../gateway/preprocess.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename, dirname, fileKind } from '../lib/files.ts'
import { Checkbox } from '../ui/Checkbox.tsx'
import { Select } from '../ui/Select.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import { buildUploadSpecs, runUploadBatch, toFileSpecs } from '../uploads/uploadClient.ts'
import { usePresets } from './usePresets.ts'
import styles from './ImportDialog.module.css'

/** Bytes from `fs/list`. Omitted when the entry has no numeric size. */
export function formatFileSize(size: number): string | undefined {
  if (!Number.isFinite(size) || size < 0) return undefined
  const units = ['B', 'KB', 'MB', 'GB'] as const
  let value = size
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  const digits = unit === 0 || value >= 10 ? 0 : 1
  return `${value.toFixed(digits)} ${units[unit]}`
}

export type ImportItemStep =
  | 'registering'
  | 'registered'
  | 'starting'
  | 'started'
  | 'register_failed'
  | 'start_failed'
  | 'stopped'

export interface ImportItemStatus {
  step: ImportItemStep
  materialId?: string
  error?: string
}

interface ImportDialogProps {
  onClose(): void
  /** Page size for `fs/list` video pagination. Default 100. */
  pageSize?: number
}

/** Picks workspace videos and registers them with pagination and stepwise recovery. */
export function ImportDialog({ onClose, pageSize = 100 }: ImportDialogProps) {
  useLocale()
  const { app, media, client, connection, toast, dispatchLayout, workspaceStamp } = useApp()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const presets = usePresets(client, connection)
  const index = useStore(app.store, state => state.media.index)

  useModalFocusRestore(true, `button[aria-label="${t('activity.library')}"]`)

  const [entries, setEntries] = useState<FsEntry[] | null>(null)
  const [totalVideos, setTotalVideos] = useState<number | undefined>(undefined)
  const [nextOffset, setNextOffset] = useState<number | undefined>(undefined)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState<string | undefined>()
  const [filterText, setFilterText] = useState('')
  const [folderFilter, setFolderFilter] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [presetId, setPresetId] = useState<string | undefined>()
  const [startNow, setStartNow] = useState(false)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [itemStates, setItemStates] = useState<Record<string, ImportItemStatus>>({})
  const [hasRun, setHasRun] = useState(false)
  const [reloadError, setReloadError] = useState<string | undefined>()
  const [reloading, setReloading] = useState(false)
  const [uploadingExternal, setUploadingExternal] = useState(false)

  const fileInputRef = useRef<HTMLInputElement>(null)
  const stopRequestedRef = useRef(false)
  const listReqSeq = useRef(0)

  const effectiveStartNow = startNow

  useEffect(() => {
    const element = dialog.current
    if (element === null) return
    if (!element.open) element.showModal()
    element.querySelector<HTMLElement>('[data-autofocus]')?.focus()
    return () => {
      if (element.open) element.close()
    }
  }, [])

  const loadVideos = useCallback(
    async (offset = 0, append = false): Promise<void> => {
      if (connection !== 'open') return
      const seq = ++listReqSeq.current
      if (append) {
        setLoadingMore(true)
      } else {
        setEntries(null)
        setListError(undefined)
      }
      try {
        const result = await client.request('fs/list', {
          path: '',
          recursive: true,
          offset,
          limit: Math.max(pageSize, 500),
        })
        if (seq !== listReqSeq.current) return
        const materials = result.entries.filter(entry => {
          if (entry.type !== 'file') return false
          const kind = fileKind(entry.path)
          return kind === 'video' || kind === 'pdf' || kind === 'epub'
        })
        setEntries(prev => {
          if (!append || prev === null) return materials
          const seen = new Set(prev.map(item => item.path))
          return [...prev, ...materials.filter(item => !seen.has(item.path))]
        })
        setTotalVideos(materials.length)
        setNextOffset(result.nextOffset)
      } catch (error) {
        if (seq !== listReqSeq.current) return
        setListError(describeError(error))
      } finally {
        if (seq === listReqSeq.current) setLoadingMore(false)
      }
    },
    [client, connection, pageSize],
  )

  useEffect(() => {
    void loadVideos(0, false)
    return () => {
      listReqSeq.current += 1
    }
  }, [loadVideos])

  useEffect(() => {
    if (presetId !== undefined && presets.some(preset => preset.id === presetId)) return
    const fallback = presets.find(preset => preset.isDefault) ?? presets[0]
    setPresetId(fallback?.id)
  }, [presets, presetId])

  const folders = useMemo(() => {
    if (entries === null) return []
    const dirs = new Set<string>()
    for (const entry of entries) {
      const dir = dirname(entry.path)
      if (dir !== '') dirs.add(dir)
    }
    return [...dirs].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN', { numeric: true }))
  }, [entries])

  const filteredEntries = useMemo(() => {
    if (entries === null) return null
    const needle = filterText.trim().toLowerCase()
    return entries.filter(entry => {
      if (folderFilter !== '') {
        const dir = dirname(entry.path)
        if (dir !== folderFilter && !dir.startsWith(`${folderFilter}/`)) return false
      }
      if (needle !== '' && !entry.path.toLowerCase().includes(needle)) return false
      return true
    })
  }, [entries, filterText, folderFilter])

  const toggle = (path: string): void => {
    setSelected(current => (current.includes(path) ? current.filter(item => item !== path) : [...current, path]))
  }

  const updateItemState = (path: string, status: ImportItemStatus): void => {
    setItemStates(prev => ({ ...prev, [path]: status }))
  }

  const enqueueRegisteredBatch = async (
    itemsToQueue: ReadonlyArray<{ path: string; materialId: string }>,
    tracker: Record<string, ImportItemStatus>,
    reasons: string[],
  ): Promise<{ accepted: number; skipped: number; failed: number }> => {
    if (itemsToQueue.length === 0) return { accepted: 0, skipped: 0, failed: 0 }
    if (workspaceStamp === null) {
      for (const item of itemsToQueue) {
        const failedState: ImportItemStatus = {
          step: 'start_failed',
          materialId: item.materialId,
          error: t('error.generic'),
        }
        tracker[item.path] = failedState
        updateItemState(item.path, failedState)
        reasons.push(`${basename(item.path)}: ${t('error.generic')}`)
      }
      return { accepted: 0, skipped: 0, failed: itemsToQueue.length }
    }
    for (const item of itemsToQueue) {
      const startingState: ImportItemStatus = { step: 'starting', materialId: item.materialId }
      tracker[item.path] = startingState
      updateItemState(item.path, startingState)
    }
    try {
      const result = await preprocessRequest(client, 'preprocess/batch/create', {
        ...workspaceStamp,
        requestId: `import-batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        materialIds: itemsToQueue.map(item => item.materialId),
        source: 'import',
        ...(presetId === undefined ? {} : { presetId }),
      })
      if (!media.isCurrent()) return { accepted: 0, skipped: 0, failed: 0 }
      media.setQueue(result.queue, workspaceStamp.backendInstanceId, false)
      const receiptById = new Map(result.receipts.map(r => [r.materialId, r]))
      let accepted = 0
      let skipped = 0
      let failed = 0
      for (const item of itemsToQueue) {
        const receipt = receiptById.get(item.materialId)
        if (receipt?.disposition === 'accepted') {
          const doneState: ImportItemStatus = { step: 'started', materialId: item.materialId }
          tracker[item.path] = doneState
          updateItemState(item.path, doneState)
          accepted += 1
        } else if (receipt?.disposition === 'skipped') {
          const skipState: ImportItemStatus = { step: 'registered', materialId: item.materialId }
          tracker[item.path] = skipState
          updateItemState(item.path, skipState)
          skipped += 1
        } else {
          const errText = receipt?.reason ?? t('import.itemState.start_failed')
          const failedState: ImportItemStatus = { step: 'start_failed', materialId: item.materialId, error: errText }
          tracker[item.path] = failedState
          updateItemState(item.path, failedState)
          reasons.push(`${basename(item.path)}: ${errText}`)
          failed += 1
        }
      }
      return { accepted, skipped, failed }
    } catch (error) {
      if (!media.isCurrent()) return { accepted: 0, skipped: 0, failed: 0 }
      const errText = describeError(error)
      for (const item of itemsToQueue) {
        const failedState: ImportItemStatus = { step: 'start_failed', materialId: item.materialId, error: errText }
        tracker[item.path] = failedState
        updateItemState(item.path, failedState)
        reasons.push(`${basename(item.path)}: ${errText}`)
      }
      return { accepted: 0, skipped: 0, failed: itemsToQueue.length }
    }
  }

  const tryReloadMaterials = async (): Promise<boolean> => {
    setReloading(true)
    setReloadError(undefined)
    try {
      await media.reloadMaterials()
      setReloading(false)
      return true
    } catch (error) {
      setReloading(false)
      setReloadError(describeError(error))
      return false
    }
  }

  const submit = async (): Promise<void> => {
    const queue = selected.filter(path => {
      const prev = itemStates[path]
      if (index.byPath.has(path)) return false
      return prev === undefined || prev.step === 'register_failed' || prev.step === 'stopped'
    })
    if (busy || queue.length === 0) return

    stopRequestedRef.current = false
    setStopping(false)
    setBusy(true)
    setHasRun(true)
    setReloadError(undefined)

    let ok = 0
    let failed = 0
    let queuedAccepted = 0
    let stoppedAny = false
    const reasons: string[] = []
    const tracker: Record<string, ImportItemStatus> = { ...itemStates }
    const registeredVideos: Array<{ path: string; materialId: string }> = []

    for (let i = 0; i < queue.length; i += 1) {
      const path = queue[i] as string
      if (!media.isCurrent()) return
      if (stopRequestedRef.current) {
        stoppedAny = true
        for (let rest = i; rest < queue.length; rest += 1) {
          const restPath = queue[rest] as string
          tracker[restPath] = { step: 'stopped' }
          updateItemState(restPath, { step: 'stopped' })
        }
        break
      }

      tracker[path] = { step: 'registering' }
      updateItemState(path, { step: 'registering' })
      let materialId: string
      try {
        const registered = await client.request('materials/register', { path })
        if (!media.isCurrent()) return
        materialId = registered.material.id
        tracker[path] = { step: 'registered', materialId }
        updateItemState(path, { step: 'registered', materialId })
      } catch (error) {
        if (!media.isCurrent()) return
        const msg = describeError(error)
        failed += 1
        reasons.push(`${basename(path)}: ${msg}`)
        tracker[path] = { step: 'register_failed', error: msg }
        updateItemState(path, { step: 'register_failed', error: msg })
        continue
      }

      if (effectiveStartNow && fileKind(path) === 'video') {
        registeredVideos.push({ path, materialId })
      } else {
        ok += 1
      }
    }

    if (effectiveStartNow && !stoppedAny && registeredVideos.length > 0) {
      const batchOutcome = await enqueueRegisteredBatch(registeredVideos, tracker, reasons)
      if (!media.isCurrent()) return
      queuedAccepted = batchOutcome.accepted
      ok += batchOutcome.accepted + batchOutcome.skipped
      failed += batchOutcome.failed
    }

    const reloaded = await tryReloadMaterials()
    if (!media.isCurrent()) return

    setBusy(false)
    setStopping(false)

    // Remove fully completed items from current selection so remaining/failed items stay clear.
    setSelected(current =>
      current.filter(path => {
        const st = tracker[path]
        return st?.step === 'register_failed' || st?.step === 'stopped'
      }),
    )

    if (failed === 0 && !stoppedAny && reloaded) {
      if (effectiveStartNow && queuedAccepted > 0) {
        const mode = media.read().queue?.mode
        const queuedWhilePaused = mode === 'paused' || mode === 'recovery-required'
        toast(
          t(queuedWhilePaused ? 'batch.toastAddedPaused' : 'batch.toastAdded', { n: queuedAccepted }),
          queuedWhilePaused ? 'info' : 'success',
          {
            key: `batch-added:import-${Date.now()}`,
            action: {
              label: t('batch.toastViewTasks'),
              run: () => media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar'),
            },
          },
        )
      } else {
        toast(t('import.done', { ok }), 'success')
      }
      dispatchLayout({ type: 'showActivity', activity: 'library' })
      onClose()
      return
    }

    if (failed > 0) {
      toast(t('import.partial', { ok, failed, reasons: reasons.join(' / ') }), ok === 0 ? 'error' : 'warning')
    }
  }

  const startFailedPaths = useMemo(
    () => Object.entries(itemStates).filter(([, st]) => st.step === 'start_failed' && st.materialId !== undefined),
    [itemStates],
  )

  const retryStartFailed = async (): Promise<void> => {
    if (busy || startFailedPaths.length === 0) return
    stopRequestedRef.current = false
    setStopping(false)
    setBusy(true)
    setReloadError(undefined)

    const tracker: Record<string, ImportItemStatus> = { ...itemStates }
    const reasons: string[] = []
    const batchOutcome = await enqueueRegisteredBatch(
      startFailedPaths.map(([path, st]) => ({ path, materialId: st.materialId as string })),
      tracker,
      reasons,
    )
    if (!media.isCurrent()) return

    const reloaded = await tryReloadMaterials()
    if (!media.isCurrent()) return
    setBusy(false)
    setStopping(false)

    if (batchOutcome.failed === 0 && reloaded) {
      if (batchOutcome.accepted > 0) {
        const mode = media.read().queue?.mode
        const queuedWhilePaused = mode === 'paused' || mode === 'recovery-required'
        toast(
          t(queuedWhilePaused ? 'batch.toastAddedPaused' : 'batch.toastAdded', { n: batchOutcome.accepted }),
          queuedWhilePaused ? 'info' : 'success',
          {
            key: `batch-added:import-retry-${Date.now()}`,
            action: {
              label: t('batch.toastViewTasks'),
              run: () => media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar'),
            },
          },
        )
      } else {
        toast(t('import.done', { ok: batchOutcome.skipped }), 'success')
      }
      dispatchLayout({ type: 'showActivity', activity: 'library' })
      onClose()
    } else if (batchOutcome.failed > 0) {
      toast(
        t('import.partial', {
          ok: batchOutcome.accepted + batchOutcome.skipped,
          failed: batchOutcome.failed,
          reasons: reasons.join(' / '),
        }),
        batchOutcome.accepted + batchOutcome.skipped === 0 ? 'error' : 'warning',
      )
    }
  }

  const counts = useMemo(() => {
    let registered = 0
    let started = 0
    let failed = 0
    let stopped = 0
    for (const st of Object.values(itemStates)) {
      if (st.step === 'registered' || st.step === 'starting' || st.step === 'started' || st.step === 'start_failed') {
        registered += 1
      }
      if (st.step === 'started') started += 1
      if (st.step === 'register_failed' || st.step === 'start_failed') failed += 1
      if (st.step === 'stopped') stopped += 1
    }
    return { registered, started, failed, stopped }
  }, [itemStates])

  const selectableSelected = selected.filter(path => {
    if (index.byPath.has(path)) return false
    const st = itemStates[path]
    return st === undefined || st.step === 'register_failed' || st.step === 'stopped'
  })

  const selectableFilteredPaths = useMemo(() => {
    if (filteredEntries === null) return [] as string[]
    return filteredEntries
      .filter(entry => {
        if (index.byPath.has(entry.path)) return false
        const st = itemStates[entry.path]
        return st === undefined || st.step === 'register_failed' || st.step === 'stopped'
      })
      .map(entry => entry.path)
  }, [filteredEntries, index.byPath, itemStates])

  const allFilteredSelected =
    selectableFilteredPaths.length > 0 && selectableFilteredPaths.every(path => selected.includes(path))

  const toggleSelectAllFiltered = (): void => {
    if (selectableFilteredPaths.length === 0) return
    if (allFilteredSelected) {
      const removeSet = new Set(selectableFilteredPaths)
      setSelected(current => current.filter(path => !removeSet.has(path)))
    } else {
      setSelected(current => {
        const next = new Set(current)
        for (const path of selectableFilteredPaths) next.add(path)
        return [...next]
      })
    }
  }

  const close = (): void => {
    if (!busy) onClose()
  }

  const handleExternalFiles = async (fileList: FileList | null): Promise<void> => {
    if (!fileList || fileList.length === 0 || uploadingExternal || busy || workspaceStamp === null) return
    const files = Array.from(fileList)
    setUploadingExternal(true)
    const controller = new AbortController()
    const stamp = workspaceStamp
    try {
      const specs = buildUploadSpecs(files)
      const prep = await client.request('uploads/prepare', {
        ...stamp,
        requestId: `imp-prep-${Date.now()}`,
        targetDir: '',
        files: toFileSpecs(specs),
        choices: {},
      })
      const specByClientId = new Map(specs.map(s => [s.clientId, s]))
      const readyItems = prep.items
        .filter((item): item is Extract<typeof item, { state: 'ready' }> => item.state === 'ready')
        .map(item => ({ item, file: specByClientId.get(item.clientId)!.file }))
      if (readyItems.length === 0) {
        toast(t('lib2.import.noValidExternal'), 'error')
        return
      }
      const { published, failed } = await runUploadBatch(readyItems, {
        finish: uploadId => client.request('uploads/finish', { ...stamp, requestId: `imp-fin-${Date.now()}`, uploadId }),
        status: uploadId => client.request('uploads/status', { ...stamp, requestId: `imp-st-${Date.now()}`, uploadId }),
        signal: controller.signal,
        onUpdate: () => undefined,
      })
      if (published.length > 0) {
        toast(t('lib2.import.uploadedCount', { count: published.length }), 'success')
        await loadVideos(0, false)
        const mediaPaths = published.filter(p => {
          const k = fileKind(p)
          return k === 'video' || k === 'pdf' || k === 'epub'
        })
        if (mediaPaths.length > 0) {
          setSelected(prev => [...new Set([...prev, ...mediaPaths])])
        }
      }
      if (failed.length > 0) {
        toast(t('lib2.import.uploadFailedCount', { count: failed.length }), 'error')
      }
    } catch (error) {
      toast(describeError(error), 'error')
    } finally {
      setUploadingExternal(false)
      if (fileInputRef.current) fileInputRef.current.value = ''
    }
  }

  return createPortal(
    <dialog
      ref={dialog}
      className={styles['dialog']}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        close()
      }}
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          {t('import.title')}
        </h2>
        <button type="button" className={styles['close']} aria-label={t('import.close')} onClick={close} disabled={busy}>
          <Icon name="close" size="md" />
        </button>
      </header>

      <section className={styles['picker']} aria-label={t('import.pickFiles')}>
        <div className={styles['pickerHead']}>
          <span className={styles['sectionTitle']}>{t('lib2.import.sectionTitle')}</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".mp4,.mkv,.mov,.webm,.avi,.m4v,.srt,.vtt,.ass,.ssa,.pdf,.epub"
              style={{ display: 'none' }}
              onChange={e => void handleExternalFiles(e.target.files)}
            />
            <button
              type="button"
              className={styles['button']}
              disabled={busy || uploadingExternal}
              onClick={() => fileInputRef.current?.click()}
            >
              {t(uploadingExternal ? 'lib2.import.copyingExternal' : 'lib2.import.pickExternal')}
            </button>
          </div>
        </div>

        <div className={styles['filters']}>
          <input
            type="search"
            data-autofocus
            className={styles['filterInput']}
            value={filterText}
            placeholder={t('import.filterPlaceholder')}
            aria-label={t('import.filterPlaceholder')}
            disabled={busy}
            onChange={event => setFilterText(event.target.value)}
          />
          {folders.length > 0 && (
            <Select
              variant="field"
              className={styles['folderSelect']}
              ariaLabel={t('import.folderLabel')}
              value={folderFilter}
              disabled={busy}
              options={[
                { value: '', label: t('import.allFolders') },
                ...folders.map(folder => ({ value: folder, label: folder })),
              ]}
              onChange={setFolderFilter}
            />
          )}
          {selectableFilteredPaths.length > 0 && (
            <button
              type="button"
              className={styles['button']}
              disabled={busy}
              onClick={toggleSelectAllFiltered}
            >
              {t(allFilteredSelected ? 'lib2.import.deselectAll' : 'lib2.import.selectAllDir')}
            </button>
          )}
        </div>

        <div className={styles['browser']}>
          {listError !== undefined && (
            <div className={styles['errorRow']} role="alert">
              <p className={styles['error']}>{listError}</p>
              <button type="button" className={styles['button']} disabled={busy} onClick={() => void loadVideos(0, false)}>
                {t('import.refreshList')}
              </button>
            </div>
          )}
          {entries === null && listError === undefined && <p className={styles['emptyHint']}>{t('import.loading')}</p>}
          {entries !== null && entries.length === 0 && listError === undefined && (
            <p className={styles['emptyHint']}>{t('import.noVideos')}</p>
          )}
          {filteredEntries !== null && entries !== null && entries.length > 0 && filteredEntries.length === 0 && (
            <p className={styles['emptyHint']}>{t('import.noMatchingVideos')}</p>
          )}
          {filteredEntries !== null && filteredEntries.length > 0 && (
            <ul className={styles['files']} aria-label={t('import.workspaceFiles')}>
              {filteredEntries.map(entry => {
                const status = itemStates[entry.path]
                const alreadyInIndex = index.byPath.has(entry.path)
                const registered =
                  alreadyInIndex ||
                  status?.step === 'registered' ||
                  status?.step === 'starting' ||
                  status?.step === 'started' ||
                  status?.step === 'start_failed'
                const size = typeof entry.size === 'number' ? formatFileSize(entry.size) : undefined
                const badgeText =
                  status !== undefined
                    ? t(`import.itemState.${status.step}` as MessageKey)
                    : alreadyInIndex
                      ? t('import.registered')
                      : undefined
                const badgeTone =
                  status?.step === 'register_failed' || status?.step === 'start_failed'
                    ? 'error'
                    : status?.step === 'started'
                      ? 'done'
                      : 'neutral'
                return (
                  <li key={entry.path} className={styles['fileItem']}>
                    <label className={styles['file']}>
                      <Checkbox
                        checked={selectableSelected.includes(entry.path)}
                        disabled={registered || busy}
                        onCheckedChange={() => toggle(entry.path)}
                      />
                      <span className={styles['fileName']} title={entry.path}>
                        {entry.path}
                      </span>
                      {size !== undefined && <span className={styles['meta']}>{size}</span>}
                      {badgeText !== undefined && (
                        <span className={styles['badge']} data-tone={badgeTone}>
                          {badgeText}
                        </span>
                      )}
                    </label>
                    {status?.error !== undefined && (
                      <p className={styles['itemError']} role="alert">
                        {status.error}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
          )}
          {nextOffset !== undefined && entries !== null && (
            <div className={styles['loadMoreRow']}>
              <button
                type="button"
                className={styles['button']}
                disabled={loadingMore || busy}
                onClick={() => void loadVideos(nextOffset, true)}
              >
                {loadingMore
                  ? t('import.loadingMore')
                  : t('import.loadMore', { shown: entries.length, total: totalVideos ?? entries.length })}
              </button>
            </div>
          )}
        </div>
      </section>

      <label className={styles['check']}>
        <Checkbox
          checked={effectiveStartNow}
          disabled={busy}
          onCheckedChange={checked => setStartNow(checked)}
        />
        <span>{t('import.startNow')}</span>
      </label>

      {effectiveStartNow && presets.length > 0 && (
        <div className={styles['field']}>
          <span>{t('import.preset')}</span>
          <Select
            variant="field"
            ariaLabel={t('import.preset')}
            value={presetId ?? ''}
            disabled={busy}
            options={presets.map(preset => ({ value: preset.id, label: preset.title }))}
            onChange={setPresetId}
          />
        </div>
      )}

      {hasRun && (
        <div className={styles['stepBar']} role="status" data-testid="import-step-summary">
          <span>
            {counts.stopped > 0
              ? t('import.stepSummaryStopped', counts)
              : t('import.stepSummary', counts)}
          </span>
          {!busy && startFailedPaths.length > 0 && (
            <button
              type="button"
              className={styles['button']}
              onClick={() => void retryStartFailed()}
            >
              {t('import.retryStartFailed', { n: startFailedPaths.length })}
            </button>
          )}
        </div>
      )}

      {reloadError !== undefined && (
        <div className={styles['errorRow']} role="alert" data-testid="import-reload-error">
          <p className={styles['error']}>{t('import.reloadFailed', { message: reloadError })}</p>
          <button
            type="button"
            className={styles['button']}
            disabled={reloading || busy}
            onClick={() => void tryReloadMaterials()}
          >
            {t('import.retryReload')}
          </button>
        </div>
      )}

      <footer className={styles['footer']}>
        <p className={styles['count']}>{t('import.count', { n: selectableSelected.length })}</p>
        <div className={styles['actions']}>
          {busy ? (
            <button
              type="button"
              className={styles['button']}
              disabled={stopping}
              onClick={() => {
                stopRequestedRef.current = true
                setStopping(true)
              }}
            >
              {stopping ? t('import.stopping') : t('import.stopRemaining')}
            </button>
          ) : (
            <button type="button" className={styles['button']} onClick={close}>
              {t('common.cancel')}
            </button>
          )}
          <button
            type="button"
            className={styles['primary']}
            disabled={busy || selectableSelected.length === 0}
            onClick={() => void submit()}
          >
            {effectiveStartNow ? t('import.submit') : t('import.submitRegisterOnly')}
          </button>
        </div>
      </footer>
    </dialog>,
    document.body,
  )
}
