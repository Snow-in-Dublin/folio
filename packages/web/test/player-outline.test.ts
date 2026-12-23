import { describe, expect, it } from 'vitest'
import { buildChapters, chapterAt, chaptersByRow, chunksByRow, parseChunk, segmentFill, timelineSegments } from '../src/player/outline.ts'
import { preprocessBadge } from '../src/player/PaneToolStrip.tsx'
import { clampSplit, stackedStageHeight } from '../src/player/playerLayout.ts'
import { tooltipLeft } from '../src/player/ScrubTooltip.tsx'
import type { PreprocessStatus } from '../src/state/preprocess.ts'

const cues = [0, 10, 20].map(start => ({ start, end: start + 5, text: String(start) }))

describe('chapters', () => {
  const chapters = buildChapters([{ title: 'B', start: 12 }, { title: 'no start' }, { title: 'A', start: 2 }, { title: 'bad', start: Number.NaN }], 60)

  it('are ordered and end where the next one starts', () => {
    expect(chapters.map(({ index, title, start, end }) => [index, title, start, end])).toEqual([['01', 'A', 2, 12], ['02', 'B', 12, 60]])
    expect(buildChapters([{ title: 'A', start: 2 }], 0)[0]?.end).toBeUndefined()
  })

  it('are found by time; the first one also covers the lead-in', () => {
    expect(chapterAt(chapters, 0)?.title).toBe('A')
    expect(chapterAt(chapters, 12)?.title).toBe('B')
    expect(chapterAt([], 5)).toBeUndefined()
  })

  it('sit on the first cue after their start, one per row', () => {
    const late = buildChapters([{ title: 'A', start: 2 }, { title: 'A2', start: 3 }, { title: 'C', start: 90 }], 100)
    expect([...chaptersByRow(late, cues)].map(([row, chapter]) => [row, chapter.title])).toEqual([[1, 'A'], [2, 'C']])
    expect(chaptersByRow(late, []).size).toBe(0)
  })

  it('divide the timeline, with a lead-in before the first', () => {
    expect(timelineSegments(chapters, 60).map(({ id, start, end }) => [id, start, end])).toEqual([['lead', 0, 2], ['ch-0', 2, 12], ['ch-1', 12, 60]])
    expect(timelineSegments([], 60)).toEqual([{ id: 'full', start: 0, end: 60 }])
    expect(timelineSegments(chapters, 0)).toEqual([{ id: 'full', start: 0, end: 1 }])
    expect(segmentFill({ id: 'x', start: 20, end: 40 }, 100, 30)).toBe(50)
    expect(segmentFill({ id: 'x', start: 20, end: 40 }, 100, 10)).toBe(0)
    expect(segmentFill({ id: 'x', start: 20, end: 40 }, 100, 90)).toBe(100)
  })
})

describe('key points', () => {
  it('survive whatever the model wrote', () => {
    expect(parseChunk({ start: 8, keyPoints: [{ text: ' one ', anchor: 'folio://m/a?t=9.5' }, { text: 'two', anchor: 11 }, { text: 'three' }, { text: ' ' }, null], terms: ['a', 3], onScreenText: 'no' }, 4))
      .toEqual({ n: 4, start: 8, end: 8, keyPoints: [{ t: 9.5, text: 'one' }, { t: 11, text: 'two' }, { t: 8, text: 'three' }], terms: ['a'], onScreenText: [] })
  })

  it('share a row and skip empty chunks', () => {
    const chunk = (n: number, start: number, terms: string[]) => ({ n, start, end: start + 1, keyPoints: [], terms, onScreenText: [] })
    const rows = chunksByRow([chunk(1, 1, ['a']), chunk(2, 2, []), chunk(3, 3, ['b'])], cues)
    expect([...rows].map(([row, chunks]) => [row, chunks.map(item => item.n)])).toEqual([[1, [1, 3]]])
  })
})

describe('layout', () => {
  it('keeps room for both halves of the stacked view', () => {
    const base = { player: { width: 800, height: 900 }, controlsHeight: 64, splitRatio: 0.5, noSubtitles: false, aspect: 0 }
    expect(stackedStageHeight(base)).toBe(416)
    expect(stackedStageHeight({ ...base, splitRatio: 0.76, player: { width: 800, height: 400 } })).toBe(171)
    expect(stackedStageHeight({ ...base, noSubtitles: true })).toBe(450)
    expect(stackedStageHeight({ ...base, noSubtitles: true, aspect: 1 })).toBe(706)
    expect([clampSplit(0.1), clampSplit(0.51234), clampSplit(2)]).toEqual([0.3, 0.512, 0.76])
  })

  it('keeps the scrub preview inside the player', () => {
    expect(tooltipLeft(50, 1000)).toBe(50)
    expect(tooltipLeft(0, 1000)).toBeCloseTo(11.6)
    expect(tooltipLeft(100, 1000)).toBeCloseTo(88.4)
  })
})

it('ranks preprocessing states: failure, running, stale, done', () => {
  const job = (phase: string) => ({ phase, stages: [] }) as unknown as PreprocessStatus
  expect(preprocessBadge(job('failed'), true).tone).toBe('danger')
  expect(preprocessBadge(job('queued'), true)).toMatchObject({ tone: 'accent', running: true, label: '0%' })
  expect(preprocessBadge(job('done'), true).tone).toBe('warning')
  expect(preprocessBadge(job('done'), false).tone).toBe('success')
  expect(preprocessBadge(undefined, false).tone).toBeUndefined()
})
