import type { FileCandidate, MentionSpan } from '@folio/protocol'
import { t } from '../i18n/index.ts'

export interface MentionTrigger {
  readonly from: number
  readonly to: number
  readonly query: string
}

/**
 * Detects an active `@` file mention trigger right before `caret`:
 * - Allowed after start-of-text, whitespace, Chinese punctuation, or CJK characters.
 * - Ignored inside emails (`foo@bar`), escaped `\@`, inline code, or fenced code blocks.
 */
export function detectMentionTrigger(text: string, caret: number): MentionTrigger | null {
  if (caret <= 0 || caret > text.length) return null
  const prefix = text.slice(0, caret)

  // Skip inside fenced code blocks (odd number of ``` before caret).
  const fenceCount = (prefix.match(/```/g) ?? []).length
  if (fenceCount % 2 === 1) return null

  // Skip inside single-backtick inline code on the current line.
  const lastNewline = prefix.lastIndexOf('\n')
  const lineBefore = prefix.slice(lastNewline + 1)
  const backticks = (lineBefore.match(/`/g) ?? []).length
  if (backticks % 2 === 1) return null

  // Match `@<query>` (no whitespace or extra `@` inside query).
  const match = prefix.match(/@([^\s@`"']*)$/)
  if (!match) return null
  const query = match[1] ?? ''
  const atIndex = caret - query.length - 1
  if (atIndex < 0) return null

  if (atIndex > 0) {
    const prev = text[atIndex - 1] ?? ''
    if (prev === '\\') return null
    // Email / ASCII word chars immediately before `@` do NOT trigger mentions.
    if (/[A-Za-z0-9._%+-]/.test(prev)) return null
  }

  return { from: atIndex, to: caret, query }
}

/** Formats a mention token, quoting paths that contain whitespace or special characters. */
export function formatMentionToken(relativePath: string): string {
  if (/[\s@()"'`]/.test(relativePath)) {
    return `@"${relativePath.replaceAll('"', '\\"')}"`
  }
  return `@${relativePath}`
}

/** Inserts a chosen candidate at `trigger` and returns updated text, caret, and structured `MentionSpan`. */
export function insertMention(
  text: string,
  existing: readonly MentionSpan[],
  trigger: MentionTrigger,
  candidate: FileCandidate,
): { text: string; caret: number; mentions: MentionSpan[] } {
  const token = formatMentionToken(candidate.relativePath)
  const suffix = text[trigger.to] === ' ' ? '' : ' '
  const insertStr = `${token}${suffix}`
  const nextText = `${text.slice(0, trigger.from)}${insertStr}${text.slice(trigger.to)}`
  const nextCaret = trigger.from + insertStr.length
  const delta = insertStr.length - (trigger.to - trigger.from)

  const updated = shiftMentions(existing, trigger.from, trigger.to, delta)
  updated.push({
    ...candidate,
    from: trigger.from,
    to: trigger.from + token.length,
    token,
  })
  updated.sort((a, b) => a.from - b.from)
  return { text: nextText, caret: nextCaret, mentions: updated }
}

/**
 * Reconciles structured `MentionSpan[]` after any edit between `oldText` and `newText`.
 * Shifts intact spans outside the changed region; DROPS any span whose interior characters changed or were deleted.
 */
export function reconcileMentions(
  oldText: string,
  newText: string,
  spans: readonly MentionSpan[],
): MentionSpan[] {
  if (spans.length === 0 || oldText === newText) return [...spans]

  let prefixLen = 0
  const minLen = Math.min(oldText.length, newText.length)
  while (prefixLen < minLen && oldText[prefixLen] === newText[prefixLen]) prefixLen++

  let oldSuffix = oldText.length
  let newSuffix = newText.length
  while (
    oldSuffix > prefixLen &&
    newSuffix > prefixLen &&
    oldText[oldSuffix - 1] === newText[newSuffix - 1]
  ) {
    oldSuffix--
    newSuffix--
  }

  const delta = newSuffix - oldSuffix
  return shiftMentions(spans, prefixLen, oldSuffix, delta).filter(span => {
    if (span.to > newText.length) return false
    return newText.slice(span.from, span.to) === span.token
  })
}

function shiftMentions(
  spans: readonly MentionSpan[],
  editFrom: number,
  editTo: number,
  delta: number,
): MentionSpan[] {
  const out: MentionSpan[] = []
  for (const span of spans) {
    if (editTo <= span.from) {
      out.push({ ...span, from: span.from + delta, to: span.to + delta })
    } else if (editFrom >= span.to) {
      out.push({ ...span })
    }
    // Otherwise edit touched inside `[span.from, span.to)`: invalidate binding cleanly.
  }
  return out
}

/** Builds a concise instruction header pointing the Agent at explicitly `@`-mentioned workspace paths (no content injection). */
export function buildMentionNotice(mentions: readonly MentionSpan[]): string {
  if (mentions.length === 0) return ''
  const unique = new Map<string, MentionSpan>()
  for (const m of mentions) {
    if (!unique.has(m.relativePath)) unique.set(m.relativePath, m)
  }
  const lines = [...unique.values()].map(m => {
    if (m.kind === 'video' && m.materialId !== undefined) {
      return t('agent2.mentions.videoLine', { path: m.relativePath, materialId: m.materialId })
    }
    return t('agent2.mentions.fileLine', { path: m.relativePath, kind: m.kind })
  })
  return t('agent2.mentions.header', { lines: lines.join('\n') })
}

/**
 * Detects a `/` plugin command trigger right before `caret` (start of input or after whitespace).
 * Skips URLs, paths (`foo/bar`), escaped `\/`, inline code, and fenced code blocks.
 */
export function detectSlashTrigger(text: string, caret: number): MentionTrigger | null {
  if (caret <= 0 || caret > text.length) return null
  const prefix = text.slice(0, caret)

  const fenceCount = (prefix.match(/```/g) ?? []).length
  if (fenceCount % 2 === 1) return null

  const lastNewline = prefix.lastIndexOf('\n')
  const lineBefore = prefix.slice(lastNewline + 1)
  const backticks = (lineBefore.match(/`/g) ?? []).length
  if (backticks % 2 === 1) return null

  const match = prefix.match(/\/([^\s/`"']*)$/)
  if (!match) return null
  const query = match[1] ?? ''
  const slashIndex = caret - query.length - 1
  if (slashIndex < 0) return null

  if (slashIndex > 0) {
    const prev = text[slashIndex - 1] ?? ''
    if (!/\s/.test(prev)) return null
  }
  return { from: slashIndex, to: caret, query }
}
