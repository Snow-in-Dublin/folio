import { closeSync, createReadStream, openSync, readSync } from 'node:fs'
import type { ReadStream } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { sniffContainer } from '@folio/pipeline'
import { findSidecarSubtitles, frameFileNameSchema, isValidMaterialId, materialPath, parseSubtitles } from '@folio/shared'
import type { MaterialStore } from './materials.ts'
import { MaterialStoreError, readSubtitleFile } from './materials.ts'
import { SECURITY_HEADERS } from '../transport/static.ts'
import { WorkspaceError } from '../workspace/workspace.ts'

/** Sidecar subtitles larger than this are refused before they are read (M6). */
export const SUBTITLE_SERVE_MAX_BYTES = 4 * 1024 * 1024

/** How many parsed sidecars to keep. Keyed by device, inode, size and mtime. */
const SUBTITLE_CACHE_LIMIT = 8

const MEDIA_CACHE = 'private, no-cache'

/** One byte range, inclusive, or a reason the request cannot be satisfied. */
export type ByteRange =
  | { kind: 'ok'; start: number; end: number }
  | { kind: 'unsatisfiable' }
  | { kind: 'multipart' }
  | { kind: 'invalid' }

/**
 * Parses one `Range: bytes=...` value against a file of `size` bytes.
 * Multiple ranges (a comma) are `multipart` and are not served.
 * `bytes=a-b`, `bytes=a-` and `bytes=-n` (RFC 9110). An unsatisfiable single range is `unsatisfiable`.
 */
export function parseByteRange(header: string, size: number): ByteRange {
  const match = /^bytes=(.*)$/i.exec(header.trim())
  if (match === null) return { kind: 'invalid' }
  const spec = (match[1] ?? '').trim()
  if (spec.includes(',')) return { kind: 'multipart' }
  const parts = /^(\d*)-(\d*)$/.exec(spec)
  if (parts === null) return { kind: 'invalid' }
  const [, rawStart, rawEnd] = parts
  if (rawStart === '' && rawEnd === '') return { kind: 'invalid' }
  if (size === 0) return { kind: 'unsatisfiable' }
  if (rawStart === '') {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'unsatisfiable' }
    const length = Math.min(suffix, size)
    return { kind: 'ok', start: size - length, end: size - 1 }
  }
  const start = Number(rawStart)
  if (!Number.isSafeInteger(start) || start >= size) return { kind: 'unsatisfiable' }
  const end = rawEnd === '' ? size - 1 : Number(rawEnd)
  if (!Number.isSafeInteger(end) || end < start) return { kind: 'unsatisfiable' }
  return { kind: 'ok', start, end: Math.min(end, size - 1) }
}

export function videoContentType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4'
  if (ext === '.webm') return 'video/webm'
  if (ext === '.mkv') return 'video/x-matroska'
  return 'application/octet-stream'
}

function imageContentType(name: string): string | undefined {
  const ext = path.extname(name).toLowerCase()
  if (ext === '.png') return 'image/png'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  return undefined
}

/** `size-mtimeMs`, weak so a rewritten file of the same size and mtime still matches. Mtime is whole seconds. */
export function mediaEtag(info: Stats): string {
  return `W/"${info.size}-${Math.floor(info.mtimeMs / 1000)}"`
}

function httpDate(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toUTCString()
}

/** True when `If-Range` names this file, so a range may be answered with 206. A date is compared at one-second resolution. */
function ifRangeMatches(header: string | undefined, info: Stats): boolean {
  if (header === undefined) return true
  const value = header.trim()
  if (value.startsWith('W/') || value.startsWith('"')) return value === mediaEtag(info)
  const modified = Date.parse(value)
  return Number.isFinite(modified) && Math.floor(modified / 1000) >= Math.floor(info.mtimeMs / 1000)
}

/** `If-None-Match` lists this etag, or `If-Modified-Since` is at least the file's mtime (one-second resolution). */
function notModified(req: IncomingMessage, info: Stats, etag: string): boolean {
  const match = headerOne(req.headers['if-none-match'])
  if (match !== undefined) {
    return match.split(',').some(part => part.trim() === etag || part.trim() === '*')
  }
  const since = headerOne(req.headers['if-modified-since'])
  if (since === undefined) return false
  const modified = Date.parse(since)
  return Number.isFinite(modified) && Math.floor(modified / 1000) >= Math.floor(info.mtimeMs / 1000)
}

