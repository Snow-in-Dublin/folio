import { describe, expect, it } from 'vitest'
import { GatewayRequestError } from '../src/gateway/types.ts'
import { buildLandmarks, landmarkTarget } from '../src/player/landmarks.ts'
import { EMPTY_TRANSCRIPT, loadTranscript } from '../src/player/loadTranscript.ts'
import type { SidecarSubtitles, TranscriptState } from '../src/player/loadTranscript.ts'
import { toMarkdownTranscript, toSrt } from '../src/player/subtitleExport.ts'
import { findCues } from '../src/player/transcript.ts'
import type { Cue, TranscriptPage } from '../src/player/transcript.ts'
import { backlinkQuery } from '../src/player/useBacklinks.ts'

const cue = (start: number, text = `at ${start}`): Cue => ({ start, end: start + 1, text })

async function load(requestPage: (offset: number) => Promise<TranscriptPage>, sidecar: SidecarSubtitles | Error = { segments: [] }, current = () => true) {
  let state: TranscriptState = EMPTY_TRANSCRIPT
  const revisions: (string | undefined)[] = []
  await loadTranscript({
    requestPage,
    requestSidecar: async () => {
      if (sidecar instanceof Error) throw sidecar
      return sidecar
    },
    publish: patch => {
      state = { ...state, ...patch }
      revisions.push(state.revision)
    },
    current,
  })
  return { state, revisions }
}

const refuse = (code: string) => async (): Promise<TranscriptPage> => { throw new GatewayRequestError(code as never, code) }

describe('loading a transcript', () => {
  it('publishes the first page early but the revision only when it is complete', async () => {
    const all = [cue(0), cue(2), cue(4)]
    const { state, revisions } = await load(async offset => offset === 0
      ? { revision: 'r1', segments: all.slice(0, 2), total: 3, nextOffset: 2 }
      : { revision: 'r1', segments: all.slice(2), total: 3 })
    expect(revisions).toEqual([undefined, 'r1'])
    expect(state.cues?.map(item => item.n)).toEqual([0, 1, 2])
    expect(state.fallback).toBe('none')
  })

  it('falls back to the subtitle file, sorted, and says why', async () => {
    const { state } = await load(refuse('corrupt'), { segments: [cue(5), cue(1)] })
    expect(state).toMatchObject({ fallback: 'corrupt', total: 2, revision: undefined })
    expect(state.cues?.map(item => item.start)).toEqual([1, 5])
  })

  it('looks for a subtitle file when the processed transcript is empty', async () => {
    const empty = async (): Promise<TranscriptPage> => ({ revision: 'r1', segments: [], total: 0 })
    expect((await load(empty, { segments: [cue(1)] })).state).toMatchObject({ fallback: 'not_ready', total: 1 })
    expect((await load(empty, { segments: [], error: 'too_large' })).state).toMatchObject({ cues: [], fallback: 'none', sidecarError: 'too_large' })
  })

  it('reports a failed subtitle request instead of loading forever', async () => {
    await expect(load(async () => ({ revision: 'r1', segments: [], total: 0 }), new Error('offline'))).rejects.toThrow('offline')
    await expect(load(refuse('internal'))).rejects.toThrow('internal')
  })

  it('publishes nothing once a newer load started', async () => {
    let current = true
    const { revisions } = await load(async () => {
      current = false
      return { revision: 'r1', segments: [cue(0)], total: 1 }
    }, undefined, () => current)
    expect(revisions).toEqual([])
  })
})

describe('transcript search', () => {
  const cues = [cue(0, 'Alpha'), cue(2, 'beta'), cue(4, 'ALPHABET')]
  it('ignores case and surrounding space', () => {
    expect(findCues(cues, ' alpha ')).toEqual([0, 2])
    expect(findCues(cues, '  ')).toEqual([])
  })

  it('marks chapters and matches on the scrollbar', () => {
    const chapter = { id: 'ch-0', index: '01', title: 'Intro', start: 0 }
    const marks = buildLandmarks({ cues, chapterRows: new Map([[0, chapter]]), currentChapterId: 'ch-0', matches: [0, 2], matchPosition: 1 })
    expect(marks.map(mark => [mark.id, mark.active])).toEqual([['ch:ch-0', true], ['sm:0', false], ['sm:2', true]])
    expect(marks.map(mark => landmarkTarget(mark.id))).toEqual([{ kind: 'chapter', id: 'ch-0' }, { kind: 'cue', row: 0 }, { kind: 'cue', row: 2 }])
  })
})

it('exports SRT and Markdown', () => {
  const cues = [{ start: 3661.5, end: 3662.25, text: 'hello' }, { start: 3670, end: 3671, text: 'bye' }]
  expect(toSrt(cues)).toBe('1\n01:01:01,500 --> 01:01:02,250\nhello\n\n2\n01:01:10,000 --> 01:01:11,000\nbye\n')
  expect(toMarkdownTranscript(cues.slice(0, 1), 'Talk', 'm1')).toBe('# Talk\n\n- [1:01:01](folio://m/m1?t=3661.5) hello\n')
})

it('limits backlinks to a moment or to the seconds around it', () => {
  expect(backlinkQuery('all', 40)).toEqual({})
  expect(backlinkQuery('time', 40)).toEqual({ tSec: 40 })
  expect(backlinkQuery('window', 5)).toEqual({ fromSec: 0, toSec: 20 })
})
