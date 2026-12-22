import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { UploadPrepareItem } from '@folio/protocol'

type UploadResolution = 'cancel' | 'skip' | 'keepBoth'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { fileKind } from '../lib/files.ts'
import { INTERNAL_TAB_MIME } from '../shell/TabBar.tsx'
import { Button } from '../ui/Button.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import { buildUploadSpecs, runUploadBatch, toFileSpecs } from './uploadClient.ts'
import type { LocalUploadEntry, UploadProgressUpdate } from './uploadClient.ts'
import styles from './DropImportHost.module.css'

function isExternalFileDrag(dataTransfer: DataTransfer | null): boolean {
  if (dataTransfer === null) return false
  const types = Array.from(dataTransfer.types)
  if (types.includes(INTERNAL_TAB_MIME)) return false
  return types.includes('Files')
}

interface ConflictState {
  readonly entries: readonly LocalUploadEntry[]
  readonly targetDir: string
  readonly conflicts: readonly Extract<UploadPrepareItem, { state: 'conflict' }>[]
}

/**
 * External file drag-drop import host (R5 / E06–E08 / U01–U08).
 * - Strictly ignores internal tab/explorer drags (`application/x-folio-tab`).
 * - Streams files directly over chunked HTTP `PUT /api/uploads/:uploadId` (multi-GB safe).
 * - Handles duplicate conflicts (`取消` / `跳过` / `保留两份`), video+subtitle pairing, and cancel cleanup.
 */
