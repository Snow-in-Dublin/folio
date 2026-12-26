import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import type { AiBackend } from '../agent/ai-backend.ts'
import type { LearningPort } from '../learning/index.ts'
import { sameWorkspaceStamp } from '../gateway.ts'
import type { GatewayMethod, GatewayResult, ServerMessage, StaleWorkspaceData, WorkspaceStamp } from '../gateway.ts'
import type { ServiceRoutes } from '../transport/service-routes.ts'
import { userConfigDir, type SettingsStore } from '../settings/settings-store.ts'
import { ensureSampleWorkspace } from '../workspace/sample-workspace.ts'
import type { ReaderStateStore } from '../mcp/reader-state.ts'
import { CommitBarrier, HostRuntime, type WorkspaceScopeHandle } from './index.ts'
import { MaterialStore } from '../media/materials.ts'
import { createPreprocessService, type PreprocessService } from '../media/preprocess.ts'
import { PreprocessQueueStore } from '../media/preprocess-queue-store.ts'
import { AnnotationStore } from '../workspace/annotations.ts'
import { CollectionStore } from '../workspace/collections.ts'
import { Workspace, WorkspaceError } from '../workspace/workspace.ts'
import { samePath, type WorkspaceRegistry } from '../workspace/workspace-registry.ts'
import { WorkspaceStateStore } from '../workspace/workspace-state.ts'
import { pickFolder } from '../workspace/folder-picker.ts'
import { browseDirectories, canonicalPath, resolveWorkspaceRoot, workspaceIdForRoot, OPEN_ERRORS, WorkspaceSwitchError } from '../workspace/workspace-switch.ts'

const backendInstanceId = randomUUID()

/** The folder the gateway is serving right now. Replaced as a whole by a workspace switch. */
export interface WorkspaceBinding {
  workspace: Workspace
  materials: MaterialStore
  preprocess: PreprocessService
  annotations: AnnotationStore
  collections: CollectionStore
  trusted: boolean
}

export interface CoordinatorOptions {
  workspace: Workspace
  backend: AiBackend
  reader: ReaderStateStore
  host?: HostRuntime
  settings?: SettingsStore
  materials?: MaterialStore
  preprocess?: PreprocessService
  learning?: LearningPort
  registry: WorkspaceRegistry
  stateStore?: WorkspaceStateStore
  preprocessQueueStore?: PreprocessQueueStore
  trustInitialWorkspace?: boolean
  onRebind?: (binding: WorkspaceBinding) => void
  log?: (message: string) => void
}

interface Events {
  broadcast(message: ServerMessage): void
  beforeSwitch(): void
  changed(): void
}

export class WorkspaceCoordinator {
  readonly #events: Events
  readonly #host: HostRuntime
  readonly #ownsHost: boolean
  readonly #barrier = new CommitBarrier()
  /** The folder being served. Handlers read this on every request so a switch is visible immediately. */
  #binding: WorkspaceBinding
  #scopeHandle: WorkspaceScopeHandle
  #stamp: WorkspaceStamp
  get workspace(): Workspace {
    return this.#binding.workspace
  }

  get host(): HostRuntime {
    return this.#host
  }

  get activeScope(): WorkspaceScopeHandle {
    return this.#scopeHandle
  }

  get commitBarrier(): CommitBarrier {
    return this.#barrier
  }

  readonly #backend: AiBackend
  readonly #learning: LearningPort | undefined
  readonly #reader: ReaderStateStore
  readonly #settings: SettingsStore | undefined
  readonly #registry: WorkspaceRegistry
  readonly #stateStore: WorkspaceStateStore
  readonly #preprocessQueueStore: PreprocessQueueStore
  readonly #onRebind: ((binding: WorkspaceBinding) => void) | undefined
  #switchQueue: Promise<unknown> = Promise.resolve()
  #preprocessClosed: Promise<void> = Promise.resolve()
  /** Resolves after `close()` has stopped the pipeline runner. */
  get preprocessClosed(): Promise<void> {
    return this.#preprocessClosed
  }
  readonly #log: (message: string) => void
  /** Tail of the per-material queue that serialises `materials/remove` against `preprocess/start`. */
  readonly #materialOps = new Map<string, Promise<unknown>>()

