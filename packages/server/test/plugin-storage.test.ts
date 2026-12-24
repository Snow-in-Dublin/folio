import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HostRuntime } from '../src/host/index.ts'
import { PluginManager } from '../src/plugins/manager.ts'

const PLUGIN_ID = 'ext.storage'
const WRITER = fileURLToPath(new URL('./fixtures/plugin-storage-writer.ts', import.meta.url))
const run = promisify(execFile)

describe('plugin storage', () => {
  const cleanups: Array<() => Promise<void>> = []
  let configDir: string
  let dataFile: string

  beforeEach(async () => {
    configDir = await mkdtemp(path.join(tmpdir(), 'folio-plugin-storage-'))
    dataFile = path.join(configDir, 'plugin-data', `${PLUGIN_ID}.json`)
    cleanups.push(() => rm(configDir, { recursive: true, force: true }))
  })

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
  })

  async function startManager(): Promise<PluginManager> {
    const dir = path.join(configDir, 'source')
    await mkdir(dir, { recursive: true })
    await writeFile(path.join(dir, 'folio-plugin.json'), JSON.stringify({
      schemaVersion: 1,
      id: PLUGIN_ID,
      name: 'Storage',
      version: '1.0.0',
      description: 'Storage fixture',
      kind: 'code',
      permissions: ['commands', 'storage'],
      entry: { server: './index.mjs' },
    }))
    await writeFile(path.join(dir, 'index.mjs'), `export function activate(ctx) {
      ctx.registerCommand('setMany', keys => Promise.all(keys.map(key => ctx.storage.set(key, key))).then(() => true))
      ctx.registerCommand('deleteMany', keys => Promise.all(keys.map(key => ctx.storage.delete(key))).then(() => true))
      ctx.registerCommand('get', key => ctx.storage.get(key))
      ctx.registerCommand('keys', () => ctx.storage.keys())
    }`)
    const host = new HostRuntime()
    const manager = new PluginManager({
      host,
      configDir,
      getWorkspace: () => ({ workspace: undefined, materials: undefined, notes: undefined, trusted: false }),
    })
    cleanups.push(async () => {
      await manager.dispose()
      await host.stop()
    })
    await manager.start()
    if (!manager.list().plugins.some(p => p.id === PLUGIN_ID)) {
      await manager.installLocal(dir, { mode: 'link', acknowledgeLocalCode: true })
    }
    return manager
  }

  const keysOnDisk = async (): Promise<string[]> => Object.keys(JSON.parse(await readFile(dataFile, 'utf8')) as object).sort()
  const names = (prefix: string, count: number): string[] => Array.from({ length: count }, (_v, n) => `${prefix}${n}`)

  it('keeps every key of parallel sets from the plugin context', async () => {
    const manager = await startManager()
    await manager.runCommand(PLUGIN_ID, 'setMany', names('k', 10))
    expect(await keysOnDisk()).toEqual(names('k', 10))
  })

  it('serialises the plugin context with the gateway entry point', async () => {
    const manager = await startManager()
    await manager.runCommand(PLUGIN_ID, 'setMany', names('old', 5))
    await Promise.all([
      manager.runCommand(PLUGIN_ID, 'setMany', names('ctx', 10)),
      ...names('rpc', 10).map(key => manager.storageSet(PLUGIN_ID, key, key)),
      manager.runCommand(PLUGIN_ID, 'deleteMany', names('old', 5)),
    ])
    expect(await keysOnDisk()).toEqual([...names('ctx', 10), ...names('rpc', 10)].sort())
  })

  it('keeps updates from two managers in one process that share a config dir', async () => {
    const first = await startManager()
    const second = await startManager()
    await Promise.all([
      first.runCommand(PLUGIN_ID, 'setMany', names('a', 10)),
      second.runCommand(PLUGIN_ID, 'setMany', names('b', 10)),
    ])
    expect(await keysOnDisk()).toEqual([...names('a', 10), ...names('b', 10)])
  })

  it('keeps updates from two processes that share a config dir', async () => {
    const write = (prefix: string) => run(process.execPath, ['--conditions=@folio/source', WRITER, configDir, PLUGIN_ID, prefix, '15'])
    await Promise.all([write('p'), write('q')])
    expect(await keysOnDisk()).toEqual([...names('p', 15), ...names('q', 15)].sort())
  }, 30_000)

  it('refuses to overwrite a corrupt file', async () => {
    const manager = await startManager()
    await mkdir(path.dirname(dataFile), { recursive: true })
    for (const broken of ['{"keep": "me"', '["not", "an object"]', '']) {
      await writeFile(dataFile, broken)
      await expect(manager.storageSet(PLUGIN_ID, 'x', 1)).rejects.toThrow(/损坏/)
      await expect(manager.runCommand(PLUGIN_ID, 'deleteMany', ['keep'])).rejects.toThrow(/损坏/)
      await expect(manager.storageGet(PLUGIN_ID, 'keep')).rejects.toThrow(/损坏/)
      expect(await readFile(dataFile, 'utf8')).toBe(broken)
    }
    // A failed update does not block the next one.
    await writeFile(dataFile, '{"keep": "me"}')
    await manager.storageSet(PLUGIN_ID, 'x', 1)
    expect(await keysOnDisk()).toEqual(['keep', 'x'])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('refuses to overwrite an unreadable file', async () => {
    const manager = await startManager()
    await manager.storageSet(PLUGIN_ID, 'keep', 'me')
    await chmod(dataFile, 0o000)
    await expect(manager.storageSet(PLUGIN_ID, 'x', 1)).rejects.toMatchObject({ code: 'EACCES' })
    await chmod(dataFile, 0o600)
    expect(await keysOnDisk()).toEqual(['keep'])
  })

  it('treats a missing file as empty, and leaves only the private data file behind', async () => {
    const manager = await startManager()
    expect(await manager.storageGet(PLUGIN_ID, 'nothing')).toBeUndefined()
    expect(await manager.runCommand(PLUGIN_ID, 'keys')).toEqual([])
    await manager.storageSet(PLUGIN_ID, 'a', 1)
    expect(await readdir(path.dirname(dataFile))).toEqual([`${PLUGIN_ID}.json`])
    if (process.platform !== 'win32') {
      expect((await stat(dataFile)).mode & 0o777).toBe(0o600)
      expect((await stat(path.dirname(dataFile))).mode & 0o777).toBe(0o700)
    }
  })

  it('refuses to change a corrupt plugins.json, reports it, and recovers once it is repaired', async () => {
    const manager = await startManager()
    const registryFile = path.join(configDir, 'plugins.json')
    const good = await readFile(registryFile, 'utf8')
    const broken = good.slice(0, -10)
    await writeFile(registryFile, broken)
    await expect(manager.setEnabled(PLUGIN_ID, false)).rejects.toThrow(/损坏/)
    await expect(manager.uninstall(PLUGIN_ID)).rejects.toThrow(/损坏/)
    expect(await readFile(registryFile, 'utf8')).toBe(broken)
    expect(await manager.runCommand(PLUGIN_ID, 'keys')).toEqual([])

    const host = new HostRuntime()
    const restarted = new PluginManager({
      host,
      configDir,
      getWorkspace: () => ({ workspace: undefined, materials: undefined, notes: undefined, trusted: false }),
    })
    cleanups.push(async () => {
      await restarted.dispose()
      await host.stop()
    })
    await restarted.start()
    expect(restarted.list().errors).toEqual([{ path: registryFile, message: expect.stringContaining('损坏') as string }])
    await expect(restarted.installLocal(path.join(configDir, 'source'), { mode: 'managed' })).rejects.toThrow(/损坏/)
    expect(await readdir(configDir)).not.toContain('plugins')

    await writeFile(registryFile, good)
    expect((await manager.setEnabled(PLUGIN_ID, false)).effectiveState).toBe('disabled')
  })

  it('keeps a plugin another server installed while this one was running', async () => {
    const manager = await startManager()
    const otherDir = path.join(configDir, 'other')
    await mkdir(otherDir)
    await writeFile(path.join(otherDir, 'folio-plugin.json'), JSON.stringify({
      schemaVersion: 1, id: 'ext.other', name: 'Other', version: '1.0.0', description: 'Other', kind: 'declarative', permissions: [],
    }))
    const second = await startManager()
    await second.installLocal(otherDir)
    await manager.setEnabled(PLUGIN_ID, false)
    const onDisk = JSON.parse(await readFile(path.join(configDir, 'plugins.json'), 'utf8')) as { installs: { id: string }[]; disabled: string[] }
    expect(onDisk.installs.map(row => row.id).sort()).toEqual(['ext.other', PLUGIN_ID])
    expect(onDisk.disabled).toEqual([PLUGIN_ID])
  })

  it('stores keys that collide with object prototype members', async () => {
    const manager = await startManager()
    expect(await manager.storageGet(PLUGIN_ID, 'constructor')).toBeUndefined()
    await manager.runCommand(PLUGIN_ID, 'setMany', ['__proto__', 'constructor'])
    expect(await manager.storageGet(PLUGIN_ID, '__proto__')).toBe('__proto__')
    expect(((await manager.runCommand(PLUGIN_ID, 'keys')) as string[]).sort()).toEqual(['__proto__', 'constructor'])
  })
})