interface MediaRoute {
  kind: 'video' | 'frames' | 'subtitles'
  id: string
  name?: string
}

/** `/media/<id>`, `/media/<id>/frames/<name>`, `/media/<id>/subtitles.json`. Anything else is undefined. */
export function parseMediaPath(pathname: string): MediaRoute | undefined {
  const raw = pathname.split('/').slice(1)
  if (raw[0] !== 'media' || raw.length < 2 || raw.length > 4) return undefined
  let id: string
  try {
    id = decodeURIComponent(raw[1] ?? '')
  } catch {
    return undefined
  }
  if (!isValidMaterialId(id)) return undefined
  if (raw.length === 2) return { kind: 'video', id }
  if (raw[2] === 'subtitles.json' && raw.length === 3) return { kind: 'subtitles', id }
  if (raw[2] !== 'frames' || raw.length !== 4) return undefined
  let name: string
  try {
    name = decodeURIComponent(raw[3] ?? '')
  } catch {
    return undefined
  }
  if (!frameFileNameSchema.safeParse(name).success) return undefined
  return { kind: 'frames', id, name }
}

function headerOne(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value
}

function writeHead(res: ServerResponse, status: number, headers: Record<string, string | number>): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Cache-Control': MEDIA_CACHE, ...headers })
}

/** `dev:ino:size:mtimeMs` of a regular file. */
function fileKey(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
}

interface CacheEntry<T> {
  key: string
  value: T
}

/** Tiny LRU. Newest entries stay. */
function remember<T>(cache: CacheEntry<T>[], key: string, value: T, limit: number): void {
  const index = cache.findIndex(entry => entry.key === key)
  if (index >= 0) cache.splice(index, 1)
  cache.push({ key, value })
  if (cache.length > limit) cache.shift()
}

function recall<T>(cache: CacheEntry<T>[], key: string): T | undefined {
  const index = cache.findIndex(entry => entry.key === key)
  if (index < 0) return undefined
  const [entry] = cache.splice(index, 1)
  if (entry === undefined) return undefined
  cache.push(entry)
  return entry.value
}

const containerCache: CacheEntry<string>[] = []

/** Container name from the file header, cached so a Range request does not re-read it. Unrecognised files return `''`. */
function containerOf(file: string, info: Stats): string {
  const key = fileKey(info)
  const cached = recall(containerCache, key)
  if (cached !== undefined) return cached
  let name = ''
  const fd = openSync(file, 'r')
  try {
    const header = Buffer.alloc(64 * 1024)
    const n = readSync(fd, header, 0, header.length, 0)
    try {
      name = sniffContainer(header.subarray(0, n))
    } catch {
      name = ''
    }
  } finally {
    closeSync(fd)
  }
  remember(containerCache, key, name, 32)
  return name
}

/** Content type from the container, falling back to the extension. */
export function contentTypeFor(file: string, info: Stats): string {
  const container = containerOf(file, info)
  if (container === 'mp4') return 'video/mp4'
  if (container === 'matroska') {
    return path.extname(file).toLowerCase() === '.webm' ? 'video/webm' : 'video/x-matroska'
  }
  return videoContentType(file)
}

/**
 * True when `real` is the directory `root` or anything inside it.
 * Compared case-insensitively: a substituted `.folio` must not be reachable either way.
 */
export function realPathInside(root: string, real: string): boolean {
  const relative = path.relative(root, real)
  if (relative === '') return true
  const folded = relative.toLowerCase()
  return folded !== '..' && !folded.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/** Real path of `.folio`, or its lexical path when the directory does not exist. */
async function folioRoot(workspaceRoot: string): Promise<string> {
  const lexical = path.join(workspaceRoot, '.folio')
  return realpath(lexical).catch(() => lexical)
}

/**
 * `realpath` of a file that must live inside the real workspace and outside the real `.folio`.
 * `undefined` when missing or forbidden. A sidecar subtitle found by directory listing is only
 * checked here, so this is what stops `lecture.srt -> /elsewhere/private.srt`.
 */
async function guardedFile(workspaceRoot: string, file: string): Promise<string | undefined> {
  let real: string
  try {
    real = await realpath(file)
  } catch {
    return undefined
  }
  const workspace = await realpath(workspaceRoot).catch(() => workspaceRoot)
  if (!realPathInside(workspace, real)) return undefined
  const root = await folioRoot(workspaceRoot)
  if (realPathInside(root, real)) return undefined
  return real
}

const subtitleCache: CacheEntry<{ segments: { start: number; end: number; text: string }[]; file: string }>[] = []

/** Open media streams. Tests assert a disconnect destroys them. */
let openStreams = 0

/** How many file streams `/media` currently has open. */
export function mediaOpenStreams(): number {
  return openStreams
}

function sendEmpty(res: ServerResponse, status: number, headers: Record<string, string | number> = {}): void {
  writeHead(res, status, { 'Content-Length': 0, ...headers })
  res.end()
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value))
  writeHead(res, status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length })
  res.end(body)
}

