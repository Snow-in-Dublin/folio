import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { gatewayRequestSchemas } from '../src/gateway.ts'
import { parseWorkspaceRegistry, WorkspaceRegistry } from '../src/workspace/workspace-registry.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

describe('workspace registry', () => {
  it('reports a corrupt file and keeps serving an empty list', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-reg-'))
    dirs.push(dir)
    const file = join(dir, 'workspaces.json')
    await writeFile(file, '{')
    const registry = new WorkspaceRegistry({ file })
    const read = await registry.read()
    expect(read.data.recent).toEqual([])
    expect(read.error).toContain('损坏')
    await registry.remember('/tmp/one', false)
    expect(JSON.parse(await readFile(file, 'utf8')).recent).toHaveLength(1)
    const [aside = ''] = (await readdir(dir)).filter(name => name.startsWith('workspaces.json.corrupt-'))
    expect(await readFile(join(dir, aside), 'utf8')).toBe('{')
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to overwrite or move an unreadable workspaces.json aside',
    async () => {
      const dir = await mkdtemp(join(tmpdir(), 'wb-reg-unreadable-'))
      dirs.push(dir)
      const file = join(dir, 'workspaces.json')
      const original = JSON.stringify({ version: 1, recent: [], trusted: ['/keep'] })
      await writeFile(file, original)
      await chmod(file, 0o000)
      try {
        const registry = new WorkspaceRegistry({ file })
        await expect(registry.remember('/tmp/new', false)).rejects.toThrow()
        expect((await readdir(dir)).filter(name => name.startsWith('workspaces.json.corrupt-'))).toEqual([])
        await chmod(file, 0o600)
        expect(await readFile(file, 'utf8')).toBe(original)
      } finally {
        await chmod(file, 0o600).catch(() => undefined)
      }
    },
  )

  it('parses a valid document and ignores odd rows', () => {
    const data = parseWorkspaceRegistry(JSON.stringify({ version: 1, recent: [{ path: '/a', lastOpened: 1 }, { path: 2 }], trusted: ['/a', 3] }))
    expect(data.recent).toEqual([{ path: '/a', lastOpened: 1 }])
    expect(data.trusted).toEqual(['/a'])
  })

  it('separates forget (recent only) from revokeTrust (trust only)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-reg-sep-'))
    dirs.push(dir)
    const file = join(dir, 'workspaces.json')
    const folder = join(dir, 'proj')
    const registry = new WorkspaceRegistry({ file })
    await registry.remember(folder, true)

    // Default forget drops recent history but keeps trusted authorization.
    await registry.forget(folder)
    let read = await registry.read()
    expect(read.data.recent).toEqual([])
    expect(read.data.trusted).toHaveLength(1)

    // Re-add then revokeTrust: drops trust while keeping recent history.
    await registry.remember(folder, true)
    await registry.revokeTrust(folder)
    read = await registry.read()
    expect(read.data.recent).toHaveLength(1)
    expect(read.data.trusted).toEqual([])
  })
})

describe('workspace gateway schemas', () => {
  it('accepts the new methods', () => {
    const stamp = { workspaceId: 'a'.repeat(64), workspaceEpoch: 1, backendInstanceId: randomUUID() }
    expect(gatewayRequestSchemas['workspace/browse'].safeParse({}).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/pick'].safeParse({}).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/open'].safeParse({ path: '/tmp/x', ...stamp }).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/trust'].safeParse({ trusted: true, ...stamp }).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/validate'].safeParse({ path: '/tmp/x' }).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/forget'].safeParse({}).success).toBe(false)
    expect(gatewayRequestSchemas['workspace/untrust'].safeParse({ path: '/tmp/x' }).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/state/get'].safeParse({}).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/state/set'].safeParse({ ...stamp, playback: { 'a.mp4': { time: 12.5, sourceVersion: 'sha256:1' } } }).success).toBe(true)
    expect(gatewayRequestSchemas['workspace/state/set'].safeParse({ ...stamp, playback: { '../escape.mp4': { time: 1, sourceVersion: 'v1' } } }).success).toBe(false)
  })

  it('requires well-formed stamps on all bound methods', () => {
    const stamp = { workspaceId: 'a'.repeat(64), workspaceEpoch: 1, backendInstanceId: randomUUID() }
    const fields = { path: '/tmp/x', from: 'a', to: 'b', content: '', trusted: true }
    for (const method of ['fs/create', 'fs/write', 'fs/mkdir', 'fs/delete', 'fs/rename', 'workspace/open', 'workspace/trust', 'workspace/state/set'] as const) {
      const schema = gatewayRequestSchemas[method]
      expect(schema.safeParse({ ...fields, ...stamp }).success, method).toBe(true)
      for (const bad of [{}, { ...stamp, workspaceId: 'A'.repeat(64) }, { ...stamp, backendInstanceId: 'invalid' }, ...[0, 1.5, Number.MAX_SAFE_INTEGER + 1].map(workspaceEpoch => ({ ...stamp, workspaceEpoch }))]) {
        expect(schema.safeParse({ ...fields, ...bad }).success, method).toBe(false)
      }
    }
  })
})
