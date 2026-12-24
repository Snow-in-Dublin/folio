import { enabledFeatures } from '@folio/protocol'
import { describe, expect, it, vi } from 'vitest'
import { createAppRuntime } from '../src/app/appRuntime.ts'
import { GATEWAY_PROTOCOL_VERSION } from '../src/gateway/types.ts'
import type { GatewayResult, HelloMessage, PermissionRequestMessage } from '../src/gateway/types.ts'
import { createAppStore } from '../src/state/appStore.ts'
import type { SaveOutcome } from '../src/state/documents.ts'

function hello(name: string, epoch: number): HelloMessage {
  return {
    type: 'hello', protocol: GATEWAY_PROTOCOL_VERSION, workspace: name, workspacePath: '/' + name,
    workspaceId: name.repeat(64), workspaceEpoch: epoch, backendInstanceId: 'host', connectionId: 1,
    trust: 'trusted', backend: { status: 'running', features: enabledFeatures(null), capabilities: null, starts: 1, command: '' },
  }
}

const a = hello('a', 1)
const b = hello('b', 2)
const session: GatewayResult<'session/new'> = {
  sessionId: 's1',
  configOptions: [{ type: 'select', id: 'model', name: 'Model', currentValue: 'one', options: [{ value: 'one', name: 'One' }] }],
}
const approval: PermissionRequestMessage = {
  type: 'permission/request', sessionId: 's1', requestId: 'p1',
  toolCall: { toolCallId: 'edit', title: 'Edit', kind: 'edit', status: 'pending' },
  options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow' }],
}
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(finish => { resolve = finish })
  return { promise, resolve }
}

function setup() {
  const runtime = createAppRuntime()
  const app = createAppStore(runtime)
  const request = vi.spyOn(runtime.client, 'request').mockResolvedValue(session)
  const send = vi.spyOn(runtime.client, 'send').mockReturnValue(true)
  app.acceptHello(a)
  return { app, docs: runtime.docs, request, send, report: vi.fn(), state: () => app.store.getState().chat }
}

