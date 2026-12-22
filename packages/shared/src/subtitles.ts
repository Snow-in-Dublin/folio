import type { TranscriptSegment } from '@folio/protocol'

/**
 * Subtitle text to transcript segments. No I/O: the caller decodes bytes
 * (`readSubtitleFile` on the server) and lists the directory.
 *
 * Sidecar preference (`findSidecarSubtitles`), highest first:
 *   1. a tag in `preferredLanguages` (`video.zh.ass`)
 *   2. a bare name with no language tag (`video.ass`)
 *   3. any other language
 * Inside one rank, extension order is `.ass`/`.ssa`, then `.srt`, then `.vtt`,
 * then the file name. Comparison ignores extension and case. Only `.srt`, `.vtt`, `.ass`, `.ssa`.
 */

export type SubtitleFormat = 'srt' | 'vtt' | 'ass'

// No nested `<` / `{`: an unclosed run must fail in one pass, not scan the rest of the line per character.
const TAG_RE = /<[^<>]*>/g
const ASS_OVERRIDE_RE = /\{[^{}]*\}/g

/**
 * Drops ASS drawing runs in one left-to-right pass. `{\pN}` with N ≥ 1 starts a
 * run; `{\p0}` ends it. A run still open at the end of the string is dropped
 * through the end. Not a regex: a regex that searches for the closer from every
 * opener is quadratic.
 */
export function stripAssDrawing(text: string): string {
  const parts: string[] = []
  let i = 0
  let keptFrom = 0
  let dropping = false
  while (i < text.length) {
    if (text.charCodeAt(i) === 123 && text.charCodeAt(i + 1) === 92 && (text.charCodeAt(i + 2) === 112 || text.charCodeAt(i + 2) === 80)) {
      let j = i + 3
      let digits = 0
      let value = 0
      while (j < text.length && digits < 6) {
        const code = text.charCodeAt(j)
        if (code < 48 || code > 57) break
        value = value * 10 + (code - 48)
        digits += 1
        j += 1
      }
      if (digits > 0) {
        let k = j
        while (k < text.length) {
          const code = text.charCodeAt(k)
          if (code === 123 || code === 125) break
          k += 1
        }
        if (text.charCodeAt(k) === 125) {
          if (!dropping) parts.push(text.slice(keptFrom, i))
          dropping = value >= 1
          i = k + 1
          keptFrom = i
          continue
        }
      }
    }
    i += 1
  }
  if (!dropping) parts.push(text.slice(keptFrom))
  return parts.join('')
}

/** `ass` also drops override codes and line breaks. srt and vtt only drop HTML tags. */
function cleanText(raw: string, format: 'srt' | 'vtt' | 'ass' = 'srt'): string {
  const stripped = format === 'ass'
    ? raw.replace(ASS_OVERRIDE_RE, '').replace(/\\[Nn]/g, ' ').replace(/\\h/g, ' ')
    : raw
  return stripped.replace(TAG_RE, '').trim().replace(/\s+/g, ' ')
}

/** Sort by start, drop blank text, merge adjacent duplicates with the same text. */
export function normalizeSegments(segments: TranscriptSegment[]): TranscriptSegment[] {
  const sorted = segments.filter(s => s.text.trim() !== '').map(s => ({ start: s.start, end: s.end, text: s.text })).sort((a, b) => a.start - b.start || a.end - b.end)
  const out: TranscriptSegment[] = []
  for (const segment of sorted) {
    const text = segment.text.trim()
    const last = out.at(-1)
    if (last !== undefined && last.text === text && segment.start <= last.end + 0.05) {
      last.end = Math.max(last.end, segment.end)
      continue
    }
    out.push({ start: segment.start, end: segment.end, text })
  }
  return out
}

function clockToSeconds(h: string, m: string, s: string, frac: string, fracDigitsBase: number): number {
  const fraction = frac === '' ? 0 : Number(frac) / fracDigitsBase
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + fraction
}

