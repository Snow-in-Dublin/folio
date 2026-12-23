import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkbenchServer } from '../src/app/server.ts'
import { HistoryStore } from '../src/workspace/history-store.ts'
import { WorkspaceRegistry } from '../src/workspace/workspace-registry.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'
import { openBrowserSession, TestClient } from './helpers.ts'

const dirs: string[] = []
const makeTemp = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

describe('S1–S3 Start page & global history (H01–H08)', () => {
  it('H01: migrates 20 legacy entries once and keeps >20 workspaces without cap', async () => {
    const cfgDir = await makeTemp('folio-h01-cfg-')
    const wsRoot = await makeTemp('folio-h01-ws-')
    const regFile = join(cfgDir, 'workspaces.json')
    const histFile = join(cfgDir, 'history.json')
    const registry = new WorkspaceRegistry({ file: regFile })

    for (let i = 1; i <= 20; i++) {
      const dir = join(wsRoot, `legacy-${String(i).padStart(2, '0')}`)
      await mkdir(dir, { recursive: true })
      await registry.remember(dir, i <= 3)
    }

    const store = new HistoryStore({ file: histFile, registry })
    const initial = await store.list({ list: 'workspaces', order: 'recent', limit: 100 })
    expect(initial.total).toBe(20)

    // Add 15 more workspaces (35 total). history.json MUST retain all 35; workspaces.json.recent stays <= 20.
    for (let i = 21; i <= 35; i++) {
      const dir = join(wsRoot, `extra-${String(i).padStart(2, '0')}`)
      await mkdir(dir, { recursive: true })
      await registry.remember(dir, false)
      await store.recordWorkspaceOpened(dir)
    }

    const after = await store.list({ list: 'workspaces', order: 'recent', limit: 100 })
    expect(after.total).toBe(35)
    expect(after.rows).toHaveLength(35)

    const regAfter = await registry.read()
    expect(regAfter.data.recent.length).toBeLessThanOrEqual(20)
  })

  it('H02: clearing recent files never resurrects after restart', async () => {
    const cfgDir = await makeTemp('folio-h02-cfg-')
    const wsDir = await makeTemp('folio-h02-ws-')
    await writeFile(join(wsDir, 'note.md'), '# hello\n', 'utf8')
    const regFile = join(cfgDir, 'workspaces.json')
    const histFile = join(cfgDir, 'history.json')
    const registry = new WorkspaceRegistry({ file: regFile })

    const s1 = new HistoryStore({ file: histFile, registry })
    await s1.recordWorkspaceOpened(wsDir)
    const wsId = workspaceIdForRoot(wsDir)
    await s1.recordFileOpened({
      requestId: 'fo-1',
      workspaceId: wsId,
      canonicalPath: wsDir,
      relativePath: 'note.md',
      kind: 'markdown',
      sourceVersion: 'v1',
      lastLine: 1,
    })
    const before = await s1.list({ list: 'files', order: 'recent', limit: 50 })
    expect(before.total).toBe(1)

    await s1.applyEdit({ op: 'clearFiles', baseRevision: before.revision, requestId: 'clr-1' })

    // Simulate restart with a brand new HistoryStore instance.
    const s2 = new HistoryStore({ file: histFile, registry })
    const after = await s2.list({ list: 'files', order: 'recent', limit: 50 })
    expect(after.total).toBe(0)
    const wsAfter = await s2.list({ list: 'workspaces', order: 'recent', limit: 50 })
    expect(wsAfter.total).toBe(1)
  })

  it('H03: disambiguates same-name files across two workspaces by workspaceId + relativePath', async () => {
    const cfgDir = await makeTemp('folio-h03-cfg-')
    const wsA = await makeTemp('folio-h03-a-')
    const wsB = await makeTemp('folio-h03-b-')
    const registry = new WorkspaceRegistry({ file: join(cfgDir, 'workspaces.json') })
    const store = new HistoryStore({ file: join(cfgDir, 'history.json'), registry })

    await store.recordWorkspaceOpened(wsA)
    await store.recordWorkspaceOpened(wsB)
    const idA = workspaceIdForRoot(wsA)
    const idB = workspaceIdForRoot(wsB)

    await store.recordFileOpened({
      requestId: 'a1',
      workspaceId: idA,
      canonicalPath: wsA,
      relativePath: '复习提纲.md',
      kind: 'markdown',
      sourceVersion: 'va',
      lastLine: 12,
    })
    await store.recordFileOpened({
      requestId: 'b1',
      workspaceId: idB,
      canonicalPath: wsB,
      relativePath: '复习提纲.md',
      kind: 'markdown',
      sourceVersion: 'vb',
      lastLine: 45,
    })

    const files = await store.list({ list: 'files', order: 'recent', limit: 10 })
    expect(files.total).toBe(2)
    const rowA = files.rows.find(r => 'workspaceId' in r && r.workspaceId === idA) as { relativePath: string; lastLine?: number }
    const rowB = files.rows.find(r => 'workspaceId' in r && r.workspaceId === idB) as { relativePath: string; lastLine?: number }
    expect(rowA.relativePath).toBe('复习提纲.md')
    expect(rowA.lastLine).toBe(12)
    expect(rowB.relativePath).toBe('复习提纲.md')
    expect(rowB.lastLine).toBe(45)
  })

  it('H04: pin, forgetWorkspace keeps trust, and relocate does NOT inherit trust', async () => {
    const cfgDir = await makeTemp('folio-h04-cfg-')
    const wsOld = await makeTemp('folio-h04-old-')
    const wsMoved = await makeTemp('folio-h04-moved-')
    const regFile = join(cfgDir, 'workspaces.json')
    const histFile = join(cfgDir, 'history.json')
    const registry = new WorkspaceRegistry({ file: regFile })
    await registry.remember(wsOld, true)

    const store = new HistoryStore({ file: histFile, registry })
    await store.recordWorkspaceOpened(wsOld)
    const oldId = workspaceIdForRoot(wsOld)
    await store.recordFileOpened({
      requestId: 'f-old',
      workspaceId: oldId,
      canonicalPath: wsOld,
      relativePath: 'a.md',
      kind: 'markdown',
      sourceVersion: 'v1',
    })

    let snap = await store.getSnapshot()
    await store.applyEdit({ op: 'pin', baseRevision: snap.revision, requestId: 'p-1', workspaceId: oldId, pinned: true })
    let listed = await store.list({ list: 'workspaces', order: 'recent', limit: 10 })
    expect((listed.rows[0] as { pinned: boolean }).pinned).toBe(true)

    snap = await store.getSnapshot()
    await store.applyEdit({ op: 'relocate', baseRevision: snap.revision, requestId: 'rel-1', workspaceId: oldId, validatedPath: wsMoved })
    const movedId = workspaceIdForRoot(wsMoved)
    expect(movedId).not.toBe(oldId)
    const regAfterRel = await registry.read()
    expect(registry.isTrusted(regAfterRel.data, wsMoved)).toBe(false)
    expect(registry.isTrusted(regAfterRel.data, wsOld)).toBe(true)

    snap = await store.getSnapshot()
    await store.applyEdit({ op: 'forgetWorkspace', baseRevision: snap.revision, requestId: 'fg-1', workspaceId: movedId })
    listed = await store.list({ list: 'workspaces', order: 'recent', limit: 10 })
    expect(listed.total).toBe(0)
    const filesAfter = await store.list({ list: 'files', order: 'recent', limit: 10 })
    expect(filesAfter.total).toBe(0)
    // Trust on wsOld was NEVER revoked by forgetWorkspace.
    const regFinal = await registry.read()
    expect(registry.isTrusted(regFinal.data, wsOld)).toBe(true)
  })

  it('H05: true unbound startup rejects workspace calls and allows single-winner home/open', async () => {
    const cfgDir = await makeTemp('folio-h05-cfg-')
    const wsTarget = await makeTemp('folio-h05-ws-')
    await writeFile(join(wsTarget, 'lesson.md'), '# Lesson\n', 'utf8')
    const server = await createWorkbenchServer(
      {
        launchMode: 'home',
        port: 0,
        token: 'token-h05-0123456789',
      },
      {
        userSettingsFile: join(cfgDir, 'settings.yml'),
        workspacesFile: join(cfgDir, 'workspaces.json'),
        workspaceStateDir: join(cfgDir, 'state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        const hello = await client.waitFor(m => m.type === 'home/hello')
        expect(hello.launchMode).toBe('home')
        expect(typeof hello.backendInstanceId).toBe('string')

        // Workspace-bound calls MUST be rejected while unbound.
        const fsRes = await client.request('fs/list', {})
        expect(fsRes.ok).toBe(false)
        const noteRes = await client.request('notes/search', {})
        expect(noteRes.ok).toBe(false)
        const wsSetRes = await client.request('settings/set', { scope: 'workspace', patch: { startup: { mode: 'home' } } })
        expect(wsSetRes.ok).toBe(false)

        // User-scope startup preference works while unbound.
        const userSetRes = await client.request('settings/set', { scope: 'user', patch: { startup: { mode: 'home' } } })
        expect(userSetRes.ok).toBe(true)

        // Two concurrent home/open calls: exactly one binds, the other gets conflict.
        const [r1, r2] = await Promise.all([
          client.request('home/open', { backendInstanceId: hello.backendInstanceId, requestId: 'ho-1', path: wsTarget }),
          client.request('home/open', { backendInstanceId: hello.backendInstanceId, requestId: 'ho-2', path: wsTarget }),
        ])
        const successes = [r1, r2].filter(r => r.ok)
        const failures = [r1, r2].filter(r => !r.ok)
        expect(successes).toHaveLength(1)
        expect(failures).toHaveLength(1)
        expect((failures[0] as { ok: false; error: { code: string } }).error.code).toBe('conflict')

        // Now bound: fs/list sees lesson.md and history.json contains ONLY wsTarget (no dummy placeholder).
        const listed = await client.call('fs/list', {})
        expect(listed.entries.some(e => e.path === 'lesson.md')).toBe(true)

        const rawHist = JSON.parse(await readFile(join(cfgDir, 'history.json'), 'utf8')) as { workspaces: { canonicalPath: string }[] }
        expect(rawHist.workspaces).toHaveLength(1)
        expect(rawHist.workspaces[0]?.canonicalPath).toContain('folio-h05-ws-')
        expect(rawHist.workspaces[0]?.canonicalPath).not.toContain('folio-unbound-')
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }
  })

  it('H06: reports corrupt history.json and recovers cleanly without reviving legacy cache', async () => {
    const cfgDir = await makeTemp('folio-h06-cfg-')
    const wsLegacy = await makeTemp('folio-h06-legacy-')
    const regFile = join(cfgDir, 'workspaces.json')
    const histFile = join(cfgDir, 'history.json')
    const registry = new WorkspaceRegistry({ file: regFile })
    await registry.remember(wsLegacy, true)
    await writeFile(histFile, '{broken-json', 'utf8')

    const store = new HistoryStore({ file: histFile, registry })
    const broken = await store.list({ list: 'workspaces', order: 'recent', limit: 20 })
    expect(broken.corrupt).toBe(true)

    const recovered = await store.recoverCorrupt()
    expect(recovered.backupPath).toBeTruthy()
    const after = await store.list({ list: 'workspaces', order: 'recent', limit: 20 })
    expect(after.corrupt).toBeUndefined()
    // MUST NOT resurrect legacy entries from workspaces.json.recent on recovery.
    expect(after.total).toBe(0)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'H06b: refuses to overwrite an unreadable history.json with empty history',
    async () => {
      const cfgDir = await makeTemp('folio-h06b-cfg-')
      const wsDir = await makeTemp('folio-h06b-ws-')
      const regFile = join(cfgDir, 'workspaces.json')
      const histFile = join(cfgDir, 'history.json')
      const registry = new WorkspaceRegistry({ file: regFile })
      const store = new HistoryStore({ file: histFile, registry })
      await store.recordWorkspaceOpened(wsDir)
      const before = await readFile(histFile, 'utf8')
      await chmod(histFile, 0o000)
      try {
        await expect(store.recordWorkspaceOpened('/tmp/other-ws')).rejects.toThrow()
        await store.updateFilePosition({ workspaceId: workspaceIdForRoot(wsDir), relativePath: 'a.md', sourceVersion: 'v1', lastLine: 2 })
        await chmod(histFile, 0o600)
        expect(await readFile(histFile, 'utf8')).toBe(before)
      } finally {
        await chmod(histFile, 0o600).catch(() => undefined)
      }
    },
  )

  it('H07: fs/rename (file and dir) and fs/delete sync history entries', async () => {
    const cfgDir = await makeTemp('folio-h07-cfg-')
    const wsDir = await makeTemp('folio-h07-ws-')
    await mkdir(join(wsDir, 'sub'), { recursive: true })
    await writeFile(join(wsDir, 'sub/a.md'), '# A\n', 'utf8')

    const server = await createWorkbenchServer(
      {
        workspaceRoot: wsDir,
        launchMode: 'explicit',
        port: 0,
        token: 'token-h07-0123456789',
        trustInitialWorkspace: false,
      },
      {
        userSettingsFile: join(cfgDir, 'settings.yml'),
        workspacesFile: join(cfgDir, 'workspaces.json'),
        workspaceStateDir: join(cfgDir, 'state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        const hello = await client.waitFor(m => m.type === 'hello')
        const stamp = {
          workspaceId: hello.workspaceId,
          workspaceEpoch: hello.workspaceEpoch,
          backendInstanceId: hello.backendInstanceId,
        }
        await client.call('history/fileOpened', {
          ...stamp,
          requestId: 'fo-7',
          relativePath: 'sub/a.md',
          kind: 'markdown',
          sourceVersion: 'v1',
          lastLine: 3,
        })
        await client.call('fs/rename', { ...stamp, from: 'sub', to: 'renamed' })
        let files = await client.call('history/list', { list: 'files', order: 'recent', limit: 20 })
        expect((files.rows[0] as { relativePath: string }).relativePath).toBe('renamed/a.md')

        await client.call('fs/delete', { ...stamp, path: 'renamed/a.md' })
        files = await client.call('history/list', { list: 'files', order: 'recent', limit: 20 })
        expect(files.total).toBe(0)
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }
  })

  it('H08: startup.mode=home and missing lastActiveId safely open unbound start page', async () => {
    const cfgDir = await makeTemp('folio-h08-cfg-')
    const regFile = join(cfgDir, 'workspaces.json')
    const settingsFile = join(cfgDir, 'settings.yml')
    const histFile = join(cfgDir, 'history.json')
    const registry = new WorkspaceRegistry({ file: regFile })
    const store = new HistoryStore({ file: histFile, registry })
    const wsDir = await makeTemp('folio-h08-ws-')
    await store.recordWorkspaceOpened(wsDir)
    await writeFile(settingsFile, 'startup:\n  mode: home\n', 'utf8')

    const s1 = await createWorkbenchServer(
      { launchMode: 'resume', port: 0, token: 'token-h08a-0123456789' },
      { userSettingsFile: settingsFile, workspacesFile: regFile, workspaceStateDir: join(cfgDir, 'state') },
    )
    const r1 = await s1.start()
    try {
      const cookie = await openBrowserSession(r1)
      const c1 = await TestClient.connect(r1, { cookie })
      try {
        const hello = await c1.waitFor(m => m.type === 'home/hello')
        expect(hello.reason).toContain('开始页')
      } finally {
        await c1.close()
      }
    } finally {
      await s1.stop()
    }

    // Now resume mode, but delete the last workspace folder.
    await writeFile(settingsFile, 'startup:\n  mode: resume\n', 'utf8')
    await rm(wsDir, { recursive: true, force: true })
    const s2 = await createWorkbenchServer(
      { launchMode: 'resume', port: 0, token: 'token-h08b-0123456789' },
      { userSettingsFile: settingsFile, workspacesFile: regFile, workspaceStateDir: join(cfgDir, 'state') },
    )
    const r2 = await s2.start()
    try {
      const cookie = await openBrowserSession(r2)
      const c2 = await TestClient.connect(r2, { cookie })
      try {
        const hello = await c2.waitFor(m => m.type === 'home/hello')
        expect(hello.reason).toContain('不可')
      } finally {
        await c2.close()
      }
    } finally {
      await s2.stop()
    }
  })
})
