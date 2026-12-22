import { appendFileSync } from 'node:fs'
import { Readable, Writable } from 'node:stream'
import {
  agent as v1Agent,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ContentBlock,
  type RequestPermissionResponse,
  type SessionConfigOption,
} from '@agentclientprotocol/sdk'

interface Args {
  mode: string
  tracePath?: string
}

function parseArgs(argv: readonly string[]): Args {
  let mode = 'standard'
  let tracePath: string | undefined
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!
    if (token === '--mode') {
      mode = argv[i + 1] ?? mode
      i += 1
    } else if (token === '--trace') {
      tracePath = argv[i + 1]
      i += 1
    }
  }
  return { mode, ...(tracePath !== undefined ? { tracePath } : {}) }
}

const args = parseArgs(process.argv.slice(2))

function trace(event: Record<string, unknown>): void {
  if (args.tracePath === undefined) return
  appendFileSync(args.tracePath, JSON.stringify(event) + '\n', 'utf8')
}

function textOf(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

function makeConfigOptions(model = 'gemini-2.5-pro', thinking = true): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        {
          group: 'google',
          name: 'Google Models',
          options: [
            { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: model === 'gemini-2.5-flash' ? 'low' : 'high',
      options:
        model === 'gemini-2.5-flash'
          ? [{ value: 'low', name: 'Low' }]
          : [
              { value: 'medium', name: 'Medium' },
              { value: 'high', name: 'High' },
            ],
    },
    {
      id: 'streaming',
      name: 'Streaming',
      type: 'boolean',
      currentValue: thinking,
    },
  ]
}

const activeCancels = new Map<string, () => void>()
const sessionModels = new Map<string, { model: string; streaming: boolean }>()

trace({ event: 'started', mode: args.mode, pid: process.pid, envKeys: Object.keys(process.env).sort() })

const app = v1Agent()
  .onRequest('initialize', async (ctx) => {
    trace({ event: 'initialize', protocolVersion: ctx.params.protocolVersion, clientCapabilities: ctx.params.clientCapabilities })
    if (args.mode === 'auth-required-init') {
      throw RequestError.authRequired(undefined, 'Authentication required: run agy login')
    }
    if (args.mode === 'wrong-version') {
      return {
        protocolVersion: 2,
        agentInfo: { name: 'future-agy', version: '9.9.9' },
        agentCapabilities: {},
      }
    }
    if (args.mode === 'minimal-caps') {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentInfo: { name: 'fake-agy-minimal', version: '1.0.0' },
        agentCapabilities: {
          loadSession: false,
          promptCapabilities: { image: false, audio: false, embeddedContext: false },
          mcpCapabilities: { http: false },
          sessionCapabilities: {},
        },
      }
    }
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: 'fake-agy', title: 'Fake Official Agy', version: '1.6.1' },
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, audio: true, embeddedContext: true },
        mcpCapabilities: { http: true },
        sessionCapabilities: {
          list: {},
          ...(args.mode === 'no-resume-only-load' ? {} : { resume: {} }),
          close: {},
        },
      },
    }
  })
  .onRequest('session/new', async (ctx) => {
    trace({
      event: 'session/new',
      cwd: ctx.params.cwd,
      mcpServers: ctx.params.mcpServers,
      meta: ctx.params._meta ?? null,
    })
    if (args.mode === 'auth-required-new') {
      throw RequestError.authRequired(undefined, 'Authentication required for session/new')
    }
    const sessionId = ctx.params._meta?.forcedSessionId
      ? String(ctx.params._meta.forcedSessionId)
      : `sess-${Math.random().toString(36).slice(2, 10)}`
    sessionModels.set(sessionId, { model: 'gemini-2.5-pro', streaming: true })
    return {
      sessionId,
      configOptions: makeConfigOptions(),
    }
  })
  .onRequest('session/list', async (ctx) => {
    trace({ event: 'session/list', cwd: ctx.params.cwd ?? null, cursor: ctx.params.cursor ?? null })
    return {
      sessions: [
        {
          sessionId: 'listed-1',
          cwd: ctx.params.cwd ?? '/tmp/workspace',
          title: 'Listed Session',
          updatedAt: '2026-12-20T00:00:00Z',
        },
      ],
      nextCursor: null,
    }
  })
  .onRequest('session/set_config_option', async (ctx) => {
    trace({ event: 'session/set_config_option', params: ctx.params })
    const state = sessionModels.get(ctx.params.sessionId) ?? { model: 'gemini-2.5-pro', streaming: true }
    if (ctx.params.configId === 'model' && typeof ctx.params.value === 'string') {
      state.model = ctx.params.value
    } else if (ctx.params.configId === 'streaming' && typeof ctx.params.value === 'boolean') {
      state.streaming = ctx.params.value
    }
    sessionModels.set(ctx.params.sessionId, state)
    return {
      configOptions: makeConfigOptions(state.model, state.streaming),
    }
  })
  .onRequest('session/resume', async (ctx) => {
    trace({
      event: 'session/resume',
      sessionId: ctx.params.sessionId,
      cwd: ctx.params.cwd,
      mcpServers: ctx.params.mcpServers ?? [],
      meta: ctx.params._meta ?? null,
    })
    const state = sessionModels.get(ctx.params.sessionId) ?? { model: 'gemini-2.5-pro', streaming: true }
    return { configOptions: makeConfigOptions(state.model, state.streaming) }
  })
  .onRequest('session/load', async (ctx) => {
    trace({
      event: 'session/load',
      sessionId: ctx.params.sessionId,
      cwd: ctx.params.cwd,
      mcpServers: ctx.params.mcpServers,
    })
    const sid = ctx.params.sessionId
    if (sid !== 'empty-history') {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'user_message_chunk',
          content: { type: 'text', text: 'Historical question' },
        },
      })
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Historical answer part 1 ' },
        },
      })
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'part 2' },
        },
      })
      if (sid === 'history-with-perm') {
        await ctx.client.notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'hist-tc-1',
            title: 'Edit historical.md',
            kind: 'edit',
            status: 'in_progress',
            content: [{ type: 'diff', path: '/tmp/ws/historical.md', oldText: 'before', newText: 'after' }],
          },
        })
        const perm = await ctx.client.request('session/request_permission', {
          sessionId: sid,
          toolCall: { toolCallId: 'hist-tc-1', title: 'Edit historical.md' },
          options: [
            { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-1', name: 'Reject once', kind: 'reject_once' },
          ],
        })
        trace({ event: 'historical-permission-result', sessionId: sid, outcome: perm.outcome })
      }
    }
    const state = sessionModels.get(sid) ?? { model: 'gemini-2.5-pro', streaming: true }
    return { configOptions: makeConfigOptions(state.model, state.streaming) }
  })
  .onNotification('session/cancel', (ctx) => {
    trace({ event: 'session/cancel', sessionId: ctx.params.sessionId })
    const cancel = activeCancels.get(ctx.params.sessionId)
    cancel?.()
  })
  .onRequest('session/close', async (ctx) => {
    trace({ event: 'session/close', sessionId: ctx.params.sessionId })
    if (ctx.params.sessionId === 'hang-close') {
      await new Promise(() => {})
    }
    return {}
  })
  .onRequest('session/prompt', async (ctx) => {
    const text = textOf(ctx.params.prompt)
    const sid = ctx.params.sessionId
    trace({ event: 'session/prompt', sessionId: sid, text, prompt: ctx.params.prompt })

    if (text.includes('[stderr-secret]')) {
      process.stderr.write('Authorization: Bearer super-secret-bearer-token-999\n')
      process.stderr.write('x-folio-session: wb-secret-session-777\n')
      process.stderr.write('GEMINI_API_KEY=AIzaSyFakeSecretKey123456789012345\n')
    }

    if (text.includes('[auth-error-prompt]')) {
      throw RequestError.authRequired(undefined, 'Authentication required during prompt')
    }

    if (text.includes('[crash]')) {
      // Echo first, then die abruptly without responding to session/prompt.
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
      })
      process.exit(42)
    }

    // Echo the user message (bridge must suppress this on live turns).
    await ctx.client.notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } },
    })

    if (text.includes('[slow]')) {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      })
      await new Promise((r) => setTimeout(r, 180))
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `slow:${text}` } },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('[wait-cancel]')) {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-' } },
      })
      await new Promise<void>((resolve) => {
        activeCancels.set(sid, () => {
          activeCancels.delete(sid)
          resolve()
        })
      })
      // Emit a late chunk after cancel arrived; bridge must discard it.
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE-CHUNK-MUST-DROP' } },
      })
      return { stopReason: 'cancelled' }
    }

    if (text.includes('[tool-diff]')) {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-edit-1',
          title: 'Edit notes.md',
          kind: 'edit',
          status: 'in_progress',
          content: [{ type: 'diff', path: '/tmp/ws/notes.md', oldText: 'hello', newText: 'world' }],
          locations: [{ path: '/tmp/ws/notes.md', line: 1 }],
          rawInput: { path: '/tmp/ws/notes.md' },
        },
      })
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-edit-1',
          status: 'completed',
          rawOutput: { ok: true },
        },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('[permission-unknown-opt]')) {
      const resp = await ctx.client.request<RequestPermissionResponse>('session/request_permission', {
        sessionId: sid,
        toolCall: {
          toolCallId: 'tc-perm-unknown',
          title: 'Mystery op',
          kind: 'other',
          status: 'pending',
        },
        options: [{ optionId: 'offered-1', name: 'Allow once', kind: 'allow_once' }],
      })
      trace({ event: 'permission-outcome', outcome: resp.outcome })
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(resp.outcome) } },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('[permission]')) {
      const resp = await ctx.client.request('session/request_permission', {
        sessionId: sid,
        toolCall: {
          toolCallId: 'tc-perm-1',
          title: 'Write draft.md',
          kind: 'edit',
          status: 'pending',
          content: [{ type: 'diff', path: '/tmp/ws/draft.md', oldText: null, newText: '# Draft' }],
        },
        options: [
          { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'reject-once', name: 'Reject once', kind: 'reject_once' },
        ],
      })
      trace({ event: 'permission-outcome', outcome: resp.outcome })
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(resp.outcome) } },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('[config-update]')) {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'config_option_update',
          configOptions: makeConfigOptions('gemini-2.5-flash', false),
        },
      })
      return { stopReason: 'end_turn' }
    }

    if (text.includes('[plan]')) {
      await ctx.client.notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Step 1', priority: 'high', status: 'completed' },
            { content: 'Step 2', priority: 'medium', status: 'in_progress' },
          ],
        },
      })
      return { stopReason: 'end_turn' }
    }

    await ctx.client.notify('session/update', {
      sessionId: sid,
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `echo:${text}` } },
    })
    return { stopReason: 'end_turn' }
  })

const stream = ndJsonStream(
  Writable.toWeb(process.stdout) as WritableStream<Uint8Array>,
  Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>,
)
const connection = app.connect(stream)

process.stdin.once('end', () => {
  connection.close()
})
void connection.closed.then(() => {
  process.exit(0)
})
