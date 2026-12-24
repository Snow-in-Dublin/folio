import * as fs from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  EMPTY_SETTINGS,
  SETTINGS_FILE,
  SettingsParseError,
  applySettingsPatch,
  constrainWorkspaceSettings,
  deepMerge,
  effectivePrivacy,
  isPlainObject,
  mergeSettings,
  parseSettings,
  settingsSchema,
  privacyEnv,
  stringifySettings,
} from '@folio/shared'
import type { PrivacySettings, Settings } from '@folio/shared'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { corruptNameOf, setCorruptFileAside } from '../fs/corrupt-file.ts'
import { isErrno } from '../fs/errno.ts'
import { updateFileExclusively } from '../fs/exclusive-update.ts'
import { KeyedQueue } from '../fs/keyed-queue.ts'
import { splitCommandLine } from '../app/config.ts'
import type { BackendCommand } from '../app/config.ts'
import type { BackendCommandSource, SettingsError, SettingsScope, SettingsView } from './settings-types.ts'
import type { Workspace } from '../workspace/workspace.ts'

export type { BackendCommandSource, SettingsError, SettingsScope, SettingsView } from './settings-types.ts'

/** What the process was actually started with. Compared against the files to decide `restartRequired`. */
export interface AppliedBackend {
  /** `undefined` when the default command is in use. */
  command: string | undefined
  /** Active driver id (`codex`, `agy`, `mock`). */
  driverId?: string
  /** Active `agy` executable override. */
  agyPath?: string
  privacy: PrivacySettings
}

interface LoadedFile {
  settings: Settings
  /** Keys the schema does not know, so a later write can put them back. */
  raw: Record<string, unknown>
  error?: string
  /** True only when the file was read from disk and failed YAML/schema parsing. */
  corrupt?: boolean
  /** Underlying I/O error (e.g. EACCES, EMFILE, EISDIR). Writers must throw instead of overwriting. */
  readError?: unknown
}

const EMPTY_FILE: LoadedFile = { settings: EMPTY_SETTINGS, raw: {} }

function redactAsrSecrets(settings: Settings): Settings {
  if (settings.asr?.apiKey === undefined) return settings
  const { apiKey: _redacted, ...restAsr } = settings.asr
  return { ...settings, asr: restAsr }
}

/** A `settings/set` the gateway should reject as invalid params, without writing. */
export class SettingsRejectedError extends Error {
  override readonly name = 'SettingsRejectedError'
}

/**
 * User-level config directory.
 * `FOLIO_CONFIG_DIR` wins; otherwise `%APPDATA%/folio` on Windows and
 * `$XDG_CONFIG_HOME/folio` or `~/.config/folio` elsewhere.
 */
export function userConfigDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  const override = env['FOLIO_CONFIG_DIR']
  if (override !== undefined && override !== '') return override
  const base =
    platform === 'win32'
      ? (env['APPDATA'] !== undefined && env['APPDATA'] !== '' ? env['APPDATA'] : path.join(homedir(), 'AppData', 'Roaming'))
      : (env['XDG_CONFIG_HOME'] !== undefined && env['XDG_CONFIG_HOME'] !== '' ? env['XDG_CONFIG_HOME'] : path.join(homedir(), '.config'))
  return path.join(base, 'folio')
}

export function userSettingsPath(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  return path.join(userConfigDir(env, platform), 'settings.yml')
}

/** Turns a settings command into argv. An empty or absent command is "no opinion". */
export function commandFromSettings(command: string | undefined): Pick<BackendCommand, 'command' | 'args'> | undefined {
  if (command === undefined || command.trim() === '') return undefined
  const [bin, ...args] = splitCommandLine(command)
  if (bin === undefined) return undefined
  return { command: bin, args }
}

/**
 * CLI / `FOLIO_BACKEND_COMMAND` beats the user file, which beats the bundled mock.
 * A workspace file cannot choose the command: opening a folder must not run it.
 */
export function resolveBackendCommand(
  cli: Pick<BackendCommand, 'command' | 'args'> | undefined,
  _workspace: Settings,
  user: Settings,
  fallback: Pick<BackendCommand, 'command' | 'args'>,
): { command: Pick<BackendCommand, 'command' | 'args'>; source: BackendCommandSource; text: string | undefined } {
  if (cli !== undefined) return { command: cli, source: 'cli', text: [cli.command, ...cli.args].join(' ') }
  const fromUser = commandFromSettings(user.backend?.command)
  if (fromUser !== undefined) return { command: fromUser, source: 'user', text: user.backend?.command }
  return { command: fallback, source: 'default', text: undefined }
}

