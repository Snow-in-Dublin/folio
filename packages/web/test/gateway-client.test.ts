import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GATEWAY_ERROR_CODES } from '@folio/server/gateway'
import { GatewayClient } from '../src/gateway/client.ts'
import type { SocketLike } from '../src/gateway/client.ts'
import { GatewayRequestError } from '../src/gateway/types.ts'
import { describeError } from '../src/lib/errors.ts'
import type { ConnectionState, ServerMessage } from '../src/gateway/types.ts'

class FakeSocket implements SocketLike {
  static readonly instances: FakeSocket[] = []
  readyState = 0
  readonly sent: Record<string, unknown>[] = []
  onopen: SocketLike['onopen'] = null
  onmessage: SocketLike['onmessage'] = null
  onclose: SocketLike['onclose'] = null
  onerror: SocketLike['onerror'] = null
  closed = false
  readonly url: string
  constructor(url: string) {
    this.url = url
    FakeSocket.instances.push(this)
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }
  close(): void {
    this.closed = true
    this.readyState = 3
  }
  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }
  receive(message: ServerMessage | string): void {
    this.onmessage?.({ data: typeof message === 'string' ? message : JSON.stringify(message) })
  }
  drop(): void {
    this.readyState = 3
    this.onclose?.({})
  }
}

const last = (): FakeSocket => FakeSocket.instances[FakeSocket.instances.length - 1] as FakeSocket

beforeEach(() => {
  FakeSocket.instances.length = 0
  vi.useFakeTimers()
})
afterEach(() => vi.useRealTimers())

function connected(options: { reconnectDelay?: (n: number) => number } = {}) {
  const client = new GatewayClient({ url: 'ws://test/ws', createSocket: url => new FakeSocket(url), ...options })
  const states: ConnectionState[] = []
  client.onState(s => states.push(s))
  client.connect()
  last().open()
  return { client, states }
}

