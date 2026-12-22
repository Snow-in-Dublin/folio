import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BROKEN_BACKEND, isType, startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

let t: TestServer
let client: TestClient

beforeAll(async () => {
  t = await startTestServer({ backend: BROKEN_BACKEND })
  client = await t.connect()
  await client.waitFor(isType('hello'))
})

afterAll(async () => {
  await client.close()
  await t.stop()
})

const nextError = async (act: () => void) => {
  const from = client.messages.length
  act()
  return (await client.waitFor(isType('error'), { from })).error
}

describe('malformed traffic', () => {
  it('answers garbage with an error message and keeps the connection', async () => {
    expect(await nextError(() => client.sendRaw('not json'))).toMatchObject({ code: 'invalid_message' })
    expect(await nextError(() => client.sendRaw('{"type":"warp-drive"}'))).toMatchObject({ code: 'invalid_message' })
    expect(await nextError(() => client.sendRaw('[1,2,3]'))).toMatchObject({ code: 'invalid_message' })
    expect(await nextError(() => client.sendRaw('{"type":"request","method":"fs/list"}'))).toMatchObject({ code: 'invalid_message' }) // no id
    expect(await nextError(() => client.sendRaw(Buffer.from([1, 2, 3])))).toMatchObject({ code: 'invalid_message' })
    expect(await nextError(() => client.send({ type: 'permission/response' }))).toMatchObject({ code: 'invalid_message' })
    expect((await client.call('fs/list', {})).entries).toEqual([])
  })

  it('answers ping with pong', async () => {
    const from = client.messages.length
    client.send({ type: 'ping' })
    await client.waitFor(isType('pong'), { from })
  })

  it('rejects unknown methods, including prototype property names', async () => {
    for (const method of ['fs/explode', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '_folio/complete']) {
      const id = `u-${method}`
      const from = client.messages.length
      client.send({ type: 'request', id, method, params: {} })
      const response = await client.waitFor(m => m.type === 'response' && m.id === id, { from })
      expect(response, method).toMatchObject({ ok: false, error: { code: 'unknown_method' } })
    }
    // an empty method fails the envelope check: there is no valid request to answer
    expect(await nextError(() => client.send({ type: 'request', id: 'empty', method: '', params: {} }))).toMatchObject({ code: 'invalid_message' })
  })

  it('rejects invalid params with the offending field', async () => {
    const cases: [string, unknown, string][] = [
      ['fs/read', { path: 42 }, 'path'],
      ['fs/read', {}, 'path'],
      ['fs/write', { path: 'a.md' }, 'content'],
      ['fs/list', { recursive: 'yes' }, 'recursive'],
      ['fs/delete', { path: 'a', recursive: 1 }, 'recursive'],
      ['session/prompt', { sessionId: 's', prompt: [] }, 'prompt'],
      ['session/prompt', { sessionId: 's', prompt: [{ text: 'no type' }] }, 'prompt'],
      ['session/new', { toolPolicy: { write: 'maybe' } }, 'toolPolicy'],
      ['ai/complete', { prefix: 'x' }, 'requestId'],
      ['ai/task', { requestId: 'r', kind: 'quiz', input: {} }, 'kind'],
      ['ai/roles/set', { roles: { dancer: 'm' } }, 'roles'],
    ]
    for (const [method, params, field] of cases) {
      const id = `p-${method}-${field}`
      const from = client.messages.length
      client.send({ type: 'request', id, method, params })
      const response = await client.waitFor(m => m.type === 'response' && m.id === id, { from })
      expect(response, `${method} ${field}`).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
      expect((response as { error: { message: string } }).error.message, `${method} ${field}`).toContain(field)
    }
  })

  it('treats missing params as an empty object', async () => {
    const from = client.messages.length
    client.send({ type: 'request', id: 'noparams', method: 'fs/list' })
    expect(await client.waitFor(m => m.type === 'response' && m.id === 'noparams', { from })).toMatchObject({ ok: true })
  })

  it('closes a connection that sends a message over the size limit', async () => {
    const big = await t.connect()
    await big.waitFor(isType('hello'))
    const closed = new Promise<number>(resolve => big.ws.once('close', code => resolve(code)))
    big.sendRaw(Buffer.alloc(33 * 1024 * 1024, 0x20))
    expect(await closed).toBe(1009)
  })
})

describe('AI features without a backend', () => {
  it('say so instead of hanging', async () => {
    await client.waitForBackend('crashed')
    for (const [method, params, expectedCode] of [
      ['session/new', {}, 'backend_unavailable'],
      ['session/list', {}, 'backend_unavailable'],
      ['session/load', { sessionId: 's' }, 'backend_unavailable'],
      ['session/prompt', { sessionId: 's', prompt: [{ type: 'text', text: 'hi' }] }, 'backend_unavailable'],
      ['session/set_config_option', { sessionId: 's', configId: 'preset', value: 'x' }, 'backend_unavailable'],
      ['ai/complete', { requestId: 'r', prefix: 'x' }, 'unsupported'],
      ['ai/task', { requestId: 'r', kind: 'note', input: {} }, 'unsupported'],
      ['ai/transcribe', { requestId: 'r', path: '/a.m4a' }, 'backend_unavailable'],
      ['ai/ocr', { path: '/a.png' }, 'backend_unavailable'],
      ['ai/presets/list', {}, 'backend_unavailable'],
      ['ai/models/list', {}, 'backend_unavailable'],
      ['ai/roles/set', { roles: {} }, 'backend_unavailable'],
    ] as const) {
      const response = await client.request(method, params as never)
      expect(response, method).toMatchObject({ ok: false, error: { code: expectedCode } })
    }
  })

  it('reports the failure in the status and the log', async () => {
    const status = await client.call('backend/status', {})
    expect(status).toMatchObject({ status: 'crashed', capabilities: null })
    expect(status.error).toMatch(/找不到 Agent 启动命令/)
    expect(status.features).toMatchObject({ aiAvailable: false, chat: false, tabCompletion: false, regionScreenshot: false })
    expect(status.command).toContain('wb-no-such-command-xyz')
    expect((await client.call('backend/logs', {})).lines).toEqual(expect.any(Array))
  })

  it('a restart attempt with the same broken command fails cleanly and can be repeated', async () => {
    for (let i = 0; i < 2; i++) {
      const state = await client.call('backend/restart', {})
      expect(state.status).toBe('crashed')
      expect(state.starts).toBeGreaterThan(i + 1)
    }
  })
})
