import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, open, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { emptyManifest, emptyMaterialsRegistry, materialFingerprint, pendingStage } from '@folio/shared'
import { MaterialStore, MaterialStoreError, readSubtitleFile } from '../src/media/materials.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { BROKEN_BACKEND, isType, startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 20_000 }, error => (error === null ? resolve() : reject(error)))
  })
}

describe('MaterialStore', () => {
  let base: string
  let ws: Workspace
  let store: MaterialStore
  let video: string

  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), 'wb-mat-'))
    ws = await Workspace.open(base)
    store = new MaterialStore(ws)
    video = join(base, 'clip.mp4')
    await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', video])
  })

  afterAll(async () => {
    await rm(base, { recursive: true, force: true })
  })

  it('registers, dedupes by path, writes typed files, and remove keeps the video', async () => {
    const first = await store.register('clip.mp4')
    expect(first.id).toBe('clip')
    expect(first.stale).toBe(false)
    const again = await store.register('clip.mp4')
    expect(again.id).toBe(first.id)
    expect(await store.list()).toHaveLength(1)

    const manifest = emptyManifest(first.id, { id: 'p', hash: 'h' }, new Date().toISOString())
    await store.writeManifest(first.id, manifest)
    expect((await store.readManifest(first.id)).materialId).toBe('clip')
    await store.writeTranscript(first.id, { version: 1, source: 'external', segments: [{ start: 0, end: 1, text: 'a' }] })
    expect((await store.readTranscript(first.id)).segments).toHaveLength(1)
    await store.writeFramesIndex(first.id, { version: 1, intervalSec: 5, frames: [] })
    expect((await store.readFramesIndex(first.id)).intervalSec).toBe(5)
    await store.writeChunk(first.id, { version: 1, n: 0, start: 0, end: 1, keyPoints: [], onScreenText: [], terms: [], frames: [] })
    expect((await store.readChunk(first.id, 0)).n).toBe(0)

    await store.remove(first.id)
    expect(await store.list()).toEqual([])
    await expect(stat(join(base, '.folio', 'materials', first.id))).rejects.toThrow()
    expect(await readFile(video)).toBeInstanceOf(Buffer)
  })

  it('keeps the registry row when deleting the material directory fails', async () => {
    const added = await store.register('clip.mp4')
    const dir = join(base, '.folio', 'materials', added.id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'manifest.json'), 'old artifact')
    // Windows ignores POSIX directory write bits. Put a file in the way of the trash directory.
    const parent = join(base, '.folio', 'materials')
    const trash = join(base, '.folio', 'materials-trash')
    if (process.platform === 'win32') {
      await rm(trash, { recursive: true, force: true })
      await writeFile(trash, 'occupied', { flag: 'wx' })
    } else await chmod(parent, 0o555)
    try {
      await expect(store.remove(added.id)).rejects.toThrow()
    } finally {
      if (process.platform === 'win32') await rm(trash)
      else await chmod(parent, 0o755)
    }
    expect((await store.list()).map(row => row.id)).toContain(added.id)
    expect(await readFile(join(dir, 'manifest.json'), 'utf8')).toBe('old artifact')
    await store.remove(added.id)
  })

  it('does not keep a ghost row when the registry write fails', async () => {
    const workbench = join(base, '.folio')
    await mkdir(workbench, { recursive: true })
    const failure = process.platform === 'win32'
      ? vi.spyOn(ws, 'write').mockRejectedValueOnce(Object.assign(new Error('registry denied'), { code: 'EACCES' }))
      : undefined
    if (!failure) await chmod(workbench, 0o555)
    try {
      await expect(store.register('clip.mp4')).rejects.toThrow()
      if (failure) expect(failure).toHaveBeenCalledOnce()
    } finally {
      if (failure) failure.mockRestore()
      else await chmod(workbench, 0o755)
    }
    expect(await store.list()).toEqual([])
  })

  it('shares one instance, keeps concurrent registers, and sees an outside edit', async () => {
    expect(MaterialStore.for(ws)).toBe(MaterialStore.for(ws))
    const shared = MaterialStore.for(ws)
    await mkdir(join(base, 'more'), { recursive: true })
    await Promise.all([
      ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', join(base, 'more', 'a.mp4')]),
      ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', join(base, 'more', 'b.mp4')]),
    ])
    await Promise.all([shared.register('more/a.mp4'), shared.register('more/b.mp4')])
    expect((await shared.list()).map(row => row.path).sort()).toEqual(['more/a.mp4', 'more/b.mp4'])

    const registryFile = join(base, '.folio', 'materials.json')
    const edited = { ...emptyMaterialsRegistry(), materials: [] }
    await writeFile(registryFile, `${JSON.stringify(edited)}\n`)
    expect(await shared.list()).toEqual([])
  })

  it('treats a dotted path as the same material, and marks content changes stale until refresh', async () => {
    const first = await store.register('more/a.mp4')
    const dotted = await store.register('more/./a.mp4')
    expect(dotted.id).toBe(first.id)
    expect((await store.list()).filter(row => row.path.endsWith('a.mp4'))).toHaveLength(1)

    const file = join(base, 'more', 'a.mp4')
    const before = await stat(file)
    const handle = await open(file, 'r+')
    await handle.write(Buffer.from([0x11]), 0, 1, Math.min(4096, before.size - 1))
    await handle.close()
    await utimes(file, before.atime, before.mtime)
    const listed = await store.list()
    expect(listed.find(row => row.id === first.id)?.stale).toBe(true)
    const refreshed = await store.refresh(first.id)
    expect(refreshed.stale).toBe(false)
    expect(refreshed.fingerprint).not.toBe(first.fingerprint)
    const prefix = Buffer.alloc(64 * 1024)
    const again = await open(file, 'r')
    const { bytesRead } = await again.read(prefix, 0, prefix.length, 0)
    await again.close()
    const now = await stat(file)
    expect(refreshed.fingerprint).toBe(materialFingerprint({ size: now.size, mtimeMs: now.mtimeMs }, prefix.subarray(0, bytesRead)))
  })

  it('refuses a newer registry without renaming it, and a corrupt one still starts empty', async () => {
    const registryFile = join(base, '.folio', 'materials.json')
    await mkdir(join(base, '.folio'), { recursive: true })
    await writeFile(registryFile, `${JSON.stringify({ version: 99, materials: [], retired: [] })}\n`)
    const newer = new MaterialStore(await Workspace.open(base))
    expect(await newer.list()).toEqual([])
    expect(newer.registryError).toMatch(/更新版本/)
    expect(await readFile(registryFile, 'utf8')).toContain('"version":99')
    await expect(newer.register('more/a.mp4')).rejects.toBeInstanceOf(MaterialStoreError)

    await writeFile(registryFile, '{not json')
    const corrupt = new MaterialStore(await Workspace.open(base))
    expect(await corrupt.list()).toEqual([])
    expect(corrupt.registryError).toMatch(/corrupt/)
  })

  it('rejects a video that really lives inside .folio, even through a symlink', async () => {
    const hidden = join(base, '.folio', 'hidden.mp4')
    await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=1', hidden])
    if (process.platform === 'win32') {
      await symlink(join(base, '.folio'), join(base, 'linked'), 'junction')
      await expect(store.register('linked/hidden.mp4')).rejects.toMatchObject({ code: 'invalid_path' })
    } else {
      await symlink(hidden, join(base, 'linked.mp4'))
      await expect(store.register('linked.mp4')).rejects.toMatchObject({ code: 'invalid_path' })
    }
    await expect(store.register('.WORKBENCH/hidden.mp4')).rejects.toThrow()
  })

  it('keeps twenty concurrent manifest updates and rolls a failed frame batch back', async () => {
    const added = await store.register('more/a.mp4')
    await Promise.all(Array.from({ length: 20 }, (_v, n) => store.updateManifest(added.id, manifest => ({ ...manifest, updatedAt: `t-${n}` }))))
    expect((await store.readManifest(added.id)).updatedAt).toMatch(/^t-/)
    const probe = { container: 'mp4', subtitles: [] }
    await store.updateManifest(added.id, manifest => ({ ...manifest, probe }))
    expect((await store.readManifest(added.id)).probe?.container).toBe('mp4')

    await expect(store.writeFrames(added.id, [{ name: 'a.png', data: Buffer.from('ok') }, { name: '../nope.png', data: Buffer.from('x') }])).rejects.toThrow()
    expect(await store.listFrames(added.id)).not.toContain('a.png')

    const done = { status: 'done' as const, attempts: 1 }
    await store.updateManifest(added.id, manifest => ({ ...manifest, stages: { ...manifest.stages, frames: done, chunks: done, index: done } }))
    await store.writeFramesIndex(added.id, { version: 1, intervalSec: 1, frames: [] })
    await store.clearStage(added.id, 'frames')
    const cleared = await store.readManifest(added.id)
    expect(cleared.stages.frames).toMatchObject(pendingStage())
    expect(cleared.stages.index).toMatchObject(pendingStage())
    await expect(store.readFramesIndex(added.id)).rejects.toMatchObject({ code: 'not_ready' })

    await expect(store.writeTranscript('ghost', { version: 1, source: 'asr', segments: [] })).rejects.toMatchObject({ code: 'not_found' })
    await expect(store.sourcePath(added.id)).resolves.toBe(join(base, 'more', 'a.mp4'))
  })

  it('rejects a non-video and a path outside the workspace', async () => {
    await writeFile(join(base, 'note.md'), 'x')
    await expect(store.register('note.md')).rejects.toThrow(/not a video/)
    await expect(store.register('../clip.mp4')).rejects.toThrow()
  })

  it('refuses every write against a newer registry and recovers once the file is fixed', async () => {
    const registryFile = join(base, '.folio', 'materials.json')
    const before = await readFile(registryFile, 'utf8')
    const v2 = { version: 2, materials: [], retired: ['kept'] }
    await writeFile(registryFile, `${JSON.stringify(v2)}\n`)
    const locked = new MaterialStore(await Workspace.open(base))
    await expect(locked.register('more/a.mp4')).rejects.toMatchObject({ code: 'read_only' })
    await expect(locked.remove('a')).rejects.toMatchObject({ code: 'read_only' })
    await expect(locked.refresh('a')).rejects.toMatchObject({ code: 'read_only' })
    await expect(locked.writeTranscript('a', { version: 1, source: 'asr', segments: [] })).rejects.toMatchObject({ code: 'read_only' })
    await expect(locked.writeFrame('a', 'f.png', Buffer.from('x'))).rejects.toMatchObject({ code: 'read_only' })
    expect(JSON.parse(await readFile(registryFile, 'utf8'))).toMatchObject({ version: 2, retired: ['kept'] })
    await writeFile(registryFile, before)
    expect((await locked.list()).length).toBeGreaterThan(0)
    expect(locked.registryError).toBeUndefined()
  })

  it('keeps an external rewrite that has the same size and mtime', async () => {
    const registryFile = join(base, '.folio', 'materials.json')
    await store.list()
    const original = await readFile(registryFile)
    const info = await stat(registryFile)
    const extra = { ...JSON.parse(original.toString()), note: 'outside' }
    const padded = JSON.stringify(extra).padEnd(original.length, ' ')
    await writeFile(registryFile, padded.slice(0, original.length))
    await utimes(registryFile, info.atime, info.mtime)
    await store.register('more/b.mp4')
    const saved = JSON.parse(await readFile(registryFile, 'utf8')) as { note?: string; materials: { path: string }[] }
    expect(saved.note).toBe('outside')
    expect(saved.materials.some(row => row.path === 'more/b.mp4')).toBe(true)
  })

  it('merges a row another store writes in between', async () => {
    const other = new MaterialStore(ws)
    await store.register('more/a.mp4')
    await other.register('more/b.mp4')
    const paths = (await store.list()).map(row => row.path)
    expect(paths).toContain('more/a.mp4')
    expect(paths).toContain('more/b.mp4')
  })

  it('removes a row whose directory is already gone', async () => {
    const added = await store.register('more/a.mp4')
    await rm(join(base, '.folio', 'materials', added.id), { recursive: true, force: true })
    await expect(store.remove(added.id)).resolves.toMatchObject({ changed: true })
    expect((await store.list()).find(row => row.id === added.id)).toBeUndefined()
  })

  it('moves a corrupt registry aside and starts empty', async () => {
    await mkdir(join(base, '.folio'), { recursive: true })
    await writeFile(join(base, '.folio', 'materials.json'), '{not json')
    const fresh = new MaterialStore(await Workspace.open(base))
    expect(await fresh.list()).toEqual([])
    expect(fresh.registryError).toBeTruthy()
    const names = (await ws.list('.folio', { includeHidden: true })).entries.map(e => e.name)
    expect(names.some(name => name.startsWith('materials.json.corrupt-'))).toBe(true)
  })
})

