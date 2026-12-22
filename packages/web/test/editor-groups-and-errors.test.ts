import { describe, expect, it } from 'vitest'
import { GatewayRequestError } from '../src/gateway/types.ts'
import { setMessages } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { describeError } from '../src/lib/errors.ts'
import { editorGroupsReducer, fromRecoveryTabs, initialEditorGroups, toRecoveryTabs } from '../src/state/editorGroups.ts'

setMessages(zhCN)

describe('dual-pane persistence (runtime IDs <-> 0-based indices)', () => {
  it('round-trips split, focus second, unsplit, and re-split with arbitrary runtime IDs', () => {
    let s = editorGroupsReducer(initialEditorGroups, { type: 'open', tab: 'a.md' })
    s = editorGroupsReducer(s, { type: 'open', tab: 'b.md' })
    s = editorGroupsReducer(s, { type: 'split' })
    s = editorGroupsReducer(s, { type: 'unsplit' })
    s = editorGroupsReducer(s, { type: 'split' })
    expect(s.groups.map(g => g.id)).toEqual([1, 3])
    expect(s.activeGroup).toBe(3)

    const persisted = toRecoveryTabs(s)
    expect(persisted).toEqual({
      groups: [
        { tabs: ['a.md'], active: 'a.md' },
        { tabs: ['b.md'], active: 'b.md' },
      ],
      activeGroup: 1,
    })

    const restored = fromRecoveryTabs(persisted)
    expect(restored.groups.map(g => g.tabs)).toEqual([['a.md'], ['b.md']])
    expect(restored.activeGroup).toBe(restored.groups[1]?.id)
  })

  it('clamps out-of-range activeGroup indices safely', () => {
    const restored = fromRecoveryTabs({
      groups: [{ tabs: ['a.md'], active: 'a.md' }],
      activeGroup: 5,
    })
    expect(restored.activeGroup).toBe(restored.groups[0]?.id)
  })
})

describe('unsupported error classification', () => {
  it('translates model listing capability gap without claiming a newer data format', () => {
    const msg = describeError(new GatewayRequestError('unsupported', 'the AI backend does not support model listing'))
    expect(msg).toBe('当前后端不支持全局模型列表')
    expect(msg).not.toContain('更新的数据')
  })

  it('keeps newer-format wording for real schema/version mismatches', () => {
    const msg = describeError(new GatewayRequestError('unsupported', 'manifest version 9 is newer'))
    expect(msg).toContain('当前版本读不了这份更新的数据')
  })
})
