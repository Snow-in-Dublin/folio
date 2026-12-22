import { describe, expect, it } from 'vitest'
import { buildUnifiedDiff, diffLines, formatUnifiedDiff, splitLines } from '../src/lib/diff.ts'

describe('splitLines', () => {
  it('drops the final line break and normalizes CRLF', () => {
    expect(splitLines('a\nb\n')).toEqual(['a', 'b'])
    expect(splitLines('a\r\nb')).toEqual(['a', 'b'])
    expect(splitLines('')).toEqual([])
    expect(splitLines('\n')).toEqual([''])
  })
})

describe('diffLines', () => {
  it('marks added, removed and unchanged lines with line numbers', () => {
    const lines = diffLines(['a', 'b', 'c'], ['a', 'x', 'c', 'd'])
    expect(lines.map(l => [l.kind, l.text, l.oldNo, l.newNo])).toEqual([
      ['context', 'a', 1, 1],
      ['removed', 'b', 2, null],
      ['added', 'x', null, 2],
      ['context', 'c', 3, 3],
      ['added', 'd', null, 4],
    ])
  })

  it('handles pure insertions and deletions', () => {
    expect(diffLines([], ['a']).map(l => l.kind)).toEqual(['added'])
    expect(diffLines(['a'], []).map(l => l.kind)).toEqual(['removed'])
    expect(diffLines([], [])).toEqual([])
  })

  it('keeps the longest common subsequence when lines move', () => {
    const lines = diffLines(['1', '2', '3', '4'], ['1', '3', '4', '2'])
    expect(lines.filter(l => l.kind === 'context').map(l => l.text)).toEqual(['1', '3', '4'])
    expect(lines.filter(l => l.kind !== 'context').map(l => `${l.kind}:${l.text}`)).toEqual(['removed:2', 'added:2'])
  })

  it('falls back to replace-all for huge changed sections instead of hanging', () => {
    const a = Array.from({ length: 3000 }, (_, i) => `old ${i}`)
    const b = Array.from({ length: 3000 }, (_, i) => `new ${i}`)
    const lines = diffLines(a, b)
    expect(lines.filter(l => l.kind === 'removed')).toHaveLength(3000)
    expect(lines.filter(l => l.kind === 'added')).toHaveLength(3000)
  })
})

describe('buildUnifiedDiff', () => {
  it('reports identical texts', () => {
    const diff = buildUnifiedDiff('same\n', 'same\n')
    expect(diff).toMatchObject({ identical: true, hunks: [], added: 0, removed: 0 })
  })

  it('treats a missing old text as a new file with only added lines', () => {
    const diff = buildUnifiedDiff(null, '# Title\n\nBody\n')
    expect(diff.isNewFile).toBe(true)
    expect(diff.added).toBe(3)
    expect(diff.removed).toBe(0)
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]).toMatchObject({ oldStart: 0, oldCount: 0, newStart: 1, newCount: 3 })
  })

  it('shows the mock backend edit as one removed and one added line with context', () => {
    const diff = buildUnifiedDiff('# Mock note\n\nOld line.\n', '# Mock note\n\nNew line from the mock backend.\n')
    expect(diff.added).toBe(1)
    expect(diff.removed).toBe(1)
    expect(diff.hunks).toHaveLength(1)
    expect(diff.hunks[0]?.lines.map(l => `${l.kind}:${l.text}`)).toEqual([
      'context:# Mock note',
      'context:',
      'removed:Old line.',
      'added:New line from the mock backend.',
    ])
  })

  it('splits distant changes into hunks and merges close ones', () => {
    const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
    const far = base.slice()
    far[1] = 'changed 2'
    far[27] = 'changed 28'
    const farDiff = buildUnifiedDiff(base.join('\n'), far.join('\n'), 3)
    expect(farDiff.hunks).toHaveLength(2)
    // one line of leading context (the change is on line 2) + the change + three lines after
    expect(farDiff.hunks[0]).toMatchObject({ oldStart: 1, oldCount: 5 })
    expect(farDiff.hunks[1]).toMatchObject({ oldStart: 25, oldCount: 6 })

    const near = base.slice()
    near[1] = 'changed 2'
    near[6] = 'changed 7'
    expect(buildUnifiedDiff(base.join('\n'), near.join('\n'), 3).hunks).toHaveLength(1)
  })

  it('formats a git-style patch', () => {
    const diff = buildUnifiedDiff('a\nb\n', 'a\nc\n')
    expect(formatUnifiedDiff('notes/a.md', diff)).toBe('--- a/notes/a.md\n+++ b/notes/a.md\n@@ -1,2 +1,2 @@\n a\n-b\n+c\n')
    expect(formatUnifiedDiff('x.md', buildUnifiedDiff(null, 'hi\n'))).toBe('--- /dev/null\n+++ b/x.md\n@@ -0,0 +1,1 @@\n+hi\n')
    expect(formatUnifiedDiff('x.md', buildUnifiedDiff('a', 'a'))).toBe('')
  })
})
