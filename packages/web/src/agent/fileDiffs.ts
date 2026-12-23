import type { ToolContent } from '../gateway/types.ts'
import { buildUnifiedDiff, parseGitPatch, unifiedDiffOfHunks } from '../lib/diff.ts'
import type { UnifiedDiff } from '../lib/diff.ts'

export interface FileDiff {
  path: string
  operation: 'create' | 'edit' | 'delete' | 'move'
  /** Where a moved file comes from. */
  oldPath?: string
  /** `null`: the agent named the file but sent no text to show. */
  diff: UnifiedDiff | null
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

/** ACP v1 body: the whole old and new text of one file. */
function fromTexts(value: unknown): FileDiff | null {
  if (!isRecord(value)) return null
  const { path, oldText, newText } = value
  if (typeof path !== 'string' || typeof newText !== 'string') return null
  const before = typeof oldText === 'string' ? oldText : null
  return { path, operation: before === null ? 'create' : 'edit', diff: buildUnifiedDiff(before, newText) }
}

/** ACP v2 body: a list of changes, with an optional Git patch that carries their text. */
function fromChanges(block: Record<string, unknown>): FileDiff[] {
  const changes = Array.isArray(block['changes']) ? block['changes'].filter(isRecord) : []
  const patch = isRecord(block['patch']) && block['patch']['format'] === 'git_patch' ? block['patch']['text'] : undefined
  const files = typeof patch === 'string' ? parseGitPatch(patch) : []
  return changes.flatMap((change, index): FileDiff[] => {
    const { path, oldPath, operation } = change
    if (typeof path !== 'string') return []
    const kind = OPERATIONS[String(operation)] ?? 'edit'
    // A patch may cover only some of the changes; without a one-to-one match, show no text rather than the wrong one.
    const hunks = files.length === changes.length ? files[index] : undefined
    const empty = hunks?.length === 0 && kind !== 'create' && kind !== 'move'
    return [{
      path,
      operation: kind,
      ...(kind === 'move' && typeof oldPath === 'string' ? { oldPath } : {}),
      diff: hunks === undefined || empty ? null : unifiedDiffOfHunks(hunks, kind === 'create'),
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