/** Policy the workspace file is allowed to contribute, plus why the rest was dropped. */
export function workspaceContribution(workspace: Settings, user: Settings = EMPTY_SETTINGS): { settings: Settings; errors: SettingsError[] } {
  const constrained = constrainWorkspaceSettings(workspace, user)
  return { settings: constrained.settings, errors: constrained.errors.map(message => ({ scope: 'workspace' as const, message })) }
}

async function readFile(file: string): Promise<LoadedFile> {
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return { ...EMPTY_FILE }
    return { ...EMPTY_FILE, error: error instanceof Error ? error.message : String(error), readError: error }
  }
  try {
    const { settings, raw } = parseSettings(text)
    return { settings, raw }
  } catch (error) {
    const message = error instanceof SettingsParseError ? error.message : error instanceof Error ? error.message : String(error)
    return { ...EMPTY_FILE, error: message, corrupt: true }
  }
}

/**
 * Resolves the active agent driver id.
 * Priority: explicit CLI flag -> user settings `backend.driver` -> `'codex'`.
 * Workspace files can never choose the driver.
 */
export function resolveDriverId(
  cliDriver: string | undefined,
  user: Settings,
  fallbackDriver = 'codex',
): { driverId: string; source: BackendCommandSource } {
  if (cliDriver !== undefined && cliDriver.trim() !== '') return { driverId: cliDriver.trim(), source: 'cli' }
  const fromUser = user.backend?.driver
  if (fromUser !== undefined) return { driverId: fromUser, source: 'user' }
  return { driverId: fallbackDriver, source: 'default' }
}

/**
 * The two settings files and the view the gateway returns.
 * Every read goes back to disk: there is no cache to go stale.
 */
export class SettingsStore {
  #workspace: Workspace
  /** When false, the workspace file and its presets are treated as absent (an untrusted folder). */
  #trustWorkspace = true
  readonly #userFile: string
  /** Command given on the command line or by `FOLIO_BACKEND_COMMAND`. */
  readonly #cli: Pick<BackendCommand, 'command' | 'args'> | undefined
  /** Driver explicitly chosen on CLI or `FOLIO_DRIVER`. */
  readonly #cliDriver: string | undefined
  /** `agy` path explicitly chosen on CLI or `FOLIO_AGY_PATH`. */
  readonly #cliAgyPath: string | undefined
  readonly #fallback: Pick<BackendCommand, 'command' | 'args'>
  readonly #queue = new KeyedQueue()
  #applied: AppliedBackend | undefined
  /** Constraint errors from the latest `set`, until `view()` collects them. */
  #pendingErrors: SettingsError[] = []
  /** A role map the backend refused at startup. Cleared by the next successful view build from files only when replaced. */
  #roleError: SettingsError | undefined

  constructor(options: {
    workspace: Workspace
    userFile?: string
    cli?: Pick<BackendCommand, 'command' | 'args'>
    cliDriver?: string
    cliAgyPath?: string
    fallback: Pick<BackendCommand, 'command' | 'args'>
  }) {
    this.#workspace = options.workspace
    this.#userFile = options.userFile ?? userSettingsPath()
    this.#cli = options.cli
    this.#cliDriver = options.cliDriver
    this.#cliAgyPath = options.cliAgyPath
    this.#fallback = options.fallback
  }

  /** Points later reads at another folder. Trust decides whether that folder's settings file counts. */
  rebind(workspace: Workspace, trustWorkspace: boolean): void {
    this.#workspace = workspace
    this.#trustWorkspace = trustWorkspace
    this.#pendingErrors = []
    this.#roleError = undefined
  }

  /** Records what the backend process is running with, so a later get can say whether a restart is needed. */
  noteApplied(applied: AppliedBackend): void {
    this.#applied = applied
  }

  /** A `_folio/roles/set` failure at startup. Shown by `settings/get`; does not stop the backend. */
  noteRoleError(error: SettingsError | undefined): void {
    this.#roleError = error
  }

