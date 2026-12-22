import { request } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Authenticator, SESSION_COOKIE, readCookie, safeEqual } from '../src/app/auth.ts'
import { BROKEN_BACKEND, TestClient, navigationHeaders, openBrowserSession, startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

let t: TestServer
let other: TestServer

beforeAll(async () => {
  // The backend is irrelevant here; a missing one keeps these tests fast.
  t = await startTestServer({ backend: BROKEN_BACKEND })
  other = await startTestServer({ backend: BROKEN_BACKEND })
})

afterAll(async () => {
  await t.stop()
  await other.stop()
})

/** Raw HTTP request, so that Host and Origin can be set freely. */
function raw(
  port: number,
  options: { method?: string; path?: string; headers?: Record<string, string> },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path ?? '/', headers: options.headers }, res => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', d => (body += d))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('Authenticator', () => {
  it('generates a long random token per instance', () => {
    const a = new Authenticator()
    const b = new Authenticator()
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(a.token).not.toBe(b.token)
    expect(() => new Authenticator('short')).toThrow(/at least 16/)
  })

  it('compares in constant time and rejects empty candidates', () => {
    const auth = new Authenticator('0123456789abcdef-token')
    expect(auth.checkToken('0123456789abcdef-token')).toBe(true)
    expect(auth.checkToken('0123456789abcdef-tokeN')).toBe(false)
    expect(auth.checkToken('')).toBe(false)
    expect(auth.checkToken(null)).toBe(false)
    expect(auth.checkToken(undefined)).toBe(false)
    expect(safeEqual('a', 'a')).toBe(true)
    expect(safeEqual('a', 'ab')).toBe(false)
  })

  it('issues cookie sessions that differ from the token', () => {
    const auth = new Authenticator()
    const session = auth.createSession()
    expect(session).not.toBe(auth.token)
    expect(auth.cookieFor(session)).toBe(`${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`)
    expect(readCookie(`a=1; ${SESSION_COOKIE}=${session}; b=2`, SESSION_COOKIE)).toBe(session)
    expect(readCookie(undefined, SESSION_COOKIE)).toBeUndefined()
    expect(readCookie('x=1', SESSION_COOKIE)).toBeUndefined()
  })

  it('enforces absolute TTL, sliding idle timeout, and explicit session revocation', () => {
    let clock = 1_000_000
    const auth = new Authenticator('0123456789abcdef-token', {
      sessionTtlMs: 10_000,
      idleTimeoutMs: 4_000,
      now: () => clock,
    })
    const reqWith = (session: string) => ({ headers: { cookie: `${SESSION_COOKIE}=${session}` } }) as never

    const s1 = auth.createSession()
    const s2 = auth.createSession()
    expect(auth.activeSessionCount()).toBe(2)

    // Sliding activity keeps s1 alive across idle intervals while s2 idles out.
    clock += 3_000
    expect(auth.isAuthorized(reqWith(s1))).toBe(true)
    clock += 2_000
    expect(auth.isAuthorized(reqWith(s1))).toBe(true)
    expect(auth.isAuthorized(reqWith(s2))).toBe(false)

    // Absolute TTL expires s1 even with continual activity.
    clock += 3_000
    expect(auth.isAuthorized(reqWith(s1))).toBe(true)
    clock += 3_000
    expect(auth.isAuthorized(reqWith(s1))).toBe(false)
    expect(auth.activeSessionCount()).toBe(0)

    // Explicit revocation removes individual or all sessions.
    const s3 = auth.createSession()
    const s4 = auth.createSession()
    expect(auth.revokeSession(s3)).toBe(true)
    expect(auth.revokeSession(s3)).toBe(false)
    expect(auth.isAuthorized(reqWith(s3))).toBe(false)
    expect(auth.isAuthorized(reqWith(s4))).toBe(true)
    expect(auth.revokeAll()).toBe(1)
    expect(auth.isAuthorized(reqWith(s4))).toBe(false)
    expect(auth.clearCookie()).toContain('Max-Age=0')
  })
})

