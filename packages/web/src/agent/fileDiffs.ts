import type { ToolContent } from '../gateway/types.ts'
import { buildUnifiedDiff, parseGitPatchFiles, unifiedDiffOfHunks } from '../lib/diff.ts'
import type { ParsedGitPatchFile, UnifiedDiff } from '../lib/diff.ts'

export interface FileDiff {
  path: string
  operation: 'create' | 'edit' | 'delete' | 'move'
  /** Where a moved file comes from. */
  oldPath?: string
  /** `null`: the agent named the file but sent no text to show. */
  diff: UnifiedDiff | null
  /** True when the full old and new texts differ only in line endings (CRLF vs LF). */
  lineEndingsOnly?: boolean
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const OPERATIONS: Record<string, FileDiff['operation']> = {
  add: 'create',
  copy: 'create',
  modify: 'edit',
  delete: 'delete',
  move: 'move',
}

function normalizeMatchPath(raw: string): string {
  return raw.replaceAll('\\', '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

function pathsMatch(changePath: string, patchPath: string | null): boolean {
  if (patchPath === null) return false
  const a = normalizeMatchPath(changePath)
  const b = normalizeMatchPath(patchPath)
  if (a === '' || b === '') return false
  return a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
}

function matchPatchFile(
  files: readonly ParsedGitPatchFile[],
  used: Set<number>,
  path: string,
  oldPath: string | undefined,
  kind: FileDiff['operation'],
): ParsedGitPatchFile | undefined {
  for (let i = 0; i < files.length; i++) {
    if (used.has(i)) continue
    const file = files[i]!
    const hit = kind === 'delete'
      ? pathsMatch(path, file.oldPath) || pathsMatch(path, file.newPath)
      : kind === 'move'
        ? pathsMatch(path, file.newPath) && (oldPath === undefined || file.oldPath === null || pathsMatch(oldPath, file.oldPath))
        : pathsMatch(path, file.newPath) || (file.newPath === null && pathsMatch(path, file.oldPath))
    if (hit) {
      used.add(i)
      return file
    }
  }
  return undefined
}

/** ACP v1 body: the whole old and new text of one file. */
function fromTexts(value: unknown): FileDiff | null {
  if (!isRecord(value)) return null
  const { path, oldText, newText } = value
  if (typeof path !== 'string' || typeof newText !== 'string') return null
  const before = typeof oldText === 'string' ? oldText : null
  const diff = buildUnifiedDiff(before, newText)
  const lineEndingsOnly = before !== null && diff.identical && before !== newText
  return {
    path,
    operation: before === null ? 'create' : 'edit',
    diff,
    ...(lineEndingsOnly ? { lineEndingsOnly: true } : {}),
  }
}

/** ACP v2 body: a list of changes, with an optional Git patch that carries their text. */
function fromChanges(block: Record<string, unknown>): FileDiff[] {
  const changes = Array.isArray(block['changes']) ? block['changes'].filter(isRecord) : []
  const patch = isRecord(block['patch']) && block['patch']['format'] === 'git_patch' ? block['patch']['text'] : undefined
  const files = typeof patch === 'string' ? parseGitPatchFiles(patch) : []
  const hasNamedPatchFiles = files.some(file => file.oldPath !== null || file.newPath !== null)
  const used = new Set<number>()
  return changes.flatMap((change, index): FileDiff[] => {
    const { path, oldPath, operation } = change
    if (typeof path !== 'string') return []
    const opKey = typeof operation === 'string' ? operation : ''
    const kind: FileDiff['operation'] = Object.hasOwn(OPERATIONS, opKey) ? OPERATIONS[opKey]! : 'edit'
    // Match patch sections by path whenever headers carry file names, so out-of-order patches never
    // attach one file's hunks to another. Fall back to index only for headerless single-order patches.
    const matched = hasNamedPatchFiles
      ? matchPatchFile(files, used, path, typeof oldPath === 'string' ? oldPath : undefined, kind)
      : files.length === changes.length
        ? files[index]
        : undefined
    const hunks = matched?.hunks
    const unavailable = matched === undefined || matched.binary || (hunks !== undefined && hunks.length === 0 && kind !== 'create' && kind !== 'move')
    return [{
      path,
      operation: kind,
      ...(kind === 'move' && typeof oldPath === 'string' ? { oldPath } : {}),
      diff: unavailable || hunks === undefined ? null : unifiedDiffOfHunks(hunks, kind === 'create'),
    }]
  })
}

/** File changes carried by a tool call, whichever ACP version described them. */
export function fileDiffs(content: readonly ToolContent[]): FileDiff[] {
  return content.flatMap((item): FileDiff[] => {
    const block: unknown = item
    if (!isRecord(block) || block['type'] !== 'diff') return []
    // agy-bridge keeps the original texts, which give a better diff than its whole-file patch.
    const whole = fromTexts(isRecord(block['_meta']) ? block['_meta']['folioV1Diff'] : undefined) ?? fromTexts(block)
    return whole !== null ? [whole] : fromChanges(block)
  })
}
