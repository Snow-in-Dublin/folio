import { Context } from '@cordisjs/core'
import type { MaterialStore } from '../media/materials.ts'
import type { PreprocessService } from '../media/preprocess.ts'
import type { ReaderStateStore } from '../mcp/reader-state.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { WorkspaceScopeHandle, workspaceScopePlugin } from './workspace-scope.ts'

export { CommitBarrier, WorkspaceScopeHandle } from './workspace-scope.ts'

export interface HostMetrics {
  readonly rootActive: boolean
  readonly activeWorkspaceScopes: number
  readonly disposedWorkspaceScopes: number
  readonly activeRootEffects: number
  readonly activeWorkspaceEffects: number
  readonly activeWorkspaceTimers: number
}

export interface MountWorkspaceOptions {
  readonly workspace: Workspace
  readonly materials: MaterialStore
  readonly preprocess: PreprocessService
  readonly reader: ReaderStateStore
  readonly onPreprocessEvent: (status: Parameters<Parameters<PreprocessService['onEvent']>[0]>[0]) => void
  readonly onPreprocessQueueEvent?: (queue: Parameters<Parameters<PreprocessService['onQueueEvent']>[0]>[0]) => void
  readonly onTranscriptChanged: (id: string, revision: string) => void
  readonly log?: (message: string) => void
}

/**
 * Two-layer Cordis host (`rootCtx -> workspaceScope`).
 *
 * Intentionally avoids creating a `connectionScope`: WebSocket connections stay lightweight
 * plain records in Gateway, while long-lived server resources live on `rootCtx` and
 * directory-bound resources live in a disposable `WorkspaceScopeHandle`.
 */
export class HostRuntime {
  readonly rootCtx: Context
  #rootActive = true
  #activeWorkspaceScopes = 0
  #disposedWorkspaceScopes = 0
  #activeRootEffects = 0
  #activeWorkspaceEffects = 0
  #activeWorkspaceTimers = 0
  readonly #scopes = new Set<WorkspaceScopeHandle>()

  constructor() {
    this.rootCtx = new Context()
  }

  /** Registers a server-lifetime cleanup effect on `rootCtx`. */
  registerRootEffect(cleanup: () => void): () => void {
    if (!this.#rootActive) {
      cleanup()
      return () => undefined
    }
    let done = false
    this.#activeRootEffects += 1
    const release = (): void => {
      if (done) return
      done = true
      this.#activeRootEffects -= 1
      cleanup()
    }
    const dispose = this.rootCtx.effect(() => release)
    return () => {
      dispose()
      release()
    }
  }

  /** Registers a server-lifetime interval timer on `rootCtx` (e.g. WebSocket ping). */
  setRootInterval(fn: () => void, ms: number): () => void {
    const timer = setInterval(fn, ms)
    timer.unref()
    return this.registerRootEffect(() => clearInterval(timer))
  }

  /** Mounts one Cordis ForkScope for an active workspace binding. */
  mountWorkspaceScope(options: MountWorkspaceOptions): WorkspaceScopeHandle {
    let scopeCtx: Context | undefined
    let countedDispose = false
    // Set once the handle exists: the scope can detach while it is still being mounted.
    let handleRef: WorkspaceScopeHandle | undefined = undefined
    this.#activeWorkspaceScopes += 1
    const fork = this.rootCtx.plugin(workspaceScopePlugin, {
      workspace: options.workspace,
      materials: options.materials,
      preprocess: options.preprocess,
      reader: options.reader,
      onPreprocessEvent: options.onPreprocessEvent,
      ...(options.onPreprocessQueueEvent === undefined ? {} : { onPreprocessQueueEvent: options.onPreprocessQueueEvent }),
      onTranscriptChanged: options.onTranscriptChanged,
      log: options.log ?? (() => undefined),
      onEffectDelta: delta => {
        this.#activeWorkspaceEffects += delta
      },
      onTimerDelta: delta => {
        this.#activeWorkspaceTimers += delta
      },
      onScopeDetached: () => {
        if (countedDispose) return
        countedDispose = true
        this.#activeWorkspaceScopes -= 1
        this.#disposedWorkspaceScopes += 1
        if (handleRef !== undefined) this.#scopes.delete(handleRef)
      },
      onBindContext: ctx => {
        scopeCtx = ctx
      },
    })
    const handle = new WorkspaceScopeHandle({
      workspace: options.workspace,
      materials: options.materials,
      preprocess: options.preprocess,
      fork,
      ctx: scopeCtx ?? fork.ctx,
      log: options.log ?? (() => undefined),
      onEffectDelta: delta => {
        this.#activeWorkspaceEffects += delta
      },
      onTimerDelta: delta => {
        this.#activeWorkspaceTimers += delta
      },
    })
    handleRef = handle
    if (!countedDispose) this.#scopes.add(handle)
    return handle
  }

  /** Stops every mounted workspace scope and the root Cordis context. Safe to call twice. */
  async stop(): Promise<void> {
    if (!this.#rootActive) return
    this.#rootActive = false
    const scopes = [...this.#scopes]
    this.#scopes.clear()
    await Promise.allSettled(scopes.map(scope => scope.dispose()))
    await this.rootCtx.stop()
  }

  /** Live resource counters for leak assertions and diagnostics. */
  metrics(): HostMetrics {
    return {
      rootActive: this.#rootActive,
      activeWorkspaceScopes: this.#activeWorkspaceScopes,
      disposedWorkspaceScopes: this.#disposedWorkspaceScopes,
      activeRootEffects: this.#activeRootEffects,
      activeWorkspaceEffects: this.#activeWorkspaceEffects,
      activeWorkspaceTimers: this.#activeWorkspaceTimers,
    }
  }
}
