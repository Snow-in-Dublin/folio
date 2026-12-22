import { UnsupportedError } from '../../app/errors.ts'
import type { GatewayResult } from '../../gateway.ts'
import type { WorkspaceCoordinator } from '../../host/workspace-coordinator.ts'
import type { NotesService } from '../../notes/service.ts'
import type { FileCatalogService } from '../../search/catalog.ts'
import type { HistoryService } from '../../workspace/history-service.ts'
import { WorkspaceError } from '../../workspace/workspace.ts'
import type { RouteHandlers } from './types.ts'

export type NotesAndHistoryMethod =
  | 'home/open'
  | 'history/list'
  | 'history/update'
  | 'history/fileOpened'
  | 'history/filePosition'
  | 'history/recover'
  | 'workspaces/trusted/list'
  | 'notes/search'
  | 'notes/bindings/get'
  | 'notes/bindings/set'
  | 'notes/capture'
  | 'notes/plan'
  | 'notes/start'
  | 'notes/status'
  | 'notes/cancel'
  | 'notes/draft'
  | 'notes/propose'
  | 'notes/revertSlot'
  | 'notes/sources'
  | 'notes/backlinks'
  | 'notes/possibleSources'
  | 'notes/refs/rebuild'
  | 'notes/history/list'
  | 'notes/history/read'
  | 'notes/history/restore'
  | 'notes/history/clear'
  | 'notes/draft/save'
  | 'notes/draft/list'
  | 'notes/draft/clear'

export interface NotesAndHistoryDeps {
  readonly scope: WorkspaceCoordinator
  readonly isUnbound: () => boolean
  readonly history?: HistoryService
  readonly notes?: () => NotesService | undefined
  readonly fileCatalog?: () => FileCatalogService | undefined
  readonly onHomeOpen?: (params: { backendInstanceId: string; requestId: string; path: string }) => Promise<GatewayResult<'home/open'>>
}

