/**
 * Line diff and unified-diff hunks, built from two texts or read from a Git patch, for
 * permission cards, tool calls and version comparison. Small LCS implementation: notes are small files, and
 * for pathological sizes the changed middle falls back to "all removed, all added".
 */

export type DiffLineKind = 'context' | 'added' | 'removed'

export interface DiffLine {
  kind: DiffLineKind
  text: string
  /** 1-based line number in the old text, `null` for added lines. */
  oldNo: number | null
  /** 1-based line number in the new text, `null` for removed lines. */
  newNo: number | null
}

export interface DiffHunk {
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
  lines: DiffLine[]
}

export interface UnifiedDiff {
  hunks: DiffHunk[]
  added: number
  removed: number
  /** Old and new text have the same lines. */
  identical: boolean
  /** There was no old text (a file that is being created). */
  isNewFile: boolean
}

/** Largest middle section (old lines x new lines) that gets the exact LCS treatment. */
const MAX_LCS_CELLS = 4_000_000

/** Splits into lines; `\r\n` counts as one break and a final line break does not add an empty line. */
export function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** Full line-by-line diff of two line arrays (no context trimming). */
export function diffLines(a: readonly string[], b: readonly string[]): DiffLine[] {
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++

  const ops: { kind: DiffLineKind; text: string }[] = []
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'context', text: a[i] as string })

  const n = a.length - prefix - suffix
  const m = b.length - prefix - suffix
  if (n * m > MAX_LCS_CELLS) {
    for (let i = 0; i < n; i++) ops.push({ kind: 'removed', text: a[prefix + i] as string })
    for (let j = 0; j < m; j++) ops.push({ kind: 'added', text: b[prefix + j] as string })
  } else if (n === 0 || m === 0) {
    for (let i = 0; i < n; i++) ops.push({ kind: 'removed', text: a[prefix + i] as string })
    for (let j = 0; j < m; j++) ops.push({ kind: 'added', text: b[prefix + j] as string })
  } else {
    // lcs[i][j]: length of the longest common subsequence of a[prefix+i..] and b[prefix+j..]
    const width = m + 1
    const lcs = new Uint32Array((n + 1) * width)
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * width + j] =
          a[prefix + i] === b[prefix + j]
            ? (lcs[(i + 1) * width + j + 1] as number) + 1
            : Math.max(lcs[(i + 1) * width + j] as number, lcs[i * width + j + 1] as number)
      }
    }
    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (a[prefix + i] === b[prefix + j]) {
        ops.push({ kind: 'context', text: a[prefix + i] as string })
        i++
        j++
      } else if ((lcs[(i + 1) * width + j] as number) >= (lcs[i * width + j + 1] as number)) {
        ops.push({ kind: 'removed', text: a[prefix + i] as string })
        i++
      } else {
        ops.push({ kind: 'added', text: b[prefix + j] as string })
        j++
      }
    }
    for (; i < n; i++) ops.push({ kind: 'removed', text: a[prefix + i] as string })
    for (; j < m; j++) ops.push({ kind: 'added', text: b[prefix + j] as string })
  }

  for (let i = a.length - suffix; i < a.length; i++) ops.push({ kind: 'context', text: a[i] as string })

  let oldNo = 0
  let newNo = 0
  return ops.map(op => {
    if (op.kind !== 'added') oldNo++
    if (op.kind !== 'removed') newNo++
    return { kind: op.kind, text: op.text, oldNo: op.kind === 'added' ? null : oldNo, newNo: op.kind === 'removed' ? null : newNo }
  })
}

/** Groups a full diff into hunks with `context` unchanged lines around each change. */
export function buildUnifiedDiff(oldText: string | null | undefined, newText: string, context = 3): UnifiedDiff {
  const isNewFile = oldText === null || oldText === undefined
  const all = diffLines(splitLines(oldText ?? ''), splitLines(newText))
  const added = all.filter(l => l.kind === 'added').length
  const removed = all.filter(l => l.kind === 'removed').length
  if (added === 0 && removed === 0) return { hunks: [], added, removed, identical: true, isNewFile }

  // Index ranges [from, to) of the lines each hunk shows.
  const ranges: [number, number][] = []
  for (let i = 0; i < all.length; i++) {
    if ((all[i] as DiffLine).kind === 'context') continue
    const from = Math.max(0, i - context)
    const to = Math.min(all.length, i + context + 1)
    const last = ranges[ranges.length - 1]
    if (last !== undefined && from <= last[1]) last[1] = Math.max(last[1], to)
    else ranges.push([from, to])
  }

  const hunks: DiffHunk[] = ranges.map(([from, to]) => {
    const lines = all.slice(from, to)
    const before = all.slice(0, from)
    const oldBefore = before.filter(l => l.kind !== 'added').length
    const newBefore = before.filter(l => l.kind !== 'removed').length
    const oldCount = lines.filter(l => l.kind !== 'added').length
    const newCount = lines.filter(l => l.kind !== 'removed').length
    // Unified diff convention: an empty side points at the line before the hunk.
    return {
      oldStart: oldCount === 0 ? oldBefore : oldBefore + 1,
      oldCount,
      newStart: newCount === 0 ? newBefore : newBefore + 1,
      newCount,
      lines,
    }
  })
  return { hunks, added, removed, identical: false, isNewFile }
}

