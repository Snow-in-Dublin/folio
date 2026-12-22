import * as fs from 'node:fs/promises'
import path from 'node:path'
import type { HistoryEdit, HistoryQuery, WorkspaceHistoryEntry } from '@folio/protocol'
import { HistoryConflictError, HistoryStore } from './history-store.ts'
import type { HistoryListResult } from './history-store.ts'
import { canonicalPath, resolveWorkspaceRoot } from './workspace-switch.ts'
import type { WorkspaceRegistry } from './workspace-registry.ts'
import { WorkspaceError } from './workspace.ts'

export interface HistoryServiceOptions {
  store: HistoryStore
  registry: WorkspaceRegistry
  getActiveWorkspaceId: () => string | undefined
  broadcastChanged: (revision: number) => void
}

/**
 * Local-only global history facade for the Start page (C5 / S1–S2).
 * Never exposes full paths to AI agents, MCP tools, or diagnostic logs.
 */
export class HistoryService {
  readonly store: HistoryStore
  readonly #registry: WorkspaceRegistry
  readonly #getActiveWorkspaceId: () => string | undefined
  readonly #broadcastChanged: (revision: number) => void

  constructor(options: HistoryServiceOptions) {
    this.store = options.store
    this.#registry = options.registry
    this.#getActiveWorkspaceId = options.getActiveWorkspaceId
    this.#broadcastChanged = options.broadcastChanged
  }

  async list(query: HistoryQuery): Promise<HistoryListResult> {
    try {
      const result = await this.store.list(query)
      if (query.list === 'workspaces') {
        const checked = await Promise.all(
          (result.rows as WorkspaceHistoryEntry[]).map(async row => {
            try {
              const stat = await fs.stat(row.canonicalPath)
              return { ...row, available: stat.isDirectory() }
            } catch {
              return { ...row, available: false }
            }
          }),
        )
        return { ...result, rows: checked }
      }
      return result
    } catch (error) {
      if (error instanceof HistoryConflictError) {
        throw new WorkspaceError('conflict', error.message, { currentRevision: error.currentRevision })
      }
      throw error
    }
  }

  async update(edit: HistoryEdit): Promise<{ revision: number }> {
    try {
      let validated = edit
      if (edit.op === 'relocate') {
        const checked = await resolveWorkspaceRoot(edit.validatedPath)
        const real = await canonicalPath(checked)
        validated = { ...edit, validatedPath: real }
      }
      const res = await this.store.applyEdit(validated, this.#getActiveWorkspaceId())
      if (edit.op === 'forgetWorkspace' && res.affectedPath !== undefined) {
        // Mirror removal to legacy 20-item recent cache without revoking trust permissions.
        await this.#registry.forget(res.affectedPath, { revokeTrust: false }).catch(() => undefined)
      }
      this.#broadcastChanged(res.revision)
      return { revision: res.revision }
    } catch (error) {
      if (error instanceof HistoryConflictError) {
        throw new WorkspaceError('conflict', error.message, { currentRevision: error.currentRevision })
      }
      throw error
    }
  }

  async recordWorkspaceOpened(realRoot: string): Promise<void> {
    try {
      const res = await this.store.recordWorkspaceOpened(realRoot)
      this.#broadcastChanged(res.revision)
    } catch {
      // Per 05-启动与工作区架构.md: history write failure must NOT roll back a successful switch.
    }
  }

  async recordFileOpened(input: {
    requestId: string
    workspaceId: string
    canonicalPath: string
    relativePath: string
    kind: 'markdown' | 'text' | 'video' | 'pdf' | 'epub'
    sourceVersion: string
    lastLine?: number
    time?: number
    duration?: number
  }): Promise<{ revision: number }> {
    const res = await this.store.recordFileOpened(input)
    this.#broadcastChanged(res.revision)
    return res
  }

  async syncRename(workspaceId: string, fromRel: string, toRel: string): Promise<void> {
    const res = await this.store.syncRename(workspaceId, fromRel, toRel)
    if (res.changed) this.#broadcastChanged(res.revision)
  }

  async syncDelete(workspaceId: string, relPath: string): Promise<void> {
    const res = await this.store.syncDelete(workspaceId, relPath)
    if (res.changed) this.#broadcastChanged(res.revision)
  }

  async recoverCorrupt(): Promise<{ revision: number; backupPath?: string }> {
    const res = await this.store.recoverCorrupt()
    this.#broadcastChanged(res.revision)
    return res
  }

  /** Lists ALL trusted directories (never truncated to 20 so the 21st+ can still be revoked!). */
  async listTrusted(): Promise<{ trusted: Array<{ path: string; displayName: string }> }> {
    const reg = await this.#registry.read()
    return {
      trusted: reg.data.trusted.map(p => ({ path: p, displayName: path.basename(p) || p })),
    }
  }
}
