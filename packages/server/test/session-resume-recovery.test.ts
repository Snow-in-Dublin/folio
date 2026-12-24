import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkbenchServer } from '../src/index.ts'
import { openBrowserSession, TestClient } from './helpers.ts'

/**
 * Writes a strict ACP v2 fake agent that models `@agentclientprotocol/codex-acp` session persistence:
 *  - `session/new` creates an in-memory unpersisted session (0 turns).
 *  - `session/prompt` persists the session id to `persistedFile` once a turn succeeds (unless `failFlagFile` exists).
 *  - `session/resume` rejects unpersisted sessions whenever `mcpServers` is non-empty with
 *    `Changing mcpServers requires a persisted session. Create a new session instead`,
 *    and rejects missing sessions with JSON-RPC `-32002` `Session not found: <id>`.
 */
async function writeCodexLikeV2Agent(dir: string): Promise<string> {
  const scriptPath = join(dir, 'codex-like-agent.mjs')
  const sdkPath = fileURLToPath(new URL('../node_modules/@agentclientprotocol/sdk/dist/v2/stable/acp.js', import.meta.url))
  const source = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { agent as createV2Agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from ${JSON.stringify(sdkPath)}

const logFile = process.env.FAKE_LOG || ''
const persistedFile = process.env.FAKE_PERSISTED || ''
const failPromptFile = process.env.FAKE_FAIL_PROMPT || ''
const mcpReadFile = process.env.FAKE_MCP_READ || ''

const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\\n') }

function loadPersisted() {
  if (!persistedFile || !existsSync(persistedFile)) return {}
  try {
    const parsed = JSON.parse(readFileSync(persistedFile, 'utf8'))
    return Array.isArray(parsed) ? Object.fromEntries(parsed.map(id => [id, []])) : parsed
  } catch {
    return {}
  }
}

function savePersisted(map) {
  if (!persistedFile) return
  writeFileSync(persistedFile, JSON.stringify(map), 'utf8')
}

const sessions = new Map()
let seq = 0

function makeConfig(s) {
  return [
    {
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: s.model,
      options: [
        { value: 'model-a', name: 'Model A' },
        { value: 'model-b', name: 'Model B' },
      ],
    },
  ]
}

const app = createV2Agent({ name: 'fake-codex-v2' })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    info: { name: 'fake-codex-v2', title: 'Fake Codex V2', version: '1.0.0' },
    capabilities: {
      session: {
        prompt: { embeddedContext: {} },
        mcp: { http: {} },
        systemPrompt: {},
      },
    },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = 'codex-' + process.pid + '-' + (++seq)
    const state = { model: 'model-a', mcpServers: params?.mcpServers || [] }
    sessions.set(sessionId, state)
    log({ event: 'session/new', sessionId, mcpCount: state.mcpServers.length })
    return { sessionId, configOptions: makeConfig(state) }
  })
  .onRequest(methods.agent.session.resume, async ({ params, client }) => {
    const persisted = loadPersisted()
    const inMemory = sessions.get(params.sessionId)
    const isPersisted = Object.hasOwn(persisted, params.sessionId)
    const hasMcp = (params.mcpServers?.length || 0) > 0 || (inMemory?.mcpServers?.length || 0) > 0
    log({ event: 'session/resume', sessionId: params.sessionId, isPersisted, hasMcp, hasReplay: params.replayFrom !== undefined })

    if (!isPersisted && inMemory && hasMcp) {
      throw RequestError.invalidParams(undefined, 'Changing mcpServers requires a persisted session. Create a new session instead')
    }
    if (!isPersisted && !inMemory) {
      throw new RequestError(-32002, 'Session not found: ' + params.sessionId)
    }

    const state = inMemory ?? { model: 'model-a', mcpServers: params.mcpServers || [] }
    if (params.mcpServers) state.mcpServers = params.mcpServers
    sessions.set(params.sessionId, state)
    if (params.replayFrom !== undefined && params.replayFrom !== null) {
      for (const turn of persisted[params.sessionId] || []) {
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'user_message_chunk', messageId: turn.userId, content: { type: 'text', text: turn.userText } },
        })
        await client.notify(methods.client.session.update, {
          sessionId: params.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', messageId: turn.agentId, content: { type: 'text', text: turn.agentText } },
        })
      }
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'replay_complete' },
      })
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle' },
    })
    return { configOptions: makeConfig(state) }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const s = sessions.get(params.sessionId)
    if (!s) throw new RequestError(-32002, 'Session not found: ' + params.sessionId)
    if (params.configId === 'model') s.model = params.value
    log({ event: 'set_config_option', sessionId: params.sessionId, configId: params.configId, value: params.value })
    return { configOptions: makeConfig(s) }
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const s = sessions.get(params.sessionId)
    if (!s) throw new RequestError(-32002, 'Session not found: ' + params.sessionId)
    if (failPromptFile && existsSync(failPromptFile)) {
      log({ event: 'prompt_failed', sessionId: params.sessionId })
      throw new RequestError(-32603, 'upstream HTTP 400 invalid_request')
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'running' },
    })
    if (mcpReadFile && s.mcpServers.length > 0) {
      const mcp = s.mcpServers[0]
      const headers = Object.fromEntries((mcp.headers || []).map(h => [h.name, h.value]))
      const res = await fetch(mcp.url, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name: 'folio_note_read', arguments: { path: mcpReadFile } } }),
      })
      log({ event: 'mcp_read', sessionId: params.sessionId, status: res.status, text: await res.text() })
    }
    const userId = 'u-' + randomUUID()
    const agentId = 'a-' + randomUUID()
    const userText = params.prompt?.map(b => (b?.type === 'text' ? b.text : '')).join('') || ''
    const persisted = loadPersisted()
    if (!Array.isArray(persisted[params.sessionId])) persisted[params.sessionId] = []
    persisted[params.sessionId].push({ userId, userText, agentId, agentText: 'OK' })
    savePersisted(persisted)
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message', messageId: agentId, content: [{ type: 'text', text: 'OK' }] },
    })
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
    })
    log({ event: 'prompt_ok', sessionId: params.sessionId })
    return { messageId: userId, stopReason: 'end_turn' }
  })
  .onRequest(methods.agent.session.close, ({ params }) => {
    sessions.delete(params.sessionId)
    log({ event: 'session/close', sessionId: params.sessionId })
    return {}
  })

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
app.connect(stream).closed.then(() => process.exit(0), () => process.exit(1))
`
  await writeFile(scriptPath, source, 'utf8')
  return scriptPath
}

async function readEvents(logFile: string): Promise<Array<Record<string, unknown>>> {
  const raw = await readFile(logFile, 'utf8')
  return raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

describe('ACP v2 session resume & recovery', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function setupFixture() {
    const dir = await mkdtemp(join(tmpdir(), 'folio-resume-rec-'))
    dirs.push(dir)
    await writeFile(join(dir, 'note.md'), 'hello note\n', 'utf8')
    const agent = await writeCodexLikeV2Agent(dir)
    const logFile = join(dir, 'agent.log')
    const persistedFile = join(dir, 'persisted.json')
    const failPromptFile = join(dir, 'fail-prompt.flag')

    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: {
            FAKE_LOG: logFile,
            FAKE_PERSISTED: persistedFile,
            FAKE_FAIL_PROMPT: failPromptFile,
            FAKE_MCP_READ: 'note.md',
          },
        },
      },
      {
        userSettingsFile: join(dir, '.user.yml'),
        workspacesFile: join(dir, '.workspaces.json'),
        workspaceStateDir: join(dir, '.ws-state'),
      },
    )
    const running = await server.start()
    const cookie = await openBrowserSession(running)
    const client = await TestClient.connect(running, { cookie })
    const hello = await client.waitFor(m => m.type === 'hello')
    await client.waitForBackend('running')
    const stamp = {
      workspaceId: hello.workspaceId,
      workspaceEpoch: hello.workspaceEpoch,
      backendInstanceId: hello.backendInstanceId,
    }
    return {
      dir,
      logFile,
      persistedFile,
      failPromptFile,
      stamp,
      client,
      close: async () => {
        await client.close()
        await server.stop()
      },
    }
  }

  it('reuses live unpersisted sessions without calling session/resume, preserves config, and refreshes MCP policy in place', async () => {
    const fx = await setupFixture()
    try {
      const { conversation: c1 } = await fx.client.call('conversation/create', {
        ...fx.stamp,
        requestId: 'c1',
        title: '新对话',
      })
      const { conversation: c2 } = await fx.client.call('conversation/create', {
        ...fx.stamp,
        requestId: 'c2',
        title: '第二对话',
      })

      const a1 = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'a1',
        conversationId: c1.id,
        seq: 1,
        visible: true,
        replay: false,
      })
      expect(a1.state).toBe('ready')
      if (a1.state !== 'ready') throw new Error('expected ready')

      // Change model on c1 while still unpersisted.
      await fx.client.call('session/set_config_option', {
        sessionId: a1.sessionId,
        configId: 'model',
        value: 'model-b',
      })

      // Switch to c2, tighten MCP toolPolicy, then switch back to unpersisted c1.
      const a2 = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'a2',
        conversationId: c2.id,
        seq: 2,
        visible: true,
        replay: false,
      })
      expect(a2.state).toBe('ready')

      await fx.client.call('settings/set', {
        scope: 'user',
        patch: { toolPolicy: { folio_note_read: 'deny' } },
      })

      const a1Again = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'a1-again',
        conversationId: c1.id,
        seq: 3,
        visible: true,
        replay: false,
      })
      expect(a1Again.state).toBe('ready')
      if (a1Again.state !== 'ready') throw new Error('expected ready')
      expect(a1Again.sessionId).toBe(a1.sessionId)
      const modelOpt = (a1Again.configOptions as Array<{ category?: string; currentValue?: string }>).find(
        o => o.category === 'model',
      )
      expect(modelOpt?.currentValue).toBe('model-b')

      // Verify session/resume was never sent for live reuse, and updated toolPolicy applies to the kept MCP key.
      await fx.client.call('session/prompt', {
        sessionId: a1Again.sessionId,
        prompt: [{ type: 'text', text: 'check mcp policy' }],
      })
      const events = await readEvents(fx.logFile)
      expect(events.filter(e => e['event'] === 'session/resume')).toHaveLength(0)
      const mcpReads = events.filter(e => e['event'] === 'mcp_read')
      expect(mcpReads).toHaveLength(1)
      expect(JSON.stringify(mcpReads[0]?.['text'])).toMatch(/unauthorized|not permitted/i)
    } finally {
      await fx.close()
    }
  }, 20_000)

  it('auto-recreates an unpersisted session when explicit replay hits Changing mcpServers requires a persisted session', async () => {
    const fx = await setupFixture()
    try {
      const { conversation } = await fx.client.call('conversation/create', {
        ...fx.stamp,
        requestId: 'replay-1',
        title: '空对话回放',
      })
      const first = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'replay-act-1',
        conversationId: conversation.id,
        seq: 1,
        visible: true,
        replay: false,
      })
      expect(first.state).toBe('ready')
      if (first.state !== 'ready') throw new Error('expected ready')

      // Explicit replay bypasses the live fast-path, hits codex-acp's unpersisted error, and recovers seamlessly.
      const replayed = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'replay-act-2',
        conversationId: conversation.id,
        seq: 2,
        visible: true,
        replay: true,
      })
      expect(replayed.state).toBe('ready')
      if (replayed.state !== 'ready') throw new Error('expected ready')
      expect(replayed.sessionId).not.toBe(first.sessionId)

      const events = await readEvents(fx.logFile)
      expect(events.some(e => e['event'] === 'session/resume' && e['sessionId'] === first.sessionId)).toBe(true)
    } finally {
      await fx.close()
    }
  }, 20_000)

  it('auto-recreates unprompted or first-turn-failed sessions after backend restart on Session not found', async () => {
    const fx = await setupFixture()
    try {
      const { conversation } = await fx.client.call('conversation/create', {
        ...fx.stamp,
        requestId: 'unprompted-1',
        title: '未落盘对话',
      })
      const first = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'unprompted-act-1',
        conversationId: conversation.id,
        seq: 1,
        visible: true,
        replay: false,
      })
      expect(first.state).toBe('ready')
      if (first.state !== 'ready') throw new Error('expected ready')

      // Simulate a failed first turn (e.g. upstream HTTP 400): session still has no persisted rollout and hasPrompted stays unset.
      await writeFile(fx.failPromptFile, '1', 'utf8')
      await expect(
        fx.client.call('session/prompt', {
          sessionId: first.sessionId,
          prompt: [{ type: 'text', text: 'first turn fails' }],
        }),
      ).rejects.toThrow(/400|invalid_request/)
      await rm(fx.failPromptFile, { force: true })

      // Restart backend so the in-memory unpersisted session is lost.
      await fx.client.call('backend/restart', {})
      await fx.client.waitForBackend('running')

      // Reactivating auto-recovers into a fresh session instead of throwing Session not found.
      const recovered = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'unprompted-act-2',
        conversationId: conversation.id,
        seq: 2,
        visible: true,
        replay: false,
      })
      expect(recovered.state).toBe('ready')
      if (recovered.state !== 'ready') throw new Error('expected ready')
      expect(recovered.sessionId).not.toBe(first.sessionId)
    } finally {
      await fx.close()
    }
  }, 25_000)

  it('surfaces needs_attention when a previously prompted session is lost, and recovers when retried with resetSession', async () => {
    const fx = await setupFixture()
    try {
      const { conversation } = await fx.client.call('conversation/create', {
        ...fx.stamp,
        requestId: 'prompted-1',
        title: '历史对话',
      })
      const first = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'prompted-act-1',
        conversationId: conversation.id,
        seq: 1,
        visible: true,
        replay: false,
      })
      expect(first.state).toBe('ready')
      if (first.state !== 'ready') throw new Error('expected ready')

      // Complete one turn so hasPrompted is recorded as true.
      const promptRes = await fx.client.call('session/prompt', {
        sessionId: first.sessionId,
        prompt: [{ type: 'text', text: 'hello' }],
      })
      expect(promptRes.stopReason).toBe('end_turn')

      // Delete the persisted rollout and restart backend to simulate an expired/pruned backend thread.
      await rm(fx.persistedFile, { force: true })
      await fx.client.call('backend/restart', {})
      await fx.client.waitForBackend('running')

      // Default activation surfaces needs_attention rather than silently discarding expected history.
      const lost = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'prompted-act-2',
        conversationId: conversation.id,
        seq: 2,
        visible: true,
        replay: false,
      })
      expect(lost.state).toBe('needs_attention')
      if (lost.state !== 'needs_attention') throw new Error('expected needs_attention')
      expect(lost.reason).toBe('resume_failed')
      expect(lost.message).toContain(`Session not found: ${first.sessionId}`)

      // Clicking Retry passes resetSession: true, which cleanly binds a fresh session and unblocks chatting.
      const reset = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'prompted-act-3',
        conversationId: conversation.id,
        seq: 3,
        visible: true,
        replay: false,
        resetSession: true,
      })
      expect(reset.state).toBe('ready')
      if (reset.state !== 'ready') throw new Error('expected ready')
      expect(reset.sessionId).not.toBe(first.sessionId)

      const nextTurn = await fx.client.call('session/prompt', {
        sessionId: reset.sessionId,
        prompt: [{ type: 'text', text: 'after retry' }],
      })
      expect(nextTurn.stopReason).toBe('end_turn')
    } finally {
      await fx.close()
    }
  }, 25_000)

  it('auto-persists default session/new chats on first prompt and replays history after backend restart', async () => {
    const fx = await setupFixture()
    try {
      // Simulate default Reader/Note chat started via raw `session/new` (no `conversation/create`).
      const { sessionId } = await fx.client.call('session/new', {})
      const turn = await fx.client.call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'remember across restart' }],
      })
      expect(turn.stopReason).toBe('end_turn')

      // Verify a persisted conversation record was created automatically in `conversation/list`.
      const listed = await fx.client.call('conversation/list', {
        ...fx.stamp,
        requestId: 'list-after-default',
        q: '',
        limit: 10,
      })
      const saved = listed.rows.find(r => r.conversation.sessionId === sessionId)
      expect(saved).toBeDefined()
      expect(saved?.conversation.hasPrompted).toBe(true)

      // Restart backend and activate the saved conversation with `replay: true`.
      await fx.client.call('backend/restart', {})
      await fx.client.waitForBackend('running')

      const beforeIndex = fx.client.messages.length
      const restored = await fx.client.call('conversation/activate', {
        ...fx.stamp,
        requestId: 'restore-after-restart',
        conversationId: saved!.conversation.id,
        seq: 1,
        visible: true,
        replay: true,
      })
      expect(restored.state).toBe('ready')
      if (restored.state !== 'ready') throw new Error('expected ready')
      expect(restored.sessionId).toBe(sessionId)
      expect(restored.incompleteReplay).toBe(false)

      const replayedUpdates = fx.client.messages
        .slice(beforeIndex)
        .filter((m): m is Extract<typeof m, { type: 'session/update' }> => m.type === 'session/update' && m.sessionId === sessionId)
      const updateKinds = replayedUpdates.map(m => (m.update as { sessionUpdate?: string }).sessionUpdate)
      expect(updateKinds).toContain('user_message_chunk')
      expect(updateKinds).toContain('agent_message_chunk')
      expect(updateKinds).toContain('replay_complete')
    } finally {
      await fx.close()
    }
  }, 25_000)
})
