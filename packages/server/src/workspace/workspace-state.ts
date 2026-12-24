import * as fs from 'node:fs/promises'
import path from 'node:path'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { KeyedQueue } from '../fs/keyed-queue.ts'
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
 * Stores ONLY layout, relative tab list, active conversation id, and source-versioned playback progress;
 * never stores note contents, chat history, or credentials.
 */
export class WorkspaceStateStore {
  readonly #dir: string
  readonly #queue = new KeyedQueue()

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
    return this.#queue.run(id, () => this.#read(id))
  }

  patch(workspaceId: string, delta: WorkspaceStatePatch): Promise<WorkspaceRecoveryState> {
    const id = sameWorkspaceId(workspaceId)
    return this.#queue.run(id, async () => {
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

      let activeConversationId = current?.activeConversationId
      let activeConversationUpdatedAt = current?.activeConversationUpdatedAt
      if (delta.activeConversationId !== undefined) {
        const allowConv =
          current === null
          || delta.baseRevision === undefined
          || delta.baseRevision >= current.revision
          || (current.activeConversationUpdatedAt ?? 0) <= stampTs
        if (allowConv) {
          activeConversationId = delta.activeConversationId === null ? undefined : delta.activeConversationId
          activeConversationUpdatedAt = Math.max(now, stampTs)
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
        ...(activeConversationUpdatedAt === undefined ? {} : { activeConversationUpdatedAt }),
        ...(layout === undefined ? {} : { layout }),
        ...(tabs === undefined ? {} : { tabs }),
        ...(activeConversationId === undefined ? {} : { activeConversationId }),
        ...(boundedPlayback === undefined ? {} : { playback: boundedPlayback }),
      }
      await writePrivateFileAtomic(this.fileFor(id), `${JSON.stringify(next, null, 2)}\n`)
      return next
    })
  }

  async #read(workspaceId: string): Promise<WorkspaceRecoveryState | null> {
    let text: string
    try {
      text = await fs.readFile(this.fileFor(workspaceId), 'utf8')
    } catch {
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
}
