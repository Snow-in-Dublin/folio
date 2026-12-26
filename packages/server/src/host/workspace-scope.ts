import type { Context, ForkScope } from '@cordisjs/core'
import { MaterialStore } from '../media/materials.ts'
import type { PreprocessService } from '../media/preprocess.ts'
import type { ReaderStateStore } from '../mcp/reader-state.ts'
import type { Workspace } from '../workspace/workspace.ts'

/**
 * Coordinates write admission during workspace switches:
 *   1. `stopAdmission()` pauses new mutations before they can enter;
 *   2. `drain()` awaits every already-admitted in-flight mutation;
 *   3. caller swaps the workspace binding and disposes the old Cordis scope;
 *   4. `release()` lets queued callers wake up and fail cleanly on `stale_workspace`
 *      (or proceed on the old binding if switch preparation aborted before swap).
 */
export class CommitBarrier {
  #blockedCount = 0
  #gate: Promise<void> | undefined
  #unblock: (() => void) | undefined
  readonly #inflight = new Set<Promise<unknown>>()

  get blocked(): boolean {
    return this.#blockedCount > 0
  }

  get inFlight(): number {
    return this.#inflight.size
  }

  /** Stops new mutations from entering until the returned release callback runs. */
  stopAdmission(): () => void {
    this.#blockedCount += 1
    if (this.#gate === undefined) {
      this.#gate = new Promise<void>(resolve => {
        this.#unblock = resolve
      })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.#blockedCount = Math.max(0, this.#blockedCount - 1)
      if (this.#blockedCount === 0 && this.#unblock !== undefined) {
        const unblock = this.#unblock
        this.#gate = undefined
        this.#unblock = undefined
        unblock()
      }
    }
  }

  /** Waits until all mutations admitted before `stopAdmission()` have settled. */
  async drain(): Promise<void> {
    while (this.#inflight.size > 0) {
      const snapshot = [...this.#inflight]
      await Promise.allSettled(snapshot)
      // Once admission is blocked, no new commits can join; if unblocked, loop finishes once empty.
      if (!this.blocked) break
    }
  }

  /** Runs `operation` once admission is open, tracking it in the drain set until completion. */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    while (this.#gate !== undefined) await this.#gate
    const task = Promise.resolve().then(operation)
    this.#inflight.add(task)
    try {
      return await task
    } finally {
      this.#inflight.delete(task)
    }
  }
}

export interface WorkspaceScopeConfig {
  readonly workspace: Workspace
  readonly materials: MaterialStore
  readonly preprocess: PreprocessService
  readonly reader: ReaderStateStore
  readonly onPreprocessEvent: (status: Parameters<Parameters<PreprocessService['onEvent']>[0]>[0]) => void
  readonly onPreprocessQueueEvent?: (queue: Parameters<Parameters<PreprocessService['onQueueEvent']>[0]>[0]) => void
  readonly onTranscriptChanged: (id: string, revision: string) => void
  readonly log: (message: string) => void
  readonly onEffectDelta: (delta: number) => void
  readonly onTimerDelta: (delta: number) => void
  readonly onScopeDetached: () => void
  readonly onBindContext: (ctx: Context) => void
}

/**
 * Cordis plugin hosting one active workspace's synchronous lifecycle resources:
 * watcher (`workspace.close()`), preprocess & transcript listeners, reader/MCP bindings,
 * and any workspace-scoped timers. Disposing the ForkScope deterministically cleans all of them.
 */
export const workspaceScopePlugin = {
  name: 'folio-workspace-scope',
  reusable: true,
  apply(ctx: Context, config: WorkspaceScopeConfig): void {
    config.onBindContext(ctx)

    // Track workspace file watcher disposal.
    config.onEffectDelta(1)
    ctx.effect(() => () => {
      config.onEffectDelta(-1)
      config.workspace.close()
    })

    // Track preprocess progress & queue listener disposal as one workspace effect.
    const stopPreprocess = config.preprocess.onEvent(config.onPreprocessEvent)
    const stopQueue = config.onPreprocessQueueEvent === undefined
      ? undefined
      : config.preprocess.onQueueEvent(config.onPreprocessQueueEvent)
    config.onEffectDelta(1)
    ctx.effect(() => () => {
      config.onEffectDelta(-1)
      stopPreprocess()
      stopQueue?.()
    })

    // Track material transcript listener disposal.
    const stopTranscript = config.materials.onTranscript(config.onTranscriptChanged)
    config.onEffectDelta(1)
    ctx.effect(() => () => {
      config.onEffectDelta(-1)
      stopTranscript()
    })

    // Clear per-workspace MCP/session reader bindings whenever this workspace scope exits.
    config.onEffectDelta(1)
    ctx.effect(() => () => {
      config.onEffectDelta(-1)
      config.reader.clear()
      config.onScopeDetached()
    })
  },
}

