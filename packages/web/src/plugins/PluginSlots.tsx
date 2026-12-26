import { Component, useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import type { PluginEditorAnchorService, PluginEditorOverlayContext, PluginPlayerSideTabMountContext } from '@folio/plugin-sdk/web'
import { t } from '../i18n/index.ts'
import { Icon } from '../ui/Icon.tsx'
import { PanelHeader } from '../ui/PanelHeader.tsx'
import type {
  RegisteredPluginEditorOverlay,
  RegisteredPluginPanel,
  RegisteredPluginPlayerSideTab,
  RegisteredPluginTab,
} from './host.ts'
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

function PluginEditorOverlayItem({
  overlay,
  docPath,
  mode,
  scrollEl,
  contentEl,
  wideMode,
  layoutSignal,
  anchors,
}: {
  overlay: RegisteredPluginEditorOverlay
  docPath: string
  mode: 'edit' | 'preview'
  scrollEl: HTMLElement
  contentEl: HTMLElement
  wideMode: boolean
  layoutSignal: number
  anchors?: PluginEditorAnchorService | undefined
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const wideModeRef = useRef(wideMode)
  wideModeRef.current = wideMode
  const listenersRef = useRef<Set<() => void>>(new Set())

  useEffect(() => {
    const el = hostRef.current
    if (!el) return
    const listeners = listenersRef.current
    const notifyLayout = () => {
      for (const fn of [...listeners]) {
        try {
          fn()
        } catch (error) {
          console.warn('[folio:plugin]', overlay.pluginId, `editorOverlay(${overlay.overlayId}) layout listener failed:`, error instanceof Error ? error.message : String(error))
        }
      }
    }
    const overlayCtx: PluginEditorOverlayContext = {
      docPath,
      mode,
      scrollEl,
      contentEl,
      get wideMode() {
        return wideModeRef.current
      },
      onLayoutChange: listener => {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
      ...(anchors === undefined ? {} : { anchors }),
    }
    let cleanup: void | (() => void)
    try {
      cleanup = overlay.spec.mount(el, overlayCtx)
    } catch (error) {
      console.warn('[folio:plugin]', overlay.pluginId, `editorOverlay(${overlay.overlayId}) mount failed:`, error instanceof Error ? error.message : String(error))
    }
    const unsubAnchorLayout = anchors?.onLayoutChange(notifyLayout)
    let ro: ResizeObserver | undefined
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(notifyLayout)
      ro.observe(scrollEl)
      ro.observe(contentEl)
    }
    const onMediaLoad = (event: Event) => {
      if (event.target instanceof HTMLImageElement) notifyLayout()
    }
    contentEl.addEventListener('load', onMediaLoad, true)
    return () => {
      contentEl.removeEventListener('load', onMediaLoad, true)
      unsubAnchorLayout?.()
      ro?.disconnect()
      listeners.clear()
      try {
        cleanup?.()
      } catch (error) {
        console.warn('[folio:plugin]', overlay.pluginId, `editorOverlay(${overlay.overlayId}) cleanup failed:`, error instanceof Error ? error.message : String(error))
      }
      el.replaceChildren()
    }
  }, [overlay, docPath, mode, scrollEl, contentEl, anchors])

  useEffect(() => {
    for (const fn of [...listenersRef.current]) {
      try {
        fn()
      } catch (error) {
        console.warn('[folio:plugin]', overlay.pluginId, `editorOverlay(${overlay.overlayId}) layout signal failed:`, error instanceof Error ? error.message : String(error))
      }
    }
  }, [layoutSignal, wideMode, overlay.overlayId, overlay.pluginId])

  return (
    <PluginSlotBoundary pluginId={overlay.pluginId}>
      <div
        ref={hostRef}
        className={styles['overlayLayer']}
        data-plugin-overlay-layer=""
        data-testid={`plugin-editor-overlay-${overlay.pluginId}-${overlay.overlayId}`}
      />
    </PluginSlotBoundary>
  )
}

export function PluginEditorOverlaySlot({
  overlays,
  docPath,
  mode,
  scrollEl,
  contentEl,
  wideMode,
  visible = true,
  layoutSignal = 0,
  anchors,
}: {
  overlays: readonly RegisteredPluginEditorOverlay[]
  docPath: string
  mode: 'edit' | 'preview'
  scrollEl: HTMLElement | null
  contentEl: HTMLElement | null
  wideMode: boolean
  visible?: boolean
  layoutSignal?: number
  anchors?: PluginEditorAnchorService | undefined
}) {
  if (!visible || scrollEl === null || contentEl === null || overlays.length === 0) return null
  const active = overlays.filter(item => item.spec.modes === undefined || item.spec.modes.includes(mode))
  if (active.length === 0) return null
  return (
    <>
      {active.map(item => (
        <PluginEditorOverlayItem
          key={`${item.pluginId}:${item.overlayId}`}
          overlay={item}
          docPath={docPath}
          mode={mode}
          scrollEl={scrollEl}
          contentEl={contentEl}
          wideMode={wideMode}
          layoutSignal={layoutSignal}
          anchors={anchors}
        />
      ))}
    </>
  )
}