describe('readSubtitleFile', () => {
  it('decodes utf-8 bom, utf-16le bom and gb18030', () => {
    expect(readSubtitleFile(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好', 'utf8')]))).toBe('你好')
    const utf16 = Buffer.alloc(2 + 2)
    utf16[0] = 0xff
    utf16[1] = 0xfe
    utf16.write('A', 2, 'utf16le')
    expect(readSubtitleFile(utf16)).toBe('A')
    const gb = Buffer.from([0xc4, 0xe3, 0xba, 0xc3]) // 你好 in GBK, no cue to score against
    expect(readSubtitleFile(gb)).toBe('\u4f60\u597d')
  })

  it('rejects an oversized file, a bad BOM and an odd UTF-16 length, and decodes UTF-16 without a BOM', () => {
    expect(() => readSubtitleFile(Buffer.alloc(9), 8)).toThrow(MaterialStoreError)
    const bad = Buffer.from([0xef, 0xbb, 0xbf, 0xff])
    expect(() => readSubtitleFile(bad)).toThrow(/utf-8/)
    const odd = Buffer.from([0xff, 0xfe, 0x41])
    expect(() => readSubtitleFile(odd)).toThrow(/odd/)
  })

  it('scores BOM-less Chinese UTF-16, GB18030, UTF-8 and ASCII by the cues they produce', () => {
    const cue = '1\n00:00:01,000 --> 00:00:02,000\n一二三\n'
    expect(readSubtitleFile(Buffer.from(cue, 'utf16le'), undefined, 'a.srt')).toBe(cue)
    const beBytes = Buffer.alloc(cue.length * 2)
    for (let i = 0; i < cue.length; i++) beBytes.writeUInt16BE(cue.charCodeAt(i), i * 2)
    expect(readSubtitleFile(beBytes, undefined, 'a.srt')).toContain('一二三')
    expect(readSubtitleFile(Buffer.from(cue, 'utf8'), undefined, 'a.srt')).toContain('一二三')
    const ascii = '1\n00:00:01,000 --> 00:00:02,000\nhello\n'
    expect(readSubtitleFile(Buffer.from(ascii), undefined, 'a.srt')).toContain('hello')
    const gbk = '1\n00:00:01,000 --> 00:00:02,000\n'
    const gb = Buffer.concat([Buffer.from(gbk), Buffer.from([0xd2, 0xbb, 0xb6, 0xfe, 0xc8, 0xfd]), Buffer.from('\n')])
    expect(readSubtitleFile(gb, undefined, 'a.srt')).toContain('一二三')
  })
})

describe('materials gateway', () => {
  let t: TestServer
  let client: TestClient

  beforeAll(async () => {
    t = await startTestServer({ backend: BROKEN_BACKEND })
    await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=1', join(t.dir, 'lec.mp4')])
    client = await t.connect()
    await client.waitForBackend('crashed')
  })

  afterAll(async () => {
    await client.close()
    await t.stop()
  })

  it('registers, pushes materials/changed, and removes', async () => {
    const seen = client.messages.length
    const registered = await client.call('materials/register', { path: 'lec.mp4' })
    expect(registered.material.id).toBe('lec')
    expect(client.messages.slice(seen).some(isType('materials/changed'))).toBe(true)
    const listed = await client.call('materials/list', {})
    expect(listed.materials.map(m => m.id)).toEqual(['lec'])
    const second = client.messages.length
    await client.call('materials/register', { path: 'lec.mp4' })
    expect(client.messages.slice(second).some(isType('materials/changed'))).toBe(false)

    const got = await client.call('materials/get', { id: 'lec' })
    expect(got.material.id).toBe('lec')
    expect(got.manifest).toBeUndefined()
    expect((await client.request('materials/transcript', { id: 'lec' })).ok).toBe(false)

    await client.call('materials/remove', { id: 'lec' })
    expect((await client.call('materials/list', {})).materials).toEqual([])
    expect(await readFile(join(t.dir, 'lec.mp4'))).toBeInstanceOf(Buffer)
  })

  it('refuses browser writes inside .folio except presets', async () => {
    const registry = await client.request('fs/write', { path: '.folio/materials.json', content: '{}' })
    expect(registry.ok ? undefined : registry.error?.code).toBe('read_only')
    const manifest = await client.request('fs/write', { path: '.folio/materials/x/manifest.json', content: '{}', createDirs: true })
    expect(manifest.ok ? undefined : manifest.error?.code).toBe('read_only')
    const settings = await client.request('fs/write', { path: '.folio/settings.yml', content: 'x: 1' })
    expect(settings.ok ? undefined : settings.error?.code).toBe('read_only')
    const removed = await client.request('fs/delete', { path: '.folio/materials', recursive: true })
    expect(removed.ok ? undefined : removed.error?.code).toBe('read_only')
    const renamed = await client.request('fs/rename', { from: 'lec.mp4', to: '.folio/materials.json' })
    expect(renamed.ok ? undefined : renamed.error?.code).toBe('read_only')
    const preset = await client.call('fs/write', { path: '.folio/presets/completion/a.md', content: '# a\n', createDirs: true })
    expect(preset.size).toBeGreaterThan(0)
    const view = await client.call('settings/set', { scope: 'workspace', patch: {} })
    expect(view.workspace).toBeDefined()
  })
})