/** `HH:MM:SS,mmm` or `HH:MM:SS.mmm`. */
function parseSrtTime(text: string): number | undefined {
  const match = /^(\d{1,3}):(\d{2}):(\d{2})[,.](\d{1,3})$/.exec(text.trim())
  if (match === null) return undefined
  const frac = (match[4] ?? '').padEnd(3, '0')
  return clockToSeconds(match[1] ?? '0', match[2] ?? '0', match[3] ?? '0', frac, 1000)
}

/** ASS `H:MM:SS.cc` (centiseconds). */
function parseAssTime(text: string): number | undefined {
  const match = /^(\d+):(\d{2}):(\d{2})\.(\d{2})$/.exec(text.trim())
  if (match === null) return undefined
  return clockToSeconds(match[1] ?? '0', match[2] ?? '0', match[3] ?? '0', match[4] ?? '0', 100)
}

/** VTT `HH:MM:SS.mmm` or `MM:SS.mmm`. */
function parseVttTime(text: string): number | undefined {
  const match = /^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})$/.exec(text.trim())
  if (match === null) return undefined
  const frac = match[4] ?? '0'
  return clockToSeconds(match[1] ?? '0', match[2] ?? '0', match[3] ?? '0', frac, 1000)
}

const SRT_TIME_LINE = /^\d{1,3}:\d{2}:\d{2}[,.]\d{1,3}\s*-->/

/** Cues split on a blank line, or on the next timing line when that blank line is missing. */
function parseSrt(text: string): TranscriptSegment[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const segments: TranscriptSegment[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]?.trim() ?? ''
    if (line === '' || !SRT_TIME_LINE.test(line)) {
      i += 1
      continue
    }
    const [from, to] = line.split('-->')
    const start = parseSrtTime(from ?? '')
    const end = parseSrtTime((to ?? '').trim().split(/\s+/)[0] ?? '')
    i += 1
    const textLines: string[] = []
    while (i < lines.length) {
      const next = lines[i]?.trim() ?? ''
      if (next === '' || SRT_TIME_LINE.test(next)) break
      // A cue number sitting on the line before the next timing line is not body text.
      if (/^\d+$/.test(next) && SRT_TIME_LINE.test((lines[i + 1] ?? '').trim())) break
      textLines.push(lines[i] ?? '')
      i += 1
    }
    if (start === undefined || end === undefined || end < start) continue
    segments.push({ start, end, text: cleanText(textLines.join(' '), 'srt') })
  }
  return normalizeSegments(segments)
}

const VTT_TIME_LINE = /^(?:\d+:)?\d{2}:\d{2}\.\d{3}\s+-->/

function parseVtt(text: string): TranscriptSegment[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const segments: TranscriptSegment[] = []
  let i = 0
  /** A NOTE/STYLE/REGION block ends at a blank line, or at the next cue when the blank line is missing. */
  const skipBlock = (): void => {
    i += 1
    while (i < lines.length && (lines[i]?.trim() ?? '') !== '' && !VTT_TIME_LINE.test(lines[i]?.trim() ?? '')) i += 1
  }
  while (i < lines.length) {
    const line = lines[i]?.trim() ?? ''
    if (line === '' || line === 'WEBVTT' || line.startsWith('WEBVTT ') || line.startsWith('Kind:') || line.startsWith('Language:')) {
      i += 1
      continue
    }
    if (line.startsWith('NOTE') || line.startsWith('STYLE') || line.startsWith('REGION')) {
      skipBlock()
      continue
    }
    let timeLine = line
    if (!VTT_TIME_LINE.test(line)) {
      i += 1
      timeLine = lines[i]?.trim() ?? ''
    }
    if (!VTT_TIME_LINE.test(timeLine)) {
      i += 1
      continue
    }
    const [from, rest] = timeLine.split('-->')
    const start = parseVttTime(from ?? '')
    const end = parseVttTime((rest ?? '').trim().split(/\s+/)[0] ?? '')
    i += 1
    const textLines: string[] = []
    while (i < lines.length && (lines[i]?.trim() ?? '') !== '') {
      const next = lines[i]?.trim() ?? ''
      if (VTT_TIME_LINE.test(next)) break
      // A cue id on the line before the next timing line is not body text.
      if (VTT_TIME_LINE.test((lines[i + 1] ?? '').trim())) break
      textLines.push(lines[i] ?? '')
      i += 1
    }
    if (start !== undefined && end !== undefined && end >= start) segments.push({ start, end, text: cleanText(textLines.join(' '), 'vtt') })
  }
  return normalizeSegments(segments)
}

