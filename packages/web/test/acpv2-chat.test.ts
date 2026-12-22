import { describe, expect, it } from 'vitest'
import { chatReducer, initialChatState } from '../src/agent/reducer.ts'
import type { ConfigOption } from '../src/gateway/types.ts'
import { effortSelect, modelAcceptsImage, modelSelect, presetSelect } from '../src/agent/config.ts'

describe('ACP v2 chat reducer & config option contracts', () => {
  it('shows two identical consecutive prompts as two user items and correlates echo-first and accepted-first', () => {
    let s = chatReducer(initialChatState, { type: 'session/created', sessionId: 's1', configOptions: [] })

    // Accepted-first: local pending item gets messageId
    s = chatReducer(s, { type: 'prompt/sent', submissionId: 'sub-1', text: '同一个问题', context: 'note.md' })
    s = chatReducer(s, { type: 'prompt/accepted', submissionId: 'sub-1', messageId: 'm-1' })
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'user_message_chunk', messageId: 'm-1', content: { type: 'text', text: '同一个问题' } } })
    s = chatReducer(s, { type: 'prompt/done', stopReason: 'end_turn' })

    // Echo-first for second identical question: merge into ONE item (total user items = 2, NOT 1 or 3!)
    s = chatReducer(s, { type: 'prompt/sent', submissionId: 'sub-2', text: '同一个问题', context: 'note.md' })
    s = chatReducer(s, {
      type: 'update',
      update: { sessionUpdate: 'user_message', messageId: 'm-2', content: [{ type: 'text', text: '同一个问题' }] } as never,
    })
    s = chatReducer(s, { type: 'prompt/accepted', submissionId: 'sub-2', messageId: 'm-2' })

    const users = s.items.filter(i => i.type === 'user')
    expect(users).toHaveLength(2)
    expect(users.map(u => u.messageId)).toEqual(['m-1', 'm-2'])
  })

  it('appends chunks, replaces on full entity upsert, retains on omitted content, and clears on null', () => {
    let s = chatReducer(initialChatState, { type: 'session/created', sessionId: 's1', configOptions: [] })
    s = chatReducer(s, { type: 'prompt/sent', submissionId: 'sub-1', text: 'hi', context: null })
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'a-1', content: { type: 'text', text: 'hel' } } })
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'agent_message_chunk', messageId: 'a-1', content: { type: 'text', text: 'lo' } } })
    expect(s.items.find(i => i.type === 'assistant')?.text).toBe('hello')

    // Full message replaces accumulated chunks
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'agent_message', messageId: 'a-1', content: [{ type: 'text', text: 'final answer' }] } as never })
    expect(s.items.filter(i => i.type === 'assistant')).toHaveLength(1)
    expect(s.items.find(i => i.type === 'assistant')?.text).toBe('final answer')

    // Omitted content preserves text
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'agent_message', messageId: 'a-1' } as never })
    expect(s.items.find(i => i.type === 'assistant')?.text).toBe('final answer')

    // Explicit null clears text
    s = chatReducer(s, { type: 'update', update: { sessionUpdate: 'agent_message', messageId: 'a-1', content: null } as never })
    expect(s.items.find(i => i.type === 'assistant')?.text).toBe('')
  })

  it('renders error stopReason and incomplete replay notices cleanly and handles proposal upsert', () => {
    let s = chatReducer(initialChatState, { type: 'session/created', sessionId: 's1', configOptions: [] })
    s = chatReducer(s, { type: 'prompt/sent', submissionId: 'sub-1', text: 'go', context: null })
    s = chatReducer(s, { type: 'prompt/done', stopReason: 'error' })
    expect(s.items.some(i => i.type === 'notice' && i.code === 'failed' && i.tone === 'error')).toBe(true)

    s = chatReducer(s, { type: 'replay/incomplete' })
    expect(s.items.some(i => i.type === 'notice' && i.code === 'incomplete_replay' && i.tone === 'warning')).toBe(true)

    s = chatReducer(s, {
      type: 'proposal/upsert',
      proposal: {
        proposalId: 'prop-1',
        sessionId: 's1',
        path: 'a.md',
        kind: 'edit',
        oldText: 'old',
        newText: 'new',
        oldDigest: 'abc',
        baseMtimeMs: 1,
        expiresAt: Date.now() + 60_000,
        status: 'pending',
      },
    })
    s = chatReducer(s, { type: 'proposal/deciding', proposalId: 'prop-1' })
    const prop = s.items.find(i => i.type === 'proposal')
    expect(prop?.type === 'proposal' && prop.deciding).toBe(true)
  })

  it('selects config options by category first, supports configId & groups, and does not mistake mode for preset', () => {
    const options = [
      {
        configId: 'custom_model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'm2',
        options: [{ group: 'Primary', options: [{ value: 'm1', name: 'M1', description: 'image' }, { value: 'm2', name: 'M2' }] }],
      },
      {
        configId: 'reasoning_lvl',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'low',
        options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
      },
      {
        configId: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'read-only',
        options: [{ value: 'read-only', name: 'Read Only' }],
      },
    ] as unknown as ConfigOption[]

    expect(modelSelect(options)?.id).toBe('custom_model')
    expect(modelSelect(options)?.choices.map(c => c.value)).toEqual(['m1', 'm2'])
    expect(effortSelect(options)?.id).toBe('reasoning_lvl')
    // `mode` MUST NOT be treated as a learning preset!
    expect(presetSelect(options)).toBeUndefined()
    // Image support MUST NOT be guessed from description === 'image'!
    expect(modelAcceptsImage(options)).toBe(false)
    expect(modelAcceptsImage(options, true)).toBe(true)
  })
})
