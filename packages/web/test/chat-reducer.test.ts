import { describe, expect, it } from 'vitest'
import { chatReducer, initialChatState } from '../src/agent/reducer.ts'
import type { AssistantItem, ChatAction, ChatItem, ChatState, PermissionItem, ThoughtItem, ToolItem } from '../src/agent/reducer.ts'

const run = (actions: ChatAction[], from: ChatState = initialChatState): ChatState => actions.reduce(chatReducer, from)

const message = (text: string, messageId?: string): ChatAction =>
  ({ type: 'update', update: { sessionUpdate: 'agent_message_chunk', ...(messageId === undefined ? {} : { messageId }), content: { type: 'text', text } } }) as ChatAction

const thought = (text: string, messageId?: string): ChatAction =>
  ({ type: 'update', update: { sessionUpdate: 'agent_thought_chunk', ...(messageId === undefined ? {} : { messageId }), content: { type: 'text', text } } }) as ChatAction

const toolCall = (toolCallId: string, extra: Record<string, unknown> = {}): ChatAction =>
  ({ type: 'update', update: { sessionUpdate: 'tool_call', toolCallId, title: 'Search materials', kind: 'search', status: 'in_progress', ...extra } }) as ChatAction

const toolUpdate = (toolCallId: string, extra: Record<string, unknown>): ChatAction =>
  ({ type: 'update', update: { sessionUpdate: 'tool_call_update', toolCallId, ...extra } }) as ChatAction

const ofType = <T extends ChatItem['type']>(state: ChatState, type: T): Extract<ChatItem, { type: T }>[] =>
  state.items.filter((i): i is Extract<ChatItem, { type: T }> => i.type === type)

const diffContent = { type: 'diff', path: '/ws/note.md', oldText: 'old\n', newText: 'new\n' }
const permissionRequest = (requestId = 'perm-1', toolCallId = 'call-edit'): ChatAction => ({
  type: 'permission/request',
  request: {
    requestId,
    toolCall: { toolCallId, title: 'Edit note.md', kind: 'edit', status: 'pending', content: [diffContent] },
    options: [
      { optionId: 'allow-once', name: 'Allow', kind: 'allow_once' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
    ],
  },
} as ChatAction)

describe('message chunks', () => {
  it('appends chunks of the same message into one item', () => {
    const state = run([message('Hello ', 'm1'), message('world', 'm1')])
    expect(ofType(state, 'assistant')).toHaveLength(1)
    expect((state.items[0] as AssistantItem).text).toBe('Hello world')
  })

  it('starts a new item for another message id', () => {
    const state = run([message('one', 'm1'), message('two', 'm2')])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['one', 'two'])
  })

  it('merges chunks that carry no message id', () => {
    const state = run([message('a'), message('b'), message('c')])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['abc'])
  })

  it('keeps arrival order when a tool call interleaves a message', () => {
    const state = run([message('before ', 'm1'), toolCall('t1'), message('after', 'm1')])
    expect(state.items.map(i => i.type)).toEqual(['assistant', 'tool', 'assistant'])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['before ', 'after'])
  })

  it('renders resource links as Markdown links and skips other block kinds', () => {
    const link = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', name: 'Notes', uri: 'file:///n.md' } } } as ChatAction
    const image = { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'AAAA', mimeType: 'image/png' } } } as ChatAction
    const state = run([link, image])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['[Notes](file:///n.md)'])
  })
})

describe('thought chunks', () => {
  it('collects thoughts in their own item, apart from the answer', () => {
    const state = run([thought('Let me ', 't1'), thought('think', 't1'), message('Answer', 'm1')])
    expect(state.items.map(i => i.type)).toEqual(['thought', 'assistant'])
    expect((state.items[0] as ThoughtItem).text).toBe('Let me think')
  })

  it('does not merge a thought into a message with the same id', () => {
    const state = run([message('a', 'x'), thought('b', 'x')])
    expect(state.items.map(i => i.type)).toEqual(['assistant', 'thought'])
  })
})