export function createNotesAndHistoryRoutes(deps: NotesAndHistoryDeps): RouteHandlers<NotesAndHistoryMethod> {
  const requireNotes = (): NotesService => {
    if (deps.isUnbound()) throw new WorkspaceError('not_found', '尚未打开工作区')
    const n = deps.notes?.()
    if (n === undefined) throw new UnsupportedError('notes service is not configured')
    return n
  }
  const requireHistory = (): HistoryService => {
    if (deps.history === undefined) throw new UnsupportedError('history service is not configured')
    return deps.history
  }

  return {
    'home/open': async (_conn, params) => {
      if (deps.onHomeOpen === undefined || !deps.isUnbound()) {
        throw new WorkspaceError('conflict', '已绑定工作区，请使用 workspace/open 切换')
      }
      return deps.onHomeOpen(params)
    },
    'history/list': (_conn, params) => requireHistory().list(params),
    'history/update': (_conn, params) => requireHistory().update(params),
    'history/fileOpened': async (_conn, params) => {
      if (deps.isUnbound()) throw new WorkspaceError('not_found', '尚未打开工作区')
      deps.scope.assertStamp(params)
      return requireHistory().recordFileOpened({
        requestId: params.requestId,
        workspaceId: deps.scope.stamp.workspaceId,
        canonicalPath: deps.scope.workspace.root,
        relativePath: params.relativePath,
        kind: params.kind,
        sourceVersion: params.sourceVersion,
        ...(params.lastLine === undefined ? {} : { lastLine: params.lastLine }),
        ...(params.time === undefined ? {} : { time: params.time }),
        ...(params.duration === undefined ? {} : { duration: params.duration }),
      })
    },
    'history/filePosition': async (_conn, params) => {
      if (deps.isUnbound()) return {}
      deps.scope.assertStamp(params)
      await requireHistory().store.updateFilePosition({
        workspaceId: deps.scope.stamp.workspaceId,
        relativePath: params.relativePath,
        sourceVersion: params.sourceVersion,
        ...(params.lastLine === undefined ? {} : { lastLine: params.lastLine }),
        ...(params.time === undefined ? {} : { time: params.time }),
        ...(params.duration === undefined ? {} : { duration: params.duration }),
      })
      return {}
    },
    'history/recover': () => requireHistory().recoverCorrupt(),
    'workspaces/trusted/list': () => requireHistory().listTrusted(),

    'notes/search': (_conn, params) => requireNotes().searchNotes(params),
    'notes/bindings/get': (_conn, params) => requireNotes().getBinding(params.materialId),
    'notes/bindings/set': (_conn, params) => {
      deps.scope.assertStamp(params)
      return requireNotes().setBinding(params.materialId, params)
    },
    'notes/capture': (_conn, params) => requireNotes().captureFrame(params.materialId, params.timeSec, params.expectedFingerprint, params.notePath),
    'notes/plan': (_conn, params) => requireNotes().plan(params),
    'notes/start': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const job = await requireNotes().start({ planId: params.planId, planDigest: params.planDigest })
      return { job }
    },
    'notes/status': async (_conn, params) => {
      const svc = requireNotes()
      if (params.jobId !== undefined) {
        const one = await svc.status(params.jobId)
        return { jobs: one === undefined ? [] : [one] }
      }
      return { jobs: await svc.listJobs() }
    },
    'notes/cancel': async (_conn, params) => {
      const job = await requireNotes().cancel(params.jobId)
      if (job === undefined) throw new WorkspaceError('not_found', `unknown note job: ${params.jobId}`)
      return { job }
    },
    'notes/draft': async (_conn, params) => {
      const job = await requireNotes().status(params.jobId)
      if (job === undefined) throw new WorkspaceError('not_found', `unknown note job: ${params.jobId}`)
      return { job }
    },
    'notes/propose': (_conn, params) => {
      deps.scope.assertStamp(params)
      return requireNotes().propose({
        jobId: params.jobId,
        draftVersion: params.draftVersion,
        acceptedSlotIds: params.acceptedSlotIds,
      })
    },
    'notes/revertSlot': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const svc = requireNotes()
      const doc = await svc.catalog.getDocByPath(params.path)
      if (doc === undefined) throw new WorkspaceError('not_found', `note has no recorded state: ${params.path}`)
      const res = await svc.revertSlot(doc.docId, params.slotId)
      return { proposal: res.proposal }
    },
    'notes/sources': async (_conn, params) => ({ hits: await requireNotes().sources(params) }),
    'notes/backlinks': async (_conn, params) => {
      const svc = requireNotes()
      return { hits: await svc.backlinks(params), status: svc.references.status() }
    },
    'notes/possibleSources': async (_conn, params) => ({ hits: await requireNotes().possibleSources(params) }),
    'notes/refs/rebuild': () => requireNotes().rebuildRefs(),
    'notes/history/list': async (_conn, params) => {
      const svc = requireNotes()
      const doc = await svc.catalog.ensureDocId(params.path)
      return { noteId: doc.docId, versions: await svc.listHistory(doc.docId) }
    },
    'notes/history/read': async (_conn, params) => {
      const res = await requireNotes().readHistory(params.path, params.versionId)
      return { meta: res.version, content: res.content }
    },
    'notes/history/restore': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const res = await requireNotes().restoreHistory(params.path, params.versionId, { expectedMtimeMs: params.expectedMtimeMs })
      deps.fileCatalog?.()?.invalidate()
      return res
    },
    'notes/history/clear': (_conn, params) => {
      deps.scope.assertStamp(params)
      return requireNotes().clearHistory(params.path)
    },
    'notes/draft/save': (_conn, params) => {
      deps.scope.assertStamp(params)
      return requireNotes().saveDraft({
        windowId: params.windowId,
        path: params.path,
        baseDigest: params.baseDigest,
        text: params.text,
      })
    },
    'notes/draft/list': async (_conn, params) => ({ drafts: await requireNotes().listDrafts(params.windowId) }),
    'notes/draft/clear': async (_conn, params) => {
      deps.scope.assertStamp(params)
      await requireNotes().clearDraft(params.windowId, params.path)
      return {}
    },
  }
}
