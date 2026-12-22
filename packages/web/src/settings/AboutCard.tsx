import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { SettingsCard } from './SettingsView.tsx'
import styles from './SettingsView.module.css'

export function AboutCard({ selected }: { selected: boolean }) {
  useLocale()
  const { backend, workspaceName, workspacePath, pluginSnapshot } = useApp()
  return (
    <SettingsCard id="settings-about" title={t('about.title')} subtitle={t('about.subtitle')} selected={selected}>
      <div className={styles['kv'] ?? ''}>
        <p className={styles['hint']}>{t('about.version', { version: typeof __FOLIO_VERSION__ === 'string' ? __FOLIO_VERSION__ : 'dev' })}</p>
        <p className={styles['hint']}>
          {t('about.backend', { backend: backend?.agentInfo?.title ?? backend?.agentInfo?.name ?? backend?.status ?? t('about.disconnected') })}
        </p>
        <p className={styles['hint']}>
          {t('about.workspace', { workspace: workspaceName ? `${workspaceName} (${workspacePath ?? ''})` : t('about.unopened') })}
        </p>
        <p className={styles['hint']}>
          {t('about.plugins', { plugins: pluginSnapshot.plugins.length, commands: pluginSnapshot.commands.length })}
        </p>
        <p className={styles['hint']}>{t('about.fonts')}</p>
      </div>
    </SettingsCard>
  )
}