describe('tool calls', () => {
  it('creates a card and merges later updates, keeping fields the update leaves out', () => {
    const state = run([
      toolCall('t1', { rawInput: { query: 'x' } }),
      toolUpdate('t1', { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '2 matches' } }], title: null, rawOutput: { matches: 2 } }),
    ])
    const tools = ofType(state, 'tool')
    expect(tools).toHaveLength(1)
    const tool = tools[0] as ToolItem
    expect(tool).toMatchObject({ toolCallId: 't1', title: 'Search materials', kind: 'search', status: 'completed', rawInput: { query: 'x' }, rawOutput: { matches: 2 } })
    expect(tool.content).toHaveLength(1)
  })

  it('creates a card from an update that arrives first', () => {
    const state = run([toolUpdate('late', { status: 'failed', title: 'Edit file' })])
    expect(ofType(state, 'tool')[0]).toMatchObject({ toolCallId: 'late', title: 'Edit file', status: 'failed' })
  })

  it('treats a repeated tool_call as an update of the same card', () => {
    const state = run([toolCall('t1'), toolCall('t1', { status: 'completed' })])
    expect(ofType(state, 'tool')).toHaveLength(1)
    expect(ofType(state, 'tool')[0]?.status).toBe('completed')
  })
})

describe('ACP agent event shapes', () => {
  const agentTool = (name: string, args: Record<string, unknown>, id: string): ChatAction =>
    ({
      type: 'update',
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: `${name} ${String(args['file_path'] ?? args['pattern'] ?? '')}`.trim(),
        kind: name === 'read' ? 'read' : name === 'edit' || name === 'write' ? 'edit' : 'other',
        status: 'in_progress',
        rawInput: args,
      },
    }) as ChatAction

  it('keeps a read title and merges the text content of the result', () => {
    const state = run([
      agentTool('read', { file_path: '/tmp/ws/笔记/第4讲 特征值.md' }, 'c1'),
      {
        type: 'update',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          content: [{ type: 'content', content: { type: 'text', text: '# 第4讲' } }],
        },
      } as ChatAction,
    ])
    expect(ofType(state, 'tool')[0]).toMatchObject({
      title: 'read /tmp/ws/笔记/第4讲 特征值.md',
      kind: 'read',
      status: 'completed',
    })
  })

  it('keeps the mcp__folio__ tool name the backend puts in the title', () => {
    const state = run([
      {
        type: 'update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c2',
          title: 'mcp__folio__folio_reader_state {"session":"s"}',
          kind: 'other',
          status: 'in_progress',
          rawInput: { session: 's' },
        },
      } as ChatAction,
    ])
    expect(ofType(state, 'tool')[0]).toMatchObject({ title: 'mcp__folio__folio_reader_state {"session":"s"}', kind: 'other' })
  })

  it('drops a replayed reader block whose hidden flag sits on the resource', () => {
    const replayed = {
      type: 'update',
      update: {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u1',
        content: {
          type: 'resource',
          resource: {
            uri: 'folio://context/reader',
            mimeType: 'text/markdown',
            text: 'Reader context (what the user currently has open):\n- Open: 笔记.md',
            _meta: { folio: { hidden: true } },
          },
        },
      },
    } as ChatAction
    const state = run([{ type: 'session/created', sessionId: 's', configOptions: [] }, replayed])
    expect(state.items).toHaveLength(0)
  })

  it('builds the approval card from an edit diff that includes the old file text', () => {
    const state = run([
      {
        type: 'permission/request',
        request: {
          requestId: 'p-edit',
          toolCall: {
            toolCallId: 'c3',
            title: 'edit /tmp/ws/欢迎.md',
            kind: 'edit',
            status: 'pending',
            rawInput: { file_path: '/tmp/ws/欢迎.md', old_string: 'a', new_string: 'b' },
            content: [{ type: 'diff', path: '/tmp/ws/欢迎.md', oldText: '# 欢迎\n', newText: '# 欢迎\n\n补充\n' }],
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      } as ChatAction,
    ])
    const card = ofType(state, 'permission')[0] as PermissionItem
    expect(card.title).toBe('edit /tmp/ws/欢迎.md')
    expect(card.content[0]).toMatchObject({ type: 'diff', oldText: '# 欢迎\n' })
    expect(card.options.map(o => o.name)).toEqual(['Allow once', 'Reject'])
  })
})