describe('binding', () => {
  it('listens on 127.0.0.1 only', () => {
    expect(t.running.boundAddress).toBe('127.0.0.1')
    expect(t.running.host).toBe('127.0.0.1')
    expect(t.running.url).toBe(`http://127.0.0.1:${t.running.port}/`)
  })
})

describe('HTTP without credentials', () => {
  it.each([
    ['GET', '/'],
    ['GET', '/api/status'],
    ['GET', '/ws'],
    ['GET', '/anything/else'],
    ['POST', '/'],
    ['PUT', '/api/status'],
    ['DELETE', '/'],
    ['HEAD', '/'],
    ['OPTIONS', '/'],
  ])('%s %s -> 401', async (method, path) => {
    const res = await raw(t.running.port, { method, path })
    expect(res.status).toBe(401)
    expect(res.headers['set-cookie']).toBeUndefined()
    expect(res.body).not.toContain('Folio server') // no content leaks to unauthenticated callers
    expect(res.body).not.toContain(t.running.token)
  })

  it('sends no CORS headers', async () => {
    const res = await raw(t.running.port, { path: '/', headers: { Origin: 'http://evil.example' } })
    expect(res.status).toBe(401)
    expect(Object.keys(res.headers).filter(h => h.startsWith('access-control-'))).toEqual([])
  })
})

