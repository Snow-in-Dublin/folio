import * as fs from 'node:fs/promises'
import path from 'node:path'
import { FOLIO_DIR } from '@folio/shared'
import { WorkspaceError, parseRelativePath } from './workspace.ts'

/** Windows 8.3 short-name pattern (e.g. `FOLIO~1`, `WORKBE~1`). */
const WIN32_SHORT_NAME = /^[^~]{1,6}~\d+$/

/**
 * Checks whether a single path segment names the internal `.folio` directory.
 * Case/NFC folding applies on every platform; Windows 8.3 short-name blocking
 * is gated strictly to `win32` so POSIX directories are never falsely flagged.
 */
export function isFolioInternalSegment(segment: string, platform: NodeJS.Platform = process.platform): boolean {
  let folded = segment.normalize('NFC').toLowerCase()
  if (platform === 'win32') {
    folded = folded.replace(/[. ]+$/, '')
  }
  if (folded === FOLIO_DIR) return true
  return platform === 'win32' && WIN32_SHORT_NAME.test(folded)
}

/** Alias kept for external callers migrating from the legacy name. */

/**
 * Returns true if `relPath` targets `.folio` itself or anything inside a `.folio` segment.
 * Handles both `/` and `\` separators and optional leading `./`.
 */
export function isFolioInternalPath(relPath: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalized = relPath.replaceAll('\\', '/')
  const rawSegments = normalized.split('/').filter(seg => seg !== '' && seg !== '.')
  if (rawSegments.length === 0) return false
  if (isFolioInternalSegment(rawSegments[0] ?? '', platform)) return true
  return rawSegments.some(seg => seg.normalize('NFC').toLowerCase() === FOLIO_DIR)
}

/**
 * Lexical half of the `.folio` write guard.
 * Refuses writes into `.folio/` except regular files under `.folio/presets/<kind>/...`.
 */
export function assertBrowserWritable(rel: string, platform: NodeJS.Platform = process.platform): string[] {
  let segments: string[]
  try {
    segments = parseRelativePath(rel, platform)
  } catch (error) {
    if (error instanceof WorkspaceError) throw error
    throw new WorkspaceError('invalid_path', error instanceof Error ? error.message : 'invalid path')
  }
  if (segments.length === 0 || !isFolioInternalSegment(segments[0] ?? '', platform)) return segments
  const rest = segments.slice(1).map(segment => segment.normalize('NFC').toLowerCase())
  const allowed = rest[0] === 'presets' && rest.length > 1
  if (!allowed) throw new WorkspaceError('read_only', `.folio is read-only except presets: ${rel}`)
  return segments
}

/**
 * Real-path half of the `.folio` write guard.
 * Ensures a path that resolves into `.folio` lands strictly inside a non-symlink `.folio/presets/` subtree.
 */
export async function assertRealFolioWritable(workspaceRoot: string, segments: string[]): Promise<void> {
  if (segments.length === 0 || !isFolioInternalSegment(segments[0] ?? '')) {
    const lexical = path.join(workspaceRoot, ...segments)
    const real = await deepestReal(lexical)
    if (await isInsideRealFolio(workspaceRoot, real)) {
      throw new WorkspaceError('read_only', '.folio is read-only except presets')
    }
    return
  }
  const lexical = path.join(workspaceRoot, ...segments)
  const presets = path.join(workspaceRoot, FOLIO_DIR, 'presets')
  let cursor = path.join(workspaceRoot, FOLIO_DIR)
  for (const segment of ['presets', ...segments.slice(2)]) {
    cursor = path.join(cursor, segment)
    const linked = await fs.lstat(cursor).catch(() => undefined)
    if (linked === undefined) break
    if (linked.isSymbolicLink()) throw new WorkspaceError('read_only', '.folio/presets contains a symlink')
  }
  const realPresets = await fs.realpath(presets).catch(() => presets)
  const real = await deepestReal(lexical)
  const relative = path.relative(realPresets, real)
  const inside = relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative)
  if (!inside) throw new WorkspaceError('read_only', '.folio is read-only except presets')
}

export async function isInsideRealFolio(workspaceRoot: string, realPath: string): Promise<boolean> {
  const folioDir = path.join(workspaceRoot, FOLIO_DIR)
  const realFolio = await fs.realpath(folioDir).catch(() => folioDir)
  const relative = path.relative(realFolio, realPath)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

export async function assertNotInsideRealFolio(workspaceRoot: string, segments: string[]): Promise<void> {
  const lexical = path.join(workspaceRoot, ...segments)
  const real = await deepestReal(lexical)
  if (await isInsideRealFolio(workspaceRoot, real)) {
    throw new WorkspaceError('read_only', 'accessing .folio/ is not allowed')
  }
}

async function deepestReal(target: string): Promise<string> {
  try {
    return await fs.realpath(target)
  } catch {
    const parent = path.dirname(target)
    if (parent === target) return target
    return path.join(await deepestReal(parent), path.basename(target))
  }
}
