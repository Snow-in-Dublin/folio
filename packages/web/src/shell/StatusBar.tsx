import { Icon } from '../ui/Icon.tsx'
import { useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { useStore } from 'zustand'
import { overallPercent, stageLabel } from '../state/preprocess.ts'
import styles from './StatusBar.module.css'

export function StatusBar() {
  const { app, backend, connection, watchStatus, refreshWorkspace, openMaterialTask, activeTab, client, toast, layout, dispatchLayout, openSettings, pluginSnapshot, noteJobs, unbound, workspaceStamp } = useApp()
  const [dismissedJobKey, setDismissedJobKey] = useState<string | null>(null)
  const jobs = useStore(app.store, state => state.media.jobs)
  const materials = useStore(app.store, state => state.media.index)
  const activeMaterial = activeTab === null ? undefined : materials.byPath.get(activeTab)
  const activeJob = activeMaterial === undefined ? undefined : jobs.get(activeMaterial.id)
  const running = [...jobs.values()].find(job => job.phase === 'running' || job.phase === 'queued')
  const recoverable = [...jobs.values()].find(job => job.phase === 'failed' || job.phase === 'interrupted')
  const featuredJob =
    activeJob !== undefined && (activeJob.phase === 'running' || activeJob.phase === 'queued' || activeJob.phase === 'failed' || activeJob.phase === 'interrupted')
      ? activeJob
      : (recoverable ?? running)
  const status = backend?.status ?? 'stopped'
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
