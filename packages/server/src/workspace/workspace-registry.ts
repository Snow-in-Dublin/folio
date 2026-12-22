import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { userConfigDir } from '../settings/settings-store.ts'

/**
 * Recent folders and which of them the user trusts.
 * Lives next to the user settings file, never inside a workspace and never executed.
 */

export const WORKSPACES_FILE = 'workspaces.json'
export const MAX_RECENT = 20

export interface RecentWorkspace {
  path: string
  lastOpened: number
}

export interface WorkspaceRegistryData {
  version: 1
  recent: RecentWorkspace[]
  trusted: string[]
}

export function emptyRegistry(): WorkspaceRegistryData {
  return { version: 1, recent: [], trusted: [] }
}

export interface RegistryRead {
  data: WorkspaceRegistryData
  /** Set when the file exists but is not usable. Callers surface it and keep going with an empty list. */
  error?: string
}

const isPlain = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Windows paths compare case-insensitively. Everywhere else the comparison is exact. */
export function samePath(a: string, b: string, platform = process.platform): boolean {
  if (platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

export function parseWorkspaceRegistry(text: string): WorkspaceRegistryData {
  const json: unknown = JSON.parse(text)
  if (!isPlain(json)) throw new Error('workspaces.json 格式无法识别')
  const recent: RecentWorkspace[] = []
  if (json['recent'] !== undefined) {
    if (!Array.isArray(json['recent'])) throw new Error('workspaces.json 的 recent 不是列表')
    for (const row of json['recent']) {
      if (!isPlain(row) || typeof row['path'] !== 'string' || typeof row['lastOpened'] !== 'number') continue
      recent.push({ path: row['path'], lastOpened: row['lastOpened'] })
    }
  }
  const trusted: string[] = []
  if (json['trusted'] !== undefined) {
    if (!Array.isArray(json['trusted'])) throw new Error('workspaces.json 的 trusted 不是列表')
    for (const entry of json['trusted']) if (typeof entry === 'string') trusted.push(entry)
  }
  return { version: 1, recent, trusted }
}

export function workspacesFile(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  return path.join(userConfigDir(env, platform), WORKSPACES_FILE)
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = path.join(path.dirname(file), `.folio-tmp-${randomBytes(6).toString('hex')}`)
  try {
    await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
  await fs.chmod(file, 0o600)
}

export class WorkspaceRegistry {
  readonly #file: string
  readonly #platform: NodeJS.Platform
  #queue: Promise<unknown> = Promise.resolve()

  constructor(options: { file: string; platform?: NodeJS.Platform }) {
    this.#file = options.file
    this.#platform = options.platform ?? process.platform
  }

  read(): Promise<RegistryRead> {
    return this.#enqueue(() => this.#read())
  }

  remember(realPath: string, trusted: boolean): Promise<WorkspaceRegistryData> {
    return this.#enqueue(() => this.#update(realPath, trusted, false))
  }

  setTrusted(realPath: string, trusted: boolean): Promise<WorkspaceRegistryData> {
    return this.#enqueue(() => this.#update(realPath, trusted, true))
  }

  /** Removes one entry from the recent list. Only revokes trust when `revokeTrust` is true. */
  forget(realPath: string, options: { revokeTrust?: boolean } = {}): Promise<WorkspaceRegistryData> {
    return this.#enqueue(async () => {
      const current = await this.#read()
      const data: WorkspaceRegistryData = {
        version: 1,
        recent: current.data.recent.filter(row => !samePath(row.path, realPath, this.#platform)),
        trusted: options.revokeTrust === true
          ? current.data.trusted.filter(entry => !samePath(entry, realPath, this.#platform))
          : current.data.trusted,
      }
      await writeAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`)
      return data
    })
  }

  /** Revokes trust for one path while preserving its entry in the recent list. */
  revokeTrust(realPath: string): Promise<WorkspaceRegistryData> {
    return this.#enqueue(async () => {
      const current = await this.#read()
      const data: WorkspaceRegistryData = {
        version: 1,
        recent: current.data.recent,
        trusted: current.data.trusted.filter(entry => !samePath(entry, realPath, this.#platform)),
      }
      await writeAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`)
      return data
    })
  }

  isTrusted(data: WorkspaceRegistryData, realPath: string): boolean {
    return (data.trusted ?? []).some(entry => samePath(entry, realPath, this.#platform))
  }

  async #update(realPath: string, trusted: boolean, trustOnly: boolean): Promise<WorkspaceRegistryData> {
    const current = await this.#read()
    const now = Date.now()
    let recent = current.data.recent
    if (!trustOnly) {
      recent = [{ path: realPath, lastOpened: now }, ...recent.filter(row => !samePath(row.path, realPath, this.#platform))]
      recent.sort((a, b) => b.lastOpened - a.lastOpened)
      recent = recent.slice(0, MAX_RECENT)
    }
    const trustedList = current.data.trusted.filter(entry => !samePath(entry, realPath, this.#platform))
    if (trusted) trustedList.push(realPath)
    const data: WorkspaceRegistryData = { version: 1, recent, trusted: trustedList }
    await writeAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`)
    return data
  }

  async #read(): Promise<RegistryRead> {
    let text: string
    try {
      text = await fs.readFile(this.#file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { data: emptyRegistry() }
      return { data: emptyRegistry(), error: '最近打开的文件夹列表无法读取，已按空列表处理' }
    }
    if (text.trim() === '') return { data: emptyRegistry() }
    try {
      return { data: parseWorkspaceRegistry(text) }
    } catch {
      return { data: emptyRegistry(), error: '最近打开的文件夹列表已损坏，已按空列表处理' }
    }
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task)
    this.#queue = run.catch(() => undefined)
    return run
  }
}
