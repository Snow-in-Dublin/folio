import { FOLIO_METHODS, type PresetOverride, type WbParams, type WbResult } from '@folio/protocol'
import type { AgentSessionPort } from '../../agent/session-port.ts'
import type { AiBackend } from '../../agent/ai-backend.ts'
import type { SessionModelCatalog } from '../../agent/session-config.ts'
import { UnsupportedError } from '../../app/errors.ts'
import type { BackendState, GatewayResult, ServerMessage } from '../../gateway.ts'
import type { ContextPackService, LearningPort } from '../../learning/index.ts'
import type { McpBridgeService } from '../../mcp/mcp-bridge-service.ts'
import type { ReviewService } from '../../mcp/review-service.ts'
import type { NotesService } from '../../notes/service.ts'
import type { FileCatalogService } from '../../search/catalog.ts'
import { InvalidParamsError } from '../service-routes.ts'
import type { GatewayConnection, RouteHandlers } from './types.ts'

type StreamingMethod = typeof FOLIO_METHODS.complete | typeof FOLIO_METHODS.task | typeof FOLIO_METHODS.transcribe

export type AiAndReviewMethod =
  | 'session/new'
  | 'session/list'
  | 'session/load'
  | 'session/prompt'
  | 'session/close'
  | 'session/set_config_option'
  | 'learning/presets/list'
  | 'learning/presets/get'
  | 'learning/context_pack'
  | 'learning/context_pack/invalidate'
  | 'learning/note'
  | 'learning/verify'
  | 'ai/session_models'
  | 'review/list'
  | 'review/propose'
  | 'review/decide'
  | 'ai/complete'
  | 'ai/task'
  | 'ai/transcribe'
  | 'ai/ocr'
  | 'ai/presets/list'
  | 'ai/presets/get'
  | 'ai/models/list'
  | 'ai/roles/set'

export interface AiAndReviewDeps {
  readonly backend: AiBackend
  readonly sessions: AgentSessionPort
  readonly bridge: McpBridgeService
  readonly reviews: ReviewService
  readonly learning?: LearningPort
  readonly contextPacks?: ContextPackService
  readonly notes?: () => NotesService | undefined
  readonly fileCatalog?: () => FileCatalogService | undefined
  readonly sessionModels: Map<string, SessionModelCatalog>
  readonly createSession: (conn: GatewayConnection, params: Parameters<AgentSessionPort['create']>[0]) => ReturnType<AgentSessionPort['create']>
  readonly subscribe: (conn: GatewayConnection, sessionId: string) => void
  readonly unsubscribe: (conn: GatewayConnection, sessionId: string) => void
  readonly send: (conn: GatewayConnection, message: ServerMessage) => void
  readonly broadcast: (message: ServerMessage) => void
  readonly enrichBackendState: (state: BackendState) => BackendState
  readonly workspacePresetOverrides: () => Promise<PresetOverride[]>
  readonly requireFeature: (supported: boolean, what: string) => void
  readonly stream: <M extends StreamingMethod>(conn: GatewayConnection, method: M, params: WbParams<M>) => Promise<WbResult<M>>
  readonly streamLearningComplete: (conn: GatewayConnection, params: WbParams<typeof FOLIO_METHODS.complete>) => Promise<WbResult<typeof FOLIO_METHODS.complete>>
  readonly streamLearningTask: (conn: GatewayConnection, params: WbParams<typeof FOLIO_METHODS.task>) => Promise<WbResult<typeof FOLIO_METHODS.task>>
  readonly onSessionPrompted?: (sessionId: string) => Promise<void>
  readonly log: (message: string) => void
}

