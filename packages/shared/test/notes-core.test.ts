import { describe, expect, it } from 'vitest'
import {
  anchorMatchesTimeQuery,
  applyNonContiguousPatches,
  classifyBlockMerge,
  revertSinglePatch,
  scanMarkdownCitations,
  scanMarkdownImages,
  textHash,
} from '../src/index.ts'

describe('scanMarkdownCitations (T10 / T11)', () => {
  it('indexes real inline and reference-style links while ignoring code, comments, escapes, and duplicates kept distinct', () => {
    const md = [
      '# 第一章 进程',
      '真实链接：[10s](folio://m/lec_a?t=10) 和重复 [10s](folio://m/lec_a?t=10)。',
      '行内代码：`[fake](folio://m/lec_a?t=10)`',
      '转义：\\[escaped](folio://m/lec_a?t=10)',
      '注释：<!-- [comment](folio://m/lec_a?t=10) -->',
      '引用式：[refLink][k1]',
      '文档链接：[复习](../review/outline.md#资源共享)',
      '图片忽略：![board](assets/abc123.png)',
      '```md',
      '[fenced](folio://m/lec_a?t=10)',
      '```',
      '',
      '    [indented](folio://m/lec_a?t=10)',
      '',
      '[k1]: folio://m/lec_b?t=10&end=15',
    ].join('\n')

    const hits = scanMarkdownCitations(md)
    expect(hits).toHaveLength(4)
    expect(hits[0]).toMatchObject({ kind: 'anchor', line: 2, heading: '第一章 进程', anchor: { kind: 'time', materialId: 'lec_a', t: 10 } })
    expect(hits[1]).toMatchObject({ kind: 'anchor', line: 2, anchor: { kind: 'time', materialId: 'lec_a', t: 10 } })
    expect(hits[1]!.from).toBeGreaterThan(hits[0]!.from)
    expect(hits[2]).toMatchObject({ kind: 'anchor', line: 6, anchor: { kind: 'time', materialId: 'lec_b', t: 10, end: 15 } })
    expect(hits[3]).toMatchObject({ kind: 'relative_doc', line: 7, relTarget: '../review/outline.md', docFragment: '资源共享' })

    const images = scanMarkdownImages(md)
    expect(images).toHaveLength(1)
    expect(images[0]?.url).toBe('assets/abc123.png')
  })

  it('uses left-closed right-open interval semantics for time backlink queries', () => {
    const range = { kind: 'time' as const, materialId: 'lec_b', t: 10, end: 15 }
    const point = { kind: 'time' as const, materialId: 'lec_b', t: 10 }
    expect(anchorMatchesTimeQuery(range, { tSec: 10 })).toBe(true)
    expect(anchorMatchesTimeQuery(range, { tSec: 14.9 })).toBe(true)
    expect(anchorMatchesTimeQuery(range, { tSec: 15 })).toBe(false)
    expect(anchorMatchesTimeQuery(point, { tSec: 10 })).toBe(true)
    expect(anchorMatchesTimeQuery(point, { tSec: 12 })).toBe(false)
    expect(anchorMatchesTimeQuery(range, { fromSec: 14, toSec: 20 })).toBe(true)
    expect(anchorMatchesTimeQuery(range, { fromSec: 15, toSec: 20 })).toBe(false)
  })
})

describe('non-contiguous patch engine and 3-way block merge (T21–T24)', () => {
  it('applies selected non-contiguous spans with CRLF + emoji verbatim outside ranges and supports single-slot revert', () => {
    const original = '标题 🚀\r\n段落一：旧A\r\n中间未选 🌿 保持\r\n段落二：旧B\r\n结尾\r\n'
    const aStart = original.indexOf('旧A')
    const bStart = original.indexOf('旧B')
    const res = applyNonContiguousPatches(original, [
      { slotId: 's1', from: aStart, to: aStart + 2, expectedHash: textHash('旧A'), replacement: '新甲' },
      { slotId: 's2', from: bStart, to: bStart + 2, expectedHash: textHash('旧B'), replacement: '新乙' },
    ])
    expect(res.text).toBe('标题 🚀\r\n段落一：新甲\r\n中间未选 🌿 保持\r\n段落二：新乙\r\n结尾\r\n')

    // Revert only slot s1; slot s2 remains updated.
    const reverted = revertSinglePatch(res.text, res.applied[0]!)
    expect(reverted.text).toBe('标题 🚀\r\n段落一：旧A\r\n中间未选 🌿 保持\r\n段落二：新乙\r\n结尾\r\n')

    // Overlapping and stale edits are rejected.
    expect(() =>
      applyNonContiguousPatches(original, [
        { slotId: 'o1', from: 0, to: 4, expectedHash: textHash(original.slice(0, 4)), replacement: 'x' },
        { slotId: 'o2', from: 3, to: 6, expectedHash: textHash(original.slice(3, 6)), replacement: 'y' },
      ]),
    ).toThrow(/overlap/)
    expect(() =>
      applyNonContiguousPatches(original, [
        { slotId: 'st', from: aStart, to: aStart + 2, expectedHash: 'deadbeef', replacement: 'z' },
      ]),
    ).toThrow(/changed/)
  })

  it('classifies 3-way B/L/G merges accurately', () => {
    expect(classifyBlockMerge({ baseText: 'B', liveText: 'B', generatedText: 'B', matchCount: 1 })).toBe('unchanged')
    expect(classifyBlockMerge({ baseText: 'B', liveText: 'B', generatedText: 'G', matchCount: 1 })).toBe('clean_update')
    expect(classifyBlockMerge({ baseText: 'B', liveText: 'L', generatedText: 'G', matchCount: 1 })).toBe('user_modified')
    expect(classifyBlockMerge({ baseText: 'B', liveText: null, generatedText: 'G', matchCount: 0 })).toBe('user_deleted')
    expect(classifyBlockMerge({ baseText: 'B', liveText: 'B', generatedText: 'G', matchCount: 2 })).toBe('ambiguous_location')
    expect(classifyBlockMerge({ baseText: 'B', liveText: 'B', generatedText: 'G', matchCount: 1, sourceMissing: true })).toBe('source_missing')
  })
})
