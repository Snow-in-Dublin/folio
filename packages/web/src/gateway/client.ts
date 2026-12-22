import { GATEWAY_PATH, GATEWAY_PROTOCOL_VERSION, GatewayRequestError } from './types.ts'
import type { ConnectionState, FireAndForget, GatewayMethod, GatewayParams, GatewayResult, ServerMessage, WorkspaceStamp } from './types.ts'

/** The slice of `WebSocket` the client uses; tests pass a fake. */
export interface SocketLike {
  readonly readyState: number
  send(data: string): void
  close(): void
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
}

export interface GatewayClientOptions {
  /** Defaults to `ws(s)://<page host>/ws`. */
  url?: string
  createSocket?: (url: string) => SocketLike
  /** Delay before reconnect attempt `n` (1-based), in ms. Return a negative number to stop reconnecting. */
  reconnectDelay?: (attempt: number) => number
}

const OPEN = 1

const BOUND_METHODS = new Set<string>([
  'fs/write',
  'fs/create',
  'fs/mkdir',
  'fs/rename',
  'fs/delete',
  'workspace/open',
  'workspace/trust',
  'workspace/state/set',
])

export function sameStamp(a: WorkspaceStamp | null | undefined, b: Partial<WorkspaceStamp> | null | undefined): boolean {
  return a != null && b != null && a.workspaceId === b.workspaceId && a.workspaceEpoch === b.workspaceEpoch && a.backendInstanceId === b.backendInstanceId
}

function defaultUrl(): string {
  const { protocol, host } = window.location
  return `${protocol === 'https:' ? 'wss:' : 'ws:'}//${host}${GATEWAY_PATH}`
}

const defaultDelay = (attempt: number): number => Math.min(500 * 2 ** (attempt - 1), 5000)

interface Pending {
  resolve(value: unknown): void
  reject(error: GatewayRequestError): void
}

/**
 * WebSocket client for the server gateway: typed request/response, pushed events,
 * automatic reconnect. The session cookie travels with the upgrade request, so the
 * local app page must load before connecting.
 */
export class GatewayClient {
  #socket: SocketLike | undefined
  #state: ConnectionState = 'closed'
  #nextId = 0
  #attempt = 0
  #timer: ReturnType<typeof setTimeout> | undefined
  #stopped = false
  #boundStamp: WorkspaceStamp | null = null
  readonly #pending = new Map<string, Pending>()
  readonly #messageListeners = new Set<(message: ServerMessage) => void>()
  readonly #stateListeners = new Set<(state: ConnectionState) => void>()
  readonly #options: GatewayClientOptions

  constructor(options: GatewayClientOptions = {}) {
    this.#options = options
    // The hook and the global handle exist only in the e2e build (FOLIO_E2E=1).
    if (__WB_E2E__) {
      const hook = (globalThis as { __wbGateway?: unknown }).__wbGateway
      if (typeof hook === 'function') hook(this)
      ;(globalThis as { __wbClient?: GatewayClient }).__wbClient = this
    }
  }

  get state(): ConnectionState {
    return this.#state
  }

  /** Opens the socket (and keeps it open, reconnecting after failures) until `dispose()`. */
  connect(): void {
    this.#stopped = false
    if (this.#socket !== undefined) return
    this.#open()
  }

  dispose(): void {
    this.#stopped = true
    this.#boundStamp = null
    if (this.#timer !== undefined) clearTimeout(this.#timer)
    this.#timer = undefined
    const socket = this.#socket
    this.#socket = undefined
    if (socket !== undefined) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null
      socket.close()
    }
    this.#failPending('the connection was closed')
    this.#setState('closed')
  }

  /** Listens to every message the server pushes (including `hello` after each (re)connect). */
  subscribe(listener: (message: ServerMessage) => void): () => void {
    this.#messageListeners.add(listener)
    return () => this.#messageListeners.delete(listener)
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    this.#stateListeners.add(listener)
    return () => this.#stateListeners.delete(listener)
  }

  request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>> {
    const socket = this.#socket
    if (socket === undefined || socket.readyState !== OPEN) {
      return Promise.reject(new GatewayRequestError('disconnected', 'not connected to the server'))
    }
    if (BOUND_METHODS.has(method)) {
      if (this.#boundStamp === null || !sameStamp(this.#boundStamp, params as Partial<WorkspaceStamp>)) {
        return Promise.reject(new GatewayRequestError('stale_workspace', 'workspace is not bound'))
      }
    }
    const id = `r${++this.#nextId}`
    return new Promise<GatewayResult<M>>((resolve, reject) => {
      this.#pending.set(id, { resolve: value => resolve(value as GatewayResult<M>), reject })
      try {
        socket.send(JSON.stringify({ type: 'request', id, method, params }))
      } catch (error) {
        this.#pending.delete(id)
        reject(new GatewayRequestError('disconnected', error instanceof Error ? error.message : String(error)))
      }
    })
  }

  /** Sends a message that has no response (`session/cancel`, `permission/response`, ...). Returns false when offline. */
  send(message: FireAndForget): boolean {
    const socket = this.#socket
    if (socket === undefined || socket.readyState !== OPEN) return false
    socket.send(JSON.stringify(message))
    return true
  }

  // ───────────────────────── internals ─────────────────────────

  #open(): void {
    this.#boundStamp = null
    this.#setState('connecting')
    const url = this.#options.url ?? defaultUrl()
    let socket: SocketLike
    try {
      socket = this.#options.createSocket !== undefined ? this.#options.createSocket(url) : (new WebSocket(url) as unknown as SocketLike)
    } catch {
      this.#scheduleReconnect()
      return
    }
    this.#socket = socket
    socket.onopen = () => {
      if (this.#socket !== socket) return
      this.#attempt = 0
      this.#setState('open')
    }
    socket.onmessage = event => {
      if (this.#socket !== socket) return
      this.#onMessage(event.data)
    }
    socket.onerror = () => undefined // `onclose` always follows
    socket.onclose = () => {
      if (this.#socket !== socket) return
      this.#socket = undefined
      this.#boundStamp = null
      this.#failPending('the connection to the server was lost')
      this.#setState('closed')
      this.#scheduleReconnect()
    }
  }

  #scheduleReconnect(): void {
    if (this.#stopped) return
    const delay = (this.#options.reconnectDelay ?? defaultDelay)(++this.#attempt)
    if (delay < 0) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      if (!this.#stopped && this.#socket === undefined) this.#open()
    }, delay)
  }

  #onMessage(data: unknown): void {
    if (typeof data !== 'string') return
    let message: ServerMessage
    try {
      message = JSON.parse(data) as ServerMessage
    } catch {
      return
    }
    if (message.type === 'hello') {
      this.#boundStamp =
        message.protocol === GATEWAY_PROTOCOL_VERSION
          ? {
              workspaceId: message.workspaceId,
              workspaceEpoch: message.workspaceEpoch,
              backendInstanceId: message.backendInstanceId,
            }
          : null
    }
    if (message.type === 'response') {
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      if (message.ok) pending.resolve(message.result)
      else pending.reject(new GatewayRequestError(message.error.code, message.error.message, message.error.data))
      return
    }
    for (const listener of [...this.#messageListeners]) {
      try {
        listener(message)
      } catch (error) {
        console.error('gateway listener failed', error)
      }
    }
  }

  #failPending(message: string): void {
    for (const pending of this.#pending.values()) pending.reject(new GatewayRequestError('disconnected', message))
    this.#pending.clear()
  }

  #setState(state: ConnectionState): void {
    if (this.#state === state) return
    this.#state = state
    for (const listener of [...this.#stateListeners]) listener(state)
  }
}
