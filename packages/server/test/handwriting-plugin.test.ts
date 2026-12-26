import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { defaultBuiltinPluginDirs } from '../src/app/config.ts'
import { HostRuntime } from '../src/host/index.ts'
import { handlePluginAsset } from '../src/plugins/http-route.ts'
import { PluginManager } from '../src/plugins/manager.ts'
import { Workspace } from '../src/workspace/workspace.ts'

const createdDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('folio.handwriting built-in plugin discovery, server commands, and assets', () => {
  it('auto-discovers plugins/folio-handwriting as untrusted builtin, runs ink CRUD after trust, and enforces path guards', async () => {
    const builtinDirs = defaultBuiltinPluginDirs()
    expect(builtinDirs.some(dir => path.basename(dir) === 'folio-handwriting')).toBe(true)

    const cfgDir = await makeTempDir('folio-hw-cfg-')
    const wsDir = await makeTempDir('folio-hw-ws-')
    const workspace = await Workspace.open(wsDir)
    const host = new HostRuntime()
    let trusted = true
    const manager = new PluginManager({
      host,
      configDir: cfgDir,
      builtinDirs,
      getWorkspace: () => ({ workspace, materials: undefined, notes: undefined, trusted }),
    })

    try {
      await manager.start()
      const before = manager.list()
      const hw = before.plugins.find(p => p.id === 'folio.handwriting')
      expect(hw).toBeDefined()
      expect(hw?.source).toBe('builtin')
      expect(hw?.trustState).toBe('untrusted')
      expect(hw?.effectiveState).toBe('inactive_untrusted')

      // Must require explicit acknowledgement before activating code plugin
      await expect(manager.setEnabled('folio.handwriting', true)).rejects.toThrow()

      // Trust & activate
      const activeSnap = await manager.setEnabled('folio.handwriting', true, { acknowledgeLocalCode: true })
      expect(activeSnap.effectiveState).toBe('active')
      expect(activeSnap.hasServerEntry).toBe(true)
      expect(activeSnap.hasWebEntry).toBe(true)
      expect(activeSnap.hasStyleEntry).toBe(true)

      // Missing file read returns { exists: false, content: null }
      const missing = await manager.runCommand('folio.handwriting', 'ink:readText', {
        path: 'assets/note.overlay.ink.json',
      })
      expect(missing).toEqual({ exists: false, content: null })

      // Write SVG inline block and read back
      const sampleSvg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 260" data-folio-ink="1"></svg>\n'
      await manager.runCommand('folio.handwriting', 'ink:writeText', {
        path: 'notes/assets/ink-demo.svg',
        content: sampleSvg,
      })
      const diskSvg = await readFile(path.join(wsDir, 'notes/assets/ink-demo.svg'), 'utf8')
      expect(diskSvg).toBe(sampleSvg)

      const readBack = await manager.runCommand('folio.handwriting', 'ink:readText', {
        path: 'notes/assets/ink-demo.svg',
      })
      expect(readBack).toEqual({ exists: true, content: sampleSvg })

      // Write and delete overlay sidecar JSON
      const overlayJson = '{"v":1,"kind":"page-overlay","strokes":[]}\n'
      await manager.runCommand('folio.handwriting', 'ink:writeText', {
        path: 'notes/assets/lec1.overlay.ink.json',
        content: overlayJson,
      })
      const deleted = await manager.runCommand('folio.handwriting', 'ink:deleteFile', {
        path: 'notes/assets/lec1.overlay.ink.json',
      })
      expect(deleted).toEqual({ deleted: true })

      const afterDel = await manager.runCommand('folio.handwriting', 'ink:readText', {
        path: 'notes/assets/lec1.overlay.ink.json',
      })
      expect(afterDel).toEqual({ exists: false, content: null })

      // Deleting already-missing file returns { deleted: false } cleanly
      const delMissing = await manager.runCommand('folio.handwriting', 'ink:deleteFile', {
        path: 'notes/assets/lec1.overlay.ink.json',
      })
      expect(delMissing).toEqual({ deleted: false })

      // Security boundaries: reject .folio/, traversal, non-ink extensions, directories, escaping symlinks, and untrusted workspace writes
      await mkdir(path.join(wsDir, 'notes/assets/dir-as-svg.svg'), { recursive: true })
      await expect(
        manager.runCommand('folio.handwriting', 'ink:deleteFile', {
          path: 'notes/assets/dir-as-svg.svg',
        }),
      ).rejects.toThrow(/不能删除目录/)

      const outsideDir = await makeTempDir('folio-hw-outside-')
      await writeFile(path.join(outsideDir, 'outside.svg'), sampleSvg, 'utf8')
      await symlink(outsideDir, path.join(wsDir, 'notes/escape-link'))
      await expect(
        manager.runCommand('folio.handwriting', 'ink:deleteFile', {
          path: 'notes/escape-link/outside.svg',
        }),
      ).rejects.toThrow()
      expect(await readFile(path.join(outsideDir, 'outside.svg'), 'utf8')).toBe(sampleSvg)

      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: '.folio/evil.svg',
          content: sampleSvg,
        }),
      ).rejects.toThrow()
      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: '../escape.svg',
          content: sampleSvg,
        }),
      ).rejects.toThrow()
      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: 'notes/hack.md',
          content: '# nope',
        }),
      ).rejects.toThrow()

      trusted = false
      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: 'notes/assets/ink-untrusted.svg',
          content: sampleSvg,
        }),
      ).rejects.toThrow()

      // Verify all ESM/CSS plugin assets are servable via handlePluginAsset (HEAD check)
      for (const asset of [
        'web.mjs',
        'style.css',
        'ink-engine.mjs',
        'svg-codec.mjs',
        'toolbar.mjs',
        'inline-block.mjs',
        'overlay-layer.mjs',
      ]) {
        let status = 0
        const fakeRes = {
          writeHead: (code: number) => {
            status = code
          },
          end: () => undefined,
          on: () => fakeRes,
        } as unknown as ServerResponse
        const served = await handlePluginAsset(manager, fakeRes, `/api/plugins/folio.handwriting/${asset}`, true)
        expect(served, `asset ${asset} must be served`).toBe(true)
        expect(status, `asset ${asset} must return 200`).toBe(200)
      }
    } finally {
      await manager.dispose()
      await workspace.close()
      await host.stop()
    }
  })

  it('discovers built-in plugins from a packaged release plugins directory layout', async () => {
    const releasePluginsRoot = await makeTempDir('folio-hw-release-plugins-')
    const pluginDir = path.join(releasePluginsRoot, 'folio-handwriting')
    await mkdir(pluginDir, { recursive: true })
    await writeFile(
      path.join(pluginDir, 'folio-plugin.json'),
      JSON.stringify({ schemaVersion: 1, id: 'folio.handwriting', name: 'HW', version: '0.1.0', description: 'hw', kind: 'code' }),
      'utf8',
    )
    const found = defaultBuiltinPluginDirs([path.join(releasePluginsRoot, 'nonexistent'), releasePluginsRoot])
    expect(found).toEqual([pluginDir])
  })

  it('P0-1: reads back a >8 MiB legacy indented overlay JSON written through the plugin without too_large truncation', async () => {
    const builtinDirs = defaultBuiltinPluginDirs()
    const cfgDir = await makeTempDir('folio-hw-large-cfg-')
    const wsDir = await makeTempDir('folio-hw-large-ws-')
    const workspace = await Workspace.open(wsDir)
    const host = new HostRuntime()
    const manager = new PluginManager({
      host,
      configDir: cfgDir,
      builtinDirs,
      getWorkspace: () => ({ workspace, materials: undefined, notes: undefined, trusted: true }),
    })

    try {
      await manager.start()
      await manager.setEnabled('folio.handwriting', true, { acknowledgeLocalCode: true })

      // Keep a genuine >8 MiB legacy indented overlay JSON sample (900 strokes x 120 points)
      const strokes = Array.from({ length: 900 }, (_, i) => ({
        id: `s-${i}`,
        tool: 'pen',
        colorId: 'ink',
        size: 4,
        points: Array.from({ length: 120 }, (_, x) => ({ x: x + 0.12, y: i + 0.35, p: 0.52 })),
      }))
      const legacyIndentedJson = `${JSON.stringify({ v: 1, kind: 'page-overlay', docPath: 'a.md', refWidth: 720, strokes }, null, 2)}\n`
      expect(Buffer.byteLength(legacyIndentedJson, 'utf8')).toBeGreaterThan(8 * 1024 * 1024)
      expect(Buffer.byteLength(legacyIndentedJson, 'utf8')).toBeLessThan(16 * 1024 * 1024)

      await manager.runCommand('folio.handwriting', 'ink:writeText', {
        path: 'assets/a.overlay.ink.json',
        content: legacyIndentedJson,
      })

      const readBack = (await manager.runCommand('folio.handwriting', 'ink:readText', {
        path: 'assets/a.overlay.ink.json',
        withMeta: true,
      })) as { exists: boolean; content: string | null; mtimeMs: number; size: number }
      expect(readBack.exists).toBe(true)
      expect(readBack.content).toBe(legacyIndentedJson)
      expect(readBack.size).toBe(Buffer.byteLength(legacyIndentedJson, 'utf8'))
      expect(typeof readBack.mtimeMs).toBe('number')

      // Optimistic concurrency: stale expectedMtimeMs rejects with WorkspaceError('conflict') without overwriting disk
      const originalOnDisk = await readFile(path.join(wsDir, 'assets/a.overlay.ink.json'), 'utf8')
      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: 'assets/a.overlay.ink.json',
          content: '{"v":1,"kind":"page-overlay","docPath":"a.md","refWidth":720,"strokes":[]}\n',
          expectedMtimeMs: readBack.mtimeMs - 5000,
          withMeta: true,
        }),
      ).rejects.toMatchObject({ code: 'conflict' })
      expect(await readFile(path.join(wsDir, 'assets/a.overlay.ink.json'), 'utf8')).toBe(originalOnDisk)

      // createExclusive rejects overwriting an existing file with WorkspaceError('exists')
      await expect(
        manager.runCommand('folio.handwriting', 'ink:writeText', {
          path: 'assets/a.overlay.ink.json',
          content: '{"v":1,"kind":"page-overlay","docPath":"a.md","refWidth":720,"strokes":[]}\n',
          createExclusive: true,
          withMeta: true,
        }),
      ).rejects.toMatchObject({ code: 'exists' })
      expect(await readFile(path.join(wsDir, 'assets/a.overlay.ink.json'), 'utf8')).toBe(originalOnDisk)
    } finally {
      await manager.dispose()
      await workspace.close()
      await host.stop()
    }
  })

  it('P0-1 + P1-5: real-disk OverlayDocStore & InlineDocStore preserve original files on read failure and external conflict', async () => {
    const { OverlayDocStore } = await import('../../../plugins/folio-handwriting/overlay-layer.mjs')
    const { InlineDocStore } = await import('../../../plugins/folio-handwriting/inline-block.mjs')
    const { encodeInkBlockSvg, encodeOverlayJson, overlayPathForNote } = await import('../../../plugins/folio-handwriting/svg-codec.mjs')

    const builtinDirs = defaultBuiltinPluginDirs()
    const cfgDir = await makeTempDir('folio-hw-disk-cfg-')
    const wsDir = await makeTempDir('folio-hw-disk-ws-')
    const workspace = await Workspace.open(wsDir)
    const host = new HostRuntime()
    const manager = new PluginManager({
      host,
      configDir: cfgDir,
      builtinDirs,
      getWorkspace: () => ({ workspace, materials: undefined, notes: undefined, trusted: true }),
    })

    try {
      await manager.start()
      await manager.setEnabled('folio.handwriting', true, { acknowledgeLocalCode: true })

      const makeIo = () => ({
        readText: (relPath: string, _wsKey?: string | null, opts?: { withMeta?: boolean }) =>
          manager.runCommand('folio.handwriting', 'ink:readText', { path: relPath, ...(opts?.withMeta ? { withMeta: true } : {}) }) as Promise<{
            exists: boolean
            content: string | null
            mtimeMs?: number | null
            size?: number
          }>,
        writeText: (relPath: string, content: string, _wsKey?: string | null, opts?: { withMeta?: boolean; expectedMtimeMs?: number; createExclusive?: boolean }) =>
          manager.runCommand('folio.handwriting', 'ink:writeText', { path: relPath, content, ...opts }) as Promise<{
            ok: boolean
            path?: string
            skipped?: boolean
            mtimeMs?: number
            size?: number
          }>,
        deleteFile: (relPath: string, _wsKey?: string | null, opts?: { expectedMtimeMs?: number }) =>
          manager.runCommand('folio.handwriting', 'ink:deleteFile', { path: relPath, ...opts }) as Promise<{
            deleted: boolean
            skipped?: boolean
          }>,
      })

      // 1. Corrupt overlay file on disk must NEVER be overwritten when opened and edited
      const corruptPath = overlayPathForNote('corrupt.md')
      const corruptOriginal = '{not valid json!!!'
      await manager.runCommand('folio.handwriting', 'ink:writeText', { path: corruptPath, content: corruptOriginal })
      const store = new OverlayDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, makeIo())
      const badRec = store.retain('corrupt.md')
      await store.ensureLoaded('corrupt.md')
      expect(badRec.status).toBe('error')
      expect(store.canEdit('corrupt.md')).toBe(false)
      badRec.history.commit([{ id: 'x', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 1, y: 1, p: 0.5 }] }])
      store.markDirty('corrupt.md', 720)
      await store.flushAll()
      expect(await readFile(path.join(wsDir, corruptPath), 'utf8')).toBe(corruptOriginal)

      // 2. Two inline widgets referencing the same SVG share state -> 10 + 1 + 1 = 12 strokes on disk
      const initial10 = Array.from({ length: 10 }, (_, i) => ({
        id: `init-${i}`,
        tool: 'pen' as const,
        colorId: 'ink',
        size: 4,
        points: [{ x: 10 + i * 5, y: 20, p: 0.5 }, { x: 20 + i * 5, y: 40, p: 0.6 }],
      }))
      const svgPath = 'assets/ink-shared.svg'
      await manager.runCommand('folio.handwriting', 'ink:writeText', {
        path: svgPath,
        content: encodeInkBlockSvg({ width: 720, height: 260, paper: 'dot', strokes: initial10 }),
      })
      const inlineStore = new InlineDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, makeIo())
      const refA = inlineStore.retain(svgPath, 'note.md')
      const refB = inlineStore.retain(svgPath, 'note.md')
      expect(refA).toBe(refB)
      await inlineStore.ensureLoaded(refA)
      expect(refA.history.strokes).toHaveLength(10)

      refA.history.commit([...refA.history.strokes, { id: 'from-a', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: 50, y: 50, p: 0.5 }] }])
      inlineStore.markDirty(refA)
      await inlineStore.flushRecord(refA)
      refB.history.commit([...refB.history.strokes, { id: 'from-b', tool: 'pen', colorId: 'crimson', size: 4, points: [{ x: 80, y: 80, p: 0.5 }] }])
      inlineStore.markDirty(refB)
      await inlineStore.flushRecord(refB)

      const reopenStore = new InlineDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, makeIo())
      const reopened = reopenStore.retain(svgPath, 'note.md')
      await reopenStore.ensureLoaded(reopened)
      expect(reopened.history.strokes).toHaveLength(12)
      expect(reopened.history.strokes.map(s => s.id)).toContain('from-a')
      expect(reopened.history.strokes.map(s => s.id)).toContain('from-b')

      // 3. External modification conflict on SVG: disk file stays untouched AND local copy is saved to `.conflict-*.svg`
      const externalSvg = encodeInkBlockSvg({
        width: 720,
        height: 260,
        paper: 'grid',
        strokes: [{ id: 'external-only', tool: 'pen', colorId: 'emerald', size: 4, points: [{ x: 15, y: 15, p: 0.7 }] }],
      })
      await manager.runCommand('folio.handwriting', 'ink:writeText', { path: svgPath, content: externalSvg })

      // `refA` still holds stale mtimeMs from before external write
      refA.history.commit([...refA.history.strokes, { id: 'local-conflict', tool: 'pen', colorId: 'amber', size: 4, points: [{ x: 90, y: 90, p: 0.5 }] }])
      inlineStore.markDirty(refA)
      const conflictFlush = await inlineStore.flushRecord(refA)
      expect(conflictFlush.ok).toBe(false)
      expect(refA.status).toBe('conflict')
      expect(refA.conflictCopyPath).toMatch(/^assets\/ink-shared\.conflict-\d+-[a-z0-9]+\.svg$/)
      // External disk file must NOT be overwritten
      expect(await readFile(path.join(wsDir, svgPath), 'utf8')).toBe(externalSvg)
      // Local conflicting strokes must be preserved in the conflict backup file
      const backupSvg = await readFile(path.join(wsDir, refA.conflictCopyPath!), 'utf8')
      expect(backupSvg).toContain('local-conflict')

      // 4. External modification conflict on Overlay: disk file stays untouched AND backup is written
      const ovlPath = overlayPathForNote('multi.md')
      const ovlStore = new OverlayDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, makeIo())
      const ovlRec = ovlStore.retain('multi.md')
      await ovlStore.ensureLoaded('multi.md')
      ovlRec.history.commit([{ id: 'local-ovl-1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 10, y: 10, p: 0.5 }] }])
      ovlStore.markDirty('multi.md', 720)
      expect(await ovlStore.flush('multi.md')).toBe(true)

      const externalOvl = encodeOverlayJson({
        docPath: 'multi.md',
        refWidth: 720,
        strokes: [{ id: 'external-ovl', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: 40, y: 40, p: 0.6 }] }],
      })
      await manager.runCommand('folio.handwriting', 'ink:writeText', { path: ovlPath, content: externalOvl })

      ovlRec.history.commit([...ovlRec.history.strokes, { id: 'local-ovl-2', tool: 'pen', colorId: 'crimson', size: 4, points: [{ x: 60, y: 60, p: 0.5 }] }])
      ovlStore.markDirty('multi.md', 720)
      expect(await ovlStore.flush('multi.md')).toBe(false)
      expect(ovlRec.status).toBe('conflict')
      expect(ovlRec.conflictCopyPath).toMatch(/\.conflict-\d+-[a-z0-9]+\.overlay\.ink\.json$/)
      expect(await readFile(path.join(wsDir, ovlPath), 'utf8')).toBe(externalOvl)
      const backupOvl = await readFile(path.join(wsDir, ovlRec.conflictCopyPath!), 'utf8')
      expect(backupOvl).toContain('local-ovl-2')

      // 5. P1-4 v1 compatibility: read-only browse never rewrites v1 bytes; failed first upgrade preserves v1; retry creates .v1-backup & v2
      const { v1BackupPath } = await import('../../../plugins/folio-handwriting/svg-codec.mjs')
      const v1Note = 'legacy-v1.md'
      const v1Path = overlayPathForNote(v1Note)
      const originalV1 = encodeOverlayJson({
        docPath: v1Note,
        refWidth: 720,
        strokes: [{ id: 'old-v1-stroke', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 12, y: 34, p: 0.5 }] }],
      })
      await manager.runCommand('folio.handwriting', 'ink:writeText', { path: v1Path, content: originalV1 })

      let failWrites = false
      const baseIo = makeIo()
      const flakyIo = {
        ...baseIo,
        writeText: async (
          relPath: string,
          content: string,
          wsKey?: string | null,
          opts?: { withMeta?: boolean; expectedMtimeMs?: number; createExclusive?: boolean },
        ) => {
          if (failWrites) throw new Error('ENOSPC: simulated disk full during v1->v2 upgrade')
          return baseIo.writeText(relPath, content, wsKey, opts)
        },
      }
      const v1Store = new OverlayDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, flakyIo)
      const v1Rec = v1Store.retain(v1Note)
      await v1Store.ensureLoaded(v1Note)
      expect(v1Rec.status).toBe('ready')
      expect(v1Rec.history.strokes).toHaveLength(1)
      // Read-only browse MUST leave original v1 file bytes 100% untouched
      expect(await readFile(path.join(wsDir, v1Path), 'utf8')).toBe(originalV1)

      // Add a new v2 anchored group alongside preserved v1 legacy group, then fail first write
      const upgradedGroups = [
        ...v1Rec.history.groups,
        {
          id: 'g-new-v2',
          anchor: {
            kind: 'block',
            blockType: 'math-block',
            source: { from: 0, to: 12, exact: '$$E = mc^2$$', prefix: '', suffix: '' },
          },
          referenceBounds: { x: 100, y: 100, width: 70, height: 25 },
          transform: 'content-scale',
          strokes: [{ id: 'new-v2-stroke', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: 0, y: 0, p: 0.6 }] }],
        },
      ]
      v1Rec.history.commitGroups(upgradedGroups)
      v1Store.markDirty(v1Note, 720)
      failWrites = true
      expect(await v1Store.flush(v1Note)).toBe(false)
      // Original v1 file on disk MUST remain completely intact after failed upgrade
      expect(await readFile(path.join(wsDir, v1Path), 'utf8')).toBe(originalV1)
      expect(v1Rec.dirty).toBe(true)

      // Retry flush -> succeeds, creates recoverable .v1-backup, and writes v2 preserving BOTH old & new strokes
      failWrites = false
      expect(await v1Store.flush(v1Note)).toBe(true)
      const v1Bak = await readFile(path.join(wsDir, v1BackupPath(v1Path)), 'utf8')
      expect(v1Bak).toBe(originalV1)
      const upgradedDisk = JSON.parse(await readFile(path.join(wsDir, v1Path), 'utf8')) as {
        v: number
        groups: Array<{ anchor: { kind: string }; strokes: Array<{ id: string }> }>
      }
      expect(upgradedDisk.v).toBe(2)
      expect(upgradedDisk.groups.map(g => g.anchor.kind)).toEqual(['legacy-page', 'block'])
      expect(upgradedDisk.groups.flatMap(g => g.strokes.map(s => s.id))).toEqual(['old-v1-stroke', 'new-v2-stroke'])

      // 6. P1-4 anchor persistence on document save: persists shifted offsets & orphaned flag without adding ink undo steps or touching v1-only files
      const syncNote = 'sync-dup.md'
      const syncPath = overlayPathForNote(syncNote)
      const syncStore = new OverlayDocStore({ workspaceKey: () => 'ws:1', notify: () => undefined }, baseIo)
      const syncRec = syncStore.retain(syncNote)
      await syncStore.ensureLoaded(syncNote)
      syncRec.history.commitGroups([
        {
          id: 'g-sync',
          anchor: {
            kind: 'block',
            blockType: 'math-block',
            source: { from: 20, to: 32, exact: '$$E = mc^2$$', prefix: '前文\n\n', suffix: '\n\n后文' },
          },
          referenceBounds: { x: 100, y: 100, width: 70, height: 25 },
          transform: 'content-scale',
          strokes: [{ id: 'sync-s1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 0, y: 0, p: 0.5 }] }],
        },
      ])
      syncStore.markDirty(syncNote, 720)
      expect(await syncStore.flush(syncNote)).toBe(true)

      // Simulate inserting identical formula before target (liveAnchors shifted 20..32 -> 34..46) & doc saved
      syncRec.liveAnchors.set('g-sync', { from: 34, to: 46, deletedInSession: false, resolvedBlock: null })
      syncRec.anchorDirty = true
      expect(
        await syncStore.syncAnchorsOnDocumentSave(syncNote, 'saved-text', () => [
          { blockType: 'math-block', from: 20, to: 32, exact: '$$E = mc^2$$', prefix: '前文\n\n', suffix: '\n\n$$E = mc^2$$' },
          { blockType: 'math-block', from: 34, to: 46, exact: '$$E = mc^2$$', prefix: '$$E = mc^2$$\n\n', suffix: '\n\n后文' },
        ]),
      ).toBe(true)
      const afterShiftDisk = JSON.parse(await readFile(path.join(wsDir, syncPath), 'utf8')) as {
        groups: Array<{ anchor: { orphaned?: boolean; source: { from: number; to: number; prefix: string } } }>
      }
      expect(afterShiftDisk.groups[0]!.anchor.source.from).toBe(34)
      expect(afterShiftDisk.groups[0]!.anchor.source.to).toBe(46)
      expect(afterShiftDisk.groups[0]!.anchor.source.prefix).toBe('$$E = mc^2$$\n\n')
      expect(afterShiftDisk.groups[0]!.anchor.orphaned).toBeUndefined()

      // Simulate deleting target in session & doc saved -> persists `orphaned: true` + `orphanMeta` on disk
      syncRec.liveAnchors.set('g-sync', {
        from: 34,
        to: 34,
        deletedInSession: true,
        deletedRange: { from: 34, to: 34 },
        excludedSiblings: [{ from: 80, to: 92 }],
        restoredRange: null,
        resolvedBlock: null,
      })
      syncRec.anchorDirty = true
      expect(
        await syncStore.syncAnchorsOnDocumentSave(
          syncNote,
          'deleted-text',
          () => [
            {
              blockType: 'math-block',
              from: 80,
              to: 92,
              exact: '$$E = mc^2$$',
              prefix: '另一段\n\n',
              suffix: '\n\n结尾',
              headingPath: ['# 例题二'],
            },
          ],
          (_anchor, opts) => (opts?.deletedInSession === true && !opts?.restoredRange ? { status: 'deleted' } : { status: 'deleted' }),
        ),
      ).toBe(true)
      const afterDeleteDisk = JSON.parse(await readFile(path.join(wsDir, syncPath), 'utf8')) as {
        groups: Array<{
          anchor: {
            orphaned?: boolean
            orphanMeta?: { deletedFrom: number; deletedTo: number; excludedRanges: Array<{ from: number; to: number }>; remainingCount: number }
            source: { from: number; to: number }
          }
        }>
      }
      expect(afterDeleteDisk.groups[0]!.anchor.orphaned).toBe(true)
      expect(afterDeleteDisk.groups[0]!.anchor.source.from).toBe(34)
      expect(afterDeleteDisk.groups[0]!.anchor.orphanMeta).toEqual({
        deletedFrom: 34,
        deletedTo: 34,
        excludedRanges: [{ from: 80, to: 92 }],
        remainingCount: 1,
      })

      // Simulate Undo restoring original target at 34..46 right before save -> clears `orphaned` and `orphanMeta`!
      const restoredBlock = {
        blockType: 'math-block',
        from: 34,
        to: 46,
        exact: '$$E = mc^2$$',
        prefix: '$$E = mc^2$$\n\n',
        suffix: '\n\n后文',
        headingPath: ['# 例题一'],
      }
      syncRec.liveAnchors.set('g-sync', {
        from: 34,
        to: 46,
        deletedInSession: true,
        deletedRange: { from: 34, to: 46 },
        excludedSiblings: [{ from: 92, to: 104 }],
        restoredRange: { from: 34, to: 46 },
        resolvedBlock: null,
      })
      expect(
        await syncStore.syncAnchorsOnDocumentSave(
          syncNote,
          'restored-text',
          () => [restoredBlock],
          (_anchor, opts) => (opts?.restoredRange ? { status: 'matched', block: restoredBlock } : { status: 'deleted' }),
        ),
      ).toBe(true)
      const afterUndoSaveDisk = JSON.parse(await readFile(path.join(wsDir, syncPath), 'utf8')) as {
        groups: Array<{
          anchor: {
            orphaned?: boolean
            orphanMeta?: unknown
            source: { from: number; to: number; headingPath?: string[] }
          }
        }>
      }
      expect(afterUndoSaveDisk.groups[0]!.anchor.orphaned).toBeUndefined()
      expect(afterUndoSaveDisk.groups[0]!.anchor.orphanMeta).toBeUndefined()
      expect(afterUndoSaveDisk.groups[0]!.anchor.source.from).toBe(34)
      expect(afterUndoSaveDisk.groups[0]!.anchor.source.headingPath).toEqual(['# 例题一'])
    } finally {
      await manager.dispose()
      await workspace.close()
      await host.stop()
    }
  })
})
