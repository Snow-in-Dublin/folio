import { describe, expect, it } from 'vitest'
import { buildBm25, documentsFrom, searchIndex, tokenize } from '../src/search.ts'
import type { ChunkResult, Transcript } from '@folio/shared'

describe('bm25', () => {
  it('ranks a mixed Chinese and English query toward the matching document', () => {
    const transcript: Transcript = {
      version: 1,
      source: 'external',
      segments: [
        { start: 1, end: 4, text: 'session 和 event 的设计理由是解耦' },
        { start: 10, end: 14, text: '今天天气不错' },
      ],
    }
    const chunk: ChunkResult = {
      version: 1,
      n: 0,
      start: 0,
      end: 20,
      keyPoints: [{ text: 'session event 用来解耦', anchor: 'folio://m/clip?t=1' }],
      onScreenText: [],
      terms: ['session'],
      frames: [],
    }
    const built = buildBm25('clip', documentsFrom('clip', transcript, [chunk]), '2026-10-28T00:00:00.000Z')
    const hits = searchIndex(built.index, 'session event 设计', 3)
    expect(hits[0]?.text).toContain('session')
    expect(hits[0]?.score).toBeGreaterThan(hits.at(-1)?.score ?? 0)
    expect(tokenize('解耦')).toEqual(['解耦'])
  })

  it('drops a document for another material and truncates an oversized excerpt', () => {
    const built = buildBm25('clip', [{
      id: 't0', materialId: 'clip', start: 0, end: 1, text: 'session 设计理由', source: 'transcript',
    }], '2026-10-28T00:00:00.000Z')
    const index = built.index as unknown as {
      documents: { id: string; materialId: string; start: number; end: number; text: string; source: string; length: number }[]
      postings: Record<string, { doc: number; tf: number }[]>
    }
    const long = '设计'.repeat(400)
    index.documents.push(
      { id: 'other', materialId: 'elsewhere', start: 0, end: 1, text: 'session 设计', source: 'transcript', length: 4 },
      { id: 'long', materialId: 'clip', start: 2, end: 3, text: long, source: 'transcript', length: 2 },
    )
    const n = index.documents.length
    index.postings['session'] = [...(index.postings['session'] ?? []), { doc: n - 2, tf: 5 }, { doc: n - 1, tf: 5 }]
    index.postings['设计'] = [...(index.postings['设计'] ?? []), { doc: n - 2, tf: 5 }, { doc: n - 1, tf: 5 }]
    const hits = searchIndex(built.index, 'session 设计', 20)
    expect(hits.some(hit => hit.materialId !== 'clip')).toBe(false)
    expect(hits.some(hit => hit.text.length > 300)).toBe(false)
    expect(hits.find(hit => hit.text.startsWith('设计'))?.text.length).toBe(300)
  })

  it('keeps postings aligned when a foreign document comes before real ones', () => {
    // Postings point at array positions. Dropping the foreign row instead of blanking it shifted
    // every later document, so a query for one passage returned a different passage.
    const index = {
      version: 1, algorithm: 'bm25', tokenizer: 't', tokenizerVersion: '1', builtAt: '2026-10-28T00:00:00.000Z', docCount: 3,
      materialId: 'clip', avgDocLength: 1,
      documents: [
        { id: 'x', materialId: 'elsewhere', start: 0, end: 1, text: 'foreign', source: 'transcript', length: 1 },
        { id: 'a', materialId: 'clip', start: 10, end: 11, text: 'alpha passage', source: 'transcript', length: 1 },
        { id: 'b', materialId: 'clip', start: 20, end: 21, text: 'beta passage', source: 'transcript', length: 1 },
      ],
      postings: { alpha: [{ doc: 1, tf: 1 }], beta: [{ doc: 2, tf: 1 }], foreign: [{ doc: 0, tf: 1 }] },
    } as unknown as Parameters<typeof searchIndex>[0]
    expect(searchIndex(index, 'alpha', 5).map(hit => hit.text)).toEqual(['alpha passage'])
    expect(searchIndex(index, 'beta', 5).map(hit => hit.text)).toEqual(['beta passage'])
    expect(searchIndex(index, 'foreign', 5)).toEqual([])
  })
})