export function DropImportHost({ hostRef }: { hostRef: { current: HTMLElement | null } }) {
  useLocale()
  const { client, connection, workspaceName, workspaceStamp, unbound, shellView, openFileInCurrent, refreshWorkspace, toast, navigationSeq } = useApp()
  const [dragActive, setDragActive] = useState(false)
  const [conflict, setConflict] = useState<ConflictState | null>(null)
  const [progress, setProgress] = useState<UploadProgressUpdate[]>([])
  const [batchOpen, setBatchOpen] = useState(false)
  const lastBatchFilesRef = useRef<Map<string, File>>(new Map())
  const lastTargetDirRef = useRef('')
  const dragDepthRef = useRef(0)
  const abortRef = useRef<AbortController | null>(null)
  const closeTimerRef = useRef<number | undefined>(undefined)
  const activeUploadIdsRef = useRef<string[]>([])
  const conflictDialogRef = useRef<HTMLDialogElement>(null)
  const navSeqRef = useRef(navigationSeq)
  navSeqRef.current = navigationSeq
  const wsKey = workspaceStamp === null ? '' : `${workspaceStamp.backendInstanceId}:${workspaceStamp.workspaceId}:${workspaceStamp.workspaceEpoch}`

  useModalFocusRestore(conflict !== null)

  useEffect(() => {
    const el = conflictDialogRef.current
    if (!el || conflict === null) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [conflict])

  useEffect(() => {
    return () => {
      abortRef.current?.abort()
      abortRef.current = null
      if (closeTimerRef.current !== undefined) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = undefined
      }
      activeUploadIdsRef.current = []
      setConflict(null)
      setBatchOpen(false)
      setProgress([])
    }
  }, [wsKey])

  const startBatch = useCallback(async (
    entries: readonly LocalUploadEntry[],
    targetDir: string,
    resolutions?: Record<string, UploadResolution>,
  ) => {
    if (workspaceStamp === null || entries.length === 0) return
    const navSeqAtStart = navSeqRef.current
    try {
      const prepared = await client.request('uploads/prepare', {
        ...workspaceStamp,
        requestId: `up-prep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        targetDir,
        files: toFileSpecs(entries),
        choices: (() => {
          const map: Record<string, 'keepBoth' | 'skip'> = {}
          if (resolutions !== undefined) {
            for (const [k, v] of Object.entries(resolutions)) {
              if (v === 'keepBoth' || v === 'skip') map[k] = v
            }
          }
          return map
        })(),
      })

      const entryById = new Map(entries.map(e => [e.clientId, e]))
      const conflicts = prepared.items.filter((i): i is Extract<UploadPrepareItem, { state: 'conflict' }> => i.state === 'conflict')
      const rejected = prepared.items.filter((i): i is Extract<UploadPrepareItem, { state: 'rejected' }> => i.state === 'rejected')

      if (rejected.length > 0) {
        const items = rejected
          .map(r => t('ws2.upload.rejectedItem', { name: entryById.get(r.clientId)?.file.name ?? r.clientId, reason: r.reason }))
          .join(t('ws2.upload.rejectedSep'))
        toast(t('ws2.upload.rejected', { items }), 'warning')
      }

      if (conflicts.length > 0 && resolutions === undefined) {
        // Release reservations for non-conflicting files immediately so re-preparing
        // after user resolution (or cancel) does not hit phantom self-conflicts.
        const readyIds = prepared.items
          .filter((i): i is Extract<UploadPrepareItem, { state: 'ready' }> => i.state === 'ready')
          .map(i => i.uploadId)
        for (const uploadId of readyIds) {
          void client.request('uploads/cancel', {
            ...workspaceStamp,
            requestId: `up-can-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            uploadId,
          }).catch(() => undefined)
        }
        setConflict({ entries, targetDir, conflicts })
        return
      }

      const readyItems = prepared.items
        .filter((i): i is Extract<UploadPrepareItem, { state: 'ready' }> => i.state === 'ready')
        .map(item => ({ item, file: entryById.get(item.clientId)!.file }))

      if (readyItems.length === 0) return

      const abort = new AbortController()
      abortRef.current = abort
      activeUploadIdsRef.current = readyItems.map(r => r.item.uploadId)
      lastTargetDirRef.current = targetDir
      const fileMap = new Map<string, File>()
      for (const r of readyItems) fileMap.set(r.item.uploadId, r.file)
      lastBatchFilesRef.current = fileMap
      if (closeTimerRef.current !== undefined) {
        window.clearTimeout(closeTimerRef.current)
        closeTimerRef.current = undefined
      }
      setProgress(readyItems.map(r => ({
        uploadId: r.item.uploadId,
        name: r.file.name,
        sentBytes: 0,
        totalBytes: r.file.size,
        state: 'uploading',
      })))
      setBatchOpen(true)

      const result = await runUploadBatch(readyItems, {
        status: async uploadId => client.request('uploads/status', {
          ...workspaceStamp,
          requestId: `up-st-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          uploadId,
        }),
        finish: async uploadId => client.request('uploads/finish', {
          ...workspaceStamp,
          requestId: `up-fin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          uploadId,
        }),
        signal: abort.signal,
        onUpdate: update => {
          setProgress(prev => prev.map(row => (row.uploadId === update.uploadId ? update : row)))
        },
      })

      abortRef.current = null
      activeUploadIdsRef.current = []
      refreshWorkspace()

      if (result.published.length > 0) {
        const primary =
          result.published.find(p => fileKind(p) === 'video') ??
          result.published.find(p => fileKind(p) === 'markdown' || fileKind(p) === 'text') ??
          result.published[0]!
        toast(
          result.published.length === 1
            ? t('ws2.upload.publishedOne', { path: primary })
            : t('ws2.upload.publishedMany', { count: result.published.length }),
          'success',
        )
        // Only auto-open the primary file if user hasn't navigated elsewhere meanwhile (U08).
        if (navSeqRef.current === navSeqAtStart) {
          openFileInCurrent(primary, { intent: 'user' })
        }
      }
      if (result.failed.length > 0) {
        toast(t('ws2.upload.failedSome', { names: result.failed.join(t('ws2.upload.failedSep')) }), 'error')
      }
      if (result.failed.length === 0 && !abort.signal.aborted) {
        const myAbort = abort
        closeTimerRef.current = window.setTimeout(() => {
          if (abortRef.current === null || abortRef.current === myAbort) setBatchOpen(false)
          closeTimerRef.current = undefined
        }, 900)
      }
    } catch (cause) {
      toast(describeError(cause), 'error')
    }
  }, [client, openFileInCurrent, refreshWorkspace, toast, workspaceStamp])

  const cancelBatch = useCallback(() => {
    abortRef.current?.abort()
    const stamp = workspaceStamp
    if (stamp !== null) {
      for (const uploadId of activeUploadIdsRef.current) {
        void client.request('uploads/cancel', {
          ...stamp,
          requestId: `up-can-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          uploadId,
        }).catch(() => undefined)
      }
    }
    activeUploadIdsRef.current = []
    setBatchOpen(false)
  }, [client, workspaceStamp])

  const retryFailed = useCallback(() => {
    const failedFiles: File[] = []
    for (const item of progress) {
      if (item.state !== 'failed') continue
      const file = lastBatchFilesRef.current.get(item.uploadId)
      if (file !== undefined) failedFiles.push(file)
    }
    if (failedFiles.length === 0) return
    void startBatch(buildUploadSpecs(failedFiles), lastTargetDirRef.current)
  }, [progress, startBatch])

  useEffect(() => {
    void hostRef
    const onDragEnter = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return
      e.preventDefault()
      dragDepthRef.current += 1
      setDragActive(true)
    }
    const onDragOver = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return
      e.preventDefault()
      if (e.dataTransfer !== null) e.dataTransfer.dropEffect = 'copy'
      setDragActive(true)
    }
    const onDragLeave = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
      if (dragDepthRef.current === 0) setDragActive(false)
    }
    const onDrop = (e: DragEvent) => {
      if (!isExternalFileDrag(e.dataTransfer)) return
      e.preventDefault()
      dragDepthRef.current = 0
      setDragActive(false)
      if (unbound || shellView === 'start' || connection !== 'open' || workspaceStamp === null) {
        toast(t('ws2.upload.openWorkspaceFirst'), 'info')
        return
      }
      const dt = e.dataTransfer
      if (dt === null) return
      // Detect directories explicitly — browsers don't allow flat File reads of folders.
      const items = Array.from(dt.items ?? [])
      const hasDir = items.some(item => {
        const entry = typeof (item as { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry === 'function'
          ? (item as { webkitGetAsEntry: () => { isDirectory?: boolean } | null }).webkitGetAsEntry()
          : null
        return entry?.isDirectory === true
      })
      if (hasDir) {
        toast(t('ws2.upload.noFolderDrop'), 'info')
        return
      }
      const files = Array.from(dt.files ?? [])
      if (files.length === 0) return
      const entries = buildUploadSpecs(files)
      void startBatch(entries, '')
    }

    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    return () => {
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
    }
  }, [connection, hostRef, shellView, startBatch, toast, unbound, workspaceStamp])

  const resolveConflicts = (choice: UploadResolution) => {
    if (conflict === null) return
    const { entries, targetDir, conflicts } = conflict
    setConflict(null)
    if (choice === 'cancel') return
    const map: Record<string, UploadResolution> = {}
    for (const c of conflicts) map[c.clientId] = choice
    void startBatch(entries, targetDir, map)
  }

  return (
    <>
      {dragActive && (
        <div className={styles['dropOverlay']} data-testid="drop-import-overlay" aria-live="polite">
          <div className={styles['dropCard']}>
            <Icon name="upload" size="lg" />
            <span>{t('ws2.upload.dropPrompt', { name: workspaceName ?? t('ws2.upload.currentWorkspace') })}</span>
          </div>
        </div>
      )}

      {conflict !== null && (
        <dialog
          ref={conflictDialogRef}
          className={styles['modal']}
          aria-label={t('ws2.upload.conflictLabel')}
          data-testid="drop-conflict-dialog"
          onCancel={event => {
            event.preventDefault()
            setConflict(null)
          }}
          onClick={event => {
            if (event.target === conflictDialogRef.current) setConflict(null)
          }}
        >
          <div className={styles['modalHeader']}>
            <h3>{t('ws2.upload.conflictTitle')}</h3>
            <button type="button" className={styles['closeBtn']} aria-label={t('common.cancel')} onClick={() => setConflict(null)}>
              <Icon name="close" size="sm" />
            </button>
          </div>
          <p className={styles['modalBody']}>
            {t('ws2.upload.conflictBody', { count: conflict.conflicts.length })}
          </p>
          <ul className={styles['conflictList']}>
            {conflict.conflicts.map(c => (
              <li key={c.clientId} className={styles['conflictItem']} title={c.relativePath}>
                {c.relativePath}
              </li>
            ))}
          </ul>
          <DialogFooter>
            <Button variant="ghost" onClick={() => resolveConflicts('cancel')}>{t('common.cancel')}</Button>
            <Button variant="secondary" onClick={() => resolveConflicts('skip')}>{t('ws2.upload.skip')}</Button>
            <Button variant="primary" onClick={() => resolveConflicts('keepBoth')}>{t('ws2.upload.keepBoth')}</Button>
          </DialogFooter>
        </dialog>
      )}

      {batchOpen && progress.length > 0 && (
        <div className={styles['progressCard']} role="status" aria-live="polite" data-testid="drop-progress-card">
          <div className={styles['progressHeader']}>
            <span>{t('ws2.upload.progressTitle', { done: progress.filter(p => p.state === 'published').length, total: progress.length })}</span>
            {progress.some(p => p.state === 'uploading') ? (
              <Button size="sm" variant="ghost" onClick={cancelBatch}>{t('common.cancel')}</Button>
            ) : (
              <button type="button" className={styles['closeBtn']} aria-label={t('common.close')} onClick={() => setBatchOpen(false)}>
                <Icon name="close" size="sm" />
              </button>
            )}
          </div>
          <ul className={styles['progressList']}>
            {progress.map(item => {
              const pct = item.totalBytes > 0 ? Math.min(100, Math.round((item.sentBytes / item.totalBytes) * 100)) : item.state === 'published' ? 100 : 0
              return (
                <li key={item.uploadId} className={styles['progressItem']}>
                  <div className={styles['progressRow']}>
                    <span className={styles['progressName']} title={item.name}>{item.name}</span>
                    <progress value={pct} max={100} className={styles['bar']} />
                    <span className={styles['progressMeta']}>
                      {item.state === 'published'
                        ? t('ws2.upload.state.published')
                        : item.state === 'cancelled'
                          ? t('ws2.upload.state.cancelled')
                          : item.state === 'failed'
                            ? t('ws2.upload.state.failed')
                            : `${pct}%`}
                    </span>
                  </div>
                  {item.state === 'failed' && item.error !== undefined && item.error !== '' && (
                    <p className={styles['progressError']}>{item.error}</p>
                  )}
                </li>
              )
            })}
          </ul>
          {!progress.some(p => p.state === 'uploading') && progress.some(p => p.state === 'failed') && (
            <div className={styles['progressFooter']}>
              <Button size="sm" variant="secondary" onClick={retryFailed}>
                {t('ws2.upload.retryFailed')}
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  )
}