describe('abandoned messages', () => {
  it('discards what was already streamed under that message id', () => {
    const state = run([message('The answer is', 'a1'), { type: 'abandon', messageId: 'a1' }, message('A better answer', 'a2')])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['A better answer'])
  })

  it('also discards its thoughts and every run of it split by tool cards', () => {
    const state = run([thought('hm', 'a1'), message('part 1', 'a1'), toolCall('t1'), message('part 2', 'a1'), { type: 'abandon', messageId: 'a1' }])
    expect(state.items.map(i => i.type)).toEqual(['tool'])
  })

  it('drops chunks that arrive after the notice', () => {
    const state = run([{ type: 'abandon', messageId: 'a1' }, message('late chunk', 'a1'), thought('late thought', 'a1'), message('fresh', 'a2')])
    expect(ofType(state, 'assistant').map(i => i.text)).toEqual(['fresh'])
    expect(ofType(state, 'thought')).toHaveLength(0)
  })

  it('bounds the list of remembered ids', () => {
    let state = initialChatState
    for (let i = 0; i < 300; i++) state = chatReducer(state, { type: 'abandon', messageId: `m${i}` })
    expect(state.abandoned).toHaveLength(200)
    expect(state.abandoned.at(-1)).toBe('m299')
  })
})

describe('permission requests', () => {
  it('adds a pending card with the diff, then marks it answering and resolved', () => {
    let state = run([toolCall('call-edit', { kind: 'edit', title: 'Edit note.md' }), permissionRequest()])
    const card = ofType(state, 'permission')[0] as PermissionItem
    expect(card).toMatchObject({ requestId: 'perm-1', state: 'pending', title: 'Edit note.md', kind: 'edit', outcome: null })
    expect(card.content).toEqual([diffContent])
    expect(card.options.map(o => o.optionId)).toEqual(['allow-once', 'reject-once'])

    state = chatReducer(state, { type: 'permission/answering', requestId: 'perm-1', optionId: 'allow-once' })
    expect(ofType(state, 'permission')[0]).toMatchObject({ state: 'answering', optionId: 'allow-once' })

    state = chatReducer(state, { type: 'permission/resolved', resolved: { requestId: 'perm-1', outcome: 'selected', optionId: 'allow-once' } })
    expect(ofType(state, 'permission')[0]).toMatchObject({ state: 'resolved', outcome: 'selected', optionId: 'allow-once' })
  })

  it('shows a resolution made in another tab, and ignores duplicates and unknown ids', () => {
    let state = run([permissionRequest(), permissionRequest()])
    expect(ofType(state, 'permission')).toHaveLength(1)
    state = chatReducer(state, { type: 'permission/resolved', resolved: { requestId: 'perm-1', outcome: 'cancelled' } })
    expect(ofType(state, 'permission')[0]).toMatchObject({ state: 'resolved', outcome: 'cancelled', optionId: null })
    expect(chatReducer(state, { type: 'permission/resolved', resolved: { requestId: 'nope', outcome: 'cancelled' } })).toEqual(state)
  })

  it('takes the diff from the tool card when the request carries none', () => {
    const bare = { type: 'permission/request', request: { requestId: 'p2', toolCall: { toolCallId: 't9' }, options: [] } } as ChatAction
    const state = run([toolCall('t9', { kind: 'edit', title: 'Edit', content: [diffContent] }), bare])
    expect(ofType(state, 'permission')[0]).toMatchObject({ title: 'Edit', content: [diffContent] })
  })

  it('cancels cards that are still open when the turn ends', () => {
    const state = run([{ type: 'prompt/sent', text: 'edit it', context: null }, permissionRequest(), { type: 'prompt/done', stopReason: 'end_turn' }])
    expect(ofType(state, 'permission')[0]).toMatchObject({ state: 'resolved', outcome: 'cancelled' })
  })
})

