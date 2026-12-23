import { Icon } from '../ui/Icon.tsx'
import { Fragment, lazy, Suspense } from 'react'
import { basename, fileKind } from '../lib/files.ts'
import { FileIcon } from '../lib/icons.tsx'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { pluginTabKeyOf, presetIdOfTab } from '../state/editorGroups.ts'
import { PluginTabView } from '../plugins/PluginSlots.tsx'

const PresetEditor = lazy(() =>
  import('../presets/PresetPanel.tsx').then(m => ({ default: m.PresetEditor })),
)
import type { EditorGroup } from '../state/editorGroups.ts'
import type { splitGeometry } from '../state/layout.ts'
import { Button } from '../ui/Button.tsx'
import { EmptyState } from '../ui/EmptyState.tsx'
import { ResizeHandle } from '../ui/ResizeHandle.tsx'
import { cx } from '../ui/cx.ts'
import { DocumentView } from './DocumentView.tsx'
import { TabBar, panelId, tabId } from './TabBar.tsx'
import styles from './EditorArea.module.css'
import { formatKeys } from '../lib/keys.ts'

function EmptyEditor() {
  const { recentFiles, openFile, requestNewNote, requestOpenFolder } = useApp()

  return (
    <EmptyState
      data-testid="empty-editor"
      icon={<Icon name="ai" size="lg" />}
      title={t('editor.empty')}
      description={t('editor.emptyHint')}
      actions={
        <>
          <Button variant="primary" icon={<Icon name="file-plus" size="sm" />} onClick={requestNewNote}>
            {t('editor.empty.newNote')}
          </Button>
          <Button variant="secondary" icon={<Icon name="folder-open" size="sm" />} onClick={requestOpenFolder}>
            {t('editor.empty.openFolder')}
          </Button>
        </>
      }
      extra={
        <div className={styles['emptyExtra']}>
          {recentFiles.length > 0 && (
            <div className={styles['recentBox']} data-testid="empty-recent-files">
              <p className={styles['recentTitle']}>{t('editor.empty.recentTitle')}</p>
              <ul className={styles['recentList']}>
                {recentFiles.map(path => (
                  <li key={path}>
                    <button type="button" className={styles['recentItem']} onClick={() => openFile(path, { focus: false })}>
                      <FileIcon kind={fileKind(path)} />
                      <span className={styles['recentName']}>{basename(path)}</span>
                      <span className={styles['recentPath']}>{path}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <details className={styles['shortcutsDetails']}>
            <summary>{t('editor.empty.shortcutsSummary')}</summary>
            <dl className={styles['keys']}>
              <dt>
                <kbd>{formatKeys('Ctrl+\\')}</kbd> / <kbd>{formatKeys('Ctrl+Shift+B')}</kbd>
              </dt>
              <dd>{t('editor.keys.side')}</dd>
              <dt>
                <kbd>{formatKeys('Ctrl+Alt+B')}</kbd>
              </dt>
              <dd>{t('editor.keys.agent')}</dd>
            </dl>
          </details>
        </div>
      }
    />
  )
}

function EditorGroupView({
  group,
  index,
  split,
  compact,
  groups,
}: {
  compact: boolean
  group: EditorGroup
  index: number
  split: boolean
  groups: readonly EditorGroup[]
}) {
  const { editor, dispatchEditor, workspaceStamp, pluginSnapshot } = useApp()
  const activeIndex = group.active === null ? -1 : group.tabs.indexOf(group.active)
  const focused = editor.activeGroup === group.id
  const docKey = `${workspaceStamp?.workspaceId ?? ''}:${workspaceStamp?.workspaceEpoch ?? 0}:${group.active ?? ''}`
  const visible = !compact || focused
  return (
    <section
      className={cx(styles['group'], focused && split && styles['focused'])}
      aria-label={t('editor.groupLabel', { n: index + 1 })}
      onFocusCapture={() => dispatchEditor({ type: 'focusGroup', group: group.id })}
      onPointerDownCapture={() => dispatchEditor({ type: 'focusGroup', group: group.id })}
    >
      <TabBar compact={compact} group={group} split={split} groups={groups} />
      <div
        role="tabpanel"
        id={panelId(group.id)}
        aria-labelledby={activeIndex >= 0 ? tabId(group.id, activeIndex) : undefined}
        className={styles['panel']}
      >
        {group.active === null ? (
          <EmptyEditor />
        ) : presetIdOfTab(group.active) !== undefined ? (
          <Suspense fallback={null}>
            <PresetEditor key={group.active} id={presetIdOfTab(group.active) ?? ''} />
          </Suspense>
        ) : pluginTabKeyOf(group.active) !== undefined ? (
          (() => {
            const key = pluginTabKeyOf(group.active)!
            const found = pluginSnapshot.tabs.find(t => t.pluginId === key.pluginId && t.tabId === key.tabId)
            return found ? <PluginTabView key={group.active} tab={found} /> : <EmptyEditor />
          })()
        ) : (
          <DocumentView key={docKey} path={group.active} visible={visible} />
        )}
      </div>
    </section>
  )
}

export function EditorArea({ geometry }: { geometry: ReturnType<typeof splitGeometry> }) {
  const { editor, layout, dispatchLayout } = useApp()
  const split = editor.groups.length > 1
  const compact = split && !geometry.canFit
  return (
    <div className={styles['area']} data-compact={compact}>
      {editor.groups.map((group, index) => {
        const divided = split && !compact && index === 0
        return (
          <Fragment key={group.id}>
            <div className={styles['slot']} hidden={compact && group.id !== editor.activeGroup}
              data-divided={divided} style={{ flex: divided ? `0 0 ${geometry.available * geometry.effectiveRatio + 1}px` : '1 1 0' }}>
              <EditorGroupView group={group} index={index} split={split} compact={compact} groups={editor.groups} />
            </div>
            {divided && (
              <ResizeHandle
                label={t('layout.resizeSplit')}
                value={layout.splitRatio}
                min={geometry.min}
                max={geometry.max}
                step={0.02}
                direction={1}
                unitsPerPixel={() => 1 / geometry.available}
                onChange={ratio => dispatchLayout({ type: 'splitRatio', ratio })}
                onReset={() => dispatchLayout({ type: 'splitRatio', ratio: 0.5 })}
                valueText={ratio => t('layout.percent', { n: Math.round(ratio * 100) })}
              />
            )}
          </Fragment>
        )
      })}
    </div>
  )
}