  async load(): Promise<{ user: LoadedFile; workspace: LoadedFile }> {
    const [user, workspace] = await Promise.all([readFile(this.#userFile), this.#readWorkspace()])
    return { user, workspace }
  }

  async #readWorkspace(): Promise<LoadedFile> {
    // An untrusted folder's settings.yml is not read: it must not change tools, roles or privacy.
    return this.#trustWorkspace ? this.#readWorkspaceFile() : { ...EMPTY_FILE }
  }

  async #readWorkspaceFile(): Promise<LoadedFile> {
    let content: string
    try {
      const file = await this.#workspace.read(SETTINGS_FILE)
      content = file.content
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? String((error as { code: unknown }).code) : ''
      if (code === 'not_found') return { ...EMPTY_FILE }
      const message = error instanceof Error ? error.message : String(error)
      return { ...EMPTY_FILE, error: message, readError: error }
    }
    try {
      const { settings, raw } = parseSettings(content)
      return { settings, raw }
    } catch (error) {
      const message = error instanceof SettingsParseError ? error.message : error instanceof Error ? error.message : String(error)
      return { ...EMPTY_FILE, error: message, corrupt: true }
    }
  }

  /** Returns the unredacted user-scope ASR configuration for server-side media preprocessing only. */
  async readAsrConfig(): Promise<Settings['asr']> {
    const user = await readFile(this.#userFile)
    return user.settings.asr
  }

  async view(): Promise<SettingsView> {
    const { user, workspace } = await this.load()
    const contribution = workspaceContribution(workspace.settings, user.settings)
    const effective = mergeSettings(user.settings, workspace.settings)
    const resolved = resolveBackendCommand(this.#cli, workspace.settings, user.settings, this.#fallback)
    const resolvedDriver = resolveDriverId(this.#cliDriver, user.settings)
    const agyPath = this.#cliAgyPath ?? user.settings.backend?.agyPath
    const legacyCommandPresent =
      this.#cli === undefined
      && user.settings.backend?.command !== undefined
      && user.settings.backend.command.trim() !== ''
      && user.settings.backend?.driver === undefined
    const errors: SettingsError[] = []
    if (user.error !== undefined) errors.push({ scope: 'user', message: user.error })
    if (workspace.error !== undefined) errors.push({ scope: 'workspace', message: workspace.error })
    else errors.push(...contribution.errors)
    if (this.#roleError !== undefined) errors.push(this.#roleError)
    errors.push(...this.#pendingErrors)
    const asrApiKeyConfigured = Boolean(user.settings.asr?.apiKey?.trim())
    return {
      user: redactAsrSecrets(user.settings),
      workspace: redactAsrSecrets(workspace.settings),
      effective: redactAsrSecrets(effective),
      sources: { backendCommand: resolved.source, driver: resolvedDriver.source },
      driverId: resolvedDriver.driverId,
      legacyCommandPresent,
      asrApiKeyConfigured,
      errors,
      restartRequired: this.#restartRequired(effective, resolved.text, resolvedDriver.driverId, agyPath),
    }
  }

  #restartRequired(effective: Settings, commandText: string | undefined, driverId: string, agyPath: string | undefined): boolean {
    const applied = this.#applied
    if (applied === undefined) return false
    if ((applied.command ?? undefined) !== (commandText ?? undefined)) return true
    if (applied.driverId !== undefined && applied.driverId !== driverId) return true
    if (applied.agyPath !== agyPath) return true
    const privacy = effectivePrivacy(effective)
    return applied.privacy.sessionLog !== privacy.sessionLog || applied.privacy.pluginInventory !== privacy.pluginInventory
  }

  /** Command, driver, and privacy the backend should be started with right now. */
  async launch(): Promise<{
    command: Pick<BackendCommand, 'command' | 'args'>
    env: Record<string, string>
    applied: AppliedBackend
    source: BackendCommandSource
    driverId: string
    driverSource: BackendCommandSource
    explicitCommand?: Pick<BackendCommand, 'command' | 'args'>
    agyPath?: string
  }> {
    const { user, workspace } = await this.load()
    const resolved = resolveBackendCommand(this.#cli, workspace.settings, user.settings, this.#fallback)
    const resolvedDriver = resolveDriverId(this.#cliDriver, user.settings)
    const agyPath = this.#cliAgyPath ?? (user.settings.backend?.agyPath?.trim() || undefined)
    const effective = mergeSettings(user.settings, workspace.settings)
    const privacy = effectivePrivacy(effective)
    const explicitCommand = this.#cli
    return {
      command: resolved.command,
      env: privacyEnv(privacy),
      applied: {
        command: resolved.text,
        driverId: resolvedDriver.driverId,
        ...(agyPath === undefined ? {} : { agyPath }),
        privacy,
      },
      source: resolved.source,
      driverId: resolvedDriver.driverId,
      driverSource: resolvedDriver.source,
      ...(explicitCommand === undefined ? {} : { explicitCommand }),
      ...(agyPath === undefined ? {} : { agyPath }),
    }
  }

  async set(scope: SettingsScope, patch: Settings): Promise<SettingsView> {
    if (scope === 'workspace' && patch.backend?.command !== undefined && patch.backend.command.trim() !== '') {
      throw new SettingsRejectedError('工作区设置不能指定后端命令，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.backend?.driver !== undefined) {
      throw new SettingsRejectedError('工作区设置不能指定 Agent 驱动，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.backend?.agyPath !== undefined && patch.backend.agyPath.trim() !== '') {
      throw new SettingsRejectedError('工作区设置不能指定 agy 可执行路径，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.ai !== undefined) {
      throw new SettingsRejectedError('工作区设置不能指定 AI 接口，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.workspace?.defaultTrust !== undefined) {
      throw new SettingsRejectedError('工作区设置不能指定新文件夹的默认信任，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.asr !== undefined) {
      throw new SettingsRejectedError('工作区设置不能配置语音转录 API 或密钥，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.startup !== undefined) {
      throw new SettingsRejectedError('工作区设置不能指定启动偏好，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.ui !== undefined) {
      throw new SettingsRejectedError('工作区设置不能修改界面外观或语言，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.videoChat !== undefined) {
      throw new SettingsRejectedError('工作区设置不能修改视频对话偏好，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.editor !== undefined) {
      throw new SettingsRejectedError('工作区设置不能修改编辑器偏好，请在用户设置里配置')
    }
    if (scope === 'workspace' && patch.agent !== undefined) {
      throw new SettingsRejectedError('工作区设置不能修改 Agent 交互偏好，请在用户设置里配置')
    }
    return this.#queue.run('set', async () => {
      if (scope === 'workspace') await this.#setWorkspace(patch)
      else await updateFileExclusively(this.#userFile, () => this.#setUser(patch))
      const view = await this.view()
      this.#pendingErrors = []
      return view
    })
  }

  async #setUser(patch: Settings): Promise<void> {
    const current = await readFile(this.#userFile)
    if (current.readError !== undefined) throw current.readError
    const next = applySettingsPatch(current.raw, patch)
    // Settings can hold an API key and hand-written keys: an unparseable file is kept, not overwritten.
    if (current.corrupt === true) await setCorruptFileAside(this.#userFile)
    await writePrivateFileAtomic(this.#userFile, stringifySettings(next))
  }

  async #setWorkspace(patch: Settings): Promise<void> {
    const user = await readFile(this.#userFile)
    // Read even in an untrusted folder: its keys do not count there, but a write must keep them.
    const current = await this.#readWorkspaceFile()
    if (current.readError !== undefined) throw current.readError
    const merged = settingsSchema.parse(deepMerge(current.settings, patch))
    const { settings: kept, errors } = constrainWorkspaceSettings(merged, user.settings)
    this.#pendingErrors = errors.map(message => ({ scope: 'workspace' as const, message }))
    const next = applySettingsPatch(current.raw, patch)
    const dropped = (group: string, key: string, allowed: boolean): void => {
      if (allowed) return
      const record = next[group]
      if (isPlainObject(record)) delete record[key]
    }
    if (patch.toolPolicy !== undefined) {
      for (const tool of Object.keys(patch.toolPolicy)) dropped('toolPolicy', tool, kept.toolPolicy?.[tool] !== undefined)
    }
    if (patch.privacy !== undefined) {
      if (patch.privacy.sessionLog !== undefined) dropped('privacy', 'sessionLog', kept.privacy?.sessionLog !== undefined)
      if (patch.privacy.pluginInventory !== undefined) dropped('privacy', 'pluginInventory', kept.privacy?.pluginInventory !== undefined)
    }
    if (patch.ai !== undefined) delete next['ai']
    if (current.corrupt === true) await this.#workspace.rename(SETTINGS_FILE, corruptNameOf(SETTINGS_FILE))
    await this.#workspace.write(SETTINGS_FILE, stringifySettings(next), { createDirs: true })
  }
}