/** No symlink anywhere from `.folio/materials/<id>` through `frames/` to the file. */
async function frameFilePath(root: string, id: string, name: string): Promise<string | undefined> {
  const segments = [...materialPath(id, 'frames').split('/'), name]
  let current = root
  for (const segment of segments) {
    if (segment.includes('/') || segment.includes('\\') || segment.includes('\u0000')) return undefined
    current = path.join(current, segment)
    const info = await lstat(current).catch(() => undefined)
    if (info === undefined) return undefined
    if (info.isSymbolicLink()) return undefined
  }
  return current
}

function pipeFile(req: IncomingMessage, res: ServerResponse, file: string, start: number, end: number): void {
  const stream: ReadStream = createReadStream(file, { start, end })
  openStreams += 1
  let settled = false
  const stop = (): void => {
    if (settled) return
    settled = true
    openStreams -= 1
    stream.destroy()
  }
  req.on('close', stop)
  res.on('close', stop)
  stream.on('end', stop)
  stream.on('error', () => {
    stop()
    if (!res.headersSent) sendEmpty(res, 500)
    else res.destroy()
  })
  stream.pipe(res)
}

/** `sourcePath` after the lexical path is known not to be a symlink into `.folio`. */
async function openSource(materials: MaterialStore, id: string): Promise<string | undefined> {
  const record = await materials.get(id)
  if (record === undefined) return undefined
  const lexical = path.join(materials.workspace.root, ...record.path.split('/'))
  const linked = await lstat(lexical).catch(() => undefined)
  if (linked?.isSymbolicLink() === true) {
    const target = await realpath(lexical).catch(() => undefined)
    if (target === undefined) return undefined
    const root = await folioRoot(materials.workspace.root)
    if (realPathInside(root, target)) return undefined
  }
  const located = await materials.sourcePath(id)
  return guardedFile(materials.workspace.root, located)
}

async function serveVideo(materials: MaterialStore, req: IncomingMessage, res: ServerResponse, id: string, head: boolean): Promise<void> {
  const file = await openSource(materials, id)
  if (file === undefined) return sendEmpty(res, 404)
  const info = await stat(file).catch(() => undefined)
  if (info === undefined || !info.isFile()) return sendEmpty(res, 404)
  const etag = mediaEtag(info)
  const common = {
    'Content-Type': contentTypeFor(file, info),
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': httpDate(info.mtimeMs),
  }
  const rangeHeader = headerOne(req.headers.range)
  const ifRange = headerOne(req.headers['if-range'])
  if (rangeHeader === undefined && notModified(req, info, etag)) {
    return sendEmpty(res, 304, common)
  }
  if (rangeHeader === undefined || !ifRangeMatches(ifRange, info)) {
    writeHead(res, 200, { ...common, 'Content-Length': info.size })
    if (head || info.size === 0) {
      res.end()
      return
    }
    pipeFile(req, res, file, 0, info.size - 1)
    return
  }
  const range = parseByteRange(rangeHeader, info.size)
  // A multi-range request is not served: 416 with the whole size, never the file body.
  if (range.kind === 'multipart' || range.kind !== 'ok') {
    return sendEmpty(res, 416, { ...common, 'Content-Range': `bytes */${info.size}` })
  }
  const length = range.end - range.start + 1
  writeHead(res, 206, { ...common, 'Content-Length': length, 'Content-Range': `bytes ${range.start}-${range.end}/${info.size}` })
  if (head) {
    res.end()
    return
  }
  pipeFile(req, res, file, range.start, range.end)
}

