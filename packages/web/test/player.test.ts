import { describe, expect, it } from 'vitest'
import { parseAnchor, formatTimestamp, parseTimestamp } from '@folio/shared'
import { readerContextFor } from '../src/agent/useChat.ts'
import { dispatchAnchor } from '../src/player/openAnchor.ts'
import { readPages, cueIndexAt, windowAround } from '../src/player/transcript.ts'
import type { Cue } from '../src/player/transcript.ts'
import { indexMaterials } from '../src/state/materials.ts'
import type { MaterialRow } from '../src/state/materials.ts'

const row = (id: string, path: string): MaterialRow => ({
  id,
  kind: 'video',
  path,
  title: path,
  addedAt: '2026-01-01T00:00:00.000Z',
  fingerprint: 'sha256:abc',
  stale: false,
})

describe('transcript window', () => {
  const cues: Cue[] = Array.from({ length: 100 }, (_, i) => ({ start: i * 2, end: i * 2 + 1.5, text: String(i) }))
  it('finds the cue covering the time, including overlaps and edges', () => {
    expect(cueIndexAt([], 1)).toBe(-1)
    expect(cueIndexAt(cues, 0).toString()).toBe('0')
    expect(cues[cueIndexAt(cues, 10)]?.text).toBe('5')
    expect(cues[cueIndexAt(cues, 10.2)]?.text).toBe('5')
    expect(cues[cueIndexAt(cues, 999)]?.text).toBe('99')
    const overlap: Cue[] = [
      { start: 1, end: 10, text: 'A' },
      { start: 3, end: 4, text: 'B' },
    ]
    expect(overlap[cueIndexAt(overlap, 1)]?.text).toBe('A')
    expect(overlap[cueIndexAt(overlap, 3)]?.text).toBe('B')
    expect(overlap[cueIndexAt(overlap, 4)]?.text).toBe('B')
    expect(overlap[cueIndexAt(overlap, 5)]?.text).toBe('A')
    expect(overlap[cueIndexAt(overlap, 10)]?.text).toBe('A')
    expect(overlap[cueIndexAt(overlap, 0)]?.text).toBe('A')
    expect(overlap[cueIndexAt(overlap, 11)]?.text).toBe('B')
    const shuffled: Cue[] = [
      { start: 3, end: 4, text: 'B' },
      { start: 1, end: 10, text: 'A' },
    ]
    expect(shuffled[cueIndexAt(shuffled, 5)]?.text).toBe('A')
  })
  it('windows a slice much smaller than the list', () => {
    const window = windowAround(2500, 2000, 80)
    expect(window.end - window.start).toBe(80)
    expect(window.start).toBeLessThanOrEqual(2000)
    expect(window.end).toBeGreaterThan(2000)
    expect(windowAround(10, 3, 80)).toEqual({ start: 0, end: 10 })
  })
})

describe('materials index', () => {
  it('maps path and id', () => {
    const index = indexMaterials([row('lec', '课/a.mp4'), row('b', 'b.mp4')])
    expect(index.byPath.get('课/a.mp4')?.id).toBe('lec')
    expect(index.byId.get('b')?.path).toBe('b.mp4')
  })
})

describe('openAnchor dispatch', () => {
  const index = indexMaterials([row('demo', '课/a.mp4')])
  it('seeks a known time anchor and refuses the rest', () => {
    const time = parseAnchor('folio://m/demo?t=750&end=790')
    expect(time && dispatchAnchor(time, index)).toEqual({ action: 'seek', jump: { kind: 'time', path: '课/a.mp4', materialId: 'demo', t: 750, end: 790 } })
    const missing = parseAnchor('folio://m/gone?t=1')
    expect(missing && dispatchAnchor(missing, index).action).toBe('missing')
    const page = parseAnchor('folio://m/demo?page=42')
    expect(page && dispatchAnchor(page, index)).toEqual({ action: 'seek', jump: { kind: 'page', path: '课/a.mp4', materialId: 'demo', page: 42 } })
  })
})

describe('reader context for video', () => {
  it('keeps notes as they were and adds video time', () => {
    expect(readerContextFor('笔记/第4讲.md', '选中')).toEqual({ file: '笔记/第4讲.md', title: '第4讲.md', kind: 'note', selection: '选中' })
    expect(readerContextFor('课/a.mp4', '一句', { materialId: 'lec', videoTime: 12.34 })).toEqual({
      file: '课/a.mp4',
      title: 'a.mp4',
      kind: 'video',
      materialId: 'lec',
      position: { t: 12.3 },
      selection: '一句',
    })
    expect(readerContextFor('课/a.mp4', '')?.selection).toBeUndefined()
    expect(readerContextFor('笔记/第4讲.md', '', { lastVideo: { materialId: 'lec', title: 'a.mp4', t: 12.34 } })).toMatchObject({
      kind: 'note',
      lastVideo: { materialId: 'lec', title: 'a.mp4', t: 12.3 },
    })
  })
})

describe('timestamps still round-trip', () => {
  it('formats 750 as 12:30', () => {
    expect(formatTimestamp(750)).toBe('12:30')
    expect(parseTimestamp('12:30')).toBe(750)
  })
})

describe('逐字稿分页和时间定位', () => {
  it('先发布首屏，读完第 51 页并保留排序前的行号', async () => {
    const published: Cue[][] = []
    await readPages(async (offset, revision) => {
      expect(revision).toBe(offset ? 'v1' : undefined)
      return {
        total: 100001, revision: 'v1', nextOffset: offset + 2000,
        segments: Array.from({ length: Math.min(2000, 100001 - offset) }, (_, n) =>
          ({ start: 100000 - offset - n, end: 100001, text: String(n + offset) })),
      }
    }, rows => published.push(rows), () => true)
    expect(published.map(rows => rows.length)).toEqual([2000, 100001])
    expect(published[1]?.[0]?.n).toBe(100000)
    expect(published[1]?.at(-1)?.n).toBe(0)
  })

  it('新版、迟到响应与游标停滞不会拼接旧行', async () => {
    const segments = [{ start: 0, end: 1, text: 'a' }]
    const page = { segments, revision: 'a', total: 2, nextOffset: 1 }
    const seen: number[] = []
    const publish = (rows: Cue[]) => seen.push(rows.length)
    await expect(readPages(async offset => offset ? { ...page, revision: 'b' } : page, publish, () => true)).rejects.toThrow(/版本/)
    await expect(readPages(async () => ({ ...page, nextOffset: 0 }), publish, () => true)).rejects.toThrow(/分页/)
    let active = true
    await readPages(async () => { active = false; return page }, publish, () => active)
    expect(seen).toEqual([1])
  })

  it('嵌套、同起点、边界和间隙与逐行查找一致', () => {
    const cues = Array.from({ length: 203 }, (_, n) => ({
      start: n >> 1, end: (n >> 1) + (n % 17 === 0 ? 12 : n % 3), text: String(n),
    }))
    for (let time = -1; time < 120; time += 0.25) {
      let index = -1
      cues.forEach((cue, n) => { if (cue.start <= time && cue.end >= time) index = n })
      if (index < 0) index = cues.findIndex(cue => cue.start > time)
      expect(cueIndexAt(cues, time)).toBe(index < 0 ? cues.length - 1 : index)
    }
  })
})
