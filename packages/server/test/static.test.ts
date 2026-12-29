import { windows, linkDirectory } from './fs-fixtures.ts'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { NONCE_PLACEHOLDER, assetSegments, contentSecurityPolicy } from '../src/transport/static.ts'
import { BROKEN_BACKEND, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const INDEX = `<!doctype html><html><head><meta name="csp-nonce" content="${NONCE_PLACEHOLDER}"><title>app</title></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>`

let base: string
let webRoot: string
let t: TestServer
let empty: TestServer

interface Reply {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

/** Raw request, so that the path is sent exactly as written and Host can be changed. */
function raw(server: TestServer, path: string, options: { method?: string; cookie?: string | null; host?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: options.host ?? `127.0.0.1:${server.running.port}` }
    const cookie = options.cookie === undefined ? server.cookie : options.cookie
    if (cookie !== null) headers['Cookie'] = cookie
    const req = request({ host: '127.0.0.1', port: server.running.port, method: options.method ?? 'GET', path, headers }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', d => (body += d))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), 'wb-web-'))
  webRoot = join(base, 'dist')
  await mkdir(join(webRoot, 'assets'), { recursive: true })
  await writeFile(join(webRoot, 'index.html'), INDEX)
  await writeFile(join(webRoot, 'assets', 'app.js'), 'console.log("app")')
  await writeFile(join(webRoot, 'assets', 'app.css'), 'body{color:red}')
  await writeFile(join(webRoot, 'assets', 'data.bin'), 'x')
  await writeFile(join(webRoot, '.hidden.js'), 'secret')
  await writeFile(join(base, 'secret.js'), 'top secret')
  if (windows) await linkDirectory(base, join(webRoot, 'assets', 'linked'))
  else await symlink(join(base, 'secret.js'), join(webRoot, 'assets', 'link.js'))
  t = await startTestServer({ backend: BROKEN_BACKEND, webRoot })
  const missing = join(base, 'not-built')
  empty = await startTestServer({ backend: BROKEN_BACKEND, webRoot: missing })
})

afterAll(async () => {
  await t?.stop()
  await empty?.stop()
  await rm(base, { recursive: true, force: true })
})

describe('serving the web app', () => {
  it('serves index.html at / with a fresh nonce in the page and in the CSP', async () => {
    const first = await raw(t, '/')
    const second = await raw(t, '/')
    expect(first.status).toBe(200)
    expect(first.headers['content-type']).toBe('text/html; charset=utf-8')
    const nonce = /name="csp-nonce" content="([^"]+)"/.exec(first.body)?.[1]
    expect(nonce).toBeDefined()
    expect(first.body).not.toContain(NONCE_PLACEHOLDER)
    const csp = String(first.headers['content-security-policy'])
    expect(csp).toContain(`style-src 'self' 'nonce-${nonce}'`)
    expect(csp).toBe(contentSecurityPolicy(t.running.port, nonce as string))
    const other = /name="csp-nonce" content="([^"]+)"/.exec(second.body)?.[1]
    expect(other).not.toBe(nonce)
  })

  it('locks the CSP down: no inline scripts, no third parties, WebSocket only to this origin', () => {
    const csp = contentSecurityPolicy(8787, 'abc')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("script-src 'self'")
    expect(csp).not.toContain('unsafe-inline')
    expect(csp).not.toContain('unsafe-eval')
    expect(csp).toContain("connect-src 'self' ws://127.0.0.1:8787 ws://localhost:8787")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toMatch(/https?:\/\//)
  })

  it('serves built assets with the right type and nosniff', async () => {
    const js = await raw(t, '/assets/app.js')
    expect(js.status).toBe(200)
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(js.headers['x-content-type-options']).toBe('nosniff')
    expect(js.body).toBe('console.log("app")')
    const css = await raw(t, '/assets/app.css')
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8')
    expect(css.headers['content-length']).toBe(String('body{color:red}'.length))
  })

  it('answers HEAD without a body and refuses other methods', async () => {
    const head = await raw(t, '/assets/app.js', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect((await raw(t, '/assets/app.js', { method: 'POST' })).status).toBe(405)
  })

  it('keeps /api/status next to the app', async () => {
    const res = await raw(t, '/api/status')
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body)).toMatchObject({ ok: true })
  })

  it('serves the isolated offline /sandbox/mermaid shell and script with sandbox CSP', async () => {
    const shell = await raw(t, '/sandbox/mermaid', { cookie: null })
    expect(shell.status).toBe(200)
    expect(shell.headers['content-type']).toBe('text/html; charset=utf-8')
    const csp = String(shell.headers['content-security-policy'])
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(shell.body).toContain('/sandbox/mermaid/mermaid.min.js')

    const scriptHead = await raw(t, '/sandbox/mermaid/mermaid.min.js', { method: 'HEAD', cookie: null })
    expect(scriptHead.status).toBe(200)
    expect(scriptHead.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(Number(scriptHead.headers['content-length'])).toBeGreaterThan(100_000)

    const missing = await raw(t, '/sandbox/mermaid/other.js', { cookie: null })
    expect(missing.status).toBe(404)
  })
})

