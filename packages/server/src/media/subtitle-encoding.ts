import { detectSubtitleFormat } from '@folio/shared'
import type { SubtitleFormat } from '@folio/shared'
import { MaterialStoreError } from '../workspace/file-lock.ts'

export const SUBTITLE_MAX_BYTES = 8 * 1024 * 1024

/**
 * A BOM decides outright. Without one, valid UTF-8 wins immediately: a legal GBK, Shift-JIS or Big5
 * byte sequence is almost never also valid UTF-8. Only a buffer that is not UTF-8 is scored across
 * the legacy encodings, and a close call throws `corrupt` instead of returning mojibake.
 */
export function readSubtitleFile(buffer: Buffer, maxBytes = SUBTITLE_MAX_BYTES, fileName = ''): string {
  if (buffer.length > maxBytes) {
    throw new MaterialStoreError('too_large', `subtitle file is ${buffer.length} bytes, the limit is ${maxBytes}`)
  }
  const decode = (encoding: string, start: number): string => {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(buffer.subarray(start))
    } catch (error) {
      if (error instanceof TypeError || error instanceof RangeError) {
        throw new MaterialStoreError('corrupt', `subtitle file is not valid ${encoding}`)
      }
      throw error
    }
  }
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return decode('utf-8', 3)
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
    if ((buffer.length - 2) % 2 !== 0) throw new MaterialStoreError('corrupt', 'subtitle file has an odd number of UTF-16LE bytes')
    return decode('utf-16le', 2)
  }
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    if ((buffer.length - 2) % 2 !== 0) throw new MaterialStoreError('corrupt', 'subtitle file has an odd number of UTF-16BE bytes')
    return decode('utf-16be', 2)
  }
  if (buffer.length % 2 === 0 && (looksLikeUtf16(buffer, 'utf-16le') || looksLikeUtf16(buffer, 'utf-16be'))) {
    const wide = scoreUtf16(buffer)
    if (wide !== undefined) return wide
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    // not UTF-8; score the legacy encodings below
  }
  const scored = scoreSubtitleDecodings(buffer, fileName)
  if (scored !== undefined) return scored
  throw new MaterialStoreError('corrupt', '无法确定字幕文件的编码，请另存为 UTF-8')
}

const LEGACY_ENCODINGS = ['utf-16le', 'utf-16be', 'windows-1252', 'gb18030', 'shift_jis', 'big5', 'euc-kr'] as const

const HAN = /[\u3400-\u9fff]/
const KANA = /[\u3040-\u30ff]/
const HANGUL = /[\uac00-\ud7af]/
const LATIN_ACCENT = /[\u00c0-\u024f]/
const PRINTABLE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u

/** Characters a Big5 text uses constantly and a simplified GBK decode almost never produces. */
const TRADITIONAL = new Set([
  0x9019, 0x500b, 0x5c0d, 0x8aaa, 0x5011, 0x6703, 0x904e, 0x958b, 0x95dc, 0x8acb, 0x8b93, 0x70ba,
  0x8207, 0x65bc, 0x5f9e, 0x7d93, 0x9ad4, 0x66f8, 0x5beb, 0x8b80, 0x807d, 0x984c, 0x554f, 0x865f,
  0x7dda, 0x8996, 0x8a9e, 0x96d9,
].map(code => String.fromCodePoint(code)))

interface ScriptCounts {
  han: number
  kana: number
  hangul: number
  latin: number
  traditional: number
  letters: number
}

function scriptCounts(text: string): ScriptCounts {
  const counts: ScriptCounts = { han: 0, kana: 0, hangul: 0, latin: 0, traditional: 0, letters: 0 }
  for (const char of text) {
    if (HAN.test(char)) {
      counts.han += 1
      counts.letters += 1
      if (TRADITIONAL.has(char)) counts.traditional += 1
    } else if (KANA.test(char)) {
      counts.kana += 1
      counts.letters += 1
    } else if (HANGUL.test(char)) {
      counts.hangul += 1
      counts.letters += 1
    } else if (LATIN_ACCENT.test(char)) {
      counts.latin += 1
      counts.letters += 1
    }
  }
  return counts
}

/**
 * A real UTF-16 subtitle has a zero byte in most ASCII code units. A GBK or Big5 buffer decoded as
 * UTF-16 does not, so this keeps a short Chinese file from being read as UTF-16.
 * Picks LE or BE when one of them looks like UTF-16 and the other does not.
 */
