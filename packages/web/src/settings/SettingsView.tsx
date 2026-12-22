import type { AnyDriverId } from '@folio/protocol'
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { PluginsCard } from '../plugins/PluginsCard.tsx'
import { AboutCard } from './AboutCard.tsx'
import { ApprovalCard, PolicySegments } from './ApprovalCard.tsx'
import { BackendCard } from './BackendCard.tsx'
import type { BackendDraft } from './BackendCard.tsx'
import { RolesCard } from './RolesCard.tsx'
import { SettingsNav, SettingsNavHostContext } from './SettingsNav.tsx'
import { ShortcutsCard } from './ShortcutsCard.tsx'
import { WorkspaceCard } from './WorkspaceCard.tsx'
import styles from './SettingsView.module.css'

export { PolicySegments }

const PresetPanel = lazy(() =>
  import('../presets/PresetPanel.tsx').then(m => ({ default: m.PresetPanel })),
)

export function SettingsCard({
  id,
  title,
  subtitle,
  children,
  selected,
}: {
  id: string
  title: string
  subtitle: string
  children: ReactNode
  selected: boolean
}) {
  return (
    <section id={id} className={styles['card']} data-selected={selected} aria-labelledby={`${id}-title`}>
      <header className={styles['cardHeader']}>
        <h2 id={`${id}-title`} className={styles['cardTitle']}>
          {title}
        </h2>
        <p className={styles['cardSubtitle']}>{subtitle}</p>
      </header>
      <div className={styles['cardBody']}>{children}</div>
    </section>
  )
}

/** Single-page settings view: renders ONLY the active section (`max-width: 768px`) and preserves unsaved backend drafts across switches. */
export function SettingsView() {
  const { app, client, backend, pluginHost, pluginSnapshot } = useApp()
  const section = useStore(app.store, state => state.editor.settingsSection)
  const hostHasNav = useContext(SettingsNavHostContext)
  const page = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [backendDraft, setBackendDraft] = useState<BackendDraft>({
    driver: 'codex',
    savedDriver: 'codex',
    agyPath: '',
    savedAgyPath: '',
    restartRequired: false,
    loaded: false,
  })

  useEffect(() => {
    let gone = false
    void client
      .request('settings/get', {})
      .then(view => {
        if (gone) return
        const rawDriver = view.user.backend?.driver ?? view.driverId ?? 'codex'
        const resolved = (rawDriver === 'agy' ? 'agy' : 'codex') as AnyDriverId
        const resolvedAgy = view.user.backend?.agyPath ?? ''
        setBackendDraft(prev => {
          const isDirty = prev.loaded && (prev.driver !== prev.savedDriver || prev.agyPath.trim() !== prev.savedAgyPath.trim())
          return {
            driver: isDirty ? prev.driver : resolved,
            savedDriver: resolved,
            agyPath: isDirty ? prev.agyPath : resolvedAgy,
            savedAgyPath: resolvedAgy,
            restartRequired: view.restartRequired,
            loaded: true,
          }
        })
      })
      .catch(() => undefined)
    return () => {
      gone = true
    }
  }, [client, backend?.starts])

  useEffect(() => {
    const element = page.current
    if (element === null) return
    const measure = (): void => setNarrow(element.clientWidth < 600)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  return (
    <div ref={page} className={styles['page']} data-narrow={narrow}>
      <h1 className="sr-only">{t('settings.title')}</h1>
      {!hostHasNav && <SettingsNav layout="bar" />}
      <div className={styles['singleColumn']}>
        {section === 'backend' ? (
          <BackendCard
            selected
            draft={backendDraft}
            onDraftChange={patch => setBackendDraft(prev => ({ ...prev, ...patch }))}
          />
        ) : section === 'roles' ? (
          <RolesCard selected />
        ) : section === 'workspace' ? (
          <WorkspaceCard selected />
        ) : section === 'approval' ? (
          <ApprovalCard selected />
        ) : section === 'presets' ? (
          <SettingsCard id="settings-presets" title={t('settings.section.presets')} subtitle={t('settings.presets.subtitle')} selected>
            <Suspense fallback={null}>
              <PresetPanel embedded />
            </Suspense>
          </SettingsCard>
        ) : section === 'plugins' ? (
          <SettingsCard id="settings-plugins" title={t('settings.plugins.title')} subtitle={t('settings.plugins.subtitle')} selected>
            <PluginsCard host={pluginHost} snapshot={pluginSnapshot} onChanged={() => void pluginHost.refresh()} />
          </SettingsCard>
        ) : section === 'shortcuts' ? (
          <SettingsCard id="settings-shortcuts" title={t('settings.shortcuts.title')} subtitle={t('settings.shortcuts.subtitle')} selected>
            <ShortcutsCard pluginCommands={pluginSnapshot.commands} />
          </SettingsCard>
        ) : (
          <AboutCard selected />
        )}
      </div>
    </div>
  )
}
