import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

const servers: TestServer[] = []
const extras: string[] = []
afterEach(async () => {
  while (servers.length > 0) await servers.pop()?.stop()
  while (extras.length > 0) await rm(extras.pop() as string, { recursive: true, force: true })
})

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'wb-trust-')))
  extras.push(dir)
  return dir
}

const PRESET = `---\nkind: chat\nname: x\n---\nsecret prompt from the folder\n`
const SETTINGS = 'modelRoles:\n  agent: secret-model\n'

describe('workspace trust', () => {
  it('does not start AI or read the folder until it is trusted', async () => {
    const server = await startTestServer({ trustInitialWorkspace: false, files: { '.folio/settings.yml': SETTINGS, '.folio/presets/chat/x.md': PRESET } })
    servers.push(server)
    const client = await server.connect()
    const hello = await client.waitFor(message => message.type === 'hello')
    expect(hello).toMatchObject({ trust: 'untrusted', backend: { status: 'untrusted' } })

    const view = await client.call('settings/get', {})
    expect(JSON.stringify(view.effective)).not.toContain('secret-model')
    const started = await client.request('preprocess/start', { materialId: 'none' })
    expect(started.ok).toBe(false)
    if (!started.ok) expect(started.error).toMatchObject({ code: 'untrusted', message: '此文件夹尚未信任，不能开始预处理' })

    const trusted = await client.call('workspace/trust', { trusted: true })
    expect(trusted.trust).toBe('trusted')
    await client.waitForBackend('crashed')
    const after = await client.call('settings/get', {})
    expect(after.effective.modelRoles).toMatchObject({ agent: 'secret-model' })

    await client.call('workspace/trust', { trusted: false })
    await client.waitForBackend('untrusted')
    const revoked = await client.call('settings/get', {})
    expect(JSON.stringify(revoked.effective)).not.toContain('secret-model')
  })

  it('trusts an unknown folder immediately when defaultTrust is on', async () => {
    const server = await startTestServer({ files: { '.folio/settings.yml': 'workspace:\n  defaultTrust: true\n' } })
    servers.push(server)
    const client = await server.connect()
    await client.call('settings/set', { scope: 'user', patch: { workspace: { defaultTrust: true } } })
    const next = await tempDir()
    await mkdir(join(next, '.folio'), { recursive: true })
    await writeFile(join(next, '.folio/settings.yml'), SETTINGS)
    const opened = await client.call('workspace/open', { path: next })
    expect(opened.trust).toBe('trusted')
    await client.waitForBackend('crashed')
  })

  it('rejects defaultTrust written from the workspace scope', async () => {
    const server = await startTestServer()
    servers.push(server)
    const client = await server.connect()
    const rejected = await client.request('settings/set', { scope: 'workspace', patch: { workspace: { defaultTrust: true } } })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.error.message).toContain('默认信任')
  })

  it('trusts the folder named at startup unless trustInitialWorkspace is off', async () => {
    const trusted = await startTestServer()
    servers.push(trusted)
    const a = await trusted.connect()
    expect(await a.waitFor(message => message.type === 'hello')).toMatchObject({ trust: 'trusted' })

    const untrusted = await startTestServer({ trustInitialWorkspace: false })
    servers.push(untrusted)
    const b = await untrusted.connect()
    expect(await b.waitFor(message => message.type === 'hello')).toMatchObject({ trust: 'untrusted' })
  })
})
