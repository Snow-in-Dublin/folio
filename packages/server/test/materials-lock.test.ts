import { windows, linkDirectory } from './fs-fixtures.ts'
import { execFile, spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { emptyManifest, materialDir, materialPath } from '@folio/shared'
import { MaterialStore, readSubtitleFile } from '../src/media/materials.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { BROKEN_BACKEND, startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

// POSIX directory modes do not deny writes on Windows. Fail only exclusive
// file creation in this test's temporary workbench, leaving all reads intact.
const denied = vi.hoisted(() => ({ prefix: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: (...args: Parameters<typeof fs.open>) => {
      if (denied.prefix && String(args[0]).startsWith(denied.prefix) && args[1] === 'wx') {
        return Promise.reject(Object.assign(new Error('directory not writable'), { code: 'EACCES' }))
      }
      return fs.open(...args)
    },
  }
})

const RACER = join(import.meta.dirname, 'fixtures', 'registry-racer.ts')
const SOURCE = ['--conditions=@folio/source']
const children = new Set<ChildProcess>()

function track(child: ChildProcess): ChildProcess {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}

function killAll(): void {
  for (const child of children) {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
  }
  children.clear()
}

/** One child registers one video. Rejects with the child's stderr. */
function registerChild(root: string, rel: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = track(spawn(process.execPath, [...SOURCE, RACER, root, 'register', rel], { stdio: ['ignore', 'pipe', 'pipe'] }))
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, 30_000)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString()
    })
    child.once('exit', code => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

async function makeVideo(file: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true }).catch(() => undefined)
  await new Promise<void>((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=1', file], { timeout: 20_000 }, error => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

describe('registry file lock', () => {
  const dirs: string[] = []

  afterAll(async () => {
    killAll()
    for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })

  it('keeps every row when four processes register at once', async () => {
    for (const seeded of [true, false]) {
      for (let round = 0; round < 4; round++) {
        const root = await mkdtemp(join(tmpdir(), 'wb-lock-'))
        dirs.push(root)
        const names = ['a.mp4', 'b.mp4', 'c.mp4', 'd.mp4']
        for (const name of names) await makeVideo(join(root, name))
        if (seeded) {
          await mkdir(join(root, '.folio'), { recursive: true })
          const store = new MaterialStore(await Workspace.open(root))
          await store.register('a.mp4')
        }
        const targets = seeded ? names.slice(1) : names
        const results = await Promise.all(targets.map(name => registerChild(root, name)))
        for (const result of results) {
          expect(result.code, result.stderr).toBe(0)
          expect(result.stderr).toBe('')
        }
        const saved = JSON.parse(await readFile(join(root, '.folio', 'materials.json'), 'utf8')) as { materials: { path: string }[] }
        expect(saved.materials.map(row => row.path).sort()).toEqual((seeded ? names : names).sort())
      }
    }
  }, 240_000)

  it('reclaims a lock whose pid is dead and a lock whose mtime is old', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-lock-'))
    dirs.push(root)
    await makeVideo(join(root, 'a.mp4'))
    const lock = join(root, '.folio', 'materials.json.lock')
    await mkdir(join(root, '.folio'), { recursive: true })
    await writeFile(lock, '999999 1 deadtoken\n')
    const store = new MaterialStore(await Workspace.open(root))
    await expect(store.register('a.mp4')).resolves.toMatchObject({ changed: true })
    expect(await lstat(lock).catch(() => undefined)).toBeUndefined()

    const past = new Date(Date.now() - 120_000)
    await writeFile(lock, `${JSON.stringify({ pid: process.pid, hostname: 'nobody', bootId: '', startTime: '', token: 'oldtoken', acquiredAt: 1, heartbeatAt: 1 })}\n`)
    await utimes(lock, past, past)
    await store.remove((await store.list())[0]?.id ?? '')
    expect(await store.list()).toEqual([])
  })

  it('continues after the process holding the lock is killed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-lock-'))
    dirs.push(root)
    await makeVideo(join(root, 'a.mp4'))
    await mkdir(join(root, '.folio'), { recursive: true })
    const child = track(spawn(process.execPath, [...SOURCE, RACER, root, 'hold'], { stdio: 'ignore' }))
    const lock = join(root, '.folio', 'materials.json.lock')
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && (await lstat(lock).catch(() => undefined)) === undefined) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(await lstat(lock).catch(() => undefined)).toBeDefined()
    await new Promise<void>(resolve => {
      if (child.exitCode !== null) resolve()
      else child.once('exit', () => resolve())
    })
    const store = new MaterialStore(await Workspace.open(root))
    await expect(store.register('a.mp4')).resolves.toMatchObject({ id: 'a' })
  }, 40_000)
})

