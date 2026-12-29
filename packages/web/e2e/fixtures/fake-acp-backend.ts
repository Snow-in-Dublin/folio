/**
 * Test-only offline ACP v2 fake backend over stdio (JSON-RPC 2.0 NDJSON).
 * Used exclusively by Playwright E2E tests via `--backend-command`; never bundled in releases.
 */
import { randomUUID } from 'node:crypto'
import { access, appendFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id?: number | string
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

interface SessionRecord {
  readonly id: string
  readonly cwd: string
  /** Folio's own MCP server, as handed over in `session/new`. */
  readonly mcp: McpHttpServer | undefined
  preset: string
  model: string
  reasoningEffort: string
  turns: number
  cancelled: boolean
  lastStopReason: 'end_turn' | 'cancelled'
  history: Array<{
    userMessageId: string
    userText: string
    userImages: Array<{ type: 'image'; data: string; mimeType: string }>
    agentMessageId: string
    agentText: string
  }>
}

interface McpHttpServer {
  type?: string
  url: string
  headers?: Array<{ name: string; value: string }>
}

const argv = new Set(process.argv.slice(2))
const APPLY_EDITS = argv.has('--apply-edits')
const EMPTY_MODELS = argv.has('--empty-models')
const WORKBENCH = !argv.has('--no-workbench')
const IMAGE_INPUT = !argv.has('--no-image')

const DEMO_VIDEO_ID = 'demo'
const DEMO_BOOK_ID = 'demo-book'

const CHAT_PRESETS = [
  {
    id: 'tutor',
    kind: 'chat' as const,
    name: 'Tutor',
    description: 'Patient tutor that cites the material',
    content: '---\nkind: chat\nname: Tutor\n---\n## 系统提示\nYou are a patient tutor. Cite the material with folio:// anchors.\n',
  },
  {
    id: 'concise',
    kind: 'chat' as const,
    name: 'Concise',
    description: 'Short answers',
    content: '---\nkind: chat\nname: Concise\n---\n## 系统提示\nAnswer in two sentences.\n',
  },
]

const ALL_PRESETS = [
  ...CHAT_PRESETS,
  {
    id: 'course-notes',
    kind: 'completion' as const,
    name: '课程笔记仿写',
    description: 'Continue notes in the style of the samples',
    content: '---\nkind: completion\nname: 课程笔记仿写\nmodel: completion\ntrigger: auto\nmaxTokens: 96\n---\n## 系统提示\n你是一个笔记续写引擎。\n',
  },
  {
    id: 'video-default',
    kind: 'preprocess' as const,
    name: '视频默认',
    description: 'Default video preprocessing',
    content: '---\nkind: preprocess\nname: 视频默认\nmaxTokens: 1024\n---\n## 系统提示\nSummarize each chunk.\n',
  },
  {
    id: 'lecture',
    kind: 'note' as const,
    name: '课堂笔记',
    description: 'Lecture note template',
    content: '---\nkind: note\nname: 课堂笔记\n---\n## 系统提示\nWrite lecture notes.\n',
  },
]

const MODEL_FIXTURES = [
  { id: 'mock-large', name: 'Mock Large', provider: 'mock', capabilities: { image: true, reasoning: true, tools: true }, contextWindow: 128000 },
  { id: 'mock-small', name: 'Mock Small', provider: 'mock', capabilities: { image: false, reasoning: false, tools: true }, contextWindow: 32000 },
]

let roles: Record<string, string> = {
  agent: 'mock-large',
  completion: 'mock-small',
  vision: 'mock-large',
  summary: 'mock-large',
  asr: 'mock-small',
  ocr: 'mock-small',
}

const sessions = new Map<string, SessionRecord>()
const pendingClientRequests = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()
let nextServerRequestId = 1
let messageCounter = 0

function sendMessage(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
}

function sendResult(id: number | string, result: unknown): void {
  sendMessage({ id, result })
}

function sendError(id: number | string, code: number, message: string, data?: unknown): void {
  sendMessage({ id, error: data === undefined ? { code, message } : { code, message, data } })
}

function sendNotification(method: string, params: Record<string, unknown>): void {
  sendMessage({ method, params })
}

function sendClientRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
  const id = nextServerRequestId++
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject })
    sendMessage({ id, method, params })
  })
}

