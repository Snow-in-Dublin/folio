import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const scripts = join(import.meta.dirname, '..', '..', '..', 'scripts')
const devArgs = (await import(pathToFileURL(join(scripts, 'dev-args.mjs')).href)) as {
  parseDevArgs(argv: string[]): { backendName: string | undefined; serverArgs: string[] }
}

describe('dev argument parsing', () => {
  it('keeps --port when --backend is absent, including after pnpm strips a separator', () => {
    expect(devArgs.parseDevArgs(['--port', '9000'])).toEqual({ backendName: undefined, serverArgs: ['--port', '9000'] })
    expect(devArgs.parseDevArgs(['--', '--port', '9000']).serverArgs).toEqual(['--port', '9000'])
  })

  it('removes only the --backend pair', () => {
    expect(devArgs.parseDevArgs(['--port', '9000', '--backend', 'codex', '--create-workspace'])).toEqual({
      backendName: 'codex',
      serverArgs: ['--port', '9000', '--create-workspace'],
    })
  })
})
