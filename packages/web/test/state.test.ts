import { describe, expect, it } from 'vitest'
import { activeTabOf, allTabs, editorGroupsReducer, initialEditorGroups, parseEditorGroups, presetTabId } from '../src/state/editorGroups.ts'
import type { EditorAction, EditorGroupsState } from '../src/state/editorGroups.ts'
import { fitLayout, splitGeometry, viewportReducer, LAYOUT_LIMITS, defaultLayout, layoutReducer, loadLayout, sanitizeLayout, saveLayout } from '../src/state/layout.ts'
import { checkEntryName, fileKind, looksBinary, movePath, sortEntries, withDefaultExtension } from '../src/lib/files.ts'
import { readJson, writeJson } from '../src/lib/storage.ts'
import type { FsEntry } from '../src/gateway/types.ts'

const run = (actions: EditorAction[], from: EditorGroupsState = initialEditorGroups): EditorGroupsState => actions.reduce(editorGroupsReducer, from)
const open = (...tabs: string[]): EditorAction[] => tabs.map(tab => ({ type: 'open', tab }))

describe('editor groups', () => {
  it('opens tabs in the focused group and focuses an already open file instead of duplicating it', () => {
    const state = run([...open('a.md', 'b.md'), { type: 'open', tab: 'a.md' }])
    expect(state.groups[0]).toMatchObject({ tabs: ['a.md', 'b.md'], active: 'a.md' })
    expect(allTabs(state)).toEqual(['a.md', 'b.md'])
  })

  it('returns the exact same state reference on no-op focusGroup, activate, and open actions', () => {
    const state = run(open('a.md', 'b.md'))
    expect(editorGroupsReducer(state, { type: 'focusGroup', group: state.activeGroup })).toBe(state)
    expect(editorGroupsReducer(state, { type: 'activate', tab: 'b.md' })).toBe(state)
    expect(editorGroupsReducer(state, { type: 'open', tab: 'b.md' })).toBe(state)
  })

  it('closing the active tab activates its right neighbour, else the left one', () => {
    const base = run([...open('a', 'b', 'c'), { type: 'activate', tab: 'b' }])
    expect(activeTabOf(run([{ type: 'close', tab: 'b' }], base))).toBe('c')
    expect(activeTabOf(run([{ type: 'close', tab: 'c' }], run([{ type: 'activate', tab: 'c' }], base)))).toBe('b')
    expect(activeTabOf(run([{ type: 'close', tab: 'a' }, { type: 'close', tab: 'b' }, { type: 'close', tab: 'c' }], base))).toBeNull()
  })

  it('splitting moves the active tab to a new right group; a lone tab leaves an empty group to open files in', () => {
    const several = run([...open('a', 'b'), { type: 'split' }])
    expect(several.groups.map(g => g.tabs)).toEqual([['a'], ['b']])
    expect(several.activeGroup).toBe(several.groups[1]?.id)

    const lone = run([...open('a'), { type: 'split' }])
    expect(lone.groups.map(g => g.tabs)).toEqual([['a'], []])
    expect(run([{ type: 'open', tab: 'c' }], lone).groups.map(g => g.tabs)).toEqual([['a'], ['c']])
    expect(run([{ type: 'split' }], lone).groups).toHaveLength(2) // at most two groups
  })

  it('an emptied second group disappears, and unsplit merges everything into the first', () => {
    const split = run([...open('a', 'b'), { type: 'split' }])
    expect(run([{ type: 'close', tab: 'b' }], split).groups).toHaveLength(1)
    const merged = run([{ type: 'unsplit' }], split)
    expect(merged.groups).toHaveLength(1)
    expect(merged.groups[0]?.tabs).toEqual(['a', 'b'])
    expect(activeTabOf(merged)).toBe('b')
  })

  it('moves a tab to the other group', () => {
    const split = run([...open('a', 'b', 'c'), { type: 'split' }]) // [[a, b], [c]]
    const moved = run([{ type: 'moveToOther', tab: 'a' }], split)
    expect(moved.groups.map(g => g.tabs)).toEqual([['b'], ['c', 'a']])
    expect(activeTabOf(moved)).toBe('a')
    // Moving the only tab of a group removes the group.
    expect(run([{ type: 'moveToOther', tab: 'c' }], split).groups.map(g => g.tabs)).toEqual([['a', 'b', 'c']].map(() => ['a', 'b', 'c']))
  })

  it('follows renames of files and folders and closes tabs under a deleted path', () => {
    const presetTab = presetTabId('default')
    const state = run(open('dir/a.md', 'dir/sub/b.md', 'other.md', presetTab))
    const renamed = run([{ type: 'rename', from: 'dir', to: 'moved' }], state)
    expect(allTabs(renamed)).toEqual(['moved/a.md', 'moved/sub/b.md', 'other.md', presetTab])
    const deleted = run([{ type: 'closeUnder', path: 'dir' }], state)
    expect(allTabs(deleted)).toEqual(['other.md', presetTab])
    expect(activeTabOf(deleted)).not.toBeNull()
    // A path that merely starts with the same letters is not inside.
    expect(allTabs(run([{ type: 'closeUnder', path: 'di' }], state))).toHaveLength(4)
  })

  it('restores saved tabs, ignoring anything malformed', () => {
    const state = run([...open('a', 'b'), { type: 'split' }])
    expect(parseEditorGroups(JSON.parse(JSON.stringify(state)))).toMatchObject({ groups: [{ tabs: ['a'] }, { tabs: ['b'] }] })
    expect(parseEditorGroups(null)).toBe(initialEditorGroups)
    expect(parseEditorGroups({ groups: 'nope' })).toBe(initialEditorGroups)
    expect(parseEditorGroups({ groups: [{ tabs: [1, 'x', 'x'], active: 'zzz' }] }).groups[0]).toMatchObject({ tabs: ['x'], active: 'x' })
    expect(parseEditorGroups({ groups: [{ tabs: [] }, { tabs: [] }, { tabs: [] }] })).toBe(initialEditorGroups)
  })
})

