import { Component, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { PluginPlayerSideTabMountContext } from '@folio/plugin-sdk/web'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import type { RegisteredPluginPanel, RegisteredPluginPlayerSideTab, RegisteredPluginTab } from './host.ts'
import styles from './PluginSlots.module.css'

interface BoundaryState {
  error: string | null
}

class PluginSlotBoundary extends Component<{ pluginId: string; children: ReactNode }, BoundaryState> {
  override state: BoundaryState = { error: null }

  static getDerivedStateFromError(err: unknown): BoundaryState {
    return { error: err instanceof Error ? err.message : String(err) }
  }

  override componentDidCatch(): void {
    // Error is rendered inline in the isolated slot so Folio core keeps running.
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div role="alert" className={styles['error']}>
          {t('plugin.renderError', { id: this.props.pluginId, error: this.state.error })}
        </div>
      )
    }
    return this.props.children
  }
}

export function PluginPanelView({ panel }: { panel: RegisteredPluginPanel }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const errRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cleanup: void | (() => void)
    try {
      cleanup = panel.mount(el)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (errRef.current) errRef.current.textContent = t('plugin.panelMountError', { id: panel.pluginId, error: msg })
    }
    return () => {
      try {
        cleanup?.()
      } catch {
        // ignore cleanup error
      }
      el.replaceChildren()
    }
  }, [panel])

  return (
    <PluginSlotBoundary pluginId={panel.pluginId}>
      <PanelHeader title={panel.title} icon={<Icon name="plugin" size="sm" />} />
      <div ref={errRef} role="alert" className={styles['errorInline']} />
      <div ref={hostRef} className={styles['host']} />
    </PluginSlotBoundary>
  )
}

export function PluginTabView({ tab }: { tab: RegisteredPluginTab }) {
  const hostRef = useRef<HTMLDivElement>(null)
  const errRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cleanup: void | (() => void)
    try {
      cleanup = tab.mount(el)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (errRef.current) errRef.current.textContent = t('plugin.tabMountError', { id: tab.pluginId, error: msg })
    }
    return () => {
      try {
        cleanup?.()
      } catch {
        // ignore cleanup error
      }
      el.replaceChildren()
    }
  }, [tab])

  return (
    <PluginSlotBoundary pluginId={tab.pluginId}>
      <div ref={errRef} role="alert" className={styles['errorInline']} />
      <div ref={hostRef} className={styles['host']} data-testid={`plugin-tab-${tab.pluginId}-${tab.tabId}`} />
    </PluginSlotBoundary>
  )
}

export function PluginPlayerSideTabView({
  tab,
  mountContext,
}: {
  tab: RegisteredPluginPlayerSideTab
  mountContext: PluginPlayerSideTabMountContext
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const errRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    let cleanup: void | (() => void)
    try {
      cleanup = tab.mount(el, mountContext)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (errRef.current) errRef.current.textContent = t('plugin.playerMountError', { id: tab.pluginId, error: msg })
    }
    return () => {
      try {
        cleanup?.()
      } catch {
        // ignore cleanup error
      }
      el.replaceChildren()
    }
  }, [tab, mountContext])

  return (
    <PluginSlotBoundary pluginId={tab.pluginId}>
      <div ref={errRef} role="alert" className={styles['errorInline']} />
      <div ref={hostRef} className={styles['host']} />
    </PluginSlotBoundary>
  )
}