describe('turns', () => {
  it('tracks running state and adds the user message', () => {
    let state = run([{ type: 'prompt/sent', text: '什么是秩？', context: '第4讲 特征值.md' }])
    expect(state.running).toBe(true)
    expect(state.items[0]).toMatchObject({ type: 'user', text: '什么是秩？', context: '第4讲 特征值.md' })
    state = chatReducer(state, { type: 'prompt/done', stopReason: 'end_turn' })
    expect(state.running).toBe(false)
    expect(ofType(state, 'notice')).toHaveLength(0)
  })

  it('notes a cancelled turn and a failed request', () => {
    const cancelled = run([{ type: 'prompt/sent', text: 'x', context: null }, { type: 'prompt/done', stopReason: 'cancelled' }])
    expect(ofType(cancelled, 'notice')[0]).toMatchObject({ code: 'cancelled', tone: 'info' })
    const failed = run([{ type: 'prompt/sent', text: 'x', context: null }, { type: 'prompt/failed', message: 'boom' }])
    expect(failed.running).toBe(false)
    expect(ofType(failed, 'notice')[0]).toMatchObject({ code: 'failed', tone: 'error', detail: 'boom' })
    const dropped = run([{ type: 'prompt/sent', text: 'x', context: null }, { type: 'connection/lost' }])
    expect(dropped.running).toBe(false)
    expect(ofType(dropped, 'notice')[0]).toMatchObject({ code: 'connection_lost', tone: 'warning' })
    const idle = run([{ type: 'connection/lost' }])
    expect(idle.items).toHaveLength(0)
  })

  it('does not extend the local echo of the user message with replayed chunks', () => {
    const replay = { type: 'update', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'again' } } } as ChatAction
    const state = run([{ type: 'session/created', sessionId: 's1', configOptions: [] }, { type: 'prompt/sent', text: 'first', context: null }, replay])
    expect(ofType(state, 'user').map(i => i.text)).toEqual(['first', 'again'])
  })

  it('skips the hidden reader-context block when history is replayed', () => {
    const hidden = { type: 'update', update: { sessionUpdate: 'user_message_chunk', content: { type: 'resource', resource: { uri: 'folio://context/reader', text: 'x' }, _meta: { folio: { hidden: true } } } } } as ChatAction
    expect(run([hidden]).items).toHaveLength(0)
  })
})

