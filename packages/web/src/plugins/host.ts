import { EditorState, StateEffect, StateField } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap } from '@codemirror/view'
import type { PluginLoadError, PluginPermission, PluginSnapshot } from '@folio/plugin-sdk'
import type {
  PluginExcerptFormatter,
  PluginPlayerCueActionSpec,
  PluginPlayerSideTabMountContext,
  PluginReaderSelectionActionSpec,
  PluginSelectionActionSpec,
  PluginSlashCommandSpec,
  WebPluginContext,
  WebPluginModule,
} from '@folio/plugin-sdk/web'
import type { GatewayClient } from '../gateway/client.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'

const SHARED_CM6 = Object.freeze({
  EditorState,
  EditorView,
  StateField,
  StateEffect,
  Decoration,
  WidgetType,
  ViewPlugin,
  keymap,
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
  readonly insertEditorText?: (text: string) => boolean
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
  readonly #slashCommands = new Map<string, RegisteredPluginSlashCommand>()
  readonly #selectionActions = new Map<string, RegisteredPluginSelectionAction>()
  readonly #playerSideTabs = new Map<string, RegisteredPluginPlayerSideTab>()
  readonly #playerCueActions = new Map<string, RegisteredPluginPlayerCueAction>()
  readonly #excerptFormatters = new Map<string, { pluginId: string; fn: PluginExcerptFormatter }>()
  readonly #readerSelectionActions = new Map<string, RegisteredPluginReaderSelectionAction>()
  readonly #listeners = new Set<() => void>()
  #plugins: PluginSnapshot[] = []
  #errors: PluginLoadError[] = []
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
      editorExtensions: [...this.#editorExtensions.values()].map(item => item.ext),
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

  #clearPluginRegistrations(id: string): void {
    for (const [k, v] of this.#panels) if (v.pluginId === id) this.#panels.delete(k)
    for (const [k, v] of this.#tabs) if (v.pluginId === id) this.#tabs.delete(k)
    for (const [k, v] of this.#statusItems) if (v.pluginId === id) this.#statusItems.delete(k)
    for (const [k, v] of this.#commands) if (v.pluginId === id) this.#commands.delete(k)
    for (const [k, v] of this.#editorActions) if (v.pluginId === id) this.#editorActions.delete(k)
    for (const [k, v] of this.#editorExtensions) if (v.pluginId === id) this.#editorExtensions.delete(k)
    for (const [k, v] of this.#slashCommands) if (v.pluginId === id) this.#slashCommands.delete(k)
    for (const [k, v] of this.#selectionActions) if (v.pluginId === id) this.#selectionActions.delete(k)
    for (const [k, v] of this.#playerSideTabs) if (v.pluginId === id) this.#playerSideTabs.delete(k)
    for (const [k, v] of this.#playerCueActions) if (v.pluginId === id) this.#playerCueActions.delete(k)
    for (const [k, v] of this.#excerptFormatters) if (v.pluginId === id) this.#excerptFormatters.delete(k)
    for (const [k, v] of this.#readerSelectionActions) if (v.pluginId === id) this.#readerSelectionActions.delete(k)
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
                  this.#emit()
                  return () => {
                    if (this.#editorExtensions.delete(key)) this.#emit()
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
                insertText: text => this.#cb.insertEditorText?.(text) ?? false,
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
