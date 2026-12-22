import type { Settings } from '@folio/shared'
import type { AiBackend } from '../../agent/ai-backend.ts'
import { UnsupportedError } from '../../app/errors.ts'
import type { ConversationService } from '../../conversations/service.ts'
import type { BackendState, ServerMessage, SettingsView } from '../../gateway.ts'
import type { WorkspaceCoordinator } from '../../host/workspace-coordinator.ts'
import type { NotesService } from '../../notes/service.ts'
import type { PluginManager } from '../../plugins/manager.ts'
import type { FileCatalogService } from '../../search/catalog.ts'
import type { SettingsStore } from '../../settings/settings-store.ts'
import { isFolioInternalPath } from '../../workspace/guard.ts'
import type { HistoryService } from '../../workspace/history-service.ts'
import { WorkspaceService } from '../../workspace/workspace-service.ts'
import { InvalidParamsError } from '../service-routes.ts'
import type { GatewayConnection, RouteHandlers } from './types.ts'

export type PluginsAndWorkspaceMethod =
  | 'plugins/list'
  | 'plugins/installLocal'
  | 'plugins/setEnabled'
  | 'plugins/reload'
  | 'plugins/uninstall'
  | 'plugins/command'
  | 'plugins/storage/get'
  | 'plugins/storage/set'
  | 'settings/get'
  | 'settings/set'
  | 'backend/status'
  | 'backend/restart'
  | 'backend/logs'
  | 'fs/list'
  | 'fs/read'
  | 'fs/create'
  | 'fs/write'
  | 'fs/mkdir'
  | 'fs/rename'
  | 'fs/delete'
  | 'fs/trash/list'
  | 'fs/trash/restore'
  | 'fs/trash/empty'
  | 'fs/subscribe'
  | 'fs/unsubscribe'
  | 'annotations/list'
  | 'annotations/add'
  | 'annotations/remove'
  | 'collections/list'
  | 'collections/save'
  | 'collections/delete'

export interface PluginsAndWorkspaceDeps {
  readonly scope: WorkspaceCoordinator
  readonly backend: AiBackend
  readonly plugins?: PluginManager
  readonly notes?: () => NotesService | undefined
  readonly history?: HistoryService
  readonly conversations?: ConversationService
  readonly fileCatalog?: () => FileCatalogService | undefined
  readonly settingsView: (mutate?: (store: SettingsStore) => Promise<SettingsView>) => Promise<SettingsView>
  readonly onSettingsChanged?: (effective: Settings) => void
  readonly pushRoles: (roles: Settings['modelRoles']) => Promise<void>
  readonly enrichBackendState: (state: BackendState) => BackendState
  readonly send: (conn: GatewayConnection, message: ServerMessage) => void
  readonly log: (message: string) => void
}

