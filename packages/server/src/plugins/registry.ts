import * as fs from 'node:fs/promises'
import path from 'node:path'
import {
  PLUGIN_ID_RE,
  isFolioVersionCompatible,
  pluginManifestSchema,
} from '@folio/plugin-sdk'
import type {
  PluginLoadError,
  PluginManifest,
} from '@folio/plugin-sdk'
import { isPlainObject } from '@folio/shared'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { isSameOrInside } from '../fs/containment.ts'
import { isErrno } from '../fs/errno.ts'
import { updateFileExclusively } from '../fs/exclusive-update.ts'
import { userConfigDir } from '../settings/settings-store.ts'

export interface InstalledPluginEntry {
  readonly id: string
  readonly path: string
  readonly mode: 'managed' | 'link'
  readonly installedAt: string
}

export interface PluginRegistryFile {
  version: 1
  trustedCode: string[]
  enabled: string[]
  disabled: string[]
  installs: InstalledPluginEntry[]
}

export interface DiscoveredPlugin {
  readonly id: string
  readonly manifest: PluginManifest
  readonly source: 'builtin' | 'managed' | 'link'
  readonly path: string
  readonly installedAt: string
  readonly compatible: boolean
  readonly compatibilityReason?: string
}

const EMPTY_REGISTRY: PluginRegistryFile = {
  version: 1,
  trustedCode: [],
  enabled: [],
  disabled: [],
  installs: [],
}

export function pluginsConfigPath(configDir = userConfigDir()): string {
  return path.join(configDir, 'plugins.json')
}

export function pluginsInstallRoot(configDir = userConfigDir()): string {
  return path.join(configDir, 'plugins')
}

export function pluginDataDir(configDir = userConfigDir()): string {
  return path.join(configDir, 'plugin-data')
}

export function resolveSafePluginEntry(pluginRoot: string, relativeEntry: string): string | null {
  if (relativeEntry.startsWith('/') || relativeEntry.includes('\\') || relativeEntry.includes('\0')) return null
  if (relativeEntry.split('/').includes('..')) return null
  const candidate = path.resolve(pluginRoot, relativeEntry)
  if (!isSameOrInside(pluginRoot, candidate)) return null
  return candidate
}

export async function readRealPluginEntry(pluginRoot: string, relativeEntry: string): Promise<string | null> {
  const lexical = resolveSafePluginEntry(pluginRoot, relativeEntry)
  if (lexical === null) return null
  let realRoot: string
  let realTarget: string
  try {
    realRoot = await fs.realpath(pluginRoot)
    realTarget = await fs.realpath(lexical)
  } catch {
    return null
  }
  if (!isSameOrInside(realRoot, realTarget)) return null
  const info = await fs.stat(realTarget).catch(() => undefined)
  return info?.isFile() === true ? realTarget : null
}

export async function readPluginManifestFromDir(dir: string): Promise<{ manifest: PluginManifest; realDir: string }> {
  const realDir = await fs.realpath(path.resolve(dir))
  const manifestPath = path.join(realDir, 'folio-plugin.json')
  const info = await fs.lstat(manifestPath)
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new Error('folio-plugin.json 必须是插件目录内的普通文件')
  }
  if (info.size > 256 * 1024) {
    throw new Error('folio-plugin.json 超过 256 KB 上限')
  }
  const raw = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as unknown
  const parsed = pluginManifestSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`插件清单无效：${issue ? `${issue.path.join('.')}: ${issue.message}` : parsed.error.message}`)
  }
  const manifest = parsed.data
  if (manifest.entry?.server !== undefined) {
    const resolved = await readRealPluginEntry(realDir, manifest.entry.server)
    if (resolved === null) throw new Error(`找不到服务端入口或越界：${manifest.entry.server}`)
  }
  if (manifest.entry?.web !== undefined) {
    const resolved = await readRealPluginEntry(realDir, manifest.entry.web)
    if (resolved === null) throw new Error(`找不到前端入口或越界：${manifest.entry.web}`)
  }
  if (manifest.entry?.style !== undefined) {
    const resolved = await readRealPluginEntry(realDir, manifest.entry.style)
    if (resolved === null) throw new Error(`找不到样式文件或越界：${manifest.entry.style}`)
  }
  return { manifest, realDir }
}

function sanitizeRegistry(v: Record<string, unknown>): PluginRegistryFile {
  const strList = (field: unknown): string[] =>
    Array.isArray(field) ? [...new Set(field.filter((x): x is string => typeof x === 'string' && PLUGIN_ID_RE.test(x)))] : []
  const installs: InstalledPluginEntry[] = []
  if (Array.isArray(v['installs'])) {
    const seen = new Set<string>()
    for (const item of v['installs']) {
      if (typeof item !== 'object' || item === null) continue
      const rec = item as Record<string, unknown>
      const id = rec['id']
      const p = rec['path']
      const mode = rec['mode']
      const installedAt = rec['installedAt']
      if (
        typeof id !== 'string'
        || !PLUGIN_ID_RE.test(id)
        || seen.has(id)
        || typeof p !== 'string'
        || p.trim() === ''
        || (mode !== 'managed' && mode !== 'link')
      ) {
        continue
      }
      seen.add(id)
      installs.push({
        id,
        path: p,
        mode,
        installedAt: typeof installedAt === 'string' ? installedAt : new Date(0).toISOString(),
      })
    }
  }
  return {
    version: 1,
    trustedCode: strList(v['trustedCode']),
    enabled: strList(v['enabled']),
    disabled: strList(v['disabled']),
    installs,
  }
}

