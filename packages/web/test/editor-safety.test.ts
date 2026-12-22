import { describe, expect, it } from 'vitest'
import type { FileCandidate } from '@folio/protocol'
import { detectMentionTrigger, insertMention, reconcileMentions } from '../src/agent/mentions.ts'
import { applyFrozenInsert, captureInsertTarget, type FrozenInsertTarget } from '../src/notes/record.ts'
import type { DocumentStore } from '../src/state/documents.ts'

describe('R0 frozen insert stale editSeq & slice guard', () => {
  function fakeCtx(initial: { text: string; revision: number; editSeq: number; entryId: number; stamp: { workspaceId: string; workspaceEpoch: number; backendInstanceId: string } }) {
    let text = initial.text
    let editSeq = initial.editSeq
    let bumped = 0
    const docs = {
      workspaceStamp: initial.stamp,
      get: (path: string) =>
        path === 'note.md'
          ? { path, entryId: initial.entryId, revision: initial.revision, editSeq, dirty: false }
          : undefined,
      getText: () => text,
      bumpEdit: () => { editSeq += 1; bumped += 1 },
      registerBuffer: (_path: string, getter: () => string) => { text = getter() },
    } as unknown as DocumentStore

    const liveView = {
      state: {
        doc: {
          length: text.length,
          toString: () => text,
        },
        sliceDoc: (a: number, b: number) => text.slice(a, b),
      },
      dispatch: (tr: { changes: { from: number; to: number; insert: string } }) => {
        text = text.slice(0, tr.changes.from) + tr.changes.insert + text.slice(tr.changes.to)
        liveView.state.doc.length = text.length
      },
    }

    const ctx = {
      docs,
      liveEditors: new Map([['note.md', liveView as never]]),
      editorCache: new Map(),
      pendingEditorInsert: {
        peekRange: () => undefined,
        clearRange: () => undefined,
        queue: () => { throw new Error('must not queue stale target') },
      },
      openTabs: () => ['note.md'],
      currentStamp: () => initial.stamp,
      activateTab: () => undefined,
    }
    return { ctx, readText: () => text, readBumped: () => bumped }
  }

  const stamp = { workspaceId: 'ws1', workspaceEpoch: 1, backendInstanceId: 'b1' }

  it('rejects a late async insert when editSeq advanced even at same revision', () => {
    const { ctx, readText } = fakeCtx({ text: 'hello world', revision: 1, editSeq: 3, entryId: 10, stamp })
    const target: FrozenInsertTarget = {
      operationId: 'op1',
      stamp,
      targetPath: 'note.md',
      entryId: 10,
      revision: 1,
      editSeq: 2,
      bookmark: { from: 5, to: 5 },
      expectedSlice: '',
    }
    const outcome = applyFrozenInsert(ctx, target, '![shot](x.png)')
    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toBe('version_changed')
    expect(readText()).toBe('hello world')
  })

  it('rejects a late async insert when expectedSlice changed', () => {
    const { ctx, readText } = fakeCtx({ text: 'hello earth', revision: 1, editSeq: 2, entryId: 10, stamp })
    const target: FrozenInsertTarget = {
      operationId: 'op2',
      stamp,
      targetPath: 'note.md',
      entryId: 10,
      revision: 1,
      editSeq: 2,
      bookmark: { from: 6, to: 11 },
      expectedSlice: 'world',
    }
    const outcome = applyFrozenInsert(ctx, target, 'mars')
    expect(outcome.ok).toBe(false)
    expect(outcome.reason).toBe('version_changed')
    expect(readText()).toBe('hello earth')
  })

  it('applies cleanly into live editor buffer only when stamp, revision, editSeq, and slice match', () => {
    const { ctx, readText } = fakeCtx({ text: 'hello world', revision: 1, editSeq: 2, entryId: 10, stamp })
    const target: FrozenInsertTarget = {
      operationId: 'op3',
      stamp,
      targetPath: 'note.md',
      entryId: 10,
      revision: 1,
      editSeq: 2,
      bookmark: { from: 6, to: 11 },
      expectedSlice: 'world',
    }
    const outcome = applyFrozenInsert(ctx, target, 'folio')
    expect(outcome.ok).toBe(true)
    expect(readText()).toBe('hello folio')
  })

  it('appends cleanly to end of note when user has not placed cursor (prevents line-0 prepend)', () => {
    let text = '# 课堂笔记\n\n## 课堂摘录'
    let docObj = { length: text.length, toString: () => text }
    const docs = {
      workspaceStamp: stamp,
      get: (path: string) => (path === 'note.md' ? { path, entryId: 1, revision: 1, editSeq: 0, dirty: false } : undefined),
      getText: () => text,
      bumpEdit: () => undefined,
      registerBuffer: (_path: string, getter: () => string) => { text = getter() },
    } as unknown as DocumentStore
    const liveView = {
      state: {
        get doc() { return docObj },
        selection: { main: { from: 0, to: 0 } },
        sliceDoc: (a: number, b: number) => text.slice(a, b),
      },
      dispatch: (tr: { changes: { from: number; to: number; insert: string } }) => {
        text = text.slice(0, tr.changes.from) + tr.changes.insert + text.slice(tr.changes.to)
        docObj = { length: text.length, toString: () => text }
      },
    }
    const ctx = {
      docs,
      liveEditors: new Map([['note.md', liveView as never]]),
      editorCache: new Map(),
      pendingEditorInsert: {
        peekCursor: () => undefined,
        peekRange: () => undefined,
        clearRange: () => undefined,
        queue: () => undefined,
      },
      openTabs: () => ['note.md'],
      currentStamp: () => stamp,
      activateTab: () => undefined,
    }
    const frozen = captureInsertTarget(ctx, 'note.md')
    expect(frozen).not.toBeNull()
    expect(frozen?.bookmark).toBeUndefined()
    const outcome = applyFrozenInsert(ctx, frozen!, '\n> 共享地址空间\n> — lecture [0:08-0:16](folio://m/m1?t=8&end=16)\n')
    expect(outcome.ok).toBe(true)
    expect(outcome.appendedToEnd).toBe(true)
    expect(text).toBe('# 课堂笔记\n\n## 课堂摘录\n\n> 共享地址空间\n> — lecture [0:08-0:16](folio://m/m1?t=8&end=16)\n')

    const undone = outcome.undo?.()
    expect(undone?.ok).toBe(true)
    expect(text).toBe('# 课堂笔记\n\n## 课堂摘录')
  })

  it('honors explicit user-placed cursor even at offset 0', () => {
    let text = '# Title'
    let docObj = { length: text.length, toString: () => text }
    const docs = {
      workspaceStamp: stamp,
      get: (path: string) => (path === 'note.md' ? { path, entryId: 1, revision: 1, editSeq: 0, dirty: false } : undefined),
      getText: () => text,
      bumpEdit: () => undefined,
      registerBuffer: () => undefined,
    } as unknown as DocumentStore
    const liveView = {
      state: {
        get doc() { return docObj },
        selection: { main: { from: 0, to: 0 } },
        sliceDoc: (a: number, b: number) => text.slice(a, b),
      },
      dispatch: (tr: { changes: { from: number; to: number; insert: string } }) => {
        text = text.slice(0, tr.changes.from) + tr.changes.insert + text.slice(tr.changes.to)
        docObj = { length: text.length, toString: () => text }
      },
    }
    const ctx = {
      docs,
      liveEditors: new Map([['note.md', liveView as never]]),
      editorCache: new Map(),
      pendingEditorInsert: {
        peekCursor: () => ({ from: 0, to: 0 }),
        peekRange: () => undefined,
        clearRange: () => undefined,
        queue: () => undefined,
      },
      openTabs: () => ['note.md'],
      currentStamp: () => stamp,
      activateTab: () => undefined,
    }
    const frozen = captureInsertTarget(ctx, 'note.md')
    expect(frozen?.bookmark).toEqual({ from: 0, to: 0 })
    const outcome = applyFrozenInsert(ctx, frozen!, 'TOP\n')
    expect(outcome.ok).toBe(true)
    expect(text).toBe('TOP\n# Title')
  })
})

