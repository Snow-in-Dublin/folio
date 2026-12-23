import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { isErrno } from './errno.ts'

/** Name prefix of atomic-write temp files. The workspace watcher and directory listings skip it. */
export const TEMP_PREFIX = '.folio-tmp-'

export function tempPathIn(dir: string): string {
  return path.join(dir, `${TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
}

/**
 * On Windows, replacing an existing file via `fs.rename` right after `handle.close()` can fail
 * transiently with `EPERM`/`EACCES`/`EBUSY` while antivirus or directory watchers briefly inspect
 * the newly closed file. Retry a few short times before surfacing the underlying error.
 */
export async function renameReplacing(from: string, to: string): Promise<void> {
  if (process.platform !== 'win32') {
    await fs.rename(from, to)
    return
  }
  const delays = [15, 30, 60, 120]
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(from, to)
      return
    } catch (error) {
      const delayMs = delays[attempt]
      if (delayMs === undefined || !isErrno(error, 'EPERM', 'EACCES', 'EBUSY')) throw error
      await new Promise(resolve => setTimeout(resolve, delayMs))
    }
  }
}

/** Writes `text` to a new owner-only temp file next to `file`, then renames it over `file`. */
export async function replaceFileAtomic(file: string, text: string): Promise<void> {
  const temp = tempPathIn(path.dirname(file))
  try {
    await fs.writeFile(temp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    await renameReplacing(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/**
 * `replaceFileAtomic` for the user config dir: missing parent directories are created owner-only.
 * The temp file is created with mode 0600, so the closing chmod only restores owner bits a strict
 * umask removed. It runs after the commit and must not report a finished write as failed.
 */
export async function writePrivateFileAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await replaceFileAtomic(file, text)
  await fs.chmod(file, 0o600).catch(() => undefined)
}

/** Atomically writes pretty-printed JSON inside a workspace. Missing parent directories get the default mode. */
export async function writeJsonAtomic(file: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await replaceFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`)
}
