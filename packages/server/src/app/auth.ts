import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'

export const SESSION_COOKIE = 'folio_session'
const MAX_SESSIONS = 64
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000
const DEFAULT_IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000

const digest = (value: string): Buffer => createHash('sha256').update(value).digest()

/** Constant-time string comparison (both sides are hashed first, so length does not leak). */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b))
}

export function generateToken(): string {
  return randomBytes(32).toString('base64url')
}

/** `name=value; other=value` -> the value of `name`. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

/** Stable per-session ownership key derived strictly from the Folio session cookie or bearer header. */
export function sessionOwnerKey(req: IncomingMessage): string {
  const session = readCookie(req.headers.cookie, SESSION_COOKIE)
  if (session !== undefined && session.length > 0) return `cookie:${session.slice(0, 128)}`
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.length > 0) return `auth:${auth.slice(0, 128)}`
  return 'local-session'
}

export interface AuthenticatorOptions {
  /** Absolute session lifetime in ms. Default 24 hours. */
  sessionTtlMs?: number
  /** Idle inactivity timeout in ms. Default 4 hours. */
  idleTimeoutMs?: number
  /** Injectable clock for deterministic expiry tests. */
  now?: () => number
}

interface SessionRecord {
  createdAt: number
  lastSeenAt: number
}

/**
 * Per-launch authentication with bounded server-side session expiration and revocation.
 *
 *  - The local browser starts a session by navigating to the app, without a URL credential.
 *  - The cookie holds a separate random session id (not the token), `HttpOnly` and
 *    `SameSite=Strict`, so leaking one does not leak the other.
 *  - Sessions expire after `sessionTtlMs` (absolute) or `idleTimeoutMs` (sliding), and
 *    can be explicitly revoked via `revokeSession`, `revokeRequest` (`POST /api/logout`), or `revokeAll`.
 *  - Embedded non-browser clients may use an internal bearer. MCP uses its own credential.
 */
export class Authenticator {
  readonly token: string
  readonly #sessionTtlMs: number
  readonly #idleTimeoutMs: number
  readonly #now: () => number
  readonly #sessions = new Map<string, SessionRecord>()

  constructor(token: string = generateToken(), options: AuthenticatorOptions = {}) {
    if (token.length < 16) throw new RangeError('the access token must be at least 16 characters')
    this.token = token
    this.#sessionTtlMs = Math.max(1, options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS)
    this.#idleTimeoutMs = Math.max(1, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
    this.#now = options.now ?? Date.now
  }

  checkToken(candidate: string | null | undefined): boolean {
    return typeof candidate === 'string' && candidate.length > 0 && safeEqual(candidate, this.token)
  }

  #isExpired(record: SessionRecord, now: number): boolean {
    return now - record.createdAt > this.#sessionTtlMs || now - record.lastSeenAt > this.#idleTimeoutMs
  }

  #prune(now: number): void {
    for (const [id, record] of [...this.#sessions]) {
      if (this.#isExpired(record, now)) this.#sessions.delete(id)
    }
  }

  /** Issues a session id after the HTTP layer has checked the navigation. */
  createSession(): string {
    const now = this.#now()
    this.#prune(now)
    const id = randomBytes(32).toString('base64url')
    this.#sessions.set(id, { createdAt: now, lastSeenAt: now })
    if (this.#sessions.size > MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next().value
      if (oldest !== undefined) this.#sessions.delete(oldest)
    }
    return id
  }

  /** `Set-Cookie` value for a session id. No `Secure`: the server speaks plain HTTP on loopback. */
  cookieFor(session: string): string {
    return `${SESSION_COOKIE}=${session}; HttpOnly; SameSite=Strict; Path=/`
  }

  /** `Set-Cookie` value that clears the browser session cookie on logout/revocation. */
  clearCookie(): string {
    return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`
  }

  /** Revokes one session id (constant-time lookup). Returns true if it was active. */
  revokeSession(session: string | undefined): boolean {
    if (session === undefined || session.length === 0) return false
    for (const existing of [...this.#sessions.keys()]) {
      if (safeEqual(existing, session)) {
        this.#sessions.delete(existing)
        return true
      }
    }
    return false
  }

  /** Revokes the session cookie carried by `req`, if any. */
  revokeRequest(req: IncomingMessage): boolean {
    const session = readCookie(req.headers.cookie, SESSION_COOKIE)
    return this.revokeSession(session)
  }

  /** Revokes every active browser session. Returns the count removed. */
  revokeAll(): number {
    const count = this.#sessions.size
    this.#sessions.clear()
    return count
  }

  /** Number of currently valid (unexpired, unrevoked) browser sessions. */
  activeSessionCount(): number {
    this.#prune(this.#now())
    return this.#sessions.size
  }

  /** True if the request carries a valid, unexpired session cookie or bearer token. */
  isAuthorized(req: IncomingMessage): boolean {
    const now = this.#now()
    this.#prune(now)
    const session = readCookie(req.headers.cookie, SESSION_COOKIE)
    if (session !== undefined && session.length > 0) {
      for (const [stored, record] of this.#sessions) {
        if (safeEqual(stored, session)) {
          if (this.#isExpired(record, now)) {
            this.#sessions.delete(stored)
            return false
          }
          record.lastSeenAt = now
          return true
        }
      }
    }
    const authorization = req.headers.authorization
    if (authorization !== undefined && /^bearer /i.test(authorization)) return this.checkToken(authorization.slice(7).trim())
    return false
  }
}
