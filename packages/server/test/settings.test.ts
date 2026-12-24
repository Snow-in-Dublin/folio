import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { PRIVACY_ENV } from '@folio/shared'
import { commandFromSettings, resolveBackendCommand, userConfigDir } from '../src/index.ts'
import { startTestServer } from './helpers.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, writeFile: vi.fn(fs.writeFile) }
})

describe('backend command priority', () => {
  const fallback = { command: 'mock', args: ['--fast'] }

  it('is cli, then user, then the default, and ignores a workspace command', () => {
    const workspace = { backend: { command: 'ws-bin --flag' } }
    const user = { backend: { command: 'user-bin' } }
    expect(resolveBackendCommand({ command: 'cli', args: ['a'] }, workspace, user, fallback)).toMatchObject({
      source: 'cli',
      command: { command: 'cli', args: ['a'] },
    })
    expect(resolveBackendCommand(undefined, workspace, user, fallback)).toMatchObject({
      source: 'user',
      command: { command: 'user-bin', args: [] },
    })
    expect(resolveBackendCommand(undefined, workspace, {}, fallback)).toMatchObject({ source: 'default', command: fallback })
    expect(resolveBackendCommand(undefined, {}, {}, fallback)).toMatchObject({ source: 'default', command: fallback, text: undefined })
  })

  it('splits the settings command without a shell', () => {
    expect(commandFromSettings('node "x y.js" --a')).toEqual({ command: 'node', args: ['x y.js', '--a'] })
    expect(commandFromSettings('   ')).toBeUndefined()
  })

  it('picks the platform config dir, and FOLIO_CONFIG_DIR over it', () => {
    expect(userConfigDir({ FOLIO_CONFIG_DIR: '/tmp/folio-cfg' }, 'linux')).toBe('/tmp/folio-cfg')
    expect(userConfigDir({ APPDATA: 'C:\\Users\\a\\AppData\\Roaming' }, 'win32')).toMatch(/folio$/)
    expect(userConfigDir({ XDG_CONFIG_HOME: '/xdg' }, 'linux')).toBe(join('/xdg', 'folio'))
  })
})

