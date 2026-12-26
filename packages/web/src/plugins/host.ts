import { isolateHistory } from '@codemirror/commands'
import { syntaxTree } from '@codemirror/language'
import { EditorState, Facet, StateEffect, StateField } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap } from '@codemirror/view'
import type { PluginLoadError, PluginPermission, PluginSnapshot } from '@folio/plugin-sdk'
import type {
  PluginDocumentSavedEvent,
  PluginEditorImageWidgetSpec,
  PluginEditorInsertResult,
  PluginEditorInsertTarget,
  PluginEditorOverlaySpec,
  PluginExcerptFormatter,
  PluginPlayerCueActionSpec,
  PluginPlayerSideTabMountContext,
  PluginReaderSelectionActionSpec,
  PluginSaveParticipant,
  PluginSelectionActionSpec,
  PluginSlashCommandSpec,
  WebPluginContext,
  WebPluginModule,
} from '@folio/plugin-sdk/web'
import { indexMarkdownBlocks, normalizeDocText, resolveAnchorInBlocks } from '../editor/documentBlocks.ts'
import { docPathFacet } from '../editor/livePreview.ts'
import type { GatewayClient } from '../gateway/client.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'

const SHARED_CM6 = Object.freeze({
  EditorState,
  EditorView,
  Facet,
  StateField,
  StateEffect,
  Decoration,
  WidgetType,
  ViewPlugin,
  keymap,
  syntaxTree,
  isolateHistory,
  docPathFacet,
})

export interface RegisteredPluginPanel {
  readonly pluginId: string
  readonly panelId: string
  readonly title: string
  readonly icon: string
  readonly mount: (container: HTMLElement) => void | (() => void)
}

export interface RegisteredPluginStatusItem {
  readonly pluginId: string
  readonly itemId: string
  readonly text: string
  readonly title?: string
  readonly onClick?: () => void
}

export interface RegisteredPluginCommand {
  readonly pluginId: string
  readonly commandId: string
  readonly title: string
  readonly description?: string
  readonly shortcut?: string
  readonly run: (args?: unknown) => void | Promise<void>
}

export interface RegisteredPluginEditorAction {
  readonly pluginId: string
  readonly actionId: string
  readonly title: string
  readonly commandId: string
  readonly kinds: readonly ('markdown' | 'text')[]
  readonly active?: boolean
  readonly byDoc?: ReadonlyMap<string, { readonly active?: boolean; readonly title?: string }>
}

export interface RegisteredPluginEditorOverlay {
  readonly pluginId: string
  readonly overlayId: string
  readonly spec: PluginEditorOverlaySpec
}

export interface RegisteredPluginEditorImageWidget {
  readonly pluginId: string
  readonly widgetId: string
  readonly spec: PluginEditorImageWidgetSpec
}

export interface RegisteredPluginTab {
  readonly pluginId: string
  readonly tabId: string
  readonly title: string
  readonly icon?: string
  readonly mount: (container: HTMLElement) => void | (() => void)
}

export interface RegisteredPluginSlashCommand {
  readonly pluginId: string
  readonly spec: PluginSlashCommandSpec
}

export interface RegisteredPluginSelectionAction {
  readonly pluginId: string
  readonly spec: PluginSelectionActionSpec
}

export interface RegisteredPluginPlayerSideTab {
  readonly pluginId: string
  readonly tabId: string
  readonly title: string
  readonly mount: (container: HTMLElement, ctx: PluginPlayerSideTabMountContext) => void | (() => void)
}

export interface RegisteredPluginPlayerCueAction {
  readonly pluginId: string
  readonly spec: PluginPlayerCueActionSpec
}

export interface RegisteredPluginReaderSelectionAction {
  readonly pluginId: string
  readonly spec: PluginReaderSelectionActionSpec
}

export interface PluginHostSnapshot {
  readonly plugins: readonly PluginSnapshot[]
  readonly errors: readonly PluginLoadError[]
  readonly webErrors: ReadonlyMap<string, string>
  readonly panels: readonly RegisteredPluginPanel[]
  readonly tabs: readonly RegisteredPluginTab[]
  readonly statusItems: readonly RegisteredPluginStatusItem[]
  readonly commands: readonly RegisteredPluginCommand[]
  readonly editorActions: readonly RegisteredPluginEditorAction[]
  readonly editorExtensions: readonly Extension[]
  readonly editorOverlays: readonly RegisteredPluginEditorOverlay[]
  readonly editorImageWidgets: readonly RegisteredPluginEditorImageWidget[]
  readonly slashCommands: readonly RegisteredPluginSlashCommand[]
  readonly selectionActions: readonly RegisteredPluginSelectionAction[]
  readonly playerSideTabs: readonly RegisteredPluginPlayerSideTab[]
  readonly playerCueActions: readonly RegisteredPluginPlayerCueAction[]
  readonly excerptFormatters: readonly PluginExcerptFormatter[]
  readonly readerSelectionActions: readonly RegisteredPluginReaderSelectionAction[]
  readonly revision: number
}