const ASS_DEFAULT_COLUMNS = ['layer', 'start', 'end', 'style', 'name', 'marginl', 'marginr', 'marginv', 'effect', 'text']

/**
 * `Format:` applies only inside `[Events]`, and entering `[Events]` resets the
 * columns to the default order. A comma inside `Name` or `Style` shifts every
 * later field: those values are not quoted, so the split cannot recover them.
 */
function parseAss(text: string): TranscriptSegment[] {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  let columns = ASS_DEFAULT_COLUMNS
  let inEvents = false
  const segments: TranscriptSegment[] = []
  for (const raw of lines) {
    const line = raw.trim()
    const section = /^\[([^\]]+)\]/.exec(line)
    if (section !== null) {
      inEvents = (section[1] ?? '').toLowerCase() === 'events'
      if (inEvents) columns = ASS_DEFAULT_COLUMNS
      continue
    }
    if (inEvents && /^Format:/i.test(line)) {
      columns = line.slice(line.indexOf(':') + 1).split(',').map(c => c.trim().toLowerCase())
      continue
    }
    if (!inEvents || !/^Dialogue:/i.test(line)) continue
    const payload = line.slice(line.indexOf(':') + 1).trim()
    const textIndex = columns.findIndex(c => c === 'text')
    const startIndex = columns.findIndex(c => c === 'start')
    const endIndex = columns.findIndex(c => c === 'end')
    if (textIndex < 0 || startIndex < 0 || endIndex < 0) continue
    const parts = payload.split(',')
    const start = parseAssTime(parts[startIndex] ?? '')
    const end = parseAssTime(parts[endIndex] ?? '')
    if (start === undefined || end === undefined || end < start) continue
    // Text is everything after the field that precedes it, so commas inside the text survive.
    // Text is last: keep every comma after it. Text is earlier: that one column only.
    const text = textIndex < columns.length - 1
      ? (parts[textIndex] ?? '')
      : payload.slice(textIndex === 0 ? 0 : parts.slice(0, textIndex).join(',').length + 1)
    segments.push({ start, end, text: cleanText(stripAssDrawing(text), 'ass') })
  }
  return normalizeSegments(segments)
}

export function parseSubtitles(text: string, format: SubtitleFormat): TranscriptSegment[] {
  if (format === 'srt') return parseSrt(text)
  if (format === 'vtt') return parseVtt(text)
  return parseAss(text)
}

export function detectSubtitleFormat(fileName: string, text: string): SubtitleFormat | undefined {
  const ext = fileName.replace(/^.*\./, '').toLowerCase()
  if (ext === 'srt') return 'srt'
  if (ext === 'vtt') return 'vtt'
  if (ext === 'ass' || ext === 'ssa') return 'ass'
  const head = text.replace(/^﻿/, '').slice(0, 400)
  if (head.startsWith('WEBVTT')) return 'vtt'
  if (/^\[Script Info\]/m.test(head) || /^Format:/m.test(head)) return 'ass'
  if (/\d{2}:\d{2}:\d{2},\d{3}\s+-->/.test(head)) return 'srt'
  return undefined
}

const SUB_EXT = /^\.(srt|vtt|ass|ssa)$/i
const EXT_RANK: Record<string, number> = { '.ass': 0, '.ssa': 0, '.srt': 1, '.vtt': 2 }

export interface SidecarFile {
  /** Workspace-relative path. */
  path: string
  format: SubtitleFormat
  /** Language suffix as written, before normalization. Absent for a bare name. */
  tag?: string
  /** Normalized language (`zh-Hans`, `en`, ...). Absent for a bare name. */
  language?: string
}

export interface SidecarOptions {
  /** `zh` matches every Chinese language. Default `['zh-Hans', 'zh-Hant', 'zh']`. */
  preferredLanguages?: readonly string[]
}