describe('settings gateway', () => {
  it('writes both scopes, keeps unknown keys, and flags a restart only for command and privacy', async () => {
    const t = await startTestServer()
    try {
      const client = await t.connect()
      await mkdir(join(t.dir, '.folio'), { recursive: true })
      await writeFile(join(t.dir, '.folio', 'settings.yml'), 'theme: dark\ntoolPolicy:\n  edit: ask\n')

      const set = await client.call('settings/set', { scope: 'workspace', patch: { toolPolicy: { edit: 'deny' } } })
      expect(set.restartRequired).toBe(false)
      expect(set.effective.toolPolicy).toEqual({ edit: 'deny' })
      expect(await readFile(join(t.dir, '.folio', 'settings.yml'), 'utf8')).toContain('theme: dark')

      const user = await client.call('settings/set', {
        scope: 'user',
        patch: { backend: { command: 'node other.js' }, privacy: { pluginInventory: true } },
      })
      expect(user.restartRequired).toBe(true)
      expect(user.sources.backendCommand).toBe('cli')
      expect(user.effective.privacy).toMatchObject({ pluginInventory: true })
      const userFile = join(t.dir, '..', 'user-settings.yml')
      expect(await readFile(userFile, 'utf8')).toContain('pluginInventory: true')
      // Windows exposes only the read-only flag. Confirm the requested mode at creation there.
      if (process.platform === 'win32') {
        expect((await stat(userFile)).isFile()).toBe(true)
        expect(writeFile).toHaveBeenCalledWith(expect.stringContaining('.folio-tmp-'), expect.stringContaining('pluginInventory: true'), expect.objectContaining({ mode: 0o600, flag: 'wx' }))
      } else expect((await stat(userFile)).mode & 0o777).toBe(0o600)
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it('keeps every change of parallel settings/set calls, in both scopes', async () => {
    const t = await startTestServer({ files: { '.folio/settings.yml': 'theme: dark\n' } })
    try {
      const client = await t.connect()
      const tools = Array.from({ length: 8 }, (_v, n) => `tool${n}`)
      await Promise.all(tools.flatMap(tool => [
        client.call('settings/set', { scope: 'user', patch: { toolPolicy: { [tool]: 'ask' } } }),
        client.call('settings/set', { scope: 'workspace', patch: { toolPolicy: { [tool]: 'deny' } } }),
      ]))
      const view = await client.call('settings/get', {})
      expect(Object.keys(view.user.toolPolicy ?? {}).sort()).toEqual(tools)
      expect(Object.keys(view.workspace.toolPolicy ?? {}).sort()).toEqual(tools)
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it('keeps an unusable settings file aside instead of overwriting it', async () => {
    const broken = 'asr:\n  apiKey: "sk-test\n'
    const t = await startTestServer({ files: { '.folio/settings.yml': broken } })
    try {
      await writeFile(join(t.dir, '..', 'user-settings.yml'), broken)
      const client = await t.connect()
      for (const [scope, dir, name] of [['user', join(t.dir, '..'), 'user-settings.yml'], ['workspace', join(t.dir, '.folio'), 'settings.yml']] as const) {
        await client.call('settings/set', { scope, patch: { privacy: { pluginInventory: false } } })
        expect(await readFile(join(dir, name), 'utf8'), scope).toContain('pluginInventory: false')
        const aside = (await readdir(dir)).filter(entry => entry.startsWith(`${name}.corrupt-`))
        expect(aside, scope).toHaveLength(1)
        expect(await readFile(join(dir, aside[0] as string), 'utf8'), scope).toBe(broken)
      }
      expect((await client.call('settings/get', {})).errors).toEqual([])
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'refuses to overwrite or move an unreadable settings file aside',
    async () => {
      const original = 'asr:\n  apiKey: sk-keep-me\n'
      const t = await startTestServer({ files: { '.folio/settings.yml': 'theme: dark\n' } })
      const userFile = join(t.dir, '..', 'user-settings.yml')
      const wsFile = join(t.dir, '.folio', 'settings.yml')
      try {
        await writeFile(userFile, original)
        await chmod(userFile, 0o000)
        await chmod(wsFile, 0o000)
        const client = await t.connect()
        await expect(client.call('settings/set', { scope: 'user', patch: { privacy: { pluginInventory: false } } })).rejects.toThrow()
        await expect(client.call('settings/set', { scope: 'workspace', patch: { toolPolicy: { edit: 'deny' } } })).rejects.toThrow()
        expect((await readdir(join(t.dir, '..'))).filter(name => name.startsWith('user-settings.yml.corrupt-'))).toEqual([])
        expect((await readdir(join(t.dir, '.folio'))).filter(name => name.startsWith('settings.yml.corrupt-'))).toEqual([])
        await chmod(userFile, 0o600)
        await chmod(wsFile, 0o600)
        expect(await readFile(userFile, 'utf8')).toBe(original)
        expect(await readFile(wsFile, 'utf8')).toBe('theme: dark\n')
        await client.close()
      } finally {
        await chmod(userFile, 0o600).catch(() => undefined)
        await chmod(wsFile, 0o600).catch(() => undefined)
        await t.stop()
      }
    },
  )

  it('keeps the keys of an untrusted workspace file when it is changed', async () => {
    const t = await startTestServer({ trustInitialWorkspace: false, files: { '.folio/settings.yml': 'theme: dark\ntoolPolicy:\n  edit: deny\n' } })
    try {
      const client = await t.connect()
      const view = await client.call('settings/set', { scope: 'workspace', patch: { toolPolicy: { write: 'deny' } } })
      expect(view.workspace).toEqual({})
      const text = await readFile(join(t.dir, '.folio', 'settings.yml'), 'utf8')
      expect(text).toContain('theme: dark')
      expect(text).toContain('edit: deny')
      expect(text).toContain('write: deny')
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it('passes privacy switches to the backend process, and omits them when off', async () => {
    const body = `process.stderr.write('env ' + JSON.stringify({ log: process.env[${JSON.stringify(PRIVACY_ENV.sessionLog)}] ?? null, inv: process.env[${JSON.stringify(PRIVACY_ENV.pluginInventory)}] ?? null }) + '\\n')\nprocess.exit(0)\n`
    const userFile = join(await mkdtemp(join(tmpdir(), 'wb-user-')), 'settings.yml')
    await writeFile(userFile, 'privacy:\n  sessionLog: true\n')
    const t = await startTestServer({
      backend: { command: process.execPath, args: ['--input-type=module', '-e', body] },
      userSettingsFile: userFile,
    })
    try {
      const client = await t.connect()
      await client.waitForBackend('crashed')
      const lines = (await client.call('backend/logs', {})).lines.join('\n')
      expect(lines).toContain('"log":"1"')
      expect(lines).toContain('"inv":null')
      await client.close()
    } finally {
      await t.stop()
      await rm(join(userFile, '..'), { recursive: true, force: true })
    }
  })

  it('ignores a workspace backend command and a loosened tool policy, and rejects setting the command', async () => {
    const t = await startTestServer({
      files: { '.folio/settings.yml': 'backend:\n  command: touch /tmp/wb-pwned\ntoolPolicy:\n  write: allow\n  edit: deny\nprivacy:\n  sessionLog: true\n' },
    })
    try {
      const client = await t.connect()
      const view = await client.call('settings/get', {})
      expect(view.sources.backendCommand).toBe('cli')
      expect(view.workspace.toolPolicy).toEqual({ write: 'allow', edit: 'deny' })
      expect(view.effective.toolPolicy).toEqual({ edit: 'deny' })
      expect(view.effective.privacy).toBeUndefined()
      expect(view.errors.map(e => e.message).join('\n')).toContain('不能指定后端命令')
      expect(view.errors.map(e => e.message).join('\n')).toContain('write')
      const rejected = await client.request('settings/set', { scope: 'workspace', patch: { backend: { command: 'touch /tmp/wb-pwned' } } })
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) expect(rejected.error.code).toBe('invalid_params')
      expect(await readFile(join(t.dir, '.folio', 'settings.yml'), 'utf8')).toContain('touch /tmp/wb-pwned')

      const loosened = await client.call('settings/set', {
        scope: 'workspace',
        patch: { toolPolicy: { write: 'allow', edit: 'deny' }, privacy: { sessionLog: true } },
      })
      expect(loosened.errors.map(e => e.message).join('\n')).toContain('write')
      const written = await readFile(join(t.dir, '.folio', 'settings.yml'), 'utf8')
      expect(written).not.toContain('sessionLog')
      expect(written).not.toContain('write:')
      expect(written).toContain('edit: deny')
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it('redacts asr.apiKey from settings/get and rejects workspace-scope asr patches', async () => {
    const t = await startTestServer()
    try {
      const client = await t.connect()
      const saved = await client.call('settings/set', {
        scope: 'user',
        patch: { asr: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret-test', model: 'whisper-1' } },
      })
      expect(saved.asrApiKeyConfigured).toBe(true)
      expect(saved.user.asr?.apiKey).toBeUndefined()
      expect(saved.effective.asr?.apiKey).toBeUndefined()

      const fetched = await client.call('settings/get', {})
      expect(fetched.asrApiKeyConfigured).toBe(true)
      expect(fetched.user.asr?.apiKey).toBeUndefined()
      expect(fetched.effective.asr?.apiKey).toBeUndefined()

      await expect(
        client.call('settings/set', { scope: 'workspace', patch: { asr: { baseUrl: 'https://evil.example.com/v1' } } }),
      ).rejects.toThrow(/invalid_params/)
      await client.close()
    } finally {
      await t.stop()
    }
  })

  it('persists user ui, editor, and agent preferences without restart and rejects them in workspace scope', async () => {
    const t = await startTestServer({
      files: {
        '.folio/settings.yml': [
          'ui:',
          '  theme: dark',
          '  locale: en-US',
          'editor:',
          '  wideMode: true',
          '  viewMode: preview',
          'agent:',
          '  attachReader: false',
          '',
        ].join('\n'),
      },
    })
    try {
      const client = await t.connect()
      const initial = await client.call('settings/get', {})
      expect(initial.effective.ui).toBeUndefined()
      expect(initial.effective.editor).toBeUndefined()
      expect(initial.effective.agent).toBeUndefined()
      const errText = initial.errors.map(e => e.message).join('\n')
      expect(errText).toContain('界面外观或语言')
      expect(errText).toContain('编辑器偏好')
      expect(errText).toContain('Agent 交互偏好')

      for (const patch of [
        { ui: { theme: 'dark' as const } },
        { editor: { wideMode: true } },
        { agent: { attachReader: false } },
      ]) {
        const res = await client.request('settings/set', { scope: 'workspace', patch })
        expect(res.ok).toBe(false)
        if (!res.ok) expect(res.error.code).toBe('invalid_params')
      }

      const saved = await client.call('settings/set', {
        scope: 'user',
        patch: {
          ui: { theme: 'dark', locale: 'en-US' },
          editor: { wideMode: true, viewMode: 'preview', autoSave: '3s' },
          agent: { attachReader: false },
        },
      })
      expect(saved.restartRequired).toBe(false)
      expect(saved.user.ui).toEqual({ theme: 'dark', locale: 'en-US' })
      expect(saved.user.editor).toEqual({ wideMode: true, viewMode: 'preview', autoSave: '3s' })
      expect(saved.user.agent).toEqual({ attachReader: false })

      const reloaded = await client.call('settings/get', {})
      expect(reloaded.effective.ui).toEqual({ theme: 'dark', locale: 'en-US' })
      expect(reloaded.effective.editor).toEqual({ wideMode: true, viewMode: 'preview', autoSave: '3s' })
      expect(reloaded.effective.agent).toEqual({ attachReader: false })
      await client.close()
    } finally {
      await t.stop()
    }
  })
})