describe('workspace-bound chat', { tags: ['r1-a'] }, () => {
  it('locks both choices during the save and unlocks the card on a failed send', async () => {
    const { app, docs, send, state, report } = setup()
    await app.chat.createSession()
    app.chat.receive(approval)
    const saving = deferred<SaveOutcome>()
    vi.spyOn(docs, 'dirtyPaths').mockReturnValueOnce(['one.md']).mockReturnValue([])
    const save = vi.spyOn(docs, 'save').mockReturnValue(saving.promise)
    const first = app.chat.answerPermission('p1', 'yes', report)
    expect(state().items).toMatchObject([{ state: 'answering' }])
    await app.chat.answerPermission('p1', 'yes', report)
    expect(save).toHaveBeenCalledTimes(1)
    send.mockReturnValueOnce(false)
    saving.resolve({ result: 'saved' })
    await first
    expect(send).toHaveBeenCalledTimes(1)
    expect(state().items).toMatchObject([{ state: 'pending' }])
    await app.chat.answerPermission('p1', 'yes', report)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('keeps a pending approval and blocks sending if a note changes during saving', async () => {
    const { app, docs, request, send, report, state } = setup()
    await app.chat.createSession()
    app.chat.receive(approval)
    vi.spyOn(docs, 'dirtyPaths').mockReturnValue(['one.md'])
    vi.spyOn(docs, 'save').mockResolvedValue({ result: 'saved' })
    await app.chat.answerPermission('p1', 'yes', report)
    expect(await app.chat.send('question', () => undefined, report)).toBe(false)
    expect(state().items).toMatchObject([{ state: 'pending' }])
    expect(request).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(report).toHaveBeenCalledTimes(2)
  })

  it('resets the conversation and controls in the same publication as the new workspace', async () => {
    const { app, state, send, report } = setup()
    const old = app.chat
    await old.createSession()
    old.receive(approval)
    expect(state().items).toHaveLength(1)
    const observe = vi.fn()
    app.store.subscribe(observe)
    app.acceptHello(b)
    expect(observe).toHaveBeenCalledTimes(1)
    expect(observe.mock.calls[0]?.[0]).toMatchObject({
      workspace: { stamp: { workspaceId: b.workspaceId } },
      chat: { sessionId: null, items: [], phase: 'none', configOptions: [] },
    })
    await app.chat.createSession()
    old.receive(approval)
    old.cancel()
    await old.answerPermission('p1', 'yes', report)
    expect(send).not.toHaveBeenCalled()
    expect(state().items).toHaveLength(0)
  })

  it('lets the new A create immediately while a previous creation is pending, and drops its late result', async () => {
    const { app, state, request } = setup()
    const first = deferred<typeof session>()
    request.mockReturnValueOnce(first.promise)
    const pending = app.chat.createSession()
    await app.chat.createSession()
    expect(request).toHaveBeenCalledTimes(1)
    app.acceptHello(b)
    app.acceptHello(hello('a', 3))
    await app.chat.createSession()
    first.resolve({ sessionId: 'stale', configOptions: [] })
    await pending
    expect(state()).toMatchObject({ phase: 'ready', ...session })
  })

  it('drops late config and turn results after starting over with a reused session id', async () => {
    const { app, state, request, report } = setup()
    await app.chat.createSession()
    const config = deferred<GatewayResult<'session/set_config_option'>>()
    const turn = deferred<GatewayResult<'session/prompt'>>()
    request.mockReturnValueOnce(config.promise).mockReturnValueOnce(turn.promise)
    const change = app.chat.setConfig('model', 'two', report)
    const answering = app.chat.send('question', () => undefined, report)
    await vi.waitFor(() => expect(state().running).toBe(true))
    app.newSession(app.chat)
    await vi.waitFor(() => expect(state().phase).toBe('ready'))
    const current = state()
    turn.resolve({ stopReason: 'cancelled' })
    config.resolve({ configOptions: [] })
    await Promise.all([answering, change])
    expect(state()).toBe(current)
    expect(state().items).toEqual([])
  })

  it('stops saving remaining notes and blocks approval on a folder change mid-save', async () => {
    const { app, docs, report, send } = setup()
    await app.chat.createSession()
    app.chat.receive(approval)
    const saving = deferred<SaveOutcome>()
    vi.spyOn(docs, 'dirtyPaths').mockReturnValue(['one.md', 'two.md'])
    const save = vi.spyOn(docs, 'save').mockReturnValue(saving.promise)
    const result = app.chat.answerPermission('p1', 'yes', report)
    app.acceptHello(b)
    await app.chat.createSession()
    app.chat.receive(approval)
    saving.resolve({ result: 'saved' })
    await result
    expect(save).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
  })

  it('does not send or collect reader context after a host restart during a save', async () => {
    const { app, docs, report, request } = setup()
    await app.chat.createSession()
    const saving = deferred<SaveOutcome>()
    vi.spyOn(docs, 'dirtyPaths').mockReturnValue(['one.md'])
    vi.spyOn(docs, 'save').mockReturnValue(saving.promise)
    const reader = vi.fn()
    const sent = app.chat.send('private', reader, report)
    app.acceptHello({ ...a, backendInstanceId: 'new-host' })
    saving.resolve({ result: 'error', error: new Error() })
    expect(await sent).toBe(false)
    expect(reader).not.toHaveBeenCalled()
    expect(report).not.toHaveBeenCalled()
    expect(request).toHaveBeenCalledTimes(1)
  })

  it('retains the transcript through reconnect, ends pending approvals and ignores an interrupted answer', async () => {
    const { app, state, request, report } = setup()
    await app.chat.createSession()
    const turn = deferred<GatewayResult<'session/prompt'>>()
    request.mockReturnValueOnce(turn.promise)
    const pending = app.chat.send('hello', () => undefined, report)
    await vi.waitFor(() => expect(state().running).toBe(true))
    app.chat.receive(approval)
    app.updateWorkspace({ connection: 'closed' })
    app.updateWorkspace({ connection: 'open' })
    expect(await app.chat.send('too early', () => undefined, report)).toBe(false)
    app.acceptHello({ ...a, connectionId: 2 })
    const current = state()
    turn.resolve({ stopReason: 'cancelled' })
    await pending
    expect(state()).toBe(current)
    expect(state().items).toMatchObject([{ text: 'hello' }, { state: 'resolved', outcome: 'cancelled' }, { code: 'connection_lost' }])
    expect(state().sessionId).toBe('s1')
  })

  it('ignores unrelated pushes and retires the old session when the AI restarts', async () => {
    const { app, state, docs } = setup()
    const check = vi.spyOn(docs, 'recheck')
    await app.chat.createSession()
    const update = { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed' } as const
    app.chat.receive({ type: 'session/update', sessionId: 'other', update })
    app.chat.receive({ ...approval, sessionId: 'other' })
    expect(state().items).toEqual([])
    app.chat.receive({ type: 'session/update', sessionId: 's1', update })
    expect(check).toHaveBeenCalledTimes(1)
    app.updateWorkspace({ backend: { ...a.backend, starts: 2 } })
    expect(state().sessionId).toBeNull()
    expect(state().items).toMatchObject([{ type: 'tool' }, { code: 'session_lost' }])
  })

  it('keeps unsent questions local to the window and never restores a sent question', async () => {
    const { app, request, report } = setup()
    const second = setup()
    await app.chat.createSession()
    app.setComposerDraft(a.workspaceId, 'hello')
    expect(second.app.composerDraft(a.workspaceId)).toBe('')
    request.mockResolvedValueOnce({ stopReason: 'end_turn' })
    expect(await app.chat.send('hello', () => undefined, report)).toBe(true)
    app.acceptHello(b)
    app.setComposerDraft(b.workspaceId, 'private')
    app.acceptHello(hello('a', 3))
    expect(app.composerDraft(a.workspaceId)).toBe('')
    expect(app.composerDraft(b.workspaceId)).toBe('private')
  })
})

describe('恢复已有会话', () => {
  it('等待加载时忽略重放，不重发问题，也不重开审批', async () => {
    const { app, state, request, report } = setup()
    await app.chat.createSession()
    request.mockResolvedValueOnce({ stopReason: 'end_turn' })
    await app.chat.send('第一问', () => undefined, report)
    app.chat.receive(approval)
    app.updateWorkspace({ connection: 'closed' })
    app.acceptHello({ ...a, connectionId: 2 })
    const loading = deferred<GatewayResult<'session/load'>>()
    request.mockReturnValueOnce(loading.promise)
    const recover = app.chat.recoverSession(true)
    app.chat.receive(approval)
    app.chat.receive({ type: 'session/update', sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '第一问' } } })
    expect(await app.chat.send('过早', () => undefined, report)).toBe(false)
    loading.resolve({ configOptions: session.configOptions })
    await recover
    expect(state()).toMatchObject({ phase: 'ready', sessionId: 's1', items: [{ text: '第一问' }, { state: 'resolved' }] })
    expect(request.mock.calls.map(call => call[0])).toEqual(['session/new', 'session/prompt', 'session/load'])
  })

  it.each([true, false])('加载失败或不支持时保留只读记录，再建新会话 %s', async canLoad => {
    const { app, state, request } = setup()
    await app.chat.createSession()
    app.chat.receive(approval)
    app.acceptHello({ ...a, connectionId: 2 })
    if (canLoad) request.mockRejectedValueOnce(new Error('gone'))
    request.mockResolvedValueOnce({ ...session, sessionId: 's2' })
    await app.chat.recoverSession(canLoad)
    expect(state()).toMatchObject({ phase: 'ready', sessionId: 's2', items: [{ state: 'resolved' }, { code: 'session_lost' }] })
  })
})

it('只在保存通过后清空，回答未结束时已经可以写下一问', async () => {
  const { app, request, report } = setup()
  await app.chat.createSession()
  let fail!: (error: Error) => void
  const turn = { promise: new Promise<GatewayResult<'session/prompt'>>((_, reject) => { fail = reject }) }
  request.mockReturnValueOnce(turn.promise)
  const accepted = vi.fn()
  const result = app.chat.send('问题', () => undefined, report, accepted)
  expect(accepted).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce())
  fail(new Error('发送失败'))
  expect(await result).toBe(false)
})

