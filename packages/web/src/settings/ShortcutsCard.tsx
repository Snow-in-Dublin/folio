import { useMemo, useState } from 'react'
import { getBuiltinShortcuts } from '../commands/registry.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { RegisteredPluginCommand } from '../plugins/host.ts'
import { SearchInput } from '../ui/SearchInput.tsx'
import styles from './ShortcutsCard.module.css'

export function ShortcutsCard({ pluginCommands = [] }: { pluginCommands?: readonly RegisteredPluginCommand[] }) {
  const locale = useLocale()
  const [query, setQuery] = useState('')
  const entries = useMemo(() => {
    const pluginRows = pluginCommands
      .filter(c => Boolean(c.shortcut))
      .map(c => ({
        id: `plugin:${c.pluginId}:${c.commandId}`,
        label: `${c.title} (${c.pluginId})`,
        keys: c.shortcut ?? '',
        scope: t('settings.shortcuts.scopePlugin'),
      }))
    const all = [...getBuiltinShortcuts(), ...pluginRows]
    const q = query.trim().toLowerCase()
    if (!q) return all
    return all.filter(
      it => it.label.toLowerCase().includes(q) || it.keys.toLowerCase().includes(q) || it.scope.toLowerCase().includes(q),
    )
  }, [locale, pluginCommands, query])

  return (
    <div data-testid="shortcuts-settings-card" className={styles['card']}>
      <SearchInput
        value={query}
        onChange={setQuery}
        ariaLabel={t('settings.shortcuts.searchLabel')}
        placeholder={t('settings.shortcuts.searchPlaceholder')}
      />
      <table className={styles['table']}>
        <thead>
          <tr className={styles['headRow']}>
            <th className={styles['th']}>{t('settings.shortcuts.colAction')}</th>
            <th className={styles['th']}>{t('settings.shortcuts.colScope')}</th>
            <th className={styles['thRight']}>{t('settings.shortcuts.colKeys')}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map(row => (
            <tr key={row.id} className={styles['row']}>
              <td className={styles['labelCell']}>{row.label}</td>
              <td className={styles['scopeCell']}>{row.scope}</td>
              <td className={styles['keysCell']}>
                <kbd className={styles['kbd']}>{row.keys}</kbd>
              </td>
            </tr>
          ))}
          {entries.length === 0 && (
            <tr>
              <td colSpan={3} className={styles['emptyCell']}>
                {t('settings.shortcuts.empty')}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
