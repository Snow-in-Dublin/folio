import type { Cue } from './transcript.ts'

/** One line the model changed, as `materials/transcript/correct` returns it. */
export interface UpdatedLine {
  n: number
  text: string
  before: string
}

/** Applies hand edits (index → new text) to a cue list without mutating it. */
export function applyEdits(cues: readonly Cue[], edits: readonly { n: number, text: string }[]): Cue[] {
  const byIndex = new Map(edits.map(edit => [edit.n, edit.text]))
  return cues.map((cue, index) => {
    const text = byIndex.get(index)
    return text === undefined ? cue : { ...cue, text }
  })
}

/** Applies corrected lines to a cue list; returns the new list plus the indices that changed. */
export function applyCorrections(cues: readonly Cue[], updated: readonly UpdatedLine[]): { cues: Cue[], changed: number[] } {
  const byIndex = new Map(updated.map(line => [line.n, line.text]))
  const changed: number[] = []
  const next = cues.map((cue, index) => {
    const text = byIndex.get(index)
    if (text === undefined || text === cue.text) return cue
    changed.push(index)
    return { ...cue, text }
  })
  return { cues: next, changed }
}

/** Indices a correction request should send: the selection, or the row under the playhead. */
export function correctionTargets(selected: ReadonlySet<number>, current: number): number[] {
  if (selected.size > 0) return [...selected].sort((left, right) => left - right)
  return current >= 0 ? [current] : []
}

/** Toggles every row: all selected → clear, otherwise select everything. */
export function toggleAll(selected: ReadonlySet<number>, total: number): Set<number> {
  if (total > 0 && selected.size === total) return new Set()
  return new Set(Array.from({ length: total }, (_, index) => index))
}

/** Adds or removes one row from the selection. */
export function toggleOne(selected: ReadonlySet<number>, index: number): Set<number> {
  const next = new Set(selected)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  return next
}
