import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createWorkbenchServer } from '../src/index.ts'
import { isType, openBrowserSession, TestClient } from './helpers.ts'

/**
 * Strict ACP v2 fake agent emitting `@agentclientprotocol/codex-acp`-shaped MCP tool approvals:
 *  - correlated `McpToolReporter` `tool_call_update` (`title: "wb: <tool>"`, `kind: "execute"`,
 *    `rawInput: { server, tool }`, `_meta: { is_mcp_tool_call: true }`) followed by
 *    `session/request_permission` (`title: "Run MCP tool?"`, `kind: "execute"`, `_meta: { is_mcp_tool_approval: true }`);
 *  - standalone parallel `ElicitationReporter` approvals when multiple calls fire concurrently;
 *  - supports `allow_once`, `allow_session`, `allow_always`, `cancel`.
 * Prompt text controls which scenario runs: `default-batch`, `ask-session`, `ask-always`, `ask-once`, `deny-check`.
 */
async function writeMcpPermissionV2Agent(dir: string): Promise<string> {
  const scriptPath = join(dir, 'mcp-perm-agent.mjs')
  const sdkPath = fileURLToPath(new URL('../node_modules/@agentclientprotocol/sdk/dist/v2/stable/acp.js', import.meta.url))
  const source = `
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { agent as createV2Agent, methods, ndJsonStream, PROTOCOL_VERSION } from ${JSON.stringify(sdkPath)}

const logFile = process.env.FAKE_LOG || ''
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\\n') }
let seq = 0
let callSeq = 0

const mcpOptions = [
  { optionId: 'allow_once', name: 'Allow', kind: 'allow_once' },
  { optionId: 'allow_session', name: 'Allow for this session', kind: 'allow_always' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'cancel', name: 'Cancel', kind: 'reject_once' },
]

async function requestCorrelatedMcp(client, sessionId, server, tool, args = {}) {
  const toolCallId = 'mcp-call-' + (++callSeq)
  await client.notify(methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId,
      kind: 'execute',
      title: server + ': ' + tool,
      status: 'in_progress',
      rawInput: { server, tool, arguments: args },
      _meta: { is_mcp_tool_call: true },
    },
  })
  const res = await client.request(methods.client.session.requestPermission, {
    sessionId,
    title: 'Run MCP tool?',
    description: 'Allow server ' + server + ' to run tool ' + tool + '?',
    subject: { type: 'tool_call', toolCall: { toolCallId, kind: 'execute', status: 'pending' } },
    options: mcpOptions,
    _meta: { is_mcp_tool_approval: true },
  })
  log({ event: 'perm_result', kind: 'correlated', server, tool, outcome: res.outcome })
  return res
}

async function requestStandaloneMcp(client, sessionId, server, description) {
  const toolCallId = 'elicitation:' + sessionId + ':' + server + ':' + (++callSeq)
  const res = await client.request(methods.client.session.requestPermission, {
    sessionId,
    title: 'Run MCP tool?',
    subject: {
      type: 'tool_call',
      toolCall: {
        toolCallId,
        kind: 'execute',
        status: 'pending',
        title: 'MCP tool call approval',
        rawInput: { serverName: server, description, schema: { type: 'object', properties: {} } },
      },
    },
    options: mcpOptions,
    _meta: { is_mcp_tool_approval: true },
  })
  log({ event: 'perm_result', kind: 'standalone', server, description, outcome: res.outcome })
  return res
}

const app = createV2Agent({ name: 'fake-mcp-perm-v2' })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    info: { name: 'fake-mcp-perm-v2', title: 'Fake MCP Perm V2', version: '1.0.0' },
    capabilities: { session: { prompt: { embeddedContext: {} }, mcp: { http: {} }, systemPrompt: {} } },
  }))
  .onRequest(methods.agent.session.new, () => ({ sessionId: 'mp-' + (++seq), configOptions: [] }))
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const text = params.prompt?.[0]?.text || ''
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'running' },
    })

    if (text === 'default-batch') {
      await requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_material_read', { materialId: 'm1' })
      await requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_propose_note_edit', { path: 'a.md', newText: 'hi' })
      await Promise.all([
        requestStandaloneMcp(client, params.sessionId, 'wb', 'Allow server wb to run tool folio_capture_frame?'),
        requestStandaloneMcp(client, params.sessionId, 'wb', 'Allow server wb to run tool folio_capture_frame?'),
      ])
    } else if (text === 'ask-session-parallel') {
      // Two concurrent calls + one subsequent call on the same tool in the same session.
      await Promise.all([
        requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_material_read', { materialId: 'm1' }),
        requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_material_read', { materialId: 'm2' }),
      ])
      await requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_material_read', { materialId: 'm3' })
    } else if (text === 'ask-always-note') {
      await requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_note_read', { path: 'a.md' })
    } else if (text === 'deny-check') {
      await requestCorrelatedMcp(client, params.sessionId, 'wb', 'folio_material_read', { materialId: 'm1' })
    }

    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message', messageId: 'a-' + randomUUID(), content: [{ type: 'text', text: 'DONE' }] },
    })
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
    })
    return { messageId: 'u-' + randomUUID(), stopReason: 'end_turn' }
  })
  .onRequest(methods.agent.session.close, () => ({}))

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

describe('MCP tool permission defaults and session/always approvals', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function setup() {
    const dir = await mkdtemp(join(tmpdir(), 'folio-mcp-perm-'))
    dirs.push(dir)
    const agent = await writeMcpPermissionV2Agent(dir)
    const logFile = join(dir, 'agent.log')
    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: { command: process.execPath, args: [agent], env: { FAKE_LOG: logFile } },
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
    await client.waitFor(m => m.type === 'hello')
    await client.waitForBackend('running')
    return {
      logFile,
      client,
      close: async () => {
        await client.close()
        await server.stop()
      },
    }
  }

  it('auto-allows Folio and standalone MCP tool calls by default without prompting the UI', async () => {
    const fx = await setup()
    try {
      const { sessionId } = await fx.client.call('session/new', {})
      const res = await fx.client.call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'default-batch' }],
      })
      expect(res.stopReason).toBe('end_turn')

      // Zero permission/request prompts were pushed to the browser.
      const pushedPerms = fx.client.messages.filter(m => m.type === 'permission/request')
      expect(pushedPerms).toHaveLength(0)

      const events = await readEvents(fx.logFile)
      expect(events).toHaveLength(4)
      for (const ev of events) {
        expect(ev['outcome']).toEqual({ outcome: 'selected', optionId: 'allow_once' })
      }
    } finally {
      await fx.close()
    }
  }, 20_000)

  it('rejects explicitly denied MCP tools silently without prompting the UI', async () => {
    const fx = await setup()
    try {
      await fx.client.call('settings/set', {
        scope: 'user',
        patch: { toolPolicy: { folio_material_read: 'deny' } },
      })
      const { sessionId } = await fx.client.call('session/new', {})
      await fx.client.call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'deny-check' }],
      })
      expect(fx.client.messages.filter(m => m.type === 'permission/request')).toHaveLength(0)
      const events = await readEvents(fx.logFile)
      expect(events).toHaveLength(1)
      expect(events[0]?.['outcome']).toEqual({ outcome: 'cancelled' })
    } finally {
      await fx.close()
    }
  }, 20_000)

  it('applies allow_session to concurrent parallel calls and subsequent calls in the same session', async () => {
    const fx = await setup()
    try {
      await fx.client.call('settings/set', {
        scope: 'user',
        patch: { toolPolicy: { mcp: 'ask', folio_material_read: 'ask' } },
      })
      const { sessionId } = await fx.client.call('session/new', {})
      const promptPromise = fx.client.call('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'ask-session-parallel' }],
      })

      // Wait for the first permission prompt (and let the parallel sibling queue up).
      const firstPerm = await fx.client.waitFor(isType('permission/request'))
      const tc = firstPerm.toolCall as unknown as { name?: string; _meta?: Record<string, unknown> }
      expect(tc.name).toBe('mcp__wb__folio_material_read')
      expect(tc._meta?.['mcpServer']).toBe('wb')
      expect(tc._meta?.['toolName']).toBe('folio_material_read')

      // Give the second parallel call a brief tick to arrive, then approve the first with `allow_session`.
      await new Promise(r => setTimeout(r, 60))
      fx.client.send({ type: 'permission/response', requestId: firstPerm.requestId, optionId: 'allow_session' })

      const res = await promptPromise
      expect(res.stopReason).toBe('end_turn')

      // All 3 calls succeeded, and the 3rd call never triggered a new permission prompt!
      const events = await readEvents(fx.logFile)
      expect(events).toHaveLength(3)
      for (const ev of events) {
        expect((ev['outcome'] as { outcome: string }).outcome).toBe('selected')
      }
      const totalPerms = fx.client.messages.filter(m => m.type === 'permission/request')
      // At most the 2 initially concurrent requests were emitted; the 3rd never prompted.
      expect(totalPerms.length).toBeLessThanOrEqual(2)
    } finally {
      await fx.close()
    }
  }, 20_000)

  it('persists allow_always across new sessions and respects later settings/set back to ask', async () => {
    const fx = await setup()
    try {
      await fx.client.call('settings/set', {
        scope: 'user',
        patch: { toolPolicy: { mcp: 'ask', folio_note_read: 'ask' } },
      })
      const s1 = await fx.client.call('session/new', {})
      const p1 = fx.client.call('session/prompt', {
        sessionId: s1.sessionId,
        prompt: [{ type: 'text', text: 'ask-always-note' }],
      })
      const perm1 = await fx.client.waitFor(isType('permission/request'))
      fx.client.send({ type: 'permission/response', requestId: perm1.requestId, optionId: 'allow_always' })
      await p1

      // Verify user settings persisted `folio_note_read: 'allow'`.
      await new Promise(r => setTimeout(r, 80))
      const view = await fx.client.call('settings/get', {})
      expect(view.effective.toolPolicy?.['folio_note_read']).toBe('allow')

      // A brand new session auto-allows without prompting.
      const beforeCount = fx.client.messages.filter(m => m.type === 'permission/request').length
      const s2 = await fx.client.call('session/new', {})
      await fx.client.call('session/prompt', {
        sessionId: s2.sessionId,
        prompt: [{ type: 'text', text: 'ask-always-note' }],
      })
      expect(fx.client.messages.filter(m => m.type === 'permission/request').length).toBe(beforeCount)

      // Switching the setting back to `ask` clears in-memory always-allow and prompts again.
      await fx.client.call('settings/set', {
        scope: 'user',
        patch: { toolPolicy: { folio_note_read: 'ask' } },
      })
      const p3 = fx.client.call('session/prompt', {
        sessionId: s2.sessionId,
        prompt: [{ type: 'text', text: 'ask-always-note' }],
      })
      const perm3 = await fx.client.waitFor(
        (m): m is Extract<typeof m, { type: 'permission/request' }> => m.type === 'permission/request' && m.requestId !== perm1.requestId,
      )
      fx.client.send({ type: 'permission/response', requestId: perm3.requestId, optionId: 'allow_once' })
      await p3
    } finally {
      await fx.close()
    }
  }, 20_000)
})
