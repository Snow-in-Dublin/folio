import type { ConversationEdit } from '@folio/protocol'
import type { AgentSessionPort } from '../../agent/session-port.ts'
import type { AiBackend } from '../../agent/ai-backend.ts'
import { BackendUnavailableError, UnsupportedError } from '../../app/errors.ts'
import { ConversationConflictError, type ConversationService } from '../../conversations/service.ts'
import type { GatewayResult } from '../../gateway.ts'
import type { WorkspaceCoordinator } from '../../host/workspace-coordinator.ts'
import type { FileCatalogService } from '../../search/catalog.ts'
import type { WorkspaceSearchService } from '../../search/content.ts'
import type { UploadService } from '../../uploads/service.ts'
import { WorkspaceError } from '../../workspace/workspace.ts'
import type { GatewayConnection, RouteHandlers } from './types.ts'

export type ConversationSearchUploadMethod =
  | 'conversation/resolveVideo'
  | 'conversation/create'
  | 'conversation/activate'
  | 'conversation/detach'
  | 'conversation/list'
  | 'conversation/update'
  | 'files/suggest'
  | 'search/query'
  | 'mentions/resolve'
  | 'uploads/prepare'
  | 'uploads/status'
  | 'uploads/finish'
  | 'uploads/cancel'

export interface ConversationSearchUploadDeps {
  readonly scope: WorkspaceCoordinator
  readonly backend: AiBackend
  readonly sessions: AgentSessionPort
  readonly conversations?: ConversationService
  readonly fileCatalog?: () => FileCatalogService | undefined
  readonly workspaceSearch?: () => WorkspaceSearchService | undefined
  readonly uploads?: () => UploadService | undefined
  readonly conversationInFlight: Map<string, Promise<unknown>>
  readonly subscribers: Map<string, Set<GatewayConnection>>
  readonly hasPendingPermission: (conn: GatewayConnection) => boolean
  readonly subscribe: (conn: GatewayConnection, sessionId: string) => void
  readonly unsubscribe: (conn: GatewayConnection, sessionId: string) => void
  readonly onSessionDeleted?: (sessionId: string) => void
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** True when the backend explicitly reports the thread has no persisted turns yet (safe to recreate). */
function isUnpersistedSessionError(error: unknown): boolean {
  const message = errorText(error)
  return /requires (?:an idle, )?(?:a )?persisted session/i.test(message) || /had no messages yet and was lost/i.test(message)
}

/** True when the backend no longer has the stored session id (retrying the same id can never succeed). */
function isSessionNotFoundError(error: unknown): boolean {
  const message = errorText(error)
  if (/session not found|unknown session|thread not found/i.test(message)) return true
  if (typeof error === 'object' && error !== null && 'code' in error && (error as { code: unknown }).code === -32002) {
    return true
  }
  return false
}

export function createConversationSearchUploadRoutes(
  deps: ConversationSearchUploadDeps,
): RouteHandlers<ConversationSearchUploadMethod> {
  return {
    'conversation/resolveVideo': async (_conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) throw new UnsupportedError('conversation service is not configured')
      const mat = (await deps.scope.binding.materials.list()).find(m => m.id === params.materialId)
      if (mat === undefined) throw new WorkspaceError('not_found', `unknown material: ${params.materialId}`)
      const driverId = (deps.backend.state().driverId === 'agy' ? 'agy' : 'codex') as 'codex' | 'agy'
      return deps.conversations.resolveVideo({
        workspaceId: deps.scope.stamp.workspaceId,
        materialId: mat.id,
        sourceVersion: params.sourceVersion || mat.fingerprint,
        title: params.title ?? mat.title,
        path: params.path ?? mat.path,
        driverId,
        profileKey: `${driverId}:default`,
        requestId: params.requestId,
      })
    },
    'conversation/create': async (_conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) throw new UnsupportedError('conversation service is not configured')
      const driverId = (deps.backend.state().driverId === 'agy' ? 'agy' : 'codex') as 'codex' | 'agy'
      const conversation = await deps.conversations.createOrdinary({
        workspaceId: deps.scope.stamp.workspaceId,
        title: params.title ?? '新对话',
        driverId,
        profileKey: `${driverId}:default`,
        requestId: params.requestId,
      })
      return { conversation }
    },
    'conversation/activate': async (conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) throw new UnsupportedError('conversation service is not configured')
      const conv = await deps.conversations.get(deps.scope.stamp.workspaceId, params.conversationId)
      if (conv === undefined) {
        return { seq: params.seq, conversationId: params.conversationId, state: 'needs_attention', reason: 'missing', message: '未找到该对话记录' }
      }
      if (!deps.scope.binding.trusted) {
        return { seq: params.seq, conversationId: conv.id, state: 'local', reason: 'untrusted' }
      }
      if (params.visible === false) {
        return { seq: params.seq, conversationId: conv.id, state: 'local', reason: 'hidden' }
      }
      const bState = deps.backend.state()
      if (bState.status !== 'running') {
        return { seq: params.seq, conversationId: conv.id, state: 'local', reason: bState.authRequired ? 'login_required' : 'offline' }
      }
      const curDriver = bState.driverId === 'agy' ? 'agy' : 'codex'
      if (conv.driverId !== curDriver) {
        return { seq: params.seq, conversationId: conv.id, state: 'needs_attention', reason: 'driver_changed', message: `该对话属于 ${conv.driverId}，当前驱动为 ${curDriver}` }
      }
      if (conv.uncertainCreate === true && conv.sessionId === undefined) {
        return { seq: params.seq, conversationId: conv.id, state: 'needs_attention', reason: 'uncertain_create', message: '上次新建会话中断，请先核对历史或重新创建' }
      }
      const key = `${deps.scope.stamp.workspaceId}:${conv.id}`
      let task = deps.conversationInFlight.get(key) as Promise<GatewayResult<'conversation/activate'>> | undefined
      if (task === undefined) {
        task = (async (): Promise<GatewayResult<'conversation/activate'>> => {
          let replacingDeadSession = false
          try {
            if (conv.sessionId !== undefined && params.resetSession !== true) {
              const alreadySubscribed = conn.sessions.has(conv.sessionId)
              deps.subscribe(conn, conv.sessionId)
              try {
                const loaded = await deps.sessions.load(conv.sessionId, params.replay ? { replayFrom: { type: 'start' } } : {})
                await deps.conversations!.recordSessionCreated(deps.scope.stamp.workspaceId, conv.id, conv.sessionId)
                if (loaded.replayedHistory === true && conv.hasPrompted !== true) {
                  await deps.conversations!.recordSessionPrompted(deps.scope.stamp.workspaceId, conv.sessionId).catch(() => undefined)
                }
                return {
                  seq: params.seq,
                  conversationId: conv.id,
                  state: 'ready',
                  sessionId: conv.sessionId,
                  generation: deps.backend.generation,
                  incompleteReplay: loaded.incompleteReplay === true,
                  configOptions: loaded.configOptions,
                }
              } catch (loadError) {
                if (!alreadySubscribed) {
                  conn.sessions.delete(conv.sessionId)
                  const subs = deps.subscribers.get(conv.sessionId)
                  subs?.delete(conn)
                  if (subs?.size === 0) deps.subscribers.delete(conv.sessionId)
                }
                const autoRecreate =
                  isUnpersistedSessionError(loadError)
                  || (isSessionNotFoundError(loadError) && conv.hasPrompted !== true)
                if (!autoRecreate) throw loadError
                replacingDeadSession = true
                await deps.sessions.close?.(conv.sessionId).catch(() => undefined)
              }
            } else if (conv.sessionId !== undefined && params.resetSession === true) {
              replacingDeadSession = true
              await deps.sessions.close?.(conv.sessionId).catch(() => undefined)
            }
            const created = await deps.sessions.create({
              ...(conv.presetId === undefined ? {} : { preset: conv.presetId }),
            })
            deps.subscribe(conn, created.sessionId)
            await deps.conversations!.recordSessionCreated(deps.scope.stamp.workspaceId, conv.id, created.sessionId)
            return {
              seq: params.seq,
              conversationId: conv.id,
              state: 'ready',
              sessionId: created.sessionId,
              generation: deps.backend.generation,
              incompleteReplay: false,
              configOptions: created.configOptions,
            }
          } catch (error) {
            const reason = conv.sessionId !== undefined && !replacingDeadSession ? 'resume_failed' : 'uncertain_create'
            await deps.conversations!.recordSessionFailed(deps.scope.stamp.workspaceId, conv.id, reason)
            return {
              seq: params.seq,
              conversationId: conv.id,
              state: 'needs_attention',
              reason,
              message: error instanceof Error ? error.message : String(error),
            }
          } finally {
            deps.conversationInFlight.delete(key)
          }
        })()
        deps.conversationInFlight.set(key, task)
      }
      const out = await task
      if (out.state === 'ready') deps.subscribe(conn, out.sessionId)
      return { ...out, seq: params.seq }
    },
    'conversation/detach': async (conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) return { retainedForPendingWork: false }
      const conv = await deps.conversations.get(deps.scope.stamp.workspaceId, params.conversationId)
      if (conv?.sessionId === undefined) return { retainedForPendingWork: false }
      if (deps.hasPendingPermission(conn)) return { retainedForPendingWork: true }
      deps.unsubscribe(conn, conv.sessionId)
      return { retainedForPendingWork: false }
    },
    'conversation/list': async (_conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) throw new UnsupportedError('conversation service is not configured')
      return deps.conversations.list({
        workspaceId: deps.scope.stamp.workspaceId,
        q: params.q,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        limit: params.limit,
      })
    },
    'conversation/update': async (_conn, params) => {
      deps.scope.assertStamp(params)
      if (deps.conversations === undefined) throw new UnsupportedError('conversation service is not configured')
      const raw = params as { edit?: ConversationEdit } & ConversationEdit
      const edit: ConversationEdit = raw.edit ?? raw
      const workspaceId = deps.scope.stamp.workspaceId
      if (edit.op === 'delete') {
        const preflight = await deps.conversations.preflightDelete({ workspaceId, edit })
        if (preflight.status === 'already_applied') {
          return { revision: preflight.revision }
        }
        const conv = preflight.conversation
        let deletedBackendSession = false
        if (conv.sessionId !== undefined) {
          const bState = deps.backend.state()
          if (bState.status !== 'running') {
            throw new BackendUnavailableError('AI 后端未运行，暂时无法删除后端会话')
          }
          const curDriver = bState.driverId === 'agy' ? 'agy' : 'codex'
          if (conv.driverId !== curDriver) {
            throw new UnsupportedError(`该对话属于 ${conv.driverId}，请切换回对应驱动后再删除`)
          }
          if (deps.sessions.delete === undefined || bState.capabilities?.sessionCapabilities?.['delete'] === undefined) {
            throw new UnsupportedError('当前 AI 后端暂不支持删除会话记录')
          }
          await deps.sessions.delete(conv.sessionId)
          deletedBackendSession = true
          deps.onSessionDeleted?.(conv.sessionId)
        }
        try {
          const res = await deps.conversations.update({ workspaceId, edit })
          return { revision: res.revision }
        } catch (error) {
          if (deletedBackendSession && error instanceof ConversationConflictError) {
            const retried = await deps.conversations.update({
              workspaceId,
              edit: { ...edit, baseRevision: error.currentRevision },
            })
            return { revision: retried.revision }
          }
          throw error
        }
      }
      const res = await deps.conversations.update({ workspaceId, edit })
      return { revision: res.revision }
    },

    'files/suggest': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const cat = deps.fileCatalog?.()
      if (cat === undefined) throw new UnsupportedError('file catalog is not configured')
      return cat.suggest({
        q: params.q,
        ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
        limit: params.limit,
        ...(params.recentPaths === undefined ? {} : { recentPaths: params.recentPaths }),
        ...(params.openPaths === undefined ? {} : { openPaths: params.openPaths }),
      })
    },
    'search/query': async (conn, params) => {
      deps.scope.assertStamp(params)
      const search = deps.workspaceSearch?.()
      if (search === undefined) throw new UnsupportedError('workspace search is not configured')
      conn.searchAbort?.abort()
      const abort = new AbortController()
      conn.searchAbort = abort
      try {
        const overlays = params.overlays !== undefined ? new Map(Object.entries(params.overlays)) : undefined
        const found = await search.search({
          q: params.q,
          ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
          limit: params.limit,
          ...(overlays === undefined ? {} : { overlays }),
          signal: abort.signal,
        })
        return {
          rows: found.hits,
          ...(found.nextCursor === undefined ? {} : { nextCursor: found.nextCursor }),
          revision: found.revision,
          ...(found.skipped.length === 0 ? {} : { skipped: found.skipped.map(s => ({ path: s.relativePath, reason: s.note })) }),
        }
      } finally {
        if (conn.searchAbort === abort) conn.searchAbort = undefined
      }
    },
    'mentions/resolve': async (_conn, params) => {
      deps.scope.assertStamp(params)
      const cat = deps.fileCatalog?.()
      if (cat === undefined) throw new UnsupportedError('file catalog is not configured')
      const results = await Promise.all(
        params.mentions.map(async m => {
          const checked = await cat.resolveMention(m)
          return {
            fileId: m.fileId,
            relativePath: m.relativePath,
            ok: checked.ok,
            ...(checked.ok ? {} : { reason: checked.reason }),
            ...(!checked.ok && checked.current !== undefined
              ? {
                  current: {
                    fileId: checked.current.fileId,
                    relativePath: checked.current.relativePath,
                    sourceVersion: checked.current.sourceVersion,
                  },
                }
              : {}),
          }
        }),
      )
      return { results }
    },

    'uploads/prepare': async (conn, params) => {
      deps.scope.assertStamp(params)
      const up = deps.uploads?.()
      if (up === undefined) throw new UnsupportedError('upload service is not configured')
      const items = await up.prepare({
        ownerSessionKey: conn.ownerSessionKey,
        stamp: params,
        requestId: params.requestId,
        targetDir: params.targetDir,
        files: params.files,
        choices: params.choices,
      })
      return { items }
    },
    'uploads/status': async (conn, params) => {
      deps.scope.assertStamp(params)
      const up = deps.uploads?.()
      if (up === undefined) throw new UnsupportedError('upload service is not configured')
      return up.status(params.uploadId, conn.ownerSessionKey)
    },
    'uploads/finish': async (conn, params) => {
      deps.scope.assertStamp(params)
      const up = deps.uploads?.()
      if (up === undefined) throw new UnsupportedError('upload service is not configured')
      const status = await up.finish(params.uploadId, {
        ownerSessionKey: conn.ownerSessionKey,
        stamp: params,
        commitBarrier: deps.scope.commitBarrier,
        assertStamp: s => deps.scope.assertStamp(s),
      })
      if (status.state === 'published') deps.fileCatalog?.()?.invalidate()
      return status
    },
    'uploads/cancel': async (conn, params) => {
      deps.scope.assertStamp(params)
      const up = deps.uploads?.()
      if (up === undefined) throw new UnsupportedError('upload service is not configured')
      return up.cancel(params.uploadId, conn.ownerSessionKey)
    },
  }
}