describe('conversation state preservation across focus and switches', () => {
  it('preserves default (null) conversation messages when switching to a video conversation and back', async () => {
    const { app, state, request, report } = setup()
    await app.chat.createSession()
    request.mockResolvedValueOnce({ stopReason: 'end_turn' })
    await app.chat.send('reader question', () => undefined, report)
    expect(state().items).toHaveLength(1)

    app.activateConversationState('conv-video-1', 's-video', [])
    expect(state().sessionId).toBe('s-video')
    expect(state().items).toHaveLength(0)

    app.activateConversationState(null, 's1', session.configOptions)
    expect(state().sessionId).toBe('s1')
    expect(state().items).toMatchObject([{ type: 'user', text: 'reader question' }])
  })

  it('keeps the active chat actions instance intact when re-activating the same ready conversation session', async () => {
    const { app, state, request, report } = setup()
    app.activateConversationState('conv-1', 's1', session.configOptions)
    const activeChat = app.chat
    const turn = deferred<GatewayResult<'session/prompt'>>()
    request.mockReturnValueOnce(turn.promise)
    const sending = activeChat.send('in flight', () => undefined, report)
    await vi.waitFor(() => expect(state().running).toBe(true))

    // Re-activating the same ready conversation+sessionId must not kill the in-flight send.
    app.activateConversationState('conv-1', 's1', session.configOptions)
    expect(app.chat).toBe(activeChat)
    turn.resolve({ stopReason: 'end_turn' })
    expect(await sending).toBe(true)
    expect(state().running).toBe(false)
  })

  it('captures replayed session updates arriving before conversation/activate resolves and strips flattened reader context', () => {
    const { app, state } = setup()
    expect(app.hasConversationItems('conv-restored')).toBe(false)

    const finishReplay = app.beginConversationReplay()
    app.chat.receive({
      type: 'session/update',
      sessionId: 's-restored',
      update: {
        sessionUpdate: 'user_message_chunk',
        messageId: 'u-1',
        content: {
          type: 'text',
          text: '请总结这段内容\n[@reader](folio://context/reader)\n<context ref="folio://context/reader">\nReader context\n</context>',
        },
      },
    })
    app.chat.receive({
      type: 'session/update',
      sessionId: 's-restored',
      update: {
        sessionUpdate: 'agent_message_chunk',
        messageId: 'a-1',
        content: { type: 'text', text: '好的，这是总结。' },
      },
    })

    const replayedUpdates = finishReplay('s-restored')
    app.activateConversationState('conv-restored', 's-restored', session.configOptions, { replayedUpdates })

    expect(app.hasConversationItems('conv-restored')).toBe(true)
    expect(state().sessionId).toBe('s-restored')
    expect(state().items).toMatchObject([
      { type: 'user', text: '请总结这段内容' },
      { type: 'assistant', text: '好的，这是总结。' },
    ])
  })
})
