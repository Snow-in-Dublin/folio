import { createReadStream } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { sessionOwnerKey, type Authenticator } from '../app/auth.ts'
import { LISTEN_HOST } from '../app/config.ts'
import { isStrictlyInside } from '../fs/containment.ts'
import { MCP_PATH } from '../mcp/mcp.ts'
import type { McpService } from '../mcp/mcp.ts'
import { handleMedia } from '../media/media.ts'
import type { MaterialStore } from '../media/materials.ts'
import { handleUploadPut } from '../uploads/http-route.ts'
import type { UploadService } from '../uploads/service.ts'
import { handlePluginAsset } from '../plugins/http-route.ts'
import type { PluginManager } from '../plugins/manager.ts'
import { isFolioInternalPath } from '../workspace/guard.ts'
import { SECURITY_HEADERS, serveAsset, serveIndex } from './static.ts'
import type { WebAssets } from './static.ts'
import { serveMermaidSandbox, serveSandboxMermaidAsset } from './mermaid-sandbox.ts'
import { serveSandboxKatexAsset, serveWidgetSandbox } from './widget-sandbox.ts'

/** Why a request was refused. */
export type Refusal = { status: 401 | 403; reason: string }

export interface HttpDeps {
  auth: Authenticator
  /** The port the server is listening on (known only after `listen`). */
  port(): number
  /** Body of `GET /api/status`. */
  status(): unknown
  /** The built web app to serve at `/`. Without it `/` shows a placeholder page. */
  web?: WebAssets
  /** The MCP endpoint. Present only at `/mcp`, and only with its own bearer token. */
  mcp: McpService
  /** Registered materials of the folder being served (undefined when unbound on Start page). */
  readonly materials: MaterialStore | undefined
  /** Active workspace's streaming upload service (undefined when unbound on Start page). */
  readonly uploads?: UploadService | undefined
  /** User-scoped plugin manager serving assets at `/api/plugins/<id>/<asset>`. */
  readonly plugins?: PluginManager | undefined
  /** Active workspace root for authenticated binary reads (`/api/workspace-file?path=...`: PDF/EPUB/images). */
  readonly workspaceRoot?: string | undefined
  /** Controlled read-only preview for staged note PNG captures (`/notes-staging/<sha256>`). */
  readStagedNoteImage?(digest: string): Promise<Buffer | undefined>
}

/** `Host` values that name this server. Anything else (DNS rebinding) is refused. */
export function allowedHosts(port: number): string[] {
  return [`${LISTEN_HOST}:${port}`, `localhost:${port}`]
}

/** `Origin` values of pages served by this server. Other local pages must not drive it. */
export function allowedOrigins(port: number): string[] {
  return [`http://${LISTEN_HOST}:${port}`, `http://localhost:${port}`]
}

/** Only a direct or same-origin top-level document navigation can start a local UI session.
 * Fetch Metadata limits what other web pages can do; it does not authenticate local processes. */
function isLocalNavigation(req: IncomingMessage): boolean {
  const h = req.headers
  return req.method === 'GET' && h.authorization === undefined
    && h['sec-fetch-mode'] === 'navigate' && h['sec-fetch-dest'] === 'document'
    && (h['sec-fetch-site'] === 'none' || h['sec-fetch-site'] === 'same-origin')
    && (h.origin === undefined || h.origin.toLowerCase() === `http://${h.host?.toLowerCase()}`)
}

/**
 * Checks shared by HTTP requests and WebSocket upgrades, in this order:
 *  1. `Host` must name this server (403);
 *  2. the caller must be authenticated: session cookie or bearer token (401);
 *  3. a browser `Origin`, if present, must be this server's own origin (403).
 *     The cookie is `SameSite=Strict`, but "same site" ignores ports, so another page on
 *     http://127.0.0.1:<other port> would still get it sent. Requests without `Origin`
 *     (not made by a browser page) pass if authenticated.
 * Returns `undefined` when the request may proceed.
 */
export function guard(deps: HttpDeps, req: IncomingMessage): Refusal | undefined {
  const port = deps.port()
  const host = req.headers.host
  if (host === undefined || !allowedHosts(port).includes(host.toLowerCase())) return { status: 403, reason: 'bad host' }
  if (!deps.auth.isAuthorized(req)) return { status: 401, reason: 'unauthorized' }
  const origin = req.headers.origin
  if (origin !== undefined && !allowedOrigins(port).includes(origin.toLowerCase())) return { status: 403, reason: 'bad origin' }
  return undefined
}

function reply(res: ServerResponse, status: number, headers: Record<string, string>, body = ''): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Length': Buffer.byteLength(body), ...headers })
  res.end(body)
}

function replyJson(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  reply(res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value))
}