describe('session lifecycle', () => {
  it('moves through creating, ready and failed', () => {
    expect(run([{ type: 'session/creating' }]).phase).toBe('creating')
    const ready = run([{ type: 'session/creating' }, { type: 'session/created', sessionId: 's1', configOptions: [] }])
    expect(ready).toMatchObject({ phase: 'ready', sessionId: 's1' })
    expect(run([{ type: 'session/failed', message: 'no backend' }])).toMatchObject({ phase: 'failed', sessionError: 'no backend', sessionId: null })
  })

  it('keeps the transcript when the backend is lost and says so once', () => {
    const state = run([
      { type: 'session/created', sessionId: 's1', configOptions: [] },
      { type: 'prompt/sent', text: 'hi', context: null },
      message('hello', 'm1'),
      { type: 'session/lost' },
      { type: 'session/lost' },
    ])
    expect(state).toMatchObject({ phase: 'none', sessionId: null, running: false })
    expect(state.items.map(i => i.type)).toEqual(['user', 'assistant', 'notice'])
    expect(ofType(state, 'notice')[0]).toMatchObject({ code: 'session_lost' })
  })

  const presetOptions = (current: string): ChatState['configOptions'] =>
    [
      {
        type: 'select',
        id: 'preset',
        name: 'Preset',
        currentValue: current,
        options: [
          { value: 'tutor', name: 'Tutor' },
          { value: 'notes', name: 'Note writer' },
        ],
      },
      { type: 'select', id: 'model', name: 'Model', currentValue: 'mock-large', options: [{ value: 'mock-large', name: 'Mock Large' }] },
    ] as unknown as ChatState['configOptions']

  it('remembers the preset name of each answer, and leaves replayed history unsigned', () => {
    const withTutor = run([{ type: 'config/updated', configOptions: presetOptions('tutor') }])
    const first = run([{ type: 'prompt/sent', text: 'q1', context: null }, message('one', 'm1'), { type: 'prompt/done', stopReason: 'end_turn' }], withTutor)
    const switched = chatReducer(first, { type: 'config/updated', configOptions: presetOptions('notes') })
    const second = run([{ type: 'prompt/sent', text: 'q2', context: null }, thought('hmm', 't2'), message('two', 'm2')], switched)
    expect(ofType(second, 'assistant').map(i => i.presetName)).toEqual(['Tutor', 'Note writer'])
    expect(ofType(second, 'assistant').map(i => i.modelName)).toEqual(['Mock Large', 'Mock Large'])
    expect(ofType(second, 'thought')[0]?.presetName).toBe('Note writer')

    const replayed = run([message('from history', 'old')], switched)
    expect(ofType(replayed, 'assistant').at(-1)?.presetName).toBeUndefined()
  })

  it('keeps the first fragment\u2019s preset when a tool card opens the answer', () => {
    const withTutor = run([{ type: 'config/updated', configOptions: presetOptions('tutor') }])
    const state = run(
      [{ type: 'prompt/sent', text: 'q', context: null }, toolCall('t1'), { type: 'config/updated', configOptions: presetOptions('notes') }, message('after', 'm1')],
      withTutor,
    )
    expect(ofType(state, 'tool')[0]?.presetName).toBe('Tutor')
    expect(ofType(state, 'assistant')[0]?.presetName).toBe('Note writer')
  })

  it('updates the config options (preset list) from set_config_option and from updates', () => {
    const options = [{ type: 'select', id: 'preset', name: 'Preset', currentValue: 'concise', options: [] }] as unknown as ChatState['configOptions']
    expect(run([{ type: 'config/updated', configOptions: options }]).configOptions).toBe(options)
    const viaUpdate = { type: 'update', update: { sessionUpdate: 'config_option_update', configOptions: options } } as ChatAction
    expect(run([viaUpdate]).configOptions).toBe(options)
  })

  it('reset clears the transcript and detaches from the old session, keeping the preset list', () => {
    const options = [{ type: 'select', id: 'preset', name: 'Preset', currentValue: 'concise', options: [] }] as unknown as ChatState['configOptions']
    const state = run([
      { type: 'session/created', sessionId: 's1', configOptions: options },
      { type: 'prompt/sent', text: 'hi', context: null },
      { type: 'reset' },
    ])
    expect(state.items).toHaveLength(0)
    expect(state).toMatchObject({ sessionId: null, phase: 'none', running: false })
    expect(state.configOptions).toBe(options)
  })

  it('shows notices pushed by the agent', () => {
    const notice = { type: 'update', update: { sessionUpdate: 'notice', severity: 'warning', title: 'Rate limited', description: 'retrying' } } as ChatAction
    expect(ofType(run([notice]), 'notice')[0]).toMatchObject({ tone: 'warning', code: 'agent', detail: 'Rate limited: retrying' })
  })
})

it('为各轮回答和思考保留各自的引用素材，未附位置时不沿用上一轮', () => {
  const state = run([
    { type: 'prompt/sent', text: 'a', context: 'a', materialId: 'a' },
    message('[t=4]', '1'), thought('[t=5]', '2'),
    { type: 'prompt/done', stopReason: 'end_turn' },
    { type: 'prompt/sent', text: 'b', context: 'b', materialId: 'b' },
    message('[t=4]', '3'),
    { type: 'prompt/done', stopReason: 'end_turn' },
    { type: 'prompt/sent', text: 'c', context: null },
    message('[t=4]', '4'),
  ])
  expect(ofType(state, 'assistant').map(item => item.materialId)).toEqual(['a', 'b', undefined])
  expect(ofType(state, 'thought')[0]?.materialId).toBe('a')
})
