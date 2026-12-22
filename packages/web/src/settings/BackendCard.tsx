import type { AnyDriverId } from '@folio/protocol'
import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Button } from '../ui/Button.tsx'
import { Input } from '../ui/Input.tsx'
import { Select } from '../ui/Select.tsx'
import type { SelectOptionItem } from '../ui/Select.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import type { StatusTone } from '../ui/StatusBadge.tsx'
import { statusSummary } from './capabilities.ts'
import styles from './SettingsView.module.css'

const LOG_LINES = 200

function badgeToneOf(status: string): StatusTone {
  if (status === 'running') return 'success'
  if (status === 'starting') return 'warning'
  if (status === 'crashed') return 'danger'
  return 'neutral'
}

function shortStateLabel(status: string): string {
  switch (status) {
    case 'running':
      return t('settings.state.running')
    case 'starting':
      return t('settings.state.starting')
    case 'crashed':
      return t('settings.state.crashed')
    default:
      return t('settings.state.stopped')
  }
}

function driverShortLabel(id: string | undefined): string {
  if (id === 'codex') return 'Codex'
  if (id === 'agy') return 'Antigravity'
  return id ?? t('set2.backend.unknownDriver')
}

export interface BackendDraft {
  driver: AnyDriverId
  savedDriver: AnyDriverId
  agyPath: string
  savedAgyPath: string
  restartRequired: boolean
  loaded: boolean
}

export interface BackendCardProps {
  selected: boolean
  draft: BackendDraft
  onDraftChange(patch: Partial<BackendDraft>): void
}