describe('layout', () => {
  it('toggles the side panel when its activity is clicked again, and opens it when another is picked', () => {
    let state = layoutReducer(defaultLayout, { type: 'activity', activity: 'explorer' })
    expect(state.sideOpen).toBe(false)
    state = layoutReducer(state, { type: 'activity', activity: 'settings' })
    expect(state).toMatchObject({ activity: 'settings', sideOpen: true })
  })

  it('opens an activity without closing it when it is already showing', () => {
    const open = layoutReducer(defaultLayout, { type: 'showActivity', activity: 'library' })
    expect(open).toMatchObject({ activity: 'library', sideOpen: true })
    expect(layoutReducer(open, { type: 'showActivity', activity: 'library' })).toBe(open)
    const hidden = { ...open, sideOpen: false }
    expect(layoutReducer(hidden, { type: 'showActivity', activity: 'library' }).sideOpen).toBe(true)
  })

  it('clamps widths and the split ratio', () => {
    const { side, agent, split } = LAYOUT_LIMITS
    expect(layoutReducer(defaultLayout, { type: 'sideWidth', width: 5 }).sideWidth).toBe(side.min)
    expect(layoutReducer(defaultLayout, { type: 'sideWidth', width: 5000 }).sideWidth).toBe(side.max)
    expect(layoutReducer(defaultLayout, { type: 'agentWidth', width: 300.4 }).agentWidth).toBe(300)
    expect(layoutReducer(defaultLayout, { type: 'agentWidth', width: 1 }).agentWidth).toBe(agent.min)
    expect(layoutReducer(defaultLayout, { type: 'splitRatio', ratio: 0.99 }).splitRatio).toBe(split.max)
  })

  it('sanitizes whatever localStorage holds', () => {
    expect(sanitizeLayout(undefined)).toBe(defaultLayout)
    expect(sanitizeLayout('x')).toBe(defaultLayout)
    expect(sanitizeLayout({ sideWidth: 'wide', agentOpen: 'yes', activity: 'nope', agentWidth: 9999, splitRatio: NaN })).toEqual({
      ...defaultLayout,
      agentWidth: LAYOUT_LIMITS.agent.max,
    })
    expect(sanitizeLayout({ ...defaultLayout, sideWidth: 300, agentOpen: false, activity: 'settings' })).toMatchObject({ sideWidth: 300, agentOpen: false, activity: 'settings' })
  })

  it('round-trips through a store and survives a store that throws', () => {
    const data = new Map<string, string>()
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }
    saveLayout({ ...defaultLayout, sideWidth: 333 }, store)
    expect(loadLayout(store).sideWidth).toBe(333)
    const broken = {
      getItem: (): string | null => {
        throw new Error('denied')
      },
      setItem: (): void => {
        throw new Error('quota')
      },
    }
    expect(loadLayout(broken)).toBe(defaultLayout)
    expect(() => saveLayout(defaultLayout, broken)).not.toThrow()
    expect(readJson('k', undefined)).toBeUndefined()
    expect(() => writeJson('k', 1, undefined)).not.toThrow()
    data.set('bad', '{not json')
    expect(readJson('bad', store)).toBeUndefined()
  })
})