const placeholder = (hint: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Folio server</title></head>
<body><main><h1>Folio server</h1>
<p>The local server is running. ${hint}</p>
<p>WebSocket gateway: <code>/ws</code>. Status: <code>/api/status</code>.</p></main></body></html>
`

const NO_WEB_UI = 'No web UI is configured for this server.'
const WEB_UI_NOT_BUILT = 'The web UI has not been built yet: run <code>pnpm --filter @folio/web build</code> (or <code>pnpm dev</code>), then reload.'

/** Request listener of the HTTP server. */
export function createRequestHandler(deps: HttpDeps): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const method = req.method ?? 'GET'
    const rawUrl = req.url ?? '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return replyJson(res, 400, { error: 'bad request' })
    let url: URL
    try {
      url = new URL(rawUrl, 'http://localhost')
    } catch {
      return replyJson(res, 400, { error: 'bad request' })
    }
    const readOnly = method === 'GET' || method === 'HEAD'
    const failed = (): void => {
      if (res.headersSent) res.destroy()
      else replyJson(res, 500, { error: 'internal error' })
    }

    // 1. Host check, for every request.
    const host = req.headers.host
    if (host === undefined || !allowedHosts(deps.port()).includes(host.toLowerCase())) return replyJson(res, 403, { error: 'forbidden' })

    // Old bookmarks may contain a retired launch token. Never use it as a credential.
    if (url.searchParams.has('token')) {
      if (url.pathname === '/' && isLocalNavigation(req)) return reply(res, 303, { Location: '/' })
      return replyJson(res, 401, { error: 'unauthorized' })
    }

    // 2. Static offline sandbox shells & assets (zero user data; opaque-origin iframes cannot send session cookies).
    if (readOnly && url.pathname === '/sandbox/widget') {
      serveWidgetSandbox(res, method === 'HEAD')
      return
    }
    if (readOnly && url.pathname.startsWith('/sandbox/katex/')) {
      const subPath = url.pathname.slice('/sandbox/katex/'.length)
      serveSandboxKatexAsset(res, subPath, method === 'HEAD').then(found => {
        if (!found) replyJson(res, 404, { error: 'not found' })
      }, failed)
      return
    }
    if (readOnly && url.pathname === '/sandbox/mermaid') {
      serveMermaidSandbox(res, method === 'HEAD')
      return
    }
    if (readOnly && url.pathname.startsWith('/sandbox/mermaid/')) {
      const subPath = url.pathname.slice('/sandbox/mermaid/'.length)
      serveSandboxMermaidAsset(res, subPath, method === 'HEAD', deps.web).then(found => {
        if (!found) replyJson(res, 404, { error: 'not found' })
      }, failed)
      return
    }

    // 3. `/mcp` takes only its own bearer token: the browser cookie and the access token are refused.
    if (url.pathname === MCP_PATH) {
      if (!deps.mcp.authorized(req)) return replyJson(res, 401, { error: 'unauthorized' }, { 'WWW-Authenticate': 'Bearer' })
      deps.mcp.handle(req, res).catch(failed)
      return
    }

    // A clean browser entry establishes the cookie on the HTML response itself. All
    // assets, media, API calls and upgrades still go through the session guard.
    const refusal = guard(deps, req)
    if (refusal !== undefined) {
      if (refusal.status === 401 && (rawUrl === '/' || rawUrl === '/index.html') && isLocalNavigation(req)) {
        res.setHeader('Set-Cookie', deps.auth.cookieFor(deps.auth.createSession()))
      } else {
        return replyJson(res, refusal.status, { error: refusal.status === 401 ? 'unauthorized' : 'forbidden' })
      }
    }

    // 5. Session revocation endpoint: `POST /api/logout` revokes the caller's cookie session.
    if (url.pathname === '/api/logout') {
      if (method !== 'POST') return replyJson(res, 405, { error: 'method not allowed' }, { Allow: 'POST' })
      deps.auth.revokeRequest(req)
      return replyJson(res, 200, { ok: true }, { 'Set-Cookie': deps.auth.clearCookie() })
    }

    // 6. Chunked streaming upload endpoint (R5 / U03): guarded by Host + session cookie + Origin above.
    if (url.pathname.startsWith('/api/uploads/')) {
      const uploadId = url.pathname.slice('/api/uploads/'.length)
      if (!/^[A-Za-z0-9._:-]+$/.test(uploadId) || deps.uploads === undefined) {
        return replyJson(res, 404, { error: 'upload not available' })
      }
      if (method !== 'PUT') return replyJson(res, 405, { error: 'method not allowed' }, { Allow: 'PUT' })
      const ownerKey = sessionOwnerKey(req)
      void handleUploadPut(deps.uploads, req, res, uploadId, ownerKey).catch(failed)
      return
    }

    if (url.pathname === '/api/workspace-file') {
      if (!readOnly) return replyJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD' })
      if (deps.workspaceRoot === undefined) return replyJson(res, 404, { error: 'no workspace bound' })
      const rel = url.searchParams.get('path') ?? ''
      if (
        rel === ''
        || rel.includes('\0')
        || rel.includes('\\')
        || rel.startsWith('/')
        || rel.split('/').some(seg => seg === '' || seg === '.' || seg === '..')
        || isFolioInternalPath(rel)
      ) {
        return replyJson(res, 400, { error: 'invalid path' })
      }
      const mimeByExt: Record<string, string> = {
        '.pdf': 'application/pdf',
        '.epub': 'application/epub+zip',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
      }
      const dot = rel.lastIndexOf('.')
      const ext = dot >= 0 ? rel.slice(dot).toLowerCase() : ''
      const contentType = mimeByExt[ext]
      if (contentType === undefined) return replyJson(res, 403, { error: 'unsupported file type' })
      void (async () => {
        const realRoot = await realpath(deps.workspaceRoot!)
        const realFile = await realpath(path.join(realRoot, ...rel.split('/')))
        if (!isStrictlyInside(realRoot, realFile)) {
          replyJson(res, 403, { error: 'outside workspace' })
          return
        }
        if (isFolioInternalPath(path.relative(realRoot, realFile))) {
          replyJson(res, 403, { error: 'forbidden path' })
          return
        }
        const info = await stat(realFile)
        if (!info.isFile() || info.size > 256 * 1024 * 1024) {
          replyJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Security-Policy': "default-src 'none'",
          'Content-Type': contentType,
          'Content-Length': info.size,
        })
        if (method === 'HEAD') {
          res.end()
          return
        }
        const stream = createReadStream(realFile)
        res.on('close', () => stream.destroy())
        stream.on('error', () => res.destroy()).pipe(res)
      })().catch(() => {
        if (!res.headersSent) replyJson(res, 404, { error: 'not found' })
        else res.destroy()
      })
      return
    }
    if (url.pathname.startsWith('/api/plugins/')) {
      if (!readOnly) return replyJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD' })
      if (deps.plugins === undefined) return replyJson(res, 404, { error: 'plugins not available' })
      handlePluginAsset(deps.plugins, res, url.pathname, method === 'HEAD').then(found => {
        if (!found) replyJson(res, 404, { error: 'not found' })
      }, failed)
      return
    }
    if (!readOnly) return replyJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET, HEAD' })
    const head = method === 'HEAD'
    if (url.pathname.startsWith('/media/') || url.pathname === '/media') {
      if (deps.materials === undefined) {
        replyJson(res, 404, { error: 'no workspace bound' })
        return
      }
      handleMedia(deps.materials, req, res, url.pathname, head).then(found => {
        if (!found) replyJson(res, 404, { error: 'not found' })
      }, failed)
      return
    }
    if (url.pathname.startsWith('/api/notes/staging/') || url.pathname.startsWith('/notes-staging/')) {
      const raw = url.pathname.startsWith('/api/notes/staging/')
        ? url.pathname.slice('/api/notes/staging/'.length).replace(/\.png$/i, '')
        : url.pathname.slice('/notes-staging/'.length)
      if (!/^[0-9a-f]{64}$/.test(raw) || deps.readStagedNoteImage === undefined) {
        replyJson(res, 404, { error: 'not found' })
        return
      }
      deps.readStagedNoteImage(raw).then(bytes => {
        if (bytes === undefined) {
          replyJson(res, 404, { error: 'not found' })
          return
        }
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'image/png',
          'Content-Length': String(bytes.length),
          'Cache-Control': 'private, max-age=3600',
        })
        res.end(head ? undefined : bytes)
      }, failed)
      return
    }
    const page = (status: number, hint: string): void =>
      reply(res, status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" }, placeholder(hint))
    const web = deps.web
    switch (url.pathname) {
      case '/':
      case '/index.html':
        if (web === undefined) return page(200, NO_WEB_UI)
        serveIndex(web, res, deps.port(), head).then(found => {
          if (!found) page(503, WEB_UI_NOT_BUILT)
        }, failed)
        return
      case '/api/status':
        return replyJson(res, 200, deps.status())
      default:
        if (web === undefined) return replyJson(res, 404, { error: 'not found' })
        serveAsset(web, res, url.pathname, head).then(found => {
          if (!found) replyJson(res, 404, { error: 'not found' })
        }, failed)
        return
    }
  }
}

/** Raw HTTP response for a refused WebSocket upgrade. */
export function upgradeRefusal(status: 401 | 403 | 404): string {
  const text = { 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[status]
  return `HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n`
}
