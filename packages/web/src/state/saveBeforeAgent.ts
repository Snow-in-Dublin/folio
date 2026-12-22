import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import type { SaveOutcome } from './documents.ts'

/** The part of `DocumentStore` this needs; a small interface keeps it testable. */
export interface DirtyNotes {
  dirtyPaths(): string[]
  save(path: string): Promise<SaveOutcome>
}

export interface SaveDirtyFailure {
  readonly path: string
  readonly reason: string
}

export interface SaveDirtyResult {
  readonly ok: boolean
  readonly failed?: SaveDirtyFailure[]
}

/**
 * Saves every note with unsaved edits before the agent reads or writes files,
 * returning structured failure details for actionable user feedback.
 */
export async function saveDirtyNotesDetailed(notes: DirtyNotes, isCurrent: () => boolean = () => true): Promise<SaveDirtyResult> {
  const failed: SaveDirtyFailure[] = []
  const failedPaths = new Set<string>()
  const record = (path: string, reason: string) => {
    if (failedPaths.has(path)) return
    failedPaths.add(path)
    failed.push({ path, reason })
  }
  for (const path of notes.dirtyPaths()) {
    // A switch during a prior save must not save a same-named file in the new folder.
    if (!isCurrent()) return { ok: false }
    const outcome = await notes.save(path)
    if (outcome.result === 'conflict') {
      record(path, t('ws2.saveBeforeAgent.conflict'))
    } else if (outcome.result === 'error') {
      record(path, describeError(outcome.error))
    } else if (outcome.result !== 'saved') {
      record(path, t('ws2.saveBeforeAgent.failed'))
    } else if (notes.dirtyPaths().includes(path)) {
      record(path, t('ws2.saveBeforeAgent.modifiedDuringSave'))
    }
  }
  if (!isCurrent()) return { ok: false }
  for (const path of notes.dirtyPaths()) {
    record(path, t('ws2.saveBeforeAgent.modifiedDuringSave'))
  }
  return failed.length === 0 ? { ok: true } : { ok: false, failed }
}

/**
 * Saves every note with unsaved edits before the agent reads or writes files.
 *
 * The agent works on the files on disk. Without this, it would not see the user's unsaved text,
 * and an edit it writes would collide with the dirty buffer (the editor then asks to reload or
 * overwrite, losing one side). Returns false when any note could not be saved; nothing is sent then.
 */
export async function saveDirtyNotes(notes: DirtyNotes, isCurrent: () => boolean = () => true): Promise<boolean> {
  return (await saveDirtyNotesDetailed(notes, isCurrent)).ok
}