describe('file helpers', () => {
  it('classifies files by extension', () => {
    expect(fileKind('笔记/第4讲.md')).toBe('markdown')
    expect(fileKind('a/B.MD')).toBe('markdown')
    expect(['x.mp4', 'x.flv', 'x.mkv', 'x.wmv', 'x.ogv'].map(fileKind)).toEqual(['video', 'video', 'video', 'video', 'video'])
    expect(fileKind('x.pdf')).toBe('pdf')
    expect(fileKind('x.epub')).toBe('epub')
    expect(fileKind('x.png')).toBe('image')
    expect(fileKind('x.mp3')).toBe('audio')
    expect(fileKind('x.zip')).toBe('binary')
    expect(fileKind('notes.txt')).toBe('text')
    expect(fileKind('.gitignore')).toBe('text')
    expect(fileKind('Makefile')).toBe('text')
  })

  it('moves paths for renames', () => {
    expect(movePath('a/b.md', 'a', 'z')).toBe('z/b.md')
    expect(movePath('a', 'a', 'z')).toBe('z')
    expect(movePath('ab/c.md', 'a', 'z')).toBe('ab/c.md')
  })

  it('validates names', () => {
    expect(checkEntryName('', [])).toBe('empty')
    expect(checkEntryName('   ', [])).toBe('empty')
    expect(checkEntryName('..', [])).toBe('dots')
    expect(checkEntryName('a/b', [])).toBe('separator')
    expect(checkEntryName('a\\b', [])).toBe('separator')
    expect(checkEntryName('a\u0000b', [])).toBe('control')
    expect(checkEntryName('x'.repeat(256), [])).toBe('too_long')
    expect(checkEntryName('Notes.md', ['notes.md'])).toBe('exists')
    expect(checkEntryName('notes.md', ['notes.md'], 'notes.md')).toBeNull() // renaming to itself
    expect(checkEntryName('第4讲.md', ['第3讲.md'])).toBeNull()
  })

  it('adds .md to names without an extension and sorts folders first, naturally', () => {
    expect(withDefaultExtension('笔记')).toBe('笔记.md')
    expect(withDefaultExtension('a.txt')).toBe('a.txt')
    const entry = (name: string, type: FsEntry['type']): FsEntry => ({ name, path: name, type, size: 0, mtimeMs: 0 })
    const sorted = sortEntries([entry('第10讲.md', 'file'), entry('第3讲.md', 'file'), entry('样本', 'dir'), entry('a.md', 'file'), entry('资料', 'dir')]).map(e => e.name)
    expect(sorted.slice(0, 2).sort()).toEqual(['样本', '资料'].sort()) // folders first
    expect(sorted.indexOf('第3讲.md')).toBeLessThan(sorted.indexOf('第10讲.md')) // 3 before 10
    expect(sorted.indexOf('样本')).toBeLessThan(sorted.indexOf('a.md'))
    expect(looksBinary('a\u0000b')).toBe(true)
    expect(looksBinary('文本')).toBe(false)
  })
})

describe('temporary editor layout', () => {
  it('accounts for the divider and both sides of the saved ratio', () => {
    expect(splitGeometry(720, .5).fits).toBe(false)
    expect(splitGeometry(721, .5).fits).toBe(true)
    for (const ratio of [.2, .8]) {
      expect(splitGeometry(1800, ratio).fits).toBe(false)
      expect(splitGeometry(1801, ratio).fits).toBe(true)
    }
  })
  it('keeps mobile changes out of desktop preferences', () => {
    let state = fitLayout(defaultLayout, 390)
    expect(state.current.sideOpen || state.current.agentOpen).toBe(false)
    state = viewportReducer(state, { type: 'activity', activity: 'settings' })
    state = viewportReducer(state, { type: 'sideWidth', width: 301 })
    expect(viewportReducer(state, { type: 'fitViewport', width: 1600 }).current).toEqual(defaultLayout)
  })
})