  get binding(): Readonly<WorkspaceBinding> { return this.#binding }
  get stamp(): WorkspaceStamp { return this.#stamp }

  constructor(options: CoordinatorOptions, events: Events) {
    this.#events = events
    this.#host = options.host ?? new HostRuntime()
    this.#ownsHost = options.host === undefined
    this.#log = options.log ?? (() => undefined)
    this.#backend = options.backend
    this.#learning = options.learning
    this.#reader = options.reader
    this.#settings = options.settings
    this.#registry = options.registry
    this.#stateStore = options.stateStore ?? new WorkspaceStateStore()
    this.#preprocessQueueStore = options.preprocessQueueStore ?? new PreprocessQueueStore()
    this.#onRebind = options.onRebind
    const initialTrusted = options.trustInitialWorkspace !== false
    const initialWorkspaceId = workspaceIdForRoot(options.workspace.root)
    this.#stamp = { workspaceId: initialWorkspaceId, workspaceEpoch: 1, backendInstanceId }
    const materials = options.materials ?? new MaterialStore(options.workspace)
    const getAsrConfig = async () => options.settings?.readAsrConfig()
    const preprocess = options.preprocess ?? createPreprocessService({
      workspace: options.workspace,
      workspaceId: initialWorkspaceId,
      materials,
      backend: options.backend,
      queueStore: this.#preprocessQueueStore,
      trusted: initialTrusted,
      getAsrConfig,
      ...(options.learning === undefined ? {} : { learning: options.learning }),
      ...(options.log === undefined ? {} : { log: options.log }),
    })
    this.#binding = {
      workspace: options.workspace,
      materials,
      preprocess,
      annotations: new AnnotationStore(options.workspace.root),
      collections: new CollectionStore(options.workspace.root),
      trusted: initialTrusted,
    }
    if (!this.#binding.trusted) this.#settings?.rebind(options.workspace, false)
    this.#scopeHandle = this.#mountScope(options.workspace, materials, preprocess, this.#stamp)
  }

  #mountScope(workspace: Workspace, materials: MaterialStore, preprocess: PreprocessService, stamp: WorkspaceStamp): WorkspaceScopeHandle {
    return this.#host.mountWorkspaceScope({
      workspace,
      materials,
      preprocess,
      reader: this.#reader,
      onPreprocessEvent: status => this.#events.broadcast({ type: 'preprocess/progress', ...stamp, status }),
      onPreprocessQueueEvent: queue => this.#events.broadcast({
        type: 'preprocess/queue/changed',
        ...stamp,
        revision: queue.revision,
        ...(queue.eventSeq === undefined ? {} : { eventSeq: queue.eventSeq }),
        queue,
      }),
      onTranscriptChanged: (id, revision) => this.#events.broadcast({ type: 'materials/transcriptChanged', id, revision }),
      log: this.#log,
    })
  }

  close(): void {
    const scopeDispose = this.#scopeHandle.dispose()
    this.#preprocessClosed = this.#ownsHost
      ? scopeDispose.then(() => this.#host.stop())
      : scopeDispose
  }

  routes(): ServiceRoutes<Extract<GatewayMethod, `workspace/${string}`>> {
    return {
      'workspace/browse': async (_conn, params) => browseDirectories(params.path),
      'workspace/mkdir': async (_conn, params) => {
        const parentReal = await resolveWorkspaceRoot(params.parent)
        const name = params.name.trim()
        if (name === '' || name === '.' || name === '..' || /[/\\\0]/.test(name)) {
          throw new WorkspaceSwitchError('invalid_path', '文件夹名称不合法')
        }
        const target = path.join(parentReal, name)
        const { mkdir } = await import('node:fs/promises')
        await mkdir(target, { recursive: false })
        return { path: target }
      },
      'workspace/createSample': async (_conn, params) => {
        const dir = await ensureSampleWorkspace(userConfigDir(), params.locale ?? 'zh-CN')
        return { path: dir }
      },
      'workspace/pick': async () => {
        const root = this.workspace.root
        const initial = path.basename(root).startsWith('folio-unbound-') ? homedir() : root
        return pickFolder({ initial, log: this.#log })
      },
      'workspace/validate': async (_conn, params) => {
        const real = await resolveWorkspaceRoot(params.path)
        return { path: real, workspaceId: workspaceIdForRoot(real) }
      },
      'workspace/open': async (_conn, params) => this.#queueSwitch(() => this.#openWorkspaceNow(params.path, params)),
      'workspace/recent': async () => this.#recent(),
      'workspace/forget': async (_conn, params) => {
        await this.#registry.forget(params.path, params.revokeTrust === undefined ? {} : { revokeTrust: params.revokeTrust })
        return {}
      },
      'workspace/untrust': async (_conn, params) => this.#queueSwitch(() => this.#revokeTrustPath(params.path)),
      'workspace/trust': async (_conn, params) => this.#queueSwitch(() => this.#setTrust(params.trusted, params)),
      'workspace/state/get': async () => {
        const workspaceId = this.#stamp.workspaceId
        return { workspaceId, state: await this.#stateStore.get(workspaceId) }
      },
      'workspace/state/set': async (_conn, params) => {
        const { workspaceId, workspaceEpoch: _e, backendInstanceId: _b, ...patch } = params
        const state = await this.commit(params, () => this.#stateStore.patch(workspaceId, patch))
        return { state }
      },
    }
  }

  assertStamp(stamp: WorkspaceStamp): void {
    const current = this.#stamp
    if (!sameWorkspaceStamp(stamp, current)) {
      const data: StaleWorkspaceData = { current }
      throw new WorkspaceError('stale_workspace', 'workspace binding has changed', data)
    }
  }

  async commit<T>(stamp: WorkspaceStamp, operation: () => Promise<T>): Promise<T> {
    // Pending operations may resume on the old binding if switch preparation fails.
    return this.#barrier.run(() => {
      this.assertStamp(stamp)
      return operation()
    })
  }

  async #recent(): Promise<GatewayResult<'workspace/recent'>> {
    const read = await this.#registry.read()
    return {
      recent: read.data.recent.map(row => ({
        path: row.path,
        name: path.basename(row.path),
        lastOpened: row.lastOpened,
        trusted: this.#registry.isTrusted(read.data, row.path),
      })),
      ...(read.error === undefined ? {} : { errors: [read.error] }),
    }
  }

  /**
   * Transitions once from true unbound startup mode into the first real workspace
   * without bumping epoch or registering the temporary placeholder anchor.
   */
  async bindInitial(target: string, trusted: boolean): Promise<GatewayResult<'workspace/open'>> {
    return this.#queueSwitch(async () => {
      const real = await resolveWorkspaceRoot(target)
      const workspaceId = workspaceIdForRoot(real)
      const release = this.#barrier.stopAdmission()
      let previousScope: WorkspaceScopeHandle | undefined
      try {
        await this.#barrier.drain()
        const nextWorkspace = await Workspace.open(real)
        if (nextWorkspace.root !== real) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
        const nextMaterials = MaterialStore.for(nextWorkspace)
        const nextStamp: WorkspaceStamp = { workspaceId, workspaceEpoch: 1, backendInstanceId }
        const nextPreprocess = createPreprocessService({
          workspace: nextWorkspace,
          workspaceId,
          materials: nextMaterials,
          backend: this.#backend,
          queueStore: this.#preprocessQueueStore,
          trusted,
          getAsrConfig: async () => this.#settings?.readAsrConfig(),
          ...(this.#learning === undefined ? {} : { learning: this.#learning }),
          log: this.#log,
        })
        this.#events.beforeSwitch()
        previousScope = this.#scopeHandle
        previousScope.detachSync()
        this.#stamp = nextStamp
        this.#scopeHandle = this.#mountScope(nextWorkspace, nextMaterials, nextPreprocess, nextStamp)
        this.#binding = {
          workspace: nextWorkspace,
          materials: nextMaterials,
          preprocess: nextPreprocess,
          annotations: new AnnotationStore(nextWorkspace.root),
          collections: new CollectionStore(nextWorkspace.root),
          trusted,
        }
        this.#settings?.rebind(nextWorkspace, trusted)
        this.#backend.setCwd(real)
        try {
          this.#onRebind?.(this.#binding)
        } catch (error) {
          this.#log(`workspace initial bind listener: ${String(error)}`)
        }
      } finally {
        release()
      }
      await Promise.all([
        previousScope?.dispose() ?? Promise.resolve(),
        this.#registry.remember(real, trusted).catch(error => this.#log(`workspace registry: ${String(error)}`)),
      ])
      return { path: real, name: this.workspace.name, trust: trusted ? 'trusted' : 'untrusted', ...this.#stamp }
    })
  }

  /** Second call waits for the first. A failure leaves the previous folder in place. */
  #queueSwitch<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#switchQueue.then(operation)
    this.#switchQueue = run.catch(() => undefined)
    return run
  }

  async #openWorkspaceNow(target: string, stamp: WorkspaceStamp): Promise<GatewayResult<'workspace/open'>> {
    this.assertStamp(stamp)
    const real = await resolveWorkspaceRoot(target)
    const workspaceId = workspaceIdForRoot(real)
    if (workspaceId === this.#stamp.workspaceId) {
      await this.#registry.remember(real, this.#binding.trusted)
      return { path: real, name: this.workspace.name, trust: this.#binding.trusted ? 'trusted' : 'untrusted', ...this.#stamp }
    }
    const previous = this.#binding
    if (previous.preprocess.busy()) throw new WorkspaceSwitchError('busy', OPEN_ERRORS.busy)
    const workspaceEpoch = this.#stamp.workspaceEpoch + 1
    if (!Number.isSafeInteger(workspaceEpoch)) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
    let trusted = false
    try {
      const recorded = await this.#registry.read()
      const known = this.#registry.isTrusted(recorded.data, real)
      const user = await this.#settings?.view()
      const defaultTrust = user?.user.workspace?.defaultTrust === true
      trusted = known || defaultTrust
    } catch (error) {
      if (error instanceof WorkspaceSwitchError) throw error
      throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
    }
    const release = this.#barrier.stopAdmission()
    let previousScope: WorkspaceScopeHandle | undefined
    try {
      await this.#barrier.drain()
      if (previous.preprocess.busy()) throw new WorkspaceSwitchError('busy', OPEN_ERRORS.busy)
      const verified = await resolveWorkspaceRoot(target)
      if (verified !== real) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
      const nextWorkspace = await Workspace.open(real)
      if (nextWorkspace.root !== real) throw new WorkspaceSwitchError('invalid_path', OPEN_ERRORS.invalid)
      const nextMaterials = MaterialStore.for(nextWorkspace)
      const nextStamp: WorkspaceStamp = { workspaceId, workspaceEpoch, backendInstanceId }
      const nextPreprocess = createPreprocessService({
        workspace: nextWorkspace,
        workspaceId,
        materials: nextMaterials,
        backend: this.#backend,
        queueStore: this.#preprocessQueueStore,
        trusted,
        getAsrConfig: async () => this.#settings?.readAsrConfig(),
        ...(this.#learning === undefined ? {} : { learning: this.#learning }),
        log: this.#log,
      })
      this.#events.beforeSwitch()
      previousScope = this.#scopeHandle
      // Dispose the old Cordis ForkScope synchronously so watcher, listeners, timers and reader bindings clear before binding the next workspace.
      previousScope.detachSync()
      this.#stamp = nextStamp
      this.#scopeHandle = this.#mountScope(nextWorkspace, nextMaterials, nextPreprocess, nextStamp)
      this.#binding = {
        workspace: nextWorkspace,
        materials: nextMaterials,
        preprocess: nextPreprocess,
        annotations: new AnnotationStore(nextWorkspace.root),
        collections: new CollectionStore(nextWorkspace.root),
        trusted,
      }
      this.#settings?.rebind(nextWorkspace, trusted)
      this.#backend.setCwd(real)
      try {
        this.#onRebind?.(this.#binding)
      } catch (error) {
        this.#log(`workspace rebind listener: ${String(error)}`)
      }
      this.#events.changed()
    } finally {
      release()
    }
    // The new binding is authoritative. Async scope disposal and AI lifecycle transitions run next.
    await Promise.all([
      previousScope?.dispose() ?? Promise.resolve(),
      this.#registry.remember(real, trusted).catch(error => this.#log(`workspace registry: ${String(error)}`)),
      this.#applyBackendTrust(trusted),
    ])
    return { path: real, name: this.workspace.name, trust: trusted ? 'trusted' : 'untrusted', ...this.#stamp }
  }

  async #applyBackendTrust(trusted: boolean): Promise<void> {
    try {
      if (trusted) await this.#backend.restart()
      else {
        await this.#backend.stop()
        this.#backend.markUntrusted()
      }
    } catch (error) {
      this.#log(`workspace backend transition: ${String(error)}`)
      this.#backend.reportLifecycleFailure()
    }
  }

  async #setTrust(trusted: boolean, stamp: WorkspaceStamp): Promise<GatewayResult<'workspace/trust'>> {
    this.assertStamp(stamp)
    const root = this.workspace.root
    await this.#registry.setTrusted(root, trusted)
    if (trusted === this.#binding.trusted) return { path: root, trust: trusted ? 'trusted' : 'untrusted' }
    this.#binding = { ...this.#binding, trusted }
    this.#settings?.rebind(this.workspace, trusted)
    await this.#binding.preprocess.setTrusted(trusted)
    await this.#applyBackendTrust(trusted)
    this.#events.changed()
    return { path: root, trust: trusted ? 'trusted' : 'untrusted' }
  }

  async #revokeTrustPath(target: string): Promise<GatewayResult<'workspace/untrust'>> {
    const resolved = await canonicalPath(target)
    await this.#registry.revokeTrust(resolved)
    if (resolved !== target) await this.#registry.revokeTrust(target)
    const isCurrent = samePath(resolved, this.workspace.root)
    if (isCurrent) {
      await this.#setTrust(false, this.#stamp)
    }
    return { path: resolved, currentUntrusted: isCurrent }
  }

  /**
   * Runs `operation` after any earlier remove/start for the same material has settled, so a
   * delete cannot slip between another tab's start check and the job being queued.
   */
  perMaterial<T>(materialId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.#materialOps.get(materialId) ?? Promise.resolve()
    const next = previous.then(operation, operation)
    const tail = next.catch(() => undefined)
    this.#materialOps.set(materialId, tail)
    void tail.then(() => {
      if (this.#materialOps.get(materialId) === tail) this.#materialOps.delete(materialId)
    })
    return next
  }

}
