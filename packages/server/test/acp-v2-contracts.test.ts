import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_TOOL_POLICY } from '@folio/protocol'
import {
  AiBackend,
  IsolatedAcpV2LearningRunner,
  LearningService,
  TaskError,
  buildBwrapLaunch,
  createWorkbenchServer,
} from '../src/index.ts'
import { openBrowserSession, TestClient } from './helpers.ts'

/** Writes a minimal strict ACP v2 agent script (no `_wb` extension) supporting configurable behavior. */
async function writeFakeV2Agent(dir: string, filename: string): Promise<string> {
  const scriptPath = join(dir, filename)
  const sdkUrl = new URL('../node_modules/@agentclientprotocol/sdk/dist/v2/stable/acp.js', import.meta.url).href
  const source = `
import { appendFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { agent as createV2Agent, methods, ndJsonStream, PROTOCOL_VERSION, RequestError } from ${JSON.stringify(sdkUrl)}

const mode = process.env.FAKE_V2_MODE || 'clean'
const defaultModel = process.env.FAKE_V2_DEFAULT_MODEL || 'model-a'
const mcpPath = process.env.FAKE_V2_MCP_CALL || ''
const titleCap = process.env.FAKE_V2_TITLE_CAP || ''
const deleteCap = process.env.FAKE_V2_DELETE_CAP || ''
const logFile = process.env.FAKE_V2_LOG || ''
const log = (entry) => { if (logFile) appendFileSync(logFile, JSON.stringify(entry) + '\\n') }

const sessions = new Map()
let seq = 0

function makeConfig(s) {
  const efforts = s.model === 'model-b'
    ? [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }]
    : [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }]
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
    {
      configId: 'thought_level',
      name: 'Reasoning',
      category: 'thought_level',
      type: 'select',
      currentValue: s.effort,
      options: efforts,
    },
  ]
}

const app = createV2Agent({ name: 'fake-strict-v2' })
  .onRequest(methods.agent.initialize, () => ({
    protocolVersion: PROTOCOL_VERSION,
    info: { name: 'fake-strict-v2', title: 'Fake V2', version: '1.0.0' },
    capabilities: {
      session: {
        prompt: { embeddedContext: {}, ...(mode === 'clean-image' ? { image: {} } : {}) },
        mcp: { http: {} },
        systemPrompt: {},
        ...(titleCap ? { title: {} } : {}),
        ...(deleteCap ? { delete: {} } : {}),
      },
    },
  }))
  .onRequest(methods.agent.session.new, ({ params }) => {
    const sessionId = 'fv2-' + (++seq)
    const state = { model: defaultModel, effort: 'low', mcpServers: params?.mcpServers || [] }
    sessions.set(sessionId, state)
    log({ event: 'session/new', sessionId, mcpCount: state.mcpServers.length })
    return { sessionId, configOptions: makeConfig(state) }
  })
  .onRequest(methods.agent.session.setConfigOption, ({ params }) => {
    const s = sessions.get(params.sessionId)
    if (!s) throw RequestError.invalidParams(undefined, 'unknown session')
    if (params.configId === 'model') {
      if (params.value !== 'model-a' && params.value !== 'model-b') {
        throw RequestError.invalidParams(undefined, 'invalid model: ' + params.value)
      }
      s.model = params.value
      s.effort = 'low'
    } else if (params.configId === 'thought_level') {
      s.effort = params.value
    }
    log({ event: 'set_config_option', sessionId: params.sessionId, configId: params.configId, value: params.value })
    return { configOptions: makeConfig(s) }
  })
  .onRequest(methods.agent.session.setTitle, ({ params }) => {
    log({ event: 'session/set_title', sessionId: params.sessionId, title: params.title })
    if (titleCap === 'fail') throw RequestError.internalError(undefined, 'title write failed')
    return { title: params.title }
  })
  .onRequest(methods.agent.session.prompt, async ({ params, client }) => {
    const s = sessions.get(params.sessionId)
    const userMessageId = 'u-' + randomUUID()
    const agentMessageId = 'a-' + randomUUID()
    log({ event: 'prompt', sessionId: params.sessionId, model: s?.model, effort: s?.effort })
    if (mode === 'auth-fail') {
      throw new RequestError(-32000, 'Authentication required')
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'running' },
    })
    if (mode === 'emit-tool') {
      await client.notify(methods.client.session.update, {
        sessionId: params.sessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', status: 'in_progress' },
      })
      await new Promise(r => setTimeout(r, 80))
    }
    if (mode === 'ask-permission') {
      await client.request(methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        title: 'Run bash',
        subject: { type: 'command', command: 'echo test', cwd: '/tmp' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      }).catch((err) => { log({ event: 'perm-err', err: String(err) }) })
      await new Promise(r => setTimeout(r, 80))
    }
    if (mcpPath && s?.mcpServers?.length > 0) {
      const mcp = s.mcpServers[0]
      const headers = Object.fromEntries((mcp.headers || []).map(h => [h.name, h.value]))
      const callTool = async (name, args) => {
        const res = await fetch(mcp.url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e6), method: 'tools/call', params: { name, arguments: args } }),
        })
        return { status: res.status, text: await res.text() }
      }
      const r1 = await callTool('folio_note_read', { path: mcpPath })
      const r2 = await callTool('folio_propose_note_edit', { path: mcpPath, newText: 'proposed content\\n' })
      log({ event: 'mcp', read: r1, propose: r2 })
    }
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'agent_message', messageId: agentMessageId, content: [{ type: 'text', text: 'OK' }] },
    })
    await client.notify(methods.client.session.update, {
      sessionId: params.sessionId,
      update: { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' },
    })
    return { messageId: userMessageId, stopReason: 'end_turn' }
  })
  .onRequest(methods.agent.session.close, () => ({}))
  .onRequest(methods.agent.session.delete, ({ params }) => {
    log({ event: 'session/delete', sessionId: params.sessionId })
    if (deleteCap === 'fail') throw RequestError.internalError(undefined, 'delete failed on backend')
    sessions.delete(params.sessionId)
    return {}
  })

const stream = ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin))
app.connect(stream).closed.then(() => process.exit(0), () => process.exit(1))
`
  await writeFile(scriptPath, source, 'utf8')
  return scriptPath
}

