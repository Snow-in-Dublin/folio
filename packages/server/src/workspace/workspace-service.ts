import type { Workspace, WorkspaceMutation } from './workspace.ts'
import type { GatewayMethod, WorkspaceStamp } from '../gateway.ts'
import type { ServiceRoutes } from '../transport/service-routes.ts'
import type { WorkspaceCoordinator } from '../host/workspace-coordinator.ts'
import { assertBrowserWritable, assertRealFolioWritable } from './guard.ts'

export {
  assertBrowserWritable,
  assertRealFolioWritable,
  isFolioInternalPath,
  isFolioInternalSegment,
  isInsideRealFolio,
} from './guard.ts'

type FileMethod = Exclude<Extract<GatewayMethod, `fs/${string}`>, 'fs/subscribe' | 'fs/unsubscribe'>

export class WorkspaceService {
  readonly #scope: WorkspaceCoordinator

  constructor(scope: WorkspaceCoordinator) { this.#scope = scope }

  #fileMutation(stamp: WorkspaceStamp, ...paths: string[]): { workspace: Workspace; mutation: WorkspaceMutation } {
    this.#scope.assertStamp(stamp)
    const workspace = this.#scope.workspace
    return {
      workspace,
      mutation: {
        check: () => this.#scope.assertStamp(stamp),
        authorize: async () => {
          for (const rel of paths) await assertRealFolioWritable(workspace.root, assertBrowserWritable(rel))
        },
        commit: (fn) => this.#scope.commit(stamp, fn),
      },
    }
  }


  routes(): ServiceRoutes<FileMethod> {
    return {
      'fs/list': (_conn, params) =>
        this.#scope.workspace.list(params.path ?? '', {
          recursive: params.recursive === true,
          includeHidden: params.includeHidden === true,
          ...(params.kind === undefined ? {} : { kind: params.kind }),
          ...(params.offset === undefined ? {} : { offset: params.offset }),
          ...(params.limit === undefined ? {} : { limit: params.limit }),
        }),
      'fs/read': (_conn, params) => this.#scope.workspace.read(params.path, params.encoding ?? 'utf8'),
      'fs/create': (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params, params.path)
        return workspace.create(params.path, params.content, {
          ...(params.encoding === undefined ? {} : { encoding: params.encoding }),
          createDirs: params.createDirs === true,
          mutation,
        })
      },
      'fs/write': async (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params, params.path)
        return workspace.write(params.path, params.content, {
          ...(params.encoding === undefined ? {} : { encoding: params.encoding }),
          ...(params.expectedMtimeMs === undefined ? {} : { expectedMtimeMs: params.expectedMtimeMs }),
          createDirs: params.createDirs === true,
          mutation,
        })
      },
      'fs/mkdir': async (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params, params.path)
        await mutation.authorize()
        await workspace.mkdir(params.path, mutation)
        return {}
      },
      'fs/rename': async (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params, params.from, params.to)
        await mutation.authorize()
        await workspace.rename(params.from, params.to, mutation)
        return {}
      },
      'fs/delete': async (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params, params.path)
        await mutation.authorize()
        await workspace.delete(params.path, {
          recursive: params.recursive === true,
          ...(params.expectedMtimeMs === undefined ? {} : { expectedMtimeMs: params.expectedMtimeMs }),
          mutation,
        })
        return {}
      },
      'fs/trash/list': async () => ({ entries: await this.#scope.workspace.listTrash() }),
      'fs/trash/restore': async (_conn, params) => {
        this.#scope.assertStamp(params)
        const workspace = this.#scope.workspace
        const { destRel } = await workspace.resolveTrashDestination(params.id, params.targetPath)
        const { mutation } = this.#fileMutation(params, destRel)
        return workspace.restoreTrash(params.id, destRel, mutation)
      },
      'fs/trash/empty': async (_conn, params) => {
        const { workspace, mutation } = this.#fileMutation(params)
        return workspace.emptyTrash(params.id, mutation)
      },
    }
  }
}
