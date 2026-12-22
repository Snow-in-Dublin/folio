import { createContext, useMemo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { ACTIVE_SECTIONS } from '../state/settingsNav.ts'
import type { SettingsSection } from '../state/settingsNav.ts'
import { Icon } from '../ui/Icon.tsx'
import type { IconName } from '../ui/Icon.tsx'
import { Select } from '../ui/Select.tsx'
import type { SelectOptionItem } from '../ui/Select.tsx'
import { cx } from '../ui/cx.ts'
import styles from './SettingsNav.module.css'

/** True when the outer shell (modal or top bar) already renders a Settings nav. */
export const SettingsNavHostContext = createContext(false)

/** Symmetric semantic icon mapping: every settings section has one canonical DS v2 icon. */
const SECTION_ICONS: Record<SettingsSection, IconName> = {
  backend: 'ai',
  workspace: 'folder-open',
  roles: 'sliders',
  approval: 'shield-ok',
  presets: 'chat',
  plugins: 'plugin',
  shortcuts: 'terminal',
  about: 'info',
}

function sectionLabel(section: SettingsSection): string {
  return t(`settings.section.${section}` as MessageKey)
}

export function SettingsNav({ layout = 'side' }: { layout?: 'side' | 'bar' }) {
  const { app } = useApp()
  const locale = useLocale()
  const selected = useStore(app.store, state => state.editor.settingsSection)

  const barOptions = useMemo<SelectOptionItem[]>(
    () =>
      ACTIVE_SECTIONS.map(section => ({
        value: section,
        label: sectionLabel(section),
      })),
    [locale],
  )

  if (layout === 'bar') {
    return (
      <div className={styles['nav']} data-layout="bar" data-testid="settings-nav-bar">
        <div className={styles['barSelector']}>
          <span className={styles['barPrefix']}>{t('settings.title')} ›</span>
          <Select
            variant="field"
            ariaLabel={t('settings.navLabel')}
            value={selected}
            options={barOptions}
            className={styles['sectionSelectWrap']}
            menuMinWidth={180}
            onChange={value => app.setSettingsSection(value as SettingsSection)}
          />
        </div>
      </div>
    )
  }

  return (
    <div className={styles['nav']} data-layout="side" data-testid="settings-nav-side">
      <h2 className={styles['label']}>{t('settings.title')}</h2>
      <ul className={styles['list']} aria-label={t('settings.navLabel')}>
        {ACTIVE_SECTIONS.map(section => (
          <li key={section}>
            <button
              type="button"
              className={cx(styles['item'], section === selected && styles['selected'])}
              aria-current={section === selected ? 'true' : undefined}
              onClick={() => app.setSettingsSection(section)}
            >
              <Icon name={SECTION_ICONS[section]} size="sm" />
              <span>{sectionLabel(section)}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