describe('artifact writes', () => {
  const dirs: string[] = []
  let root: string
  let store: MaterialStore
  let id: string

  afterAll(async () => {
    for (const dir of dirs) {
      await chmod(dir, 0o755).catch(() => undefined)
      await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  })

  const open = async (): Promise<void> => {
    root = await mkdtemp(join(tmpdir(), 'wb-art-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    store = new MaterialStore(await Workspace.open(root))
    id = (await store.register('clip.mp4')).id
  }

  it('refuses an invalid manifest and restores a corrupt one', async () => {
    await open()
    const broken = emptyManifest(id, { id: 'p', hash: 'h' }, 't')
    delete (broken as { chunks?: unknown }).chunks
    await expect(store.writeManifest(id, broken)).rejects.toMatchObject({ code: 'invalid_params' })
    expect(await readFile(join(root, materialPath(id, 'manifest')), 'utf8').catch(() => '')).toBe('')
    await mkdir(join(root, materialDir(id)), { recursive: true })
    await writeFile(join(root, materialPath(id, 'manifest')), '{')
    await expect(store.updateManifest(id, manifest => manifest)).rejects.toMatchObject({ code: 'corrupt' })
    expect(await readFile(join(root, materialPath(id, 'manifest')), 'utf8')).toBe('{')
    await store.resetManifest(id)
    expect((await store.readManifest(id)).materialId).toBe(id)
    await expect(store.writeTranscript(id, { version: 1 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.writeFramesIndex(id, { version: 1 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.writeChunk(id, { version: 1, n: 0 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.writeOutline(id, { version: 1 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.writeIndex(id, { version: 1 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('restores a frame that existed before a failed batch', async () => {
    await open()
    const frames = join(root, materialPath(id, 'frames'))
    await mkdir(frames, { recursive: true })
    await writeFile(join(frames, 'keep.png'), 'ORIGINAL')
    await mkdir(join(frames, 'blocked.png'))
    await expect(store.writeFrames(id, [
      { name: 'keep.png', data: Buffer.from('NEW') },
      { name: 'blocked.png', data: Buffer.from('x') },
    ])).rejects.toThrow()
    expect(await readFile(join(frames, 'keep.png'), 'utf8')).toBe('ORIGINAL')
  })

  it('resets a stage and its downstream, and commits a chunk atomically', async () => {
    await open()
    const done = { status: 'done' as const, attempts: 1 }
    await store.updateManifest(id, manifest => ({
      ...manifest,
      stages: { ...manifest.stages, frames: { status: 'running' as const, attempts: 1 }, chunks: done, understanding: done, summary: done, index: done },
      chunks: [{ n: 0, start: 0, end: 1, status: 'done', attempts: 1, frames: [] }],
    }))
    await store.writeFramesIndex(id, { version: 1, intervalSec: 1, frames: [] })
    await mkdir(join(root, materialDir(id), 'chunks'), { recursive: true })
    await writeFile(join(root, materialDir(id), 'chunks', '0.json'), '{}')
    await store.writeOutline(id, { version: 1, outline: [{ title: 't' }] })
    await store.writeSummary(id, 'sum')
    await store.writeIndex(id, { version: 1, algorithm: 'bm25', tokenizer: 't', tokenizerVersion: '1', builtAt: 't', docCount: 0 })

    await expect(store.clearStage(id, 'frames')).rejects.toMatchObject({ code: 'conflict' })
    await store.clearStage(id, 'frames', { force: true })
    const forced = await store.readManifest(id)
    expect(forced.stages.frames).toMatchObject({ status: 'pending' })
    expect(forced.stages.frames?.cancelRequested).toBeUndefined()
    expect(forced.chunks).toEqual([])
    await expect(store.readFramesIndex(id)).rejects.toMatchObject({ code: 'not_ready' })

    await store.updateManifest(id, manifest => ({
      ...manifest,
      chunks: [{ n: 0, start: 1, end: 2, status: 'done', attempts: 1, frames: [] }],
      stages: { ...manifest.stages, understanding: done },
    }))
    await mkdir(join(root, materialDir(id), 'chunks'), { recursive: true })
    await writeFile(join(root, materialDir(id), 'chunks', '0.json'), '{}')
    await store.clearStage(id, 'understanding')
    const understood = await store.readManifest(id)
    expect(understood.chunks[0]).toMatchObject({ n: 0, start: 1, end: 2, status: 'pending' })
    await expect(readFile(join(root, materialDir(id), 'chunks', '0.json'))).rejects.toThrow()

    await store.updateManifest(id, manifest => ({ ...manifest, chunks: [{ n: 0, start: 0, end: 3, status: 'pending', attempts: 0, frames: [] }] }))
    await store.clearStage(id, 'chunks')
    expect((await store.readManifest(id)).chunks).toEqual([])

    await store.commitChunk(id, { version: 1, n: 1, start: 4, end: 5, keyPoints: [], onScreenText: [], terms: [], frames: [] })
    expect((await store.readChunk(id, 1)).n).toBe(1)
    expect((await store.readManifest(id)).chunks.find(chunk => chunk.n === 1)?.status).toBe('done')
  })

  it('refuses to write through a symlink inside the material directory', async () => {
    await open()
    const frames = join(root, materialPath(id, 'frames'))
    await mkdir(join(root, materialDir(id)), { recursive: true })
    await linkDirectory(root, frames)
    await writeFile(join(root, 'note.md'), 'safe')
    await expect(store.writeFrame(id, 'a.png', Buffer.from('x'))).rejects.toMatchObject({ code: 'invalid_path' })
    await expect(store.deleteFrames(id, ['note.md'])).rejects.toMatchObject({ code: 'invalid_path' })
    expect(await readFile(join(root, 'note.md'), 'utf8')).toBe('safe')
  })

  it('unlinks a file or a symlink standing in for the material directory', async () => {
    await open()
    const dir = join(root, materialDir(id))
    await rm(dir, { recursive: true, force: true })
    await mkdir(join(root, '.folio', 'materials'), { recursive: true })
    await writeFile(dir, 'not a directory')
    await store.remove(id)
    expect(await lstat(dir).catch(() => undefined)).toBeUndefined()
    const again = await store.register('clip.mp4')
    await rm(join(root, materialDir(again.id)), { recursive: true, force: true })
    await linkDirectory(root, join(root, materialDir(again.id)))
    await store.remove(again.id)
    expect(await readFile(join(root, 'clip.mp4'))).toBeInstanceOf(Buffer)
    expect(await lstat(join(root, materialDir(again.id))).catch(() => undefined)).toBeUndefined()
  })
})

describe('manifest lock and trash', () => {
  const dirs: string[] = []
  const children = new Set<ChildProcess>()
  afterAll(async () => {
    for (const child of children) child.kill('SIGKILL')
    for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  })

  const child = (root: string, mode: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> => new Promise(resolve => {
    const proc = spawn(process.execPath, ['--conditions=@folio/source', join(import.meta.dirname, 'fixtures', 'lock-worker.ts'), root, mode, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    children.add(proc)
    proc.once('exit', () => children.delete(proc))
    const timer = setTimeout(() => proc.kill('SIGKILL'), 60_000)
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    proc.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    proc.once('exit', code => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }) })
  })

  it('counts 4 processes times 50 manifest updates, five rounds', async () => {
    for (let round = 0; round < 5; round += 1) {
      const root = await mkdtemp(join(tmpdir(), 'wb-manifest-'))
      dirs.push(root)
      await makeVideo(join(root, 'clip.mp4'))
      const store = new MaterialStore(await Workspace.open(root))
      const id = (await store.register('clip.mp4')).id
      await store.updateManifest(id, manifest => ({ ...manifest, probe: { durationSec: 0, durationSource: 'format', container: 'mp4', video: { codec: 'h264', width: 1, height: 1 }, subtitles: [] } }))
      const results = await Promise.all(Array.from({ length: 4 }, () => child(root, 'bump', [id, '50'])))
      for (const result of results) expect(result.code, result.stderr).toBe(0)
      expect((await store.readManifest(id)).probe?.durationSec).toBe(200)
    }
  }, 60_000)

  it('lets only one of two processes claim a stage', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-claim-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    for (let round = 0; round < 50; round += 1) {
      await store.updateManifest(id, manifest => ({ ...manifest, stages: { ...manifest.stages, frames: { status: 'pending', attempts: 0 } } }))
      const [left, right] = await Promise.all([child(root, 'claim', [id, 'a']), child(root, 'claim', [id, 'b'])])
      expect(left.code, left.stderr).toBe(0)
      expect(right.code, right.stderr).toBe(0)
      expect([left.stdout.trim(), right.stdout.trim()].sort()).toEqual(['0', '1'])
    }
  }, 120_000)

  it('reads the manifest from disk inside the lock', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-fresh-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    await store.updateManifest(id, manifest => manifest)
    const file = join(root, materialPath(id, 'manifest'))
    const current = JSON.parse(await readFile(file, 'utf8')) as { probe?: unknown }
    current.probe = { durationSec: 7, durationSource: 'format', container: 'mp4', video: { codec: 'h264', width: 1, height: 1 }, subtitles: [] }
    await writeFile(file, JSON.stringify(current))
    const next = await store.updateManifest(id, manifest => ({ ...manifest, probe: manifest.probe === undefined ? manifest.probe : { ...manifest.probe, durationSec: Number(manifest.probe.durationSec) + 1 } }))
    expect(next.probe?.durationSec).toBe(8)
  })

  it('does not block a register while a large directory is removed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-trash-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    await makeVideo(join(root, 'other.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    const dir = join(root, materialDir(id), 'frames')
    await mkdir(dir, { recursive: true })
    for (let start = 0; start < 20_000; start += 50) {
      await Promise.all(Array.from({ length: 50 }, (_, n) => writeFile(join(dir, `f${start + n}`), 'x')))
    }
    let removeFinished = false
    const started = Date.now()
    const removing = store.remove(id).finally(() => { removeFinished = true })
    const registered = await store.register('other.mp4')
    const registerElapsed = Date.now() - started
    const finishedBeforeRegister = removeFinished
    expect(registered.path).toBe('other.mp4')
    expect(registerElapsed).toBeLessThan(5_000)
    await removing
    const removeElapsed = Date.now() - started
    if (removeElapsed > 500) expect(finishedBeforeRegister).toBe(false)
    expect((await lstat(join(root, 'clip.mp4'))).isFile()).toBe(true)
    expect((await store.list()).map(row => row.path)).toEqual(['other.mp4'])
  }, 60_000)

  it('clears trash left behind by a crash', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-trashed-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const trash = join(root, '.folio', 'materials-trash', 'clip-dead')
    await mkdir(trash, { recursive: true })
    await writeFile(join(trash, 'leftover'), 'x')
    const store = new MaterialStore(await Workspace.open(root))
    await store.list()
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && (await lstat(trash).catch(() => undefined)) !== undefined) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(await lstat(trash).catch(() => undefined)).toBeUndefined()
  })

  it('reconciles a chunk file written without its manifest row and keeps attempts', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-reconcile-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    await store.updateManifest(id, manifest => ({ ...manifest, chunks: [{ n: 0, start: 0, end: 1, status: 'running', attempts: 3, frames: ['a.png'] }] }))
    await store.writeChunk(id, { version: 1, n: 0, start: 0, end: 1, keyPoints: [], onScreenText: [], terms: [], frames: [] })
    await store.reconcileChunks(id)
    expect((await store.readManifest(id)).chunks[0]).toMatchObject({ status: 'done', attempts: 3, frames: ['a.png'] })
  })

  it('keeps frames when keepFrames is set and drops every downstream file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-stages-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    const seed = async (): Promise<void> => {
      await store.writeTranscript(id, { version: 1, source: 'external', segments: [{ start: 0, end: 1, text: 'a' }] })
      await store.writeFrame(id, 'a.png', Buffer.from('f'))
      await store.writeFramesIndex(id, { version: 1, intervalSec: 1, frames: [] })
      await store.writeChunk(id, { version: 1, n: 0, start: 0, end: 1, keyPoints: [], onScreenText: [], terms: [], frames: [] })
      await store.writeOutline(id, { version: 1, outline: [{ title: 't' }] })
      await store.writeSummary(id, 'sum')
      await store.writeIndex(id, { version: 1, algorithm: 'bm25', tokenizer: 't', tokenizerVersion: '1', builtAt: 't', docCount: 0 })
    }
    const gone = async (rel: string): Promise<boolean> => (await lstat(join(root, rel)).catch(() => undefined)) === undefined
    await seed()
    await store.clearStage(id, 'frames', { keepFrames: true })
    expect(await gone(materialPath(id, 'frames'))).toBe(false)
    expect(await gone(materialPath(id, 'framesIndex'))).toBe(false)
    expect(await gone(materialPath(id, 'chunks'))).toBe(true)
    expect(await gone(materialPath(id, 'outline'))).toBe(true)
    expect(await gone(materialPath(id, 'index'))).toBe(true)
    await seed()
    await store.clearStage(id, 'probe')
    for (const name of ['transcript', 'frames', 'framesIndex', 'chunks', 'outline', 'summary', 'index'] as const) {
      expect(await gone(materialPath(id, name))).toBe(true)
    }
  })

  it('rejects a thenable mutator, a bad stage, a bad frame name and a fractional chunk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-params-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    await expect(store.updateManifest(id, () => Promise.resolve() as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.clearStage(id, 'nope' as never)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.deleteFrames(id, ['../x'])).rejects.toThrow()
    await expect(store.readChunk(id, 1.5)).rejects.toMatchObject({ code: 'invalid_params' })
    await expect(store.commitChunk(id, { version: 1, n: 0 } as never)).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('refuses to read an artifact through a symlink', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-readlink-'))
    dirs.push(root)
    await makeVideo(join(root, 'clip.mp4'))
    const store = new MaterialStore(await Workspace.open(root))
    const id = (await store.register('clip.mp4')).id
    await store.writeSummary(id, 'real')
    await rm(join(root, materialPath(id, 'summary')))
    if (windows) await linkDirectory(root, join(root, materialPath(id, 'summary')))
    else await symlink(join(root, 'clip.mp4'), join(root, materialPath(id, 'summary')))
    await expect(store.readSummary(id)).rejects.toMatchObject({ code: 'invalid_path' })
  })
})

describe('subtitle scoring', () => {
  it('returns decoded text with no cues and prefers windows-1252 over a gb18030 mojibake', () => {
    const empty = 'WEBVTT\n\n'
    expect(readSubtitleFile(Buffer.from(empty), undefined, 'a.vtt')).toBe(empty)
    const french = '1\n00:00:01,000 --> 00:00:02,000\n\u00e9t\u00e9 \u00e0 c\u00f4t\u00e9\n'
    const german = '1\n00:00:01,000 --> 00:00:02,000\nGr\u00f6\u00dfe der Stra\u00dfe\n'
    expect(readSubtitleFile(Buffer.from(french, 'latin1'), undefined, 'a.srt')).toBe(french)
    expect(readSubtitleFile(Buffer.from(german, 'latin1'), undefined, 'a.srt')).toBe(german)
    const cue = '1\n00:00:01,000 --> 00:00:02,000\n\u4e00\u4e8c\u4e09\n'
    expect(readSubtitleFile(Buffer.from(cue, 'utf8'), undefined, 'a.srt')).toContain('\u4e00\u4e8c\u4e09')
  })
})

describe('mutation guards the review asked for', () => {
  it('rejects a symlink that stays inside presets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-guard-'))
    try {
      const t = await startTestServer({ backend: BROKEN_BACKEND })
      void root
      const client = await t.connect()
      await client.waitForBackend('crashed')
      await mkdir(join(t.dir, '.folio', 'presets', 'note'), { recursive: true })
      await linkDirectory(join(t.dir, '.folio', 'presets', 'note'), join(t.dir, '.folio', 'presets', 'completion'))
      const response = await client.request('fs/write', { path: '.folio/presets/completion/a.md', content: 'x', createDirs: true })
      expect(response.ok ? undefined : response.error?.code).toBe('read_only')
      await client.close()
      await t.stop()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('reloads a registry whose bytes changed but whose ctime and inode did not', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-stamp-'))
    try {
      await makeVideo(join(root, 'a.mp4'))
      const store = new MaterialStore(await Workspace.open(root))
      await store.register('a.mp4')
      const file = join(root, '.folio', 'materials.json')
      const before = JSON.parse(await readFile(file, 'utf8')) as { materials: unknown[]; retired: string[] }
      const rewritten = { ...before, materials: [] }
      await writeFile(file, `${JSON.stringify(rewritten)}\n`)
      expect(await store.list()).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('applies twenty manifest updates one after another', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-queue-'))
    try {
      await makeVideo(join(root, 'a.mp4'))
      const store = new MaterialStore(await Workspace.open(root))
      const id = (await store.register('a.mp4')).id
      const order: number[] = []
      await Promise.all(Array.from({ length: 20 }, (_v, n) => store.updateManifest(id, manifest => {
        order.push(n)
        return { ...manifest, probe: { container: `c${n}`, durationSec: n, video: { codec: 'h264', width: 1, height: 1 }, subtitles: [] } }
      })))
      expect(order).toEqual([...order].sort((a, b) => a - b))
      const manifest = await store.readManifest(id)
      expect(manifest.probe?.container).toMatch(/^c\d+$/)
      expect(new Set(order).size).toBe(20)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('retires an id so the same path registers as a new material', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-retire-'))
    try {
      await makeVideo(join(root, 'clip.mp4'))
      const store = new MaterialStore(await Workspace.open(root))
      const first = await store.register('clip.mp4')
      await store.remove(first.id)
      const second = await store.register('clip.mp4')
      expect(second.id).not.toBe(first.id)
      const saved = JSON.parse(await readFile(join(root, '.folio', 'materials.json'), 'utf8')) as { retired: string[] }
      expect(saved.retired).toContain(first.id)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('does not push materials/changed when refresh finds the same file', async () => {
    const t = await startTestServer({ backend: BROKEN_BACKEND })
    const client = await t.connect()
    try {
      await client.waitForBackend('crashed')
      await makeVideo(join(t.dir, 'clip.mp4'))
      await client.call('materials/register', { path: 'clip.mp4' })
      const seen = client.messages.length
      const refreshed = await client.call('materials/refresh', { id: 'clip' })
      expect(refreshed.material.stale).toBe(false)
      expect(client.messages.slice(seen).some(message => message.type === 'materials/changed')).toBe(false)
    } finally {
      await client.close()
      await t.stop()
    }
  })

  it('rejects empty, unrecognized, streamless and in-workbench videos', async () => {
    const root = await mkdtemp(join(tmpdir(), 'wb-reject-'))
    try {
      await mkdir(join(root, '.folio'), { recursive: true })
      await writeFile(join(root, 'empty.mp4'), Buffer.alloc(0))
      await writeFile(join(root, 'text.mp4'), Buffer.from('this is not a container'))
      await makeVideo(join(root, '.folio', 'inside.mp4'))
      const store = new MaterialStore(await Workspace.open(root))
      await expect(store.register('empty.mp4')).rejects.toMatchObject({ code: 'not_a_video' })
      await expect(store.register('text.mp4')).rejects.toMatchObject({ code: 'not_a_video' })
      await expect(store.register('.folio/inside.mp4')).rejects.toMatchObject({ code: 'invalid_path' })
      await makeVideo(join(root, 'audio.mp4'))
      await new Promise<void>((resolve, reject) => {
        execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac', join(root, 'audio.mp4')], { timeout: 20_000 }, error => {
          if (error === null) resolve()
          else reject(error)
        })
      })
      await expect(store.register('audio.mp4')).rejects.toMatchObject({ code: 'not_a_video' })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function frame(t: number, n: number): { t: number; file: string; hash: string; keep: boolean } {
  return { t, file: `f${n}.png`, hash: `sha256:${n}`, keep: true }
}

describe('materials paging and read-only errors', () => {
  let t: TestServer
  let client: TestClient

  afterAll(async () => {
    if (t !== undefined) {
      await chmod(join(t.dir, '.folio'), 0o755).catch(() => undefined)
      await client.close().catch(() => undefined)
      await t.stop().catch(() => undefined)
    }
  })

  it('pages 80000 frames and a transcript past the default limit', async () => {
    t = await startTestServer({ backend: BROKEN_BACKEND })
    client = await t.connect()
    await client.waitForBackend('crashed')
    await makeVideo(join(t.dir, 'lec.mp4'))
    const store = new MaterialStore(await Workspace.open(t.dir))
    await store.register('lec.mp4')
    const frames = Array.from({ length: 80_000 }, (_v, n) => frame(Math.floor(n / 4), n))
    await store.writeFramesIndex('lec', { version: 1, intervalSec: 1, frames })
    const seen = new Set<string>()
    let offset = 0
    let pages = 0
    for (;;) {
      const page = await client.call('materials/frames', { id: 'lec', offset, limit: 5000 })
      expect(page.total).toBe(80_000)
      for (const item of page.frames) {
        expect(seen.has(item.file)).toBe(false)
        seen.add(item.file)
      }
      pages += 1
      if (page.truncated !== true) break
      expect(page.nextOffset).toBe(offset + page.frames.length)
      offset = page.nextOffset ?? offset
    }
    expect(seen.size).toBe(80_000)
    expect(pages).toBeGreaterThan(1)

    const segments = Array.from({ length: 2221 }, (_v, n) => ({ start: n, end: n + 1, text: `s${n}` }))
    await store.writeTranscript('lec', { version: 1, source: 'external', segments })
    const first = await client.call('materials/transcript', { id: 'lec' })
    expect(first.truncated).toBe(true)
    expect(first.nextOffset).toBe(first.segments.length)
    expect(first.segments).toHaveLength(2000)
    const rest = await client.call('materials/transcript', { id: 'lec', offset: first.nextOffset })
    expect(rest.segments).toHaveLength(221)
    expect(rest.truncated).toBeUndefined()
  }, 60_000)

  it('marks a single oversized item truncated and still returns it', async () => {
    const store = new MaterialStore(await Workspace.open(t.dir))
    const huge = 'h'.repeat(4 * 1024 * 1024 + 100)
    await store.writeTranscript('lec', { version: 1, source: 'asr', segments: [{ start: 0, end: 1, text: huge }, { start: 1, end: 2, text: 'tail' }] })
    const page = await client.call('materials/transcript', { id: 'lec', limit: 5000 })
    expect(page.segments).toHaveLength(1)
    expect(page.truncated).toBe(true)
    expect(page.nextOffset).toBe(1)
    const next = await client.call('materials/transcript', { id: 'lec', offset: page.nextOffset, limit: 5000 })
    expect(next.segments.map(segment => segment.text)).toEqual(['tail'])
  }, 30_000)

  it('reports unsupported for every version 2 artifact', async () => {
    const dir = join(t.dir, materialDir('lec'))
    const v2 = `${JSON.stringify({ version: 2 })}\n`
    await writeFile(join(dir, 'manifest.json'), v2)
    const got = await client.call('materials/get', { id: 'lec' })
    expect(got.manifestError?.code).toBe('unsupported')
    await writeFile(join(dir, 'transcript.json'), v2)
    const transcript = await client.request('materials/transcript', { id: 'lec' })
    expect(transcript.ok ? undefined : transcript.error?.code).toBe('unsupported')
    await writeFile(join(dir, 'frames.json'), v2)
    const frames = await client.request('materials/frames', { id: 'lec' })
    expect(frames.ok ? undefined : frames.error?.code).toBe('unsupported')
    await mkdir(join(dir, 'chunks'), { recursive: true })
    await writeFile(join(dir, 'chunks', '0.json'), v2)
    const chunk = await client.request('materials/chunk', { id: 'lec', n: 0 })
    expect(chunk.ok ? undefined : chunk.error?.code).toBe('unsupported')
    await writeFile(join(dir, 'outline.json'), v2)
    const outline = await client.request('materials/outline', { id: 'lec' })
    expect(outline.ok ? undefined : outline.error?.code).toBe('unsupported')
  })

  it('returns read_only when .folio cannot be written', async () => {
    const own = await startTestServer({ backend: BROKEN_BACKEND })
    const ownClient = await own.connect()
    await ownClient.waitForBackend('crashed')
    t = own
    client = ownClient
    const workbench = join(t.dir, '.folio')
    await makeVideo(join(t.dir, 'clip.mp4'))
    await new MaterialStore(await Workspace.open(t.dir)).register('clip.mp4')
    if (windows) denied.prefix = workbench
    else await chmod(workbench, 0o555)
    try {
      const preset = await client.request('fs/write', { path: '.folio/presets/completion/z.md', content: 'x', createDirs: true })
      expect(preset.ok ? undefined : preset.error?.code).toBe('read_only')
      const settings = await client.request('settings/set', { scope: 'workspace', patch: { privacy: { sessionLog: false } } })
      expect(settings.ok ? undefined : settings.error?.code).toBe('read_only')
      const store = new MaterialStore(await Workspace.open(t.dir))
      await expect(store.register('clip.mp4')).rejects.toMatchObject({ code: 'read_only' })
      await expect(store.updateManifest('clip', manifest => manifest)).rejects.toMatchObject({ code: 'read_only' })
    } finally {
      denied.prefix = ''
      if (!windows) await chmod(workbench, 0o755)
    }
  })
})