/** AI backend settings view: driver selection, restart, and log viewer. */
export function BackendCard({ selected, draft, onDraftChange }: BackendCardProps) {
  const locale = useLocale()
  const { client, backend, toast } = useApp()
  const [saving, setSaving] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [savedNotice, setSavedNotice] = useState<string | null>(null)
  const [logsOpen, setLogsOpen] = useState(false)
  const [logs, setLogs] = useState<string[] | null>(null)
  const [logsError, setLogsError] = useState<string | null>(null)

  const status = backend?.status ?? 'stopped'
  const dirty = draft.driver !== draft.savedDriver || draft.agyPath.trim() !== draft.savedAgyPath.trim()

  const loadLogs = useCallback(async (): Promise<void> => {
    try {
      const result = await client.request('backend/logs', { limit: LOG_LINES })
      setLogs(result.lines)
      setLogsError(null)
    } catch (error) {
      setLogsError(describeError(error))
    }
  }, [client])

  useEffect(() => {
    if (logsOpen) void loadLogs()
  }, [logsOpen, status, backend?.starts, loadLogs])

  const save = (): void => {
    if (!dirty || saving) return
    setSaving(true)
    setSavedNotice(null)
    const trimmedAgy = draft.agyPath.trim()
    void client
      .request('settings/set', {
        scope: 'user',
        patch: {
          backend: {
            driver: draft.driver,
            agyPath: trimmedAgy,
          },
        },
      })
      .then(view => {
        const nextDriver = (view.user.backend?.driver ?? draft.driver) as AnyDriverId
        const nextAgy = view.user.backend?.agyPath ?? ''
        onDraftChange({
          driver: nextDriver,
          savedDriver: nextDriver,
          agyPath: nextAgy,
          savedAgyPath: nextAgy,
          restartRequired: view.restartRequired,
          loaded: true,
        })
        setSavedNotice(t('settings.agent.saved'))
      })
      .catch((error: unknown) => {
        toast(describeError(error), 'error')
      })
      .finally(() => {
        setSaving(false)
      })
  }

  const restart = (): void => {
    setRestarting(true)
    setSavedNotice(null)
    void client
      .request('backend/restart', {})
      .catch((error: unknown) => toast(describeError(error), 'error'))
      .finally(() => setRestarting(false))
  }

  const activeDriver = backend?.driverId ?? draft.savedDriver
  const pendingDiff = draft.savedDriver !== activeDriver || draft.restartRequired
  const driverOptions = useMemo<SelectOptionItem[]>(
    () => [
      { value: 'codex', label: t('settings.agent.driver.codex') },
      { value: 'agy', label: t('settings.agent.driver.agy') },
    ],
    [locale],
  )

  const authHintKey = activeDriver === 'agy' ? 'settings.agent.authHint.agy' : 'settings.agent.authHint.codex'
  const showErrorLine =
    backend?.authRequired !== true && (status === 'crashed' || status === 'stopped') && backend?.error !== undefined && backend.error !== ''

  return (
    <section
      id="settings-backend"
      className={styles['sectionPage']}
      data-selected={selected}
      aria-labelledby="settings-agent-driver-title"
    >
      <header className={styles['sectionHeader']}>
        <div>
          <h2 id="settings-agent-driver-title" className={styles['sectionTitle']}>
            {t('settings.agent.title')}
          </h2>
          <p className={styles['sectionSubtitle']}>
            {t('settings.agent.subtitle')}
          </p>
        </div>
        <StatusBadge
          tone={badgeToneOf(status)}
          dot
          data-testid="backend-status"
          data-status={status}
          title={statusSummary(backend)}
        >
          {shortStateLabel(status)}
        </StatusBadge>
      </header>

      {backend?.authRequired === true && (
        <div className={styles['inlineBanner']} data-tone="warn" role="alert" data-testid="agent-auth-required">
          <span>{t(authHintKey)}</span>
          <Button size="sm" onClick={restart} busy={restarting}>
            {t('common.retry')}
          </Button>
        </div>
      )}

      {showErrorLine && (
        <div className={styles['inlineBanner']} data-tone="error" role="alert">
          <span className={styles['bannerText']}>{backend.error}</span>
        </div>
      )}

      <form
        className={styles['flatForm']}
        onSubmit={event => {
          event.preventDefault()
          save()
        }}
      >
        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <label htmlFor="agent-driver-select" className={styles['metaTitle']}>
              {t('settings.agent.driver')}
            </label>
            {pendingDiff && (
              <span className={styles['metaSubWarn']} data-testid="driver-pending-info">
                {t('backend.runningPending', { active: driverShortLabel(activeDriver), pending: driverShortLabel(draft.savedDriver) })}
              </span>
            )}
          </div>
          <div className={styles['rowControl']}>
            <Select
              id="agent-driver-select"
              testId="agent-driver-select"
              variant="field"
              ariaLabel={t('settings.agent.driver')}
              value={draft.driver}
              options={driverOptions}
              className={styles['driverSelect']}
              onChange={value => {
                setSavedNotice(null)
                onDraftChange({ driver: value as AnyDriverId })
              }}
            />
          </div>
        </div>

        {draft.driver === 'agy' && (
          <div className={styles['dividerRow']}>
            <div className={styles['rowMeta']}>
              <label htmlFor="agent-agy-path" className={styles['metaTitle']}>
                {t('settings.agent.agyPath')}
              </label>
              <span className={styles['metaSub']}>{t('backend.agyPathHint')}</span>
            </div>
            <div className={styles['rowControl']}>
              <Input
                id="agent-agy-path"
                mono
                className={styles['driverInput']}
                aria-label={t('settings.agent.agyPath')}
                data-testid="agent-agy-path"
                value={draft.agyPath}
                placeholder={t('settings.agent.agyPathPlaceholder')}
                spellCheck={false}
                onChange={event => {
                  setSavedNotice(null)
                  onDraftChange({ agyPath: event.target.value })
                }}
              />
            </div>
          </div>
        )}

        <div className={styles['dividerRow']}>
          <div className={styles['rowMeta']}>
            <span className={styles['metaTitle']}>{t('backend.controlTitle')}</span>
            <span className={styles['metaSub']}>{t('backend.controlHint')}</span>
          </div>
          <div className={styles['inlineActions']}>
            <Button
              variant="secondary"
              size="sm"
              disabled={restarting}
              busy={restarting}
              icon={restarting ? undefined : <Icon name="refresh" size="xs" />}
              onClick={restart}
            >
              {t(restarting ? 'settings.backend.restarting' : 'settings.backend.restart')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              aria-expanded={logsOpen}
              icon={<Icon name="file-note" size="xs" />}
              onClick={() => setLogsOpen(open => !open)}
            >
              {t('settings.backend.logs')}
            </Button>
          </div>
        </div>

        {logsOpen && (
          <div className={styles['logs']}>
            <div className={styles['logsHeader']}>
              <h3>{t('settings.backend.logsTitle')}</h3>
              <Button
                size="sm"
                icon={restarting ? <Icon name="loader" size="xs" className="wb-spin" /> : <Icon name="refresh" size="xs" />}
                onClick={() => void loadLogs()}
              >
                {t('settings.backend.logsRefresh')}
              </Button>
            </div>
            {logsError !== null ? (
              <p className={styles['metaSub']} role="alert">
                {logsError}
              </p>
            ) : (
              <pre className={styles['logText']} tabIndex={0} aria-label={t('settings.backend.logsTitle')} data-testid="backend-logs">
                {logs === null ? t('explorer.loading') : logs.length === 0 ? t('settings.backend.logsEmpty') : logs.join('\n')}
              </pre>
            )}
          </div>
        )}

        <footer className={styles['saveFooter']}>
          <span className={styles['saveHint']} data-warn={draft.restartRequired || undefined} role="status">
            {savedNotice ?? (draft.restartRequired ? t('settings.agent.restartRequired') : t('backend.restartHint'))}
          </span>
          <Button type="submit" variant="primary" disabled={!dirty || saving} busy={saving}>
            {t('settings.agent.save')}
          </Button>
        </footer>
      </form>
    </section>
  )
}