describe('ACP v2 blocker fixes', () => {
  const dirs: string[] = []
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  })

  async function makeDir(prefix: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  it('allows folio_note_read and folio_propose_note_edit in default MCP scope, blocks when denied, and leaves note untouched', async () => {
    expect(DEFAULT_TOOL_POLICY['folio_note_read']).toBe('allow')
    expect(DEFAULT_TOOL_POLICY['folio_propose_note_edit']).toBe('allow')

    const dir = await makeDir('folio-v2-mcp-')
    await writeFile(join(dir, 'notes.md'), 'original note\n', 'utf8')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')
    const logFile = join(dir, 'agent.log')

    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: { FAKE_V2_MCP_CALL: 'notes.md', FAKE_V2_LOG: logFile },
        },
      },
      {
        userSettingsFile: join(dir, '.user.yml'),
        workspacesFile: join(dir, '.workspaces.json'),
        workspaceStateDir: join(dir, '.ws-state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        await client.waitForBackend('running')

        // Session 1: default policy allows folio_note_read + folio_propose_note_edit without writing disk.
        const s1 = await client.call('session/new', {})
        await client.call('session/prompt', { sessionId: s1.sessionId, prompt: [{ type: 'text', text: 'check mcp' }] })
        expect(await readFile(join(dir, 'notes.md'), 'utf8')).toBe('original note\n')

        const proposals = await client.call('review/list', { sessionId: s1.sessionId })
        expect(proposals.proposals.length).toBe(1)
        expect(proposals.proposals[0]?.path).toBe('notes.md')
        expect(proposals.proposals[0]?.status).toBe('pending')

        // Session 2: explicit deny blocks both tools.
        await client.call('settings/set', {
          scope: 'user',
          patch: { toolPolicy: { folio_note_read: 'deny', folio_propose_note_edit: 'deny' } },
        })
        const s2 = await client.call('session/new', {})
        await client.call('session/prompt', { sessionId: s2.sessionId, prompt: [{ type: 'text', text: 'check deny' }] })
        expect(await readFile(join(dir, 'notes.md'), 'utf8')).toBe('original note\n')

        const logLines = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
        const mcpEvents = logLines.filter(e => e['event'] === 'mcp')
        expect(mcpEvents).toHaveLength(2)
        expect(JSON.stringify(mcpEvents[0]?.['read'])).toContain('original note')
        expect(JSON.stringify(mcpEvents[0]?.['propose'])).toContain('pending')
        expect(JSON.stringify(mcpEvents[1]?.['read'])).toMatch(/unauthorized|not permitted/i)
        expect(JSON.stringify(mcpEvents[1]?.['propose'])).toMatch(/unauthorized|not permitted/i)
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }
  }, 20_000)

  it('persists driverRoles, records sessionModels, and auto-applies default model on second session/new', async () => {
    const dir = await makeDir('folio-v2-role-')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')
    const logFile = join(dir, 'agent.log')

    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: { command: process.execPath, args: [agent], env: { FAKE_V2_LOG: logFile } },
      },
      {
        userSettingsFile: join(dir, '.user.yml'),
        workspacesFile: join(dir, '.workspaces.json'),
        workspaceStateDir: join(dir, '.ws-state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        await client.waitForBackend('running')

        // Once the backend is running, isolated tool-free background tasks are available without a pre-probe gate.
        const initialStatus = await client.call('backend/status', {})
        expect(initialStatus.singleTurnNoToolsVerified).toBe(true)
        expect(initialStatus.learningTaskKinds).toEqual(['summarize', 'context-pack', 'note', 'subtitle-correction'])
        expect(initialStatus.taskAvailability?.['summarize']?.available).toBe(true)

        const s1 = await client.call('session/new', {})
        expect(s1.sessionId).toBe('fv2-1')

        const models = await client.call('ai/session_models', {})
        expect(models.source).toBe('session')
        expect(models.models.map(m => m.value)).toEqual(['model-a', 'model-b'])
        expect(models.currentModel).toBe('model-a')

        await client.call('settings/set', {
          scope: 'user',
          patch: { driverRoles: { custom: { agent: 'model-b' } } },
        })

        const s2 = await client.call('session/new', {})
        const modelOpt = s2.configOptions.find(o => o.category === 'model') as { currentValue?: string } | undefined
        expect(modelOpt?.currentValue).toBe('model-b')

        const updatedModels = await client.call('ai/session_models', {})
        expect(updatedModels.currentModel).toBe('model-b')
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }
  }, 20_000)

  it('applies model first then refreshed reasoningEffort in IsolatedAcpV2LearningRunner, and enforces strict error on invalid model', async () => {
    const dir = await makeDir('folio-v2-runner-')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')
    const logFile = join(dir, 'runner.log')

    const backend = new AiBackend({
      command: process.execPath,
      args: [agent],
      cwd: dir,
      driverId: 'custom',
      protocolVersion: 2,
      hooks: {
        sessionUpdate: () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        completeDelta: () => undefined,
        taskProgress: () => undefined,
        messageAbandoned: () => undefined,
      },
    })
    await backend.start()
    try {
      const runner = new IsolatedAcpV2LearningRunner({
        backend,
        resolveLaunch: async () => ({
          driverId: 'custom',
          launch: {
            driverId: 'custom',
            command: process.execPath,
            args: [agent],
            env: { FAKE_V2_LOG: logFile },
            preferredProtocol: 2,
            strictV2: true,
          },
        }),
      })
      const ac = new AbortController()
      const res = await runner.runPrompt(
        {
          purpose: 'task',
          systemPrompt: 'say ok',
          content: [{ type: 'text', text: 'hi' }],
          model: 'model-b',
          reasoningEffort: 'high',
          disableTools: true,
        },
        ac.signal,
      )
      expect(res.text).toBe('OK')

      const events = (await readFile(logFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
      expect(events[0]?.['mcpCount']).toBe(0)
      expect(events[1]).toMatchObject({ event: 'set_config_option', configId: 'model', value: 'model-b' })
      expect(events[2]).toMatchObject({ event: 'set_config_option', configId: 'thought_level', value: 'high' })
      expect(events[3]).toMatchObject({ event: 'prompt', model: 'model-b', effort: 'high' })

      await expect(
        runner.runPrompt(
          {
            purpose: 'task',
            systemPrompt: 'bad model',
            content: [{ type: 'text', text: 'hi' }],
            model: 'nonexistent-model',
            disableTools: true,
          },
          ac.signal,
        ),
      ).rejects.toThrow(TaskError)
    } finally {
      await backend.stop()
    }
  }, 20_000)

  it('verifies tool-free execution honestly: passes clean agent, fails on tool_call, permission prompt, or -32000 auth error', async () => {
    const dir = await makeDir('folio-v2-verify-')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')

    const makeBackend = () =>
      new AiBackend({
        command: process.execPath,
        args: [agent],
        cwd: dir,
        driverId: 'custom',
        protocolVersion: 2,
        hooks: {
          sessionUpdate: () => undefined,
          requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
          completeDelta: () => undefined,
          taskProgress: () => undefined,
          messageAbandoned: () => undefined,
        },
      })

    const backend = makeBackend()
    await backend.start()
    try {
      const makeRunner = (mode: string) =>
        new IsolatedAcpV2LearningRunner({
          backend,
          turnTimeoutMs: 5000,
          resolveLaunch: async () => ({
            driverId: 'custom',
            launch: {
              driverId: 'custom',
              command: process.execPath,
              args: [agent],
              env: { FAKE_V2_MODE: mode },
              preferredProtocol: 2,
              strictV2: true,
            },
          }),
        })

      // 1. Clean tool-free agent is ready while backend is running and passes explicit probe
      const clean = makeRunner('clean')
      expect(clean.singleTurnNoToolsVerified).toBe(true)
      const okRes = await clean.verifySingleTurnNoTools()
      expect(okRes.verified).toBe(true)
      expect(clean.singleTurnNoToolsVerified).toBe(true)

      const service = new LearningService({ getRunner: () => clean })
      expect(service.availableTaskKinds()).toEqual(['summarize', 'context-pack', 'note', 'subtitle-correction'])
      expect(service.taskAvailability()['chunk-understanding']?.available).toBe(false)

      // 2. tool_call fails closed
      const toolRunner = makeRunner('emit-tool')
      const toolRes = await toolRunner.verifySingleTurnNoTools()
      expect(toolRes.verified).toBe(false)
      expect(toolRunner.singleTurnNoToolsVerified).toBe(false)
      expect(toolRes.reason).toMatch(/工具|权限/)

      // 3. permission prompt fails closed
      const permLog = join(dir, 'perm.log')
      const permRunner = new IsolatedAcpV2LearningRunner({
        backend,
        turnTimeoutMs: 5000,
        resolveLaunch: async () => ({
          driverId: 'custom',
          launch: {
            driverId: 'custom',
            command: process.execPath,
            args: [agent],
            env: { FAKE_V2_MODE: 'ask-permission', FAKE_V2_LOG: permLog },
            preferredProtocol: 2,
            strictV2: true,
          },
        }),
      })
      const permRes = await permRunner.verifySingleTurnNoTools()
      const permLogText = await readFile(permLog, 'utf8').catch(() => '(no log)')
      expect(permRes.verified, `permRes=${JSON.stringify(permRes)} log=${permLogText}`).toBe(false)
      expect(permRunner.singleTurnNoToolsVerified).toBe(false)

      // 4. -32000 auth error fails honestly with login hint
      const authRunner = makeRunner('auth-fail')
      const authRes = await authRunner.verifySingleTurnNoTools()
      expect(authRes.verified).toBe(false)
      expect(authRes.reason).toMatch(/登录/)
    } finally {
      await backend.stop()
    }
  }, 20_000)

  it('builds bwrap task launch with zero workspace mount and chat launch with read-only workspace after writable dirs', async () => {
    const dir = await makeDir('folio-v2-bwrap-')
    await mkdir(join(dir, 'ws'), { recursive: true })
    await mkdir(join(dir, 'home'), { recursive: true })

    const taskPlan = buildBwrapLaunch({
      command: process.execPath,
      args: ['task.js'],
      writableHomeDir: join(dir, 'home'),
      env: { HOME: join(dir, 'home'), PATH: '/usr/bin' },
      cwd: dir,
    })
    expect(taskPlan.isolated).toBe(true)
    expect(taskPlan.args.join(' ')).not.toContain(join(dir, 'ws'))

    const chatPlan = buildBwrapLaunch({
      command: process.execPath,
      args: ['chat.js'],
      workspaceRoot: join(dir, 'ws'),
      writableHomeDir: join(dir, 'home'),
      env: { HOME: join(dir, 'home'), PATH: '/usr/bin' },
      cwd: join(dir, 'ws'),
    })
    const bindIdx = chatPlan.args.indexOf('--bind')
    const roWsIdx = chatPlan.args.findIndex((a, i) => a === '--ro-bind' && chatPlan.args[i + 1] === join(dir, 'ws'))
    expect(bindIdx).toBeGreaterThan(-1)
    expect(roWsIdx).toBeGreaterThan(bindIdx)
  })

  it('pre-sets an explicit session title before the first prompt when session.title is advertised (and treats errors as non-fatal)', async () => {
    const dir = await makeDir('folio-v2-title-')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')
    const chatLog = join(dir, 'chat.log')
    const failLog = join(dir, 'fail.log')
    const taskLog = join(dir, 'task.log')

    // 1. Chat adapter: no set_title on session/new; set_title runs once before the first prompt only.
    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: { FAKE_V2_TITLE_CAP: 'ok', FAKE_V2_LOG: chatLog },
        },
      },
      {
        userSettingsFile: join(dir, '.user.yml'),
        workspacesFile: join(dir, '.workspaces.json'),
        workspaceStateDir: join(dir, '.ws-state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        await client.waitForBackend('running')

        // Blank session that is never prompted must not call session/set_title.
        await client.call('session/new', {})
        // Prompted session calls session/set_title once before turn 1, never on turn 2.
        const s2 = await client.call('session/new', {})
        await client.call('session/prompt', { sessionId: s2.sessionId, prompt: [{ type: 'text', text: '  Explain   matrix\nrank  ' }] })
        await client.call('session/prompt', { sessionId: s2.sessionId, prompt: [{ type: 'text', text: 'Follow up question' }] })
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }

    const chatEvents = (await readFile(chatLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(chatEvents.map(e => `${e['event']}:${e['sessionId']}`)).toEqual([
      'session/new:fv2-1',
      'session/new:fv2-2',
      'session/set_title:fv2-2',
      'prompt:fv2-2',
      'prompt:fv2-2',
    ])
    expect(chatEvents[2]?.['title']).toBe('Explain matrix rank')

    // 2. Non-fatal when session/set_title fails: prompt still succeeds.
    const failServer = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: { FAKE_V2_TITLE_CAP: 'fail', FAKE_V2_LOG: failLog },
        },
      },
      {
        userSettingsFile: join(dir, '.user2.yml'),
        workspacesFile: join(dir, '.workspaces2.json'),
        workspaceStateDir: join(dir, '.ws-state2'),
      },
    )
    const failRunning = await failServer.start()
    try {
      const cookie = await openBrowserSession(failRunning)
      const client = await TestClient.connect(failRunning, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        await client.waitForBackend('running')
        const s = await client.call('session/new', {})
        const res = await client.call('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'still works' }] })
        expect(res.stopReason).toBe('end_turn')
      } finally {
        await client.close()
      }
    } finally {
      await failServer.stop()
    }

    // 3. IsolatedAcpV2LearningRunner also sets an explicit title before prompt.
    const backend = new AiBackend({
      command: process.execPath,
      args: [agent],
      cwd: dir,
      driverId: 'custom',
      protocolVersion: 2,
      hooks: {
        sessionUpdate: () => undefined,
        requestPermission: async () => ({ outcome: { outcome: 'cancelled' } }),
        completeDelta: () => undefined,
        taskProgress: () => undefined,
        messageAbandoned: () => undefined,
      },
    })
    await backend.start()
    try {
      const runner = new IsolatedAcpV2LearningRunner({
        backend,
        resolveLaunch: async () => ({
          driverId: 'custom',
          launch: {
            driverId: 'custom',
            command: process.execPath,
            args: [agent],
            env: { FAKE_V2_TITLE_CAP: 'ok', FAKE_V2_LOG: taskLog },
            preferredProtocol: 2,
            strictV2: true,
          },
        }),
      })
      const ac = new AbortController()
      const res = await runner.runPrompt(
        {
          purpose: 'completion',
          systemPrompt: 'complete',
          content: [{ type: 'text', text: 'hello' }],
          model: 'model-b',
          disableTools: true,
        },
        ac.signal,
      )
      expect(res.text).toBe('OK')
    } finally {
      await backend.stop()
    }

    const taskEvents = (await readFile(taskLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
    expect(taskEvents.map(e => e['event'])).toEqual([
      'session/new',
      'set_config_option',
      'session/set_title',
      'prompt',
    ])
    expect(taskEvents[2]?.['title']).toBe('Folio completion')
  }, 25_000)

  it('deletes backend session on op:delete when session.delete is advertised, aborts on backend failure, and keeps forgetLocal local-only', async () => {
    const dir = await makeDir('folio-v2-delete-')
    const agent = await writeFakeV2Agent(dir, 'agent.mjs')
    const okLog = join(dir, 'ok.log')
    const failLog = join(dir, 'fail.log')

    // 1. Agent advertising session.delete: delete calls session/delete, forgetLocal does not, stale revision does not.
    const server = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: { FAKE_V2_DELETE_CAP: 'ok', FAKE_V2_LOG: okLog },
        },
      },
      {
        userSettingsFile: join(dir, 'cfg-ok', 'user.yml'),
        workspacesFile: join(dir, 'cfg-ok', 'workspaces.json'),
        workspaceStateDir: join(dir, 'cfg-ok', 'ws-state'),
      },
    )
    const running = await server.start()
    try {
      const cookie = await openBrowserSession(running)
      const client = await TestClient.connect(running, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        const status = await client.waitForBackend('running')
        expect(status.features.acpRaw?.deleteSession).toBe(true)
        const stamp = client.stamp

        // Create 3 conversations: c1 (activated -> will delete), c2 (activated -> will forgetLocal), c3 (never activated -> local-only delete)
        const c1 = (await client.call('conversation/create', { ...stamp, title: 'To delete', requestId: 'c1' })).conversation
        const act1 = await client.call('conversation/activate', {
          ...stamp,
          conversationId: c1.id,
          requestId: 'a1',
          seq: 1,
          visible: true,
          replay: false,
        })
        expect(act1.state).toBe('ready')
        const c1SessionId = act1.state === 'ready' ? act1.sessionId : ''

        const c2 = (await client.call('conversation/create', { ...stamp, title: 'To forget', requestId: 'c2' })).conversation
        const act2 = await client.call('conversation/activate', {
          ...stamp,
          conversationId: c2.id,
          requestId: 'a2',
          seq: 2,
          visible: true,
          replay: false,
        })
        expect(act2.state).toBe('ready')

        const c3 = (await client.call('conversation/create', { ...stamp, title: 'Local only', requestId: 'c3' })).conversation

        let listed = await client.call('conversation/list', { ...stamp, requestId: 'l1', q: '', limit: 50 })
        expect(listed.rows).toHaveLength(3)

        // Stale baseRevision MUST fail BEFORE calling session/delete.
        const staleRes = await client.request('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c1.id,
            baseRevision: Math.max(0, listed.revision - 1),
            requestId: 'd-stale',
            op: 'delete',
          },
        })
        expect(staleRes.ok).toBe(false)

        // Delete c1 (with backend session).
        await client.call('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c1.id,
            baseRevision: listed.revision,
            requestId: 'd-c1',
            op: 'delete',
          },
        })

        // Remove c2 from list only (forgetLocal).
        listed = await client.call('conversation/list', { ...stamp, requestId: 'l2', q: '', limit: 50 })
        expect(listed.rows.map(r => r.conversation.id)).not.toContain(c1.id)
        await client.call('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c2.id,
            baseRevision: listed.revision,
            requestId: 'f-c2',
            op: 'forgetLocal',
          },
        })

        // Delete c3 (no backend session yet).
        listed = await client.call('conversation/list', { ...stamp, requestId: 'l3', q: '', limit: 50 })
        await client.call('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c3.id,
            baseRevision: listed.revision,
            requestId: 'd-c3',
            op: 'delete',
          },
        })

        listed = await client.call('conversation/list', { ...stamp, requestId: 'l4', q: '', limit: 50 })
        expect(listed.rows).toHaveLength(0)

        const events = (await readFile(okLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>)
        const deletes = events.filter(e => e['event'] === 'session/delete')
        expect(deletes).toEqual([{ event: 'session/delete', sessionId: c1SessionId }])
      } finally {
        await client.close()
      }
    } finally {
      await server.stop()
    }

    // 2. Backend failure on session/delete MUST abort without silently removing Folio record.
    const failServer = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: {
          command: process.execPath,
          args: [agent],
          env: { FAKE_V2_DELETE_CAP: 'fail', FAKE_V2_LOG: failLog },
        },
      },
      {
        userSettingsFile: join(dir, 'cfg-fail', 'user.yml'),
        workspacesFile: join(dir, 'cfg-fail', 'workspaces.json'),
        workspaceStateDir: join(dir, 'cfg-fail', 'ws-state'),
      },
    )
    const failRunning = await failServer.start()
    try {
      const cookie = await openBrowserSession(failRunning)
      const client = await TestClient.connect(failRunning, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        await client.waitForBackend('running')
        const stamp = client.stamp

        const c = (await client.call('conversation/create', { ...stamp, title: 'Keep on fail', requestId: 'cf1' })).conversation
        await client.call('conversation/activate', {
          ...stamp,
          conversationId: c.id,
          requestId: 'af1',
          seq: 1,
          visible: true,
          replay: false,
        })
        const listed = await client.call('conversation/list', { ...stamp, requestId: 'lf1', q: '', limit: 50 })

        const res = await client.request('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c.id,
            baseRevision: listed.revision,
            requestId: 'df1',
            op: 'delete',
          },
        })
        expect(res.ok).toBe(false)

        const after = await client.call('conversation/list', { ...stamp, requestId: 'lf2', q: '', limit: 50 })
        expect(after.rows.map(r => r.conversation.id)).toContain(c.id)
      } finally {
        await client.close()
      }
    } finally {
      await failServer.stop()
    }

    // 3. Agent NOT advertising session.delete exposes deleteSession: false and rejects op:delete.
    const noDelServer = await createWorkbenchServer(
      {
        workspaceRoot: dir,
        port: 0,
        driverId: 'custom',
        backend: { command: process.execPath, args: [agent] },
      },
      {
        userSettingsFile: join(dir, 'cfg-nd', 'user.yml'),
        workspacesFile: join(dir, 'cfg-nd', 'workspaces.json'),
        workspaceStateDir: join(dir, 'cfg-nd', 'ws-state'),
      },
    )
    const noDelRunning = await noDelServer.start()
    try {
      const cookie = await openBrowserSession(noDelRunning)
      const client = await TestClient.connect(noDelRunning, { cookie })
      try {
        await client.waitFor(m => m.type === 'hello')
        const status = await client.waitForBackend('running')
        expect(status.features.acpRaw?.deleteSession).toBe(false)
        const stamp = client.stamp

        const c = (await client.call('conversation/create', { ...stamp, title: 'No delete cap', requestId: 'cnd1' })).conversation
        await client.call('conversation/activate', {
          ...stamp,
          conversationId: c.id,
          requestId: 'and1',
          seq: 1,
          visible: true,
          replay: false,
        })
        const listed = await client.call('conversation/list', { ...stamp, requestId: 'lnd1', q: '', limit: 50 })

        const res = await client.request('conversation/update', {
          ...stamp,
          edit: {
            conversationId: c.id,
            baseRevision: listed.revision,
            requestId: 'dnd1',
            op: 'delete',
          },
        })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('unsupported')

        const after = await client.call('conversation/list', { ...stamp, requestId: 'lnd2', q: '', limit: 50 })
        expect(after.rows.map(r => r.conversation.id)).toContain(c.id)
      } finally {
        await client.close()
      }
    } finally {
      await noDelServer.stop()
    }
  }, 30_000)
})
