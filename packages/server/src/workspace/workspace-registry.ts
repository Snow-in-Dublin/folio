import * as fs from 'node:fs/promises'
import path from 'node:path'
import { isPlainObject } from '@folio/shared'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { setCorruptFileAside } from '../fs/corrupt-file.ts'
import { isErrno } from '../fs/errno.ts'
import { readAfterUpdates, updateFileExclusively } from '../fs/exclusive-update.ts'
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

interface InternalRegistryRead extends RegistryRead {
  corrupt?: boolean
  readError?: unknown
}

/** Windows paths compare case-insensitively. Everywhere else the comparison is exact. */
export function samePath(a: string, b: string, platform = process.platform): boolean {
  if (platform === 'win32') return a.toLowerCase() === b.toLowerCase()
  return a === b
}

export function parseWorkspaceRegistry(text: string): WorkspaceRegistryData {
  const json: unknown = JSON.parse(text)
  if (!isPlainObject(json)) throw new Error('workspaces.json 格式无法识别')
  const recent: RecentWorkspace[] = []
  if (json['recent'] !== undefined) {
    if (!Array.isArray(json['recent'])) throw new Error('workspaces.json 的 recent 不是列表')
    for (const row of json['recent']) {
      if (!isPlainObject(row) || typeof row['path'] !== 'string' || typeof row['lastOpened'] !== 'number') continue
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

export class WorkspaceRegistry {
  readonly #file: string
  readonly #platform: NodeJS.Platform
  readonly #inFlight = new Set<Promise<void>>()

  constructor(options: { file: string; platform?: NodeJS.Platform }) {
    this.#file = options.file
    this.#platform = options.platform ?? process.platform
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(() => undefined, () => undefined).finally(() => {
      this.#inFlight.delete(settled)
    })
    this.#inFlight.add(settled)
    return work
  }

  read(): Promise<RegistryRead> {
    return this.#track(readAfterUpdates(this.#file, async () => {
      const { data, error } = await this.#read()
      return error === undefined ? { data } : { data, error }
    }))
  }

  /** Waits until all in-flight and queued reads and writes for `workspaces.json` have finished. */
  async flush(): Promise<void> {
    while (this.#inFlight.size > 0) {
      await Promise.allSettled([...this.#inFlight])
    }
    await readAfterUpdates(this.#file, async () => undefined)
  }

  remember(realPath: string, trusted: boolean): Promise<WorkspaceRegistryData> {
    return this.#update(realPath, trusted, false)
  }

  setTrusted(realPath: string, trusted: boolean): Promise<WorkspaceRegistryData> {
    return this.#update(realPath, trusted, true)
  }

  /** Removes one entry from the recent list. Only revokes trust when `revokeTrust` is true. */
  forget(realPath: string, options: { revokeTrust?: boolean } = {}): Promise<WorkspaceRegistryData> {
    return this.#change(current => ({
      version: 1,
      recent: current.recent.filter(row => !samePath(row.path, realPath, this.#platform)),
      trusted: options.revokeTrust === true
        ? current.trusted.filter(entry => !samePath(entry, realPath, this.#platform))
        : current.trusted,
    }))
  }

  /** Revokes trust for one path while preserving its entry in the recent list. */
  revokeTrust(realPath: string): Promise<WorkspaceRegistryData> {
    return this.#change(current => ({
      version: 1,
      recent: current.recent,
      trusted: current.trusted.filter(entry => !samePath(entry, realPath, this.#platform)),
    }))
  }

  isTrusted(data: WorkspaceRegistryData, realPath: string): boolean {
    return (data.trusted ?? []).some(entry => samePath(entry, realPath, this.#platform))
  }

  #update(realPath: string, trusted: boolean, trustOnly: boolean): Promise<WorkspaceRegistryData> {
    return this.#change(current => {
      let recent = current.recent
      if (!trustOnly) {
        recent = [{ path: realPath, lastOpened: Date.now() }, ...recent.filter(row => !samePath(row.path, realPath, this.#platform))]
        recent.sort((a, b) => b.lastOpened - a.lastOpened)
        recent = recent.slice(0, MAX_RECENT)
      }
      const trustedList = current.trusted.filter(entry => !samePath(entry, realPath, this.#platform))
      if (trusted) trustedList.push(realPath)
      return { version: 1, recent, trusted: trustedList }
    })
  }

  /** Applies `next` to the file on disk. An unparseable file is kept under another name; unreadable files fail without overwriting. */
  #change(next: (current: WorkspaceRegistryData) => WorkspaceRegistryData): Promise<WorkspaceRegistryData> {
    return this.#track(updateFileExclusively(this.#file, async () => {
      const current = await this.#read()
      if (current.readError !== undefined) throw current.readError
      const data = next(current.data)
      if (current.corrupt === true) await setCorruptFileAside(this.#file)
      await writePrivateFileAtomic(this.#file, `${JSON.stringify(data, null, 2)}\n`)
      return data
    }))
  }

  async #read(): Promise<InternalRegistryRead> {
    let text: string
    try {
      text = await fs.readFile(this.#file, 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return { data: emptyRegistry() }
      return { data: emptyRegistry(), error: '最近打开的文件夹列表无法读取，已按空列表处理', readError: error }
    }
    if (text.trim() === '') return { data: emptyRegistry() }
    try {
      return { data: parseWorkspaceRegistry(text) }
    } catch {
      return { data: emptyRegistry(), error: '最近打开的文件夹列表已损坏，已按空列表处理', corrupt: true }
    }
  }
}