describe('access control stays in force', () => {
  it('needs the session cookie for non-navigation page requests and for every asset', async () => {
    for (const path of ['/', '/index.html', '/assets/app.js', '/assets/app.css', '/does-not-exist.js']) {
      const res = await raw(t, path, { cookie: null })
      expect(res.status, path).toBe(401)
      expect(res.body, path).not.toContain('console.log')
      expect(res.body, path).not.toContain('csp-nonce')
    }
  })

  it('checks Host before anything else (DNS rebinding)', async () => {
    expect((await raw(t, '/assets/app.js', { host: `evil.example:${t.running.port}` })).status).toBe(403)
    expect((await raw(t, '/', { host: 'evil.example' })).status).toBe(403)
  })

  it('refuses a foreign Origin on assets', async () => {
    const res = await new Promise<Reply>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port: t.running.port, path: '/assets/app.js', headers: { Cookie: t.cookie, Origin: 'http://127.0.0.1:1' } },
        r => {
          r.resume()
          r.on('end', () => resolve({ status: r.statusCode ?? 0, headers: r.headers, body: '' }))
        },
      )
      req.on('error', reject)
      req.end()
    })
    expect(res.status).toBe(403)
  })

  it('does not exchange URL tokens for a browser session', async () => {
    const token = t.running.token
    expect((await raw(t, `/assets/app.js?token=${token}`, { cookie: null })).status).toBe(401)
    expect((await raw(t, `/index.html?token=${token}`, { cookie: null })).status).toBe(401)
    expect((await raw(t, `/?token=${token}`, { cookie: null })).status).toBe(401)
  })
})

describe('what is not served', () => {
  it('rejects traversal, encoded separators, NUL and hidden files', async () => {
    const paths = [
      '/assets/..%2f..%2fsecret.js',
      '/assets/%2e%2e%2fsecret.js',
      '/assets/..%5c..%5csecret.js',
      '/assets/%00app.js',
      '/assets/app.js%00.png',
      '/.hidden.js',
      '/assets/%zz',
      '//assets/app.js',
    ]
    for (const path of paths) {
      const res = await raw(t, path)
      expect([400, 404], path).toContain(res.status)
      expect(res.body, path).not.toContain('secret')
    }
  })

  it('does not follow a symlink out of the build folder', async () => {
    const res = await raw(t, windows ? '/assets/linked/secret.js' : '/assets/link.js')
    expect(res.status).toBe(404)
    expect(res.body).not.toContain('top secret')
  })

  it('serves only known file types, never directories or raw HTML', async () => {
    expect((await raw(t, '/assets/data.bin')).status).toBe(404)
    expect((await raw(t, '/assets/')).status).toBe(404)
    expect((await raw(t, '/assets')).status).toBe(404)
    expect((await raw(t, '/missing.js')).status).toBe(404)
  })

  it('shows a hint instead of the app while the build is missing', async () => {
    const res = await raw(empty, '/')
    expect(res.status).toBe(503)
    expect(res.body).toContain('Folio server')
    expect(res.body).toContain('has not been built')
    expect(res.headers['content-security-policy']).toBe("default-src 'none'")
    expect((await raw(empty, '/assets/app.js')).status).toBe(404)
  })
})

describe('assetSegments', () => {
  it('decodes segments and refuses unsafe ones', () => {
    expect(assetSegments('/assets/a%20b.js')).toEqual(['assets', 'a b.js'])
    expect(assetSegments('/')).toBeUndefined()
    expect(assetSegments('/a/../b')).toBeUndefined()
    expect(assetSegments('/a/%2e%2e/b')).toBeUndefined()
    expect(assetSegments('/a%2fb')).toBeUndefined()
    expect(assetSegments('/a%5cb')).toBeUndefined()
    expect(assetSegments('/.env')).toBeUndefined()
    expect(assetSegments('/a//b')).toBeUndefined()
  })
})
