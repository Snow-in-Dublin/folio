import type { ModelInfo, ModelRole } from '@folio/protocol'
import { useEffect, useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import type { GatewayResult } from '../gateway/types.ts'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Select } from '../ui/Select.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import styles from './SettingsView.module.css'

type SettingsSnapshot = GatewayResult<'settings/get'>

export function RolesCard({ selected }: { selected: boolean }) {
  useLocale()
  const { client, backend, toast } = useApp()
  const [globalModels, setGlobalModels] = useState<ModelInfo[]>([])
  const [modelsError, setModelsError] = useState<string | null>(null)
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null)
  const [savingRole, setSavingRole] = useState<ModelRole | null>(null)

  const running = backend?.status === 'running'
  const activeDriverId = backend?.driverId ?? snapshot?.driverId ?? 'codex'
  const supportsGlobalModels = backend?.features.models === true
  const sessionModels = backend?.sessionModels

  useEffect(() => {
    let cancelled = false
    void client
      .request('settings/get', {})
      .then(view => {
        if (!cancelled) setSnapshot(view)
      })
      .catch((error: unknown) => {
        if (!cancelled) toast(describeError(error), 'error')
      })
    return () => {
      cancelled = true
    }
  }, [client, backend?.starts, toast])

  useEffect(() => {
    if (!running || !supportsGlobalModels) {
      setGlobalModels([])
      setModelsError(null)
      return
    }
    let cancelled = false
    void client
      .request('ai/models/list', {})
      .then(listed => {
        if (cancelled) return
        setGlobalModels(listed.models)
        setModelsError(null)
      })
      .catch((error: unknown) => {
        if (!cancelled) setModelsError(describeError(error))
      })
    return () => {
      cancelled = true
    }
  }, [client, running, supportsGlobalModels, backend?.starts])

  const candidateOptions = useMemo(() => {
    const items: { value: string; label: string; description?: string }[] = []
    const seen = new Set<string>()
    if (sessionModels !== undefined && sessionModels.source === 'session') {
      for (const m of sessionModels.models) {
        if (seen.has(m.value)) continue
        seen.add(m.value)
        items.push({ value: m.value, label: m.name, ...(m.description === undefined ? {} : { description: m.description }) })
      }
    }
    for (const m of globalModels) {
      if (seen.has(m.id)) continue
      seen.add(m.id)
      items.push({ value: m.id, label: m.name })
    }
    return items
  }, [sessionModels, globalModels])

  const driverRoleValues = snapshot?.effective.driverRoles?.[activeDriverId] ?? {}

  const choose = (role: ModelRole, value: string): void => {
    setSavingRole(role)
    void client
      .request('settings/set', {
        scope: 'user',
        patch: { driverRoles: { [activeDriverId]: { [role]: value } } },
      })
      .then(
        view => {
          setSnapshot(view)
        },
        (error: unknown) => {
          toast(describeError(error), 'error')
        },
      )
      .finally(() => setSavingRole(null))
  }

  const taskAvail = backend?.taskAvailability
  const visionAvail = taskAvail?.['chunk-understanding']
  const summaryAvail = taskAvail?.['summarize']
  const visionReady = visionAvail?.available === true
  const summaryReady = summaryAvail?.available === true
  const hasCandidates = candidateOptions.length > 0

  const selectOptionsForRole = (currentVal: string) => {
    const opts: { value: string; label: string; description?: string }[] = [{ value: '', label: t('set2.roles.followDefault') }]
    if (currentVal !== '' && !candidateOptions.some(o => o.value === currentVal)) {
      opts.push({ value: currentVal, label: t('set2.roles.savedValue', { value: currentVal }) })
    }
    return [...opts, ...candidateOptions]
  }

  const currentSessionModel = sessionModels?.currentModel
  const currentSessionLabel = currentSessionModel === undefined
    ? undefined
    : (candidateOptions.find(o => o.value === currentSessionModel)?.label ?? currentSessionModel)

  const rows: {
    role: ModelRole
    title: string
    desc: string
    ready: boolean
    blockedReason?: string
  }[] = [
    {
      role: 'agent',
      title: t('set2.roles.agent.title'),
      desc: t('set2.roles.agent.desc'),
      ready: true,
    },
    {
      role: 'vision',
      title: t('set2.roles.vision.title'),
      desc: t('set2.roles.vision.desc'),
      ready: visionReady,
      blockedReason: visionAvail?.reason ?? t('set2.roles.waitingTaskEnv'),
    },
    {
      role: 'summary',
      title: t('set2.roles.summary.title'),
      desc: t('set2.roles.summary.desc'),
      ready: summaryReady,
      blockedReason: summaryAvail?.reason ?? t('set2.roles.waitingTaskEnv'),
    },
    {
      role: 'completion',
      title: t('set2.roles.completion.title'),
      desc: t('set2.roles.completion.desc'),
      ready: backend?.singleTurnNoToolsVerified === true || backend?.features.tabCompletion === true,
      blockedReason: backend?.singleTurnNoToolsReason ?? t('set2.roles.waitingCompletion'),
    },
  ]

  return (
    <section
      id="settings-roles"
      className={styles['sectionPage']}
      data-selected={selected}
      aria-labelledby="settings-roles-title"
    >
      <header className={styles['sectionHeader']}>
        <div>
          <h2 id="settings-roles-title" className={styles['sectionTitle']}>
            {t('settings.section.roles')}
          </h2>
          <p className={styles['sectionSubtitle']}>
            {t('set2.roles.subtitle', { driver: activeDriverId })}
          </p>
        </div>
      </header>

      {modelsError !== null && (
        <p className={styles['formError']} role="alert">
          {modelsError}
        </p>
      )}

      <div className={styles['flatForm']}>
        {rows.map(row => {
          const val = driverRoleValues[row.role] ?? ''
          const isRoleDisabled = !row.ready || savingRole === row.role || !hasCandidates
          const placeholder = !row.ready
            ? t('set2.roles.waitingTaskEnv')
            : !hasCandidates
              ? t('set2.roles.waitingSessionModels')
              : t('set2.roles.followDefault')
          return (
            <div key={row.role} className={styles['dividerRow']} data-testid={`role-row-${row.role}`}>
              <div className={styles['rowMeta']}>
                <span className={styles['metaTitle']}>{row.title}</span>
                <span className={styles['metaSub']}>{row.desc}</span>
              </div>
              <div className={styles['rowControlInline']}>
                {row.ready && hasCandidates ? (
                  <Select
                    variant="field"
                    ariaLabel={row.title}
                    testId={`role-select-${row.role}`}
                    value={val}
                    disabled={isRoleDisabled}
                    options={selectOptionsForRole(val)}
                    className={styles['roleSelect']}
                    onChange={next => choose(row.role, next)}
                  />
                ) : (
                  <span className={styles['disabledRoleField']} title={row.blockedReason}>
                    {placeholder}
                  </span>
                )}
                {!row.ready && (
                  <StatusBadge tone="warning" data-testid={`role-status-${row.role}`}>
                    {t('set2.roles.notReady')}
                  </StatusBadge>
                )}
              </div>
            </div>
          )
        })}

        {currentSessionLabel !== undefined && (
          <div className={styles['dividerRow']} data-testid="current-session-model-row">
            <div className={styles['rowMeta']}>
              <span className={styles['metaTitle']}>{t('set2.roles.currentSession')}</span>
              <span className={styles['metaSub']}>{t('set2.roles.currentSessionDesc')}</span>
            </div>
            <div className={styles['rowControlInline']}>
              <span className={styles['mono']}>{currentSessionLabel}</span>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