function emitUpdate(sessionId: string, update: Record<string, unknown>): void {
  sendNotification('session/update', { sessionId, update })
}

function configOptionsOf(session: SessionRecord): Array<Record<string, unknown>> {
  const options: Array<Record<string, unknown>> = [
    {
      configId: 'preset',
      name: 'Preset',
      category: '_preset',
      type: 'select',
      currentValue: session.preset,
      options: CHAT_PRESETS.map(p => ({ value: p.id, name: p.name, description: p.description })),
    },
  ]
  if (!EMPTY_MODELS) {
    options.push({
      configId: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: session.model,
      options: MODEL_FIXTURES.map(m => ({ value: m.id, name: m.name })),
    })
  }
  options.push({
    configId: 'reasoning_effort',
    name: '思考强度',
    category: 'thought_level',
    type: 'select',
    currentValue: session.reasoningEffort,
    options: ['auto', 'off', 'low', 'medium', 'high'].map(value => ({ value, name: value })),
  })
  return options
}

function extractPromptText(prompt: unknown): string {
  if (!Array.isArray(prompt)) return ''
  const parts: string[] = []
  for (const block of prompt) {
    if (block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'text') {
      const text = (block as { text?: unknown }).text
      if (typeof text === 'string') parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

function extractPromptImages(prompt: unknown): Array<{ type: 'image'; data: string; mimeType: string }> {
  if (!Array.isArray(prompt)) return []
  const images: Array<{ type: 'image'; data: string; mimeType: string }> = []
  for (const block of prompt) {
    if (block === null || typeof block !== 'object') continue
    const rec = block as { type?: unknown; data?: unknown; mimeType?: unknown }
    if (rec.type === 'image' && typeof rec.data === 'string' && typeof rec.mimeType === 'string') {
      images.push({ type: 'image', data: rec.data, mimeType: rec.mimeType })
    }
  }
  return images
}

/** Calls one of Folio's MCP tools the way a real agent does and returns the text of the result. */
async function callFolioTool(session: SessionRecord, name: string, args: Record<string, unknown>): Promise<string> {
  if (session.mcp === undefined) throw new Error('session/new carried no MCP server')
  const response = await fetch(session.mcp.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...Object.fromEntries((session.mcp.headers ?? []).map(h => [h.name, h.value])),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const body = await response.text()
  const json = body.startsWith('{') ? body : body.split('\n').find(line => line.startsWith('data:'))?.slice('data:'.length)
  if (json === undefined) throw new Error(`${name}: HTTP ${response.status} ${body.slice(0, 200)}`)
  const message = JSON.parse(json) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message: string } }
  const text = message.result?.content?.map(c => c.text ?? '').join('') ?? message.error?.message ?? ''
  if (message.error !== undefined || message.result?.isError === true) throw new Error(`${name}: ${text}`)
  return text
}

function includesAny(text: string, words: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return words.some(w => lower.includes(w))
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function runTurn(
  session: SessionRecord,
  userMessageId: string,
  userText: string,
  userImages: Array<{ type: 'image'; data: string; mimeType: string }> = [],
): Promise<void> {
  const turn = ++session.turns
  const agentMessageId = `${session.id}-msg-${++messageCounter}`
  const presetName = CHAT_PRESETS.find(p => p.id === session.preset)?.name ?? session.preset
  const modelName = MODEL_FIXTURES.find(m => m.id === session.model)?.name ?? session.model

  emitUpdate(session.id, { sessionUpdate: 'state_update', state: 'running' })
  const userContent: Array<Record<string, unknown>> = []
  if (userText !== '') userContent.push({ type: 'text', text: userText })
  for (const img of userImages) userContent.push(img)
  emitUpdate(session.id, {
    sessionUpdate: 'user_message',
    messageId: userMessageId,
    content: userContent,
  })

  if (WORKBENCH && includesAny(userText, ['retry', '重试'])) {
    const abandoned = `${session.id}-msg-${++messageCounter}`
    emitUpdate(session.id, {
      sessionUpdate: 'agent_message_chunk',
      messageId: abandoned,
      content: { type: 'text', text: 'Let me think about this, the answer is' },
    })
    sendNotification('_folio/message/abandoned', {
      sessionId: session.id,
      messageId: abandoned,
      reason: 'retry',
    })
  }

  const head = `[${presetName} · ${modelName}] Searching workspace for "${userText.slice(0, 60)}". `
  const formula = includesAny(userText, ['formula', '公式']) ? '\n\nEnergy is $E = mc^2$.\n\n$$\n\\int_0^1 x^2 dx = \\frac{1}{3}\n$$\n' : ''
  const diagram = includesAny(userText, ['mermaid', '流程图'])
    ? '\n\n```mermaid title="Agent 流程图"\nflowchart LR\n  Input[输入问题] --> Model[分析推导]\n  Model --> Answer[输出结论]\n```\n'
    : ''
  let opening = ''
  if (userImages.length > 0) {
    opening += `Received ${userImages.length} image(s): ${userImages.map(i => i.mimeType).join(', ')}. `
  }
  if (includesAny(userText, ['where am i'])) {
    const reader = JSON.parse(await callFolioTool(session, 'folio_reader_state', {}).then(text => (text.startsWith('{') ? text : '{}'))) as { file?: string }
    opening += reader.file ? `You have ${reader.file} open. ` : 'No file is open. '
  }
  const tail = `${opening}Mock answer: The key step is at [12:30](folio://m/${DEMO_VIDEO_ID}?t=750), and the definition is on [第 42 页](folio://m/${DEMO_BOOK_ID}?page=42).${formula}${diagram}`

  emitUpdate(session.id, {
    sessionUpdate: 'agent_message_chunk',
    messageId: agentMessageId,
    content: { type: 'text', text: head },
  })
  await sleep(5)

  // Read-only tool call
  const searchId = `call-${session.id}-${turn}-search`
  emitUpdate(session.id, {
    sessionUpdate: 'tool_call_update',
    toolCallId: searchId,
    name: 'search',
    title: 'Search materials',
    kind: 'search',
    status: 'in_progress',
    rawInput: { query: userText.slice(0, 60) },
  })
  await sleep(5)
  emitUpdate(session.id, {
    sessionUpdate: 'tool_call_update',
    toolCallId: searchId,
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: '2 matches' } }],
    rawOutput: { matches: 2 },
  })

  // A slow answer runs until it is cancelled, so tests can act on it however slow the machine is.
  if (includesAny(userText, ['slow', '慢'])) while (!session.cancelled) await sleep(10)

  if (!session.cancelled && includesAny(userText, ['propose', '提议'])) {
    const current = await readFile(join(session.cwd, 'mock-note.md'), 'utf8')
    await callFolioTool(session, 'folio_propose_note_edit', { path: 'mock-note.md', newText: `${current}\nProposed line.\n` })
  } else if (!session.cancelled && includesAny(userText, ['edit', 'modify', '修改'])) {
    await proposeEdit(session, turn)
  }

  if (!session.cancelled) {
    emitUpdate(session.id, {
      sessionUpdate: 'agent_message_chunk',
      messageId: agentMessageId,
      content: { type: 'text', text: tail },
    })
    emitUpdate(session.id, {
      sessionUpdate: 'agent_message',
      messageId: agentMessageId,
      _meta: { preset: session.preset },
    })
  }

  const stopReason: 'end_turn' | 'cancelled' = session.cancelled ? 'cancelled' : 'end_turn'
  session.lastStopReason = stopReason
  session.history.push({
    userMessageId,
    userText,
    userImages,
    agentMessageId,
    agentText: head + tail,
  })
  emitUpdate(session.id, { sessionUpdate: 'state_update', state: 'idle', stopReason })
}