export function createAiAndReviewRoutes(deps: AiAndReviewDeps): RouteHandlers<AiAndReviewMethod> {
  const { backend } = deps
  return {
    'session/new': (conn, params) => deps.createSession(conn, params),
    'session/list': () => deps.sessions.list(),
    'session/load': async (conn, params) => {
      deps.subscribe(conn, params.sessionId)
      try {
        return await deps.sessions.load(params.sessionId, params.replayFrom === undefined ? {} : { replayFrom: params.replayFrom })
      } catch (error) {
        deps.unsubscribe(conn, params.sessionId)
        throw error
      }
    },
    'session/prompt': async (conn, params) => {
      deps.subscribe(conn, params.sessionId)
      const result = await deps.sessions.prompt(params, {
        onAccepted: messageId => {
          if (params.submissionId === undefined) return
          deps.send(conn, {
            type: 'prompt/accepted',
            sessionId: params.sessionId,
            submissionId: params.submissionId,
            messageId,
          })
        },
      })
      await deps.onSessionPrompted?.(params.sessionId).catch(() => undefined)
      return result
    },
    'session/close': async (_conn, params) => {
      await deps.sessions.close?.(params.sessionId)
      deps.bridge.revokeSession(params.sessionId)
      deps.reviews.invalidateSession(params.sessionId)
      return {}
    },
    'session/set_config_option': (conn, params) => {
      deps.subscribe(conn, params.sessionId)
      return deps.sessions.configure(params)
    },

    'learning/presets/list': async (_conn, params) => {
      if (deps.learning === undefined) throw new UnsupportedError('learning service is not configured')
      const overrides = await deps.workspacePresetOverrides()
      return { presets: deps.learning.listPresets(params.kind, overrides) }
    },
    'learning/presets/get': async (_conn, params) => {
      if (deps.learning === undefined) throw new UnsupportedError('learning service is not configured')
      const overrides = await deps.workspacePresetOverrides()
      const found = deps.learning.getPreset(params.kind, params.id, overrides)
      if (found === undefined) throw new InvalidParamsError(`unknown preset: ${params.kind}/${params.id}`)
      return found
    },
    'learning/context_pack': async (_conn, params) => {
      if (deps.contextPacks === undefined) throw new UnsupportedError('context-pack service is not configured')
      const { refresh, ...input } = params
      return refresh === true ? deps.contextPacks.refresh(input) : deps.contextPacks.get(input)
    },
    'learning/context_pack/invalidate': async (_conn, params) => {
      if (deps.contextPacks === undefined) return { invalidated: false }
      deps.contextPacks.invalidate(params.documentPath)
      return { invalidated: true }
    },
    'learning/note': async (_conn, params) => {
      if (deps.learning === undefined) throw new UnsupportedError('learning service is not configured')
      const { submitProposal, sessionId, ...noteInput } = params
      const overrides = await deps.workspacePresetOverrides()
      const controller = new AbortController()
      const result = await deps.learning.task({ kind: 'note', input: noteInput, presetOverrides: overrides }, controller.signal)
      const draft = result.output as GatewayResult<'learning/note'>['draft']
      if (submitProposal === true && sessionId !== undefined && draft.suggestedPath !== undefined) {
        const proposal = await deps.reviews.propose({
          sessionId,
          generation: backend.generation,
          path: draft.suggestedPath,
          newText: draft.markdown,
        })
        return { draft, proposal }
      }
      return { draft }
    },
    'learning/verify': async () => {
      if (deps.learning === undefined || deps.learning.verifySingleTurnNoTools === undefined) {
        throw new UnsupportedError('learning verification is not configured')
      }
      const result = await deps.learning.verifySingleTurnNoTools()
      deps.broadcast({ type: 'backend/status', backend: deps.enrichBackendState(backend.state()) })
      return result
    },
    'ai/session_models': async () => {
      const driverId = backend.state().driverId ?? 'codex'
      return (
        deps.sessionModels.get(driverId) ?? {
          driverId,
          source: 'none' as const,
          models: [],
          efforts: [],
          updatedAt: new Date().toISOString(),
        }
      )
    },

    'review/list': async (_conn, params) => ({ proposals: deps.reviews.list(params.sessionId) }),
    'review/propose': async (_conn, params) => {
      const proposal = await deps.reviews.propose({
        sessionId: params.sessionId,
        generation: backend.generation,
        path: params.path,
        newText: params.newText,
        ...(params.kind === undefined ? {} : { kind: params.kind }),
      })
      return { proposal }
    },
    'review/decide': async (_conn, params) => {
      const existing = deps.reviews.get(params.proposalId)
      const isNote = existing?.owner?.kind === 'note'
      const notes = deps.notes?.()
      const result = await deps.reviews.decide(params.proposalId, params.decision, {
        currentStamp: params,
        currentGeneration: backend.generation,
        ...(isNote && notes !== undefined
          ? {
              beforeCommit: p => notes.prepareProposalCommit(p),
              afterCommit: async p => {
                await notes.finishProposalCommit(p)
                deps.fileCatalog?.()?.invalidate()
              },
            }
          : !isNote && notes !== undefined
            ? {
                afterCommit: async p => {
                  await notes.handleSaved(p.path, p.newText, 'ai_approve').catch(error => {
                    deps.log(`notes handleSaved failed after review/decide for ${p.path}: ${error instanceof Error ? error.message : String(error)}`)
                  })
                  deps.fileCatalog?.()?.invalidate()
                },
              }
            : {}),
      })
      if (notes === undefined && result.status === 'approved') {
        deps.fileCatalog?.()?.invalidate()
      }
      return result
    },

    'ai/complete': (conn, params) => {
      if (!backend.state().features.tabCompletion && deps.learning !== undefined) {
        return deps.streamLearningComplete(conn, params)
      }
      deps.requireFeature(backend.state().features.tabCompletion, 'completion')
      return deps.stream(conn, FOLIO_METHODS.complete, params)
    },
    'ai/task': (conn, params) => {
      if (!backend.state().features.taskKinds.includes(params.kind) && deps.learning !== undefined) {
        return deps.streamLearningTask(conn, params)
      }
      deps.requireFeature(backend.state().features.taskKinds.includes(params.kind), `task "${params.kind}"`)
      return deps.stream(conn, FOLIO_METHODS.task, params)
    },
    'ai/transcribe': (conn, params) => {
      deps.requireFeature(backend.state().features.transcription === 'backend', 'transcription')
      return deps.stream(conn, FOLIO_METHODS.transcribe, params)
    },
    // WIP: reserved OCR forwarding route; not yet wired into the PDF reader UI or production backends.
    'ai/ocr': async (_conn, params) => {
      const client = backend.transport()
      deps.requireFeature(backend.state().features.ocr, 'OCR')
      return client.wb(FOLIO_METHODS.ocr, params)
    },
    'ai/presets/list': async (_conn, params) => {
      const client = backend.transport()
      deps.requireFeature(backend.state().features.backendPresets, 'presets')
      return client.wb(FOLIO_METHODS.presetsList, params)
    },
    'ai/presets/get': async (_conn, params) => {
      const client = backend.transport()
      deps.requireFeature(backend.state().features.backendPresets, 'presets')
      return client.wb(FOLIO_METHODS.presetsGet, params)
    },
    'ai/models/list': async (_conn, params) => {
      const client = backend.transport()
      deps.requireFeature(backend.state().features.models, 'model listing')
      return client.wb(FOLIO_METHODS.modelsList, params)
    },
    'ai/roles/set': async (_conn, params) => {
      const client = backend.transport()
      deps.requireFeature(backend.state().features.roles, 'model roles')
      return client.wb(FOLIO_METHODS.rolesSet, params)
    },
  }
}
