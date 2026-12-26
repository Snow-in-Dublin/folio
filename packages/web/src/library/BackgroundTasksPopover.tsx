import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessQueueItemView } from '../gateway/preprocess.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { stageLabel, summarizeQueue } from '../state/preprocess.ts'
import type { BatchProgressSummary } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { cx } from '../ui/cx.ts'
import { Icon } from '../ui/Icon.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import styles from './BackgroundTasksPopover.module.css'

function controlRequestId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
}

export function BackgroundTasksPopover() {
  useLocale()
  const { app, media, client, connection, workspaceStamp, openFile, toast } = useApp()
  const confirm = useConfirm()
  const tasksOpen = useStore(app.store, s => s.media.tasksOpen)
  const tasksAnchor = useStore(app.store, s => s.media.tasksAnchor)
  const queue = useStore(app.store, s => s.media.queue)
  const hideTopbarTasks = useStore(app.store, s => s.media.hideTopbarTasks)
  const acknowledgedFailedKeys = useStore(app.store, s => s.media.acknowledgedFailedKeys)
  const jobs = useStore(app.store, s => s.media.jobs)
  const materialIndex = useStore(app.store, s => s.media.index)

  const panelRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 16, top: 48 })
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [headerMenu, setHeaderMenu] = useState<{ x: number; y: number } | null>(null)
  const [itemMenu, setItemMenu] = useState<{ x: number; y: number; item: PreprocessQueueItemView } | null>(null)
  const [openSections, setOpenSections] = useState<Record<string, boolean>>({
    waiting: false,
    paused: true,
    attention: true,
    finished: false,
    otherBatches: false,
  })
  const [pausingSince, setPausingSince] = useState<number | null>(null)
  const [pausingSlow, setPausingSlow] = useState(false)

  const summary = useMemo(
    () => summarizeQueue(queue, acknowledgedFailedKeys),
    [queue, acknowledgedFailedKeys],
  )

  const isPausingNow = queue?.mode === 'pausing' || summary.activeItem?.state === 'pausing'
  useEffect(() => {
    if (!tasksOpen) return
    toast.dismiss?.('batch-added:')
    toast.dismiss?.('batch-done:')
    toast.dismiss?.('tasks-hide-topbar')
  }, [tasksOpen, toast])

  useEffect(() => {
    if (!isPausingNow) {
      setPausingSince(null)
      setPausingSlow(false)
      return
    }
    const start = pausingSince ?? Date.now()
    if (pausingSince === null) setPausingSince(start)
    const remaining = Math.max(0, 12_000 - (Date.now() - start))
    const timer = window.setTimeout(() => setPausingSlow(true), remaining)
    return () => window.clearTimeout(timer)
  }, [isPausingNow, pausingSince])

  const restoreTriggerFocus = useCallback(() => {
    const selector =
      tasksAnchor === 'library'
        ? '[data-testid="library-more-btn"]'
        : '[data-testid="titlebar-tasks-btn"]'
    const fallback = '[data-testid="library-more-btn"]'
    const target =
      document.querySelector<HTMLElement>(selector)
      ?? document.querySelector<HTMLElement>(fallback)
    target?.focus()
  }, [tasksAnchor])

  const closeByKeyboard = useCallback(() => {
    media.closeTasksPopover()
    window.requestAnimationFrame(restoreTriggerFocus)
  }, [media, restoreTriggerFocus])

  useLayoutEffect(() => {
    if (!tasksOpen) return
    const updatePosition = () => {
      const vw = window.innerWidth
      const panelWidth = Math.min(388, vw - 16)
      if (vw < 640) {
        setCoords({ left: Math.max(8, Math.round((vw - panelWidth) / 2)), top: 46 })
        return
      }
      if (tasksAnchor === 'library') {
        const anchorEl = document.querySelector<HTMLElement>('[data-testid="library-more-btn"]')
        if (anchorEl !== null) {
          const rect = anchorEl.getBoundingClientRect()
          const left = Math.max(8, Math.min(rect.left, vw - panelWidth - 8))
          const top = Math.max(44, Math.min(rect.bottom + 6, window.innerHeight - 240))
          setCoords({ left, top })
          return
        }
      }
      const titleBtn = document.querySelector<HTMLElement>('[data-testid="titlebar-tasks-btn"]')
      if (titleBtn !== null) {
        const rect = titleBtn.getBoundingClientRect()
        const left = Math.max(8, Math.min(rect.right - panelWidth, vw - panelWidth - 8))
        setCoords({ left, top: Math.max(44, rect.bottom + 6) })
        return
      }
      setCoords({ left: Math.max(8, vw - panelWidth - 12), top: 46 })
    }
    updatePosition()
    window.addEventListener('resize', updatePosition)
    return () => window.removeEventListener('resize', updatePosition)
  }, [tasksOpen, tasksAnchor, hideTopbarTasks])

  useEffect(() => {
    if (!tasksOpen) return
    media.acknowledgeFailures()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (document.querySelector('dialog[open]') !== null) return
      if (headerMenu !== null || itemMenu !== null) return
      event.preventDefault()
      event.stopPropagation()
      closeByKeyboard()
    }
    const onPointerDown = (event: PointerEvent) => {
      if (document.querySelector('dialog[open]') !== null) return
      const target = event.target as HTMLElement | null
      if (target === null) return
      if (panelRef.current?.contains(target)) return
      if (target.closest('[role="menu"]')) return
      if (target.closest('[data-testid="titlebar-tasks-btn"]')) return
      // Outside click respects the user's new focus target (do not steal focus back).
      media.closeTasksPopover()
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [tasksOpen, closeByKeyboard, headerMenu, itemMenu, media])

  if (!tasksOpen) return null

  const controlsDisabled = connection !== 'open' || workspaceStamp === null || busyKey !== null

  const sendControl = async (
    key: string,
    payload: Omit<Parameters<typeof preprocessRequest<'preprocess/queue/control'>>[2], 'workspaceId' | 'workspaceEpoch' | 'backendInstanceId' | 'requestId'>,
    onSuccess?: () => void,
  ): Promise<void> => {
    if (workspaceStamp === null || connection !== 'open' || busyKey !== null) return
    setBusyKey(key)
    try {
      const res = await preprocessRequest(client, 'preprocess/queue/control', {
        ...workspaceStamp,
        requestId: controlRequestId(key),
        ...payload,
      })
      if (!media.isCurrent()) return
      media.setQueue(res.queue, workspaceStamp.backendInstanceId, false)
      onSuccess?.()
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
    } finally {
      setBusyKey(null)
    }
  }

  const toggleSection = (key: string) => {
    setOpenSections(prev => ({ ...prev, [key]: !prev[key] }))
  }

  const hasFinished = summary.finishedItems.length > 0 || summary.failedItems.length > 0

  const headerMenuItems: MenuItem[] = [
    {
      label: hideTopbarTasks ? t('tasks.showTopbar') : t('tasks.hideTopbar'),
      onSelect: () => {
        const nextHidden = !hideTopbarTasks
        media.setHideTopbarTasks(nextHidden)
        if (nextHidden) {
          toast(t('tasks.hideTopbarToast'), 'info', { key: 'tasks-hide-topbar' })
        }
      },
    },
    {
      label: t('tasks.clearFinished'),
      disabled: controlsDisabled || !hasFinished,
      separator: true,
      onSelect: () => {
        void confirm({
          title: t('tasks.clearFinishedConfirmTitle'),
          message: t('tasks.clearFinishedConfirmMessage'),
          confirmLabel: t('tasks.clearFinishedConfirmAction'),
        }).then(choice => {
          if (choice === 'confirm') {
            void sendControl('clear-finished', {
              target: { scope: 'queue' },
              action: 'clear-finished',
            })
          }
        })
      },
    },
  ]

  const duplicateTitles = new Map<string, number>()
  for (const item of queue?.items ?? []) {
    duplicateTitles.set(item.title, (duplicateTitles.get(item.title) ?? 0) + 1)
  }
  const displayName = (item: PreprocessQueueItemView): string =>
    (duplicateTitles.get(item.title) ?? 0) > 1 ? item.path : item.title

  const renderPrimaryHeaderButton = () => {
    if (queue === null || queue.corruptBackupPath !== undefined || queue.unsupportedVersion !== undefined) return null
    if (queue.mode === 'recovery-required') {
      return (
        <Button
          size="sm"
          variant="primary"
          disabled={controlsDisabled}
          busy={busyKey === 'confirm-recovery'}
          data-testid="tasks-confirm-recovery-btn"
          onClick={() =>
            void sendControl('confirm-recovery', {
              target: { scope: 'queue' },
              action: 'confirm-recovery',
            })
          }
        >
          {t('tasks.confirmRecovery')}
        </Button>
      )
    }
    if (queue.mode === 'pausing') {
      return (
        <Button size="sm" variant="secondary" disabled busy>
          {t('tasks.pausingQueue')}
        </Button>
      )
    }
    if (queue.mode === 'paused') {
      return (
        <Button
          size="sm"
          variant="primary"
          disabled={controlsDisabled}
          busy={busyKey === 'resume-queue'}
          data-testid="tasks-resume-queue-btn"
          onClick={() =>
            void sendControl('resume-queue', {
              target: { scope: 'queue' },
              action: 'resume',
            })
          }
        >
          {t('tasks.resumeQueue')}
        </Button>
      )
    }
    if (summary.hasActiveOrPaused) {
      return (
        <Button
          size="sm"
          variant="secondary"
          disabled={controlsDisabled}
          busy={busyKey === 'pause-queue'}
          data-testid="tasks-pause-queue-btn"
          onClick={() =>
            void sendControl('pause-queue', {
              target: { scope: 'queue' },
              action: 'pause',
              reason: 'user',
            })
          }
        >
          {t('tasks.pauseQueue')}
        </Button>
      )
    }
    return null
  }

  const handleCancelBatchRemaining = async (batchSummary: BatchProgressSummary) => {
    if (batchSummary.remaining <= 0) return
    const choice = await confirm({
      title: t('tasks.cancelRemainingTitle'),
      message: t('tasks.cancelRemainingMessage', { n: batchSummary.remaining }),
      confirmLabel: t('tasks.cancelRemainingConfirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    await sendControl(`cancel-batch-${batchSummary.batch.id}`, {
      target: { scope: 'batch', batchId: batchSummary.batch.id },
      action: 'cancel',
    })
  }

  const headline = summary.headlineBatch
  const headlinePct = headline !== undefined && headline.total > 0
    ? Math.round((headline.finished / headline.total) * 100)
    : 0
  const headlineOther = (headline?.skipped ?? 0) + (headline?.cancelled ?? 0)
  const otherBatches = summary.batchSummaries.filter(b => b.batch.id !== headline?.batch.id)

  const activeLiveJob = summary.activeItem !== undefined ? jobs.get(summary.activeItem.materialId) : undefined
  const activeStage = activeLiveJob?.stage ?? summary.activeItem?.stage
  const activeStageProg =
    activeLiveJob?.stages.find(s => s.stage === activeStage)?.progress
    ?? summary.activeItem?.stageProgress

  const activeSubLine = (() => {
    const item = summary.activeItem
    if (item === undefined) return ''
    if (item.state === 'pausing') {
      return item.waitingForInFlightRequest ? t('tasks.pausingRequestHint') : t('tasks.pausingHint')
    }
    if (activeStage === undefined) return t('preprocess.phase.queued')
    if (activeStageProg !== undefined && activeStageProg.total > 0) {
      return t('tasks.stageProgress', {
        stage: stageLabel(activeStage),
        done: activeStageProg.done,
        total: activeStageProg.total,
      })
    }
    return stageLabel(activeStage)
  })()

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-labelledby={titleId}
      className={styles['popover']}
      style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
      data-testid="background-tasks-popover"
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          {t('tasks.title')}
        </h2>
        <div className={styles['headerActions']}>
          {renderPrimaryHeaderButton()}
          <IconButton
            label={t('tasks.moreMenu')}
            aria-haspopup="menu"
            data-testid="tasks-more-btn"
            icon={<Icon name="more" size="sm" />}
            onClick={e => {
              const rect = e.currentTarget.getBoundingClientRect()
              setHeaderMenu({ x: rect.right - 160, y: rect.bottom + 4 })
            }}
          />
          <IconButton
            label={t('tasks.close')}
            data-testid="tasks-close-btn"
            icon={<Icon name="close" size="sm" />}
            onClick={e => {
              if (e.detail === 0) closeByKeyboard()
              else media.closeTasksPopover()
            }}
          />
        </div>
      </header>

      <div className={styles['scroll']}>
        {connection !== 'open' && (
          <div className={cx(styles['banner'], styles['bannerWarning'])} role="status">
            <p className={styles['bannerTitle']}>{t('tasks.disconnectedNotice')}</p>
          </div>
        )}

        {queue?.unsupportedVersion !== undefined && (
          <div className={cx(styles['banner'], styles['bannerDanger'])} role="alert" data-testid="tasks-unsupported-version-banner">
            <p className={styles['bannerTitle']}>
              {t('tasks.unsupportedVersionNotice', {
                found: queue.unsupportedVersion.found,
                supported: queue.unsupportedVersion.supported,
              })}
            </p>
          </div>
        )}

        {queue?.corruptBackupPath !== undefined && (
          <div className={cx(styles['banner'], styles['bannerDanger'])} role="alert" data-testid="tasks-corrupt-banner">
            <p className={styles['bannerTitle']}>
              {t('tasks.corruptNotice', { detail: queue.pauseDetail ?? queue.corruptBackupPath })}
            </p>
            <div className={styles['bannerActions']}>
              <Button
                size="sm"
                variant="secondary"
                disabled={controlsDisabled}
                onClick={() =>
                  void sendControl('dismiss-corrupt', {
                    target: { scope: 'queue' },
                    action: 'dismiss-corrupt',
                    expectedRevision: queue.revision,
                  })
                }
              >
                {t('tasks.corruptReset')}
              </Button>
            </div>
          </div>
        )}

        {queue?.persistenceError !== undefined && (
          <div className={cx(styles['banner'], styles['bannerDanger'])} role="alert" data-testid="tasks-persist-error-banner">
            <p className={styles['bannerTitle']}>
              {t('tasks.persistErrorNotice', { detail: queue.persistenceError })}
            </p>
          </div>
        )}

        {queue?.mode === 'recovery-required' && (
          <div className={cx(styles['banner'], styles['bannerWarning'])} role="status" data-testid="tasks-recovery-banner">
            <p className={styles['bannerTitle']}>
              {t('tasks.recoveryBanner', { n: summary.totalRemaining })}
            </p>
            <p className={styles['bannerText']}>{t('tasks.recoveryHint')}</p>
          </div>
        )}

        {queue?.mode === 'paused' && queue.corruptBackupPath === undefined && queue.unsupportedVersion === undefined && (
          <div className={cx(styles['banner'], styles['bannerNeutral'])} role="status" data-testid="tasks-paused-banner">
            <p className={styles['bannerTitle']}>{t('tasks.pausedBanner')}</p>
            {queue.pauseDetail !== undefined && (
              <p className={styles['bannerText']}>{queue.pauseDetail}</p>
            )}
          </div>
        )}

        {summary.batchSummaries.length > 1 && (
          <div className={cx(styles['banner'], styles['bannerNeutral'])}>
            <p className={styles['bannerText']}>{t('tasks.multiBatchScopeHint')}</p>
          </div>
        )}

        {headline === undefined ? (
          <p className={styles['empty']} data-testid="tasks-empty">
            {t('tasks.empty')}
          </p>
        ) : (
          <div className={styles['batchCard']}>
            <div className={styles['batchTop']}>
              <span className={styles['batchHeading']} data-testid="tasks-headline-progress">
                {t('tasks.batchProgressLine', {
                  title: headline.batch.title,
                  finished: headline.finished,
                  total: headline.total,
                })}
              </span>
              <span className={styles['batchCounts']}>
                {headlineOther > 0
                  ? t('tasks.batchCountsWithExtra', {
                      succeeded: headline.succeeded,
                      failed: headline.failed,
                      other: headlineOther,
                    })
                  : t('tasks.batchCounts', {
                      succeeded: headline.succeeded,
                      failed: headline.failed,
                    })}
              </span>
            </div>
            <div
              className={styles['progressTrack']}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={headline.total}
              aria-valuenow={headline.finished}
              aria-label={t('tasks.batchProgressLine', {
                title: headline.batch.title,
                finished: headline.finished,
                total: headline.total,
              })}
            >
              <span className={styles['progressFill']} style={{ width: `${headlinePct}%` }} />
            </div>
          </div>
        )}

        {summary.activeItem !== undefined && (
          <section className={styles['section']} aria-label={t('tasks.sectionRunning')}>
            <span className={styles['sectionLabel']}>{t('tasks.sectionRunning')}</span>
            <div className={styles['activeCard']} data-testid="tasks-active-item">
              <div className={styles['itemRow']}>
                <div className={styles['itemMain']}>
                  <span className={styles['itemTitle']} title={summary.activeItem.path}>
                    {displayName(summary.activeItem)}
                  </span>
                  <span
                    className={cx(
                      styles['itemSub'],
                      summary.activeItem.state === 'pausing' && styles['itemSubWarning'],
                    )}
                    data-testid="tasks-active-sub"
                  >
                    {activeSubLine}
                  </span>
                </div>
                <div className={styles['itemActions']}>
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={controlsDisabled || summary.activeItem.state === 'pausing'}
                    data-testid="tasks-pause-active-btn"
                    onClick={() =>
                      void sendControl(`pause-item-${summary.activeItem!.id}`, {
                        target: {
                          scope: 'item',
                          itemId: summary.activeItem!.id,
                          expectedAttempt: summary.activeItem!.attempt,
                        },
                        action: 'pause',
                      })
                    }
                  >
                    {summary.activeItem.state === 'pausing' ? t('tasks.pausingQueue') : t('tasks.pauseItem')}
                  </Button>
                  <IconButton
                    label={t('tasks.itemMoreActions', { title: summary.activeItem.title })}
                    aria-haspopup="menu"
                    icon={<Icon name="more" size="xs" />}
                    onClick={e => {
                      const rect = e.currentTarget.getBoundingClientRect()
                      setItemMenu({ x: rect.right - 120, y: rect.bottom + 4, item: summary.activeItem! })
                    }}
                  />
                </div>
              </div>
              {pausingSlow && summary.activeItem.state === 'pausing' && (
                <div className={styles['bannerActions']}>
                  <Button
                    size="sm"
                    variant="danger"
                    disabled={controlsDisabled}
                    onClick={() =>
                      void sendControl(`cancel-stuck-${summary.activeItem!.id}`, {
                        target: { scope: 'item', itemId: summary.activeItem!.id },
                        action: 'cancel',
                      })
                    }
                  >
                    {t('tasks.forceCancelStuck')}
                  </Button>
                </div>
              )}
            </div>
          </section>
        )}

        {summary.needsConfirmItems.length > 0 && (
          <section className={styles['section']} aria-label={t('tasks.sectionNeedsConfirm', { n: summary.needsConfirmItems.length })}>
            <span className={styles['sectionLabel']}>
              {t('tasks.sectionNeedsConfirm', { n: summary.needsConfirmItems.length })}
            </span>
            <ul className={styles['itemList']}>
              {summary.needsConfirmItems.map(item => {
                const kind = item.confirmationKind
                const isTranscriptConflict =
                  kind === 'transcript_conflict' || kind === 'legacy_migration_authorization'
                const isReadRetry = kind === 'read_error' || kind === 'checkpoint_unreadable'
                const isArchiveRetry = kind === 'checkpoint_archive_failed'
                const isAsrRerun =
                  kind === 'asr_config_changed'
                  || kind === 'checkpoint_corrupt'
                  || kind === 'checkpoint_missing'
                const primaryLabel = isTranscriptConflict
                  ? t('tasks.confirmOverwriteTranscript')
                  : isReadRetry
                    ? t('tasks.retryRead')
                    : isArchiveRetry
                      ? t('tasks.retryArchive')
                      : isAsrRerun
                        ? t('tasks.reRunAsr')
                        : t('tasks.confirmItem')
                const secondaryLabel = isTranscriptConflict
                  ? t('tasks.keepCurrentTranscript')
                  : isAsrRerun || isArchiveRetry
                    ? t('tasks.keepOriginalResult')
                    : t('tasks.cancelItem')
                const cancelReason = isTranscriptConflict
                  ? ('keep_transcript' as const)
                  : isAsrRerun || isArchiveRetry
                    ? ('keep_original' as const)
                    : undefined
                return (
                  <li key={item.id} className={styles['itemRow']} data-testid={`tasks-item-${item.materialId}`}>
                    <div className={styles['itemMain']}>
                      <span className={styles['itemTitle']} title={item.path}>
                        {displayName(item)}
                      </span>
                      {item.confirmationReason !== undefined && (
                        <span className={cx(styles['itemSub'], styles['itemSubWarning'])}>
                          {item.confirmationReason}
                        </span>
                      )}
                    </div>
                    <div className={styles['itemActions']}>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(`confirm-item-${item.id}`, {
                            target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                            action: 'confirm-item',
                            ...(kind !== undefined || item.confirmationTarget !== undefined
                              ? {
                                  confirmationContext: {
                                    ...(kind === undefined ? {} : { kind }),
                                    ...(item.confirmationTarget?.transcriptRevision === undefined
                                      ? {}
                                      : { transcriptRevision: item.confirmationTarget.transcriptRevision }),
                                    ...(item.confirmationTarget?.asrConfigSignature === undefined
                                      ? {}
                                      : { asrConfigSignature: item.confirmationTarget.asrConfigSignature }),
                                  },
                                }
                              : {}),
                          })
                        }
                      >
                        {primaryLabel}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(`cancel-item-${item.id}`, {
                            target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                            action: 'cancel',
                            ...(cancelReason === undefined ? {} : { reason: cancelReason }),
                          })
                        }
                      >
                        {secondaryLabel}
                      </Button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        )}

        {summary.queuedItems.length > 0 && (
          <section className={styles['section']}>
            <div className={styles['sectionHead']}>
              <button
                type="button"
                className={styles['sectionToggle']}
                aria-expanded={openSections['waiting']}
                data-testid="tasks-section-waiting"
                onClick={() => toggleSection('waiting')}
              >
                <Icon name={openSections['waiting'] ? 'chevron-down' : 'chevron-right'} size="xs" />
                <span>{t('tasks.sectionWaiting', { n: summary.queuedItems.length })}</span>
              </button>
            </div>
            {openSections['waiting'] && (
              <ul className={styles['itemList']}>
                {summary.queuedItems.map(item => (
                  <li key={item.id} className={styles['itemRow']} data-testid={`tasks-item-${item.materialId}`}>
                    <div className={styles['itemMain']}>
                      <span className={styles['itemTitle']} title={item.path}>
                        {displayName(item)}
                      </span>
                    </div>
                    <div className={styles['itemActions']}>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(`pause-item-${item.id}`, {
                            target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                            action: 'pause',
                          })
                        }
                      >
                        {t('tasks.pauseItem')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(`cancel-item-${item.id}`, {
                            target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                            action: 'cancel',
                          })
                        }
                      >
                        {t('tasks.cancelItem')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {summary.pausedItems.length > 0 && (
          <section className={styles['section']}>
            <div className={styles['sectionHead']}>
              <button
                type="button"
                className={styles['sectionToggle']}
                aria-expanded={openSections['paused']}
                data-testid="tasks-section-paused"
                onClick={() => toggleSection('paused')}
              >
                <Icon name={openSections['paused'] ? 'chevron-down' : 'chevron-right'} size="xs" />
                <span>{t('tasks.sectionPaused', { n: summary.pausedItems.length })}</span>
              </button>
            </div>
            {openSections['paused'] && (
              <ul className={styles['itemList']}>
                {summary.pausedItems.map(item => (
                  <li key={item.id} className={styles['itemRow']} data-testid={`tasks-item-${item.materialId}`}>
                    <div className={styles['itemMain']}>
                      <span className={styles['itemTitle']} title={item.path}>
                        {displayName(item)}
                      </span>
                      {item.stage !== undefined && (
                        <span className={styles['itemSub']}>{stageLabel(item.stage)}</span>
                      )}
                    </div>
                    <div className={styles['itemActions']}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(
                            `resume-item-${item.id}`,
                            {
                              target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                              action: 'resume',
                            },
                            () => {
                              if (queue?.mode === 'paused' || queue?.mode === 'recovery-required') {
                                toast(t('tasks.itemResumedWhilePaused'), 'info')
                              }
                            },
                          )
                        }
                      >
                        {t('tasks.resumeItem')}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={controlsDisabled}
                        onClick={() =>
                          void sendControl(`cancel-item-${item.id}`, {
                            target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                            action: 'cancel',
                          })
                        }
                      >
                        {t('tasks.cancelItem')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {(summary.failedItems.length > 0 || summary.interruptedItems.filter(i => !i.needsConfirmation).length > 0) && (() => {
          const attentionItems = [
            ...summary.failedItems,
            ...summary.interruptedItems.filter(i => !i.needsConfirmation),
          ]
          return (
            <section className={styles['section']}>
              <div className={styles['sectionHead']}>
                <button
                  type="button"
                  className={styles['sectionToggle']}
                  aria-expanded={openSections['attention']}
                  data-testid="tasks-section-attention"
                  onClick={() => toggleSection('attention')}
                >
                  <Icon name={openSections['attention'] ? 'chevron-down' : 'chevron-right'} size="xs" />
                  <span>{t('tasks.sectionAttention', { n: attentionItems.length })}</span>
                </button>
                {headline !== undefined && headline.failed > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={controlsDisabled}
                    data-testid="tasks-retry-failed-batch-btn"
                    onClick={() =>
                      void sendControl(`retry-batch-${headline.batch.id}`, {
                        target: { scope: 'batch', batchId: headline.batch.id },
                        action: 'retry-failed',
                      })
                    }
                  >
                    {t('tasks.retryFailedBatch')}
                  </Button>
                )}
              </div>
              {openSections['attention'] && (
                <ul className={styles['itemList']}>
                  {attentionItems.map(item => (
                    <li key={item.id} className={styles['itemRow']} data-testid={`tasks-item-${item.materialId}`}>
                      <div className={styles['itemMain']}>
                        <span className={styles['itemTitle']} title={item.path}>
                          {displayName(item)}
                        </span>
                        <span className={cx(styles['itemSub'], item.state === 'failed' && styles['itemSubDanger'])}>
                          {item.error ?? t(`tasks.state.${item.state}` as MessageKey)}
                        </span>
                      </div>
                      <div className={styles['itemActions']}>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={controlsDisabled}
                          onClick={() =>
                            void sendControl(`retry-item-${item.id}`, {
                              target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                              action: 'retry-failed',
                            })
                          }
                        >
                          {t('tasks.retryItem')}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={controlsDisabled}
                          onClick={() =>
                            void sendControl(`cancel-item-${item.id}`, {
                              target: { scope: 'item', itemId: item.id, expectedAttempt: item.attempt },
                              action: 'cancel',
                            })
                          }
                        >
                          {t('tasks.cancelItem')}
                        </Button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )
        })()}

        {summary.finishedItems.length > 0 && (
          <section className={styles['section']}>
            <div className={styles['sectionHead']}>
              <button
                type="button"
                className={styles['sectionToggle']}
                aria-expanded={openSections['finished']}
                data-testid="tasks-section-finished"
                onClick={() => toggleSection('finished')}
              >
                <Icon name={openSections['finished'] ? 'chevron-down' : 'chevron-right'} size="xs" />
                <span>{t('tasks.sectionFinished', { n: summary.finishedItems.length })}</span>
              </button>
            </div>
            {openSections['finished'] && (
              <ul className={styles['itemList']}>
                {summary.finishedItems.map(item => {
                  const row = materialIndex.byId.get(item.materialId)
                  const stateText =
                    item.skipReason ?? t(`tasks.state.${item.state}` as MessageKey)
                  return (
                    <li key={item.id} className={styles['itemRow']}>
                      <div className={styles['itemMain']}>
                        {row !== undefined ? (
                          <button
                            type="button"
                            className={styles['itemLink']}
                            aria-label={t('tasks.openVideo', { title: item.title })}
                            title={item.path}
                            onClick={() => openFile(row.path)}
                          >
                            {displayName(item)}
                          </button>
                        ) : (
                          <span className={styles['itemTitle']} title={item.path}>
                            {displayName(item)}
                          </span>
                        )}
                        <span className={styles['itemSub']}>{stateText}</span>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}

        {otherBatches.length > 0 && (
          <section className={styles['section']}>
            <button
              type="button"
              className={styles['sectionToggle']}
              aria-expanded={openSections['otherBatches']}
              onClick={() => toggleSection('otherBatches')}
            >
              <Icon name={openSections['otherBatches'] ? 'chevron-down' : 'chevron-right'} size="xs" />
              <span>{t('tasks.otherBatches', { n: otherBatches.length })}</span>
            </button>
            {openSections['otherBatches'] && (
              <ul className={styles['itemList']}>
                {otherBatches.map(b => (
                  <li key={b.batch.id} className={styles['otherBatchItem']}>
                    <div className={styles['batchTop']}>
                      <span className={styles['batchHeading']}>
                        {t('tasks.batchProgressLine', {
                          title: b.batch.title,
                          finished: b.finished,
                          total: b.total,
                        })}
                      </span>
                      {b.remaining > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={controlsDisabled}
                          onClick={() => void handleCancelBatchRemaining(b)}
                        >
                          {t('tasks.cancelRemaining')}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {headline !== undefined && headline.remaining > 0 && (
          <div className={styles['batchFooter']}>
            <Button
              size="sm"
              variant="ghost"
              disabled={controlsDisabled}
              data-testid="tasks-cancel-remaining-btn"
              onClick={() => void handleCancelBatchRemaining(headline)}
            >
              {t('tasks.cancelRemaining')}
            </Button>
          </div>
        )}
      </div>

      {headerMenu !== null && (
        <ContextMenu
          x={headerMenu.x}
          y={headerMenu.y}
          label={t('tasks.moreMenu')}
          items={headerMenuItems}
          onClose={() => setHeaderMenu(null)}
        />
      )}

      {itemMenu !== null && (
        <ContextMenu
          x={itemMenu.x}
          y={itemMenu.y}
          label={t('tasks.itemMoreActions', { title: itemMenu.item.title })}
          items={[
            {
              label: t('tasks.cancelItem'),
              danger: true,
              disabled: controlsDisabled,
              onSelect: () => {
                const target = itemMenu.item
                void sendControl(`cancel-active-${target.id}`, {
                  target: { scope: 'item', itemId: target.id },
                  action: 'cancel',
                })
              },
            },
          ]}
          onClose={() => setItemMenu(null)}
        />
      )}
    </div>,
    document.body,
  )
}
