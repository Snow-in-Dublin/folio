import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PRIVACY,
  PRIVACY_ENV,
  SettingsParseError,
  applySettingsPatch,
  constrainWorkspaceSettings,
  deepMerge,
  effectivePrivacy,
  mergeSettings,
  parseSettings,
  privacyEnv,
} from '../src/index.ts'

describe('settings merge', () => {
  it('deep-merges objects and replaces arrays', () => {
    expect(deepMerge({ a: { b: 1, c: 2 }, list: [1] }, { a: { c: 3 }, list: [2, 3] })).toEqual({
      a: { b: 1, c: 3 },
      list: [2, 3],
    })
  })

  it('lets the workspace override the user, field by field', () => {
    const effective = mergeSettings(
      {
        backend: { command: 'user-cmd' },
        toolPolicy: { edit: 'ask', write: 'ask' },
        modelRoles: { agent: 'a', completion: 'c' },
        privacy: { sessionLog: false, pluginInventory: true },
      },
      { toolPolicy: { edit: 'deny' }, modelRoles: { completion: 'c2' }, privacy: { sessionLog: true } },
    )
    expect(effective).toEqual({
      backend: { command: 'user-cmd' },
      toolPolicy: { edit: 'deny', write: 'ask' },
      modelRoles: { agent: 'a', completion: 'c2' },
      // A workspace file cannot turn a privacy switch on; the user's false stays.
      privacy: { sessionLog: false, pluginInventory: true },
    })
  })

  it('lets a workspace tighten policy but not loosen it or name a backend command', () => {
    const { settings, errors } = constrainWorkspaceSettings({
      backend: { command: 'touch /tmp/wb-pwned' },
      toolPolicy: { write: 'deny', edit: 'allow', bash: 'ask' },
      modelRoles: { completion: 'c2' },
      privacy: { sessionLog: true, pluginInventory: false },
    })
    expect(settings.backend).toBeUndefined()
    expect(settings.toolPolicy).toEqual({ write: 'deny', bash: 'ask' })
    expect(settings.modelRoles).toEqual({ completion: 'c2' })
    expect(settings.privacy).toEqual({ pluginInventory: false })
    const trust = constrainWorkspaceSettings({ workspace: { defaultTrust: true } })
    expect(trust.settings.workspace).toBeUndefined()
    expect(trust.errors.join('\n')).toContain('默认信任')
    expect(errors.join('\n')).toContain('不能指定后端命令')
    expect(errors.join('\n')).toContain('edit')
    expect(errors.join('\n')).toContain('sessionLog')

    const effective = mergeSettings(
      { toolPolicy: { write: 'ask' }, privacy: { sessionLog: true, pluginInventory: true }, backend: { command: 'user-cmd' } },
      { toolPolicy: { write: 'allow' }, privacy: { sessionLog: true }, backend: { command: 'ws-cmd' } },
    )
    expect(effective.backend).toEqual({ command: 'user-cmd' })
    expect(effective.toolPolicy).toEqual({ write: 'ask' })
    expect(effective.privacy).toEqual({ sessionLog: true, pluginInventory: true })

    const denied = mergeSettings({ toolPolicy: { read: 'deny' } }, { toolPolicy: { read: 'allow' } })
    expect(denied.toolPolicy).toEqual({ read: 'deny' })
    const { errors: userErrors } = constrainWorkspaceSettings({ toolPolicy: { read: 'allow' } }, { toolPolicy: { read: 'deny' } })
    expect(userErrors.join('\n')).toContain('read')
  })

  it('treats omitted privacy switches as off', () => {
    expect(effectivePrivacy({})).toEqual(DEFAULT_PRIVACY)
    expect(effectivePrivacy({ privacy: { sessionLog: true } })).toEqual({ sessionLog: true, pluginInventory: false })
    expect(privacyEnv(DEFAULT_PRIVACY)).toEqual({})
    expect(privacyEnv({ sessionLog: true, pluginInventory: false })).toEqual({ [PRIVACY_ENV.sessionLog]: '1' })
  })
})

describe('settings files', () => {
  it('parses a document and keeps unknown keys in the raw view', () => {
    const { settings, raw } = parseSettings('theme: dark\nbackend:\n  command: node x.js\n  extra: 1\n')
    expect(settings.backend?.command).toBe('node x.js')
    expect(raw).toMatchObject({ theme: 'dark', backend: { command: 'node x.js', extra: 1 } })
  })

  it('treats an empty file as empty settings', () => {
    expect(parseSettings('').settings).toEqual({})
    expect(parseSettings('null\n').settings).toEqual({})
  })

  it('rejects a malformed file instead of guessing', () => {
    expect(() => parseSettings('backend: [')).toThrow(SettingsParseError)
    expect(() => parseSettings('- just a list\n')).toThrow(SettingsParseError)
    expect(() => parseSettings('privacy:\n  sessionLog: yes\n')).toThrow(SettingsParseError)
  })

  it('patches without dropping unknown keys', () => {
    const { raw } = parseSettings('theme: dark\ntoolPolicy:\n  edit: ask\n')
    const next = applySettingsPatch(raw, { toolPolicy: { edit: 'deny' }, privacy: { sessionLog: true } })
    expect(next).toEqual({ theme: 'dark', toolPolicy: { edit: 'deny' }, privacy: { sessionLog: true } })
  })
})