describe('local browser entry', () => {
  it('rejects a wrong token, an empty token and a token for a different launch', async () => {
    for (const token of ['wrong', '', other.running.token, t.running.token.slice(0, -1)]) {
      const res = await raw(t.running.port, { path: `/?token=${encodeURIComponent(token)}` })
      expect(res.status).toBe(401)
      expect(res.headers['set-cookie']).toBeUndefined()
    }
  })

  it('does not accept a token in any URL', async () => {
    const good = t.running.token
    for (const path of [`/?token=${good}`, `/api/status?token=${good}`, `/ws?token=${good}`, `/x?token=${good}`, `//?token=${good}`]) {
      const res = await raw(t.running.port, { path })
      expect(res.status, path).toBeGreaterThanOrEqual(400)
      expect(res.headers['set-cookie'], path).toBeUndefined()
    }
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = await raw(t.running.port, { method, path: `/?token=${good}` })
      expect(res.status).toBe(401)
      expect(res.headers['set-cookie']).toBeUndefined()
    }
  })

  it('opens the plain root directly and reuses the HttpOnly session on refresh', async () => {
    const res = await raw(t.running.port, { headers: navigationHeaders })
    expect(res.status).toBe(200)
    expect(res.headers['location']).toBeUndefined()
    const cookie = res.headers['set-cookie']?.[0] ?? ''
    expect(cookie).toMatch(/^folio_session=[A-Za-z0-9_-]{43}; HttpOnly; SameSite=Strict; Path=\/$/)
    expect(cookie).not.toContain(t.running.token)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.headers['referrer-policy']).toBe('no-referrer')
    const again = await raw(t.running.port, { headers: { ...navigationHeaders, Cookie: cookie.split(';')[0]! } })
    expect(again.status).toBe(200)
    expect(again.headers['set-cookie']).toBeUndefined()
  })

  it('cleans old bookmarks without exchanging their token', async () => {
    const res = await raw(t.running.port, { path: '/?token=retired', headers: navigationHeaders })
    expect(res.status).toBe(303)
    expect(res.headers['location']).toBe('/')
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('never issues a session to a subresource, iframe, foreign navigation or API request', async () => {
    const disallowed: Record<string, string>[] = [
      { 'Sec-Fetch-Mode': 'cors' }, { 'Sec-Fetch-Dest': 'iframe' }, { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Site': 'same-site' }, { Origin: 'http://127.0.0.1:1' }, { Authorization: 'Bearer bad' },
    ]
    for (const override of disallowed) {
      const res = await raw(t.running.port, { headers: { ...navigationHeaders, ...override } })
      expect(res.status).toBe(401)
      expect(res.headers['set-cookie']).toBeUndefined()
    }
    for (const path of ['/api/status', '/media/example', '/ws', '/mcp', '/assets/foo.js']) {
      const res = await raw(t.running.port, { path, headers: navigationHeaders })
      expect(res.status).toBe(401)
      expect(res.headers['set-cookie']).toBeUndefined()
    }
  })

  it('restores a stale browser session only on a fresh top-level visit', async () => {
    const headers = { ...navigationHeaders, 'Sec-Fetch-Site': 'same-origin', Cookie: other.cookie }
    const res = await raw(t.running.port, { path: '/index.html', headers })
    expect(res.status).toBe(200)
    expect(res.headers['set-cookie']?.[0]).toMatch(/^folio_session=/)
    expect((await raw(t.running.port, { method: 'HEAD', headers })).status).toBe(401)
  })

  it('issues separate sessions for different browsers', async () => {
    const a = await openBrowserSession(t.running)
    const b = await openBrowserSession(t.running)
    expect(a).not.toBe(b)
    for (const cookie of [a, b]) {
      expect((await raw(t.running.port, { headers: { Cookie: cookie } })).status).toBe(200)
    }
  })
})

describe('with a session cookie', () => {
  it('serves the page and the status endpoint', async () => {
    const page = await raw(t.running.port, { headers: { Cookie: t.cookie } })
    expect(page.status).toBe(200)
    expect(page.headers['content-type']).toContain('text/html')
    expect(page.headers['content-security-policy']).toContain("default-src 'none'")
    expect(page.headers['x-content-type-options']).toBe('nosniff')
    expect(page.body).toContain('Folio server')

    const status = await raw(t.running.port, { path: '/api/status', headers: { Cookie: t.cookie } })
    expect(status.status).toBe(200)
    expect(JSON.parse(status.body)).toMatchObject({ ok: true, backend: { status: expect.any(String) } })
    expect(status.body).not.toContain(t.running.token)
  })

  it('answers 404 for unknown paths and 405 for other methods', async () => {
    expect((await raw(t.running.port, { path: '/nope', headers: { Cookie: t.cookie } })).status).toBe(404)
    expect((await raw(t.running.port, { method: 'POST', path: '/', headers: { Cookie: t.cookie } })).status).toBe(405)
    expect((await raw(t.running.port, { method: 'DELETE', path: '/api/status', headers: { Cookie: t.cookie } })).status).toBe(405)
  })

  it('rejects forged cookies and cookies of another launch', async () => {
    const forged = 'folio_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    const token = `folio_session=${t.running.token}` // the token itself is not a session
    for (const cookie of [forged, token, other.cookie, 'folio_session=', 'garbage']) {
      expect((await raw(t.running.port, { headers: { Cookie: cookie } })).status, cookie).toBe(401)
    }
  })

  it('refuses malformed request targets', async () => {
    expect((await raw(t.running.port, { path: '//evil.example/x', headers: { Cookie: t.cookie } })).status).toBe(400)
  })

  it('revokes only the caller cookie on POST /api/logout and rejects non-POST / unauthenticated calls', async () => {
    const unauth = await raw(t.running.port, { method: 'POST', path: '/api/logout' })
    expect(unauth.status).toBe(401)

    const victimCookie = await openBrowserSession(t.running)
    const survivorCookie = await openBrowserSession(t.running)

    const wrongMethod = await raw(t.running.port, { method: 'GET', path: '/api/logout', headers: { Cookie: victimCookie } })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers['allow']).toBe('POST')

    const logout = await raw(t.running.port, { method: 'POST', path: '/api/logout', headers: { Cookie: victimCookie } })
    expect(logout.status).toBe(200)
    expect(logout.headers['set-cookie']?.[0]).toContain('Max-Age=0')

    // Revoked session is rejected on both HTTP and WebSocket; sibling session stays active.
    expect((await raw(t.running.port, { path: '/api/status', headers: { Cookie: victimCookie } })).status).toBe(401)
    expect((await raw(t.running.port, { path: '/api/status', headers: { Cookie: survivorCookie } })).status).toBe(200)
  })
})

