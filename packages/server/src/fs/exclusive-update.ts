import * as fs from 'node:fs/promises'
import path from 'node:path'
import { withFileLock } from '../workspace/file-lock.ts'
import { deepestRealPath } from './containment.ts'
import { KeyedQueue } from './keyed-queue.ts'

/** Module level, because two stores of one process can point at the same file. */
const updates = new KeyedQueue()

/**
 * Runs a read-modify-write of a file in the user config dir alone. The queue orders callers in this
 * process (the lock refuses a second holder in the same process); the lock file orders them against
 * another Folio server that uses the same config dir.
 */
export async function updateFileExclusively<T>(file: string, update: () => Promise<T>): Promise<T> {
  const key = await deepestRealPath(path.resolve(file))
  return updates.run(key, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    return withFileLock(`${file}.lock`, update)
  })
}

/** Reads after the updates this process has already queued. Takes no lock: updates replace the file atomically. */
export async function readAfterUpdates<T>(file: string, read: () => Promise<T>): Promise<T> {
  const key = await deepestRealPath(path.resolve(file))
  return updates.run(key, read)
}
