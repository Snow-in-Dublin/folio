import { connect as netConnect } from 'node:net'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MCP_MAX_BODY_BYTES } from '../src/mcp/mcp.ts'
import { startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const rpc = (method: string, params: unknown = {}, id: number | string = 1): string =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params })

async function mcp(t: TestServer, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${t.running.origin}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  const data = text.startsWith('event:') ? (text.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? '') : text
  return { status: response.status, json: data === '' ? undefined : (JSON.parse(data) as unknown) }
}

async function listTools(t: TestServer): Promise<unknown> {
  const init = await mcp(
    t,
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
    { Authorization: `Bearer ${t.server.gateway.mcpToken}` },
  )
  expect(init.status, JSON.stringify(init.json)).toBe(200)
  const listed = await mcp(t, rpc('tools/list', {}, 2), { Authorization: `Bearer ${t.server.gateway.mcpToken}` })
  expect(listed.status).toBe(200)
  return listed.json
}

describe('MCP endpoint', () => {
  let t: TestServer
  beforeAll(async () => {
    t = await startTestServer()
  })
  afterAll(() => t.stop())

  it('answers 413 for a body over 4 MiB and still serves the next call', async () => {
    const over = MCP_MAX_BODY_BYTES + 1
    const status = await new Promise<number>((resolve, reject) => {
      const socket = netConnect(t.running.port, '127.0.0.1')
      socket.on('error', reject)
      socket.on('data', buf => {
        const line = buf.toString('utf8').split('\r\n')[0] ?? ''
        socket.destroy()
        resolve(Number(line.split(' ')[1]))
      })
      const head =
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${t.running.port}\r\nAuthorization: Bearer ${t.server.gateway.mcpToken}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n` +
        `${over.toString(16)}\r\n`
      socket.write(head)
      socket.write(Buffer.alloc(over, 0x61))
      socket.write('\r\n0\r\n\r\n')
    })
    expect(status).toBe(413)
    expect((await mcp(t, rpc('tools/list'), { Authorization: `Bearer ${t.server.gateway.mcpToken}` })).status).toBe(200)
  })

  it('refuses /mcp without a token, with the wrong token, and with the browser cookie', async () => {
    for (const headers of [{}, { Authorization: 'Bearer wrong-token' }, { Cookie: t.cookie }] as Record<string, string>[]) {
      expect((await mcp(t, rpc('tools/list'), headers)).status).toBe(401)
    }
    const status = await fetch(`${t.running.origin}/api/status`, { headers: { Authorization: `Bearer ${t.server.gateway.mcpToken}` } })
    expect(status.status).toBe(401)
  })

  it('lists all Folio MCP tools including controlled note read and proposal tools with MCP annotations', async () => {
    const body = (await listTools(t)) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean } }[] }
    }
    expect(body.result.tools.map(tool => tool.name).sort()).toEqual([
      'folio_book_read',
      'folio_capture_frame',
      'folio_material_list',
      'folio_material_read',
      'folio_material_search',
      'folio_note_read',
      'folio_note_search',
      'folio_propose_note_edit',
      'folio_reader_state',
    ])
    for (const tool of body.result.tools) {
      expect(tool.annotations?.destructiveHint).toBe(false)
      expect(tool.annotations?.openWorldHint).toBe(false)
      if (tool.name === 'folio_propose_note_edit') {
        expect(tool.annotations?.readOnlyHint).toBe(false)
      } else {
        expect(tool.annotations?.readOnlyHint).toBe(true)
      }
    }
  })
})
