import type { FsEntry } from '../gateway/types.ts'
import { isVideoPath } from '@folio/shared'

/** What a workspace file opens as. */
export type FileKind = 'markdown' | 'text' | 'video' | 'pdf' | 'epub' | 'image' | 'audio' | 'binary'

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac'])
const BINARY = new Set([
  'zip', '7z', 'rar', 'gz', 'tar', 'exe', 'dll', 'so', 'docx', 'xlsx', 'pptx',
])

export function extname(path: string): string {
  const name = basename(path)
  const dot = name.lastIndexOf('.')
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase()
}

export function fileKind(path: string): FileKind {
  const ext = extname(path)
  if (ext === 'md' || ext === 'markdown') return 'markdown'
  if (isVideoPath(path)) return 'video'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'epub') return 'epub'
  if (IMAGE_EXTS.has(ext)) return 'image'
  if (AUDIO_EXTS.has(ext)) return 'audio'
  if (BINARY.has(ext)) return 'binary'
  return 'text'
}

/** Media files open with dedicated viewers/players rather than the text editor. */
export function isMediaKind(kind: FileKind): boolean {
  return kind === 'video' || kind === 'pdf' || kind === 'epub' || kind === 'image' || kind === 'audio' || kind === 'binary'
}

export function basename(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? path : path.slice(i + 1)
}

/** Parent directory of a workspace path; `''` is the workspace root. */
export function dirname(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? '' : path.slice(0, i)
}

export function joinPath(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`
}

/** True for `path` itself and everything below it. */
export function isSameOrInside(path: string, parent: string): boolean {
  return path === parent || path.startsWith(`${parent}/`)
}

/** `from` -> `to` for the path itself and for paths below it; other paths are returned unchanged. */
export function movePath(path: string, from: string, to: string): string {
  if (path === from) return to
  return path.startsWith(`${from}/`) ? `${to}${path.slice(from.length)}` : path
}

export type NameProblem = 'empty' | 'dots' | 'separator' | 'control' | 'too_long' | 'exists'

/** Checks a new file or folder name. `siblings` are the names already in the target folder. */
export function checkEntryName(name: string, siblings: readonly string[], ignore?: string): NameProblem | null {
  if (name.trim() === '') return 'empty'
  if (name === '.' || name === '..') return 'dots'
  if (/[/\\]/.test(name)) return 'separator'
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(name)) return 'control'
  if (new TextEncoder().encode(name).length > 255) return 'too_long'
  const lower = name.toLowerCase()
  if (siblings.some(s => s !== ignore && s.toLowerCase() === lower)) return 'exists'
  return null
}

/** A name typed into "new note" without an extension becomes a Markdown file. */
export function withDefaultExtension(name: string): string {
  if (name.trim() === '') return ''
  return name.includes('.') ? name : `${name}.md`
}

const collator = new Intl.Collator(['zh-Hans-CN', 'en'], { numeric: true, sensitivity: 'base' })

/** Folders first, then files; natural order within each group ("第3讲" before "第10讲"). */
export function sortEntries(entries: readonly FsEntry[]): FsEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1
    const bDir = b.type === 'dir' ? 0 : 1
    return aDir - bDir || collator.compare(a.name, b.name)
  })
}

/** Heuristic for files with an unknown extension: NUL bytes mean binary. */
export function looksBinary(text: string): boolean {
  return text.includes('\u0000')
}
