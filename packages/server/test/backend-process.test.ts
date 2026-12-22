import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BackendProcess, spawnPlan } from '../src/agent/backend-process.ts'
import type { BackendExit } from '../src/agent/backend-process.ts'

let cwd: string
const created: BackendProcess[] = []

beforeEach(async () => {
  cwd = await realpath(await mkdtemp(join(tmpdir(), 'wb-proc-')))
})

afterEach(async () => {
  await Promise.all(created.splice(0).map(p => p.stop()))
  await rm(cwd, { recursive: true, force: true })
})

/** A backend made of an inline Node script. */
function script(code: string, extra: { stopGraceMs?: number; killGraceMs?: number; logLimit?: number; env?: Record<string, string> } = {}): BackendProcess {
  const p = new BackendProcess({ command: process.execPath, args: ['-e', code], cwd, stopGraceMs: 800, killGraceMs: 800, ...extra })
  created.push(p)
  return p
}

const nextExit = (p: BackendProcess): Promise<BackendExit> => new Promise(resolve => p.once('exit', resolve))
const waitForLog = (p: BackendProcess, text: string): Promise<void> =>
  new Promise(resolve => {
    if (p.logs().some(l => l.includes(text))) return resolve()
    p.on('log', line => line.includes(text) && resolve())
  })

const EXIT_ON_EOF = `process.stdin.resume(); process.stdin.on('end', () => process.exit(0))`

describe('spawnPlan', () => {
  it('leaves an ordinary program untouched', () => {
    expect(spawnPlan('/usr/bin/node', ['script.js'], { platform: 'linux' })).toEqual({ command: '/usr/bin/node', args: ['script.js'] })
    expect(spawnPlan('C:\\Program Files\\nodejs\\node.exe', ['script.js'], { platform: 'win32' })).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['script.js'],
    })
  })

  it('runs a Windows batch file through cmd.exe with quoted arguments', () => {
    expect(spawnPlan('C:\\Program Files\\npm\\agent.cmd', ['--profile', 'folio'], { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe' })).toEqual({
      command: 'C:\\Windows\\System32\\cmd.exe',
      args: ['/d', '/s', '/c', '""C:\\Program Files\\npm\\agent.cmd" "--profile" "folio""'],
      windowsVerbatimArguments: true,
    })
  })

  it('refuses batch arguments cmd.exe would interpret', () => {
    expect(() => spawnPlan('C:\\npm\\agent.cmd', ['a&b'], { platform: 'win32' })).toThrow(/batch file/)
    expect(() => spawnPlan('C:\\100%\\agent.cmd', [], { platform: 'win32' })).toThrow(/batch file/)
  })
})