/** `undefined` when the file does not exist. Anything else that is not a JSON object throws, so a caller never overwrites it. */
async function readJsonObject(file: string): Promise<Record<string, unknown> | undefined> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  if (!isPlainObject(parsed)) throw new Error(`${path.basename(file)} 已损坏，请修复或删除后重试：${file}`)
  return parsed
}

export class PluginRegistryStore {
  readonly configDir: string
  readonly file: string
  readonly installRoot: string
  readonly dataDir: string

  constructor(options: { configDir?: string } = {}) {
    this.configDir = options.configDir ?? userConfigDir()
    this.file = pluginsConfigPath(this.configDir)
    this.installRoot = pluginsInstallRoot(this.configDir)
    this.dataDir = pluginDataDir(this.configDir)
  }

  /** Throws when the file exists but cannot be read as a registry. */
  async read(): Promise<PluginRegistryFile> {
    const raw = await readJsonObject(this.file)
    return raw === undefined ? structuredClone(EMPTY_REGISTRY) : sanitizeRegistry(raw)
  }

  /** Applies `mutate` to the registry currently on disk and returns what was written. Nothing is written when it throws. */
  update(mutate: (registry: PluginRegistryFile) => void): Promise<PluginRegistryFile> {
    return updateFileExclusively(this.file, async () => {
      const registry = await this.read()
      mutate(registry)
      await writePrivateFileAtomic(this.file, `${JSON.stringify(registry, null, 2)}\n`)
      return registry
    })
  }

  #dataFile(pluginId: string): string {
    if (!PLUGIN_ID_RE.test(pluginId)) throw new Error(`invalid plugin id: ${pluginId}`)
    return path.join(this.dataDir, `${pluginId}.json`)
  }

  /** Stored values by key, on a null prototype so that no key collides with an inherited member. */
  async readPluginData(pluginId: string): Promise<Record<string, unknown>> {
    const data = Object.create(null) as Record<string, unknown>
    return Object.assign(data, await readJsonObject(this.#dataFile(pluginId)))
  }

  /** Applies `mutate` to the data currently on disk. Nothing is written when it throws. */
  updatePluginData(pluginId: string, mutate: (data: Record<string, unknown>) => void): Promise<void> {
    const file = this.#dataFile(pluginId)
    return updateFileExclusively(file, async () => {
      const data = await this.readPluginData(pluginId)
      mutate(data)
      const serialized = `${JSON.stringify(data, null, 2)}\n`
      if (Buffer.byteLength(serialized, 'utf8') > 512 * 1024) {
        throw new Error('插件存储超过 512 KB 上限')
      }
      await writePrivateFileAtomic(file, serialized)
    })
  }

  async discover(
    builtinDirs: readonly string[],
    registry: PluginRegistryFile,
  ): Promise<{ plugins: DiscoveredPlugin[]; errors: PluginLoadError[] }> {
    const plugins: DiscoveredPlugin[] = []
    const errors: PluginLoadError[] = []
    const seenIds = new Set<string>()

    const tryAdd = async (
      dir: string,
      source: 'builtin' | 'managed' | 'link',
      installedAt: string,
    ): Promise<void> => {
      try {
        const { manifest, realDir } = await readPluginManifestFromDir(dir)
        if (seenIds.has(manifest.id)) {
          errors.push({ path: dir, message: `重复插件 ID：${manifest.id}` })
          return
        }
        seenIds.add(manifest.id)
        const compat = isFolioVersionCompatible(manifest.engines.folio)
        plugins.push({
          id: manifest.id,
          manifest,
          source,
          path: realDir,
          installedAt,
          compatible: compat.ok,
          ...(compat.reason === undefined ? {} : { compatibilityReason: compat.reason }),
        })
      } catch (error) {
        errors.push({ path: dir, message: error instanceof Error ? error.message : String(error) })
      }
    }

    for (const dir of builtinDirs) {
      await tryAdd(dir, 'builtin', new Date(0).toISOString())
    }
    for (const item of registry.installs) {
      await tryAdd(item.path, item.mode, item.installedAt)
    }

    // Also discover any manually copied folders under <configDir>/plugins/*
    const managedDirs = await fs.readdir(this.installRoot, { withFileTypes: true }).catch(() => [])
    for (const ent of managedDirs) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const candidate = path.join(this.installRoot, ent.name)
      const alreadyListed = plugins.some(p => p.path === candidate)
      if (!alreadyListed) {
        await tryAdd(candidate, 'managed', new Date().toISOString())
      }
    }
    return { plugins, errors }
  }
}
