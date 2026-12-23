import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentDriverRegistry,
  AiBackend,
  ReviewService,
  UnknownDriverError,
  buildBwrapLaunch,
  buildChildEnv,
  codexDriver,
  createDefaultDriverRegistry,
  envAllowlistForDriver,
  probeIsolation,
  redactLogLine,
} from '../src/index.ts'
import { collectDriverReadOnlyPaths } from '../src/agent/isolation.ts'
import { ReaderStateStore } from '../src/mcp/reader-state.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { WorkspaceCoordinator } from '../src/host/workspace-coordinator.ts'
import { WorkspaceRegistry } from '../src/workspace/workspace-registry.ts'
import { BROKEN_BACKEND, startTestServer } from './helpers.ts'
import { linkDirectory, tryLinkFile } from './fs-fixtures.ts'

describe('ACP v2 driver registry, env allowlist, and secret redaction', () => {
  it('registers codex and agy and refuses unknown drivers instead of falling back', () => {
    const registry = createDefaultDriverRegistry()
    expect(registry.list().map(d => d.id)).toEqual(['codex', 'agy'])
    expect(registry.select(undefined).id).toBe('codex')
    expect(() => registry.select('claude')).toThrow(UnknownDriverError)
    const empty = new AgentDriverRegistry()
    expect(() => empty.select('codex')).toThrow(UnknownDriverError)

    const launch = codexDriver.resolveLaunch({ cwd: '/tmp', env: { CODEX_PATH: '/custom/bin/codex' } })
    expect('then' in launch).toBe(false)
    if (!('then' in launch)) {
      expect(launch.env?.['CODEX_PATH']).toBe('/custom/bin/codex')
    }
    const roPaths = collectDriverReadOnlyPaths(process.execPath, [], { CODEX_PATH: process.execPath })
    expect(roPaths.length).toBeGreaterThan(0)
    // Never return an executable file itself as a read-only mount dir (breaks bwrap with EPIPE).
    expect(roPaths).not.toContain(process.execPath)
  })

  it('uses explicit env allowlists and redacts secrets from stderr logs', () => {
    const env = buildChildEnv(
      { PATH: '/usr/bin', HOME: '/home/u', SECRET_UNRELATED: 'leak-me', OPENAI_API_KEY: 'sk-1234567890abcdef' },
      { INITIAL_AGENT_MODE: 'read-only' },
      envAllowlistForDriver('codex'),
    )
    expect(env['PATH']).toBe('/usr/bin')
    expect(env['INITIAL_AGENT_MODE']).toBe('read-only')
    expect(env['SECRET_UNRELATED']).toBeUndefined()

    const redacted = redactLogLine('Authorization: Bearer super-secret x-folio-session=abc123 sk-1234567890abcdef')
    expect(redacted).not.toContain('super-secret')
    expect(redacted).not.toContain('abc123')
    expect(redacted).not.toContain('1234567890abcdef')
    expect(redacted).toContain('[REDACTED]')
  })
})

describe('OS isolation policy', () => {
  it('mounts workspace read-only and refuses overlapping writable dirs', async () => {
    const probed = await probeIsolation()
    expect(typeof probed.supported).toBe('boolean')
    expect(['bwrap', 'none']).toContain(probed.backend)

    const plan = buildBwrapLaunch({
      command: '/usr/bin/node',
      args: ['index.js'],
      workspaceRoot: '/tmp/ws-ro',
      writableHomeDir: '/tmp/ws-home',
      env: {
        HOME: '/tmp/ws-home',
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-test-secret-123',
        CODEX_API_KEY: 'codex-secret-456',
        GEMINI_API_KEY: 'gemini-secret-789',
        GOOGLE_API_KEY: 'google-secret-000',
      },
      disableNetwork: true,
    })
    expect(plan.isolated).toBe(true)
    expect(plan.args).toContain('--ro-bind')
    expect(plan.args).toContain('--unshare-all')
    expect(plan.args).not.toContain('--clearenv')
    expect(plan.args).not.toContain('--setenv')
    expect(plan.args).not.toContain('sk-test-secret-123')
    expect(plan.args).not.toContain('codex-secret-456')
    expect(plan.args).not.toContain('gemini-secret-789')
    expect(plan.args).not.toContain('google-secret-000')

    expect(() =>
      buildBwrapLaunch({
        command: '/usr/bin/node',
        args: ['index.js'],
        workspaceRoot: '/tmp/ws-ro',
        writableHomeDir: '/tmp/ws-ro/nested',
        env: {},
      }),
    ).toThrow(/overlap/)
  })
})

