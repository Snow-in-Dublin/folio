import { Icon } from '../ui/Icon.tsx'
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { useStore } from 'zustand'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { basename, dirname, fileKind } from '../lib/files.ts'
import { FileIcon } from '../lib/icons.tsx'
import { pluginTabKeyOf, presetIdOfTab } from '../state/editorGroups.ts'
import type { EditorGroup } from '../state/editorGroups.ts'
import { choosePaneToCollapseForSplit } from '../state/layout.ts'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { cx } from '../ui/cx.ts'
import styles from './TabBar.module.css'

export const tabId = (group: number, index: number): string => `tab-${group}-${index}`
export const panelId = (group: number): string => `tabpanel-${group}`
export const INTERNAL_TAB_MIME = 'application/x-folio-tab'

interface TabBarProps {
  group: EditorGroup
  compact: boolean
  split: boolean
  groups: readonly EditorGroup[]
}

export function TabBar({ group, split, compact, groups }: TabBarProps) {
  const { app, closeTab, dispatchEditor, dispatchLayout, layout, toast, pluginSnapshot } = useApp()
  const isLastGroup = groups[groups.length - 1]?.id === group.id
  const documents = useStore(app.store, state => state.documents)

  const list = useRef<HTMLDivElement>(null)
  const overflowBtn = useRef<HTMLButtonElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [dropActive, setDropActive] = useState(false)
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null)
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tab: string } | null>(null)
  const focused = useStore(app.store, state => state.editor.groups.activeGroup === group.id)
  // In compact mode show a single filename-based tab strip spanning all logical groups (no `1 / 2` buttons).
  const displayTabs = compact && groups.length > 1 ? groups.flatMap(g => g.tabs) : group.tabs
  const displayActive = group.active
  useLayoutEffect(() => {
    const el = list.current
    if (!el) return
    const measure = () => {
      const total = Array.from(el.children).reduce((sum, tab) => sum + tab.getBoundingClientRect().width, 0)
      // Include the space taken by the picker so resizing can remove it again.
      setOverflow(total > el.getBoundingClientRect().width + (overflow ? 28 : 0) + 0.5)
      el.querySelector('[aria-selected="true"]')?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [group, groups, overflow])

  const activate = (tab: string): void => dispatchEditor({ type: 'activate', tab })

  const onKeyDown = (event: KeyboardEvent<HTMLElement>, index: number): void => {
    let next: number | undefined
    if (event.key === 'ArrowRight') next = (index + 1) % displayTabs.length
    else if (event.key === 'ArrowLeft') next = (index - 1 + displayTabs.length) % displayTabs.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = displayTabs.length - 1
    if (next === undefined) return
    event.preventDefault()
    const tab = displayTabs[next]
    if (tab === undefined) return
    activate(tab)
    document.getElementById(tabId(group.id, next))?.focus()
  }

  return (
    <div
      className={styles['bar']}
      data-focused={focused}
      data-drop-active={dropActive || undefined}
      onDragOver={event => {
        if (!split || !event.dataTransfer.types.includes(INTERNAL_TAB_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        if (!dropActive) setDropActive(true)
      }}
      onDragLeave={event => {
        if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
        setDropActive(false)
      }}
      onDrop={event => {
        setDropActive(false)
        if (!split || !event.dataTransfer.types.includes(INTERNAL_TAB_MIME)) return
        const draggedTab = event.dataTransfer.getData(INTERNAL_TAB_MIME)
        if (!draggedTab || group.tabs.includes(draggedTab)) return
        event.preventDefault()
        dispatchEditor({ type: 'moveToOther', tab: draggedTab })
      }}
    >
      <div ref={list} role="tablist" aria-label={t('tabs.label')} className={styles['tabs']}>
        {displayTabs.map((tab, index) => {
          const active = tab === displayActive
          const presetId = presetIdOfTab(tab)
          const pluginKey = pluginTabKeyOf(tab)
          const pluginTab = pluginKey ? pluginSnapshot.tabs.find(pt => pt.pluginId === pluginKey.pluginId && pt.tabId === pluginKey.tabId) : undefined
          const rawName = presetId !== undefined ? t('tab.preset', { name: presetId }) : pluginTab !== undefined ? pluginTab.title : basename(tab)
          // Two tabs with the same file name get their folder shown.
          const virtual = presetId !== undefined || pluginKey !== undefined
          const name = compact && !virtual ? rawName.replace(/\.(?:md|markdown|txt|mp4|webm|mkv|mov)$/i, '') : rawName
          const twin = !virtual && displayTabs.some(other => other !== tab && presetIdOfTab(other) === undefined && basename(other) === rawName)
          const dirty = documents.get(tab)?.dirty === true
          return (
            <div
              key={tab}
              role="presentation"
              draggable
              className={cx(styles['tab'], active && styles['active'])}
              onDragStart={event => {
                event.dataTransfer.setData(INTERNAL_TAB_MIME, tab)
                event.dataTransfer.effectAllowed = 'move'
              }}
              onContextMenu={event => {
                event.preventDefault()
                setTabMenu({ x: event.clientX, y: event.clientY, tab })
              }}
            >
              <button
                type="button"
                role="tab"
                id={tabId(group.id, index)}
                aria-selected={active}
                aria-controls={active ? panelId(group.id) : undefined}
                tabIndex={active ? 0 : -1}
                data-dirty={dirty}
                className={styles['label']}
                title={virtual ? name : tab}
                onClick={() => activate(tab)}
                onAuxClick={event => {
                  if (event.button === 1) {
                    event.preventDefault()
                    void closeTab(tab)
                  }
                }}
                onKeyDown={event => onKeyDown(event, index)}
              >
                <span className={styles['icon']}>
                  <FileIcon kind={presetId !== undefined ? 'settings' : fileKind(tab)} />
                </span>
                <span className={cx(styles['name'], !active && styles['inactive'])}>{name}</span>
                {twin && dirname(tab) !== '' && <span className={styles['dir']}>{dirname(tab)}</span>}
                {dirty && (
                  <span className={styles['dirty']} role="img" aria-label={t('tab.dirty')} title={t('tab.dirty')}>
                    ●
                  </span>
                )}
              </button>
              <button type="button" className={styles['close']} aria-label={t('tab.close', { name })} title={t('tab.close', { name })} onClick={() => void closeTab(tab)}>
                <Icon name="close" size="sm" />
              </button>
            </div>
          )
        })}
      </div>
      <div className={styles['tools']}>
        {overflow && (
          <IconButton
            ref={overflowBtn}
            label={t('tabs.allOpen')}
            aria-expanded={menuAt !== null}
            icon={<Icon name="chevron-down" size="sm" />}
            onClick={event => {
              const rect = event.currentTarget.getBoundingClientRect()
              setMenuAt({ x: rect.left, y: rect.bottom + 4 })
            }}
          />
        )}
        {isLastGroup && (
          <IconButton
            label={t(split ? 'titlebar.unsplit' : 'titlebar.split')}
            disabled={compact && !split}
            aria-pressed={split}
            active={split}
            icon={<Icon name="split" size="sm" />}
            onClick={() => {
              if (!split) {
                const mainWidth = document.querySelector('main')?.getBoundingClientRect().width ?? 0
                const collapse = choosePaneToCollapseForSplit(mainWidth, layout)
                if (collapse === 'side') {
                  dispatchLayout({ type: 'toggleSide' })
                  toast(t('tabs.autoCollapseSide'), 'info')
                } else if (collapse === 'agent') {
                  dispatchLayout({ type: 'toggleAgent' })
                  toast(t('tabs.autoCollapseSide'), 'info')
                }
              }
              dispatchEditor({ type: split ? 'unsplit' : 'split' })
            }}
          />
        )}
      </div>
      {menuAt !== null && (
        <ContextMenu
          x={menuAt.x}
          y={menuAt.y}
          label={t('tabs.allOpen')}
          onClose={() => {
            setMenuAt(null)
            overflowBtn.current?.focus()
          }}
          items={displayTabs.map(tab => {
            const label = presetIdOfTab(tab) ?? tab
            const dirty = documents.get(tab)?.dirty === true
            return {
              label: `${tab === displayActive ? '✓ ' : ''}${label}${dirty ? ' ●' : ''}`,
              onSelect: () => activate(tab),
            }
          })}
        />
      )}
      {tabMenu !== null && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          label={t('tabs.menu')}
          onClose={() => setTabMenu(null)}
          items={[
            {
              label: split ? t('tabs.moveToOtherGroup') : t('tabs.splitRight'),
              disabled: !split && group.tabs.length < 2,
              onSelect: () => dispatchEditor({ type: 'moveToOther', tab: tabMenu.tab }),
            },
            ...(presetIdOfTab(tabMenu.tab) === undefined
              ? [{
                  label: t('tabs.copyPath'),
                  onSelect: () => {
                    void navigator.clipboard.writeText(tabMenu.tab).then(
                      () => toast(t('tabs.copiedRelativePath'), 'success'),
                      () => toast(t('tabs.copyFailed'), 'error'),
                    )
                  },
                }]
              : []),
            {
              label: t('tabs.close'),
              separator: true,
              onSelect: () => void closeTab(tabMenu.tab),
            },
            {
              label: t('tabs.closeOthers'),
              disabled: displayTabs.length < 2,
              onSelect: () => {
                for (const other of displayTabs) {
                  if (other !== tabMenu.tab) void closeTab(other)
                }
              },
            },
          ]}
        />
      )}
    </div>
  )
}