export function createPluginsAndWorkspaceRoutes(
  deps: PluginsAndWorkspaceDeps,
): RouteHandlers<PluginsAndWorkspaceMethod> {
  const fsRoutes = new WorkspaceService(deps.scope).routes()

  return {
    'plugins/list': async () => {
      if (deps.plugins === undefined) return { plugins: [], errors: [], revision: 0 }
      return deps.plugins.list()
    },
    'plugins/installLocal': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      try {
        return {
          plugin: await deps.plugins.installLocal(params.path, {
            mode: params.mode,
            ...(params.acknowledgeLocalCode === undefined ? {} : { acknowledgeLocalCode: params.acknowledgeLocalCode }),
          }),
        }
      } catch (error) {
        throw new InvalidParamsError(error instanceof Error ? error.message : String(error))
      }
    },
    'plugins/setEnabled': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      try {
        return {
          plugin: await deps.plugins.setEnabled(params.id, params.enabled, {
            ...(params.acknowledgeLocalCode === undefined ? {} : { acknowledgeLocalCode: params.acknowledgeLocalCode }),
          }),
        }
      } catch (error) {
        throw new InvalidParamsError(error instanceof Error ? error.message : String(error))
      }
    },
    'plugins/reload': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      try {
        return { plugin: await deps.plugins.reload(params.id) }
      } catch (error) {
        throw new InvalidParamsError(error instanceof Error ? error.message : String(error))
      }
    },
    'plugins/uninstall': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      try {
        return { removed: await deps.plugins.uninstall(params.id) }
      } catch (error) {
        throw new InvalidParamsError(error instanceof Error ? error.message : String(error))
      }
    },
    'plugins/command': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      if (params.workspaceId !== undefined && params.workspaceEpoch !== undefined && params.backendInstanceId !== undefined) {
        deps.scope.assertStamp({
          workspaceId: params.workspaceId,
          workspaceEpoch: params.workspaceEpoch,
          backendInstanceId: params.backendInstanceId,
        })
      }
      return { result: await deps.plugins.runCommand(params.id, params.command, params.args) }
    },
    'plugins/storage/get': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      return { value: await deps.plugins.storageGet(params.pluginId, params.key) }
    },
    'plugins/storage/set': async (_conn, params) => {
      if (deps.plugins === undefined) throw new UnsupportedError('plugin manager is not configured')
      await deps.plugins.storageSet(params.pluginId, params.key, params.value)
      return { ok: true as const }
    },

    'settings/get': async () => deps.settingsView(),
    'settings/set': async (_conn, params) => {
      const view = await deps.settingsView(store => store.set(params.scope, params.patch))
      deps.onSettingsChanged?.(view.effective)
      if (params.patch.modelRoles !== undefined) await deps.pushRoles(view.effective.modelRoles)
      return view
    },

    'backend/status': async () => deps.enrichBackendState(deps.backend.state()),
    'backend/restart': async () => deps.enrichBackendState(await deps.backend.restart()),
    'backend/logs': async (_conn, params) => ({ lines: deps.backend.logs(params.limit) }),

    ...fsRoutes,
    'fs/create': async (conn, params) => {
      const res = await fsRoutes['fs/create'](conn, params)
      deps.fileCatalog?.()?.invalidate()
      return res
    },
    'fs/write': async (conn, params) => {
      const res = await fsRoutes['fs/write'](conn, params)
      deps.fileCatalog?.()?.invalidate()
      const norm = params.path.replaceAll('\\', '/')
      if (
        (params.encoding ?? 'utf8') === 'utf8'
        && /\.(?:md|markdown)$/i.test(norm)
        && !isFolioInternalPath(params.path)
      ) {
        const historyReason =
          params.historyReason === 'autosave'
            ? 'autosave'
            : params.historyReason === 'ai'
              ? 'ai_approve'
              : params.historyReason === 'restore'
                ? 'restore'
                : 'manual_save'
        await deps.notes?.()?.handleSaved(params.path, params.content, historyReason).catch(error => {
          deps.log(`notes handleSaved failed for ${params.path}: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
      return res
    },
    'fs/rename': async (conn, params) => {
      const res = await fsRoutes['fs/rename'](conn, params)
      await Promise.all([
        deps.notes?.()?.handleRename(params.from, params.to).catch(() => undefined),
        deps.history?.syncRename(deps.scope.stamp.workspaceId, params.from, params.to).catch(() => undefined),
        deps.conversations?.syncRename(deps.scope.stamp.workspaceId, params.from, params.to).catch(() => undefined),
        Promise.resolve().then(() => deps.fileCatalog?.()?.syncRename(params.from, params.to)),
      ])
      return res
    },
    'fs/delete': async (conn, params) => {
      const res = await fsRoutes['fs/delete'](conn, params)
      await Promise.all([
        deps.notes?.()?.handleDelete(params.path).catch(() => undefined),
        deps.history?.syncDelete(deps.scope.stamp.workspaceId, params.path).catch(() => undefined),
        deps.conversations?.syncDelete(deps.scope.stamp.workspaceId, params.path).catch(() => undefined),
        Promise.resolve().then(() => deps.fileCatalog?.()?.syncDelete(params.path)),
      ])
      return res
    },
    'annotations/list': async (_conn, params) => ({
      annotations: await deps.scope.binding.annotations.list(params.path),
    }),
    'annotations/add': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const annotation = await deps.scope.binding.annotations.add({
        path: params.path,
        kind: params.kind,
        ...(params.page === undefined ? {} : { page: params.page }),
        ...(params.section === undefined ? {} : { section: params.section }),
        quote: params.quote,
        ...(params.note === undefined ? {} : { note: params.note }),
        ...(params.color === undefined ? {} : { color: params.color }),
      })
      return { annotation }
    },
    'annotations/remove': async (_conn, params) => {
      deps.scope.assertStamp(params)
      return await deps.scope.binding.annotations.remove(params.path, params.id)
    },
    'collections/list': async () => ({
      collections: await deps.scope.binding.collections.list(),
    }),
    'collections/save': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const collection = await deps.scope.binding.collections.save({
        ...(params.id === undefined ? {} : { id: params.id }),
        name: params.name,
        paths: params.paths,
      })
      return { collection }
    },
    'collections/delete': async (_conn, params) => {
      deps.scope.assertStamp(params)
      return await deps.scope.binding.collections.remove(params.id)
    },
    'fs/subscribe': async conn => {
      const workspace = deps.scope.workspace
      const stamp = deps.scope.stamp
      conn.unsubscribeFs ??= workspace.onChange(
        changes => deps.send(conn, { type: 'fs/changed', ...stamp, changes }),
        status => deps.send(conn, { type: 'fs/watch-status', ...stamp, ...status }),
      )
      return { watching: workspace.watching }
    },
    'fs/unsubscribe': async conn => {
      conn.unsubscribeFs?.()
      conn.unsubscribeFs = undefined
      return {}
    },
  }
}
