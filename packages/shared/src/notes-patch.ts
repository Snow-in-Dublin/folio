import { sha256Hex } from './sha256.ts'

/**
 * Pure byte-exact non-contiguous UTF-16 patch engine and 3-way block merge classifier (N6 / T21–T24).
 *
 * Guarantees:
 *  - Every edit binds a frozen `[from, to)` UTF-16 half-open range and expected SHA-256 digest.
 *  - Rejects duplicate slotIds, out-of-range offsets, stale digests, and overlapping spans.
 *  - Splices accepted edits in descending offset order and asserts outside-range slices are byte-identical
 *    (preserving CRLF line endings, emoji surrogate pairs, and untouched frontmatter).
 *  - Supports per-slot revert via inverse splice when current text still matches the applied slice hash.
 */

export interface PatchEdit {
  readonly slotId: string
  readonly from: number
  readonly to: number
  readonly expectedHash: string
  readonly replacement: string
}

export interface AppliedPatchRecord {
  readonly slotId: string
  readonly beforeFrom: number
  readonly beforeTo: number
  readonly beforeText: string
  readonly beforeHash: string
  readonly afterFrom: number
  readonly afterTo: number
  readonly afterText: string
  readonly afterHash: string
}

export interface ApplyPatchResult {
  readonly text: string
  readonly applied: readonly AppliedPatchRecord[]
}

export class PatchValidationError extends Error {
  override readonly name = 'PatchValidationError'
  readonly code: 'duplicate_slot' | 'invalid_range' | 'overlap' | 'stale_digest' | 'invariant_failed'

  constructor(code: PatchValidationError['code'], message: string) {
    super(message)
    this.code = code
  }
}

export function textHash(text: string): string {
  return sha256Hex(new TextEncoder().encode(text))
}

/**
 * Applies a set of non-contiguous UTF-16 edits atomically in memory.
 * Verifies every span hash BEFORE mutating, rejects overlaps, preserves untouched bytes verbatim.
 */
export function applyNonContiguousPatches(original: string, edits: readonly PatchEdit[]): ApplyPatchResult {
  if (edits.length === 0) return { text: original, applied: [] }

  const seenSlots = new Set<string>()
  for (const edit of edits) {
    if (seenSlots.has(edit.slotId)) {
      throw new PatchValidationError('duplicate_slot', `duplicate patch slot: ${edit.slotId}`)
    }
    seenSlots.add(edit.slotId)
    if (!Number.isInteger(edit.from) || !Number.isInteger(edit.to) || edit.from < 0 || edit.to < edit.from || edit.to > original.length) {
      throw new PatchValidationError('invalid_range', `invalid patch range [${edit.from}, ${edit.to}) for slot ${edit.slotId}`)
    }
    const slice = original.slice(edit.from, edit.to)
    if (textHash(slice) !== edit.expectedHash) {
      throw new PatchValidationError('stale_digest', `source text changed for slot ${edit.slotId}`)
    }
  }

  // Sort ascending to verify non-overlap and compute post-patch offsets.
  const asc = [...edits].sort((a, b) => a.from - b.from || a.to - b.to)
  for (let i = 1; i < asc.length; i++) {
    const prev = asc[i - 1]!
    const curr = asc[i]!
    if (curr.from < prev.to) {
      throw new PatchValidationError('overlap', `overlapping patch ranges: ${prev.slotId} [${prev.from},${prev.to}) and ${curr.slotId} [${curr.from},${curr.to})`)
    }
  }

  // Track exact untouched gaps for post-condition verification.
  const untouched: { before: string; afterStart: number; afterEnd: number }[] = []
  let cursor = 0
  let delta = 0
  const applied: AppliedPatchRecord[] = []

  for (const edit of asc) {
    const gap = original.slice(cursor, edit.from)
    untouched.push({ before: gap, afterStart: cursor + delta, afterEnd: edit.from + delta })
    const beforeText = original.slice(edit.from, edit.to)
    const afterFrom = edit.from + delta
    const afterTo = afterFrom + edit.replacement.length
    applied.push({
      slotId: edit.slotId,
      beforeFrom: edit.from,
      beforeTo: edit.to,
      beforeText,
      beforeHash: edit.expectedHash,
      afterFrom,
      afterTo,
      afterText: edit.replacement,
      afterHash: textHash(edit.replacement),
    })
    delta += edit.replacement.length - (edit.to - edit.from)
    cursor = edit.to
  }
  untouched.push({ before: original.slice(cursor), afterStart: cursor + delta, afterEnd: original.length + delta })

  // Splice descending so earlier offsets remain exact.
  let next = original
  for (let i = asc.length - 1; i >= 0; i--) {
    const edit = asc[i]!
    next = next.slice(0, edit.from) + edit.replacement + next.slice(edit.to)
  }

  // Verify every untouched gap is 100% identical to original UTF-16 code units.
  for (const gap of untouched) {
    if (next.slice(gap.afterStart, gap.afterEnd) !== gap.before) {
      throw new PatchValidationError('invariant_failed', 'outside-range text changed unexpectedly')
    }
  }

  return { text: next, applied }
}

/**
 * Generates an inverse single-slot patch if the applied snippet is still present cleanly.
 * Refuses to revert blindly when subsequent edits modified the slot or created duplicates.
 */
export function revertSinglePatch(currentText: string, record: AppliedPatchRecord): ApplyPatchResult {
  if (
    record.afterTo <= currentText.length
    && currentText.slice(record.afterFrom, record.afterTo) === record.afterText
  ) {
    return applyNonContiguousPatches(currentText, [
      {
        slotId: `revert:${record.slotId}`,
        from: record.afterFrom,
        to: record.afterTo,
        expectedHash: record.afterHash,
        replacement: record.beforeText,
      },
    ])
  }
  // Search exact unique match only if shifted by earlier/later edits.
  const firstIdx = record.afterText === '' ? -1 : currentText.indexOf(record.afterText)
  if (firstIdx !== -1 && currentText.indexOf(record.afterText, firstIdx + 1) === -1) {
    return applyNonContiguousPatches(currentText, [
      {
        slotId: `revert:${record.slotId}`,
        from: firstIdx,
        to: firstIdx + record.afterText.length,
        expectedHash: record.afterHash,
        replacement: record.beforeText,
      },
    ])
  }
  throw new PatchValidationError('stale_digest', `cannot safely revert slot ${record.slotId}: text was edited after apply or is not unique`)
}

export type BlockMergeOutcome =
  | 'unchanged'
  | 'clean_update'
  | 'user_modified'
  | 'user_deleted'
  | 'ambiguous_location'
  | 'source_missing'

/** Classifies a 3-way block update comparing B (accepted baseline), L (live user text), and G (new generated suggestion). */
export function classifyBlockMerge(input: {
  baseText: string
  liveText: string | null
  generatedText: string
  matchCount: number
  sourceMissing?: boolean
}): BlockMergeOutcome {
  if (input.sourceMissing === true) return 'source_missing'
  if (input.matchCount > 1) return 'ambiguous_location'
  if (input.liveText === null || input.matchCount === 0) return 'user_deleted'
  const baseHash = textHash(input.baseText)
  const liveHash = textHash(input.liveText)
  const genHash = textHash(input.generatedText)
  if (genHash === baseHash) return 'unchanged'
  if (liveHash === baseHash) return 'clean_update'
  return 'user_modified'
}