/** Same shape as codex-acp: structured changes plus a Git patch with absolute paths and one hunk. */
function codexDiff(path: string, oldText: string | null, newText: string): Record<string, unknown> {
  const before = oldText === null ? [] : oldText.split('\n').slice(0, -1)
  const after = newText.split('\n').slice(0, -1)
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let end = 0
  while (end < before.length - start && end < after.length - start && before.at(-1 - end) === after.at(-1 - end)) end++
  const line = (sign: string) => (text: string) => `${sign}${text}`
  const text = [
    `diff --git ${path} ${path}`,
    ...(oldText === null ? ['new file mode 100644', '--- /dev/null'] : [`--- ${path}`]),
    `+++ ${path}`,
    `@@ -${before.length === 0 ? 0 : 1},${before.length} +1,${after.length} @@`,
    ...before.slice(0, start).map(line(' ')),
    ...before.slice(start, before.length - end).map(line('-')),
    ...after.slice(start, after.length - end).map(line('+')),
    ...before.slice(before.length - end).map(line(' ')),
    '',
  ].join('\n')
  return {
    type: 'diff',
    changes: [{ operation: oldText === null ? 'add' : 'modify', path }],
    patch: { format: 'git_patch', text },
    _meta: { kind: oldText === null ? 'add' : 'update' },
  }
}