describe('ReviewService & MCP authorization guards', () => {
  const cleanup: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const fn of cleanup.splice(0)) await fn()
  })

  it('proposes edits/creates without writing, invalidates stale versions, and allows concurrent decision only once', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-review-'))
    const outside = await mkdtemp(join(tmpdir(), 'wb-review-out-'))
    cleanup.push(
      () => rm(root, { recursive: true, force: true }),
      () => rm(outside, { recursive: true, force: true }),
    )
    await writeFile(join(root, 'note.md'), 'original\n', 'utf8')
    await writeFile(join(outside, 'secret.md'), 'secret\n', 'utf8')
    const fileLinkOk = await tryLinkFile(join(outside, 'secret.md'), join(root, 'escape.md'))
    await linkDirectory(outside, join(root, 'escape-dir'))
    await mkdir(join(root, '.folio'), { recursive: true })
    await writeFile(join(root, '.folio', 'settings.yml'), 'x: 1\n', 'utf8')

    const ws = await Workspace.open(root)
    const backend = new AiBackend({
      ...BROKEN_BACKEND,
      cwd: root,
      hooks: {
        sessionUpdate: () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        completeDelta: () => undefined,
        taskProgress: () => undefined,
        messageAbandoned: () => undefined,
      },
    })
    const coordinator = new WorkspaceCoordinator(
      {
        workspace: ws,
        backend,
        reader: new ReaderStateStore(),
        registry: new WorkspaceRegistry({ file: join(outside, 'workspaces.json') }),
      },
      { broadcast: () => undefined, beforeSwitch: () => undefined, changed: () => undefined },
    )
    cleanup.push(async () => {
      coordinator.close()
      await coordinator.preprocessClosed
      await backend.stop()
    })

    const reviews = new ReviewService(coordinator)
    if (fileLinkOk) {
      await expect(reviews.propose({ sessionId: 's1', generation: 0, path: 'escape.md', newText: 'bad' })).rejects.toThrow()
    }
    await expect(reviews.propose({ sessionId: 's1', generation: 0, path: 'escape-dir/secret.md', newText: 'bad' })).rejects.toThrow()
    await expect(reviews.propose({ sessionId: 's1', generation: 0, path: '.folio/settings.md', newText: 'bad' })).rejects.toThrow()
    await expect(reviews.propose({ sessionId: 's1', generation: 0, path: '../escape.md', newText: 'bad' })).rejects.toThrow()

    // Reject leaves disk untouched.
    const rej = await reviews.propose({ sessionId: 's1', generation: 0, path: 'note.md', newText: 'changed\n' })
    expect(rej.oldText).toBe('original\n')
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('original\n')
    const rejRes = await reviews.decide(rej.proposalId, 'reject', { currentStamp: coordinator.stamp })
    expect(rejRes.status).toBe('rejected')
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('original\n')

    // Concurrent approve executes exactly once.
    const edit = await reviews.propose({ sessionId: 's1', generation: 0, path: 'note.md', newText: 'updated\n' })
    const [d1, d2] = await Promise.all([
      reviews.decide(edit.proposalId, 'approve', { currentStamp: coordinator.stamp }),
      reviews.decide(edit.proposalId, 'approve', { currentStamp: coordinator.stamp }),
    ])
    const statuses = [d1.status, d2.status]
    expect(statuses.filter(s => s === 'approved')).toHaveLength(1)
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('updated\n')

    // External modification invalidates pending proposal (zero write).
    const staleProp = await reviews.propose({ sessionId: 's1', generation: 0, path: 'note.md', newText: 'overwrite\n' })
    await writeFile(join(root, 'note.md'), 'external edit\n', 'utf8')
    const staleRes = await reviews.decide(staleProp.proposalId, 'approve', { currentStamp: coordinator.stamp })
    expect(staleRes.status).toBe('stale')
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('external edit\n')

    // Create proposal refuses if file appeared before approval.
    const createProp = await reviews.propose({ sessionId: 's1', generation: 0, path: 'new.md', newText: 'draft\n', kind: 'create' })
    await writeFile(join(root, 'new.md'), 'race\n', 'utf8')
    const createRes = await reviews.decide(createProp.proposalId, 'approve', { currentStamp: coordinator.stamp })
    expect(createRes.status).toBe('stale')
    expect(await readFile(join(root, 'new.md'), 'utf8')).toBe('race\n')
  })

  it('rejects missing, stale, or disallowed MCP session headers on note tools', async () => {
    const t = await startTestServer({
      files: { 'study.md': '# 线性代数\n特征值\n' },
    })
    cleanup.push(() => t.stop())
    const reader = t.server.gateway.mcpToken
    const mcpCall = async (name: string, args: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${t.running.origin}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${reader}`,
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      })
      const text = await res.text()
      const data = text.startsWith('event:') ? (text.split('\n').find(l => l.startsWith('data: '))?.slice(6) ?? '') : text
      return JSON.parse(data) as { result: { isError?: boolean; content: { text?: string }[] } }
    }

    const noHeader = await mcpCall('folio_note_read', { path: 'study.md' })
    expect(noHeader.result.isError).toBe(true)

    const unknownHeader = await mcpCall('folio_propose_note_edit', { path: 'study.md', newText: 'x' }, { 'x-folio-session': 'bogus' })
    expect(unknownHeader.result.isError).toBe(true)
    expect(await readFile(join(t.dir, 'study.md'), 'utf8')).toContain('特征值')
  })
})