describe('GatewayClient', () => {
  it('has a Chinese message for every gateway error code', () => {
    for (const code of GATEWAY_ERROR_CODES) {
      const text = describeError(new GatewayRequestError(code, ''))
      expect(text, code).not.toBe('出错了')
      expect(text, code).not.toMatch(/^[a-z_]+$/)
    }
  })

  it('connects, reports states, and answers requests by id', async () => {
    const { client, states } = connected()
    expect(states).toEqual(['connecting', 'open'])
    const pending = client.request('fs/read', { path: 'a.md' })
    const sent = last().sent[0] as { id: string; method: string; params: unknown }
    expect(sent).toMatchObject({ type: 'request', method: 'fs/read', params: { path: 'a.md' } })
    last().receive({ type: 'response', id: sent.id, ok: true, result: { path: 'a.md', content: 'x', encoding: 'utf8', size: 1, mtimeMs: 5 } })
    await expect(pending).resolves.toMatchObject({ content: 'x', mtimeMs: 5 })
  })

  it('turns error responses into GatewayRequestError with the server code', async () => {
    const { client } = connected()
    const pending = client.request('fs/read', { path: 'nope' })
    const id = (last().sent[0] as { id: string }).id
    last().receive({ type: 'response', id, ok: false, error: { code: 'not_found', message: 'gone', data: { x: 1 } } })
    await expect(pending).rejects.toMatchObject({ name: 'GatewayRequestError', code: 'not_found', message: 'gone', data: { x: 1 } })
  })

  it('keeps concurrent requests apart', async () => {
    const { client } = connected()
    const stamp = { workspaceId: 'a'.repeat(64), workspaceEpoch: 1, backendInstanceId: '11111111-1111-4111-8111-111111111111' }
    last().receive({
      type: 'hello',
      protocol: 2,
      workspace: 'w',
      workspacePath: '/w',
      trust: 'trusted',
      ...stamp,
      connectionId: 1,
      backend: {} as never,
    })
    const a = client.request('fs/mkdir', { ...stamp, path: 'a' })
    const b = client.request('fs/mkdir', { ...stamp, path: 'b' })
    const [first, second] = last().sent as { id: string }[]
    last().receive({ type: 'response', id: (second as { id: string }).id, ok: true, result: {} })
    last().receive({ type: 'response', id: (first as { id: string }).id, ok: false, error: { code: 'exists', message: 'a exists' } })
    await expect(b).resolves.toEqual({})
    await expect(a).rejects.toMatchObject({ code: 'exists' })
  })

  it('delivers pushed messages to subscribers and ignores junk', () => {
    const { client } = connected()
    const seen: ServerMessage[] = []
    const stop = client.subscribe(m => seen.push(m))
    last().receive({
      type: 'fs/changed',
      workspaceId: 'a'.repeat(64),
      workspaceEpoch: 1,
      backendInstanceId: '11111111-1111-4111-8111-111111111111',
      changes: [{ path: 'a.md', kind: 'change' }],
    })
    last().receive('not json')
    last().receive({ type: 'pong' })
    stop()
    last().receive({ type: 'pong' })
    expect(seen.map(m => m.type)).toEqual(['fs/changed', 'pong'])
  })

  it('a throwing listener does not stop the others', () => {
    const { client } = connected()
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const seen: string[] = []
    client.subscribe(() => {
      throw new Error('boom')
    })
    client.subscribe(m => seen.push(m.type))
    last().receive({ type: 'pong' })
    expect(seen).toEqual(['pong'])
    spy.mockRestore()
  })

  it('rejects requests while offline and sends fire-and-forget messages only when open', async () => {
    const client = new GatewayClient({ url: 'ws://test/ws', createSocket: url => new FakeSocket(url) })
    await expect(client.request('backend/status', {})).rejects.toMatchObject({ code: 'disconnected' })
    expect(client.send({ type: 'ping' })).toBe(false)
    client.connect()
    expect(client.send({ type: 'ping' })).toBe(false) // still connecting
    last().open()
    expect(client.send({ type: 'permission/response', requestId: 'p1', optionId: 'allow-once' })).toBe(true)
    expect(last().sent[0]).toEqual({ type: 'permission/response', requestId: 'p1', optionId: 'allow-once' })
  })

  it('fails pending requests when the connection drops, then reconnects with backoff', async () => {
    const { client, states } = connected({ reconnectDelay: n => 100 * n })
    const pending = client.request('session/list', {})
    const dropped = last()
    dropped.drop()
    await expect(pending).rejects.toBeInstanceOf(GatewayRequestError)
    await expect(pending).rejects.toMatchObject({ code: 'disconnected' })
    expect(states).toEqual(['connecting', 'open', 'closed'])
    expect(FakeSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(100)
    expect(FakeSocket.instances).toHaveLength(2)
    last().drop() // the second attempt fails too: the delay grows
    vi.advanceTimersByTime(150)
    expect(FakeSocket.instances).toHaveLength(2)
    vi.advanceTimersByTime(50)
    expect(FakeSocket.instances).toHaveLength(3)
    last().open()
    expect(states.at(-1)).toBe('open')
  })

  it('stops for good on dispose and when the delay function says so', () => {
    const { client } = connected({ reconnectDelay: () => -1 })
    last().drop()
    vi.advanceTimersByTime(60_000)
    expect(FakeSocket.instances).toHaveLength(1)

    const other = connected({ reconnectDelay: () => 10 })
    const socket = last()
    other.client.dispose()
    expect(socket.closed).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(FakeSocket.instances).toHaveLength(2)
    expect(client.state).toBe('closed')
  })

  it.each([
    ['a different directory', { workspaceId: 'b'.repeat(64) }],
    ['returning to A after B', { workspaceEpoch: 3 }],
    ['a restarted host', { backendInstanceId: '22222222-2222-4222-8222-222222222222' }],
  ] as const)('sends no stale mutations after %s, but allows a fresh save', { tags: ['r1-a'] }, async (_, change) => {
    const { client } = connected()
    const old = { workspaceId: 'a'.repeat(64), workspaceEpoch: 1, backendInstanceId: '11111111-1111-4111-8111-111111111111' }
    const current = { ...old, ...change }
    const hello = {
      type: 'hello', protocol: 2, workspace: 'a', workspacePath: '/a', trust: 'trusted', connectionId: 1, backend: {} as never,
    } as const
    last().receive({ ...hello, ...old })
    last().receive({ ...hello, ...current })
    const path = 'note.md'
    const blocked = [
      client.request('fs/create', { ...old, path, content: '' }),
      client.request('fs/write', { ...old, path, content: 'force', createDirs: true }),
      client.request('fs/mkdir', { ...old, path: 'dir' }),
      client.request('fs/rename', { ...old, from: path, to: 'other.md' }),
      client.request('fs/delete', { ...old, path }),
      client.request('workspace/open', { ...old, path: '/b' }),
      client.request('workspace/trust', { ...old, trusted: true }),
    ]
    expect(last().sent).toHaveLength(0)
    await Promise.all(blocked.map(request => expect(request).rejects.toMatchObject({ code: 'stale_workspace' })))

    const params = { ...current, path, content: 'fresh', expectedMtimeMs: 10 }
    const saving = client.request('fs/write', params)
    expect(last().sent).toMatchObject([{ method: 'fs/write', params }])
    const result = { size: 5, mtimeMs: 11 }
    last().receive({ type: 'response', id: String(last().sent[0]!.id), ok: true, result })
    await expect(saving).resolves.toEqual(result)
  })

  it('blocks bound requests before compatible hello, after protocol mismatch, on stale stamp, and after reconnect until hello', { tags: ['r1-a'] }, async () => {
    const { client } = connected({ reconnectDelay: () => 50 })
    const stampA = { workspaceId: 'a'.repeat(64), workspaceEpoch: 1, backendInstanceId: '11111111-1111-4111-8111-111111111111' }
    const stampB = { workspaceId: 'b'.repeat(64), workspaceEpoch: 2, backendInstanceId: '11111111-1111-4111-8111-111111111111' }

    // 1. Before any hello -> stale_workspace, 0 frames sent
    await expect(client.request('workspace/trust', { ...stampA, trusted: true })).rejects.toMatchObject({ code: 'stale_workspace' })
    await expect(client.request('workspace/open', { ...stampA, path: '/b' })).rejects.toMatchObject({ code: 'stale_workspace' })
    expect(last().sent).toHaveLength(0)

    // 2. Compatible hello enables matching stamp
    last().receive({
      type: 'hello',
      protocol: 2,
      workspace: 'a',
      workspacePath: '/a',
      trust: 'untrusted',
      ...stampA,
      connectionId: 1,
      backend: {} as never,
    })
    await expect(client.request('fs/write', { ...stampB, path: 'x.md', content: 'x', encoding: 'utf8' })).rejects.toMatchObject({
      code: 'stale_workspace',
    })
    expect(last().sent).toHaveLength(0)

    // 3. Incompatible hello clears bound stamp immediately
    last().receive({
      type: 'hello',
      protocol: 999,
      workspace: 'a',
      workspacePath: '/a',
      trust: 'trusted',
      ...stampA,
      connectionId: 2,
      backend: {} as never,
    } as never)
    await expect(client.request('workspace/trust', { ...stampA, trusted: true })).rejects.toMatchObject({ code: 'stale_workspace' })
    await expect(client.request('workspace/open', { ...stampA, path: '/b' })).rejects.toMatchObject({ code: 'stale_workspace' })
    expect(last().sent).toHaveLength(0)

    // 4. Socket drop + reconnect clears bound stamp until new compatible hello arrives
    last().receive({
      type: 'hello',
      protocol: 2,
      workspace: 'a',
      workspacePath: '/a',
      trust: 'trusted',
      ...stampA,
      connectionId: 3,
      backend: {} as never,
    })
    last().drop()
    vi.advanceTimersByTime(50)
    last().open()
    await expect(client.request('fs/write', { ...stampA, path: 'x.md', content: 'x', encoding: 'utf8' })).rejects.toMatchObject({
      code: 'stale_workspace',
    })
    expect(last().sent).toHaveLength(0)
  })
})