function scoreUtf16(buffer: Buffer): string | undefined {
  const candidates = (['utf-16le', 'utf-16be'] as const).filter(encoding => looksLikeUtf16(buffer, encoding))
  if (candidates.length !== 1) return undefined
  const encoding = candidates[0] as 'utf-16le' | 'utf-16be'
  const text = new TextDecoder(encoding).decode(buffer)
  if (text.includes('\uFFFD') || PRINTABLE_CONTROL.test(text)) return undefined
  return text
}

function looksLikeUtf16(buffer: Buffer, encoding: 'utf-16le' | 'utf-16be'): boolean {
  const high = encoding === 'utf-16le' ? 1 : 0
  let zeros = 0
  let pairs = 0
  for (let offset = high; offset < buffer.length; offset += 2) {
    pairs += 1
    if (buffer[offset] === 0) zeros += 1
  }
  if (pairs === 0 || zeros / pairs < 0.3) return false
  // A legacy encoding has its zero bytes scattered. UTF-16 keeps them on one side of every pair.
  const other = encoding === 'utf-16le' ? 0 : 1
  let otherZeros = 0
  for (let offset = other; offset < buffer.length; offset += 2) if (buffer[offset] === 0) otherZeros += 1
  return otherZeros / pairs < 0.05
}

/** Share of counted letters. Zero when there are none. */
function share(count: number, total: number): number {
  return total === 0 ? 0 : count / total
}

/**
 * Scores a buffer that is not valid UTF-8. A candidate with U+FFFD or a non-printable control
 * character is dropped. A near tie, or a result full of rare characters, is `undefined`.
 */
function scoreSubtitleDecodings(buffer: Buffer, fileName: string): string | undefined {
  void detectSubtitleFormat(fileName, '')
  const ranked: { text: string; score: number }[] = []
  for (const encoding of LEGACY_ENCODINGS) {
    if ((encoding === 'utf-16le' || encoding === 'utf-16be') && buffer.length % 2 !== 0) continue
    let text: string
    try {
      text = new TextDecoder(encoding, { fatal: false }).decode(buffer)
    } catch {
      continue
    }
    if (text.includes('\uFFFD') || PRINTABLE_CONTROL.test(text)) continue
    const bom = text.charCodeAt(0) === 0xfeff
    if (bom) text = text.slice(1)
    if ((encoding === 'utf-16le' || encoding === 'utf-16be') && !looksLikeUtf16(buffer, encoding)) continue
    const counts = scriptCounts(text.replace(/[\u0000-\u007f]/g, ''))
    const kana = share(counts.kana, counts.letters)
    const hangul = share(counts.hangul, counts.letters)
    const han = share(counts.han, counts.letters)
    const latin = share(counts.latin, counts.letters)
    const traditional = counts.han === 0 ? 0 : counts.traditional / counts.han
    let score = 0
    if (encoding === 'shift_jis') score = kana >= 0.05 ? 120 + kana * 20 : 0
    else if (encoding === 'euc-kr') score = counts.hangul >= 4 && hangul >= 0.8 ? 80 + hangul * 20 : 0
    else if (encoding === 'big5') score = han >= 0.5 && traditional >= 0.05 && kana === 0 ? 90 + traditional * 20 : 0
    else if (encoding === 'gb18030') score = han >= 0.5 && kana === 0 && hangul < 0.2 ? 90 + han * 10 - traditional * 40 : 0
    else if (encoding === 'windows-1252') {
      // Round-trips: a CJK lead byte decoded as windows-1252 comes back as a different byte.
      const roundTrip = Buffer.from(text, 'latin1').equals(buffer)
      // CJK text is mostly bytes above 0xA0. Western text only sprinkles a few of them between ASCII.
      const above = [...buffer].filter(byte => byte >= 0xa0).length
      score = roundTrip && above >= 3 && above / buffer.length < 0.15 && counts.han === 0 && counts.kana === 0 && counts.hangul === 0 ? 120 + latin * 20 : 0
    }
    else score = counts.letters > 0 ? 30 : 0
    if (score <= 0 && !bom) continue
    ranked.push({ text, score: score + (bom ? 200 : 0) })
  }
  ranked.sort((left, right) => right.score - left.score)
  const best = ranked[0]
  if (best === undefined) return undefined
  const second = ranked[1]
  if (second !== undefined && best.score - second.score < 5) return undefined
  return best.text
}

export function subtitleFormatOf(fileName: string, text: string): SubtitleFormat {
  const format = detectSubtitleFormat(fileName, text)
  if (format === undefined) throw new MaterialStoreError('unsupported', `unrecognized subtitle: ${fileName}`)
  return format
}
