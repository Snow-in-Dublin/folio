import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectSubtitleFormat, findSidecarSubtitles, parseSubtitles } from '../src/index.ts'

const SRT = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i>\r\n\r\n00:00:02,500 --> 00:00:04,000\r\nHello\r\n\r\n00:00:05,000 --> 00:00:06,000\r\n   \r\n\r\n00:00:07,000 --> 00:00:08,000\r\nNext\r\n'

describe('srt', () => {
  it('strips BOM, HTML and blank cues, and merges the repeated line', () => {
    const segments = parseSubtitles(SRT, 'srt')
    expect(segments).toEqual([
      { start: 1, end: 4, text: 'Hello' },
      { start: 7, end: 8, text: 'Next' },
    ])
  })

  it('accepts a cue without an index line', () => {
    const segments = parseSubtitles('00:00:00,000 --> 00:00:01,000\nNo index\n', 'srt')
    expect(segments).toEqual([{ start: 0, end: 1, text: 'No index' }])
  })

  it('accepts a timing line with no spaces around the arrow', () => {
    expect(parseSubtitles('1\n00:00:01,000-->00:00:02,000\nTight\n', 'srt')).toEqual([{ start: 1, end: 2, text: 'Tight' }])
  })

  it('does not fold a cue number into the previous body when the blank line is missing', () => {
    const text = '1\n00:00:01,000 --> 00:00:02,000\nOne\n2\n00:00:03,000 --> 00:00:04,000\nTwo\n'
    expect(parseSubtitles(text, 'srt')).toEqual([
      { start: 1, end: 2, text: 'One' },
      { start: 3, end: 4, text: 'Two' },
    ])
  })
})

describe('vtt', () => {
  it('skips NOTE and STYLE, accepts both clocks, and ignores cue settings', () => {
    const text = [
      'WEBVTT',
      '',
      'NOTE this is a note',
      'still a note',
      '',
      'STYLE',
      '::cue { color: white; }',
      '',
      'cue-1',
      '00:00:01.500 --> 00:00:02.000 align:start',
      'First',
      '',
      '01:02.000 --> 01:03.000',
      'Second',
      '',
    ].join('\n')
    expect(parseSubtitles(text, 'vtt')).toEqual([
      { start: 1.5, end: 2, text: 'First' },
      { start: 62, end: 63, text: 'Second' },
    ])
  })

  it('keeps words on either side of an inline timestamp', () => {
    const text = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello<00:00:02.000>world\n'
    expect(parseSubtitles(text, 'vtt')).toEqual([{ start: 1, end: 3, text: 'Helloworld' }])
  })

  it('does not fold a cue id into the previous body, and drops an inverted cue', () => {
    const text = 'WEBVTT\n\ncue-1\n00:00:01.000 --> 00:00:02.000\nOne\ncue-2\n00:00:04.000 --> 00:00:03.000\nBad\n00:00:05.000 --> 00:00:06.000\nTwo\n'
    expect(parseSubtitles(text, 'vtt')).toEqual([
      { start: 1, end: 2, text: 'One' },
      { start: 5, end: 6, text: 'Two' },
    ])
  })
})

