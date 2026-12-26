import { Icon } from '../ui/Icon.tsx'
import { useState } from 'react'
import { PERMISSION_LABELS } from '@folio/plugin-sdk'
import type { PluginPermission, PluginSnapshot } from '@folio/plugin-sdk'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { Input } from '../ui/Input.tsx'
import { Select } from '../ui/Select.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import type { StatusTone } from '../ui/StatusBadge.tsx'
import type { WebPluginHost } from './host.ts'
import styles from './PluginsCard.module.css'

const STATE_INFO: Record<PluginSnapshot['effectiveState'], { labelKey: MessageKey; tone: StatusTone }> = {
  active: { labelKey: 'plug2.state.active', tone: 'success' },
  disabled: { labelKey: 'plug2.state.disabled', tone: 'neutral' },
  inactive_untrusted: { labelKey: 'plug2.state.inactive_untrusted', tone: 'warning' },
  incompatible: { labelKey: 'plug2.state.incompatible', tone: 'danger' },
  error: { labelKey: 'plug2.state.error', tone: 'danger' },
}

const PERM_LABEL_KEYS: Record<PluginPermission, MessageKey> = {
  'workspace:read': 'plug2.perm.workspace:read',
  'workspace:write': 'plug2.perm.workspace:write',
  'materials:read': 'plug2.perm.materials:read',
  'notes:read': 'plug2.perm.notes:read',
  commands: 'plug2.perm.commands',
  'ui:panel': 'plug2.perm.ui:panel',
  'ui:tab': 'plug2.perm.ui:tab',
  'ui:statusbar': 'plug2.perm.ui:statusbar',
  'ui:editorAction': 'plug2.perm.ui:editorAction',
  'editor:extend': 'plug2.perm.editor:extend',
  'media:extend': 'plug2.perm.media:extend',
  'reader:extend': 'plug2.perm.reader:extend',
  'agent:mcpTool': 'plug2.perm.agent:mcpTool',
  'ui:widget': 'plug2.perm.ui:widget',
  storage: 'plug2.perm.storage',
  network: 'plug2.perm.network',
}

function permissionLabel(perm: PluginPermission): string {
  const key = PERM_LABEL_KEYS[perm]
  return key !== undefined ? t(key) : (PERMISSION_LABELS[perm] ?? perm)
}