describe('bearer token for non-browser clients', () => {
  it('accepts the launch token in Authorization', async () => {
    const ok = await raw(t.running.port, { path: '/api/status', headers: { Authorization: `Bearer ${t.running.token}` } })
    expect(ok.status).toBe(200)
    for (const header of ['Bearer wrong', `Basic ${t.running.token}`, 'Bearer ', t.running.token]) {
      expect((await raw(t.running.port, { path: '/api/status', headers: { Authorization: header } })).status, header).toBe(401)
    }
  })
})

describe('Host and Origin checks', () => {
  it('refuses a foreign Host (DNS rebinding), even with a valid cookie', async () => {
    for (const host of ['evil.example', `evil.example:${t.running.port}`, '127.0.0.1', `127.0.0.1:${t.running.port + 1}`, '[::1]:' + t.running.port]) {
      const res = await raw(t.running.port, { headers: { Host: host, Cookie: t.cookie } })
      expect(res.status, host).toBe(403)
    }
    const viaLocalhost = await raw(t.running.port, { headers: { Host: `localhost:${t.running.port}`, Cookie: t.cookie } })
    expect(viaLocalhost.status).toBe(200)
  })

  it('refuses a foreign Host on the browser entry too', async () => {
    const res = await raw(t.running.port, { headers: { ...navigationHeaders, Host: 'evil.example' } })
    expect(res.status).toBe(403)
    expect(res.headers['set-cookie']).toBeUndefined()
  })

  it('refuses requests from other web pages, including other ports on 127.0.0.1', async () => {
    for (const origin of ['http://evil.example', 'http://127.0.0.1:3000', `http://127.0.0.1:${t.running.port + 1}`, `https://127.0.0.1:${t.running.port}`, 'null', 'file://']) {
      const res = await raw(t.running.port, { headers: { Cookie: t.cookie, Origin: origin } })
      expect(res.status, origin).toBe(403)
    }
    for (const origin of [t.running.origin, `http://localhost:${t.running.port}`]) {
      expect((await raw(t.running.port, { headers: { Cookie: t.cookie, Origin: origin } })).status, origin).toBe(200)
    }
  })

  it('still answers 401, not 403, when there is no credential', async () => {
    const res = await raw(t.running.port, { headers: { Origin: 'http://evil.example' } })
    expect(res.status).toBe(401)
  })
})

describe('WebSocket upgrade', () => {
  const refused = async (promise: Promise<TestClient>): Promise<number> => {
    try {
      const client = await promise
      await client.close()
    } catch (error) {
      return (error as { status?: number }).status ?? -1
    }
    return 101
  }

  it('is refused without credentials (401)', async () => {
    expect(await refused(TestClient.connect(t.running, { cookie: null }))).toBe(401)
    expect(await refused(TestClient.connect(t.running, { cookie: 'folio_session=forged' }))).toBe(401)
    expect(await refused(TestClient.connect(t.running, { cookie: other.cookie }))).toBe(401)
    expect(await refused(TestClient.connect(t.running, { cookie: null, bearer: 'wrong' }))).toBe(401)
  })

  it('does not take the token from the query string', async () => {
    expect(await refused(TestClient.connect(t.running, { cookie: null, path: `/ws?token=${t.running.token}` }))).toBe(401)
  })

  it('is refused from another origin even with a valid cookie (403)', async () => {
    for (const origin of ['http://evil.example', 'http://127.0.0.1:3000', 'null']) {
      expect(await refused(TestClient.connect(t.running, { cookie: t.cookie, origin })), origin).toBe(403)
    }
  })

  it('is refused for other paths (404)', async () => {
    expect(await refused(TestClient.connect(t.running, { cookie: t.cookie, path: '/other' }))).toBe(404)
  })

  it('connects with the cookie, with a bearer token, and without an Origin header', async () => {
    for (const options of [{ cookie: t.cookie }, { cookie: null, bearer: t.running.token }, { cookie: t.cookie, origin: null }] as const) {
      const client = await TestClient.connect(t.running, options)
      const hello = await client.waitFor(m => m.type === 'hello')
      expect(hello).toMatchObject({ type: 'hello', protocol: 2 })
      await client.close()
    }
  })
})