async function serveFrame(materials: MaterialStore, req: IncomingMessage, res: ServerResponse, id: string, name: string, head: boolean): Promise<void> {
  const type = imageContentType(name)
  if (type === undefined) return sendEmpty(res, 404)
  const material = await materials.get(id)
  if (material === undefined) return sendEmpty(res, 404)
  const file = await frameFilePath(materials.workspace.root, id, name)
  if (file === undefined) return sendEmpty(res, 404)
  const info = await stat(file).catch(() => undefined)
  if (info === undefined || !info.isFile()) return sendEmpty(res, 404)
  writeHead(res, 200, { 'Content-Type': type, 'Content-Length': info.size })
  if (head) {
    res.end()
    return
  }
  pipeFile(req, res, file, 0, info.size - 1)
}

async function serveSidecar(materials: MaterialStore, res: ServerResponse, id: string, head: boolean): Promise<void> {
  const real = await openSource(materials, id)
  if (real === undefined) return sendEmpty(res, 404)
  const dir = path.dirname(real)
  const names = await readdir(dir).catch(() => [] as string[])
  const stem = path.basename(real)
  const sidecars = findSidecarSubtitles(stem, names)
  const chosen = sidecars[0]
  if (chosen === undefined) return sendEmpty(res, 404)
  const candidate = path.join(dir, path.basename(chosen.path))
  const absolute = await guardedFile(materials.workspace.root, candidate)
  if (absolute === undefined) return sendEmpty(res, 404)
  const info = await stat(absolute).catch(() => undefined)
  if (info === undefined || !info.isFile()) return sendEmpty(res, 404)
  if (info.size > SUBTITLE_SERVE_MAX_BYTES) return sendJson(res, 413, { error: 'too_large' })
  const key = fileKey(info)
  const cached = recall(subtitleCache, key)
  const fileLabel = path.posix.basename(chosen.path)
  if (cached !== undefined) {
    if (head) return sendEmpty(res, 200, { 'Content-Type': 'application/json; charset=utf-8' })
    return sendJson(res, 200, { segments: cached.segments, source: 'external', file: fileLabel })
  }
  const handle = await open(absolute, 'r').catch(() => undefined)
  if (handle === undefined) return sendEmpty(res, 404)
  let bytes: Buffer
  try {
    bytes = Buffer.alloc(info.size)
    await handle.read(bytes, 0, info.size, 0)
  } finally {
    await handle.close()
  }
  let text: string
  try {
    text = readSubtitleFile(bytes, SUBTITLE_SERVE_MAX_BYTES, path.basename(absolute))
  } catch (error) {
    if (error instanceof MaterialStoreError) return sendJson(res, 422, { error: error.code })
    throw error
  }
  const segments = parseSubtitles(text, chosen.format).map(segment => ({ start: segment.start, end: segment.end, text: segment.text }))
  remember(subtitleCache, key, { segments, file: fileLabel }, SUBTITLE_CACHE_LIMIT)
  if (head) return sendEmpty(res, 200, { 'Content-Type': 'application/json; charset=utf-8' })
  sendJson(res, 200, { segments, source: 'external', file: fileLabel })
}

/**
 * `GET/HEAD /media/<id>` streams a registered material's source video (Range requests).
 * `GET /media/<id>/frames/<name>` serves one frame image.
 * `GET /media/<id>/subtitles.json` parses the sidecar subtitle next to the video.
 * Returns false when the path is not a media route (the caller answers 404).
 */
function mediaStatus(error: WorkspaceError | MaterialStoreError): number {
  if (error instanceof MaterialStoreError && (error.code === 'read_only' || error.code === 'conflict')) return 409
  if (error instanceof WorkspaceError && error.code === 'read_only') return 409
  if (error instanceof MaterialStoreError && error.code === 'too_large') return 413
  return 404
}

export async function handleMedia(materials: MaterialStore, req: IncomingMessage, res: ServerResponse, pathname: string, head: boolean): Promise<boolean> {
  const route = parseMediaPath(pathname)
  if (route === undefined) return false
  try {
    if (route.kind === 'video') await serveVideo(materials, req, res, route.id, head)
    else if (route.kind === 'frames' && route.name !== undefined) await serveFrame(materials, req, res, route.id, route.name, head)
    else await serveSidecar(materials, res, route.id, head)
  } catch (error) {
    if (error instanceof WorkspaceError || error instanceof MaterialStoreError) {
      console.error(`media ${route.kind} ${route.id}: ${error.name} ${error.code}`)
      if (!res.headersSent) sendJson(res, mediaStatus(error), { error: error.code })
      return true
    }
    throw error
  }
  return true
}
