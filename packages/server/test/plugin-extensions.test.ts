import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pluginManifestSchema } from '@folio/plugin-sdk'
import { HostRuntime } from '../src/host/index.ts'
import { PluginManager } from '../src/plugins/manager.ts'
import { WIDGET_SANDBOX_HTML, serveSandboxKatexAsset, serveWidgetSandbox } from '../src/transport/widget-sandbox.ts'
import { Workspace } from '../src/workspace/workspace.ts'

function fakeResponse() {
  const headers: Record<string, string> = {}
  let status = 0
  const chunks: Buffer[] = []
  const res = Object.assign(new EventEmitter(), {
    writeHead(code: number, h: Record<string, string>) {
      status = code
      Object.assign(headers, h)
      return res
    },
    write(chunk: Buffer | string) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      return true
    },
    end(chunk?: Buffer | string) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      res.emit('finish')
      return res
    },
  }) as unknown as ServerResponse
  return { res, getStatus: () => status, headers, body: () => Buffer.concat(chunks).toString('utf8') }
}

describe('widget sandbox routes and CSP', () => {
  it('serves the offline widget sandbox with strict CSP and window.folio bridge', () => {
    const r = fakeResponse()
    serveWidgetSandbox(r.res, false)
    expect(r.getStatus()).toBe(200)
    const csp = r.headers['Content-Security-Policy']
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).toContain("script-src 'self' 'unsafe-inline' 'unsafe-eval'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(r.headers['X-Frame-Options']).toBeUndefined()
    expect(WIDGET_SANDBOX_HTML).toContain("window.origin !== 'null'")
    expect(WIDGET_SANDBOX_HTML).toContain('window.folio')
    expect(WIDGET_SANDBOX_HTML).toContain('/sandbox/katex/katex.min.js')
  })

  it('serves allowlisted KaTeX assets with cross-origin CORP and rejects traversal or non-allowlisted paths', async () => {
    const ok = fakeResponse()
    const found = await serveSandboxKatexAsset(ok.res, 'katex.min.js', true)
    expect(found).toBe(true)
    expect(ok.getStatus()).toBe(200)
    expect(ok.headers['Cross-Origin-Resource-Policy']).toBe('cross-origin')

    const css = fakeResponse()
    expect(await serveSandboxKatexAsset(css.res, 'katex.min.css', true)).toBe(true)
    expect(css.getStatus()).toBe(200)

    const bad = fakeResponse()
    expect(await serveSandboxKatexAsset(bad.res, '../package.json', true)).toBe(false)
    expect(await serveSandboxKatexAsset(bad.res, 'fonts/../../secret.txt', true)).toBe(false)
    expect(await serveSandboxKatexAsset(bad.res, 'contrib/auto-render.min.js', true)).toBe(false)
  })
})

describe('extended plugin manifest schema and MCP tool permission gating', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    for (const fn of cleanups.splice(0)) await fn()
  })

  it('accepts new extension permissions and widgetTemplates contributions', () => {
    const parsed = pluginManifestSchema.parse({
      schemaVersion: 1,
      id: 'math-studio',
      name: 'Math Studio',
      version: '0.1.0',
      description: 'Extends editor, player, reader, MCP tools, and widgets',
      kind: 'code',
      permissions: ['editor:extend', 'media:extend', 'reader:extend', 'agent:mcpTool', 'ui:widget', 'ui:tab'],
      entry: { server: './server.mjs', web: './web.mjs' },
      contributes: {
        widgetTemplates: [
          { id: 'graph-2d', title: '2D 函数图', hint: '使用 Canvas 绘制函数曲线并支持滑块调参' },
        ],
      },
    })
    expect(parsed.permissions).toContain('agent:mcpTool')
    expect(parsed.contributes.widgetTemplates).toHaveLength(1)
  })

  it('registers plugin MCP tools only when agent:mcpTool permission is granted and cleans up on disable', async () => {
    const cfgDir = await mkdtemp(path.join(tmpdir(), 'folio-mcp-cfg-'))
    const wsDir = await mkdtemp(path.join(tmpdir(), 'folio-mcp-ws-'))
    const allowedDir = await mkdtemp(path.join(tmpdir(), 'folio-mcp-ok-'))
    const deniedDir = await mkdtemp(path.join(tmpdir(), 'folio-mcp-no-'))
    cleanups.push(
      () => rm(cfgDir, { recursive: true, force: true }),
      () => rm(wsDir, { recursive: true, force: true }),
      () => rm(allowedDir, { recursive: true, force: true }),
      () => rm(deniedDir, { recursive: true, force: true }),
    )

    await writeFile(
      path.join(allowedDir, 'folio-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'mcp.allowed',
        name: 'Allowed MCP Plugin',
        version: '0.1.0',
        description: 'Registers a namespaced MCP tool',
        kind: 'code',
        permissions: ['agent:mcpTool'],
        entry: { server: './server.mjs' },
      }),
    )
    await writeFile(
      path.join(allowedDir, 'server.mjs'),
      `export function activate(ctx) {
        const dispose = ctx.registerMcpTool({
          name: 'echo',
          description: 'Echo input',
          properties: { text: { type: 'string' } },
          handler: async args => 'echo:' + String(args.text ?? ''),
        })
        ctx.onDispose(() => dispose())
      }`,
    )

    await writeFile(
      path.join(deniedDir, 'folio-plugin.json'),
      JSON.stringify({
        schemaVersion: 1,
        id: 'mcp.denied',
        name: 'Denied MCP Plugin',
        version: '0.1.0',
        description: 'Tries to register MCP tool without permission',
        kind: 'code',
        permissions: ['commands'],
        entry: { server: './server.mjs' },
      }),
    )
    await writeFile(
      path.join(deniedDir, 'server.mjs'),
      `export function activate(ctx) {
        ctx.registerMcpTool({ name: 'nope', description: 'Should fail', handler: async () => 'bad' })
      }`,
    )

    const ws = await Workspace.open(wsDir)
    const host = new HostRuntime()
    cleanups.push(async () => {
      await host.stop()
      ws.close()
    })

    const manager = new PluginManager({
      host,
      configDir: cfgDir,
      getWorkspace: () => ({ workspace: ws, materials: undefined, notes: undefined, trusted: true }),
    })
    cleanups.push(() => manager.dispose())
    await manager.start()

    await manager.installLocal(allowedDir, { mode: 'link' })
    await manager.setEnabled('mcp.allowed', true, { acknowledgeLocalCode: true })
    const tools = manager.listMcpTools()
    expect(tools).toHaveLength(1)
    expect(tools[0]?.pluginId).toBe('mcp.allowed')
    expect(await tools[0]?.handler({ text: 'hi' })).toBe('echo:hi')

    // Disabling removes the tool from MCP registry
    await manager.setEnabled('mcp.allowed', false)
    expect(manager.listMcpTools()).toHaveLength(0)

    // Without agent:mcpTool permission, activation fails cleanly and registers nothing
    await manager.installLocal(deniedDir, { mode: 'link' })
    await manager.setEnabled('mcp.denied', true, { acknowledgeLocalCode: true })
    expect(manager.listMcpTools()).toHaveLength(0)
  })
})