/** Summary of hunks that were made elsewhere. */
export function unifiedDiffOfHunks(hunks: DiffHunk[], isNewFile: boolean): UnifiedDiff {
  const count = (kind: DiffLineKind) => hunks.reduce((sum, hunk) => sum + hunk.lines.filter(l => l.kind === kind).length, 0)
  return { hunks, added: count('added'), removed: count('removed'), identical: hunks.length === 0, isNewFile }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const KIND_BY_PREFIX: Record<string, DiffLineKind> = { ' ': 'context', '+': 'added', '-': 'removed' }

export interface ParsedGitPatchFile {
  oldPath: string | null
  newPath: string | null
  binary: boolean
  hunks: DiffHunk[]
}

function unquotePatchPath(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed) as string
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  return trimmed
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string | null {
  // Strip optional trailing timestamp separated by tab (`--- a/foo.txt\t2026-...`).
  const pathPart = unquotePatchPath(raw.split('\t')[0] ?? '')
  if (pathPart === '' || pathPart === '/dev/null') return null
  return pathPart.startsWith(prefix) ? pathPart.slice(2) : pathPart
}

function parseDiffGitLine(line: string): { oldPath: string | null; newPath: string | null } {
  const rest = line.slice('diff --git '.length).trim()
  if (rest.startsWith('"')) {
    const match = /^("(?:\\.|[^"\\])*")\s+("(?:\\.|[^"\\])*")$/.exec(rest)
    if (match !== null) {
      return {
        oldPath: stripDiffPrefix(match[1] ?? '', 'a/'),
        newPath: stripDiffPrefix(match[2] ?? '', 'b/'),
      }
    }
  }
  const split = rest.indexOf(' b/')
  if (split >= 0) {
    return {
      oldPath: stripDiffPrefix(rest.slice(0, split), 'a/'),
      newPath: stripDiffPrefix(rest.slice(split + 1), 'b/'),
    }
  }
  const parts = rest.split(' ')
  if (parts.length === 2) {
    return {
      oldPath: stripDiffPrefix(parts[0] ?? '', 'a/'),
      newPath: stripDiffPrefix(parts[1] ?? '', 'b/'),
    }
  }
  return { oldPath: null, newPath: null }
}

/**
 * Per-file hunks and header paths parsed from a Git patch, in patch order; a file without text
 * changes (a pure rename, an empty file, or a binary change) gets an empty hunk list.
 * Hunk bodies are read by the line counts in their header, so content that looks like a header is
 * not mistaken for one.
 */
export function parseGitPatchFiles(patch: string): ParsedGitPatchFile[] {
  const files: ParsedGitPatchFile[] = []
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const trailingNewline = lines.length > 0 && lines[lines.length - 1] === ''
  let inGitHeader = false
  const ensureFile = (): ParsedGitPatchFile => {
    if (files.length === 0) files.push({ oldPath: null, newPath: null, binary: false, hunks: [] })
    return files[files.length - 1] as ParsedGitPatchFile
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string
    if (line.startsWith('diff --git ')) {
      const { oldPath, newPath } = parseDiffGitLine(line)
      files.push({ oldPath, newPath, binary: false, hunks: [] })
      inGitHeader = true
      continue
    }
    if (line.startsWith('rename from ')) {
      const file = ensureFile()
      file.oldPath = unquotePatchPath(line.slice('rename from '.length))
      continue
    }
    if (line.startsWith('rename to ')) {
      const file = ensureFile()
      file.newPath = unquotePatchPath(line.slice('rename to '.length))
      continue
    }
    if (line.startsWith('--- ')) {
      // Patches without `diff --git` lines start a file here.
      if (!inGitHeader) files.push({ oldPath: null, newPath: null, binary: false, hunks: [] })
      const file = ensureFile()
      file.oldPath = stripDiffPrefix(line.slice(4), 'a/')
      inGitHeader = false
      continue
    }
    if (line.startsWith('+++ ')) {
      const file = ensureFile()
      file.newPath = stripDiffPrefix(line.slice(4), 'b/')
      continue
    }
    if (line === 'GIT binary patch' || (line.startsWith('Binary files ') && line.endsWith(' differ'))) {
      ensureFile().binary = true
      inGitHeader = false
      continue
    }
    const header = HUNK_HEADER.exec(line)
    if (header === null) continue
    inGitHeader = false
    const hunk: DiffHunk = {
      oldStart: Number(header[1]),
      oldCount: Number(header[2] ?? 1),
      newStart: Number(header[3]),
      newCount: Number(header[4] ?? 1),
      lines: [],
    }
    // An empty side points at the line before the hunk.
    let oldNo = hunk.oldCount === 0 ? hunk.oldStart + 1 : hunk.oldStart
    let newNo = hunk.newCount === 0 ? hunk.newStart + 1 : hunk.newStart
    const oldEnd = oldNo + hunk.oldCount
    const newEnd = newNo + hunk.newCount
    while (i + 1 < lines.length && (oldNo < oldEnd || newNo < newEnd)) {
      const next = lines[i + 1] as string
      // Do not turn the split artifact after a final trailing newline into a phantom blank line.
      if (trailingNewline && i + 1 === lines.length - 1 && next === '') break
      // Some tools drop the space of an empty context line.
      const kind = next === '' ? 'context' : KIND_BY_PREFIX[next[0] as string]
      if (kind === undefined && !next.startsWith('\\')) break
      i++
      if (kind === undefined) continue
      hunk.lines.push({ kind, text: next.slice(1), oldNo: kind === 'added' ? null : oldNo, newNo: kind === 'removed' ? null : newNo })
      if (kind !== 'added') oldNo++
      if (kind !== 'removed') newNo++
    }
    ensureFile().hunks.push(hunk)
  }
  return files
}

/**
 * Hunks of every file in a Git patch, in patch order; a file without text changes (a pure
 * rename, an empty file) gets an empty list.
 */
export function parseGitPatch(patch: string): DiffHunk[][] {
  return parseGitPatchFiles(patch).map(file => file.hunks)
}
