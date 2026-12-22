import { randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import path from 'node:path'
import { LISTEN_HOST } from '../app/config.ts'

/** Sent with every response. */
export const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
} as const

/** The built web app (`packages/web/dist`). Looked at on every request, so a rebuild shows up on reload. */
export interface WebAssets {
  /** Folder that contains `index.html` and `assets/`. */
  root: string
}

/** Written into `index.html` by the web build; replaced by a fresh nonce on every response. */
export const NONCE_PLACEHOLDER = '__CSP_NONCE__'

/** File types the server hands out from the web build. HTML is deliberately absent: only `/` serves the page. */
const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
}

/**
 * CSP of the app page: scripts and styles from this server only (CodeMirror's inline
 * `<style>` elements carry the nonce), no third-party anything, and the WebSocket back to
 * this very origin. `connect-src 'self'` alone does not cover `ws:` in every browser.
 */
export function contentSecurityPolicy(port: number, nonce: string): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data:",
    "media-src 'self'",
    "font-src 'self' data:",
    "frame-src 'self'",
    `connect-src 'self' ws://${LISTEN_HOST}:${port} ws://localhost:${port}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; ')
}

/**
 * URL path -> folder names, or `undefined` when the path is not an acceptable asset path:
 * every segment is percent-decoded, and empty, hidden (`.x`), `..`, or separator/NUL-bearing
 * segments are refused. (The WHATWG URL parser already folds literal and `%2e` dot segments.)
 */
export function assetSegments(pathname: string): string[] | undefined {
  const segments: string[] = []
  for (const raw of pathname.split('/').slice(1)) {
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return undefined
    }
    if (segment === '' || segment.startsWith('.') || /[\\/\0]/.test(segment)) return undefined
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : segments
}

/** `GET /`: the app page with a per-response CSP nonce. Resolves false when the build has no `index.html`. */
export async function serveIndex(web: WebAssets, res: ServerResponse, port: number, head: boolean): Promise<boolean> {
  let html: string
  try {
    html = await readFile(path.join(web.root, 'index.html'), 'utf8')
  } catch {
    return false
  }
  const nonce = randomBytes(16).toString('base64')
  const body = html.replaceAll(NONCE_PLACEHOLDER, nonce)
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Content-Security-Policy': contentSecurityPolicy(port, nonce),
  })
  res.end(head ? undefined : body)
  return true
}

/**
 * `GET /assets/...` and the like: a regular file inside the web build, of a known type.
 * Symlinks that lead out of the build folder are refused. Resolves false when there is no such file.
 */
export async function serveAsset(web: WebAssets, res: ServerResponse, pathname: string, head: boolean): Promise<boolean> {
  const segments = assetSegments(pathname)
  if (segments === undefined) return false
  const ext = path.extname(segments[segments.length - 1] as string).toLowerCase()
  const type = CONTENT_TYPES[ext]
  if (type === undefined) return false

  let file: string
  try {
    const root = await realpath(web.root)
    file = await realpath(path.join(root, ...segments))
    if (!file.startsWith(root + path.sep)) return false
  } catch {
    return false
  }
  const info = await stat(file).catch(() => undefined)
  if (info === undefined || !info.isFile()) return false

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': type,
    'Content-Length': info.size,
    ...(ext === '.svg' ? { 'Content-Security-Policy': "default-src 'none'" } : {}),
  })
  if (head) {
    res.end()
    return true
  }
  const stream = createReadStream(file)
  res.on('close', () => stream.destroy())
  stream.on('error', () => res.destroy()).pipe(res)
  return true
}
