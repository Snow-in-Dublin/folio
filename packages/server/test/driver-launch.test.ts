import { mkdir, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AgentDriverRegistry } from '../src/agent/agent-driver.ts'
import type { AgentDriverContext } from '../src/agent/agent-driver.ts'
import { envAllowlistForDriver } from '../src/agent/backend-process.ts'
import { DriverLauncher } from '../src/agent/driver-launch.ts'
import type { DriverLauncherOptions } from '../src/agent/driver-launch.ts'
import { SettingsStore } from '../src/settings/settings-store.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { realTempDir } from './fs-fixtures.ts'

const SUPPORTED = { supported: true, backend: 'bwrap' as const, active: false, verified: false }

describe('DriverLauncher', () => {
  let base: string
  let root: string
  let workspace: Workspace
  let contexts: AgentDriverContext[]
  let drivers: AgentDriverRegistry

  beforeEach(async () => {
    base = await realTempDir('folio-launch-')
    root = path.join(base, 'ws')
    await mkdir(root)
    workspace = await Workspace.open(root)
    contexts = []
    drivers = new AgentDriverRegistry()
    for (const id of ['codex', 'agy']) {
      drivers.register({
        id,
        label: id,
        description: id,
        supportedProtocols: [2],
        resolveLaunch: context => {
          contexts.push(context)
          return { driverId: id, command: '/opt/driver', args: ['--run'], env: { ...context.env, FROM_DRIVER: '1' }, envAllowlist: envAllowlistForDriver(id), preferredProtocol: 2 }
        },
      })
    }
  })
  afterEach(async () => {
    workspace.close()
    await rm(base, { recursive: true, force: true })
  })

  function launcher(options: { cli?: { command: string; args: string[] } } & Partial<DriverLauncherOptions> = {}) {
    const { cli, ...rest } = options
    const settings = new SettingsStore({
      workspace,
      userFile: path.join(base, 'settings.yml'),
      ...(cli === undefined ? {} : { cli }),
      ...(rest.driverId === undefined ? {} : { cliDriver: rest.driverId }),
      fallback: { command: 'codex', args: [] },
    })
    const applied: unknown[] = []
    const effective: unknown[] = []
    const instance = new DriverLauncher({
      settings: { launch: () => settings.launch(), view: () => settings.view(), noteApplied: value => applied.push(value) },
      drivers,
      stateDir: path.join(base, 'state'),
      workspaceRoot: () => root,
      onEffectiveSettings: value => effective.push(value),
      ...rest,
    })
    return { instance, applied, effective }
  }

  it('starts an explicit command as given, without asking a driver', async () => {
    const { instance, applied, effective } = launcher({ cli: { command: 'my-agent', args: ['a'] }, env: { X: '1' } })
    const spec = { driverId: 'custom', command: 'my-agent', args: ['a'], env: { X: '1' }, preferredProtocol: 2, strictV2: true }
    expect(await instance.resolveBackend()).toEqual({ ...spec, cwd: root })
    expect(applied).toHaveLength(1)
    expect(await instance.resolveTask()).toEqual({ driverId: 'custom', launch: spec })
    expect(applied).toHaveLength(1)
    expect(effective).toHaveLength(2)
    expect(contexts).toEqual([])
  })

  it('limits the environment of an explicit command that speaks for a known driver', async () => {
    const { instance } = launcher({ cli: { command: 'my-codex', args: [] }, driverId: 'codex' })
    expect((await instance.resolveBackend()).envAllowlist).toEqual(envAllowlistForDriver('codex'))
    expect((await instance.resolveTask()).launch.envAllowlist).toEqual(envAllowlistForDriver('codex'))
  })

  it('asks the selected driver, and marks task launches as such', async () => {
    const { instance } = launcher({ driverId: 'agy', env: { X: '1' } })
    const backend = await instance.resolveBackend()
    expect(backend).toMatchObject({ driverId: 'agy', command: '/opt/driver', args: ['--run'], env: { X: '1', FROM_DRIVER: '1' }, cwd: root, strictV2: true })
    await instance.resolveTask()
    const shared = { cwd: root, env: { X: '1' }, bridgeStateDir: path.join(base, 'state', 'agy-bridge-state') }
    expect(contexts).toEqual([{ ...shared, preferredProtocol: 2 }, { ...shared, purpose: 'task' }])
  })

  it('reports an unsupported sandbox as inactive and leaves the command alone', async () => {
    const { instance } = launcher({ driverId: 'codex' })
    await instance.resolveBackend()
    expect(instance.isolation).toBeUndefined()
    instance.setIsolation({ supported: false, backend: 'none', active: true })
    expect((await instance.resolveBackend()).command).toBe('/opt/driver')
    expect(instance.isolation).toEqual({ supported: false, backend: 'none', active: false })
  })

  it.skipIf(process.platform === 'win32')('wraps production drivers in the sandbox, but not custom commands or background tasks', async () => {
    const { instance } = launcher({ driverId: 'agy' })
    instance.setIsolation(SUPPORTED)
    const wrapped = await instance.resolveBackend()
    expect(wrapped.command).toBe('/usr/bin/bwrap')
    const args = wrapped.args.join(' ')
    expect(args).toContain(`--ro-bind ${root} ${root}`)
    expect(args).toContain(`--bind ${path.join(base, 'state', 'agy-bridge-state')}`)
    expect((await stat(path.join(base, 'state', 'agy-bridge-state'))).isDirectory()).toBe(true)
    expect(args.endsWith(`--chdir ${root} -- /opt/driver --run`)).toBe(true)
    expect(instance.isolation?.active).toBe(true)
    expect(await readdir(path.join(base, 'state', 'agent-sandbox-home'))).toEqual(['agy'])
    expect((await instance.resolveTask()).launch.command).toBe('/opt/driver')

    // An explicit command with driverId='agy' does not bind agy-bridge-state.
    const explicitAgy = launcher({ cli: { command: 'my-agy', args: [] }, driverId: 'agy' }).instance
    explicitAgy.setIsolation(SUPPORTED)
    const explicitWrapped = await explicitAgy.resolveBackend()
    expect(explicitWrapped.command).toBe('/usr/bin/bwrap')
    expect(explicitWrapped.args.join(' ')).not.toContain('agy-bridge-state')

    // Overlapping workspaceRoot and bridgeStateDir skips binding agy-bridge-state instead of throwing.
    const nestedWs = path.join(base, 'state', 'agy-bridge-state', 'nested-ws')
    await mkdir(nestedWs, { recursive: true })
    const overlapping = launcher({ driverId: 'agy', workspaceRoot: () => nestedWs }).instance
    overlapping.setIsolation(SUPPORTED)
    const overlapWrapped = await overlapping.resolveBackend()
    expect(overlapWrapped.command).toBe('/usr/bin/bwrap')
    expect(overlapWrapped.args.join(' ')).not.toContain(`--bind ${path.join(base, 'state', 'agy-bridge-state')}`)

    const custom = launcher({ cli: { command: 'my-agent', args: [] } }).instance
    custom.setIsolation({ ...SUPPORTED, active: true })
    expect((await custom.resolveBackend()).command).toBe('my-agent')
    expect(custom.isolation?.active).toBe(false)
  })
})
