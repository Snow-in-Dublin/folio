import { describe, expect, it } from 'vitest'
import { finishedWrite } from '../src/agent/useChat.ts'
import type { SaveOutcome } from '../src/state/documents.ts'
import { saveDirtyNotes } from '../src/state/saveBeforeAgent.ts'

describe('finishedWrite', () => {
  it('is true only for a completed tool call update', () => {
    expect(finishedWrite({ sessionUpdate: 'tool_call_update', status: 'completed' })).toBe(true)
    expect(finishedWrite({ sessionUpdate: 'tool_call_update', status: 'failed' })).toBe(false)
    expect(finishedWrite({ sessionUpdate: 'tool_call_update', status: 'in_progress' })).toBe(false)
    expect(finishedWrite({ sessionUpdate: 'tool_call', status: 'completed' })).toBe(false)
    expect(finishedWrite({ sessionUpdate: 'agent_message_chunk' })).toBe(false)
  })
})

function notes(outcomes: Record<string, SaveOutcome>): { dirtyPaths(): string[]; save(path: string): Promise<SaveOutcome>; saved: string[] } {
  const saved: string[] = []
  return {
    saved,
    dirtyPaths: () => Object.keys(outcomes).filter(path => !saved.includes(path) || outcomes[path]?.result !== 'saved'),
    save: async path => {
      saved.push(path)
      return outcomes[path] ?? { result: 'noop' }
    },
  }
}

describe('saveDirtyNotes', () => {
  it('saves every dirty note and reports success', async () => {
    const store = notes({ 'a.md': { result: 'saved' }, 'b.md': { result: 'saved' } })
    expect((await saveDirtyNotes(store)).ok).toBe(true)
    expect(store.saved).toEqual(['a.md', 'b.md'])
  })

  it('is fine with nothing to save', async () => {
    expect((await saveDirtyNotes(notes({}))).ok).toBe(true)
  })

  it('does not proceed on a no-op or a newly dirty note', async () => {
    expect((await saveDirtyNotes(notes({ 'a.md': { result: 'noop' } }))).ok).toBe(false)
    const store = notes({ 'a.md': { result: 'saved' } })
    store.dirtyPaths = () => store.saved.length ? ['new.md'] : ['a.md']
    expect((await saveDirtyNotes(store)).ok).toBe(false)
  })

  it('fails on a conflict but still tries the other notes', async () => {
    const store = notes({ 'a.md': { result: 'conflict' }, 'b.md': { result: 'saved' } })
    expect((await saveDirtyNotes(store)).ok).toBe(false)
    expect(store.saved).toEqual(['a.md', 'b.md'])
  })

  it('fails on a write error', async () => {
    expect((await saveDirtyNotes(notes({ 'a.md': { result: 'error', error: new Error('disk') } }))).ok).toBe(false)
  })
})