async function proposeEdit(session: SessionRecord, turn: number): Promise<void> {
  const filePath = join(session.cwd, 'mock-note.md')
  const newText = '# Mock note\n\nNew line from the mock backend.\n'
  let oldText: string | null = '# Mock note\n\nOld line.\n'
  if (APPLY_EDITS) {
    oldText = await readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
  }
  const toolCallId = `call-${session.id}-${turn}-edit`
  const diff = codexDiff(filePath, oldText, newText)
  const toolCall = {
    toolCallId,
    name: 'edit',
    title: 'Edit mock-note.md',
    kind: 'edit',
    status: 'pending',
    content: [diff],
    locations: [{ path: filePath }],
    rawInput: { file_path: filePath },
  }

  emitUpdate(session.id, { sessionUpdate: 'tool_call_update', ...toolCall })
  emitUpdate(session.id, { sessionUpdate: 'state_update', state: 'requires_action' })

  let allowed = false
  try {
    const response = (await sendClientRequest('session/request_permission', {
      sessionId: session.id,
      title: 'Edit mock-note.md',
      subject: { type: 'tool_call', toolCall },
      options: [
        { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ],
    })) as { outcome?: { outcome?: string; optionId?: string } }
    allowed = response?.outcome?.outcome === 'selected' && response.outcome.optionId === 'allow_once'
  } catch {
    allowed = false
  }

  emitUpdate(session.id, { sessionUpdate: 'state_update', state: 'running' })
  if (allowed && APPLY_EDITS) {
    const latest = await readFile(filePath, 'utf8').catch(() => null)
    if (latest === oldText) {
      await writeFile(filePath, newText, 'utf8')
    } else {
      // A patch made for older content does not apply; ask for a fresh review instead.
      allowed = false
      emitUpdate(session.id, {
        sessionUpdate: 'notice',
        severity: 'warning',
        title: '目标文件已变化',
        description: '没有写入，请重新审批',
        _meta: { folio: { staleApproval: 'mock-note.md' } },
      })
    }
  }
  emitUpdate(session.id, {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: allowed ? 'completed' : 'failed',
  })
}

async function handleRequest(id: number | string, method: string, params: Record<string, unknown>): Promise<void> {
  switch (method) {
    case 'initialize': {
      sendResult(id, {
        protocolVersion: 2,
        info: {
          name: 'folio-e2e-fake-backend',
          title: 'Folio E2E Fake Backend',
          version: '0.0.0',
        },
        capabilities: {
          session: {
            prompt: { ...(IMAGE_INPUT ? { image: {} } : {}), embeddedContext: {} },
            mcp: { http: {} },
          },
          ...(WORKBENCH
            ? {
                _meta: {
                  folio: {
                    version: 'v0',
                    complete: true,
                    tasks: ['chunk-understanding', 'summarize', 'subtitle-correction', 'context-pack', 'note'],
                    transcribe: true,
                    ocr: true,
                    presets: true,
                    models: true,
                    roles: true,
                    toolPolicy: true,
                  },
                },
              }
            : {}),
        },
      })
      return
    }

    case 'session/new': {
      const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : process.cwd()
      const sessionId = `e2e-${randomUUID().slice(0, 8)}`
      const session: SessionRecord = {
        id: sessionId,
        cwd,
        mcp: (Array.isArray(params['mcpServers']) ? (params['mcpServers'] as McpHttpServer[]) : []).find(s => s.type === 'http'),
        preset: 'tutor',
        model: MODEL_FIXTURES[0]!.id,
        reasoningEffort: 'auto',
        turns: 0,
        cancelled: false,
        lastStopReason: 'end_turn',
        history: [],
      }
      sessions.set(sessionId, session)
      sendResult(id, { sessionId, configOptions: configOptionsOf(session) })
      return
    }

    case 'session/list': {
      const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : undefined
      const list = [...sessions.values()]
        .filter(s => cwd === undefined || s.cwd === cwd)
        .map(s => ({ sessionId: s.id, cwd: s.cwd, title: `E2E Session (${s.preset})` }))
      sendResult(id, { sessions: list })
      return
    }

    case 'session/resume': {
      const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
      const session = sessions.get(sessionId)
      if (session === undefined) {
        sendError(id, -32002, `unknown session: ${sessionId}`)
        return
      }
      const replayFrom = params['replayFrom']
      if (replayFrom !== undefined && replayFrom !== null) {
        for (const item of session.history) {
          const replayUserContent: Array<Record<string, unknown>> = []
          if (item.userText !== '') replayUserContent.push({ type: 'text', text: item.userText })
          for (const img of item.userImages) replayUserContent.push(img)
          emitUpdate(session.id, {
            sessionUpdate: 'user_message',
            messageId: item.userMessageId,
            content: replayUserContent,
          })
          emitUpdate(session.id, {
            sessionUpdate: 'agent_message',
            messageId: item.agentMessageId,
            content: [{ type: 'text', text: item.agentText }],
          })
        }
        emitUpdate(session.id, { sessionUpdate: 'replay_complete' })
      }
      emitUpdate(session.id, { sessionUpdate: 'state_update', state: 'idle', stopReason: session.lastStopReason })
      sendResult(id, { configOptions: configOptionsOf(session) })
      return
    }

    case 'session/close': {
      const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
      sessions.delete(sessionId)
      sendResult(id, {})
      return
    }

    case 'session/set_config_option': {
      const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
      const session = sessions.get(sessionId)
      if (session === undefined) {
        sendError(id, -32602, `unknown session: ${sessionId}`)
        return
      }
      const configId = typeof params['configId'] === 'string' ? params['configId'] : ''
      const value = params['value']
      if (configId === 'preset' && typeof value === 'string') session.preset = value
      else if (configId === 'model' && typeof value === 'string') session.model = value
      else if (configId === 'reasoning_effort' && typeof value === 'string') session.reasoningEffort = value
      sendResult(id, { configOptions: configOptionsOf(session) })
      return
    }

    case 'session/prompt': {
      const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : ''
      const session = sessions.get(sessionId)
      if (session === undefined) {
        sendError(id, -32602, `unknown session: ${sessionId}`)
        return
      }
      session.cancelled = false
      const userMessageId = `u-${randomUUID().slice(0, 8)}`
      const userText = extractPromptText(params['prompt'])
      const userImages = extractPromptImages(params['prompt'])
      sendResult(id, { messageId: userMessageId })
      void runTurn(session, userMessageId, userText, userImages)
      return
    }

    default:
      break
  }

  if (!WORKBENCH) {
    sendError(id, -32601, `Method not found: ${method}`)
    return
  }

  switch (method) {
    case '_folio/complete': {
      const requestId = typeof params['requestId'] === 'string' ? params['requestId'] : randomUUID()
      const prefix = typeof params['prefix'] === 'string' ? params['prefix'] : ''
      const suggestion = prefix.endsWith(' ') ? '核心结论如下。' : ' 核心结论如下。'
      sendNotification('_folio/complete/delta', { requestId, index: 0, text: suggestion })
      sendResult(id, { text: suggestion, stopReason: 'stop' })
      return
    }

    case '_folio/models/list': {
      sendResult(id, {
        models: EMPTY_MODELS ? [] : MODEL_FIXTURES.map(m => ({ ...m })),
        roles: { ...roles },
      })
      return
    }

    case '_folio/roles/set': {
      const incoming = params['roles']
      if (incoming !== null && typeof incoming === 'object') {
        roles = { ...roles, ...(incoming as Record<string, string>) }
      }
      sendResult(id, {})
      return
    }

    case '_folio/presets/list': {
      const kind = typeof params['kind'] === 'string' ? params['kind'] : undefined
      const presets = ALL_PRESETS.filter(p => kind === undefined || p.kind === kind).map(
        ({ id: pid, kind: pkind, name, description }) => ({ id: pid, kind: pkind, name, description }),
      )
      sendResult(id, { presets })
      return
    }

    case '_folio/presets/get': {
      const pid = typeof params['id'] === 'string' ? params['id'] : ''
      const found = ALL_PRESETS.find(p => p.id === pid)
      if (found === undefined) {
        sendError(id, -32002, `unknown preset: ${pid}`)
        return
      }
      sendResult(id, { preset: found })
      return
    }

    case '_folio/task': {
      const kind = typeof params['kind'] === 'string' ? params['kind'] : ''
      const input = (params['input'] as Record<string, unknown> | undefined) ?? {}
      const materialId = typeof input['materialId'] === 'string' ? input['materialId'] : ''
      const chunkN = typeof input['n'] === 'number' ? input['n'] : undefined

      const logFile = process.env['FOLIO_FAKE_AI_LOG_FILE']
      if (logFile !== undefined && logFile !== '') {
        await appendFile(
          logFile,
          `${JSON.stringify({ ts: Date.now(), kind, materialId, ...(chunkN === undefined ? {} : { n: chunkN }) })}\n`,
          'utf8',
        ).catch(() => undefined)
      }

      const gatePrefix = process.env['FOLIO_FAKE_AI_GATE_FILE']
      if (gatePrefix !== undefined && gatePrefix !== '' && (kind === 'chunk-understanding' || kind === 'summarize')) {
        const holdFile = `${gatePrefix}.hold`
        const enteredFile = `${gatePrefix}.entered`
        const holdSpec = await readFile(holdFile, 'utf8').catch(() => null)
        if (holdSpec !== null) {
          const trimmed = holdSpec.trim()
          const matches =
            trimmed === ''
            || trimmed === '*'
            || trimmed === materialId
            || trimmed === `${materialId}:${chunkN ?? ''}`
            || trimmed === `${kind}:${materialId}`
          if (matches) {
            await writeFile(
              enteredFile,
              JSON.stringify({ ts: Date.now(), kind, materialId, n: chunkN }),
              'utf8',
            ).catch(() => undefined)
            while (await access(holdFile).then(() => true, () => false)) {
              await sleep(40)
            }
          }
        }
      }

      const delayMs = Number(process.env['FOLIO_FAKE_AI_DELAY_MS'] ?? '0')
      if (Number.isFinite(delayMs) && delayMs > 0 && (kind === 'chunk-understanding' || kind === 'summarize')) {
        await sleep(delayMs)
      }

      const failFile = process.env['FOLIO_FAKE_AI_FAIL_FILE']
      if (failFile !== undefined && failFile !== '' && (kind === 'chunk-understanding' || kind === 'summarize')) {
        const failSpec = await readFile(failFile, 'utf8').catch(() => null)
        if (failSpec !== null) {
          const targets = failSpec.split(/[\s,]+/).filter(Boolean)
          if (targets.includes('*') || targets.includes(materialId)) {
            sendError(id, -32010, `Mock upstream AI error for ${materialId}`)
            return
          }
        }
      }

      if (kind === 'chunk-understanding') {
        const start = typeof input['start'] === 'number' ? input['start'] : 0
        sendResult(id, {
          output: {
            keyPoints: [
              {
                text: `Chunk ${chunkN ?? 0} key point for ${materialId}`,
                anchor: `folio://m/${materialId || 'demo'}?t=${Math.floor(start)}`,
              },
            ],
            onScreenText: [],
            terms: [],
          },
        })
      } else if (kind === 'summarize') {
        sendResult(id, { output: { outline: [{ title: 'Rank', start: 0 }], summary: 'Mock summary.' } })
      } else if (kind === 'note') {
        sendResult(id, { output: { markdown: '# Mock note\n\nGenerated by the fake backend.\n' } })
      } else if (kind === 'subtitle-correction') {
        const segmentsInput = input['segments']
        const segments = Array.isArray(segmentsInput)
          ? segmentsInput.map(item => {
              const s = item as { n: number; text: string }
              return {
                n: s.n,
                text: typeof s.text === 'string' && !s.text.endsWith('。') ? `${s.text}。` : String(s.text ?? ''),
              }
            })
          : []
        sendResult(id, { output: { segments } })
      } else {
        sendResult(id, { output: {} })
      }
      return
    }

    case '_folio/transcribe': {
      const logFile = process.env['FOLIO_FAKE_AI_LOG_FILE']
      if (logFile !== undefined && logFile !== '') {
        await appendFile(
          logFile,
          `${JSON.stringify({ ts: Date.now(), kind: 'transcribe' })}\n`,
          'utf8',
        ).catch(() => undefined)
      }
      sendResult(id, {
        segments: [{ start: 0, end: 4.5, text: 'Welcome to lecture four.' }],
        language: 'en',
      })
      return
    }

    case '_folio/ocr': {
      sendResult(id, { blocks: [] })
      return
    }

    default:
      sendError(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
rl.on('line', line => {
  const trimmed = line.trim()
  if (trimmed === '') return
  let msg: JsonRpcRequest
  try {
    msg = JSON.parse(trimmed) as JsonRpcRequest
  } catch {
    return
  }

  // Response to an agent->client request (e.g. session/request_permission)
  if (msg.method === undefined && typeof msg.id === 'number') {
    const pending = pendingClientRequests.get(msg.id)
    if (pending !== undefined) {
      pendingClientRequests.delete(msg.id)
      if (msg.error !== undefined) pending.reject(new Error(msg.error.message))
      else pending.resolve(msg.result)
    }
    return
  }

  // Notification from client
  if (msg.id === undefined && typeof msg.method === 'string') {
    if (msg.method === 'session/cancel') {
      const sid = typeof msg.params?.['sessionId'] === 'string' ? msg.params['sessionId'] : ''
      const session = sessions.get(sid)
      if (session !== undefined) session.cancelled = true
    }
    return
  }

  // Request from client
  if (msg.id !== undefined && typeof msg.method === 'string') {
    void handleRequest(msg.id, msg.method, msg.params ?? {}).catch((error: unknown) => {
      sendError(msg.id!, -32603, error instanceof Error ? error.message : String(error))
    })
  }
})

rl.on('close', () => {
  process.exit(0)
})