export function PluginsCard({
  host,
  snapshot,
  onChanged,
}: {
  host: WebPluginHost
  snapshot: ReturnType<WebPluginHost['getSnapshot']>
  onChanged(): void
}) {
  useLocale()
  const { client, toast } = useApp()
  const confirm = useConfirm()
  const [installPath, setInstallPath] = useState('')
  const [installMode, setInstallMode] = useState<'link' | 'managed'>('link')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)

  const handleInstall = async () => {
    const trimmed = installPath.trim()
    if (!trimmed) {
      toast(t('plug2.install.emptyPath'), 'warning')
      return
    }
    setInstalling(true)
    try {
      const res = await client.request('plugins/installLocal', {
        path: trimmed,
        mode: installMode,
      })
      setInstallPath('')
      toast(t('plug2.install.success', { name: res.plugin.manifest.name }), 'success')
      await host.refresh()
      onChanged()
    } catch (error) {
      toast(describeError(error), 'error')
    } finally {
      setInstalling(false)
    }
  }

  const handleToggle = async (plugin: PluginSnapshot, nextEnabled: boolean) => {
    let acknowledgeLocalCode = false
    if (nextEnabled && plugin.trustState === 'untrusted' && plugin.manifest.kind === 'code') {
      const perms =
        plugin.manifest.permissions.length > 0
          ? plugin.manifest.permissions.map(p => `• ${permissionLabel(p)}`).join('\n')
          : t('plug2.trust.noPerms')
      const choice = await confirm({
        title: t('plug2.trust.title', { name: plugin.manifest.name }),
        message: t('plug2.trust.message', { perms }),
        confirmLabel: t('plug2.trust.confirm'),
        danger: true,
      })
      if (choice !== 'confirm') return
      acknowledgeLocalCode = true
    }
    setBusyId(plugin.id)
    try {
      if (!nextEnabled) {
        const flushed = await host.flushSaveParticipants('plugin-unload', { pluginId: plugin.id })
        if (!flushed) {
          const choice = await confirm({
            title: t('editor.dirtyClose.title'),
            message: t('editor.dirtyClose.message', { name: plugin.manifest.name }),
            confirmLabel: t('common.retry'),
            secondaryLabel: t('editor.dirtyClose.discard'),
            danger: true,
          })
          if (choice === 'cancel') return
          if (choice === 'confirm' && !(await host.flushSaveParticipants('plugin-unload', { pluginId: plugin.id }))) {
            return
          }
        }
      }
      await client.request('plugins/setEnabled', {
        id: plugin.id,
        enabled: nextEnabled,
        acknowledgeLocalCode,
      })
      await host.refresh()
      onChanged()
      if (nextEnabled && plugin.workspaceEnabled === false) {
        toast(t('plug2.toggle.enabledWorkspaceDisabled', { name: plugin.manifest.name }), 'info')
      } else {
        toast(
          t(nextEnabled ? 'plug2.toggle.enabled' : 'plug2.toggle.disabled', { name: plugin.manifest.name }),
          'success',
        )
      }
    } catch (error) {
      toast(describeError(error), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const handleReload = async (plugin: PluginSnapshot) => {
    setBusyId(plugin.id)
    try {
      const flushed = await host.flushSaveParticipants('plugin-unload', { pluginId: plugin.id })
      if (!flushed) {
        const choice = await confirm({
          title: t('editor.dirtyClose.title'),
          message: t('editor.dirtyClose.message', { name: plugin.manifest.name }),
          confirmLabel: t('common.retry'),
          secondaryLabel: t('editor.dirtyClose.discard'),
          danger: true,
        })
        if (choice === 'cancel') return
        if (choice === 'confirm' && !(await host.flushSaveParticipants('plugin-unload', { pluginId: plugin.id }))) {
          return
        }
      }
      await client.request('plugins/reload', { id: plugin.id })
      await host.reloadOne(plugin.id)
      onChanged()
      toast(t('plug2.reload.success', { name: plugin.manifest.name }), 'success')
    } catch (error) {
      toast(describeError(error), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const handleUninstall = async (plugin: PluginSnapshot) => {
    const choice = await confirm({
      title: t('plug2.uninstall.title', { name: plugin.manifest.name }),
      message: t(plugin.source === 'link' ? 'plug2.uninstall.messageLink' : 'plug2.uninstall.messageManaged'),
      confirmLabel: t('plug2.uninstall.confirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setBusyId(plugin.id)
    try {
      await client.request('plugins/uninstall', { id: plugin.id })
      await host.refresh()
      onChanged()
      toast(t('plug2.uninstall.success', { name: plugin.manifest.name }), 'success')
    } catch (error) {
      toast(describeError(error), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const handlePickFolder = async () => {
    try {
      const picked = await client.request('workspace/pick', {})
      if (picked.status === 'picked' && picked.path) {
        setInstallPath(picked.path)
      } else if (picked.status === 'unavailable') {
        toast(t('plug2.pick.unavailable'), 'info')
      }
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }

  return (
    <div className={styles['card']} data-testid="plugins-settings-card">
      <p className={styles['notice']}>
        {t('plug2.noticePrefix')}<strong>{t('plug2.noticeStrong')}</strong>{t('plug2.noticeSuffix')}
      </p>

      <div className={styles['installBox']}>
        <div className={styles['installPathRow']}>
          <Input
            type="text"
            className={styles['pathInput']}
            aria-label={t('plug2.installPathLabel')}
            data-testid="plugin-install-path"
            placeholder={t('plug2.installPathPlaceholder')}
            value={installPath}
            onChange={e => setInstallPath(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void handleInstall()
              }
            }}
          />
          <Button variant="secondary" icon={<Icon name="folder-open" size="xs" />} disabled={installing} onClick={() => void handlePickFolder()}>
            {t('plug2.pickFolder')}
          </Button>
        </div>
        <div className={styles['installActionRow']}>
          <Select
            variant="field"
            className={styles['modeSelect']}
            ariaLabel={t('plug2.installModeLabel')}
            value={installMode}
            options={[
              { value: 'managed', label: t('plug2.installMode.managed') },
              { value: 'link', label: t('plug2.installMode.link') },
            ]}
            menuMinWidth={156}
            onChange={v => setInstallMode(v === 'managed' ? 'managed' : 'link')}
          />
          <Button variant="primary" busy={installing} data-testid="plugin-install-btn" onClick={() => void handleInstall()}>
            {t('plug2.installBtn')}
          </Button>
        </div>
      </div>

      {snapshot.errors.length > 0 && (
        <div className={styles['list']}>
          {snapshot.errors.map((err, i) => (
            <p key={`${err.path}:${i}`} className={styles['errorBox']} role="alert">
              {t('plug2.discoveryError', { path: err.path, message: err.message })}
            </p>
          ))}
        </div>
      )}

      {snapshot.plugins.length === 0 ? (
        <div className={styles['empty']}>
          <p>{t('plug2.empty')}</p>
        </div>
      ) : (
        <div className={styles['list']}>
          {snapshot.plugins.map(plugin => {
            const webErr = snapshot.webErrors.get(plugin.id)
            const stateInfo = STATE_INFO[plugin.effectiveState]
            const badge = webErr
              ? { label: t('plug2.state.webError'), tone: 'danger' as StatusTone }
              : { label: t(stateInfo.labelKey), tone: stateInfo.tone }
            const busy = busyId === plugin.id
            const canEnable = plugin.compatible && (plugin.effectiveState !== 'active')
            const isActive = plugin.effectiveState === 'active'
            return (
              <article key={plugin.id} className={styles['item']} data-testid={`plugin-item-${plugin.id}`}>
                <div className={styles['itemHead']}>
                  <div>
                    <div className={styles['titleLine']}>
                      <span className={styles['name']}>{plugin.manifest.name}</span>
                      <span className={styles['meta']}>v{plugin.manifest.version}</span>
                      <StatusBadge tone={badge.tone}>{badge.label}</StatusBadge>
                      <span className={styles['perm']}>
                        {t(plugin.manifest.kind === 'declarative' ? 'plug2.kind.declarative' : 'plug2.kind.code')}
                      </span>
                      <span className={styles['perm']}>
                        {t(plugin.source === 'builtin' ? 'plug2.source.builtin' : plugin.source === 'link' ? 'plug2.source.link' : 'plug2.source.managed')}
                      </span>
                    </div>
                    <div className={styles['meta']}>{plugin.id}</div>
                  </div>
                  <div className={styles['actions']}>
                    <Button
                      size="sm"
                      variant={isActive ? 'secondary' : 'primary'}
                      disabled={busy || (!isActive && !canEnable)}
                      data-testid={`plugin-toggle-${plugin.id}`}
                      onClick={() => void handleToggle(plugin, !isActive)}
                    >
                      {t(isActive ? 'plug2.action.disable' : plugin.trustState === 'untrusted' ? 'plug2.action.trustEnable' : 'plug2.action.enable')}
                    </Button>
                    {plugin.manifest.kind === 'code' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        title={t('plug2.action.reloadTitle')}
                        icon={<Icon name="refresh" size="xs" />}
                        onClick={() => void handleReload(plugin)}
                      >
                        {t('plug2.action.reload')}
                      </Button>
                    )}
                    {plugin.source !== 'builtin' && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        title={t('plug2.action.uninstallTitle')}
                        icon={<Icon name="trash" size="xs" />}
                        data-testid={`plugin-uninstall-${plugin.id}`}
                        onClick={() => void handleUninstall(plugin)}
                      >
                        {t('plug2.action.uninstall')}
                      </Button>
                    )}
                  </div>
                </div>
                <p className={styles['desc']}>{plugin.manifest.description}</p>
                {plugin.manifest.permissions.length > 0 && (
                  <ul className={styles['perms']} aria-label={t('plug2.permsLabel')}>
                    {plugin.manifest.permissions.map(perm => (
                      <li key={perm} className={styles['perm']} title={perm}>
                        {permissionLabel(perm)}
                      </li>
                    ))}
                  </ul>
                )}
                {!plugin.compatible && plugin.compatibilityReason && (
                  <p className={styles['errorBox']} role="alert">
                    {plugin.compatibilityReason}
                  </p>
                )}
                {!plugin.workspaceEnabled && (
                  <p className={styles['desc']}>{t('plug2.workspaceDisabled')}</p>
                )}
                {(plugin.lastError || webErr) && (
                  <p className={styles['errorBox']} role="alert">
                    {plugin.lastError ?? webErr}
                  </p>
                )}
              </article>
            )
          })}
        </div>
      )}
    </div>
  )
}
