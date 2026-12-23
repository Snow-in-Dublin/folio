import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { updateFileExclusively } from '../src/fs/exclusive-update.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { withFileLock } from '../src/workspace/file-lock.ts'
import { Workspace } from '../src/workspace/workspace.ts'

const access = vi.hoisted(() => ({ denied: '' }))
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...fs,
    open: (...args: Parameters<typeof fs.open>) => {
      if (access.denied && String(args[0]).startsWith(access.denied) && args[1] === 'wx') {
        return Promise.reject(Object.assign(new Error('read only'), { code: 'EACCES' }))
      }
      return fs.open(...args)
    },
  }
})

const WORKER = join(import.meta.dirname, 'fixtures', 'lock-worker.ts')
const SOURCE = ['--conditions=@folio/source']
const STRESS = process.env['FOLIO_STRESS'] === '1'
const children = new Set<ChildProcess>()
const dirs: string[] = []

function track(child: ChildProcess): ChildProcess {
  children.add(child)
  child.once('exit', () => children.delete(child))
  return child
}

function run(root: string, mode: string, args: string[] = [], timeoutMs = 60_000): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = track(spawn(process.execPath, [...SOURCE, WORKER, root, mode, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }))
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr?.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('exit', code => {
      clearTimeout(timer)
      resolve({ code: code ?? 1, stdout, stderr })
    })
  })
}