const DEFAULT_PREFERRED = ['zh-Hans', 'zh-Hant', 'zh']

/** Maps a file-name tag onto a language code. Unknown tags stay lowercased as written. */
const KNOWN_LANGUAGE = new Set([
  'zh', 'zh-cn', 'zh-hans', 'zh-hans-cn', 'zh-sg', 'chs', 'chi', 'zho', 'cmn',
  'zh-tw', 'zh-hk', 'zh-mo', 'zh-hant', 'zh-hant-tw', 'cht',
  'en', 'eng', 'en-us', 'en-gb', 'ja', 'jpn', 'jp',
])
const TAG_FLAG = new Set(['forced', 'sdh', 'cc', 'hi'])

function primarySubtag(tag: string): string {
  return tag.toLowerCase().replaceAll('_', '-').split('-')[0] ?? ''
}

export function normalizeLanguageTag(tag: string): string {
  const key = tag.toLowerCase().replaceAll('_', '-')
  if (['zh', 'zh-cn', 'zh-hans', 'zh-hans-cn', 'zh-sg', 'chs', 'chi', 'zho', 'cmn'].includes(key)) return 'zh-Hans'
  if (['zh-tw', 'zh-hk', 'zh-mo', 'zh-hant', 'zh-hant-tw', 'cht'].includes(key)) return 'zh-Hant'
  if (['en', 'eng', 'en-us', 'en-gb'].includes(key)) return 'en'
  if (['ja', 'jpn', 'jp'].includes(key)) return 'ja'
  return key
}

function languageRank(language: string | undefined, preferred: readonly string[]): number {
  if (language === undefined) return 1
  const primary = primarySubtag(language)
  const hit = preferred.some(want => primarySubtag(want) === primary)
  return hit ? 0 : 2
}

/**
 * Sidecars of `videoPath` among `entries` (names in the same directory).
 * `videoPath` is workspace-relative. Entries are bare names, not paths.
 */
export function findSidecarSubtitles(videoPath: string, entries: readonly string[], options?: SidecarOptions): SidecarFile[] {
  const preferred = options?.preferredLanguages ?? DEFAULT_PREFERRED
  const slash = videoPath.replaceAll('\\', '/').lastIndexOf('/')
  const dir = slash < 0 ? '' : videoPath.slice(0, slash + 1)
  const fileName = slash < 0 ? videoPath : videoPath.slice(slash + 1)
  const stem = fileName.replace(/\.[^.]+$/, '').toLowerCase()
  const found: { file: SidecarFile; langRank: number; flagRank: number; extRank: number; order: number }[] = []
  for (const name of entries) {
    const dot = name.lastIndexOf('.')
    if (dot < 0) continue
    const ext = name.slice(dot).toLowerCase()
    if (SUB_EXT.test(ext) !== true) continue
    const subStem = name.slice(0, dot).toLowerCase()
    const tagged = subStem.startsWith(`${stem}.`) && subStem.length > stem.length + 1
    const bare = subStem === stem
    if (!tagged && !bare) continue
    const format: SubtitleFormat = ext === '.srt' ? 'srt' : ext === '.vtt' ? 'vtt' : 'ass'
    const tag = tagged ? subStem.slice(stem.length + 1) : undefined
    const pieces = tag === undefined ? [] : tag.split('.')
    const languagePiece = pieces.find(piece => KNOWN_LANGUAGE.has(piece.replaceAll('_', '-')))
    const language = languagePiece === undefined ? undefined : normalizeLanguageTag(languagePiece)
    const flagRank = pieces.some(piece => TAG_FLAG.has(piece)) ? 1 : 0
    const file: SidecarFile = { path: `${dir}${name}`, format, ...(tag === undefined ? {} : { tag, ...(language === undefined ? {} : { language }) }) }
    found.push({ file, langRank: languageRank(language, preferred), flagRank, extRank: EXT_RANK[ext] ?? 9, order: found.length })
  }
  found.sort((a, b) => a.langRank - b.langRank || a.flagRank - b.flagRank || a.extRank - b.extRank || a.file.path.localeCompare(b.file.path) || a.order - b.order)
  return found.map(item => item.file)
}
