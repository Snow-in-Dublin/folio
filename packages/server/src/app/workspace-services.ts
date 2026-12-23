import type { AiBackend } from '../agent/ai-backend.ts'
import type { LearningService } from '../learning/index.ts'
import type { IsolatedAcpV2LearningRunner } from '../learning/learning-runner.ts'
import type { MaterialStore } from '../media/materials.ts'
import { NotesService } from '../notes/service.ts'
import type { NotesServiceOptions } from '../notes/service.ts'
import { FileCatalogService } from '../search/catalog.ts'
import { WorkspaceSearchService } from '../search/content.ts'
import type { Gateway } from '../transport/ws-gateway.ts'
import { UploadService } from '../uploads/service.ts'
import type { Workspace } from '../workspace/workspace.ts'

export interface WorkspaceServicesOptions {
  gateway: Gateway
  backend: AiBackend
  learning: LearningService
  runner: IsolatedAcpV2LearningRunner
}

interface Mounted {
  fileCatalog: FileCatalogService
  search: WorkspaceSearchService
  uploads: UploadService
  notes: NotesService
  stopEvents(): void
}

/** The services that belong to one open workspace. Mounting another workspace replaces them all. */
export class WorkspaceServices {
  readonly #options: WorkspaceServicesOptions
  #mounted: Mounted | undefined

  constructor(options: WorkspaceServicesOptions) {
    this.#options = options
  }

  get fileCatalog(): FileCatalogService | undefined {
    return this.#mounted?.fileCatalog
  }

  get search(): WorkspaceSearchService | undefined {
    return this.#mounted?.search
  }

  get uploads(): UploadService | undefined {
    return this.#mounted?.uploads
  }

  get notes(): NotesService | undefined {
    return this.#mounted?.notes
  }

  mount({ workspace, materials }: { workspace: Workspace; materials: MaterialStore }): void {
    this.#release()
    const { gateway, backend, learning } = this.#options
    const fileCatalog = new FileCatalogService(workspace, { workspaceId: gateway.stamp.workspaceId, materials })
    const search = new WorkspaceSearchService(workspace, { catalog: fileCatalog, materials })
    const uploads = new UploadService({ workspaceRoot: workspace.root, getActiveStamp: () => gateway.stamp })
    const stopUploads = uploads.onProgress(item => gateway.broadcastUploadProgress(item))
    void uploads.sweepStaging().catch(() => undefined)
    const notes = new NotesService({
      workspace,
      materials,
      learning,
      reviews: gateway.reviews,
      getGeneration: () => backend.generation,
      runPrompt: this.#runPrompt,
    })
    const stopNotes = notes.onJobEvent(job => gateway.broadcastNoteJob(job))
    void notes.recoverTransactions().catch(() => undefined)
    this.#mounted = {
      fileCatalog,
      search,
      uploads,
      notes,
      stopEvents: () => {
        stopNotes()
        stopUploads()
      },
    }
  }

  /** Stops uploads and waits until pending note writes are on disk. */
  async close(): Promise<void> {
    const mounted = this.#mounted
    if (mounted === undefined) return
    this.#mounted = undefined
    mounted.stopEvents()
    await mounted.uploads.dispose()
    mounted.fileCatalog.dispose()
    await mounted.notes.flush()
    mounted.notes.close()
  }

  #release(): void {
    const mounted = this.#mounted
    if (mounted === undefined) return
    mounted.stopEvents()
    mounted.notes.close()
    void mounted.uploads.dispose().catch(() => undefined)
    mounted.fileCatalog.dispose()
    this.#mounted = undefined
  }

  readonly #runPrompt: NonNullable<NotesServiceOptions['runPrompt']> = async req => {
    const res = await this.#options.runner.runPrompt(
      {
        purpose: 'task',
        systemPrompt: req.systemPrompt,
        content: [
          { type: 'text', text: req.userText },
          ...(req.images ?? []).map(img => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType })),
        ],
        ...(req.model === undefined ? {} : { model: req.model }),
        ...(req.reasoningEffort === undefined ? {} : { reasoningEffort: req.reasoningEffort as never }),
        disableTools: true,
      },
      req.signal,
    )
    return { text: res.text, ...(req.model === undefined ? {} : { model: req.model }) }
  }
}
