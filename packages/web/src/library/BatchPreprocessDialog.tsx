import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessBatchReceiptItem, PreprocessPreset } from '../gateway/preprocess.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import type { MaterialRow } from '../state/materials.ts'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { Icon } from '../ui/Icon.tsx'
import { Select } from '../ui/Select.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import styles from './BatchPreprocessDialog.module.css'

export interface BatchPreprocessDialogProps {
  selectedMaterials: readonly MaterialRow[]
  jobs: ReadonlyMap<string, PreprocessStatus>
  presets: readonly PreprocessPreset[]
  onSubmittedAll(): void
  onClose(): void
}

function makeRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `batch-${crypto.randomUUID()}`
  }
  return `batch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

interface FrozenSubmission {
  requestId: string
  stamp: WorkspaceStamp
  materialIds: string[]
  presetId: string | undefined
  correctSubtitles: boolean
  title: string
}

export function BatchPreprocessDialog({
  selectedMaterials,
  jobs,
  presets,
  onSubmittedAll,
  onClose,
}: BatchPreprocessDialogProps) {
  useLocale()
  const { client, connection, media, workspaceName, workspaceStamp, toast } = useApp()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useModalFocusRestore(true)

  const orderedMaterials = useMemo(
    () => [...selectedMaterials].sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN', { numeric: true })),
    [selectedMaterials],
  )
  const orderedIds = useMemo(() => orderedMaterials.map(m => m.id), [orderedMaterials])
  const byId = useMemo(() => new Map(orderedMaterials.map(m => [m.id, m])), [orderedMaterials])

  const defaultPreset = presets.find(p => p.isDefault) ?? presets[0]
  const [presetId, setPresetId] = useState<string | undefined>(() => defaultPreset?.id)
  const [correctSubtitles, setCorrectSubtitles] = useState(false)
  const [showList, setShowList] = useState(false)
  const [preflightLoading, setPreflightLoading] = useState(false)
  const [preflightError, setPreflightError] = useState<string | undefined>()
  const [preflightReceipts, setPreflightReceipts] = useState<PreprocessBatchReceiptItem[] | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [checkingLostResponse, setCheckingLostResponse] = useState(false)
  const [frozenSubmission, setFrozenSubmission] = useState<FrozenSubmission | null>(null)
  const [finalReceipt, setFinalReceipt] = useState<{
    acceptedCount: number
    skippedCount: number
    rejectedCount: number
    receipts: PreprocessBatchReceiptItem[]
  } | null>(null)
  const [submitError, setSubmitError] = useState<string | undefined>()

  const preflightSeq = useRef(0)

  useEffect(() => {
    if (presetId !== undefined && presets.some(p => p.id === presetId)) return
    setPresetId((presets.find(p => p.isDefault) ?? presets[0])?.id)
  }, [presets, presetId])

  useEffect(() => {
    const el = dialogRef.current
    if (el === null) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const runPreflight = useCallback(async () => {
    if (connection !== 'open' || workspaceStamp === null || orderedIds.length === 0) return
    const seq = ++preflightSeq.current
    setPreflightLoading(true)
    setPreflightError(undefined)
    try {
      const result = await preprocessRequest(client, 'preprocess/batch/create', {
        ...workspaceStamp,
        requestId: `dry-${Date.now()}-${seq}`,
        materialIds: orderedIds,
        ...(presetId === undefined ? {} : { presetId }),
        correctSubtitles,
        mode: 'continue',
        dryRun: true,
      })
      if (seq !== preflightSeq.current) return
      setPreflightReceipts(result.receipts)
    } catch (error) {
      if (seq !== preflightSeq.current) return
      setPreflightError(describeError(error))
    } finally {
      if (seq === preflightSeq.current) setPreflightLoading(false)
    }
  }, [client, connection, correctSubtitles, orderedIds, presetId, workspaceStamp])

  useEffect(() => {
    if (finalReceipt !== null || frozenSubmission !== null) return
    void runPreflight()
  }, [runPreflight, finalReceipt, frozenSubmission])

  const activeReceipts = useMemo(
    () => finalReceipt?.receipts ?? preflightReceipts ?? [],
    [finalReceipt, preflightReceipts],
  )

  const breakdown = useMemo(() => {
    let accepted = 0
    let freshNew = 0
    let resumable = 0
    let alreadyDone = 0
    let alreadyInQueue = 0
    let rejected = 0
    for (const r of activeReceipts) {
      if (r.disposition === 'accepted') {
        accepted += 1
        const phase = jobs.get(r.materialId)?.phase
        if (phase === 'failed' || phase === 'interrupted' || phase === 'cancelled' || phase === 'paused') {
          resumable += 1
        } else {
          freshNew += 1
        }
      } else if (r.disposition === 'skipped') {
        if (r.reasonCode === 'already_in_queue') alreadyInQueue += 1
        else alreadyDone += 1
      } else {
        rejected += 1
      }
    }
    return { accepted, freshNew, resumable, alreadyDone, alreadyInQueue, rejected }
  }, [activeReceipts, jobs])

  const rejectedReceipts = useMemo(
    () => activeReceipts.filter(r => r.disposition === 'rejected'),
    [activeReceipts],
  )

  const breakdownParts = [
    ...(breakdown.freshNew > 0 ? [t('batch.breakdownNew', { n: breakdown.freshNew })] : []),
    ...(breakdown.resumable > 0 ? [t('batch.breakdownResumable', { n: breakdown.resumable })] : []),
    ...(breakdown.alreadyDone > 0 ? [t('batch.breakdownSkippedDone', { n: breakdown.alreadyDone })] : []),
    ...(breakdown.alreadyInQueue > 0 ? [t('batch.breakdownInQueue', { n: breakdown.alreadyInQueue })] : []),
    ...(breakdown.rejected > 0 ? [t('batch.breakdownRejected', { n: breakdown.rejected })] : []),
  ]

  const executeSubmission = async (submission: FrozenSubmission): Promise<void> => {
    if (submitting) return
    setSubmitting(true)
    setSubmitError(undefined)
    setCheckingLostResponse(false)
    try {
      const result = await preprocessRequest(client, 'preprocess/batch/create', {
        ...submission.stamp,
        requestId: submission.requestId,
        title: submission.title,
        source: 'batch',
        materialIds: submission.materialIds,
        ...(submission.presetId === undefined ? {} : { presetId: submission.presetId }),
        correctSubtitles: submission.correctSubtitles,
        mode: 'continue',
      })
      if (!media.isCurrent()) return
      media.setQueue(result.queue, submission.stamp.backendInstanceId, false)
      setFrozenSubmission(null)
      if (result.rejectedCount === 0 && result.acceptedCount > 0) {
        const queuedWhilePaused = result.queue.mode === 'paused' || result.queue.mode === 'recovery-required'
        toast(
          t(queuedWhilePaused ? 'batch.toastAddedPaused' : 'batch.toastAdded', { n: result.acceptedCount }),
          queuedWhilePaused ? 'info' : 'success',
          {
            key: `batch-added:${result.batchId ?? submission.requestId}`,
            action: {
              label: t('batch.toastViewTasks'),
              run: () => media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar'),
            },
          },
        )
        onSubmittedAll()
        return
      }
      setFinalReceipt({
        acceptedCount: result.acceptedCount,
        skippedCount: result.skippedCount,
        rejectedCount: result.rejectedCount,
        receipts: result.receipts,
      })
    } catch (error) {
      if (!media.isCurrent()) return
      if (error instanceof GatewayRequestError && error.code === 'disconnected') {
        setCheckingLostResponse(true)
        setSubmitError(undefined)
        return
      }
      setSubmitError(describeError(error))
      setFrozenSubmission(null)
    } finally {
      setSubmitting(false)
    }
  }

  // When connection recovers after a lost response, verify authoritative server state using the SAME requestId!
  useEffect(() => {
    if (!checkingLostResponse || connection !== 'open' || frozenSubmission === null) return
    let cancelled = false
    void preprocessRequest(client, 'preprocess/queue/status', {}).then(
      res => {
        if (cancelled || !media.isCurrent()) return
        media.setQueue(res.queue, res.backendInstanceId, true)
        const existing = res.queue.batches.find(b => b.requestId === frozenSubmission.requestId)
        if (existing !== undefined) {
          setCheckingLostResponse(false)
          setFrozenSubmission(null)
          if (existing.rejectedCount === 0 && existing.acceptedCount > 0) {
            const queuedWhilePaused = res.queue.mode === 'paused' || res.queue.mode === 'recovery-required'
            toast(
              t(queuedWhilePaused ? 'batch.toastAddedPaused' : 'batch.toastAdded', { n: existing.acceptedCount }),
              queuedWhilePaused ? 'info' : 'success',
              {
                key: `batch-added:${existing.id}`,
                action: {
                  label: t('batch.toastViewTasks'),
                  run: () => media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar'),
                },
              },
            )
            onSubmittedAll()
          } else {
            setFinalReceipt({
              acceptedCount: existing.acceptedCount,
              skippedCount: existing.skippedCount,
              rejectedCount: existing.rejectedCount,
              receipts: existing.receipts,
            })
          }
          return
        }
        // If batch finished and was cleared during disconnect, replaying the SAME requestId hits server createReceipts safely.
        void preprocessRequest(client, 'preprocess/batch/create', {
          ...frozenSubmission.stamp,
          requestId: frozenSubmission.requestId,
          title: frozenSubmission.title,
          source: 'batch',
          materialIds: frozenSubmission.materialIds,
          ...(frozenSubmission.presetId === undefined ? {} : { presetId: frozenSubmission.presetId }),
          correctSubtitles: frozenSubmission.correctSubtitles,
        }).then(
          replayed => {
            if (cancelled || !media.isCurrent()) return
            media.setQueue(replayed.queue, frozenSubmission.stamp.backendInstanceId, false)
            setCheckingLostResponse(false)
            setFrozenSubmission(null)
            if (replayed.rejectedCount === 0 && replayed.acceptedCount > 0) {
              const queuedWhilePaused = replayed.queue.mode === 'paused' || replayed.queue.mode === 'recovery-required'
              toast(
                t(queuedWhilePaused ? 'batch.toastAddedPaused' : 'batch.toastAdded', { n: replayed.acceptedCount }),
                queuedWhilePaused ? 'info' : 'success',
                {
                  key: `batch-added:${replayed.batchId ?? frozenSubmission.requestId}`,
                  action: {
                    label: t('batch.toastViewTasks'),
                    run: () => media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar'),
                  },
                },
              )
              onSubmittedAll()
            } else {
              setFinalReceipt({
                acceptedCount: replayed.acceptedCount,
                skippedCount: replayed.skippedCount,
                rejectedCount: replayed.rejectedCount,
                receipts: replayed.receipts,
              })
            }
          },
          () => undefined,
        )
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [checkingLostResponse, client, connection, frozenSubmission, media, onSubmittedAll, toast])

  const handleSubmit = (): void => {
    if (submitting || workspaceStamp === null || connection !== 'open') return
    if (frozenSubmission !== null) {
      void executeSubmission(frozenSubmission)
      return
    }
    const submission: FrozenSubmission = {
      requestId: makeRequestId(),
      stamp: workspaceStamp,
      materialIds: orderedIds,
      presetId,
      correctSubtitles,
      title: workspaceName ?? t('batch.confirmTitle'),
    }
    setFrozenSubmission(submission)
    void executeSubmission(submission)
  }

  const handleRetryRejected = (): void => {
    if (submitting || workspaceStamp === null || finalReceipt === null) return
    const retryIds = finalReceipt.receipts.filter(r => r.disposition === 'rejected').map(r => r.materialId)
    if (retryIds.length === 0) return
    const submission: FrozenSubmission = {
      requestId: makeRequestId(),
      stamp: workspaceStamp,
      materialIds: retryIds,
      presetId,
      correctSubtitles,
      title: workspaceName ?? t('batch.confirmTitle'),
    }
    setFinalReceipt(null)
    setFrozenSubmission(submission)
    void executeSubmission(submission)
  }

  const titleCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const row of orderedMaterials) map.set(row.title, (map.get(row.title) ?? 0) + 1)
    return map
  }, [orderedMaterials])

  const canSubmit = !submitting && !preflightLoading && connection === 'open' && breakdown.accepted > 0

  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['dialog']}
      aria-labelledby={titleId}
      data-testid="batch-preprocess-dialog"
      onCancel={event => {
        event.preventDefault()
        if (!submitting) onClose()
      }}
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          {t('batch.confirmTitle')}
        </h2>
        <button
          type="button"
          className={styles['close']}
          aria-label={t('common.close')}
          disabled={submitting}
          onClick={onClose}
        >
          <Icon name="close" size="md" />
        </button>
      </header>

      <section className={styles['summaryBox']}>
        <div className={styles['summaryTop']}>
          <span className={styles['summaryHeading']}>
            {t('batch.confirmSummaryHeader', {
              workspace: workspaceName ?? t('library.title'),
              n: orderedMaterials.length,
            })}
          </span>
          <button
            type="button"
            className={styles['toggleListBtn']}
            aria-expanded={showList}
            onClick={() => setShowList(v => !v)}
          >
            <span>{showList ? t('batch.hideList') : t('batch.viewList')}</span>
            <Icon name={showList ? 'chevron-down' : 'chevron-right'} size="xs" />
          </button>
        </div>

        {preflightLoading ? (
          <p className={styles['breakdown']}>{t('batch.preflightLoading')}</p>
        ) : (
          <p className={styles['breakdown']} data-testid="batch-breakdown">
            {breakdownParts.join(' · ')}
          </p>
        )}

        {showList && (
          <ul className={styles['itemList']} data-testid="batch-confirm-list">
            {orderedMaterials.map(mat => {
              const receipt = activeReceipts.find(r => r.materialId === mat.id)
              const duplicate = (titleCounts.get(mat.title) ?? 0) > 1
              const disposition = receipt?.disposition ?? 'accepted'
              const label =
                receipt?.reason !== undefined
                  ? receipt.reason
                  : t(`batch.disposition.${disposition}` as MessageKey)
              return (
                <li key={mat.id} className={styles['itemRow']}>
                  <span className={styles['itemName']} title={mat.path}>
                    {duplicate ? mat.path : mat.title}
                  </span>
                  <span className={styles['itemMeta']} data-disposition={disposition}>
                    {label}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </section>

      {finalReceipt === null && (
        <div className={styles['form']}>
          {presets.length > 0 && (
            <div className={styles['formRow']}>
              <span className={styles['formLabel']}>{t('batch.presetLabel')}</span>
              <Select
                variant="compact"
                ariaLabel={t('batch.presetLabel')}
                value={presetId ?? ''}
                disabled={submitting || frozenSubmission !== null}
                options={presets.map(p => ({ value: p.id, label: p.title }))}
                onChange={setPresetId}
              />
            </div>
          )}

          <label className={styles['checkRow']}>
            <Checkbox
              checked={correctSubtitles}
              disabled={submitting || frozenSubmission !== null}
              testId="batch-correct-subtitles"
              onCheckedChange={setCorrectSubtitles}
            />
            <span className={styles['checkText']}>
              <span>{t('batch.correctSubtitles')}</span>
              <span className={styles['checkHint']}>{t('batch.correctSubtitlesHint')}</span>
            </span>
          </label>

          <div className={styles['formRow']}>
            <span className={styles['formLabel']}>{t('batch.donePolicyLabel')}</span>
            <span className={styles['formValue']}>{t('batch.donePolicySkip')}</span>
          </div>
        </div>
      )}

      {finalReceipt !== null && (
        <div className={styles['warningBanner']} role="status" data-testid="batch-partial-receipt">
          {t('batch.partialReceipt', {
            accepted: finalReceipt.acceptedCount,
            skipped: finalReceipt.skippedCount,
            rejected: finalReceipt.rejectedCount,
          })}
        </div>
      )}

      {rejectedReceipts.length > 0 && (
        <div className={styles['rejectedBox']} role="region" aria-label={t('batch.rejectedSectionTitle')}>
          <p className={styles['rejectedTitle']}>{t('batch.rejectedSectionTitle')}</p>
          <ul className={styles['rejectedList']}>
            {rejectedReceipts.map(r => {
              const mat = byId.get(r.materialId)
              const name = mat?.path ?? r.path ?? r.title ?? r.materialId
              return (
                <li key={r.materialId} className={styles['rejectedItem']}>
                  {name}：{r.reason ?? t('batch.disposition.rejected')}
                </li>
              )
            })}
          </ul>
        </div>
      )}

      {preflightError !== undefined && (
        <div className={styles['errorBanner']} role="alert">
          {t('batch.preflightError', { message: preflightError })}
        </div>
      )}

      {checkingLostResponse && (
        <div className={styles['warningBanner']} role="status" data-testid="batch-checking-result">
          {t('batch.checkingResult')}
        </div>
      )}

      {submitError !== undefined && (
        <div className={styles['errorBanner']} role="alert">
          {submitError}
        </div>
      )}

      {finalReceipt === null && (
        <div className={styles['noticeBox']}>
          {breakdown.accepted > 0 ? (
            <>
              <p>{t('batch.willProcessNotice', { n: breakdown.accepted })}</p>
              <p>{t('batch.closeBrowserNotice')}</p>
            </>
          ) : (
            !preflightLoading && <p>{t('batch.nothingToSubmit')}</p>
          )}
        </div>
      )}

      <DialogFooter className={styles['footer']}>
        {finalReceipt !== null ? (
          <>
            <Button variant="secondary" onClick={onSubmittedAll}>
              {t('batch.collapseDialog')}
            </Button>
            {finalReceipt.rejectedCount > 0 && (
              <Button variant="secondary" onClick={handleRetryRejected}>
                {t('batch.retryRejected')}
              </Button>
            )}
            {finalReceipt.acceptedCount > 0 && (
              <Button
                variant="primary"
                onClick={() => {
                  onSubmittedAll()
                  media.openTasksPopover(media.read().hideTopbarTasks ? 'library' : 'titlebar')
                }}
              >
                {t('batch.toastViewTasks')}
              </Button>
            )}
          </>
        ) : (
          <>
            <Button variant="secondary" disabled={submitting} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            {checkingLostResponse && frozenSubmission !== null ? (
              <Button
                variant="primary"
                busy={submitting}
                disabled={connection !== 'open'}
                onClick={handleSubmit}
              >
                {t('batch.verifyAndRetry')}
              </Button>
            ) : (
              <Button
                variant="primary"
                busy={submitting}
                disabled={!canSubmit}
                data-testid="batch-submit-btn"
                onClick={handleSubmit}
              >
                {submitting ? t('batch.submitting') : t('batch.submitButton', { n: breakdown.accepted })}
              </Button>
            )}
          </>
        )}
      </DialogFooter>
    </dialog>,
    document.body,
  )
}