interface HostCallbacks {
  readonly client: GatewayClient
  readonly getStamp: () => WorkspaceStamp | null
  readonly getActiveFile: () => string | null
  readonly getActiveFileText: () => string | null
  readonly openFile: (path: string, opts?: { line?: number }) => void
  readonly openPluginTab?: (pluginId: string, tabId: string) => void
  readonly captureInsertTarget?: (targetPath?: string) => PluginEditorInsertTarget | null
  readonly applyFrozenInsert?: (
    target: PluginEditorInsertTarget,
    text: string,
    options?: { readonly allowQueue?: boolean },
  ) => PluginEditorInsertResult
  readonly insertEditorText?: (text: string, options?: { readonly targetPath?: string }) => boolean
  readonly notify: (msg: string, tone?: 'info' | 'success' | 'warning' | 'error') => void
}

interface LoadedWebPlugin {
  readonly snapshot: PluginSnapshot
  readonly module: WebPluginModule
  readonly cleanups: Array<() => void | Promise<void>>
  readonly styleEl: HTMLLinkElement | null
}

function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export class WebPluginHost {
  readonly #cb: HostCallbacks
  readonly #loaded = new Map<string, LoadedWebPlugin>()
  readonly #webErrors = new Map<string, string>()
  readonly #panels = new Map<string, RegisteredPluginPanel>()
  readonly #tabs = new Map<string, RegisteredPluginTab>()
  readonly #statusItems = new Map<string, RegisteredPluginStatusItem>()
  readonly #commands = new Map<string, RegisteredPluginCommand>()
  readonly #editorActions = new Map<string, RegisteredPluginEditorAction>()
  readonly #editorExtensions = new Map<string, { pluginId: string; ext: Extension }>()
  readonly #editorOverlays = new Map<string, RegisteredPluginEditorOverlay>()
  readonly #editorImageWidgets = new Map<string, RegisteredPluginEditorImageWidget>()
  readonly #slashCommands = new Map<string, RegisteredPluginSlashCommand>()
  readonly #selectionActions = new Map<string, RegisteredPluginSelectionAction>()
  readonly #playerSideTabs = new Map<string, RegisteredPluginPlayerSideTab>()
  readonly #playerCueActions = new Map<string, RegisteredPluginPlayerCueAction>()
  readonly #excerptFormatters = new Map<string, { pluginId: string; fn: PluginExcerptFormatter }>()
  readonly #readerSelectionActions = new Map<string, RegisteredPluginReaderSelectionAction>()
  readonly #activeFileListeners = new Map<string, { pluginId: string; fn: (path: string | null) => void }>()
  readonly #workspaceListeners = new Map<string, { pluginId: string; fn: (workspaceKey: string | null) => void }>()
  readonly #documentSavedListeners = new Map<string, { pluginId: string; fn: (event: PluginDocumentSavedEvent) => void | Promise<void> }>()
  readonly #saveParticipants = new Map<string, { pluginId: string; participant: PluginSaveParticipant }>()
  readonly #listeners = new Set<() => void>()
  #plugins: PluginSnapshot[] = []
  #errors: PluginLoadError[] = []
  #workspaceKey: string | null = null
  #cachedEditorExtensions: readonly Extension[] = []
  #cachedEditorOverlays: readonly RegisteredPluginEditorOverlay[] = []
  #cachedEditorImageWidgets: readonly RegisteredPluginEditorImageWidget[] = []
  #revision = 0
  #syncSeq = 0
  #extSeq = 0
  #cachedSnapshot: PluginHostSnapshot

  constructor(callbacks: HostCallbacks) {
    this.#cb = callbacks
    this.#cachedSnapshot = this.#buildSnapshot()
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot(): PluginHostSnapshot {
    return this.#cachedSnapshot
  }

  #buildSnapshot(): PluginHostSnapshot {
    return {
      plugins: this.#plugins,
      errors: this.#errors,
      webErrors: new Map(this.#webErrors),
      panels: [...this.#panels.values()],
      tabs: [...this.#tabs.values()],
      statusItems: [...this.#statusItems.values()],
      commands: [...this.#commands.values()],
      editorActions: [...this.#editorActions.values()],
      editorExtensions: this.#cachedEditorExtensions,
      editorOverlays: this.#cachedEditorOverlays,
      editorImageWidgets: this.#cachedEditorImageWidgets,
      slashCommands: [...this.#slashCommands.values()],
      selectionActions: [...this.#selectionActions.values()],
      playerSideTabs: [...this.#playerSideTabs.values()],
      playerCueActions: [...this.#playerCueActions.values()],
      excerptFormatters: [...this.#excerptFormatters.values()].map(item => item.fn),
      readerSelectionActions: [...this.#readerSelectionActions.values()],
      revision: this.#revision,
    }
  }

  #emit(): void {
    this.#revision += 1
    this.#cachedSnapshot = this.#buildSnapshot()
    for (const fn of this.#listeners) fn()
  }

  #rebuildEditorExtensions(): void {
    this.#cachedEditorExtensions = [...this.#editorExtensions.values()].map(item => item.ext)
  }

  #rebuildEditorOverlays(): void {
    this.#cachedEditorOverlays = [...this.#editorOverlays.values()]
  }

  #rebuildEditorImageWidgets(): void {
    this.#cachedEditorImageWidgets = [...this.#editorImageWidgets.values()]
  }

  #clearPluginRegistrations(id: string): void {
    for (const [k, v] of this.#panels) if (v.pluginId === id) this.#panels.delete(k)
    for (const [k, v] of this.#tabs) if (v.pluginId === id) this.#tabs.delete(k)
    for (const [k, v] of this.#statusItems) if (v.pluginId === id) this.#statusItems.delete(k)
    for (const [k, v] of this.#commands) if (v.pluginId === id) this.#commands.delete(k)
    for (const [k, v] of this.#editorActions) if (v.pluginId === id) this.#editorActions.delete(k)
    let extChanged = false
    for (const [k, v] of this.#editorExtensions) if (v.pluginId === id) { this.#editorExtensions.delete(k); extChanged = true }
    if (extChanged) this.#rebuildEditorExtensions()
    let ovlChanged = false
    for (const [k, v] of this.#editorOverlays) if (v.pluginId === id) { this.#editorOverlays.delete(k); ovlChanged = true }
    if (ovlChanged) this.#rebuildEditorOverlays()
    let imgwChanged = false
    for (const [k, v] of this.#editorImageWidgets) if (v.pluginId === id) { this.#editorImageWidgets.delete(k); imgwChanged = true }
    if (imgwChanged) this.#rebuildEditorImageWidgets()
    for (const [k, v] of this.#slashCommands) if (v.pluginId === id) this.#slashCommands.delete(k)
    for (const [k, v] of this.#selectionActions) if (v.pluginId === id) this.#selectionActions.delete(k)
    for (const [k, v] of this.#playerSideTabs) if (v.pluginId === id) this.#playerSideTabs.delete(k)
    for (const [k, v] of this.#playerCueActions) if (v.pluginId === id) this.#playerCueActions.delete(k)
    for (const [k, v] of this.#excerptFormatters) if (v.pluginId === id) this.#excerptFormatters.delete(k)
    for (const [k, v] of this.#readerSelectionActions) if (v.pluginId === id) this.#readerSelectionActions.delete(k)
    for (const [k, v] of this.#activeFileListeners) if (v.pluginId === id) this.#activeFileListeners.delete(k)
    for (const [k, v] of this.#workspaceListeners) if (v.pluginId === id) this.#workspaceListeners.delete(k)
    for (const [k, v] of this.#documentSavedListeners) if (v.pluginId === id) this.#documentSavedListeners.delete(k)
    for (const [k, v] of this.#saveParticipants) if (v.pluginId === id) this.#saveParticipants.delete(k)
  }

  notifyActiveFileChanged(path: string | null): void {
    for (const item of [...this.#activeFileListeners.values()]) {
      try {
        item.fn(path)
      } catch (error) {
        console.warn('[folio:plugin]', item.pluginId, 'onActiveFileChange failed:', error instanceof Error ? error.message : String(error))
      }
    }
  }

  async notifyDocumentSaved(info: {
    readonly docPath: string
    readonly text: string
    readonly mtimeMs: number
    readonly reason: 'manual' | 'autosave' | 'ai' | 'restore'
  }): Promise<void> {
    if (this.#documentSavedListeners.size === 0) return
    const normalized = normalizeDocText(info.text)
    let cachedBlocks: ReturnType<typeof indexMarkdownBlocks> | null = null
    const getBlocks = () => {
      if (cachedBlocks === null) cachedBlocks = indexMarkdownBlocks(normalized)
      return cachedBlocks
    }
    const event: PluginDocumentSavedEvent = {
      docPath: info.docPath,
      text: info.text,
      mtimeMs: info.mtimeMs,
      reason: info.reason,
      getBlocks,
      resolveAnchor: (anchor, opts) => resolveAnchorInBlocks(anchor, getBlocks(), normalized, opts),
    }
    for (const item of [...this.#documentSavedListeners.values()]) {
      try {
        await item.fn(event)
      } catch (error) {
        console.warn('[folio:plugin]', item.pluginId, 'onDocumentSaved failed:', error instanceof Error ? error.message : String(error))
      }
    }
  }

  notifyWorkspaceChanged(workspaceKey: string | null): void {
    if (workspaceKey === this.#workspaceKey) return
    this.#workspaceKey = workspaceKey
    let actionsChanged = false
    for (const [key, act] of this.#editorActions) {
      if (act.byDoc !== undefined && act.byDoc.size > 0) {
        const { byDoc: _removed, ...rest } = act
        this.#editorActions.set(key, rest)
        actionsChanged = true
      }
    }
    if (actionsChanged) this.#emit()
    for (const item of [...this.#workspaceListeners.values()]) {
      try {
        item.fn(workspaceKey)
      } catch (error) {
        console.warn('[folio:plugin]', item.pluginId, 'onWorkspaceChange failed:', error instanceof Error ? error.message : String(error))
      }
    }
  }

  async flushSaveParticipants(
    reason: 'workspace-switch' | 'doc-close' | 'plugin-unload',
    options: { readonly docPath?: string; readonly pluginId?: string } = {},
  ): Promise<boolean> {
    let allOk = true
    for (const item of [...this.#saveParticipants.values()]) {
      if (options.pluginId !== undefined && item.pluginId !== options.pluginId) continue
      try {
        const res = await item.participant.flush(reason, options.docPath)
        if (res === false) allOk = false
      } catch (error) {
        allOk = false
        console.warn(
          '[folio:plugin]',
          item.pluginId,
          `saveParticipant(${reason}) failed:`,
          error instanceof Error ? error.message : String(error),
        )
      }
    }
    return allOk
  }

  async refresh(): Promise<void> {
    const seq = ++this.#syncSeq
    let res: { plugins: PluginSnapshot[]; errors: PluginLoadError[]; revision: number }
    try {
      res = await this.#cb.client.request('plugins/list', {})
    } catch {
      return
    }
    if (seq !== this.#syncSeq) return
    this.#plugins = res.plugins
    this.#errors = res.errors

    const activeWebIds = new Set(
      res.plugins.filter(p => p.effectiveState === 'active' && p.hasWebEntry).map(p => p.id),
    )

    for (const id of [...this.#loaded.keys()]) {
      if (!activeWebIds.has(id)) {
        await this.#unload(id)
      }
    }
    for (const snap of res.plugins) {
      if (snap.effectiveState !== 'active' || !snap.hasWebEntry) continue
      const existing = this.#loaded.get(snap.id)
      if (existing && existing.snapshot.manifest.version === snap.manifest.version && existing.snapshot.path === snap.path) {
        continue
      }
      if (existing) await this.#unload(snap.id)
      await this.#loadOne(snap)
    }
    this.#emit()
  }

  async reloadOne(id: string): Promise<void> {
    await this.#unload(id)
    await this.refresh()
  }

  async #unload(id: string): Promise<void> {
    const entry = this.#loaded.get(id)
    this.#loaded.delete(id)
    this.#webErrors.delete(id)
    this.#clearPluginRegistrations(id)
    if (!entry) return
    try {
      await entry.module.deactivate?.()
    } catch {
      // ignore deactivate errors
    }
    for (const cleanup of entry.cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        // ignore cleanup errors
      }
    }
    entry.styleEl?.remove()
  }

  async #loadOne(snap: PluginSnapshot): Promise<void> {
    const webEntry = snap.manifest.entry?.web
    if (!webEntry) return
    const cleanWeb = webEntry.replace(/^\.\//, '')
    const moduleUrl = `/api/plugins/${encodeURIComponent(snap.id)}/${cleanWeb}?rev=${Date.now()}`

    let styleEl: HTMLLinkElement | null = null
    if (snap.hasStyleEntry && snap.manifest.entry?.style) {
      const cleanStyle = snap.manifest.entry.style.replace(/^\.\//, '')
      styleEl = document.createElement('link')
      styleEl.rel = 'stylesheet'
      styleEl.href = `/api/plugins/${encodeURIComponent(snap.id)}/${cleanStyle}?rev=${Date.now()}`
      styleEl.dataset['folioPlugin'] = snap.id
      document.head.append(styleEl)
    }

    const cleanups: Array<() => void | Promise<void>> = []
    const perms = new Set<PluginPermission>(snap.manifest.permissions)
    const has = (p: PluginPermission) => perms.has(p)

    try {
      const mod = (await import(/* @vite-ignore */ moduleUrl)) as Partial<WebPluginModule>
      if (typeof mod.activate !== 'function') {
        throw new Error(t('plug2.host.missingActivate'))
      }

      const ctx: WebPluginContext = {
        pluginId: snap.id,
        manifest: snap.manifest,
        permissions: perms,
        activeFile: () => this.#cb.getActiveFile(),
        activeFileText: () => this.#cb.getActiveFileText(),
        workspaceKey: () => this.#workspaceKey,
        onActiveFileChange: listener => {
          const key = `${snap.id}:af:${++this.#extSeq}`
          this.#activeFileListeners.set(key, { pluginId: snap.id, fn: listener })
          return () => {
            this.#activeFileListeners.delete(key)
          }
        },
        onWorkspaceChange: listener => {
          const key = `${snap.id}:ws:${++this.#extSeq}`
          this.#workspaceListeners.set(key, { pluginId: snap.id, fn: listener })
          return () => {
            this.#workspaceListeners.delete(key)
          }
        },
        registerSaveParticipant: participant => {
          const key = `${snap.id}:sp:${++this.#extSeq}`
          this.#saveParticipants.set(key, { pluginId: snap.id, participant })
          return () => {
            this.#saveParticipants.delete(key)
          }
        },
        onDocumentSaved: listener => {
          const key = `${snap.id}:ds:${++this.#extSeq}`
          this.#documentSavedListeners.set(key, { pluginId: snap.id, fn: listener })
          return () => {
            this.#documentSavedListeners.delete(key)
          }
        },
        setEditorActionState: (actionId, next) => {
          if (!has('ui:editorAction')) return
          const key = `${snap.id}:${actionId}`
          const current = this.#editorActions.get(key)
          if (current === undefined) return
          if (next.resetDocs === true) {
            const { byDoc: _removed, ...base } = current
            const updated: RegisteredPluginEditorAction = {
              ...base,
              ...(next.title === undefined ? {} : { title: next.title }),
              ...(next.active === undefined ? {} : { active: next.active }),
            }
            const hadDocs = current.byDoc !== undefined && current.byDoc.size > 0
            if (!hadDocs && updated.title === current.title && updated.active === current.active) return
            this.#editorActions.set(key, updated)
            this.#emit()
            return
          }
          if (next.docPath !== undefined) {
            const prevDoc = current.byDoc?.get(next.docPath)
            const nextDoc = {
              ...(prevDoc ?? {}),
              ...(next.title === undefined ? {} : { title: next.title }),
              ...(next.active === undefined ? {} : { active: next.active }),
            }
            if (prevDoc?.title === nextDoc.title && prevDoc?.active === nextDoc.active) return
            const nextMap = new Map(current.byDoc ?? [])
            nextMap.set(next.docPath, nextDoc)
            this.#editorActions.set(key, { ...current, byDoc: nextMap })
            this.#emit()
            return
          }
          const updated: RegisteredPluginEditorAction = {
            ...current,
            ...(next.title === undefined ? {} : { title: next.title }),
            ...(next.active === undefined ? {} : { active: next.active }),
          }
          if (updated.title === current.title && updated.active === current.active) return
          this.#editorActions.set(key, updated)
          this.#emit()
        },
        notify: (msg, tone = 'info') => this.#cb.notify(msg, tone),
        openFile: (relPath, opts) => this.#cb.openFile(relPath, opts),
        openTab: tabId => this.#cb.openPluginTab?.(snap.id, tabId),
        runServerCommand: async (commandId, args) => {
          const stamp = this.#cb.getStamp()
          const res = await this.#cb.client.request('plugins/command', {
            id: snap.id,
            command: commandId,
            args,
            ...(stamp ?? {}),
          })
          return res.result
        },
        downloadTextFile,
        ...(has('storage')
          ? {
              storage: {
                get: async <T = unknown>(key: string) => {
                  const res = await this.#cb.client.request('plugins/storage/get', { pluginId: snap.id, key })
                  return res.value as T | undefined
                },
                set: async (key: string, value: unknown) => {
                  await this.#cb.client.request('plugins/storage/set', { pluginId: snap.id, key, value })
                },
              },
            }
          : {}),
        ...(has('editor:extend')
          ? {
              editor: {
                cm: SHARED_CM6,
                registerExtension: extension => {
                  const key = `${snap.id}:ext:${++this.#extSeq}`
                  this.#editorExtensions.set(key, { pluginId: snap.id, ext: extension as Extension })
                  this.#rebuildEditorExtensions()
                  this.#emit()
                  return () => {
                    if (this.#editorExtensions.delete(key)) {
                      this.#rebuildEditorExtensions()
                      this.#emit()
                    }
                  }
                },
                registerSlashCommand: spec => {
                  const key = `${snap.id}:slash:${spec.id}`
                  this.#slashCommands.set(key, { pluginId: snap.id, spec })
                  this.#emit()
                  return () => {
                    if (this.#slashCommands.delete(key)) this.#emit()
                  }
                },
                registerSelectionAction: spec => {
                  const key = `${snap.id}:sel:${spec.id}`
                  this.#selectionActions.set(key, { pluginId: snap.id, spec })
                  this.#emit()
                  return () => {
                    if (this.#selectionActions.delete(key)) this.#emit()
                  }
                },
                registerOverlay: (overlayId, spec) => {
                  const key = `${snap.id}:ovl:${overlayId}`
                  this.#editorOverlays.set(key, { pluginId: snap.id, overlayId, spec })
                  this.#rebuildEditorOverlays()
                  this.#emit()
                  return () => {
                    if (this.#editorOverlays.delete(key)) {
                      this.#rebuildEditorOverlays()
                      this.#emit()
                    }
                  }
                },
                registerImageWidget: (widgetId, spec) => {
                  const key = `${snap.id}:imgw:${widgetId}`
                  this.#editorImageWidgets.set(key, { pluginId: snap.id, widgetId, spec })
                  this.#rebuildEditorImageWidgets()
                  this.#emit()
                  return () => {
                    if (this.#editorImageWidgets.delete(key)) {
                      this.#rebuildEditorImageWidgets()
                      this.#emit()
                    }
                  }
                },
                captureInsertTarget: targetPath => this.#cb.captureInsertTarget?.(targetPath) ?? null,
                applyFrozenInsert: (target, text, opts) =>
                  this.#cb.applyFrozenInsert?.(target, text, opts) ?? { ok: false, status: 'unavailable' },
                insertText: (text, opts) => this.#cb.insertEditorText?.(text, opts) ?? false,
              },
            }
          : {}),
        ...(has('media:extend')
          ? {
              player: {
                registerSideTab: (tabId, options) => {
                  const key = `${snap.id}:ptab:${tabId}`
                  this.#playerSideTabs.set(key, { pluginId: snap.id, tabId, title: options.title, mount: options.mount })
                  this.#emit()
                  return () => {
                    if (this.#playerSideTabs.delete(key)) this.#emit()
                  }
                },
                registerCueAction: spec => {
                  const key = `${snap.id}:pcue:${spec.id}`
                  this.#playerCueActions.set(key, { pluginId: snap.id, spec })
                  this.#emit()
                  return () => {
                    if (this.#playerCueActions.delete(key)) this.#emit()
                  }
                },
                registerExcerptFormatter: fn => {
                  const key = `${snap.id}:pexcerpt:${++this.#extSeq}`
                  this.#excerptFormatters.set(key, { pluginId: snap.id, fn })
                  this.#emit()
                  return () => {
                    if (this.#excerptFormatters.delete(key)) this.#emit()
                  }
                },
              },
            }
          : {}),
        ...(has('reader:extend')
          ? {
              reader: {
                registerSelectionAction: spec => {
                  const key = `${snap.id}:rsel:${spec.id}`
                  this.#readerSelectionActions.set(key, { pluginId: snap.id, spec })
                  this.#emit()
                  return () => {
                    if (this.#readerSelectionActions.delete(key)) this.#emit()
                  }
                },
              },
            }
          : {}),
        registerCommand: (commandId, handler) => {
          if (!has('commands')) throw new Error(`Plugin ${snap.id} lacks commands permission`)
          const decl = snap.manifest.contributes.commands.find(c => c.id === commandId)
          const key = `${snap.id}:${commandId}`
          this.#commands.set(key, {
            pluginId: snap.id,
            commandId,
            title: decl?.title ?? commandId,
            ...(decl?.description === undefined ? {} : { description: decl.description }),
            ...(decl?.shortcut === undefined ? {} : { shortcut: decl.shortcut }),
            run: handler,
          })
          this.#emit()
          return () => {
            if (this.#commands.get(key)?.run === handler) {
              this.#commands.delete(key)
              this.#emit()
            }
          }
        },
        registerPanel: (panelId, mount) => {
          if (!has('ui:panel')) throw new Error(`Plugin ${snap.id} lacks ui:panel permission`)
          const decl = snap.manifest.contributes.panels.find(p => p.id === panelId)
          const key = `${snap.id}:${panelId}`
          this.#panels.set(key, {
            pluginId: snap.id,
            panelId,
            title: decl?.title ?? panelId,
            icon: decl?.icon ?? 'puzzle',
            mount,
          })
          this.#emit()
          return () => {
            if (this.#panels.get(key)?.mount === mount) {
              this.#panels.delete(key)
              this.#emit()
            }
          }
        },
        registerTab: (tabId, options) => {
          if (!has('ui:tab')) throw new Error(`Plugin ${snap.id} lacks ui:tab permission`)
          const key = `${snap.id}:${tabId}`
          this.#tabs.set(key, {
            pluginId: snap.id,
            tabId,
            title: options.title,
            ...(options.icon === undefined ? {} : { icon: options.icon }),
            mount: options.mount,
          })
          this.#emit()
          return () => {
            if (this.#tabs.get(key)?.mount === options.mount) {
              this.#tabs.delete(key)
              this.#emit()
            }
          }
        },
        registerStatusBar: (itemId, initial) => {
          if (!has('ui:statusbar')) throw new Error(`Plugin ${snap.id} lacks ui:statusbar permission`)
          const key = `${snap.id}:${itemId}`
          this.#statusItems.set(key, { pluginId: snap.id, itemId, ...initial })
          this.#emit()
          return {
            update: next => {
              if (!this.#statusItems.has(key)) return
              this.#statusItems.set(key, { pluginId: snap.id, itemId, ...next })
              this.#emit()
            },
            dispose: () => {
              if (this.#statusItems.delete(key)) this.#emit()
            },
          }
        },
        onDispose: cb => cleanups.push(cb),
      }

      if (has('ui:editorAction')) {
        for (const action of snap.manifest.contributes.editorActions) {
          this.#editorActions.set(`${snap.id}:${action.id}`, {
            pluginId: snap.id,
            actionId: action.id,
            title: action.title,
            commandId: action.command,
            kinds: action.kinds,
          })
        }
      }

      await mod.activate(ctx)
      this.#webErrors.delete(snap.id)
      this.#loaded.set(snap.id, { snapshot: snap, module: mod as WebPluginModule, cleanups, styleEl })
    } catch (error) {
      styleEl?.remove()
      for (const cleanup of cleanups.reverse()) {
        try { await cleanup() } catch { /* ignore */ }
      }
      this.#clearPluginRegistrations(snap.id)
      this.#webErrors.set(snap.id, error instanceof Error ? error.message : String(error))
    }
  }

  async runCommand(pluginId: string, commandId: string, args?: unknown): Promise<void> {
    const webCmd = this.#commands.get(`${pluginId}:${commandId}`)
    if (webCmd) {
      await webCmd.run(args)
      return
    }
    const stamp = this.#cb.getStamp()
    await this.#cb.client.request('plugins/command', { id: pluginId, command: commandId, args, ...(stamp ?? {}) })
  }

  async dispose(): Promise<void> {
    for (const id of [...this.#loaded.keys()]) {
      await this.#unload(id)
    }
    this.#listeners.clear()
  }
}