/** Handle to one mounted Cordis workspace scope (`rootCtx -> workspaceScope`). */
export class WorkspaceScopeHandle {
  readonly workspace: Workspace
  readonly materials: MaterialStore
  readonly preprocess: PreprocessService
  readonly #fork: ForkScope<Context>
  readonly #ctx: Context
  readonly #log: (message: string) => void
  readonly #onEffectDelta: (delta: number) => void
  readonly #onTimerDelta: (delta: number) => void
  #detached = false
  #disposePromise: Promise<void> | undefined

  constructor(options: {
    workspace: Workspace
    materials: MaterialStore
    preprocess: PreprocessService
    fork: ForkScope<Context>
    ctx: Context
    log: (message: string) => void
    onEffectDelta: (delta: number) => void
    onTimerDelta: (delta: number) => void
  }) {
    this.workspace = options.workspace
    this.materials = options.materials
    this.preprocess = options.preprocess
    this.#fork = options.fork
    this.#ctx = options.ctx
    this.#log = options.log
    this.#onEffectDelta = options.onEffectDelta
    this.#onTimerDelta = options.onTimerDelta
  }

  get isActive(): boolean {
    return !this.#detached && this.#fork.isActive
  }

  /** Registers an arbitrary cleanup effect tied to this workspace's lifetime. */
  registerEffect(cleanup: () => void): () => void {
    if (!this.isActive) {
      cleanup()
      return () => undefined
    }
    let done = false
    this.#onEffectDelta(1)
    const release = (): void => {
      if (done) return
      done = true
      this.#onEffectDelta(-1)
      cleanup()
    }
    const dispose = this.#ctx.effect(() => release)
    return () => {
      dispose()
      release()
    }
  }

  /** Registers an interval timer owned by this workspace scope; cleared automatically on dispose. */
  setInterval(fn: () => void, ms: number): () => void {
    if (!this.isActive) return () => undefined
    this.#onTimerDelta(1)
    let active = true
    const timer = setInterval(fn, ms)
    timer.unref()
    const clear = (): void => {
      if (!active) return
      active = false
      clearInterval(timer)
      this.#onTimerDelta(-1)
    }
    const dispose = this.#ctx.effect(() => clear)
    return () => {
      dispose()
      clear()
    }
  }

  /** Registers a one-shot timeout owned by this workspace scope; cleared automatically on dispose. */
  setTimeout(fn: () => void, ms: number): () => void {
    if (!this.isActive) return () => undefined
    this.#onTimerDelta(1)
    let active = true
    const clear = (): void => {
      if (!active) return
      active = false
      clearTimeout(timer)
      this.#onTimerDelta(-1)
    }
    const timer = setTimeout(() => {
      if (!active) return
      active = false
      this.#onTimerDelta(-1)
      fn()
    }, ms)
    timer.unref()
    const dispose = this.#ctx.effect(() => clear)
    return () => {
      dispose()
      clear()
    }
  }

  /**
   * Synchronously disposes the Cordis ForkScope (closes watcher, unsubscribes listeners,
   * clears scope timers and reader bindings) so the replacement scope starts with zero overlap.
   */
  detachSync(): void {
    if (this.#detached) return
    this.#detached = true
    this.#fork.dispose()
  }

  /**
   * Full teardown: synchronously detaches Cordis effects and awaits async pipeline shutdown
   * before releasing the MaterialStore. Safe to call multiple times.
   */
  dispose(): Promise<void> {
    this.detachSync()
    if (this.#disposePromise === undefined) {
      this.#disposePromise = this.preprocess
        .close()
        .catch(error => this.#log(`preprocess close: ${String(error)}`))
        .finally(() => {
          MaterialStore.release(this.workspace)
        })
    }
    return this.#disposePromise
  }
}
