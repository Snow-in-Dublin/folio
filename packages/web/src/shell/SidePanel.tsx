import { useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { Explorer } from '../explorer/Explorer.tsx'
import { Library } from '../library/Library.tsx'
import { PluginPanelView } from '../plugins/PluginSlots.tsx'
import { SearchPanel } from '../search/SearchPanel.tsx'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { readAppearance, saveAppearance } from '../state/appearance.ts'
import type { Appearance } from '../state/appearance.ts'
import { LAYOUT_LIMITS } from '../state/layout.ts'
import type { ActivityId } from '../state/layout.ts'
import { cx } from '../ui/cx.ts'
import { Icon } from '../ui/Icon.tsx'
import type { IconName } from '../ui/Icon.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { ResizeHandle } from '../ui/ResizeHandle.tsx'
import styles from './SidePanel.module.css'

const PRIMARY_VIEWS: ReadonlyArray<{ id: ActivityId; labelKey: MessageKey; icon: IconName }> = [
  { id: 'explorer', labelKey: 'shell.side.files', icon: 'files' },
  { id: 'library', labelKey: 'shell.side.library', icon: 'library' },
  { id: 'search', labelKey: 'shell.side.search', icon: 'search' },
]

/**
 * Notion/Obsidian-style single collapsible sidebar (replaces legacy ActivityBar + SidePanel split).
 * Hosts Files / Library / Search switcher at top, active workspace view in middle, and quiet utility actions at bottom.
 */
export function SidePanel({ hidden = false }: { hidden?: boolean } = {}) {
  const {
    layout,
    dispatchLayout,
    media,
    pluginSnapshot,
    activePluginPanelKey,
    setActivePluginPanelKey,
    setShellView,
    openSettings,
  } = useApp()
  const [appearance, setAppearance] = useState<Appearance>(readAppearance)
  const { side } = LAYOUT_LIMITS

  const activePluginPanel =
    activePluginPanelKey === null
      ? undefined
      : pluginSnapshot.panels.find(p => `${p.pluginId}:${p.panelId}` === activePluginPanelKey)

  const effectiveView: ActivityId =
    layout.activity === 'library' || layout.activity === 'search' ? layout.activity : 'explorer'

  const toggleAppearance = () => {
    const next: Appearance = appearance === 'light' ? 'dark' : 'light'
    saveAppearance(next)
    setAppearance(next)
  }

  return (
    <>
      <aside
        className={styles['panel']}
        style={{ width: layout.sideWidth }}
        hidden={hidden}
        aria-hidden={hidden || undefined}
        aria-label={activePluginPanel ? activePluginPanel.title : t('shell.side.label')}
      >
        <div className={styles['switcherWrap']}>
          <div className={styles['switcher']} role="tablist" aria-label={t('shell.side.viewsLabel')}>
            {PRIMARY_VIEWS.map(item => {
              const selected = activePluginPanel === undefined && effectiveView === item.id
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={cx(styles['switchBtn'], selected && styles['switchBtnActive'])}
                  onClick={() => {
                    setActivePluginPanelKey(null)
                    dispatchLayout({ type: 'showActivity', activity: item.id })
                  }}
                >
                  <Icon name={item.icon} size="xs" />
                  <span>{t(item.labelKey)}</span>
                </button>
              )
            })}
          </div>
          {pluginSnapshot.panels.length > 0 && (
            <div className={styles['pluginBar']}>
              {pluginSnapshot.panels.map(panel => {
                const key = `${panel.pluginId}:${panel.panelId}`
                const selected = activePluginPanelKey === key
                return (
                  <button
                    key={key}
                    type="button"
                    className={cx(styles['switchBtn'], selected && styles['switchBtnActive'])}
                    data-testid={`plugin-activity-${panel.pluginId}-${panel.panelId}`}
                    onClick={() => setActivePluginPanelKey(key)}
                  >
                    <Icon name={panel.icon === 'calendar' ? 'calendar' : 'plugin'} size="xs" />
                    <span>{panel.title}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <div className={styles['body']}>
          {activePluginPanel !== undefined ? (
            <PluginPanelView key={`${activePluginPanel.pluginId}:${activePluginPanel.panelId}`} panel={activePluginPanel} />
          ) : (
            <>
              {effectiveView === 'explorer' && <Explorer />}
              {effectiveView === 'library' && <Library key={media.generation} />}
              <div
                className={cx(styles['searchHost'], effectiveView !== 'search' && styles['searchHostHidden'])}
                aria-hidden={effectiveView !== 'search' || undefined}
              >
                <SearchPanel active={effectiveView === 'search' && !hidden} />
              </div>
            </>
          )}
        </div>

        <div className={styles['footer']}>
          <button type="button" className={styles['footerStart']} onClick={() => setShellView('start')}>
            <Icon name="home" size="sm" />
            <span>{t('shell.side.start')}</span>
          </button>
          <div className={styles['footerActions']}>
            <IconButton
              label={appearance === 'light' ? t('shell.theme.toDark') : t('shell.theme.toLight')}
              icon={<Icon name={appearance === 'light' ? 'theme-dark' : 'theme-light'} size="sm" />}
              onClick={toggleAppearance}
            />
            <IconButton
              label={t('activity.settings')}
              icon={<Icon name="settings" size="sm" />}
              onClick={openSettings}
            />
          </div>
        </div>
      </aside>
      {!hidden && (
        <ResizeHandle
          label={t('layout.resizeSide')}
          value={layout.sideWidth}
          min={side.min}
          max={side.max}
          step={16}
          direction={1}
          onChange={width => dispatchLayout({ type: 'sideWidth', width })}
          valueText={width => t('layout.pixels', { n: Math.round(width) })}
        />
      )}
    </>
  )
}
