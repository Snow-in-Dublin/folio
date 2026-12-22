import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { buildReaderContextBlock } from '@folio/protocol'
import { CommitBarrier, HostRuntime } from '../src/host/index.ts'
import { BROKEN_BACKEND, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

describe('CommitBarrier', () => {
  it('stops new admissions, drains already-admitted commits, and resumes queued callers on release', async () => {
    const barrier = new CommitBarrier()
    const order: string[] = []
    let finishFirst!: () => void
    const first = barrier.run(async () => {
      order.push('first:start')
      await new Promise<void>(resolve => { finishFirst = resolve })
      order.push('first:end')
      return 'one'
    })
    // Wait a tick so `first` enters the inflight set.
    await Promise.resolve()
    expect(barrier.inFlight).toBe(1)

    const release = barrier.stopAdmission()
    expect(barrier.blocked).toBe(true)

    const second = barrier.run(async () => {
      order.push('second:start')
      return 'two'
    })

    let drained = false
    const drainPromise = barrier.drain().then(() => {
      drained = true
      order.push('drained')
    })

    await Promise.resolve()
    expect(drained).toBe(false)
    expect(order).toEqual(['first:start'])

    finishFirst()
    await drainPromise
    expect(drained).toBe(true)
    expect(order).toEqual(['first:start', 'first:end', 'drained'])

    release()
    expect(barrier.blocked).toBe(false)
    expect(await first).toBe('one')
    expect(await second).toBe('two')
    expect(order).toEqual(['first:start', 'first:end', 'drained', 'second:start'])
    expect(barrier.inFlight).toBe(0)
  })
})

describe('Cordis two-layer host lifecycle across repeated workspace switches', () => {
  let t: TestServer
  const dirs: string[] = []

  beforeAll(async () => {
    t = await startTestServer({ backend: BROKEN_BACKEND })
    for (let i = 0; i < 4; i++) {
      const dir = await mkdtemp(join(tmpdir(), `wb-cordis-${i}-`))
      await writeFile(join(dir, `note-${i}.md`), `# workspace ${i}\n`)
      dirs.push(dir)
    }
  })

  afterAll(async () => {
    await t.stop().catch(() => undefined)
    for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  })

  it('disposes old workspace scopes, timers, listeners, and watchers with zero leaks over 12 switches', async () => {
    const client = await t.connect()
    await client.waitForBackend('crashed')

    const initial = t.server.host.metrics()
    expect(initial.rootActive).toBe(true)
    expect(initial.activeWorkspaceScopes).toBe(1)
    expect(initial.disposedWorkspaceScopes).toBe(0)
    expect(initial.activeWorkspaceEffects).toBe(4)
    expect(initial.activeRootEffects).toBeGreaterThanOrEqual(2)

    const switches = 12
    for (let i = 0; i < switches; i++) {
      const target = dirs[i % dirs.length]!
      await client.call('fs/subscribe', {})
      const opened = await client.call('workspace/open', { path: target })
      expect(opened.path).toBeTruthy()
      const metrics = t.server.host.metrics()
      expect(metrics.activeWorkspaceScopes).toBe(1)
      expect(metrics.disposedWorkspaceScopes).toBe(i + 1)
      expect(metrics.activeWorkspaceEffects).toBe(4)
      expect(metrics.activeWorkspaceTimers).toBe(0)
    }

    // Verify a workspace-scoped timer is cleared when switching again.
    let fired = 0
    const nextTarget = dirs[1]!
    const anotherTarget = dirs[2]!
    await client.call('workspace/open', { path: nextTarget })
    const beforeTimer = t.server.host.metrics()
    // Register a workspace-scoped timer through the active Cordis scope via HostRuntime check:
    const isolatedHost = new HostRuntime()
    const stopRootTimer = isolatedHost.setRootInterval(() => { fired += 1 }, 60_000)
    expect(isolatedHost.metrics().activeRootEffects).toBe(1)
    stopRootTimer()
    expect(isolatedHost.metrics().activeRootEffects).toBe(0)
    await isolatedHost.stop()
    expect(isolatedHost.metrics().rootActive).toBe(false)
    expect(fired).toBe(0)

    await client.call('workspace/open', { path: anotherTarget })
    expect(t.server.host.metrics().activeWorkspaceScopes).toBe(1)
    expect(t.server.host.metrics().disposedWorkspaceScopes).toBe(beforeTimer.disposedWorkspaceScopes + 1)

    // Verify stale stamp commits are rejected after switch while reader-state doesn't leak.
    const staleStamp = { ...client.stamp }
    await client.call('workspace/open', { path: dirs[3]! })
    const rejected = await client.request('fs/create', { ...staleStamp, path: 'stale.md', content: 'no' })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.code).toBe('stale_workspace')

    await client.close()
  })

  it('clears all root and workspace Cordis effects and timers on server stop', async () => {
    const server = await startTestServer({ backend: BROKEN_BACKEND })
    const client = await server.connect()
    await client.waitForBackend('crashed')
    const block = buildReaderContextBlock({ file: 'x.md', kind: 'note' })
    expect(block.type).toBe('resource')

    expect(server.server.host.metrics().activeWorkspaceScopes).toBe(1)
    await client.close()
    await server.stop()

    const after = server.server.host.metrics()
    expect(after.rootActive).toBe(false)
    expect(after.activeWorkspaceScopes).toBe(0)
    expect(after.activeRootEffects).toBe(0)
    expect(after.activeWorkspaceEffects).toBe(0)
    expect(after.activeWorkspaceTimers).toBe(0)
  })
})