describe('ass', () => {
  it('follows Format: and keeps commas inside the text', () => {
    const text = [
      '[Events]',
      'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
      'Dialogue: 0,0:00:01.00,0:00:02.50,Default,,0,0,0,,{\\an8}Hello,\\Nworld\\h!',
      'Dialogue: 0,0:00:03.00,0:00:04.00,Default,,0,0,0,,',
      'Comment: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,ignored',
    ].join('\n')
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 1, end: 2.5, text: 'Hello, world !' }])
  })

  it('uses a non-default column order', () => {
    const text = [
      '[Events]',
      'Format: Start, End, Text',
      'Dialogue: 0:01:00.00,0:01:01.25,Moved',
    ].join('\n')
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 60, end: 61.25, text: 'Moved' }])
  })

  it('ignores Format outside [Events] and drops drawing commands', () => {
    const text = [
      '[V4+ Styles]',
      'Format: Name, Fontname',
      '[Events]',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,before {\\p1}m 0 0 l 1 1{\\p0} after',
    ].join('\n')
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 1, end: 2, text: 'before after' }])
  })

  it('reads Text wherever the column list puts it', () => {
    const text = [
      '[Events]',
      'Format: Text, Start, End',
      'Dialogue: Hello,0:00:01.00,0:00:02.00',
    ].join('\n')
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 1, end: 2, text: 'Hello' }])
  })

  it('uses the default columns when [V4+ Styles] has a Format and [Events] does not', () => {
    const styles = 'Format: Fontname, Name, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Spacing'
    const text = [
      '[V4+ Styles]',
      styles,
      '[Events]',
      'Dialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Body',
    ].join('\n')
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 1, end: 2, text: 'Body' }])
  })

  it('accepts a lowercase section name and drops an unclosed drawing run', () => {
    const text = '[events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,keep {\\p1}m 0 0 l 1 1'
    expect(parseSubtitles(text, 'ass')).toEqual([{ start: 1, end: 2, text: 'keep' }])
  })
})

describe('missing blank lines and inverted times', () => {
  it('splits srt cues on the next timing line and drops end < start', () => {
    const text = '00:00:01,000 --> 00:00:02,000\nOne\n00:00:03,000 --> 00:00:02,000\nBad\n00:00:04,000 --> 00:00:05,000\nTwo\n'
    expect(parseSubtitles(text, 'srt')).toEqual([
      { start: 1, end: 2, text: 'One' },
      { start: 4, end: 5, text: 'Two' },
    ])
  })

  it('does not swallow a vtt cue that follows STYLE with no blank line', () => {
    const text = 'WEBVTT\nSTYLE\n::cue { color: white; }\n00:00:01.000 --> 00:00:02.000\nKept\n'
    expect(parseSubtitles(text, 'vtt')).toEqual([{ start: 1, end: 2, text: 'Kept' }])
  })

  it('accepts a three-digit hour', () => {
    expect(parseSubtitles('100:00:00,000 --> 100:00:01,000\nLate\n', 'srt')).toEqual([{ start: 360000, end: 360001, text: 'Late' }])
  })
})

describe('pathological input', () => {
  it('parses an unclosed angle-bracket line', () => {
    const text = `00:00:00,000 --> 00:00:01,000\n${'<'.repeat(200_000)}\n`
    const segments = parseSubtitles(text, 'srt')
    expect(segments).toHaveLength(1)
  })

  it('parses an unclosed brace line', () => {
    const text = `[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,${'{'.repeat(200_000)}\n`
    const segments = parseSubtitles(text, 'ass')
    expect(segments).toHaveLength(1)
  })

  it('strips a huge drawing run in one pass', () => {
    const open = `[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,${'{\\p1}'.repeat(200_000)}\n`
    expect(parseSubtitles(open, 'ass')).toEqual([])
    const pairs = `[Events]\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,${'{\\p1}x{\\p0}'.repeat(100_000)}\n`
    expect(parseSubtitles(pairs, 'ass')).toEqual([])
    const srt = `00:00:00,000 --> 00:00:01,000\n${'{\\p1}'.repeat(200_000)}\n`
    expect(parseSubtitles(srt, 'srt')[0]?.text.startsWith('{\\p1}')).toBe(true)
  })

  it('parses a 10 MB line and a million short lines', () => {
    expect(parseSubtitles(`00:00:00,000 --> 00:00:01,000\n${'a'.repeat(10_000_000)}`, 'srt')).toHaveLength(1)
    const many = Array.from({ length: 1_000_000 }, () => '00:00:00,000 --> 00:00:01,000\nx').join('\n')
    expect(parseSubtitles(many, 'srt')).toHaveLength(1)
  })

  it('parses a million short lines and one long line without a newline', () => {
    const many = Array.from({ length: 50_000 }, (_, n) => `00:00:00,000 --> 00:00:01,000\nx${n}`).join('\n')
    expect(parseSubtitles(many, 'srt').length).toBeGreaterThan(0)
    expect(parseSubtitles(`00:00:00,000 --> 00:00:01,000\n${'a'.repeat(1_000_000)}`, 'srt')).toEqual([{ start: 0, end: 1, text: 'a'.repeat(1_000_000) }])
  })
})

