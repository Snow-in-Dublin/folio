import path from 'node:path'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'

export const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i

/** Canonical workspace-relative form of a note path. Throws `invalid_path` for an unsafe or empty one. */
export function normalizeNotePath(relPath: string): string {
  const segments = parseRelativePath(relPath)
  if (segments.length === 0) throw new WorkspaceError('invalid_path', 'note path cannot be empty')
  return segments.join('/')
}

/** File name without its Markdown extension. */
export function noteTitleOf(relPath: string): string {
  const base = path.posix.basename(relPath)
  const stripped = base.replace(MARKDOWN_EXT_RE, '')
  return stripped.length > 0 ? stripped : base
}