describe('R4 @ mentions trigger & reconciliation edge cases', () => {
  const sample: FileCandidate = {
    fileId: 'f1',
    relativePath: 'notes/第一讲 导论.md',
    sourceVersion: 'v1',
    kind: 'markdown',
  }

  it('triggers after start, space, and CJK text; skips email, escape, inline code, and fences', () => {
    expect(detectMentionTrigger('@lec', 4)).toEqual({ from: 0, to: 4, query: 'lec' })
    expect(detectMentionTrigger('参考 @notes/a', 11)).toEqual({ from: 3, to: 11, query: 'notes/a' })
    expect(detectMentionTrigger('看下@第一讲', 6)).toEqual({ from: 2, to: 6, query: '第一讲' })
    expect(detectMentionTrigger('foo@bar.com', 11)).toBeNull()
    expect(detectMentionTrigger('\\@notmention', 12)).toBeNull()
    expect(detectMentionTrigger('`@code`', 6)).toBeNull()
    expect(detectMentionTrigger('```\n@inside', 11)).toBeNull()
    expect(detectMentionTrigger('```\nok\n```\n@after', 17)).toEqual({ from: 11, to: 17, query: 'after' })
  })

  it('quotes paths with spaces and shifts/invalidates spans cleanly on edits', () => {
    const inserted = insertMention('参考 @第一', [], { from: 3, to: 6, query: '第一' }, sample)
    expect(inserted.text).toBe('参考 @"notes/第一讲 导论.md" ')
    expect(inserted.mentions).toHaveLength(1)
    expect(inserted.mentions[0]?.token).toBe('@"notes/第一讲 导论.md"')

    // Editing before the mention shifts its offsets safely.
    const shifted = reconcileMentions(inserted.text, `请${inserted.text}`, inserted.mentions)
    expect(shifted).toHaveLength(1)
    expect(shifted[0]?.from).toBe(4)

    // Deleting a char inside the mention drops the binding cleanly.
    const brokenText = inserted.text.replace('第一讲', '第一')
    expect(reconcileMentions(inserted.text, brokenText, inserted.mentions)).toEqual([])
  })
})
