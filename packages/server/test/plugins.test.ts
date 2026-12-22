import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { HostRuntime } from '../src/host/index.ts'
import { PluginManager } from '../src/plugins/manager.ts'
import { Workspace } from '../src/workspace/workspace.ts'

describe('PluginManager lifecycle, trust, permissions & isolation', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
  })

  it('installs declarative + external code plugins, gates trust & permissions, isolates errors, and disposes cleanly', async () => {
    const cfgDir = await mkdtemp(joinPath(tmpdir(), 'folio-plugin-cfg-'))
    const wsDir = await mkdtemp(joinPath(tmpdir(), 'folio-plugin-ws-'))
    const extDir = await mkdtemp(joinPath(tmpdir(), 'folio-plugin-ext-'))
    const badDir = await mkdtemp(joinPath(tmpdir(), 'folio-plugin-bad-'))
    cleanups.push(
      () => rm(cfgDir, { recursive: true, force: true }),
      () => rm(wsDir, { recursive: true, force: true }),
      () => rm(extDir, { recursive: true, force: true }),
      () => rm(badDir, { recursive: true, force: true }),
    )

    await writeFile(path.join(wsDir, 'note.md'), '# Note\n==重点A==\n- [ ] 待办1\n', 'utf8')
    await mkdir(path.join(wsDir, '.folio'), { recursive: true })
    await writeFile(path.join(wsDir, '.folio', 'secret.txt'), 'hidden', 'utf8')

    // External code plugin exercising workspace:read + commands + storage + dispose
    await writeFile(
      path.join(extDir, 'folio-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'ext.sample',
        name: 'External Sample',
        version: '1.0.0',
        description: 'Test plugin',
        kind: 'code',
        permissions: ['workspace:read', 'commands', 'storage'],
        entry: { server: './index.mjs' },
        contributes: { commands: [{ id: 'scan', title: 'Scan', target: 'server' }] },
      }),
    )
    await writeFile(
      path.join(extDir, 'index.mjs'),
      `export async function activate(ctx) {
        ctx.registerCommand('scan', async () => {
          const files = await ctx.workspaceRead.listFiles({ ext: ['.md'] });
          let blockedInternal = false;
          try { await ctx.workspaceRead.readText('.folio/secret.txt'); } catch { blockedInternal = true; }
          await ctx.storage.set('runs', ((await ctx.storage.get('runs')) ?? 0) + 1);
          return { files: files.map(f => f.path), blockedInternal, hasWrite: Boolean(ctx.workspaceWrite), runs: await ctx.storage.get('runs') };
        });
      }`,
    )

    // Crashing plugin to verify error isolation
    await writeFile(
      path.join(badDir, 'folio-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'ext.crash',
        name: 'Crasher',
        version: '1.0.0',
        description: 'Throws on activate',
        kind: 'code',
        permissions: ['commands'],
        entry: { server: './index.mjs' },
      }),
    )
    await writeFile(path.join(badDir, 'index.mjs'), `export function activate() { throw new Error('boom from plugin'); }`)

    const ws = await Workspace.open(wsDir)
    const host = new HostRuntime()
    cleanups.push(async () => {
      await host.stop()
      ws.close()
    })

    const declDir = await mkdtemp(joinPath(tmpdir(), 'folio-plugin-decl-'))
    cleanups.push(() => rm(declDir, { recursive: true, force: true }))
    await mkdir(path.join(declDir, 'presets', 'chat'), { recursive: true })
    await writeFile(
      path.join(declDir, 'folio-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'folio.test-presets',
        name: 'Test Presets',
        version: '1.0.0',
        description: 'Declarative presets fixture',
        kind: 'declarative',
        engines: { folio: '>=0.1.0' },
        permissions: [],
        contributes: {
          presets: ['./presets/chat/alpha.md', './presets/chat/beta.md'],
        },
      }),
    )
    await writeFile(path.join(declDir, 'presets', 'chat', 'alpha.md'), '---\nid: test-alpha\nname: Alpha\n---\nPrompt A\n')
    await writeFile(path.join(declDir, 'presets', 'chat', 'beta.md'), '---\nid: test-beta\nname: Beta\n---\nPrompt B\n')

    const manager = new PluginManager({
      host,
      configDir: cfgDir,
      builtinDirs: [declDir],
      getWorkspace: () => ({ workspace: ws, materials: undefined, notes: undefined, trusted: true }),
    })
    cleanups.push(() => manager.dispose())
    await manager.start()

    // Declarative plugin active immediately with zero trust prompt, and exposes contributed presets
    const initial = manager.list()
    const decl = initial.plugins.find(p => p.id === 'folio.test-presets')
    expect(decl?.effectiveState).toBe('active')
    expect(decl?.trustState).toBe('declarative')
    const contributedPresets = await manager.readContributedPresetFiles()
    expect(contributedPresets.map(p => p.id).sort()).toEqual(['test-alpha', 'test-beta'])
    expect(contributedPresets.every(p => p.kind === 'chat')).toBe(true)

    // Install external code plugin without acknowledgement -> inactive_untrusted
    const installed = await manager.installLocal(extDir, { mode: 'link' })
    expect(installed.effectiveState).toBe('inactive_untrusted')
    await expect(manager.setEnabled('ext.sample', true)).rejects.toThrow(/信任/)

    // Duplicate ID rejected
    await expect(manager.installLocal(extDir, { mode: 'link' })).rejects.toThrow(/已存在/)

    // Enable with explicit acknowledgement -> active and working
    const enabled = await manager.setEnabled('ext.sample', true, { acknowledgeLocalCode: true })
    expect(enabled.effectiveState).toBe('active')

    const res = (await manager.runCommand('ext.sample', 'scan')) as {
      files: string[]
      blockedInternal: boolean
      hasWrite: boolean
      runs: number
    }
    expect(res.files).toEqual(['note.md'])
    expect(res.blockedInternal).toBe(true)
    expect(res.hasWrite).toBe(false)
    expect(res.runs).toBe(1)

    // Crashing plugin enters error state without breaking ext.sample
    await manager.installLocal(badDir, { mode: 'link', acknowledgeLocalCode: true })
    const badSnap = manager.list().plugins.find(p => p.id === 'ext.crash')
    expect(badSnap?.effectiveState).toBe('error')
    expect(badSnap?.lastError).toContain('boom from plugin')
    const res2 = (await manager.runCommand('ext.sample', 'scan')) as { runs: number }
    expect(res2.runs).toBe(2)

    // Uninstall removes plugin cleanly
    await manager.uninstall('ext.sample')
    expect(manager.list().plugins.some(p => p.id === 'ext.sample')).toBe(false)
    await expect(manager.runCommand('ext.sample', 'scan')).rejects.toThrow()
  })
})

function joinPath(...parts: string[]): string {
  return path.join(...parts)
}