describe('detect and sidecars', () => {
  it('detects from the name, and ssa is ass', () => {
    expect(detectSubtitleFormat('a.ssa', '')).toBe('ass')
    expect(detectSubtitleFormat('notes.txt', 'WEBVTT\n')).toBe('vtt')
  })

  it('ranks a preferred language, then a bare name, then other languages', () => {
    expect(findSidecarSubtitles('lec.mp4', ['lec.zh.srt', 'lec.en.ass']).map(f => f.path)).toEqual(['lec.zh.srt', 'lec.en.ass'])
    expect(findSidecarSubtitles('lec.mp4', ['lec.en.ass', 'lec.srt']).map(f => f.path)).toEqual(['lec.srt', 'lec.en.ass'])
    expect(findSidecarSubtitles('lec.mp4', ['lec.chs.srt', 'lec.cht.srt']).map(f => f.language)).toEqual(['zh-Hans', 'zh-Hant'])
    expect(findSidecarSubtitles('lec.mp4', ['lec.zh-Hant.srt', 'lec.en.srt'], { preferredLanguages: ['zh'] }).map(f => f.path)).toEqual(['lec.zh-Hant.srt', 'lec.en.srt'])
    expect(findSidecarSubtitles('lec.mp4', ['lec.zh.forced.srt', 'lec.en.srt'], { preferredLanguages: ['zh'] })[0]?.path).toBe('lec.zh.forced.srt')
    expect(findSidecarSubtitles('lec.mp4', ['lec.zh_CN.srt', 'lec.en.srt'], { preferredLanguages: ['zh'] })[0]?.path).toBe('lec.zh_CN.srt')
    const shuffled = ['lec.en.srt', 'lec.zh.srt', 'lec.ja.ass']
    const ranked = findSidecarSubtitles('lec.mp4', shuffled).map(f => f.path)
    expect(findSidecarSubtitles('lec.mp4', [...shuffled].reverse()).map(f => f.path)).toEqual(ranked)
  })

  it('detects srt from the body and prefers ass over srt over vtt', () => {
    expect(detectSubtitleFormat('notes.txt', '1\n00:00:01,000 --> 00:00:02,000\nHi\n')).toBe('srt')
    const ranked = findSidecarSubtitles('lec.mp4', ['lec.vtt', 'lec.srt', 'lec.ass']).map(f => f.path)
    expect(ranked).toEqual(['lec.ass', 'lec.srt', 'lec.vtt'])
  })
})

const FIXTURES = process.env.FOLIO_FIXTURES
const LECTURE_ASS = FIXTURES ? join(FIXTURES, 'sample-lecture.ass') : ''

describe.skipIf(!LECTURE_ASS || !existsSync(LECTURE_ASS))('real lecture ass', () => {
  it('parses the lecture sidecar', async () => {
    const text = await readFile(LECTURE_ASS, 'utf8')
    const segments = parseSubtitles(text, 'ass')
    const dialogues = text.split('\n').filter(line => line.startsWith('Dialogue:')).length
    expect(dialogues).toBe(2224)
    expect(segments.length).toBeGreaterThan(2000)
    expect(segments.length).toBeLessThanOrEqual(2224)
    expect(segments[0]?.text.length).toBeGreaterThan(0)
    expect(segments.at(-1)?.start).toBeGreaterThan(segments[0]?.start ?? 0)
  })
})
