import path from 'node:path'
import type { Settings } from '@folio/shared'
import type { BackendCommand } from '../app/config.ts'
import type { SettingsStore } from '../settings/settings-store.ts'
import type { AgentDriverContext, AgentDriverLaunch, AgentDriverRegistry } from './agent-driver.ts'
import { buildChildEnv, envAllowlistForDriver } from './backend-process.ts'
import {
  buildBwrapLaunch,
  collectDriverReadOnlyPaths,
  resolveDriverWritableDirs,
  verifyReadOnlyWorkspaceMount,
} from './isolation.ts'
import type { IsolationProbeResult } from './isolation.ts'

const isProductionDriver = (driverId: string): boolean => driverId === 'codex' || driverId === 'agy'

export interface DriverLauncherOptions {
  settings: Pick<SettingsStore, 'launch' | 'view' | 'noteApplied'>
  drivers: AgentDriverRegistry
  /** Driver id given on the command line. Names the driver an explicit command speaks for. */
  driverId?: string
  /** Extra environment of the configured backend. Privacy switches from the settings win over it. */
  env?: BackendCommand['env']
  /** Holds the writable sandbox homes and the agy bridge state. Never inside a workspace. */
  stateDir: string
  workspaceRoot(): string
  onEffectiveSettings(effective: Settings): void
}

/**
 * Decides which process the AI backend and the background tasks run, and wraps the backend in the
 * read-only sandbox where one is available. Settings are read again for every launch.
 */
export class DriverLauncher {
  readonly #options: DriverLauncherOptions
  readonly #bridgeStateDir: string
  readonly sandboxBaseDir: string
  #isolation: IsolationProbeResult | undefined
  /** Workspace root the read-only mount was last checked for. */
  #verifiedRoot: string | undefined

  constructor(options: DriverLauncherOptions) {
    this.#options = options
    this.#bridgeStateDir = path.join(options.stateDir, 'agy-bridge-state')
    this.sandboxBaseDir = path.join(options.stateDir, 'agent-sandbox-home')
  }

  /** `undefined` until the startup probe has finished. */
  get isolation(): IsolationProbeResult | undefined {
    return this.#isolation
  }

  setIsolation(probed: IsolationProbeResult): void {
    this.#isolation = probed
  }

  /** The next launch checks the read-only mount again, even for a root it already checked. */
  workspaceChanged(): void {
    this.#verifiedRoot = undefined
  }

  /** The long-lived backend process. Records the settings it is started with. */
  async resolveBackend(): Promise<AgentDriverLaunch> {
    const spec = await this.#resolve({ preferredProtocol: 2 }, true)
    const wrapped = await this.#isolate(spec)
    return {
      ...spec,
      ...wrapped,
      cwd: spec.cwd ?? this.#options.workspaceRoot(),
      strictV2: spec.strictV2 ?? isProductionDriver(spec.driverId),
    }
  }

  /** A background task process. The task runner builds its own sandbox, without the workspace. */
  async resolveTask(): Promise<{ driverId: string; launch: AgentDriverLaunch }> {
    const launch = await this.#resolve({ purpose: 'task' }, false)
    return { driverId: launch.driverId, launch }
  }

  async #resolve(
    context: Pick<AgentDriverContext, 'preferredProtocol' | 'purpose'>,
    recordApplied: boolean,
  ): Promise<AgentDriverLaunch> {
    const { settings, drivers, driverId } = this.#options
    const launch = await settings.launch()
    this.#options.onEffectiveSettings((await settings.view()).effective)
    if (recordApplied) settings.noteApplied(launch.applied)
    const env = { ...this.#options.env, ...launch.env }
    if (launch.explicitCommand !== undefined) {
      const id = driverId ?? 'custom'
      return {
        driverId: id,
        command: launch.explicitCommand.command,
        args: launch.explicitCommand.args,
        env,
        ...(isProductionDriver(id) ? { envAllowlist: envAllowlistForDriver(id) } : {}),
        preferredProtocol: 2,
        strictV2: true,
      }
    }
    return drivers.select(launch.driverId).resolveLaunch({
      cwd: this.#options.workspaceRoot(),
      env,
      ...(launch.agyPath === undefined ? {} : { agyPath: launch.agyPath }),
      bridgeStateDir: this.#bridgeStateDir,
      ...context,
    })
  }

  async #isolate(spec: AgentDriverLaunch): Promise<Pick<AgentDriverLaunch, 'command' | 'args' | 'env'>> {
    const { driverId, command, args } = spec
    const env = spec.env ?? {}
    const isolation = this.#isolation
    if (isolation?.supported !== true || !isProductionDriver(driverId) || command === '/usr/bin/bwrap') {
      if (isolation !== undefined) this.#isolation = { ...isolation, active: false }
      return { command, args, env }
    }
    const root = this.#options.workspaceRoot()
    const childEnv = buildChildEnv(process.env, env, spec.envAllowlist ?? envAllowlistForDriver(driverId))
    const { writableHomeDir, extraWritableDirs } = resolveDriverWritableDirs(driverId, this.sandboxBaseDir, root, childEnv)
    const bridgeDirs = driverId === 'agy' && path.resolve(this.#bridgeStateDir) !== root ? [this.#bridgeStateDir] : []
    const wrapped = buildBwrapLaunch({
      command,
      args,
      workspaceRoot: root,
      writableHomeDir,
      extraWritableDirs: [...extraWritableDirs, ...bridgeDirs],
      readOnlyPaths: collectDriverReadOnlyPaths(command, args, childEnv),
      env: childEnv,
      cwd: root,
    })
    let { verified = false, verifyReason } = isolation
    if (this.#verifiedRoot !== root) {
      const check = await verifyReadOnlyWorkspaceMount(root, writableHomeDir)
      verified = check.verified
      verifyReason = check.reason
      this.#verifiedRoot = root
    }
    this.#isolation = {
      ...isolation,
      active: wrapped.isolated,
      verified,
      ...(verifyReason === undefined ? {} : { verifyReason }),
    }
    return { command: wrapped.command, args: wrapped.args, env: childEnv }
  }
}
