import * as fs from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Context } from '@cordisjs/core'
import {
  PLUGIN_ID_RE,
  PluginPermissionError,
} from '@folio/plugin-sdk'
import type {
  PluginLoadError,
  PluginPermission,
  PluginSnapshot,
} from '@folio/plugin-sdk'
import type {
  PluginCommandHandler,
  PluginMcpToolSpec,
  ServerPluginContext,
  ServerPluginModule,
} from '@folio/plugin-sdk/server'
import { isStrictlyInside } from '../fs/containment.ts'
import type { HostRuntime } from '../host/index.ts'
import type { MaterialStore } from '../media/materials.ts'
import type { NotesService } from '../notes/service.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { assertNotInsideRealFolio, isFolioInternalPath } from '../workspace/guard.ts'
import { DEFAULT_WORKSPACE_LIMITS, WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import { WORKSPACE_PRESET_KINDS, type PresetFile } from '@folio/shared'
import type { PresetKind } from '@folio/protocol'
import {
  PluginRegistryStore,
  readPluginManifestFromDir,
  readRealPluginEntry,
} from './registry.ts'
import type { DiscoveredPlugin, PluginRegistryFile } from './registry.ts'

export interface WorkspaceBindingAccessor {
  readonly workspace: Workspace | undefined
  readonly materials: MaterialStore | undefined
  readonly notes: NotesService | undefined
  readonly trusted: boolean
}

export interface PluginManagerOptions {
  readonly host: HostRuntime
  readonly configDir?: string
  readonly builtinDirs?: readonly string[]
  readonly getWorkspace: () => WorkspaceBindingAccessor
  readonly getWorkspaceDisabledPlugins?: () => Promise<readonly string[]>
  readonly log?: (message: string) => void
  readonly onChange?: () => void
}

export interface RegisteredPluginMcpTool {
  readonly pluginId: string
  readonly fullName: string
  readonly description: string
  readonly properties?: PluginMcpToolSpec['properties']
  readonly riskLevel: 'read' | 'write'
  readonly handler: (args: Record<string, unknown>) => Promise<string> | string
}

export interface RegisteredPluginWidgetTemplate {
  readonly pluginId: string
  readonly id: string
  readonly title: string
  readonly hint: string
}

interface ActiveServerPlugin {
  readonly plugin: DiscoveredPlugin
  readonly commands: Map<string, PluginCommandHandler>
  readonly mcpTools: Map<string, RegisteredPluginMcpTool>
  readonly widgetTemplates: Map<string, RegisteredPluginWidgetTemplate>
  readonly wsHandlers: Set<(info: { workspaceName: string | null; trusted: boolean }) => void>
  readonly cleanups: Array<() => void | Promise<void>>
  readonly disposeFork: () => Promise<void>
  readonly module: ServerPluginModule
}

const IGNORED_DIRS = new Set(['node_modules', '.git', '.folio', 'dist'])

/**
 * Cordis-backed plugin lifecycle manager.
 *
 * Security model (honest, zero fake sandboxing):
 * - Tier 1 declarative plugins: pure JSON/Markdown presets; zero JS execution.
 * - Tier 2 user-installed code plugins: run in-process only after explicit user trust acknowledgement.
 *   Never auto-loaded or auto-executed from workspace directories.
 */
export class PluginManager {
  readonly store: PluginRegistryStore
  readonly #host: HostRuntime
  readonly #builtinDirs: readonly string[]
  readonly #getWorkspace: () => WorkspaceBindingAccessor
  readonly #getWorkspaceDisabled: () => Promise<readonly string[]>
  readonly #log: (message: string) => void
  readonly #onChange: () => void
  readonly #discovered = new Map<string, DiscoveredPlugin>()
  readonly #active = new Map<string, ActiveServerPlugin>()
  readonly #lastErrors = new Map<string, string>()
  #loadErrors: PluginLoadError[] = []
  /** Set while `plugins.json` exists but cannot be read. Builtin plugins still load; changes are refused. */
  #registryError: PluginLoadError | undefined
  #registry: PluginRegistryFile = { version: 1, trustedCode: [], enabled: [], disabled: [], installs: [] }
  #workspaceDisabled = new Set<string>()
  #revision = 0
  #serial = Promise.resolve()
  #disposed = false

  constructor(options: PluginManagerOptions) {
    this.store = new PluginRegistryStore(options.configDir === undefined ? {} : { configDir: options.configDir })
    this.#host = options.host
    this.#builtinDirs = options.builtinDirs ?? []
    this.#getWorkspace = options.getWorkspace
    this.#getWorkspaceDisabled = options.getWorkspaceDisabledPlugins ?? (async () => [])
    this.#log = options.log ?? (() => undefined)
    this.#onChange = options.onChange ?? (() => undefined)
  }

  get revision(): number {
    return this.#revision
  }

  #enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.#serial.then(op, op)
    this.#serial = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async start(): Promise<void> {
    await this.#enqueue(async () => {
      if (this.#disposed) return
      try {
        this.#registry = await this.store.read()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.#registryError = { path: this.store.file, message }
        this.#log(`plugin registry unreadable: ${message}`)
      }
      if (this.#disposed) return
      await this.#refreshWorkspaceDisabled()
      if (this.#disposed) return
      await this.#rediscoverAndSync()
    })
  }

  async handleWorkspaceChanged(): Promise<void> {
    await this.#enqueue(async () => {
      if (this.#disposed) return
      await this.#refreshWorkspaceDisabled()
      if (this.#disposed) return
      await this.#syncActive()
      const ws = this.#getWorkspace()
      const info = { workspaceName: ws.workspace?.name ?? null, trusted: ws.trusted }
      for (const [id, active] of this.#active) {
        for (const handler of active.wsHandlers) {
          try {
            handler(info)
          } catch (error) {
            this.#log(`plugin ${id} onWorkspaceChange error: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      this.#bump()
    })
  }

  async #updateRegistry(mutate: (registry: PluginRegistryFile) => void): Promise<void> {
    this.#registry = await this.store.update(mutate)
    this.#registryError = undefined
  }

  async #refreshWorkspaceDisabled(): Promise<void> {
    const list = await this.#getWorkspaceDisabled().catch(() => [])
    this.#workspaceDisabled = new Set(list)
  }

  async #rediscoverAndSync(): Promise<void> {
    const found = await this.store.discover(this.#builtinDirs, this.#registry)
    this.#discovered.clear()
    for (const p of found.plugins) this.#discovered.set(p.id, p)
    this.#loadErrors = found.errors
    await this.#syncActive()
    this.#bump()
  }

  #snapshotFor(p: DiscoveredPlugin): PluginSnapshot {
    const isDecl = p.manifest.kind === 'declarative'
    const trusted = isDecl || this.#registry.trustedCode.includes(p.id)
    const userEnabled = isDecl
      ? !this.#registry.disabled.includes(p.id)
      : this.#registry.enabled.includes(p.id) && !this.#registry.disabled.includes(p.id)
    const workspaceEnabled = !this.#workspaceDisabled.has(p.id)
    const lastError = this.#lastErrors.get(p.id)
    let effectiveState: PluginSnapshot['effectiveState']
    if (!p.compatible) effectiveState = 'incompatible'
    else if (lastError !== undefined) effectiveState = 'error'
    else if (!isDecl && !trusted) effectiveState = 'inactive_untrusted'
    else if (!userEnabled || !workspaceEnabled) effectiveState = 'disabled'
    else effectiveState = 'active'

    return {
      id: p.id,
      manifest: p.manifest,
      source: p.source,
      path: p.path,
      trustState: isDecl ? 'declarative' : trusted ? 'trusted' : 'untrusted',
      userEnabled,
      workspaceEnabled,
      effectiveState,
      compatible: p.compatible,
      ...(p.compatibilityReason === undefined ? {} : { compatibilityReason: p.compatibilityReason }),
      ...(lastError === undefined ? {} : { lastError }),
      hasServerEntry: p.manifest.entry?.server !== undefined,
      hasWebEntry: p.manifest.entry?.web !== undefined,
      hasStyleEntry: p.manifest.entry?.style !== undefined,
      installedAt: p.installedAt,
    }
  }

  list(): { plugins: PluginSnapshot[]; errors: PluginLoadError[]; revision: number } {
    const plugins = [...this.#discovered.values()]
      .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name, 'zh-CN'))
      .map(p => this.#snapshotFor(p))
    return { plugins, errors: [...(this.#registryError === undefined ? [] : [this.#registryError]), ...this.#loadErrors], revision: this.#revision }
  }

  getActivePluginDir(pluginId: string): string | undefined {
    const found = this.#discovered.get(pluginId)
    if (found === undefined) return undefined
    const snap = this.#snapshotFor(found)
    return snap.effectiveState === 'active' ? found.path : undefined
  }

  getActivePluginAssetTarget(pluginId: string): { dir: string; kind: 'declarative' | 'code' } | undefined {
    const found = this.#discovered.get(pluginId)
    if (found === undefined) return undefined
    const snap = this.#snapshotFor(found)
    if (snap.effectiveState !== 'active') return undefined
    return { dir: found.path, kind: found.manifest.kind }
  }

  /** Reads preset files contributed by currently active plugins (`contributes.presets`). */
  async readContributedPresetFiles(kinds: readonly PresetKind[] = WORKSPACE_PRESET_KINDS): Promise<PresetFile[]> {
    const allowedKinds = new Set<string>(kinds)
    const out: PresetFile[] = []
    for (const plugin of this.#discovered.values()) {
      const presets = plugin.manifest.contributes.presets
      if (presets.length === 0) continue
      if (this.#snapshotFor(plugin).effectiveState !== 'active') continue
      for (const relPath of presets) {
        const realPath = await readRealPluginEntry(plugin.path, relPath)
        if (realPath === null) {
          this.#log(`plugin ${plugin.id} preset not found or invalid path: ${relPath}`)
          continue
        }
        const segments = relPath.replaceAll('\\', '/').split('/').filter(s => s !== '' && s !== '.')
        const parentKind = segments.length >= 2 ? segments[segments.length - 2] : undefined
        const kind = (parentKind !== undefined && (WORKSPACE_PRESET_KINDS as readonly string[]).includes(parentKind)
          ? parentKind
          : 'chat') as PresetKind
        if (!allowedKinds.has(kind)) continue
        try {
          const stat = await fs.stat(realPath)
          if (!stat.isFile() || stat.size > 256 * 1024) continue
          const content = await fs.readFile(realPath, 'utf8')
          const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content)
          const idMatch = fmMatch?.[1] !== undefined ? /^id:\s*["']?([^\r\n"']+)["']?\s*$/m.exec(fmMatch[1]) : null
          const fallbackId = path.posix.basename(relPath, path.posix.extname(relPath))
          const id = idMatch?.[1]?.trim() || fallbackId
          out.push({ kind, id, content })
        } catch (error) {
          this.#log(`plugin ${plugin.id} failed to read preset ${relPath}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    return out
  }

  async #syncActive(): Promise<void> {
    // Deactivate plugins no longer eligible or removed.
    for (const id of [...this.#active.keys()]) {
      const p = this.#discovered.get(id)
      const snap = p ? this.#snapshotFor(p) : undefined
      if (snap === undefined || snap.effectiveState !== 'active' || !snap.hasServerEntry) {
        await this.#deactivateOne(id)
      }
    }
    // Activate newly eligible server plugins.
    for (const p of this.#discovered.values()) {
      if (this.#active.has(p.id)) continue
      const snap = this.#snapshotFor(p)
      if (snap.effectiveState === 'active' && snap.hasServerEntry) {
        await this.#activateOne(p)
      }
    }
  }

  #buildServerContext(
    plugin: DiscoveredPlugin,
    commands: Map<string, PluginCommandHandler>,
    mcpTools: Map<string, RegisteredPluginMcpTool>,
    widgetTemplates: Map<string, RegisteredPluginWidgetTemplate>,
    wsHandlers: Set<(info: { workspaceName: string | null; trusted: boolean }) => void>,
    cleanups: Array<() => void | Promise<void>>,
    ctx: Context,
  ): ServerPluginContext {
    const permissions = new Set<PluginPermission>(plugin.manifest.permissions)
    const has = (perm: PluginPermission) => permissions.has(perm)
    const requirePerm = (perm: PluginPermission) => {
      if (!has(perm)) throw new PluginPermissionError(plugin.id, perm)
    }

    const pluginCtx: ServerPluginContext = {
      pluginId: plugin.id,
      manifest: plugin.manifest,
      permissions,
      log: msg => this.#log(`[plugin:${plugin.id}] ${msg}`),
      onDispose: cb => {
        cleanups.push(cb)
      },
      setInterval: (fn, ms) => {
        const timer = setInterval(fn, ms)
        timer.unref()
        const stop = () => clearInterval(timer)
        cleanups.push(stop)
        ctx.effect(() => stop)
        return stop
      },
      setTimeout: (fn, ms) => {
        const timer = setTimeout(fn, ms)
        timer.unref()
        const stop = () => clearTimeout(timer)
        cleanups.push(stop)
        ctx.effect(() => stop)
        return stop
      },
      onWorkspaceChange: handler => {
        wsHandlers.add(handler)
        return () => {
          wsHandlers.delete(handler)
        }
      },
      registerCommand: (commandId, handler) => {
        requirePerm('commands')
        commands.set(commandId, handler)
        return () => {
          if (commands.get(commandId) === handler) commands.delete(commandId)
        }
      },
      registerMcpTool: spec => {
        requirePerm('agent:mcpTool')
        const safePlugin = plugin.id.replace(/[^a-z0-9_]/gi, '_')
        const safeName = spec.name.replace(/[^a-z0-9_]/gi, '_')
        const fullName = `plugin_${safePlugin}_${safeName}`
        const entry: RegisteredPluginMcpTool = {
          pluginId: plugin.id,
          fullName,
          description: spec.description,
          ...(spec.properties === undefined ? {} : { properties: spec.properties }),
          riskLevel: spec.riskLevel ?? 'read',
          handler: args => spec.handler(args, pluginCtx),
        }
        mcpTools.set(fullName, entry)
        return () => {
          if (mcpTools.get(fullName) === entry) mcpTools.delete(fullName)
        }
      },
      registerWidgetTemplate: spec => {
        requirePerm('ui:widget')
        const entry: RegisteredPluginWidgetTemplate = {
          pluginId: plugin.id,
          id: spec.id,
          title: spec.title,
          hint: spec.hint,
        }
        widgetTemplates.set(spec.id, entry)
        return () => {
          if (widgetTemplates.get(spec.id) === entry) widgetTemplates.delete(spec.id)
        }
      },
      ...(has('workspace:read')
        ? {
            workspaceRead: {
              get rootName() {
                return null
              },
              listFiles: async options => {
                requirePerm('workspace:read')
                const ws = this.#getWorkspace().workspace
                if (ws === undefined) return []
                const maxEntries = Math.min(options?.maxEntries ?? 300, 1000)
                const exts = options?.ext?.map(e => e.toLowerCase())
                const out: { path: string; type: 'file' | 'dir'; size: number }[] = []
                const walk = async (rel: string): Promise<void> => {
                  if (out.length >= maxEntries) return
                  const listed = await ws.list(rel, { includeHidden: false })
                  for (const ent of listed.entries) {
                    if (out.length >= maxEntries) return
                    if (isFolioInternalPath(ent.path)) continue
                    if (ent.type === 'dir') {
                      if (IGNORED_DIRS.has(ent.name)) continue
                      await walk(ent.path)
                    } else if (ent.type === 'file') {
                      if (exts && exts.length > 0 && !exts.some(ext => ent.name.toLowerCase().endsWith(ext))) continue
                      out.push({ path: ent.path, type: 'file', size: ent.size })
                    }
                  }
                }
                await walk('')
                return out
              },
              readText: async (relativePath, options) => {
                requirePerm('workspace:read')
                if (isFolioInternalPath(relativePath)) {
                  throw new Error('插件不能读取 .folio/ 内部目录')
                }
                const ws = this.#getWorkspace().workspace
                if (ws === undefined) throw new Error('当前未打开工作区')
                await assertNotInsideRealFolio(ws.root, parseRelativePath(relativePath))
                const maxBytes = Math.min(
                  options?.maxBytes ?? DEFAULT_WORKSPACE_LIMITS.maxWriteBytes,
                  DEFAULT_WORKSPACE_LIMITS.maxWriteBytes,
                )
                const file = await ws.read(relativePath, 'utf8', { maxBytes })
                return file.content
              },
              readTextWithMeta: async (relativePath, options) => {
                requirePerm('workspace:read')
                if (isFolioInternalPath(relativePath)) {
                  throw new Error('插件不能读取 .folio/ 内部目录')
                }
                const ws = this.#getWorkspace().workspace
                if (ws === undefined) throw new Error('当前未打开工作区')
                await assertNotInsideRealFolio(ws.root, parseRelativePath(relativePath))
                const maxBytes = Math.min(
                  options?.maxBytes ?? DEFAULT_WORKSPACE_LIMITS.maxWriteBytes,
                  DEFAULT_WORKSPACE_LIMITS.maxWriteBytes,
                )
                const file = await ws.read(relativePath, 'utf8', { maxBytes })
                return { content: file.content, size: file.size, mtimeMs: file.mtimeMs }
              },
            },
          }
        : {}),
      ...(has('workspace:write')
        ? {
            workspaceWrite: {
              writeText: async (relativePath, content) => {
                requirePerm('workspace:write')
                if (isFolioInternalPath(relativePath)) {
                  throw new Error('插件不能写入 .folio/ 内部目录')
                }
                const bind = this.#getWorkspace()
                if (bind.workspace === undefined || !bind.trusted) {
                  throw new Error('当前工作区未打开或未受信任，禁止插件写入')
                }
                await assertNotInsideRealFolio(bind.workspace.root, parseRelativePath(relativePath))
                await bind.workspace.write(relativePath, content, { createDirs: true })
              },
              writeTextWithMeta: async (relativePath, content, options) => {
                requirePerm('workspace:write')
                if (isFolioInternalPath(relativePath)) {
                  throw new Error('插件不能写入 .folio/ 内部目录')
                }
                const bind = this.#getWorkspace()
                if (bind.workspace === undefined || !bind.trusted) {
                  throw new Error('当前工作区未打开或未受信任，禁止插件写入')
                }
                await assertNotInsideRealFolio(bind.workspace.root, parseRelativePath(relativePath))
                if (options?.createExclusive === true) {
                  return bind.workspace.create(relativePath, content, { createDirs: true })
                }
                return bind.workspace.write(relativePath, content, {
                  createDirs: true,
                  ...(options?.expectedMtimeMs === undefined ? {} : { expectedMtimeMs: options.expectedMtimeMs }),
                })
              },
              deleteFile: async (relativePath, options) => {
                requirePerm('workspace:write')
                if (isFolioInternalPath(relativePath)) {
                  throw new Error('插件不能删除 .folio/ 内部目录文件')
                }
                const bind = this.#getWorkspace()
                if (bind.workspace === undefined || !bind.trusted) {
                  throw new Error('当前工作区未打开或未受信任，禁止插件删除文件')
                }
                const segments = parseRelativePath(relativePath)
                if (segments.length === 0) throw new Error('无效文件路径')
                await assertNotInsideRealFolio(bind.workspace.root, segments)
                try {
                  await bind.workspace.delete(relativePath, {
                    filesOnly: true,
                    ...(options?.expectedMtimeMs === undefined ? {} : { expectedMtimeMs: options.expectedMtimeMs }),
                  })
                  return true
                } catch (error) {
                  if (error instanceof WorkspaceError && error.code === 'not_found') return false
                  if (error instanceof WorkspaceError && error.code === 'not_a_file') {
                    throw new Error('插件不能删除目录')
                  }
                  throw error
                }
              },
            },
          }
        : {}),
      ...(has('materials:read')
        ? {
            materialsRead: {
              list: async () => {
                requirePerm('materials:read')
                const materials = this.#getWorkspace().materials
                if (materials === undefined) return []
                const rows = await materials.list()
                return rows.map(r => ({ id: r.id, path: r.path, title: r.title, kind: r.kind }))
              },
              readTranscript: async materialId => {
                requirePerm('materials:read')
                const materials = this.#getWorkspace().materials
                if (materials === undefined) return null
                const tr = await materials.readTranscript(materialId).catch(() => null)
                if (tr === null) return null
                return { segments: tr.segments.map(s => ({ start: s.start, end: s.end, text: s.text })) }
              },
            },
          }
        : {}),
      ...(has('notes:read')
        ? {
            notesRead: {
              listDocs: async () => {
                requirePerm('notes:read')
                const notes = this.#getWorkspace().notes
                if (notes === undefined) return []
                const res = await notes.catalog.searchNotes({ limit: 500 })
                return res.rows.map(d => ({ docId: d.docId ?? d.path, path: d.path, title: d.title }))
              },
              getBacklinks: async materialId => {
                requirePerm('notes:read')
                const notes = this.#getWorkspace().notes
                if (notes === undefined) return []
                const links = await notes.references.queryBacklinks({ materialId })
                return links.map(l => ({ notePath: l.path, line: l.line, text: l.snippet }))
              },
            },
          }
        : {}),
      ...(has('storage')
        ? {
            storage: {
              get: async <T = unknown>(key: string) => {
                const data = await this.store.readPluginData(plugin.id)
                return data[key] as T | undefined
              },
              set: async (key: string, value: unknown) => {
                await this.store.updatePluginData(plugin.id, data => { data[key] = value })
              },
              delete: async (key: string) => {
                await this.store.updatePluginData(plugin.id, data => { delete data[key] })
              },
              keys: async () => {
                const data = await this.store.readPluginData(plugin.id)
                return Object.keys(data)
              },
            },
          }
        : {}),
    }

    if (pluginCtx.workspaceRead !== undefined) {
      Object.defineProperty(pluginCtx.workspaceRead, 'rootName', {
        enumerable: true,
        get: () => this.#getWorkspace().workspace?.name ?? null,
      })
    }
    return pluginCtx
  }

  async #activateOne(plugin: DiscoveredPlugin): Promise<void> {
    const entry = plugin.manifest.entry?.server
    if (entry === undefined) return
    const realEntry = await readRealPluginEntry(plugin.path, entry)
    if (realEntry === null) {
      this.#lastErrors.set(plugin.id, `找不到服务端入口：${entry}`)
      return
    }
    const commands = new Map<string, PluginCommandHandler>()
    const mcpTools = new Map<string, RegisteredPluginMcpTool>()
    const widgetTemplates = new Map<string, RegisteredPluginWidgetTemplate>()
    const wsHandlers = new Set<(info: { workspaceName: string | null; trusted: boolean }) => void>()
    const cleanups: Array<() => void | Promise<void>> = []
    let scopeCtx: Context | undefined
    const fork = this.#host.rootCtx.plugin((ctx: Context) => {
      scopeCtx = ctx
    })
    try {
      // Cache-bust local reload with query param so dev reloads pick up edits.
      const url = `${pathToFileURL(realEntry).href}?rev=${Date.now()}`
      const mod = (await import(url)) as Partial<ServerPluginModule>
      if (typeof mod.activate !== 'function') {
        throw new Error('插件服务端入口未导出 activate(ctx) 函数')
      }
      const pCtx = this.#buildServerContext(plugin, commands, mcpTools, widgetTemplates, wsHandlers, cleanups, scopeCtx ?? fork.ctx)
      await mod.activate(pCtx)
      this.#lastErrors.delete(plugin.id)
      this.#active.set(plugin.id, {
        plugin,
        commands,
        mcpTools,
        widgetTemplates,
        wsHandlers,
        cleanups,
        module: mod as ServerPluginModule,
        disposeFork: async () => {
          await fork.dispose()
        },
      })
    } catch (error) {
      for (const cleanup of cleanups.reverse()) {
        try {
          await cleanup()
        } catch {
          // ignore cleanup failures during failed activation
        }
      }
      fork.dispose()
      const msg = error instanceof Error ? error.message : String(error)
      this.#lastErrors.set(plugin.id, msg)
      this.#log(`plugin ${plugin.id} failed to activate: ${msg}`)
    }
  }

  async #deactivateOne(pluginId: string): Promise<void> {
    const active = this.#active.get(pluginId)
    if (active === undefined) return
    this.#active.delete(pluginId)
    try {
      await active.module.deactivate?.()
    } catch (error) {
      this.#log(`plugin ${pluginId} deactivate error: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const cleanup of active.cleanups.reverse()) {
      try {
        await cleanup()
      } catch (error) {
        this.#log(`plugin ${pluginId} cleanup error: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    await active.disposeFork().catch(() => undefined)
  }

  listMcpTools(): RegisteredPluginMcpTool[] {
    const out: RegisteredPluginMcpTool[] = []
    for (const active of this.#active.values()) {
      for (const tool of active.mcpTools.values()) out.push(tool)
    }
    return out
  }

  listWidgetTemplates(): RegisteredPluginWidgetTemplate[] {
    const out: RegisteredPluginWidgetTemplate[] = []
    for (const p of this.#discovered.values()) {
      if (this.#snapshotFor(p).effectiveState !== 'active') continue
      for (const tpl of p.manifest.contributes.widgetTemplates) {
        out.push({ pluginId: p.id, id: tpl.id, title: tpl.title, hint: tpl.hint })
      }
    }
    for (const active of this.#active.values()) {
      for (const tpl of active.widgetTemplates.values()) out.push(tpl)
    }
    return out
  }

  async setEnabled(
    id: string,
    enabled: boolean,
    options: { acknowledgeLocalCode?: boolean } = {},
  ): Promise<PluginSnapshot> {
    return this.#enqueue(async () => {
      const p = this.#discovered.get(id)
      if (p === undefined) throw new Error(`未找到插件：${id}`)
      await this.#updateRegistry(registry => {
        if (enabled && p.manifest.kind === 'code' && !registry.trustedCode.includes(id)) {
          if (options.acknowledgeLocalCode !== true) {
            throw new Error('启用本地代码插件前需要明确确认信任（该插件与 Folio 同进程运行，无沙盒）')
          }
          registry.trustedCode.push(id)
        }
        const [from, to] = enabled ? (['disabled', 'enabled'] as const) : (['enabled', 'disabled'] as const)
        registry[from] = registry[from].filter(x => x !== id)
        if (!registry[to].includes(id)) registry[to].push(id)
      })
      if (enabled) this.#lastErrors.delete(id)
      await this.#syncActive()
      this.#bump()
      return this.#snapshotFor(p)
    })
  }

  async installLocal(
    rawPath: string,
    options: { mode?: 'link' | 'managed'; acknowledgeLocalCode?: boolean } = {},
  ): Promise<PluginSnapshot> {
    return this.#enqueue(async () => {
      const mode = options.mode ?? 'link'
      const { manifest, realDir } = await readPluginManifestFromDir(rawPath)
      const existing = this.#discovered.get(manifest.id)
      if (existing !== undefined) {
        throw new Error(`插件 ID 已存在：${manifest.id}（请先卸载后再安装）`)
      }
      let targetDir = realDir
      if (mode === 'managed') {
        // Fail before copying when the registry cannot be updated afterwards.
        await this.store.read()
        targetDir = path.join(this.store.installRoot, manifest.id)
        await fs.mkdir(this.store.installRoot, { recursive: true, mode: 0o700 })
        await fs.cp(realDir, targetDir, { recursive: true, force: false })
      }
      const installedAt = new Date().toISOString()
      await this.#updateRegistry(registry => {
        registry.installs = [
          ...registry.installs.filter(i => i.id !== manifest.id),
          { id: manifest.id, path: targetDir, mode, installedAt },
        ]
        if (manifest.kind === 'code' && options.acknowledgeLocalCode === true) {
          registry.trustedCode = [...new Set([...registry.trustedCode, manifest.id])]
          registry.disabled = registry.disabled.filter(x => x !== manifest.id)
          registry.enabled = [...new Set([...registry.enabled, manifest.id])]
        } else if (manifest.kind === 'declarative') {
          registry.disabled = registry.disabled.filter(x => x !== manifest.id)
        }
      })
      await this.#rediscoverAndSync()
      const discovered = this.#discovered.get(manifest.id)
      if (discovered === undefined) throw new Error(`安装后未能加载插件：${manifest.id}`)
      return this.#snapshotFor(discovered)
    })
  }

  async uninstall(id: string): Promise<boolean> {
    return this.#enqueue(async () => {
      const p = this.#discovered.get(id)
      if (p?.source === 'builtin') {
        throw new Error('内置示例插件不可卸载，但可以停用')
      }
      let entry = this.#registry.installs.find(i => i.id === id)
      await this.#updateRegistry(registry => {
        entry = registry.installs.find(i => i.id === id) ?? entry
        registry.installs = registry.installs.filter(i => i.id !== id)
        registry.trustedCode = registry.trustedCode.filter(x => x !== id)
        registry.enabled = registry.enabled.filter(x => x !== id)
        registry.disabled = registry.disabled.filter(x => x !== id)
      })
      const removedEntry = entry
      await this.#deactivateOne(id)
      this.#lastErrors.delete(id)
      if (removedEntry?.mode === 'managed') {
        const realRoot = await fs.realpath(this.store.installRoot).catch(() => path.resolve(this.store.installRoot))
        const realTarget = await fs.realpath(removedEntry.path).catch(() => path.resolve(removedEntry.path))
        if (isStrictlyInside(realRoot, realTarget)) {
          await fs.rm(realTarget, { recursive: true, force: true }).catch(() => undefined)
        }
      }
      await this.#rediscoverAndSync()
      return p !== undefined || removedEntry !== undefined
    })
  }

  async reload(id: string): Promise<PluginSnapshot> {
    return this.#enqueue(async () => {
      const p = this.#discovered.get(id)
      if (p === undefined) throw new Error(`未找到插件：${id}`)
      await this.#deactivateOne(id)
      this.#lastErrors.delete(id)
      await this.#rediscoverAndSync()
      const next = this.#discovered.get(id)
      if (next === undefined) throw new Error(`重新加载失败：${id}`)
      return this.#snapshotFor(next)
    })
  }

  async runCommand(id: string, command: string, args?: unknown): Promise<unknown> {
    const active = this.#active.get(id)
    if (active === undefined) {
      const p = this.#discovered.get(id)
      if (p === undefined) throw new Error(`插件未找到：${id}`)
      throw new Error(`插件 ${p.manifest.name} 未激活服务端入口`)
    }
    const handler = active.commands.get(command)
    if (handler === undefined) throw new Error(`插件 ${id} 未注册命令：${command}`)
    const wsHandlers = active.wsHandlers
    const dummyCtx = this.#buildServerContext(
      active.plugin,
      active.commands,
      active.mcpTools,
      active.widgetTemplates,
      wsHandlers,
      active.cleanups,
      this.#host.rootCtx,
    )
    return handler(args, dummyCtx)
  }

  async storageGet(pluginId: string, key: string): Promise<unknown> {
    if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('invalid plugin id')
    const p = this.#discovered.get(pluginId)
    if (p === undefined || !p.manifest.permissions.includes('storage')) {
      throw new PluginPermissionError(pluginId, 'storage')
    }
    const data = await this.store.readPluginData(pluginId)
    return data[key]
  }

  async storageSet(pluginId: string, key: string, value: unknown): Promise<void> {
    if (!PLUGIN_ID_RE.test(pluginId)) throw new Error('invalid plugin id')
    const p = this.#discovered.get(pluginId)
    if (p === undefined || !p.manifest.permissions.includes('storage')) {
      throw new PluginPermissionError(pluginId, 'storage')
    }
    await this.store.updatePluginData(pluginId, data => { data[key] = value })
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await this.#enqueue(async () => {
      for (const id of [...this.#active.keys()]) {
        await this.#deactivateOne(id)
      }
    })
  }

  #bump(): void {
    this.#revision += 1
    this.#onChange()
  }
}
