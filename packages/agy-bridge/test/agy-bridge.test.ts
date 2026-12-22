import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  client as v2Client,
  ndJsonStream as v2NdJsonStream,
  PROTOCOL_VERSION as V2_PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import {
  BridgeIndexStore,
  buildSafeChildEnv,
  createAgyBridge,
  NEEDS_RECONCILE_ERROR_CODE,
  redactSecrets,
  type AgyBridge,
} from '../src/index.ts'

const FAKE_AGY_SCRIPT = path.join(import.meta.dirname, 'fake-agy.ts')
const BIN_SCRIPT = path.join(import.meta.dirname, '..', 'src', 'bin.ts')

const tempDirs: string[] = []
const activeBridges: AgyBridge[] = []

function makeTempDir(prefix = 'folio-agy-bridge-test-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function readTrace(tracePath: string): Array<Record<string, unknown>> {
  try {
    return readFileSync(tracePath, 'utf8')
      .trim()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  } catch {
    return []
  }
}

function createPipePair(): [
  { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> },
  { writable: WritableStream<Uint8Array>; readable: ReadableStream<Uint8Array> },
] {
  const c2a = new TransformStream<Uint8Array, Uint8Array>()
  const a2c = new TransformStream<Uint8Array, Uint8Array>()
  return [
    { writable: c2a.writable, readable: a2c.readable },
    { writable: a2c.writable, readable: c2a.readable },
  ]
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`)
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function openBridge(opts: {
  mode?: string
  command?: string
  args?: readonly string[]
  stateDir?: string
  tracePath?: string
  enableSystemPromptAppend?: boolean
  parentEnv?: NodeJS.ProcessEnv
  closeTimeoutMs?: number
  onUpdate?: (sessionId: string, update: SessionUpdate) => void
  onPermission?: (ctx: { params: RequestPermissionRequest; signal: AbortSignal }) => Promise<RequestPermissionResponse>
}) {
  const stderrLines: string[] = []
  const bridge = createAgyBridge({
    command: opts.command ?? process.execPath,
    args:
      opts.args ??
      [
        FAKE_AGY_SCRIPT,
        '--mode',
        opts.mode ?? 'standard',
        ...(opts.tracePath !== undefined ? ['--trace', opts.tracePath] : []),
      ],
    stateDir: opts.stateDir ?? makeTempDir('bridge-state-'),
    enableSystemPromptAppend: opts.enableSystemPromptAppend ?? false,
    parentEnv: opts.parentEnv ?? { PATH: process.env.PATH, HOME: process.env.HOME, SECRET_SHOULD_DROP: 'nope', GEMINI_API_KEY: 'allowed-key' },
    closeTimeoutMs: opts.closeTimeoutMs ?? 2000,
    stderr: (line) => stderrLines.push(line),
  })
  activeBridges.push(bridge)

  const [clientEnds, bridgeEnds] = createPipePair()
  const bridgeConn = bridge.connect(v2NdJsonStream(bridgeEnds.writable, bridgeEnds.readable))

  const updates: Array<{ sessionId: string; update: SessionUpdate }> = []
  const clientApp = v2Client().onNotification('session/update', (ctx) => {
    updates.push({ sessionId: ctx.params.sessionId, update: ctx.params.update })
    opts.onUpdate?.(ctx.params.sessionId, ctx.params.update)
  })
  if (opts.onPermission !== undefined) {
    clientApp.onRequest('session/request_permission', opts.onPermission)
  } else {
    clientApp.onRequest('session/request_permission', async () => {
      return { outcome: { outcome: 'cancelled' } }
    })
  }
  const clientConn = clientApp.connect(v2NdJsonStream(clientEnds.writable, clientEnds.readable))

  const init = () =>
    clientConn.agent.request('initialize', {
      protocolVersion: V2_PROTOCOL_VERSION,
      info: { name: 'folio-test', version: '0.1.0' },
    })

  return { bridge, bridgeConn, clientConn, updates, stderrLines, init }
}

afterEach(async () => {
  while (activeBridges.length > 0) {
    const b = activeBridges.pop()!
    await b.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('agy-bridge', () => {
  it('completes initialize handshake with two-segment version metadata and safe env allowlist', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    const { init } = openBridge({ tracePath })
    const res = await init()

    expect(res.protocolVersion).toBe(2)
    expect(res.info).toEqual({
      name: 'folio-agy-bridge',
      title: 'Folio Antigravity Bridge',
      version: '0.1.0',
    })
    expect(res.authMethods).toBeUndefined()
    expect(res.capabilities?._meta?.folioBridge).toEqual({
      downstreamProtocolVersion: 1,
      downstreamAgentInfo: { name: 'fake-agy', title: 'Fake Official Agy', version: '1.6.1' },
    })
    expect(res.capabilities?.session?.prompt?.image).toEqual({})
    expect(res.capabilities?.session?.prompt?.audio).toEqual({})
    expect(res.capabilities?.session?.prompt?.embeddedContext).toEqual({})
    expect(res.capabilities?.session?.mcp?.http).toEqual({})
    expect(res.capabilities?.session?.systemPrompt).toBeUndefined()

    const started = readTrace(tracePath).find((e) => e.event === 'started')
    const envKeys = (started?.envKeys as string[]) ?? []
    expect(envKeys).toContain('GEMINI_API_KEY')
    expect(envKeys).not.toContain('SECRET_SHOULD_DROP')

    const filtered = buildSafeChildEnv(
      { PATH: '/bin', AWS_SECRET_ACCESS_KEY: 'secret', XDG_DATA_HOME: '/x', GOOGLE_CLOUD_PROJECT: 'p', HTTPS_PROXY: 'http://p' },
      { EXTRA_OVERRIDE: 'ok' },
    )
    expect(filtered.AWS_SECRET_ACCESS_KEY).toBeUndefined()
    expect(filtered.XDG_DATA_HOME).toBe('/x')
    expect(filtered.GOOGLE_CLOUD_PROJECT).toBe('p')
    expect(filtered.HTTPS_PROXY).toBe('http://p')
    expect(filtered.EXTRA_OVERRIDE).toBe('ok')
  })

  it('omits unadvertised capabilities and rejects systemPrompt when disabled', async () => {
    const { clientConn, init } = openBridge({ mode: 'minimal-caps' })
    const res = await init()
    expect(res.capabilities?.session?.prompt?.image).toBeUndefined()
    expect(res.capabilities?.session?.prompt?.audio).toBeUndefined()
    expect(res.capabilities?.session?.prompt?.embeddedContext).toBeUndefined()
    expect(res.capabilities?.session?.mcp).toBeUndefined()
    expect(res.capabilities?.session?.systemPrompt).toBeUndefined()

    await expect(
      clientConn.agent.request('session/new', {
        cwd: '/tmp/ws',
        systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'be nice' }] },
      }),
    ).rejects.toMatchObject({ code: -32602 })

    await expect(
      clientConn.agent.request('session/new', {
        cwd: '/tmp/ws',
        mcpServers: [{ type: 'http', name: 'wb', url: 'http://127.0.0.1:9999' }],
      }),
    ).rejects.toMatchObject({ code: -32602 })
  })

  it('forwards systemPrompt.append under _meta.antigravity.systemPrompt.append only when opted in', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    const { clientConn, init } = openBridge({ tracePath, enableSystemPromptAppend: true })
    const res = await init()
    expect(res.capabilities?.session?.systemPrompt).toEqual({})

    await expect(
      clientConn.agent.request('session/new', {
        cwd: '/tmp/ws',
        systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'no' }] },
      }),
    ).rejects.toMatchObject({ code: -32602 })

    await clientConn.agent.request('session/new', {
      cwd: '/tmp/ws',
      mcpServers: [
        {
          type: 'http',
          name: 'wb',
          url: 'http://127.0.0.1:8080/mcp',
          headers: [{ name: 'x-folio-session', value: 's1' }],
        },
      ],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'hello system' }] },
    })

    const created = readTrace(tracePath).find((e) => e.event === 'session/new')
    expect(created?.mcpServers).toEqual([
      {
        type: 'http',
        name: 'wb',
        url: 'http://127.0.0.1:8080/mcp',
        headers: [{ name: 'x-folio-session', value: 's1' }],
      },
    ])
    expect(created?.meta).toEqual({
      antigravity: {
        systemPrompt: {
          append: [{ type: 'text', text: 'hello system' }],
        },
      },
    })
  })

  it('fails handshake cleanly when downstream returns non-v1 protocolVersion', async () => {
    const { bridge, init } = openBridge({ mode: 'wrong-version' })
    await expect(init()).rejects.toThrow()
    expect(bridge.childPid).toBeUndefined()
  })

  it('surfaces -32000 Authentication required cleanly without crashing', async () => {
    const initFail = openBridge({ mode: 'auth-required-init' })
    await expect(initFail.init()).rejects.toMatchObject({ code: -32000 })

    const newFail = openBridge({ mode: 'auth-required-new' })
    await newFail.init()
    await expect(newFail.clientConn.agent.request('session/new', { cwd: '/tmp/ws' })).rejects.toMatchObject({
      code: -32000,
    })
    // Bridge stays alive after -32000 on session/new.
    const listRes = await newFail.clientConn.agent.request('session/list', { cwd: '/tmp/ws' })
    expect(listRes.sessions).toHaveLength(1)
  })

  it('surfaces missing binary (ENOENT) cleanly', async () => {
    const { init } = openBridge({ command: '/nonexistent/path/to/official-agy-binary', args: ['acp'] })
    await expect(init()).rejects.toThrow(/ENOENT/i)
  })

  it('accepts session/prompt immediately, suppresses echo, and keeps identical repeated prompts distinct', async () => {
    const { clientConn, updates, init } = openBridge({})
    await init()
    const { sessionId, configOptions } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })
    expect(configOptions?.[0]).toMatchObject({
      configId: 'model',
      category: 'model',
      type: 'select',
      currentValue: 'gemini-2.5-pro',
    })
    expect((configOptions?.[0] as { options: Array<{ groupId: string }> }).options[0]?.groupId).toBe('google')

    const p1 = await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[slow] same question' }],
    })
    // Must resolve before the downstream slow turn finishes with idle.
    expect(
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    ).toBe(false)

    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )

    const p2 = await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[slow] same question' }],
    })
    expect(p2.messageId).not.toBe(p1.messageId)

    await waitFor(
      () => updates.filter((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle').length === 2,
    )

    const userMessages = updates.filter((u) => u.update.sessionUpdate === 'user_message')
    const userChunks = updates.filter((u) => u.update.sessionUpdate === 'user_message_chunk')
    expect(userMessages).toHaveLength(2)
    expect(userChunks).toHaveLength(0)
  })

  it('queues second prompt, cancels queued with -32800, cancels inserted with idle:cancelled, and discards late chunks', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    const { clientConn, updates, init } = openBridge({ tracePath })
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })

    const p1 = await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[wait-cancel] first' }],
    })
    expect(p1.messageId).toBeTruthy()

    const p2Promise = clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'queued second' }],
    })
    // Wait briefly so p2 sits in queue behind p1 before cancel arrives.
    await new Promise((r) => setTimeout(r, 30))
    expect(readTrace(tracePath).filter((e) => e.event === 'session/prompt')).toHaveLength(1)

    await clientConn.agent.notify('session/cancel', { sessionId })

    await expect(p2Promise).rejects.toMatchObject({ code: -32800 })
    await waitFor(() =>
      updates.some(
        (u) =>
          u.update.sessionUpdate === 'state_update' &&
          u.update.state === 'idle' &&
          u.update.stopReason === 'cancelled',
      ),
    )

    const allAgentText = updates
      .map((u) => {
        if (u.update.sessionUpdate !== 'agent_message_chunk') return ''
        const content = (u.update as { content?: { type?: string; text?: string } }).content
        return content?.type === 'text' ? (content.text ?? '') : ''
      })
      .join('')
    expect(allAgentText).not.toContain('LATE-CHUNK-MUST-DROP')
    expect(readTrace(tracePath).filter((e) => e.event === 'session/prompt')).toHaveLength(1)
  })

  it('deduplicates idempotencyKey concurrently and across bridge restarts, and refuses unknown/needsReconcile', async () => {
    const stateDir = makeTempDir('idemp-state-')
    const tracePath = path.join(stateDir, 'trace.jsonl')

    // First bridge: concurrent same-key dispatches only once.
    const b1 = openBridge({ stateDir, tracePath })
    await b1.init()
    const { sessionId } = await b1.clientConn.agent.request('session/new', {
      cwd: '/tmp/ws',
      _meta: { forcedSessionId: 'persisted-sess' },
    })

    const [r1, r2] = await Promise.all([
      b1.clientConn.agent.request('session/prompt', {
        sessionId,
        idempotencyKey: 'key-1',
        prompt: [{ type: 'text', text: '[slow] once' }],
      }),
      b1.clientConn.agent.request('session/prompt', {
        sessionId,
        idempotencyKey: 'key-1',
        prompt: [{ type: 'text', text: '[slow] once' }],
      }),
    ])
    expect(r1.messageId).toBe(r2.messageId)
    await waitFor(() =>
      b1.updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )
    expect(readTrace(tracePath).filter((e) => e.event === 'session/prompt')).toHaveLength(1)

    // Verify private directory/file permissions on POSIX.
    if (process.platform !== 'win32') {
      expect(statSync(stateDir).mode & 0o777).toBe(0o700)
      expect(statSync(path.join(stateDir, 'index.json')).mode & 0o777).toBe(0o600)
    }

    await b1.bridge.close()

    // Second bridge pointing at same stateDir returns original messageId without resending.
    const b2 = openBridge({ stateDir, tracePath })
    await b2.init()
    await b2.clientConn.agent.request('session/resume', { sessionId: 'persisted-sess', cwd: '/tmp/ws' })
    const r3 = await b2.clientConn.agent.request('session/prompt', {
      sessionId: 'persisted-sess',
      idempotencyKey: 'key-1',
      prompt: [{ type: 'text', text: '[slow] once' }],
    })
    expect(r3.messageId).toBe(r1.messageId)
    expect(readTrace(tracePath).filter((e) => e.event === 'session/prompt')).toHaveLength(1)

    // Pre-seed an unknown record and confirm bridge rejects with needsReconcile without resending.
    const store = new BridgeIndexStore({ stateDir })
    await store.setPrompt('persisted-sess', 'key-unknown', { messageId: 'msg-999', status: 'unknown' })
    await b2.bridge.close()

    const b3 = openBridge({ stateDir, tracePath })
    await b3.init()
    await b3.clientConn.agent.request('session/resume', { sessionId: 'persisted-sess', cwd: '/tmp/ws' })
    await expect(
      b3.clientConn.agent.request('session/prompt', {
        sessionId: 'persisted-sess',
        idempotencyKey: 'key-unknown',
        prompt: [{ type: 'text', text: 'must not resend' }],
      }),
    ).rejects.toMatchObject({
      code: NEEDS_RECONCILE_ERROR_CODE,
      data: { needsReconcile: true, messageId: 'msg-999', idempotencyKey: 'key-unknown' },
    })
    expect(readTrace(tracePath).filter((e) => e.event === 'session/prompt')).toHaveLength(1)
  })

  it('merges tool_call diff packet with subsequent tool_call_update delta and maps plan + config_option_update', async () => {
    const { clientConn, updates, init } = openBridge({})
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })

    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[tool-diff]' }],
    })
    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )

    const toolUpdates = updates.filter((u) => u.update.sessionUpdate === 'tool_call_update')
    expect(toolUpdates).toHaveLength(2)
    const finalTool = toolUpdates[1]!.update
    expect(finalTool.sessionUpdate).toBe('tool_call_update')
    if (finalTool.sessionUpdate === 'tool_call_update') {
      expect(finalTool.toolCallId).toBe('tc-edit-1')
      expect(finalTool.status).toBe('completed')
      expect(finalTool.title).toBe('Edit notes.md')
      expect(finalTool.kind).toBe('edit')
      expect(finalTool.locations).toEqual([{ path: '/tmp/ws/notes.md', line: 1 }])
      expect(finalTool.rawInput).toEqual({ path: '/tmp/ws/notes.md' })
      expect(finalTool.rawOutput).toEqual({ ok: true })
      const toolContent = Array.isArray(finalTool.content) ? finalTool.content : []
      const diffItem = toolContent[0] as
        | { type: string; changes?: unknown; patch?: { format?: string; text?: string } }
        | undefined
      expect(diffItem?.type).toBe('diff')
      expect(diffItem?.changes).toEqual([{ operation: 'modify', path: '/tmp/ws/notes.md' }])
      expect(diffItem?.patch?.format).toBe('git_patch')
      expect(diffItem?.patch?.text).toContain('-hello')
      expect(diffItem?.patch?.text).toContain('+world')
    }

    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[config-update]' }],
    })
    await waitFor(() => updates.some((u) => u.update.sessionUpdate === 'config_option_update'))
    const cfgUpdate = updates.find((u) => u.update.sessionUpdate === 'config_option_update')?.update
    if (cfgUpdate?.sessionUpdate === 'config_option_update') {
      const options = cfgUpdate.configOptions as Array<Record<string, unknown>>
      expect(options[0]).toMatchObject({
        configId: 'model',
        category: 'model',
        currentValue: 'gemini-2.5-flash',
      })
    }

    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[plan]' }],
    })
    await waitFor(() => updates.some((u) => u.update.sessionUpdate === 'plan_update'))
    const planUpdate = updates.find((u) => u.update.sessionUpdate === 'plan_update')?.update
    expect(planUpdate?.sessionUpdate).toBe('plan_update')
    if (planUpdate?.sessionUpdate === 'plan_update') {
      const plan = planUpdate.plan as { type?: string; planId?: string; entries?: unknown[] }
      expect(plan.type).toBe('items')
      expect(plan.planId).toMatch(/^plan-/)
      expect(plan.entries).toHaveLength(2)
    }

    const setRes = await clientConn.agent.request('session/set_config_option', {
      sessionId,
      configId: 'streaming',
      type: 'boolean',
      value: true,
    })
    expect(setRes.configOptions.find((o) => o.configId === 'streaming')).toMatchObject({
      type: 'boolean',
      currentValue: true,
    })
  })

  it('maps request_permission with subject + requires_action->running and never auto-allows unknown options', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    let seenSubject: unknown
    const states: string[] = []
    const { clientConn, updates, init } = openBridge({
      tracePath,
      onUpdate: (_sid, update) => {
        if (update.sessionUpdate === 'state_update' && typeof update.state === 'string') {
          states.push(update.state)
        }
      },
      onPermission: async (ctx) => {
        seenSubject = ctx.params.subject
        // For the second tool call, return an unoffered optionId to confirm bridge never auto-allows it.
        const subjectTool = (ctx.params.subject as { toolCall?: { toolCallId?: string } } | null)?.toolCall
        if (subjectTool?.toolCallId === 'tc-perm-unknown') {
          return { outcome: { outcome: 'selected', optionId: 'forged-option-id' } }
        }
        return { outcome: { outcome: 'selected', optionId: ctx.params.options[0]!.optionId } }
      },
    })
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })

    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[permission]' }],
    })
    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )
    expect(seenSubject).toMatchObject({
      type: 'tool_call',
      toolCall: { toolCallId: 'tc-perm-1', title: 'Write draft.md', kind: 'edit' },
    })
    expect(states).toEqual(['running', 'requires_action', 'running', 'idle'])
    expect(readTrace(tracePath).find((e) => e.event === 'permission-outcome')?.outcome).toEqual({
      outcome: 'selected',
      optionId: 'allow-once',
    })

    // Unknown option kind must be downgraded to cancelled by the bridge.
    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[permission-unknown-opt]' }],
    })
    await waitFor(
      () => updates.filter((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle').length === 2,
    )
    const outcomes = readTrace(tracePath).filter((e) => e.event === 'permission-outcome')
    expect(outcomes[1]?.outcome).toEqual({ outcome: 'cancelled' })
  })

  it('aborts pending permission request on session/cancel and settles cleanly', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    let aborted = false
    const { clientConn, updates, init } = openBridge({
      tracePath,
      onPermission: async (ctx) => {
        await new Promise<void>((resolve) => {
          if (ctx.signal.aborted) {
            aborted = true
            resolve()
            return
          }
          ctx.signal.addEventListener(
            'abort',
            () => {
              aborted = true
              resolve()
            },
            { once: true },
          )
        })
        return { outcome: { outcome: 'cancelled' } }
      },
    })
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })
    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[permission]' }],
    })
    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'requires_action'),
    )
    await clientConn.agent.notify('session/cancel', { sessionId })
    await waitFor(() => aborted)
    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )
    expect(readTrace(tracePath).find((e) => e.event === 'permission-outcome')?.outcome).toEqual({
      outcome: 'cancelled',
    })
  })

  it('handles session/resume (omitted replayFrom, replayFrom start, empty history, historical permissions, invalid cursor, load fallback)', async () => {
    const dir = makeTempDir()
    const tracePath = path.join(dir, 'trace.jsonl')
    let forwardedPermCount = 0
    const { clientConn, updates, init } = openBridge({
      tracePath,
      onPermission: async () => {
        forwardedPermCount += 1
        return { outcome: { outcome: 'cancelled' } }
      },
    })
    await init()

    // Invalid cursor -> -32602
    await expect(
      clientConn.agent.request('session/resume', {
        sessionId: 'bad',
        cwd: '/tmp/ws',
        replayFrom: { type: 'bogus_cursor' } as never,
      }),
    ).rejects.toMatchObject({ code: -32602 })

    // Omitted replayFrom -> NO replay_complete, emits state_update snapshot
    await clientConn.agent.request('session/resume', { sessionId: 'no-replay', cwd: '/tmp/ws' })
    await waitFor(() =>
      updates.some((u) => u.sessionId === 'no-replay' && u.update.sessionUpdate === 'state_update'),
    )
    expect(
      updates.filter((u) => u.sessionId === 'no-replay' && u.update.sessionUpdate === 'replay_complete'),
    ).toHaveLength(0)

    // replayFrom: { type: 'start' } with empty history -> replay_complete ONCE + state_update
    await clientConn.agent.request('session/resume', {
      sessionId: 'empty-history',
      cwd: '/tmp/ws',
      replayFrom: { type: 'start' },
    })
    await waitFor(() =>
      updates.some((u) => u.sessionId === 'empty-history' && u.update.sessionUpdate === 'state_update'),
    )
    const emptyEvents = updates.filter((u) => u.sessionId === 'empty-history').map((u) => u.update.sessionUpdate)
    expect(emptyEvents).toEqual(['replay_complete', 'state_update'])

    // replayFrom: { type: 'start' } with historical permission -> suppressed (cancelled), replay_complete ONCE
    await clientConn.agent.request('session/resume', {
      sessionId: 'history-with-perm',
      cwd: '/tmp/ws',
      replayFrom: { type: 'start' },
    })
    await waitFor(() =>
      updates.some((u) => u.sessionId === 'history-with-perm' && u.update.sessionUpdate === 'state_update'),
    )
    expect(forwardedPermCount).toBe(0)
    expect(
      readTrace(tracePath).find((e) => e.event === 'historical-permission-result')?.outcome,
    ).toEqual({ outcome: 'cancelled' })
    const histUpdates = updates.filter((u) => u.sessionId === 'history-with-perm').map((u) => u.update.sessionUpdate)
    expect(histUpdates).toEqual([
      'user_message',
      'user_message_chunk',
      'agent_message',
      'agent_message_chunk',
      'agent_message_chunk',
      'tool_call_update',
      'replay_complete',
      'state_update',
    ])
    const firstHistMsgIds = updates
      .filter((u) => u.sessionId === 'history-with-perm' && u.update.sessionUpdate === 'agent_message')
      .map((u) => (u.update as { messageId: string }).messageId)
    expect(firstHistMsgIds).toHaveLength(1)

    // Replay a second time and verify the synthetic messageId stays identical (not derived from text).
    const beforeSecondReplay = updates.length
    await clientConn.agent.request('session/resume', {
      sessionId: 'history-with-perm',
      cwd: '/tmp/ws',
      replayFrom: { type: 'start' },
    })
    await waitFor(() =>
      updates.slice(beforeSecondReplay).some((u) => u.sessionId === 'history-with-perm' && u.update.sessionUpdate === 'state_update'),
    )
    const secondHistMsgIds = updates
      .slice(beforeSecondReplay)
      .filter((u) => u.sessionId === 'history-with-perm' && u.update.sessionUpdate === 'agent_message')
      .map((u) => (u.update as { messageId: string }).messageId)
    expect(secondHistMsgIds).toEqual(firstHistMsgIds)

    // Fallback when downstream lacks sessionCapabilities.resume (only loadSession)
    const fallback = openBridge({ mode: 'no-resume-only-load' })
    await fallback.init()
    await fallback.clientConn.agent.request('session/resume', { sessionId: 'fb-1', cwd: '/tmp/ws' })
    await waitFor(() => fallback.updates.some((u) => u.update.sessionUpdate === 'state_update'))
    expect(fallback.updates.filter((u) => u.update.sessionUpdate === 'replay_complete')).toHaveLength(0)
    expect(fallback.updates.filter((u) => u.update.sessionUpdate === 'agent_message_chunk')).toHaveLength(0)
  })

  it('closes cleanly (including unknown session, queued prompt -32800, and hanging close timeout kills child)', async () => {
    const { clientConn, init } = openBridge({})
    await init()

    // Closing unknown session succeeds cleanly per ACP v2 spec.
    await expect(clientConn.agent.request('session/close', { sessionId: 'does-not-exist' })).resolves.toEqual({})

    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })
    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[wait-cancel] active' }],
    })
    const queuedPromise = clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: 'queued-before-close' }],
    })
    // Prevent unhandled-rejection noise between rejection and assertion during session/close await.
    const queuedRejection = expect(queuedPromise).rejects.toMatchObject({ code: -32800 })
    await new Promise((r) => setTimeout(r, 30))
    await clientConn.agent.request('session/close', { sessionId })
    await queuedRejection

    // Hanging downstream session/close triggers child termination with zero orphan process.
    const hangBridge = openBridge({ closeTimeoutMs: 150 })
    await hangBridge.init()
    const { sessionId: hangSid } = await hangBridge.clientConn.agent.request('session/new', {
      cwd: '/tmp/ws',
      _meta: { forcedSessionId: 'hang-close' },
    })
    const pid = hangBridge.bridge.childPid!
    expect(pid).toBeGreaterThan(0)
    await hangBridge.clientConn.agent.request('session/close', { sessionId: hangSid })
    await waitFor(() => !isPidAlive(pid), 3000)
  })

  it('emits idle:error on unexpected downstream exit and marks in-flight idempotencyKey unknown', async () => {
    const stateDir = makeTempDir('crash-state-')
    const { clientConn, updates, init } = openBridge({ stateDir })
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })

    await clientConn.agent.request('session/prompt', {
      sessionId,
      idempotencyKey: 'crash-key',
      prompt: [{ type: 'text', text: '[crash]' }],
    })

    await waitFor(() =>
      updates.some(
        (u) =>
          u.update.sessionUpdate === 'state_update' &&
          u.update.state === 'idle' &&
          u.update.stopReason === 'error',
      ),
    )

    const store = new BridgeIndexStore({ stateDir })
    await store.load()
    expect(store.getPrompt(sessionId, 'crash-key')?.status).toBe('unknown')
  })

  it('redacts secrets in stderr output', async () => {
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).toBe('Authorization: [REDACTED]')
    expect(redactSecrets('{"x-folio-session":"wb-123","authorization":"Bearer tok"}')).toBe(
      '{"x-folio-session":"[REDACTED]","authorization":"[REDACTED]"}',
    )
    expect(redactSecrets('GEMINI_API_KEY=AIzaSy12345678901234567890123')).toBe('GEMINI_API_KEY=[REDACTED]')

    const { clientConn, stderrLines, updates, init } = openBridge({})
    await init()
    const { sessionId } = await clientConn.agent.request('session/new', { cwd: '/tmp/ws' })
    await clientConn.agent.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '[stderr-secret]' }],
    })
    await waitFor(() =>
      updates.some((u) => u.update.sessionUpdate === 'state_update' && u.update.state === 'idle'),
    )
    const combined = stderrLines.join('\n')
    expect(combined).not.toContain('super-secret-bearer-token-999')
    expect(combined).not.toContain('wb-secret-session-777')
    expect(combined).not.toContain('AIzaSyFakeSecretKey123456789012345')
    expect(combined).toContain('[REDACTED]')
  })

  it('runs src/bin.ts CLI over stdio spawning fake-agy via --agy-path and cleans up on EOF', async () => {
    const stateDir = makeTempDir('bin-state-')
    const proc = spawn(
      process.execPath,
      [
        BIN_SCRIPT,
        '--agy-path',
        process.execPath,
        '--state-dir',
        stateDir,
        '--arg',
        FAKE_AGY_SCRIPT,
        '--arg',
        '--mode',
        '--arg',
        'standard',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let stderr = ''
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    const clientApp = v2Client()
    const conn = clientApp.connect(
      v2NdJsonStream(
        Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
      ),
    )
    const res = await conn.agent.request('initialize', {
      protocolVersion: V2_PROTOCOL_VERSION,
      info: { name: 'bin-test', version: '0.1.0' },
    })
    expect(res.protocolVersion).toBe(2)
    expect(res.capabilities?._meta?.folioBridge).toMatchObject({ downstreamProtocolVersion: 1 })
    proc.stdin.end()
    const exitCode = await new Promise<number | null>((resolve) => proc.once('exit', resolve))
    expect(exitCode).toBe(0)
    expect(stderr).not.toContain('Error')
  })

  it('surfaces -32000 from bin.ts CLI probe against fake auth-required child', async () => {
    const stateDir = makeTempDir('bin-auth-state-')
    const proc = spawn(
      process.execPath,
      [
        BIN_SCRIPT,
        '--agy-path',
        process.execPath,
        '--state-dir',
        stateDir,
        '--arg',
        FAKE_AGY_SCRIPT,
        '--arg',
        '--mode',
        '--arg',
        'auth-required-init',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    const conn = v2Client().connect(
      v2NdJsonStream(
        Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
      ),
    )
    await expect(
      conn.agent.request('initialize', {
        protocolVersion: V2_PROTOCOL_VERSION,
        info: { name: 'bin-auth-test', version: '0.1.0' },
      }),
    ).rejects.toThrowError(RequestError)
    proc.stdin.end()
    await new Promise<void>((resolve) => proc.once('exit', () => resolve()))
  })
})
