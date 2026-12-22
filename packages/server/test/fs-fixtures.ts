import { symlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export const windows = process.platform === 'win32'

/** Junctions do not require the Windows file-symlink privilege. */
export function linkDirectory(target: string, link: string): Promise<void> {
  return windows ? symlink(resolve(dirname(link), target), link, 'junction') : symlink(target, link, 'dir')
}

/** Creates a file symlink; returns false on Windows when Developer Mode symlink privilege is unavailable (EPERM). */
export async function tryLinkFile(target: string, link: string): Promise<boolean> {
  try {
    await symlink(target, link, 'file')
    return true
  } catch (error) {
    if (windows && error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'EPERM') {
      return false
    }
    throw error
  }
}
