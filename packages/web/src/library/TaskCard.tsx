import { useEffect, useState } from 'react'
import type { PipelineStage } from '@folio/shared'
import { useApp } from '../app/AppContext.tsx'
import { buildPreprocessStartParams, preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset, PreprocessStatus } from '../gateway/preprocess.ts'
import { getLocale, t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import {
  formatElapsed,
  overallPercent,
  phaseBadge,
  primaryAction,
  stageLabel,
  stageStatusLabel,
  stagesOf,
} from '../state/preprocess.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { Select } from '../ui/Select.tsx'
import { resolveRestartTranscriptRevision } from './materialActions.ts'
import styles from './TaskCard.module.css'

function clock(iso: string | undefined): string {
  if (iso === undefined) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
}

export function readableArtifactsOf(status: PreprocessStatus | undefined): { transcript: boolean; outline: boolean } {
  if (status === undefined) return { transcript: false, outline: false }
  if (status.phase === 'done') return { transcript: true, outline: true }
  const stages = stagesOf(status)
  const transcript = stages.some(stage => stage.stage === 'subtitles' && stage.status === 'done')
  const outline = stages.some(stage => stage.stage === 'summary' && stage.status === 'done')
  return { transcript, outline }
}

export function TaskCard({
  materialId,
  title,
  status,
  presets,
  compact = false,
  onOpenMaterial,
}: {
  materialId: string
  title: string
  status: PreprocessStatus | undefined
  presets: readonly PreprocessPreset[]
  /** Player bar: start collapsed once the job is done. */
  compact?: boolean
  /** Optional shortcut from library card to open the video player directly to read transcript/outline. */
  onOpenMaterial?: () => void
}) {
  const { client, toast, media } = useApp()
  const confirm = useConfirm()
  const [presetId, setPresetId] = useState<string | undefined>(undefined)
  /** Opt-in: the subtitles stage also asks the model to fix the text. Default off. */
  const [correctSubtitles, setCorrectSubtitles] = useState(false)
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(status?.phase !== 'done')
  const [, setTick] = useState(0)

  const running = status?.phase === 'running' || status?.phase === 'queued' || status?.phase === 'pausing'
  useEffect(() => {
    if (!running || status?.startedAt === undefined) return
    const timer = window.setInterval(() => setTick(n => n + 1), 1000)
    return () => window.clearInterval(timer)
  }, [running, status?.startedAt])

  useEffect(() => {
    if (compact && status?.phase === 'done') setOpen(false)
  }, [compact, status?.phase])

  const chosen = presets.find(preset => preset.id === presetId) ?? presets.find(preset => preset.isDefault) ?? presets[0]
  const action = primaryAction(status)
  const percent = status === undefined ? 0 : overallPercent(status)
  const stages = stagesOf(status)
  const elapsed = formatElapsed(status?.startedAt, running ? undefined : status?.finishedAt)
  const readable = readableArtifactsOf(status)

  const run = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    try {
      if (action === 'cancel') {
        const choice = await confirm({
          title: t('preprocess.cancelTitle'),
          message: t('preprocess.cancelMessage', { title }),
          confirmLabel: t('preprocess.cancel'),
          danger: true,
        })
        if (choice !== 'confirm' || !media.isCurrent()) return
        const result = await preprocessRequest(client, 'preprocess/cancel', { materialId })
        return void result
      }
      if (action === 'restart') {
        // Freeze the transcript revision visible BEFORE opening the confirmation modal so edits
        // made in another window while the dialog is open cause the server to reject stale confirmation.
        // Retries reading metadata when version is unavailable and refuses to proceed unversioned.
        const resolved = await resolveRestartTranscriptRevision(client, materialId, status?.transcriptRevision)
        if (!media.isCurrent()) return
        if (resolved.revision === undefined) {
          toast(
            resolved.error !== undefined ? describeError(resolved.error) : t('preprocess.restartVersionUnavailable'),
            'error',
          )
          return
        }
        const message = correctSubtitles
          ? t('preprocess.restartMessageWithCorrection', { title })
          : t('preprocess.restartMessage', { title })
        const choice = await confirm({
          title: t('preprocess.restartTitle'),
          message,
          confirmLabel: t('preprocess.restart'),
          danger: true,
        })
        if (choice !== 'confirm' || !media.isCurrent()) return
        await preprocessRequest(
          client,
          'preprocess/start',
          buildPreprocessStartParams({
            materialId,
            mode: 'restart',
            presetId: chosen?.id,
            correctSubtitles,
            expectedTranscriptRevision: resolved.revision,
          }),
        )
        return
      }
      const mode = action === 'retry-failed' ? 'retry-failed' : action === 'continue' ? 'continue' : undefined
      await preprocessRequest(
        client,
        'preprocess/start',
        buildPreprocessStartParams({
          materialId,
          mode,
          presetId: chosen?.id,
          correctSubtitles,
        }),
      )
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
    } finally {
      setBusy(false)
    }
  }

  const actionLabel =
    action === 'start'
      ? t('preprocess.start')
      : action === 'continue'
        ? t('preprocess.continue')
        : action === 'cancel'
          ? t('preprocess.cancel')
          : action === 'retry-failed'
            ? t(status?.stage === 'understanding' ? 'preprocess.retryUnderstanding' : 'preprocess.retry')
            : action === 'restart'
              ? t('preprocess.restart')
              : ''

  const scopeHint =
    action === 'start'
      ? t('preprocess.scope.start')
      : action === 'continue'
        ? t('preprocess.scope.continue')
        : action === 'retry-failed'
          ? t('preprocess.scope.retry')
          : action === 'restart'
            ? t('preprocess.scope.restart')
            : undefined

  const current = status?.stage
  const readableLabels = [
    ...(readable.transcript ? [t('preprocess.readableTranscript')] : []),
    ...(readable.outline ? [t('preprocess.readableOutline')] : []),
  ]

  return (
    <section className={styles['card']} data-compact={compact} data-phase={status?.phase ?? 'idle'} data-testid="task-card">
      <div className={styles['head']}>
        <button
          type="button"
          className={styles['toggle']}
          aria-expanded={open}
          aria-label={t(open ? 'preprocess.collapse' : 'preprocess.expand')}
          onClick={() => setOpen(value => !value)}
        >
          <span className={styles['chevron']} data-open={open} aria-hidden />
          {readableLabels.length > 0 && (
            <span className={styles['readableSummary']} data-testid="task-readable-summary">
              {readableLabels.join(' / ')}
            </span>
          )}
          <span className={styles['phase']}>{current === undefined || !running ? phaseBadge(status) : stageLabel(current)}</span>
          {status?.phase === 'running' && <span className={styles['percent']}>{percent}%</span>}
        </button>
        {onOpenMaterial !== undefined && readableLabels.length > 0 && (
          <button
            type="button"
            className={styles['directLink']}
            onClick={onOpenMaterial}
            aria-label={`${t('library.open', { title })} (${readableLabels.join(' / ')})`}
          >
            {readable.outline ? t('preprocess.showOutline') : t('preprocess.readableTranscript')}
          </button>
        )}
        {action !== 'none' && (
          <button type="button" className={styles['action']} data-kind={action} aria-label={actionLabel} disabled={busy} onClick={() => void run()}>
            {actionLabel}
          </button>
        )}
      </div>
      {action === 'start' && <p className={styles['intro']}>{t('preprocess.intro')}</p>}
      {status?.error !== undefined && status.error !== '' && (
        <pre className={styles['error']} data-testid="preprocess-error">
          {status.error}
        </pre>
      )}
      {!open && status?.aiAvailable === false && (status.phase === 'interrupted' || status.phase === 'failed') && (
        <p className={styles['note']}>{t('preprocess.aiOff')}</p>
      )}
      {open && (
        <div className={styles['body']}>
          {status?.phase === 'running' && status.stage !== undefined && (
            <div
              className={styles['bar']}
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={percent}
              aria-label={t('preprocess.overall')}
            >
              <span style={{ width: `${percent}%` }} />
            </div>
          )}
          {status?.stages.find(stage => stage.stage === status.stage)?.progress !== undefined && (
            <p className={styles['meta']}>
              {t('preprocess.progress', {
                stage: status.stage === undefined ? '' : stageLabel(status.stage),
                done: status.stages.find(stage => stage.stage === status.stage)?.progress?.done ?? 0,
                total: status.stages.find(stage => stage.stage === status.stage)?.progress?.total ?? 0,
              })}
            </p>
          )}
          {status?.chunks !== undefined && (
            <p className={styles['meta']}>
              {t('preprocess.chunks', { done: status.chunks.done, failed: status.chunks.failed, total: status.chunks.total })}
              {status.currentChunk !== undefined ? ` · ${t('preprocess.currentChunk', { n: status.currentChunk })}` : ''}
            </p>
          )}
          {scopeHint !== undefined && <p className={styles['meta']}>{scopeHint}</p>}
          {status?.aiAvailable === false && <p className={styles['note']}>{t('preprocess.aiOff')}</p>}
          {action !== 'cancel' && (
            <label className={styles['preset']}>
              <input
                type="checkbox"
                checked={correctSubtitles}
                data-testid="correct-subtitles"
                onChange={event => setCorrectSubtitles(event.target.checked)}
              />
              <span>{t('preprocess.correctSubtitles')}</span>
            </label>
          )}
          {presets.length > 1 && (
            <div className={styles['preset']}>
              <span>{t('preprocess.preset')}</span>
              <Select
                variant="field"
                ariaLabel={t('preprocess.preset')}
                value={chosen?.id ?? ''}
                options={presets.map(preset => ({ value: preset.id, label: preset.title }))}
                onChange={setPresetId}
              />
            </div>
          )}
          <details className={styles['detail']} data-testid="preprocess-stage-details">
            <summary>{t('preprocess.detailsSummary')}</summary>
            <ol className={styles['steps']} aria-label={t('preprocess.steps')}>
              {stages.map(stage => (
                <li key={stage.stage} data-status={stage.status} aria-current={stage.stage === current ? 'step' : undefined}>
                  <span className={styles['dot']} aria-hidden />
                  <span>{stageLabel(stage.stage as PipelineStage)}</span>
                  <span className={styles['stepStatus']}>{stageStatusLabel(stage.status)}</span>
                </li>
              ))}
            </ol>
            {status?.startedAt !== undefined && (
              <p className={styles['meta']}>
                {t('preprocess.started', { time: clock(status.startedAt) })}
                {elapsed !== '' ? ` · ${t('preprocess.elapsed', { elapsed })}` : ''}
              </p>
            )}
            {status?.errorDetail !== undefined && status.errorDetail !== '' && status.errorDetail !== status.error && (
              <details className={styles['rawErrorDetail']}>
                <summary>{t('preprocess.rawErrorSummary')}</summary>
                <pre className={styles['error']}>{status.errorDetail}</pre>
              </details>
            )}
          </details>
        </div>
      )}
    </section>
  )
}
