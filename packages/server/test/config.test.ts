import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { ConfigError, DEFAULT_PORT, LISTEN_HOST, parseCli, splitCommandLine } from '../src/app/config.ts'

describe('splitCommandLine', () => {
  it.each([
    ['node server.js', ['node', 'server.js']],
    ['  a   b  ', ['a', 'b']],
    ['agent folio', ['agent', 'folio']],
    ['"C:\\Program Files\\node\\node.exe" run.js', ['C:\\Program Files\\node\\node.exe', 'run.js']],
    ["cmd 'single quoted arg' --flag", ['cmd', 'single quoted arg', '--flag']],
    ['cmd "say \\"hi\\""', ['cmd', 'say "hi"']],
    ['cmd a\\ b', ['cmd', 'a b']],
    ['cmd "" x', ['cmd', '', 'x']],
    ['cmd --opt="a b"', ['cmd', '--opt=a b']],
    ['', []],
  ])('%j', (input, expected) => {
    expect(splitCommandLine(input)).toEqual(expected)
  })

  it('does not interpret shell syntax', () => {
    expect(splitCommandLine('node x.js; rm -rf / && $(whoami) `id` | cat > /dev/null')).toEqual(['node', 'x.js;', 'rm', '-rf', '/', '&&', '$(whoami)', '`id`', '|', 'cat', '>', '/dev/null'])
  })

  it('rejects an unterminated quote', () => {
    expect(() => splitCommandLine('cmd "oops')).toThrow(/unterminated/)
  })
})

describe('parseCli', () => {
  it('allows unbound launch modes when no workspace is provided (S3)', () => {
    expect(parseCli([], {}).config).toEqual({ port: DEFAULT_PORT, launchMode: 'resume' })
    expect(parseCli(['--launch-mode', 'home'], {}).config).toEqual({ port: DEFAULT_PORT, launchMode: 'home' })
  })

  it('applies defaults: absolute workspace and default port', () => {
    const { config } = parseCli(['--workspace', 'notes'], {}, '/home/me')
    expect(config).toEqual({ workspaceRoot: resolve('/home/me/notes'), port: DEFAULT_PORT, launchMode: 'explicit' })
    expect(DEFAULT_PORT).toBe(18787)
    expect(LISTEN_HOST).toBe('127.0.0.1')
  })

  it('reads flags, short flags and environment variables, flags first', () => {
    const fromFlags = parseCli(['-w', '/ws', '-p', '0', '--create-workspace', '--backend-command', 'agent folio'], {}).config
    expect(fromFlags).toEqual({ workspaceRoot: resolve('/ws'), port: 0, createWorkspace: true, launchMode: 'explicit', backend: { command: 'agent', args: ['folio'] } })
    const fromEnv = parseCli([], { FOLIO_WORKSPACE: '/env-ws', FOLIO_PORT: '9000', FOLIO_BACKEND_COMMAND: 'node x.js' }).config
    expect(fromEnv).toEqual({ workspaceRoot: resolve('/env-ws'), port: 9000, launchMode: 'explicit', backend: { command: 'node', args: ['x.js'] } })
    const both = parseCli(['-w', '/flag', '-p', '1234'], { FOLIO_WORKSPACE: '/env', FOLIO_PORT: '9000' }).config
    expect(both).toMatchObject({ workspaceRoot: resolve('/flag'), port: 1234 })
    expect(isAbsolute(parseCli(['-w', '.'], {}).config?.workspaceRoot ?? '')).toBe(true)
    expect(parseCli(['-w', 'x'], {}, '/base').config?.workspaceRoot).toBe(resolve('/base', 'x'))
  })

  it('has no way to change the bind address or set the token', () => {
    expect(() => parseCli(['-w', 'x', '--host', '0.0.0.0'], {})).toThrow(ConfigError)
    expect(() => parseCli(['-w', 'x', '--token', 'abc'], {})).toThrow(ConfigError)
    expect(parseCli(['-w', 'x'], { FOLIO_TOKEN: 'abc', FOLIO_HOST: '0.0.0.0' }).config).not.toHaveProperty('token')
  })

  it('validates the port and the backend command', () => {
    for (const port of ['-1', '65536', 'abc', '1.5', '', '0x10', '1e3', ' 80']) expect(() => parseCli(['-w', 'x', `--port=${port}`], {}), port).toThrow(/invalid port/)
    expect(() => parseCli(['-w', 'x', '--backend-command', 'cmd "oops'], {})).toThrow(/invalid backend command/)
    expect(() => parseCli(['-w', 'x', '--bogus'], {})).toThrow(ConfigError)
  })

  it('--help short-circuits', () => {
    expect(parseCli(['--help'], {})).toEqual({ help: true })
    expect(parseCli(['-h'], {}).help).toBe(true)
  })
})

describe('bin port conflict handling', () => {
  it('exits non-zero with a clear port conflict message instead of falling back to port 0', async () => {
    const blocker = createServer()
    await new Promise<void>((resolveListen, rejectListen) => {
      blocker.once('error', rejectListen)
      blocker.listen(0, LISTEN_HOST, () => resolveListen())
    })
    const addr = blocker.address()
    if (addr === null || typeof addr === 'string') throw new Error('expected TCP address')
    const occupiedPort = addr.port
    const binPath = fileURLToPath(new URL('../src/bin.ts', import.meta.url))
    try {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun, rejectRun) => {
        const child = spawn(
          process.execPath,
          ['--conditions=@folio/source', binPath, '--launch-mode', 'home', '--port', String(occupiedPort)],
          { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } },
        )
        let stdout = ''
        let stderr = ''
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.once('error', rejectRun)
        child.once('exit', code => resolveRun({ code, stdout, stderr }))
      })
      expect(result.code).toBe(1)
      expect(result.stdout).not.toContain('url:')
      expect(result.stderr).toContain(`port ${occupiedPort} is already in use`)
      expect(result.stderr).toContain('--port')
    } finally {
      await new Promise<void>(resolveClose => blocker.close(() => resolveClose()))
    }
  })
})
