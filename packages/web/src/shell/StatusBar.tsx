import { formatTimestamp } from '@folio/shared'
import { Icon } from '../ui/Icon.tsx'
import { useEffect, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { fileKind } from '../lib/files.ts'
import { useStore } from 'zustand'
import { overallPercent, stageLabel } from '../state/preprocess.ts'
import styles from './StatusBar.module.css'

const CJK_OR_WORD_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]|[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g

/** Counts CJK characters individually and contiguous Latin/digit words as one unit each. */
export function countWords(text: string): number {
  let count = 0
  CJK_OR_WORD_RE.lastIndex = 0
  while (CJK_OR_WORD_RE.exec(text) !== null) count += 1
  return count
}

export function StatusBar() {
  const { app, backend, connection, watchStatus, refreshWorkspace, openMaterialTask, activeTab, client, toast, layout, dispatchLayout, openSettings, docs, pluginSnapshot, noteJobs, unbound, workspaceStamp } = useApp()
  const [dismissedJobKey, setDismissedJobKey] = useState<string | null>(null)
  const cursor = useStore(app.store, state => state.editor.cursor)
  const videoTime = useStore(app.store, state => activeTab === null ? undefined : state.media.times.get(activeTab))
  const jobs = useStore(app.store, state => state.media.jobs)
  const materials = useStore(app.store, state => state.media.index)
  const activeEntry = useStore(app.store, state => activeTab === null ? undefined : state.documents.get(activeTab))
  const activeMaterial = activeTab === null ? undefined : materials.byPath.get(activeTab)
  const activeJob = activeMaterial === undefined ? undefined : jobs.get(activeMaterial.id)
  const running = [...jobs.values()].find(job => job.phase === 'running' || job.phase === 'queued')
  const recoverable = [...jobs.values()].find(job => job.phase === 'failed' || job.phase === 'interrupted')
  const featuredJob =
    activeJob !== undefined && (activeJob.phase === 'running' || activeJob.phase === 'queued' || activeJob.phase === 'failed' || activeJob.phase === 'interrupted')
      ? activeJob
      : (recoverable ?? running)
  const status = backend?.status ?? 'stopped'
  const kind = activeTab !== null && !activeTab.startsWith('wb:preset:') ? fileKind(activeTab) : null
  const isText = kind === 'markdown' || kind === 'text'
  const entryKind = activeEntry?.kind ?? null
  const docStatus = activeEntry?.status ?? null
  const docRevision = activeEntry?.revision ?? -1
  const editSeq = activeEntry?.editSeq ?? -1

  const [wordCount, setWordCount] = useState<number | null>(null)
  const wordCountKeyRef = useRef<string | null>(null)

  useEffect(() => {
    if (!isText || entryKind === 'binary' || activeTab === null || docStatus !== 'ready') {
      wordCountKeyRef.current = null
      setWordCount(null)
      return
    }
    const compute = (): void => {
      const text = docs.getText(activeTab)
      setWordCount(text === undefined ? null : countWords(text))
    }
    const key = `${activeTab}:${docRevision}`
    if (wordCountKeyRef.current !== key) {
      wordCountKeyRef.current = key
      compute()
      return
    }
    const timer = setTimeout(compute, 250)
    return () => clearTimeout(timer)
  }, [activeTab, isText, entryKind, docStatus, docRevision, editSeq, docs])

  const restart = async (): Promise<void> => {
    try {
      await client.request('backend/restart', {})
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }

  const backendText =
    status === 'starting'
      ? t('status.backend.starting')
      : status === 'crashed'
        ? t('status.backend.crashed')
        : t('status.backend.stopped')

  const featuredJobKey = featuredJob === undefined ? null : `${featuredJob.materialId}:${featuredJob.phase}:${featuredJob.runId ?? ''}`
  const visibleJob = featuredJob !== undefined && featuredJobKey !== dismissedJobKey ? featuredJob : undefined

  const hasBackendAlert = !unbound && status !== 'running'
  const hasConnectionAlert = connection !== 'open'
  const hasWatchAlert = !unbound && connection === 'open' && watchStatus === 'degraded'
  const hasNoteJob = !unbound && [...noteJobs.values()].some(
    job =>
      job.phase === 'queued'
      || job.phase === 'evidence'
      || job.phase === 'chunking'
      || job.phase === 'synthesizing'
      || job.phase === 'validating'
      || job.phase === 'draft'
      || job.phase === 'proposed'
      || job.phase === 'failed',
  )
  const hasAlerts = hasBackendAlert || hasConnectionAlert || hasWatchAlert || visibleJob !== undefined || hasNoteJob || pluginSnapshot.statusItems.length > 0

  // Progressive disclosure: completely silent when healthy (zero permanent bottom bar).
  if (!hasAlerts) return null

  return (
    <footer className={styles['bar']} aria-label={t('status.label')} data-has-alerts={hasAlerts}>
      {hasBackendAlert && (
        <button
          type="button"
          className={styles['item']}
          data-status={status}
          onClick={openSettings}
        >
          {status === 'starting' ? <Icon name="loader" size="xs" className="wb-spin" /> : <Icon name="ai" size="xs" />}
          <span>{backendText}</span>
        </button>
      )}
      {hasBackendAlert && (status === 'stopped' || status === 'crashed') && (
        <button type="button" className={styles['item']} onClick={() => void restart()} aria-label={t('status.restart')} title={t('status.restart')}>
          <Icon name="redo" size="xs" />
          <span>{t('status.restart')}</span>
        </button>
      )}
      {visibleJob !== undefined && (
        <>
          <button
            type="button"
            className={styles['item']}
            data-status={visibleJob.phase === 'failed' || visibleJob.phase === 'interrupted' ? 'warning' : undefined}
            aria-label={t('status.preprocessOpen')}
            onClick={() => openMaterialTask(visibleJob.materialId)}
          >
            {(visibleJob.phase === 'running' || visibleJob.phase === 'queued') && <Icon name="loader" size="xs" className="wb-spin" />}
            <span>
              {visibleJob.phase === 'failed' || visibleJob.phase === 'interrupted'
                ? t('status.preprocessFailed', {
                    title: materials.byId.get(visibleJob.materialId)?.title ?? visibleJob.materialId,
                    phase: t(visibleJob.phase === 'failed' ? 'preprocess.phase.failed' : 'preprocess.phase.interrupted'),
                  })
                : t('status.preprocess', {
                    title: materials.byId.get(visibleJob.materialId)?.title ?? visibleJob.materialId,
                    stage: visibleJob.stage === undefined ? '' : stageLabel(visibleJob.stage),
                    n: overallPercent(visibleJob),
                  })}
            </span>
          </button>
          {(visibleJob.phase === 'failed' || visibleJob.phase === 'interrupted') && (
            <button
              type="button"
              className={styles['item']}
              aria-label={t('statusBar.dismissHint')}
              title={t('statusBar.dismissHint')}
              onClick={() => setDismissedJobKey(featuredJobKey)}
            >
              <Icon name="close" size="xs" />
            </button>
          )}
        </>
      )}
      {hasConnectionAlert && (
        <span className={styles['item']} data-status="warning" role="status">
          {connection === 'connecting' ? <Icon name="loader" size="xs" className="wb-spin" /> : <Icon name="unplug" size="xs" />}
          <span>{t(connection === 'connecting' ? 'status.server.connecting' : 'status.server.offline')}</span>
        </span>
      )}
      {hasWatchAlert && (
        <button
          type="button"
          className={styles['item']}
          data-status="warning"
          title={t('status.watch.refresh')}
          onClick={refreshWorkspace}
        >
          <Icon name="eye-off" size="xs" />
          <span>{t('status.watch.unavailable')}</span>
        </button>
      )}
      {[...noteJobs.values()]
        .filter(
          job =>
            job.phase === 'queued'
            || job.phase === 'evidence'
            || job.phase === 'chunking'
            || job.phase === 'synthesizing'
            || job.phase === 'validating'
            || job.phase === 'draft'
            || job.phase === 'proposed'
            || job.phase === 'failed',
        )
        .slice(0, 1)
        .map(job => {
          const isRunning =
            job.phase === 'queued'
            || job.phase === 'evidence'
            || job.phase === 'chunking'
            || job.phase === 'synthesizing'
            || job.phase === 'validating'
          return (
            <button
              key={job.jobId}
              type="button"
              className={styles['item']}
              data-status={job.phase === 'failed' ? 'warning' : undefined}
              data-testid="status-note-job"
              title={t('statusBar.noteJobTitle', { path: job.targetPath, phase: job.phase })}
              onClick={() => {
                if (job.phase === 'draft' && workspaceStamp !== null) {
                  void client.request('notes/draft', { jobId: job.jobId }).then(
                    async res => {
                      const draft = res.job
                      const slotIds = draft.slots.map(s => s.slotId)
                      if (slotIds.length === 0) {
                        toast(t('statusBar.noteJobEmpty'), 'info')
                        return
                      }
                      await client.request('notes/propose', {
                        ...workspaceStamp,
                        jobId: draft.jobId,
                        draftVersion: draft.draftVersion,
                        acceptedSlotIds: slotIds,
                      })
                      if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
                      toast(t('statusBar.noteJobSubmitted', { path: job.targetPath }), 'success')
                    },
                    (error: unknown) => toast(describeError(error), 'error'),
                  )
                  return
                }
                if (job.phase === 'proposed') {
                  if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
                  toast(t('statusBar.noteJobReview', { path: job.targetPath }), 'info')
                  return
                }
                toast(
                  t('statusBar.noteJobToast', {
                    path: job.targetPath,
                    detail:
                      job.phase === 'failed'
                        ? (job.error ?? t('statusBar.noteJobFailedDefault'))
                        : (job.message ?? t('statusBar.noteJobRunningDefault')),
                  }),
                  job.phase === 'failed' ? 'warning' : 'info',
                )
              }}
            >
              {isRunning && <Icon name="loader" size="xs" className="wb-spin" />}
              <span>
                {job.phase === 'proposed' || job.phase === 'draft'
                  ? t('statusBar.noteJobPending', { path: job.targetPath })
                  : job.phase === 'failed'
                    ? t('statusBar.noteJobFailed', { path: job.targetPath })
                    : t('statusBar.noteJobRunning', { path: job.targetPath })}
              </span>
            </button>
          )
        })}
      {pluginSnapshot.statusItems.map(item => (
        <button
          key={`${item.pluginId}:${item.itemId}`}
          type="button"
          className={styles['item']}
          title={item.title ?? item.pluginId}
          data-testid={`plugin-status-${item.pluginId}-${item.itemId}`}
          onClick={() => item.onClick?.()}
        >
          <span>{item.text}</span>
        </button>
      ))}
    </footer>
  )
}
