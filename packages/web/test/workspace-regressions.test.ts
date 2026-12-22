import { describe, expect, it } from 'vitest'
import { createEditorRuntime } from '../src/editor/cache.ts'
import { initialTree, treeReducer } from '../src/explorer/treeModel.ts'
import { checkEntryName, withDefaultExtension } from '../src/lib/files.ts'
import { activeCoveringCueIndex } from '../src/player/transcript.ts'
import { buildUploadSpecs } from '../src/uploads/uploadClient.ts'

describe('workspace and editor regressions', () => {
  it('buildUploadSpecs pairs video+subtitle only, never unrelated same-stem files', () => {
    const files = [
      new File(['a'], 'notes.md'),
      new File(['b'], 'notes.txt'),
      new File(['v'], 'lec1.mp4'),
      new File(['s'], 'lec1.srt'),
    ]
    const specs = buildUploadSpecs(files)
    expect(specs[0]?.pairId).toBeUndefined()
    expect(specs[1]?.pairId).toBeUndefined()
    expect(specs[2]?.pairId).toBe('pair-lec1')
    expect(specs[3]?.pairId).toBe('pair-lec1')
  })

  it('treeReducer.expand is idempotent when folder is already expanded', () => {
    const expanded = treeReducer(initialTree, { type: 'expand', dir: 'week1' })
    const again = treeReducer(expanded, { type: 'expand', dir: 'week1' })
    expect(again).toBe(expanded)
  })

  it('withDefaultExtension leaves empty strings empty and checkEntryName enforces UTF-8 255-byte limit', () => {
    expect(withDefaultExtension('')).toBe('')
    expect(withDefaultExtension('   ')).toBe('')
    expect(withDefaultExtension('课堂笔记')).toBe('课堂笔记.md')
    expect(checkEntryName('课'.repeat(86) + '.md', [])).toBe('too_long')
    expect(checkEntryName('课'.repeat(80) + '.md', [])).toBeNull()
  })

  it('activeCoveringCueIndex returns -1 during intro, silent gaps, and outro', () => {
    const cues = [
      { start: 10, end: 15, text: 'A' },
      { start: 30, end: 35, text: 'B' },
    ]
    expect(activeCoveringCueIndex(cues, 0)).toBe(-1)
    expect(activeCoveringCueIndex(cues, 12)).toBe(0)
    expect(activeCoveringCueIndex(cues, 20)).toBe(-1)
    expect(activeCoveringCueIndex(cues, 32)).toBe(1)
    expect(activeCoveringCueIndex(cues, 40)).toBe(-1)
  })

  it('pendingEditorInsert passes combined inserted length across double-queued inserts', () => {
    const { pendingEditorInsert } = createEditorRuntime()
    let seenLength = -1
    pendingEditorInsert.queue('note.md', 'FIRST\n', (_v, _f, _b, len) => {
      seenLength = len
    })
    pendingEditorInsert.queue('note.md', 'SECOND\n', (_v, _f, _b, len) => {
      seenLength = len
    })
    const taken = pendingEditorInsert.take('note.md')
    expect(taken?.text).toBe('FIRST\nSECOND\n')
    taken?.receipt?.({} as never, 0, '', taken.text.length)
    expect(seenLength).toBe('FIRST\nSECOND\n'.length)
  })
})
