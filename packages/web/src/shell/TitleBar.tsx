import { useMemo } from 'react'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import type { BackendState } from '../gateway/types.ts'
import { getLocale, t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { summarizeQueue } from '../state/preprocess.ts'
import { Icon } from '../ui/Icon.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import styles from './TitleBar.module.css'

const STATE_KEYS: Record<BackendState['status'], MessageKey> = {
  running: 'backend.state.running',
  starting: 'backend.state.starting',
  stopped: 'backend.state.stopped',
  crashed: 'backend.state.crashed',
  untrusted: 'backend.state.untrusted',
}

const SHORT_STATE_KEYS: Record<BackendState['status'], MessageKey> = {
  running: 'titlebar.backend.short.running',
  starting: 'titlebar.backend.short.starting',
  stopped: 'titlebar.backend.short.stopped',
  crashed: 'titlebar.backend.short.crashed',
  untrusted: 'titlebar.backend.short.untrusted',
}

export function TitleBar({ compact: _compact }: { compact: boolean }) {
  const {
    app,
    media,
    workspaceName,
    backend,
    layout,
    dispatchLayout,
    openSettings,
    shellView,
    setShellView,
    unbound,
  } = useApp()
  const queue = useStore(app.store, s => s.media.queue)
  const hideTopbarTasks = useStore(app.store, s => s.media.hideTopbarTasks)
  const acknowledgedFailedKeys = useStore(app.store, s => s.media.acknowledgedFailedKeys)
  const tasksOpen = useStore(app.store, s => s.media.tasksOpen)
  const summary = useMemo(
    () => summarizeQueue(queue, acknowledgedFailedKeys),
    [queue, acknowledgedFailedKeys],
  )
  const showTasksEntry = !unbound && !hideTopbarTasks && summary.shouldShowTopbarEntry
  const tasksTone: 'active' | 'warning' | 'danger' =
    queue?.corruptBackupPath !== undefined
    || queue?.unsupportedVersion !== undefined
    || queue?.persistenceError !== undefined
    || summary.unreadFailedCount > 0
      ? 'danger'
      : queue?.mode === 'paused'
        || queue?.mode === 'pausing'
        || queue?.mode === 'recovery-required'
        || summary.needsConfirmItems.length > 0
        ? 'warning'
        : 'active'
  const tasksLabel = (() => {
    if (
      queue?.mode === 'recovery-required'
      || summary.needsConfirmItems.length > 0
      || queue?.corruptBackupPath !== undefined
      || queue?.unsupportedVersion !== undefined
      || queue?.persistenceError !== undefined
    ) {
      return t('tasks.topbarAriaRecovery', {
        n: Math.max(summary.interruptedItems.length + summary.needsConfirmItems.length, summary.totalRemaining, 1),
      })
    }
    if (summary.hasActiveOrPaused) {
      const finished = summary.headlineBatch?.finished ?? (summary.finishedItems.length + summary.failedItems.length)
      const total = summary.headlineBatch?.total ?? (finished + summary.totalRemaining)
      const failed = summary.headlineBatch?.failed ?? summary.failedItems.length
      if (queue?.mode === 'paused' || queue?.mode === 'pausing') {
        return t('tasks.topbarAriaPaused', { finished, total })
      }
      if (failed > 0) {
        return t('tasks.topbarAriaActiveWithFail', { finished, total, failed })
      }
      return t('tasks.topbarAriaActive', { finished, total })
    }
    return t('tasks.topbarAriaAttention', { n: Math.max(summary.unreadFailedCount, summary.failedItems.length) })
  })()
  const status = backend?.status ?? 'stopped'

  const isEn = getLocale() === 'en-US'
  const pillLabel = t(STATE_KEYS[status])
  const pillTooltip =
    backend?.error !== undefined && backend.error !== ''
      ? `${pillLabel} · ${backend.error}`
      : isEn
        ? `${pillLabel} (${t('titlebar.backend.open')})`
        : `${pillLabel}（${t('titlebar.backend.open')}）`

  return (
    <header className={styles['bar']}>
      <div className={styles['left']}>
        {shellView !== 'start' && (
          <IconButton
            label={layout.sideOpen ? t('shell.toggleSideCollapse') : t('shell.toggleSideExpand')}
            aria-pressed={layout.sideOpen}
            active={layout.sideOpen}
            icon={<Icon name="sidebar" size="sm" />}
            onClick={() => dispatchLayout({ type: 'toggleSide' })}
          />
        )}
        <button
          type="button"
          className={styles['homeBrand']}
          aria-label={t('shell.openStart')}
          onClick={() => setShellView(shellView === 'start' && !unbound ? 'workbench' : 'start')}
        >
          <Icon name="ai" size="md" className={styles['logo']} />
          <span className={styles['appName']}>{t('app.name')}</span>
        </button>
        {workspaceName !== null && (
          <>
            <span className={styles['dot']} aria-hidden>
              ·
            </span>
            <span className={styles['workspace']} title={workspaceName}>
              {workspaceName}
            </span>
          </>
        )}
      </div>

      <div className={styles['right']}>
        {/* Progressive disclosure: silent when unbound or backend is healthy */}
        {!unbound && status !== 'running' && (
          <button
            type="button"
            className={styles['pill']}
            data-status={status}
            onClick={openSettings}
            title={pillTooltip}
            aria-label={isEn ? `${pillLabel}, ${t('titlebar.backend.open')}` : `${pillLabel}，${t('titlebar.backend.open')}`}
          >
            <span className={styles['statusDot']} aria-hidden />
            <span className={styles['pillText']}>{pillLabel}</span>
            <span className={styles['pillTextShort']}>{t(SHORT_STATE_KEYS[status])}</span>
          </button>
        )}
        {showTasksEntry && (
          <div className={styles['tasksWrap']}>
            <IconButton
              data-testid="titlebar-tasks-btn"
              label={tasksLabel}
              aria-expanded={tasksOpen}
              aria-haspopup="dialog"
              active={tasksOpen}
              icon={<Icon name="checklist" size="sm" />}
              onClick={() => media.toggleTasksPopover('titlebar')}
            />
            <span className={styles['tasksDot']} data-tone={tasksTone} aria-hidden />
          </div>
        )}
        <IconButton
          label={t('titlebar.toggleAgent')}
          aria-pressed={layout.agentOpen}
          active={layout.agentOpen}
          icon={<Icon name="ai" size="sm" />}
          onClick={() => dispatchLayout({ type: 'toggleAgent' })}
        />
      </div>
    </header>
  )
}
