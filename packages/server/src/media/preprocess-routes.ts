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

  routes(): ServiceRoutes<Extract<GatewayMethod, `preprocess/${string}`>> {
    return {
      'preprocess/start': async (_conn, params) => {
        const stamp = this.#scope.stamp
        return this.#scope.perMaterial(params.materialId, () => this.#scope.commit(stamp, async () => {
          if (!this.#scope.binding.trusted) throw new WorkspaceSwitchError('untrusted', '此文件夹尚未信任，不能开始预处理')
          const material = await this.#scope.binding.materials.get(params.materialId)
          if (material === undefined) throw new MaterialStoreError('not_found', `no such material: ${params.materialId}`)
          if (material.stale) {
            const refreshed = await this.#scope.binding.materials.refresh(params.materialId)
            if (refreshed.changed) this.#broadcast({ type: 'materials/changed' })
          }
          return {
            status: await this.#scope.binding.preprocess.start(params.materialId, {
              ...(params.presetId === undefined ? {} : { presetId: params.presetId }),
              ...(params.mode === undefined ? {} : { mode: params.mode }),
              ...(params.correctSubtitles === undefined ? {} : { correctSubtitles: params.correctSubtitles }),
            }),
          }
        }))
      },
      'preprocess/cancel': async (_conn, params) => ({ status: await this.#scope.binding.preprocess.cancel(params.materialId) }),
      'preprocess/status': async (_conn, params) => ({ items: await this.#scope.binding.preprocess.status(params.materialId) }),
      'preprocess/presets': async () => ({ presets: this.#scope.binding.preprocess.presets() }),
    }
  }
}
