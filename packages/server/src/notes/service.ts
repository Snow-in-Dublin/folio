import type {
  NoteBacklinkHit,
  NoteBindingView,
  NoteDraftSlot,
  NoteEvidence,
  NoteHistoryVersion,
  NoteJobPhase,
  NoteJobSnapshot,
  NotePlanRequest,
  NotePlanResult,
  NoteSearchRow,
  NoteSourceHit,
  ReviewProposal,
} from '@folio/protocol'
import { textHash } from '@folio/shared'
import type { AppliedPatchRecord } from '@folio/shared'
import { TaskError } from '../learning/types.ts'
import type { LearningService } from '../learning/service.ts'
import type { MaterialStore } from '../media/materials.ts'
import type { ReviewService } from '../mcp/review-service.ts'
import { WorkspaceError } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { NoteAttachmentStore } from './attachments.ts'
import { NoteCatalogStore } from './catalog.ts'
import { NoteHistoryStore } from './history.ts'
import { NoteJobManager } from './jobs.ts'
import type { NotePromptRunner } from './jobs.ts'
import { NoteReferenceIndex } from './references.ts'
import { NoteSourcePlanner } from './sources.ts'
import type { PreparedNotePlan } from './sources.ts'

const MAX_CACHED_PLANS = 32

export interface NotesServiceOptions {
  readonly workspace: Workspace
  readonly materials: MaterialStore
  readonly learning: LearningService
  readonly reviews: ReviewService
  readonly runPrompt?: NotePromptRunner
  readonly getGeneration?: () => number
  readonly catalog?: NoteCatalogStore
  readonly history?: NoteHistoryStore
  readonly attachments?: NoteAttachmentStore
  readonly references?: NoteReferenceIndex
  readonly now?: () => Date
}

export interface NoteDraftView {
  readonly jobId: string
  readonly draftVersion: number
  readonly phase: NoteJobPhase
  readonly targetPath: string
  readonly outputMode: NoteJobSnapshot['outputMode']
  readonly slots: readonly NoteDraftSlot[]
  readonly evidence: readonly NoteEvidence[]
  readonly stagedAttachments: NoteJobSnapshot['stagedAttachments']
  readonly invalidDropped?: readonly string[]
  readonly noUpdateReason?: string
}

/**
 * Facade aggregating Folio's N0 and N4–N6 note stores, planner, jobs, and reference index.
 */
export class NotesService {
  readonly #workspace: Workspace
  readonly #planCache = new Map<string, PreparedNotePlan>()
  #opQueue: Promise<void> = Promise.resolve()

  readonly catalog: NoteCatalogStore
  readonly history: NoteHistoryStore
  readonly attachments: NoteAttachmentStore
  readonly references: NoteReferenceIndex
  readonly planner: NoteSourcePlanner
  readonly jobs: NoteJobManager