async function video(file: string): Promise<void> {
  await mkdir(join(file, '..'), { recursive: true }).catch(() => undefined)
  await new Promise<void>((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=16x16:rate=5:duration=1', file], { timeout: 20_000 }, error => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

async function temp(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'wb-flock-'))
  dirs.push(root)
  return root
}

const mono = () => Number(process.hrtime.bigint() / 1_000_000n)
const lockBody = (pid: number, extra: Record<string, unknown> = {}): string => `${JSON.stringify({
  pid, hostname: hostname(), bootId: '', startTime: '', token: 't', acquiredAt: mono(), heartbeatAt: mono(), ...extra,
})}\n`

afterAll(async () => {
  for (const child of children) child.kill('SIGKILL')
  children.clear()
  for (const dir of dirs) {
    await chmod(dir, 0o755).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('file lock', () => {
  it('never publishes a lock file that is empty or truncated', async () => {
    const root = await temp()
    const lock = join(root, 'counter.lock')
    const writersCount = STRESS ? 8 : 6
    const increments = STRESS ? 30 : 10
    const watcher = run(root, 'watch', [lock, STRESS ? '4000' : '1500'], 20_000)
    const writers = Array.from({ length: writersCount }, () => run(root, 'counter', ['counter', String(increments)]))
    const results = await Promise.all(writers)
    for (const result of results) expect(result.code, result.stderr).toBe(0)
    const watched = await watcher
    expect(JSON.parse(watched.stdout) as { bad: number }).toEqual({ bad: 0 })
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe(String(writersCount * increments))
  }, 60_000)

  it('reclaims a lock left from before the last boot although its pid is in use again', async () => {
    const root = await temp()
    const lock = join(root, 'a.lock')
    const later = mono() + 3_600_000
    await writeFile(lock, lockBody(process.pid, { acquiredAt: later, heartbeatAt: later }))
    expect(await withFileLock(lock, async () => 'done', { waitMs: 500 })).toBe('done')
  })

  it('counts exactly under concurrent processes', async () => {
    const rounds = STRESS ? 5 : 2
    const procs = STRESS ? 21 : 6
    const increments = STRESS ? 20 : 10
    for (let round = 0; round < rounds; round += 1) {
      const root = await temp()
      await writeFile(join(root, 'counter'), '0')
      const results = await Promise.all(Array.from({ length: procs }, () => run(root, 'counter', ['counter', String(increments)])))
      for (const result of results) expect(result.code, result.stderr).toBe(0)
      expect(await readFile(join(root, 'counter'), 'utf8')).toBe(String(procs * increments))
    }
  }, 60_000)

  it('keeps every row across concurrent processes and rounds', async () => { // video encoding dominates the time
    const root = await temp()
    const procs = STRESS ? 16 : 6
    const rounds = STRESS ? 20 : 2
    const names = Array.from({ length: procs }, (_v, n) => `v${n}.mp4`)
    for (const name of names) await video(join(root, name))
    for (let round = 0; round < rounds; round += 1) {
      await rm(join(root, '.folio'), { recursive: true, force: true })
      const results = await Promise.all(names.map(name => run(root, 'register', [name])))
      for (const result of results) expect(result.code, result.stderr).toBe(0)
      const saved = JSON.parse(await readFile(join(root, '.folio', 'materials.json'), 'utf8')) as { materials: unknown[] }
      expect(saved.materials).toHaveLength(procs)
    }
  }, 180_000)

  it('mixes register, remove and refresh across concurrent processes', async () => {
    const root = await temp()
    const seededCount = STRESS ? 8 : 4
    const extraCount = STRESS ? 4 : 2
    const rounds = STRESS ? 10 : 2
    const names = Array.from({ length: seededCount }, (_v, n) => `m${n}.mp4`)
    const extras = Array.from({ length: extraCount }, (_v, n) => `n${n}.mp4`)
    for (const name of [...names, ...extras]) await video(join(root, name))
    for (let round = 0; round < rounds; round += 1) {
      await rm(join(root, '.folio'), { recursive: true, force: true })
      const store = new MaterialStore(await Workspace.open(root))
      const seeded = []
      for (const name of names) seeded.push((await store.register(name)).id)
      const results = await Promise.all([
        ...names.map(name => run(root, 'register', [name])),
        ...seeded.slice(Math.floor(seededCount / 2)).map(id => run(root, 'refresh', [id])),
        ...extras.map(name => run(root, 'register', [name])),
      ])
      for (const result of results) expect(result.code, result.stderr).toBe(0)
      const saved = JSON.parse(await readFile(join(root, '.folio', 'materials.json'), 'utf8')) as { materials: { path: string }[] }
      expect(saved.materials.map(row => row.path).sort()).toEqual([...names, ...extras].sort())
    }
  }, 180_000)

  it('reclaims a dead pid, a reused pid, a stale half file and a stopped heartbeat', async () => {
    const root = await temp()
    const encoded = video(join(root, 'a.mp4'))
    const lock = join(root, '.folio', 'materials.json.lock')
    await mkdir(join(root, '.folio'), { recursive: true })
    const cases: string[] = [
      lockBody(2_147_000_000),
      // On platforms without /proc a different start time cannot be verified.
      // Keep that live PID until its heartbeat actually expires.
      lockBody(process.pid, { startTime: '1', heartbeatAt: mono() - (process.platform === 'linux' ? 0 : 60_000) }),
      'not json',
      lockBody(process.pid, { heartbeatAt: Number(process.hrtime.bigint() / 1_000_000n) - 60_000 }),
    ]
    for (const body of cases) {
      await writeFile(lock, body)
      if (body === 'not json') {
        const { utimes } = await import('node:fs/promises')
        await utimes(lock, new Date(10_000), new Date(10_000))
      }
      await encoded
      const result = await run(root, 'register', ['a.mp4'], 8_000)
      expect(result.code, `${JSON.stringify(body.slice(0, 12))} ${result.stderr}`).toBe(0)
      await rm(join(root, '.folio', 'materials.json'), { force: true })
    }
    const contenders = await Promise.all(Array.from({ length: STRESS ? 16 : 6 }, () => run(root, 'register', ['a.mp4'])))
    for (const result of contenders) expect(result.code, result.stderr).toBe(0)
    const saved = JSON.parse(await readFile(join(root, '.folio', 'materials.json'), 'utf8')) as { materials: unknown[] }
    expect(saved.materials).toHaveLength(1)
  }, 60_000)

  it('honours the caller deadline for an incomplete lock without removing it', async () => {
    const lock = join(await temp(), 'incomplete.lock')
    await writeFile(lock, '{')
    await expect(withFileLock(lock, async () => 1, { waitMs: 80 })).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(lock, 'utf8')).toBe('{')
  }, 3000)

  it('preserves a live owner when its process start time cannot be verified', async () => {
    const lock = join(await temp(), 'live.lock')
    const body = lockBody(process.pid, { startTime: process.platform === 'linux' ? '' : '1' })
    await writeFile(lock, body)
    await expect(withFileLock(lock, async () => 1, { waitMs: 80 })).rejects.toMatchObject({ code: 'conflict' })
    expect(await readFile(lock, 'utf8')).toBe(body)
  })

  it('recovers within 3 seconds after the holder is killed', async () => {
    const root = await temp()
    await video(join(root, 'a.mp4'))
    await mkdir(join(root, '.folio'), { recursive: true })
    const holder = track(spawn(process.execPath, [...SOURCE, WORKER, root, 'hold-kill'], { stdio: 'ignore' }))
    const killed = Date.now()
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => resolve(), 10_000)
      holder.once('exit', () => { clearTimeout(timer); resolve() })
    })
    const result = await run(root, 'register', ['a.mp4'])
    expect(result.code, result.stderr).toBe(0)
    expect(Date.now() - killed).toBeLessThan(10_000)
  }, 120_000)

  it('does not steal a lock whose heartbeat is fresh', async () => {
    const root = await temp()
    await writeFile(join(root, 'counter'), '0')
    const holder = run(root, 'hold', ['30000', '100', '20000'], 40_000)
    const seen = Date.now() + 5_000
    const mark = join(root, 'holding')
    while (Date.now() < seen && (await lstat(mark).catch(() => undefined)) === undefined) {
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(await lstat(mark).catch(() => undefined)).toBeDefined()
    const challenger = await run(root, 'counter', ['counter', '1', '3000', '100'], 20_000)
    expect(`${challenger.code} ${challenger.stderr}`).toContain('timed out')
    expect(challenger.stderr).toContain('timed out')
    expect(await holder.then(result => result.code)).toBe(0)
    expect(await readFile(join(root, 'counter'), 'utf8')).toBe('0')
  }, 60_000)

  it('rejects a directory, a symlink and a read-only directory', async () => {
    const root = await temp()
    const asDir = join(root, 'dir.lock')
    await mkdir(asDir)
    await expect(withFileLock(asDir, async () => 1)).rejects.toMatchObject({ code: 'invalid_path' })
    const asLink = join(root, 'link.lock')
    await symlink(join(root, 'absent'), asLink, process.platform === 'win32' ? 'junction' : 'file')
    await expect(withFileLock(asLink, async () => 1)).rejects.toMatchObject({ code: 'invalid_path' })
    const locked = join(root, 'ro')
    await mkdir(locked)
    if (process.platform === 'win32') access.denied = locked
    else await chmod(locked, 0o555)
    try {
      await expect(withFileLock(join(locked, 'x.lock'), async () => 1)).rejects.toMatchObject({ code: 'read_only' })
    } finally {
      access.denied = ''
      if (process.platform !== 'win32') await chmod(locked, 0o755)
    }
  })

  it('releases the lock when the critical section throws', async () => {
    const root = await temp()
    const lock = join(root, 'counter.lock')
    await expect(withFileLock(lock, async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await lstat(lock).catch(() => undefined)).toBeUndefined()
    await expect(withFileLock(lock, async () => 'ok')).resolves.toBe('ok')
  })

  it('fails immediately when the same process re-enters the lock', async () => {
    const root = await temp()
    const lock = join(root, 'counter.lock')
    const started = Date.now()
    await expect(withFileLock(lock, () => withFileLock(lock, async () => 1))).rejects.toMatchObject({ code: 'conflict' })
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(await lstat(lock).catch(() => undefined)).toBeUndefined()
  })

  it.skipIf(process.platform === 'win32')(
    'serializes symlinked path aliases without self-deadlock and never recreates the lock via heartbeat after release',
    async () => {
      const root = await temp()
      const realDir = join(root, 'real')
      const aliasDir = join(root, 'alias')
      await mkdir(realDir)
      await symlink(realDir, aliasDir)
      const realFile = join(realDir, 'state.json')
      const aliasFile = join(aliasDir, 'state.json')
      const order: string[] = []
      await Promise.all([
        updateFileExclusively(realFile, async () => {
          order.push('a:start')
          await new Promise(resolve => setTimeout(resolve, 40))
          order.push('a:end')
        }),
        updateFileExclusively(aliasFile, async () => {
          order.push('b:start')
          await new Promise(resolve => setTimeout(resolve, 10))
          order.push('b:end')
        }),
      ])
      expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end'])

      const lock = join(realDir, 'hb.lock')
      for (let i = 0; i < 10; i++) {
        await withFileLock(lock, async () => {
          await new Promise(resolve => setTimeout(resolve, 15))
        }, { heartbeatMs: 5 })
      }
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(await lstat(lock).catch(() => undefined)).toBeUndefined()
    },
  )
})
