import type {
  Conversation,
  ConversationEdit,
  ConversationState,
  VideoBinding,
} from '@folio/protocol'
import {
  ConversationConflictError,
  ConversationCorruptError,
  ConversationStore,
  ConversationValidationError,
  type ConfigMetaPatch,
  type ConversationListResult,
  type CreateOrdinaryInput,
  type ListConversationsInput,
  type ResolveVideoInput,
  type ResolveVideoResult,
} from './store.ts'

export {
  ConversationConflictError,
  ConversationCorruptError,
  ConversationStore,
  ConversationValidationError,
}
export type {
  ConfigMetaPatch,
  ConversationListResult,
  CreateOrdinaryInput,
  ListConversationsInput,
  ResolveVideoInput,
  ResolveVideoResult,
}

export type SessionFailureReason =
  | 'offline'
  | 'hidden'
  | 'login_required'
  | 'untrusted'
  | 'missing'
  | 'profile_changed'
  | 'driver_changed'
  | 'unsupported'
  | 'uncertain_create'
  | 'source_changed'
  | 'resume_failed'

const LOCAL_FAILURE_REASONS = new Set<SessionFailureReason>([
  'offline',
  'hidden',
  'login_required',
  'untrusted',
])

export type ConversationChangedListener = (revision: number, workspaceId: string) => void

export interface ConversationServiceOptions {
  store: ConversationStore
  onChanged?: ConversationChangedListener
}

/**
 * Thin coordinator wrapping `ConversationStore` for `ws-gateway.ts`.
 *
 * ACP session create/load orchestration remains in `ws-gateway.ts` alongside
 * window subscriptions and `AgentSessionPort`; this service manages local
 * metadata transitions and revision-change notifications.
 */
export class ConversationService {
  readonly store: ConversationStore
  readonly #listeners = new Set<ConversationChangedListener>()
  readonly #unsubscribeStore: () => void

  constructor(options: ConversationServiceOptions) {
    this.store = options.store
    if (options.onChanged !== undefined) {
      this.#listeners.add(options.onChanged)
    }
    this.#unsubscribeStore = this.store.subscribe((workspaceId, revision) => {
      for (const listener of this.#listeners) {
        listener(revision, workspaceId)
      }
    })
  }

  /** Subscribes to committed index revision updates and returns an unsubscribe handle. */
  onChanged(listener: ConversationChangedListener): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** Detaches internal store listeners. */
  dispose(): void {
    this.#unsubscribeStore()
    this.#listeners.clear()
  }

  resolveVideo(input: ResolveVideoInput): Promise<ResolveVideoResult> {
    return this.store.resolveVideo(input)
  }

  createOrdinary(input: CreateOrdinaryInput): Promise<Conversation> {
    return this.store.createOrdinary(input)
  }

  list(input: ListConversationsInput): Promise<ConversationListResult> {
    return this.store.list(input)
  }

  preflightDelete(input: {
    workspaceId: string
    edit: Extract<ConversationEdit, { op: 'delete' }>
  }): Promise<{ status: 'already_applied'; revision: number } | { status: 'ready'; conversation: Conversation }> {
    return this.store.preflightDelete(input)
  }

  update(input: {
    workspaceId: string
    edit: ConversationEdit
  }): Promise<{ revision: number; conversation?: Conversation }> {
    return this.store.update(input)
  }

  get(workspaceId: string, conversationId: string): Promise<Conversation | undefined> {
    return this.store.get(workspaceId, conversationId)
  }

  getBinding(workspaceId: string, materialId: string): Promise<VideoBinding | undefined> {
    return this.store.getBinding(workspaceId, materialId)
  }

  syncRename(
    workspaceId: string,
    fromRel: string,
    toRel: string,
  ): Promise<{ revision: number; changed: boolean }> {
    return this.store.syncRename(workspaceId, fromRel, toRel)
  }

  syncDelete(workspaceId: string, relPath: string): Promise<{ revision: number; changed: boolean }> {
    return this.store.syncDelete(workspaceId, relPath)
  }

  recordSessionCreated(
    workspaceId: string,
    conversationId: string,
    sessionId: string,
    options?: { configMeta?: ConfigMetaPatch },
  ): Promise<{ revision: number; conversation: Conversation }> {
    return this.store.attachSessionId(workspaceId, conversationId, sessionId, {
      state: 'ready',
      ...(options?.configMeta === undefined ? {} : { configMeta: options.configMeta }),
    })
  }

  recordSessionPrompted(
    workspaceId: string,
    sessionId: string,
    autoCreate?: { driverId: 'codex' | 'agy'; profileKey: string; title: string },
  ): Promise<boolean> {
    return this.store.markSessionPrompted(workspaceId, sessionId, autoCreate)
  }

  recordSessionFailed(
    workspaceId: string,
    conversationId: string,
    reason: SessionFailureReason = 'resume_failed',
  ): Promise<{ revision: number; conversation: Conversation }> {
    if (reason === 'uncertain_create') {
      return this.store.markUncertainCreate(workspaceId, conversationId, true)
    }
    const nextState: ConversationState = LOCAL_FAILURE_REASONS.has(reason) ? 'local' : 'needs_attention'
    return this.store.markState(workspaceId, conversationId, nextState)
  }

  markUncertain(
    workspaceId: string,
    conversationId: string,
    uncertain = true,
  ): Promise<{ revision: number; conversation: Conversation }> {
    return this.store.markUncertainCreate(workspaceId, conversationId, uncertain)
  }

  markState(
    workspaceId: string,
    conversationId: string,
    state: ConversationState,
  ): Promise<{ revision: number; conversation: Conversation }> {
    return this.store.markState(workspaceId, conversationId, state)
  }

  updateConfigMeta(
    workspaceId: string,
    conversationId: string,
    meta: ConfigMetaPatch,
  ): Promise<{ revision: number; conversation: Conversation }> {
    return this.store.updateConfigMeta(workspaceId, conversationId, meta)
  }

  recoverCorrupt(workspaceId: string): Promise<{ revision: number; backupPath?: string }> {
    return this.store.recoverCorrupt(workspaceId)
  }
}