  constructor(options: NotesServiceOptions) {
    this.#workspace = options.workspace
    this.catalog = options.catalog ?? new NoteCatalogStore(options.workspace)
    this.history = options.history ?? new NoteHistoryStore(options.workspace)
    this.attachments = options.attachments ?? new NoteAttachmentStore(options.workspace, options.materials)
    this.references = options.references ?? new NoteReferenceIndex(options.workspace, options.materials, this.catalog)
    this.planner = new NoteSourcePlanner({
      workspace: options.workspace,
      materials: options.materials,
      learning: options.learning,
      catalog: this.catalog,
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.jobs = new NoteJobManager({
      workspace: options.workspace,
      learning: options.learning,
      reviews: options.reviews,
      catalog: this.catalog,
      history: this.history,
      attachments: this.attachments,
      references: this.references,
      ...(options.runPrompt === undefined ? {} : { runPrompt: options.runPrompt }),
      ...(options.getGeneration === undefined ? {} : { getGeneration: options.getGeneration }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
  }

  onJobEvent(listener: (snapshot: NoteJobSnapshot) => void): () => void {
    return this.jobs.onEvent(listener)
  }

  // ───────────────────────── catalog & bindings ─────────────────────────

  async searchNotes(params: {
    readonly q?: string
    readonly limit?: number
    readonly offset?: number
    readonly boundMaterialId?: string
    readonly recentPaths?: readonly string[]
  } = {}): Promise<{ rows: NoteSearchRow[]; total: number; truncated: boolean }> {
    return this.catalog.searchNotes(params)
  }

  async getBinding(materialId: string): Promise<NoteBindingView> {
    return this.catalog.getBinding(materialId)
  }

  async setBinding(
    materialId: string,
    patch: {
      readonly defaultNotePath?: string | null
      readonly defaultNoteId?: string | null
      readonly companionPaths?: readonly string[]
      readonly companionDocIds?: readonly string[]
      readonly expectedVersion?: number
    },
  ): Promise<NoteBindingView> {
    return this.catalog.setBinding(materialId, {
      ...(patch.defaultNotePath === undefined ? {} : { defaultNotePath: patch.defaultNotePath }),
      ...(patch.defaultNoteId === undefined ? {} : { defaultNoteId: patch.defaultNoteId }),
      ...(patch.companionPaths === undefined ? {} : { companionPaths: [...patch.companionPaths] }),
      ...(patch.companionDocIds === undefined ? {} : { companionDocIds: [...patch.companionDocIds] }),
      ...(patch.expectedVersion === undefined ? {} : { expectedVersion: patch.expectedVersion }),
    })
  }

  // ───────────────────────── attachments ─────────────────────────

  async captureFrame(materialId: string, timeSec: number, expectedFingerprint?: string, notePath?: string) {
    const captured = await this.attachments.captureFrame(materialId, timeSec, expectedFingerprint)
    if (notePath !== undefined && notePath.trim() !== '') {
      const published = await this.attachments.publishForNote(notePath, [captured.digest])
      const relativePath = published.relativePaths[captured.digest]
      if (relativePath !== undefined) {
        return { ...captured, relativePath }
      }
    }
    return captured
  }

  // ───────────────────────── planning & jobs ─────────────────────────

  async plan(request: NotePlanRequest): Promise<NotePlanResult> {
    const prepared = await this.planner.prepare(request)
    this.#cachePlan(prepared)
    return prepared.plan
  }

  #cachePlan(prepared: PreparedNotePlan): void {
    const id = prepared.plan.planId
    if (this.#planCache.has(id)) this.#planCache.delete(id)
    this.#planCache.set(id, prepared)
    while (this.#planCache.size > MAX_CACHED_PLANS) {
      const oldest = this.#planCache.keys().next().value
      if (oldest === undefined) break
      this.#planCache.delete(oldest)
    }
  }

  async start(input: {
    readonly planId: string
    readonly planDigest: string
    readonly request?: NotePlanRequest
  }): Promise<NoteJobSnapshot> {
    let prepared = this.#planCache.get(input.planId)
    if (prepared === undefined && input.request !== undefined) {
      prepared = await this.planner.prepare(input.request)
      this.#cachePlan(prepared)
    }
    if (prepared === undefined) {
      throw new WorkspaceError('not_found', `未找到缓存的生成计划：${input.planId}，请先重新生成预览计划`)
    }
    if (prepared.plan.planDigest !== input.planDigest) {
      throw new WorkspaceError('conflict', '生成计划摘要已过期，请重新生成预览计划后再启动')
    }
    return this.jobs.start(prepared)
  }

  async status(jobId: string): Promise<NoteJobSnapshot | undefined> {
    return this.jobs.getStatus(jobId)
  }

  async listJobs(): Promise<NoteJobSnapshot[]> {
    return this.jobs.listJobs()
  }

  async cancel(jobId: string): Promise<NoteJobSnapshot | undefined> {
    return this.jobs.cancel(jobId)
  }

  async draft(jobId: string): Promise<NoteDraftView | undefined> {
    const snap = await this.jobs.getStatus(jobId)
    if (snap === undefined) return undefined
    return {
      jobId: snap.jobId,
      draftVersion: snap.draftVersion,
      phase: snap.phase,
      targetPath: snap.targetPath,
      outputMode: snap.outputMode,
      slots: snap.slots,
      evidence: snap.evidence,
      stagedAttachments: snap.stagedAttachments,
      ...(snap.invalidDropped === undefined ? {} : { invalidDropped: snap.invalidDropped }),
      ...(snap.noUpdateReason === undefined ? {} : { noUpdateReason: snap.noUpdateReason }),
    }
  }

  async propose(input: {
    readonly jobId: string
    readonly draftVersion: number
    readonly acceptedSlotIds: readonly string[]
  }): Promise<{ job: NoteJobSnapshot; proposal: ReviewProposal }> {
    return this.jobs.proposeDraft(input)
  }

  async revertSlot(noteId: string, slotId: string): Promise<{ proposal: ReviewProposal; patch: AppliedPatchRecord }> {
    return this.jobs.revertSlot(noteId, slotId)
  }

  async prepareProposalCommit(proposal: ReviewProposal): Promise<void> {
    await this.jobs.prepareProposalCommit(proposal)
  }

  async finishProposalCommit(proposal: ReviewProposal): Promise<void> {
    await this.jobs.finishProposalCommit(proposal)
  }

  // ───────────────────────── references ─────────────────────────

  async sources(params: {
    readonly path: string
    readonly line?: number
    readonly heading?: string
    readonly overlayText?: string
  }): Promise<NoteSourceHit[]> {
    return this.references.querySources(params)
  }

  async backlinks(params: {
    readonly materialId?: string
    readonly docPath?: string
    readonly tSec?: number
    readonly fromSec?: number
    readonly toSec?: number
    readonly overlay?: { readonly path: string; readonly text: string }
  }): Promise<NoteBacklinkHit[]> {
    return this.references.queryBacklinks({
      materialId: params.materialId,
      ...(params.tSec === undefined ? {} : { tSec: params.tSec }),
      ...(params.fromSec === undefined ? {} : { fromSec: params.fromSec }),
      ...(params.toSec === undefined ? {} : { toSec: params.toSec }),
      ...(params.overlay === undefined ? {} : { overlay: { path: params.overlay.path, text: params.overlay.text } }),
    })
  }

  async possibleSources(params: {
    readonly queryText: string
    readonly materialId?: string
    readonly limit?: number
  }): Promise<NoteBacklinkHit[]> {
    return this.references.findPossibleSources(params)
  }

  async rebuildRefs() {
    return this.references.rebuild()
  }

  // ───────────────────────── history & drafts ─────────────────────────

  async #resolveNoteId(notePathOrId: string): Promise<string> {
    const byId = await this.catalog.getDocById(notePathOrId).catch(() => undefined)
    if (byId !== undefined) return byId.docId
    const byPath = await this.catalog.getDocByPath(notePathOrId).catch(() => undefined)
    if (byPath !== undefined) return byPath.docId
    if (/^doc-[0-9a-f]{16}$/.test(notePathOrId)) return notePathOrId
    return (await this.catalog.ensureDocId(notePathOrId)).docId
  }

  async listHistory(notePathOrId: string): Promise<NoteHistoryVersion[]> {
    const noteId = await this.#resolveNoteId(notePathOrId)
    return this.history.listVersions(noteId)
  }

  async readHistory(notePathOrId: string, versionId: string): Promise<{ version: NoteHistoryVersion; content: string }> {
    const noteId = await this.#resolveNoteId(notePathOrId)
    const { meta, content } = await this.history.readVersion(noteId, versionId)
    return { version: meta, content }
  }

  async restoreHistory(
    notePathOrId: string,
    versionId: string,
    options?: { readonly expectedMtimeMs?: number; readonly expectedDigest?: string },
  ): Promise<{ path: string; versionId: string; backupVersionId?: string; size: number; mtimeMs: number; originalPath?: string }> {
    const noteId = await this.#resolveNoteId(notePathOrId)
    const target = await this.history.readVersion(noteId, versionId)
    // Always resolve the CURRENT path from the stable docId so restoring a renamed note NEVER writes back to its old path.
    const currentDoc = await this.catalog.getDocById(noteId)
    if (currentDoc === undefined || currentDoc.missing === true) {
      throw new WorkspaceError(
        'conflict',
        `笔记当前已不存在或已移出目录（快照原路径：${target.meta.path}），请先确认目标位置后再恢复`,
      )
    }
    const docPath = currentDoc.path

    let backupVersionId: string | undefined
    let currentMtimeMs: number | undefined
    try {
      const live = await this.#workspace.read(docPath, 'utf8')
      currentMtimeMs = live.mtimeMs
      if (options?.expectedMtimeMs !== undefined && live.mtimeMs !== options.expectedMtimeMs) {
        throw new WorkspaceError('conflict', `笔记已在磁盘上变更，无法恢复：${docPath}`)
      }
      if (options?.expectedDigest !== undefined && textHash(live.content) !== options.expectedDigest) {
        throw new WorkspaceError('conflict', `笔记摘要已变更，无法恢复：${docPath}`)
      }
      if (textHash(live.content) !== target.meta.digest) {
        const backup = await this.history.recordVersion(
          noteId,
          docPath,
          live.content,
          'restore_backup',
          `恢复至 ${versionId} 前的备份`,
        )
        backupVersionId = backup.versionId
      }
    } catch (error) {
      if (!(error instanceof WorkspaceError && error.code === 'not_found')) throw error
    }

    const written = await this.#workspace.write(docPath, target.content, {
      encoding: 'utf8',
      createDirs: true,
      ...(currentMtimeMs === undefined ? {} : { expectedMtimeMs: currentMtimeMs }),
    })
    await this.history.recordVersion(
      noteId,
      docPath,
      target.content,
      'restore',
      `恢复自 ${versionId}`,
    )
    await this.references.updateFile(docPath, target.content)
    return {
      path: docPath,
      versionId,
      ...(backupVersionId === undefined ? {} : { backupVersionId }),
      ...(target.meta.path !== docPath ? { originalPath: target.meta.path } : {}),
      size: written.size,
      mtimeMs: written.mtimeMs,
    }
  }

  async clearHistory(notePathOrId: string): Promise<{ removed: number }> {
    const noteId = await this.#resolveNoteId(notePathOrId)
    return this.history.clearHistory(noteId)
  }

  async saveDraft(input: {
    readonly windowId: string
    readonly path: string
    readonly baseDigest: string | null
    readonly text: string
  }): Promise<{ noteId: string; savedAt: number }> {
    if (input.path.trim() === '') {
      throw new TaskError('invalid_params', '草稿路径不能为空', { retryable: false })
    }
    const { docId: noteId } = await this.catalog.ensureDocId(input.path)
    const { savedAt } = await this.history.saveDraftSnapshot({
      windowId: input.windowId,
      noteId,
      path: input.path,
      baseDigest: input.baseDigest,
      text: input.text,
    })
    return { noteId, savedAt }
  }

  async listDrafts(windowId?: string) {
    return this.history.listDraftSnapshots(windowId)
  }

  async clearDraft(windowId: string, notePathOrId: string): Promise<void> {
    const noteId = await this.#resolveNoteId(notePathOrId)
    await this.history.clearDraftSnapshot(windowId, noteId)
  }

  // ───────────────────────── recovery & lifecycle ─────────────────────────

  async recoverTransactions(): Promise<{
    repaired: number
    cleaned: number
    skippedExternal: number
    interruptedJobs: number
  }> {
    const tx = await this.jobs.recoverTransactions()
    const interruptedJobs = await this.jobs.recoverInFlightJobs()
    return { ...tx, interruptedJobs }
  }

  #enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#opQueue.then(fn, fn)
    this.#opQueue = next.then(() => undefined, () => undefined)
    return next
  }

  async handleRename(from: string, to: string): Promise<void> {
    return this.#enqueueOp(async () => {
      await this.catalog.syncRename(from, to)
      await this.references.rebuild()
    })
  }

  async handleDelete(filePath: string): Promise<void> {
    return this.#enqueueOp(async () => {
      await this.catalog.syncDelete(filePath)
      await this.references.removeFile(filePath)
    })
  }

  async handleSaved(
    filePath: string,
    content: string,
    reason: 'manual_save' | 'autosave' | 'ai_approve' | 'restore_backup' | 'restore' = 'manual_save',
  ): Promise<void> {
    return this.#enqueueOp(async () => {
      const { docId: noteId } = await this.catalog.ensureDocId(filePath)
      await this.history.recordVersion(noteId, filePath, content, reason)
      await this.references.updateFile(filePath, content)
    })
  }

  async flush(): Promise<void> {
    await this.#opQueue.catch(() => undefined)
    await this.jobs.flush()
  }

  close(): void {
    this.#planCache.clear()
    this.jobs.close()
  }
}
