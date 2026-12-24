import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { WorkspaceStateStore } from '../src/workspace/workspace-state.ts'
import { realTempDir } from './fs-fixtures.ts'
import { isType, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const dirs: string[] = []
const servers: TestServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => s.stop()))
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

const ID_A = 'a'.repeat(64)
const ID_B = 'b'.repeat(64)

const baseLayout = {
  activity: 'explorer' as const,
  sideOpen: true,
  sideWidth: 260,
  agentOpen: true,
  agentWidth: 380,
  splitRatio: 0.5,
}

describe('WorkspaceStateStore', () => {
  it('stores only layout, tabs, and source-versioned playback isolated per workspaceId', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ws-state-'))
    dirs.push(dir)
    const store = new WorkspaceStateStore({ dir })

    expect(await store.get(ID_A)).toBeNull()

    await store.patch(ID_A, {
      layout: baseLayout,
      tabs: { groups: [{ tabs: ['welcome.md', 'clip.mp4'], active: 'clip.mp4' }], activeGroup: 0 },
      playback: { 'clip.mp4': { time: 42.5, sourceVersion: 'sha256:aaa' } },
    })

    const stateA = await store.get(ID_A)
    expect(stateA?.revision).toBe(1)
    expect(stateA?.layout).toEqual(baseLayout)
    expect(stateA?.playback?.['clip.mp4']).toMatchObject({ time: 42.5, sourceVersion: 'sha256:aaa' })
    expect(await store.get(ID_B)).toBeNull()

    const rawText = await readFile(store.fileFor(ID_A), 'utf8')
    expect(rawText).not.toContain('credentials')
    expect(rawText).not.toContain('messages')

    // Clearing playback sets entry to null and deletes it cleanly.
    const cleared = await store.patch(ID_A, { playback: { 'clip.mp4': null } })
    expect(cleared.playback).toBeUndefined()
  })

  it('persists, merges by revision/timestamp, and clears activeConversationId', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ws-conv-'))
    dirs.push(dir)
    const store = new WorkspaceStateStore({ dir })

    const s1 = await store.patch(ID_A, { clientUpdatedAt: 1000, activeConversationId: 'conv-1' })
    expect(s1.activeConversationId).toBe('conv-1')
    expect(s1.activeConversationUpdatedAt).toBeGreaterThan(0)

    const s2 = await store.patch(ID_A, { baseRevision: s1.revision, clientUpdatedAt: 2000, activeConversationId: 'conv-2' })
    expect(s2.activeConversationId).toBe('conv-2')

    // Stale window with older revision & timestamp does not overwrite newer activeConversationId.
    const s3 = await store.patch(ID_A, { baseRevision: s1.revision, clientUpdatedAt: 1500, activeConversationId: 'conv-stale' })
    expect(s3.activeConversationId).toBe('conv-2')

    // Clearing with null removes activeConversationId while keeping activeConversationUpdatedAt.
    const s4 = await store.patch(ID_A, { baseRevision: s3.revision, activeConversationId: null })
    expect(s4.activeConversationId).toBeUndefined()
    expect(s4.activeConversationUpdatedAt).toBeGreaterThanOrEqual(s3.activeConversationUpdatedAt ?? 0)
  })

  it('merges concurrent multi-window patches without overwriting newer layout with older revision', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ws-merge-'))
    dirs.push(dir)
    const store = new WorkspaceStateStore({ dir })

    const s1 = await store.patch(ID_A, {
      clientUpdatedAt: 1000,
      layout: { ...baseLayout, sideWidth: 300 },
      tabs: { groups: [{ tabs: ['a.md'], active: 'a.md' }], activeGroup: 0 },
    })
    const s2 = await store.patch(ID_A, {
      baseRevision: s1.revision,
      clientUpdatedAt: 2000,
      layout: { ...baseLayout, sideWidth: 420 },
    })
    expect(s2.layout?.sideWidth).toBe(420)

    // Window B had baseRevision=1 and older clientUpdatedAt=1500 for layout, while adding playback for a video.
    const s3 = await store.patch(ID_A, {
      baseRevision: s1.revision,
      clientUpdatedAt: 1500,
      layout: { ...baseLayout, sideWidth: 210 },
      playback: { 'lecture.mp4': { time: 18, sourceVersion: 'v2' } },
    })
    expect(s3.layout?.sideWidth).toBe(420)
    expect(s3.playback?.['lecture.mp4']).toMatchObject({ time: 18, sourceVersion: 'v2' })
  })
})