describe('BackendProcess', () => {
  it('starts without a shell, in the given cwd and env, and hands out the stdio streams', async () => {
    const p = script(`process.stdout.write(JSON.stringify({ cwd: process.cwd(), marker: process.env.FOLIO_MARKER, argv: process.argv.slice(1) }) + '\\n'); ${EXIT_ON_EOF}`)
    const q = new BackendProcess({ command: process.execPath, args: ['-e', `process.stdout.write(JSON.stringify({ cwd: process.cwd(), marker: process.env.FOLIO_MARKER }) + '\\n'); ${EXIT_ON_EOF}`, '; touch /tmp/wb-injected'], cwd, env: { FOLIO_MARKER: 'hello' } })
    created.push(q)
    void p
    const handle = await q.start()
    expect(handle.pid).toBeGreaterThan(0)
    expect(q.running).toBe(true)
    const line = await new Promise<string>(resolve => handle.stdout.once('data', d => resolve(String(d))))
    expect(JSON.parse(line)).toEqual({ cwd, marker: 'hello' })
    await q.stop()
  })

  it('captures stderr line by line, including a final line without newline', async () => {
    const p = script(`process.stderr.write('first\\nsec'); setTimeout(() => { process.stderr.write('ond\\nlast'); process.exit(0) }, 50)`)
    const exited = nextExit(p)
    await p.start()
    const exit = await exited
    expect(exit).toEqual({ code: 0, signal: null, requested: false })
    expect(p.logs()).toEqual(['first', 'second', 'last'])
  })

  it('keeps only the most recent lines', async () => {
    const p = script(`for (let i = 1; i <= 20; i++) process.stderr.write('line ' + i + '\\n'); process.exit(0)`, { logLimit: 5 })
    const exited = nextExit(p)
    await p.start()
    await exited
    expect(p.logs()).toEqual(['line 16', 'line 17', 'line 18', 'line 19', 'line 20'])
    expect(p.logs(2)).toEqual(['line 19', 'line 20'])
  })

  it('emits log events as lines arrive', async () => {
    const p = script(`process.stderr.write('hello\\n'); ${EXIT_ON_EOF}`)
    const seen: string[] = []
    p.on('log', l => seen.push(l))
    await p.start()
    await waitForLog(p, 'hello')
    expect(seen).toEqual(['hello'])
  })

  it('stop() closes stdin and the backend exits by itself (exit on stdin EOF)', async () => {
    const p = script(EXIT_ON_EOF)
    await p.start()
    const started = Date.now()
    const exit = await p.stop()
    expect(exit).toMatchObject({ code: 0, signal: null, requested: true })
    expect(Date.now() - started).toBeLessThan(700) // well inside the grace period: no signal was needed
    expect(p.running).toBe(false)
    expect(p.pid).toBeUndefined()
  })

  it('escalates to SIGTERM when the backend ignores stdin EOF', async () => {
    const p = script(`process.stdin.resume(); setInterval(() => {}, 1000)`, { stopGraceMs: 200 })
    await p.start()
    const exit = await p.stop()
    expect(exit).toMatchObject({ signal: 'SIGTERM', requested: true })
    expect(p.logs().join('\n')).toContain('sending SIGTERM')
  })

  it('escalates to SIGKILL when the backend also ignores SIGTERM', async () => {
    const p = script(`process.on('SIGTERM', () => {}); process.stdin.resume(); setInterval(() => {}, 1000); process.stderr.write('ready\\n')`, { stopGraceMs: 150, killGraceMs: 150 })
    await p.start()
    await waitForLog(p, 'ready')
    const exit = await p.stop()
    // On Windows SIGTERM forcibly terminates the child before escalation.
    expect(exit).toMatchObject({ signal: process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL', requested: true })
  })

  it('reports an unexpected exit as not requested', async () => {
    const p = script(`process.stderr.write('boom\\n'); process.exit(3)`)
    const exited = nextExit(p)
    await p.start()
    expect(await exited).toEqual({ code: 3, signal: null, requested: false })
    expect(p.logs()).toEqual(['boom'])
    expect(p.running).toBe(false)
  })

  it('rejects when the command does not exist', async () => {
    const p = new BackendProcess({ command: join(cwd, 'no-such-binary'), args: [], cwd })
    await expect(p.start()).rejects.toMatchObject({ code: 'ENOENT' })
    expect(p.running).toBe(false)
    expect(await p.stop()).toBeUndefined()
  })

  it('refuses to start twice but can start again after stop, keeping its logs', async () => {
    const p = script(`process.stderr.write('up\\n'); ${EXIT_ON_EOF}`)
    await p.start()
    await expect(p.start()).rejects.toThrow(/already running/)
    await waitForLog(p, 'up')
    await p.stop()
    await p.start()
    await vi.waitFor(() => expect(p.logs().filter(l => l === 'up')).toHaveLength(2))
    expect(p.running).toBe(true)
    expect((await p.stop())?.requested).toBe(true)
  })

  it('survives writes to a dead backend (EPIPE) without crashing the process', async () => {
    const p = script(`process.exit(0)`)
    const exited = nextExit(p)
    const handle = await p.start()
    await exited
    handle.stdin.write('into the void\n')
    await new Promise(r => setTimeout(r, 50))
    expect(p.running).toBe(false)
  })

  it('stop() on a process that never started is a no-op', async () => {
    const p = script(EXIT_ON_EOF)
    expect(await p.stop()).toBeUndefined()
  })
})
