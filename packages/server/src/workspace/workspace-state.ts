import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import {
  isSafeRecoveryRelativePath,
  recoveryLayoutSchema,
  recoveryTabsSchema,
  workspaceRecoveryStateSchema,
} from '../gateway.ts'
import type {
  PlaybackProgressEntry,
  WorkspaceRecoveryState,
  WorkspaceStatePatch,
} from '../gateway.ts'
import { userConfigDir } from '../settings/settings-store.ts'

export const WORKSPACE_STATE_DIR = 'workspace-state'
const MAX_PLAYBACK_ENTRIES = 200

export function workspaceStateDir(env: NodeJS.ProcessEnv = process.env, platform = process.platform): string {
  return path.join(userConfigDir(env, platform), WORKSPACE_STATE_DIR)
}

function sameWorkspaceId(id: string): string {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`invalid workspaceId: ${id}`)
  return id
}

async function writeAtomic(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temp = path.join(path.dirname(file), `.wb-state-${randomBytes(6).toString('hex')}`)
  try {
    await fs.writeFile(temp, text, { flag: 'wx', mode: 0o600 })
    await fs.rename(temp, file)
  } catch (error) {
    await fs.rm(temp, { force: true })
    throw error
  }
  await fs.chmod(file, 0o600)
}

function capPlayback(
  record: Record<string, PlaybackProgressEntry> | undefined,
): Record<string, PlaybackProgressEntry> | undefined {
  if (record === undefined) return undefined
  const entries = Object.entries(record)
  if (entries.length === 0) return undefined
  if (entries.length <= MAX_PLAYBACK_ENTRIES) return record
  entries.sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return Object.fromEntries(entries.slice(0, MAX_PLAYBACK_ENTRIES))
}

/**
 * Per-workspace recovery storage in the user config dir (`<dir>/<workspaceId>.json`).
 * Stores ONLY layout, relative tab list, and source-versioned playback progress;
 * never stores note contents, chat history, or credentials.
 */
export class WorkspaceStateStore {
  readonly #dir: string
  readonly #queues = new Map<string, Promise<unknown>>()

  constructor(options: { dir?: string } = {}) {
    this.#dir = options.dir ?? workspaceStateDir()
  }

  get dir(): string {
    return this.#dir
  }

  fileFor(workspaceId: string): string {
    return path.join(this.#dir, `${sameWorkspaceId(workspaceId)}.json`)
  }

  get(workspaceId: string): Promise<WorkspaceRecoveryState | null> {
    const id = sameWorkspaceId(workspaceId)
    return this.#enqueue(id, () => this.#read(id))
  }

  patch(workspaceId: string, delta: WorkspaceStatePatch): Promise<WorkspaceRecoveryState> {
    const id = sameWorkspaceId(workspaceId)
    return this.#enqueue(id, async () => {
      const current = await this.#read(id)
      const now = Date.now()
      const stampTs = delta.clientUpdatedAt !== undefined ? Math.min(delta.clientUpdatedAt, now + 60_000) : now

      let layout = current?.layout
      let layoutUpdatedAt = current?.layoutUpdatedAt
      if (delta.layout !== undefined) {
        const allowLayout =
          current === null
          || delta.baseRevision === undefined
          || delta.baseRevision >= current.revision
          || (current.layoutUpdatedAt ?? 0) <= stampTs
        if (allowLayout) {
          layout = recoveryLayoutSchema.parse(delta.layout)
          layoutUpdatedAt = Math.max(now, stampTs)
        }
      }

      let tabs = current?.tabs
      let tabsUpdatedAt = current?.tabsUpdatedAt
      if (delta.tabs !== undefined) {
        const allowTabs =
          current === null
          || delta.baseRevision === undefined
          || delta.baseRevision >= current.revision
          || (current.tabsUpdatedAt ?? 0) <= stampTs
        if (allowTabs) {
          tabs = recoveryTabsSchema.parse(delta.tabs)
          tabsUpdatedAt = Math.max(now, stampTs)
        }
      }

      const playback: Record<string, PlaybackProgressEntry> = { ...(current?.playback ?? {}) }
      if (delta.playback !== undefined) {
        for (const [relPath, entry] of Object.entries(delta.playback)) {
          if (!isSafeRecoveryRelativePath(relPath)) continue
          if (entry === null) {
            delete playback[relPath]
          } else {
            playback[relPath] = {
              time: entry.time,
              sourceVersion: entry.sourceVersion,
              updatedAt: now,
            }
          }
        }
      }

      const boundedPlayback = capPlayback(playback)
      const next: WorkspaceRecoveryState = {
        version: 1,
        revision: (current?.revision ?? 0) + 1,
        updatedAt: now,
        ...(layoutUpdatedAt === undefined ? {} : { layoutUpdatedAt }),
        ...(tabsUpdatedAt === undefined ? {} : { tabsUpdatedAt }),
        ...(layout === undefined ? {} : { layout }),
        ...(tabs === undefined ? {} : { tabs }),
        ...(boundedPlayback === undefined ? {} : { playback: boundedPlayback }),
      }
      await writeAtomic(this.fileFor(id), `${JSON.stringify(next, null, 2)}\n`)
      return next
    })
  }

  async #read(workspaceId: string): Promise<WorkspaceRecoveryState | null> {
    let text: string
    try {
      text = await fs.readFile(this.fileFor(workspaceId), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return null
    }
    if (text.trim() === '') return null
    try {
      const parsed = workspaceRecoveryStateSchema.safeParse(JSON.parse(text))
      return parsed.success ? parsed.data : null
    } catch {
      return null
    }
  }

  #enqueue<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(workspaceId) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.catch(() => undefined)
    this.#queues.set(workspaceId, tail)
    void tail.then(() => {
      if (this.#queues.get(workspaceId) === tail) this.#queues.delete(workspaceId)
    })
    return run
  }
}