describe('workspace state & trust RPC', () => {
  it('persists workspace recovery state across server restarts and rejects stale stamps', async () => {
    const root = await realTempDir('wb-ws-rpc-')
    dirs.push(root)
    const wsDir = join(root, 'notes')
    const workspacesFile = join(root, 'workspaces.json')
    const userSettingsFile = join(root, 'user-settings.yml')

    const s1 = await startTestServer({ dir: wsDir, workspacesFile, userSettingsFile, files: { 'a.md': '# hi\n' } })
    servers.push(s1)
    const c1 = await s1.connect()
    await c1.waitFor(isType('hello'))
    expect(await c1.call('workspace/state/get', {})).toMatchObject({ state: null })

    const saved = await c1.call('workspace/state/set', {
      layout: { ...baseLayout, sideWidth: 320, agentOpen: false },
      tabs: { groups: [{ tabs: ['a.md', 'demo.mp4'], active: 'a.md' }], activeGroup: 0 },
      activeConversationId: 'conv-persisted-1',
      playback: { 'demo.mp4': { time: 15.2, sourceVersion: 'sha256:vid1' } },
    })
    expect(saved.state.revision).toBe(1)
    expect(saved.state.activeConversationId).toBe('conv-persisted-1')

    // Switching to another workspace isolates state; switching back keeps it.
    await c1.call('workspace/open', { path: s1.outside })
    await c1.waitFor(m => m.type === 'hello' && m.workspacePath !== s1.dir)
    expect((await c1.call('workspace/state/get', {})).state).toBeNull()

    // Explicit stale stamp is rejected cleanly.
    const staleResp = await c1.request('workspace/state/set', {
      workspaceId: c1.stamp.workspaceId,
      workspaceEpoch: Math.max(1, c1.stamp.workspaceEpoch - 1) || 999,
      backendInstanceId: c1.stamp.backendInstanceId,
      layout: baseLayout,
    })
    expect(staleResp.ok).toBe(false)
    if (!staleResp.ok) expect(staleResp.error.code).toBe('stale_workspace')
    await c1.close()
    await s1.stop()
    servers.pop()

    // New server instance on a different port reads the exact same saved recovery state.
    const s2 = await startTestServer({ dir: wsDir, workspacesFile, userSettingsFile })
    servers.push(s2)
    const c2 = await s2.connect()
    await c2.waitFor(isType('hello'))
    const reloaded = await c2.call('workspace/state/get', {})
    expect(reloaded.state?.layout?.sideWidth).toBe(320)
    expect(reloaded.state?.layout?.agentOpen).toBe(false)
    expect(reloaded.state?.tabs?.groups[0]?.tabs).toEqual(['a.md', 'demo.mp4'])
    expect(reloaded.state?.activeConversationId).toBe('conv-persisted-1')
    expect(reloaded.state?.playback?.['demo.mp4']?.time).toBe(15.2)
    await c2.close()
  })

  it('workspace/untrust revokes trust without dropping recent record', async () => {
    const s = await startTestServer({ files: { 'a.md': '# A\n' }, trustInitialWorkspace: true })
    servers.push(s)
    const c = await s.connect()
    const hello = await c.waitFor(isType('hello'))
    expect(hello.trust).toBe('trusted')

    // Switch to outside and back so s.dir is recorded in recent history cleanly.
    await c.call('workspace/open', { path: s.outside })
    await c.waitFor(m => m.type === 'hello' && m.workspacePath !== s.dir)
    await c.call('workspace/trust', { trusted: true })
    await c.call('workspace/open', { path: s.dir })
    await c.waitFor(m => m.type === 'hello' && m.workspacePath === s.dir)
    await c.call('workspace/trust', { trusted: true })

    const untrustRes = await c.call('workspace/untrust', { path: s.dir })
    expect(untrustRes.currentUntrusted).toBe(true)

    const recentAfterUntrust = await c.call('workspace/recent', {})
    expect(recentAfterUntrust.recent.find(item => item.path.toLowerCase() === s.dir.toLowerCase())?.trusted).toBe(false)
    expect(recentAfterUntrust.recent.find(item => item.path.toLowerCase() === s.outside.toLowerCase())?.trusted).toBe(true)

    // Re-trust then forget (recent-only): removes from recent while preserving trust when re-opened!
    await c.call('workspace/trust', { trusted: true })
    await c.call('workspace/forget', { path: s.dir })
    const recentAfterForget = await c.call('workspace/recent', {})
    expect(recentAfterForget.recent.some(item => item.path.toLowerCase() === s.dir.toLowerCase())).toBe(false)

    // Switch away to outside and back to s.dir: s.dir is STILL trusted because forget did not revoke trust!
    await c.call('workspace/open', { path: s.outside })
    await c.waitFor(m => m.type === 'hello' && m.workspacePath !== s.dir)
    const reopened = await c.call('workspace/open', { path: s.dir })
    expect(reopened.trust).toBe('trusted')
    await c.close()
  })
})
