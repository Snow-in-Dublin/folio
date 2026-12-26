import type { GatewayMethod, ServerMessage } from '../gateway.ts'
import { MaterialStoreError } from './materials.ts'
import { WorkspaceSwitchError } from '../workspace/workspace-switch.ts'
import type { WorkspaceCoordinator } from '../host/workspace-coordinator.ts'
import type { ServiceRoutes } from '../transport/service-routes.ts'

export class PreprocessRoutes {
  readonly #scope: WorkspaceCoordinator
  readonly #broadcast: (message: ServerMessage) => void

  constructor(scope: WorkspaceCoordinator, broadcast: (message: ServerMessage) => void) {
    this.#scope = scope
    this.#broadcast = broadcast
  }

  /** Acquires `perMaterial` locks in stable sorted order to avoid deadlocks across overlapping batches. */
  #withSortedMaterialLocks<T>(ids: readonly string[], operation: () => Promise<T>): Promise<T> {
    const uniqueSorted = [...new Set(ids)].sort()
    const run = (index: number): Promise<T> => {
      const id = uniqueSorted[index]
      if (id === undefined) return operation()
      return this.#scope.perMaterial(id, () => run(index + 1))
    }
    return run(0)
  }

  routes(): ServiceRoutes<Extract<GatewayMethod, `preprocess/${string}`>> {
    return {
      'preprocess/start': async (_conn, params) => {
        const stamp = this.#scope.stamp
        return this.#scope.perMaterial(params.materialId, () => this.#scope.commit(stamp, async () => {
          if (!this.#scope.binding.trusted) throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能开始预处理')
          const material = await this.#scope.binding.materials.get(params.materialId)
          if (material === undefined) throw new MaterialStoreError('not_found', `no such material: ${params.materialId}`)
          let effectiveExpectedRevision = params.expectedTranscriptRevision
          if (material.stale) {
            if (effectiveExpectedRevision !== undefined && effectiveExpectedRevision.trim() !== '') {
              const preRefreshRev = await this.#scope.binding.materials.transcriptRevision(params.materialId)
              if (preRefreshRev !== effectiveExpectedRevision.trim()) {
                throw new MaterialStoreError('conflict', '字幕版本已在确认弹窗打开期间更新，请核对新版字幕后重新确认')
              }
            }
            const refreshed = await this.#scope.binding.materials.refresh(params.materialId)
            if (refreshed.changed) this.#broadcast({ type: 'materials/changed' })
            if (effectiveExpectedRevision !== undefined && effectiveExpectedRevision.trim() !== '') {
              effectiveExpectedRevision = await this.#scope.binding.materials.transcriptRevision(params.materialId)
            }
          }
          return {
            status: await this.#scope.binding.preprocess.start(params.materialId, {
              ...(params.presetId === undefined ? {} : { presetId: params.presetId }),
              ...(params.mode === undefined ? {} : { mode: params.mode }),
              ...(params.correctSubtitles === undefined ? {} : { correctSubtitles: params.correctSubtitles }),
              ...(effectiveExpectedRevision === undefined ? {} : { expectedTranscriptRevision: effectiveExpectedRevision }),
            }),
          }
        }))
      },
      'preprocess/cancel': async (_conn, params) => ({ status: await this.#scope.binding.preprocess.cancel(params.materialId) }),
      'preprocess/status': async (_conn, params) => ({ items: await this.#scope.binding.preprocess.status(params.materialId) }),
      'preprocess/presets': async () => ({ presets: this.#scope.binding.preprocess.presets() }),
      'preprocess/batch/create': async (_conn, params) => {
        const { workspaceId, workspaceEpoch, backendInstanceId, ...rest } = params
        const stamp = { workspaceId, workspaceEpoch, backendInstanceId }
        return this.#withSortedMaterialLocks(rest.materialIds, () =>
          this.#scope.commit(stamp, async () => {
            if (!this.#scope.binding.trusted) {
              throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能开始预处理')
            }
            return this.#scope.binding.preprocess.createBatch(rest)
          }),
        )
      },
      'preprocess/queue/status': async () => {
        const stamp = this.#scope.stamp
        const queue = await this.#scope.binding.preprocess.queueStatus()
        return { ...stamp, queue }
      },
      'preprocess/queue/control': async (_conn, params) => {
        const { workspaceId, workspaceEpoch, backendInstanceId, ...rest } = params
        const stamp = { workspaceId, workspaceEpoch, backendInstanceId }
        if (rest.wait === true) {
          // Do not hold the workspace commit barrier while awaiting an active in-flight pause boundary;
          // validate stamp before issuing the control and again after completion.
          this.#scope.assertStamp(stamp)
          if (!this.#scope.binding.trusted) {
            throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能操作预处理队列')
          }
          const result = await this.#scope.binding.preprocess.controlQueue(rest)
          this.#scope.assertStamp(stamp)
          return result
        }
        return this.#scope.commit(stamp, async () => {
          if (!this.#scope.binding.trusted) {
            throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能操作预处理队列')
          }
          return this.#scope.binding.preprocess.controlQueue(rest)
        })
      },
    }
  }
}
