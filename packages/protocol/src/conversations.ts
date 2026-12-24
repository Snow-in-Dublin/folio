import { z } from 'zod'

export const CONVERSATION_STATES = [
  'local',
  'opening',
  'ready',
  'suspended',
  'needs_attention',
  'archived',
] as const
export const conversationStateSchema = z.enum(CONVERSATION_STATES)
export type ConversationState = z.infer<typeof conversationStateSchema>

export const VIDEO_BINDING_STATES = ['bound', 'source_changed', 'detached'] as const
export const videoBindingStateSchema = z.enum(VIDEO_BINDING_STATES)
export type VideoBindingState = z.infer<typeof videoBindingStateSchema>

export const conversationSchema = z.object({
  id: z.string().min(1).max(128),
  workspaceId: z.string().min(1).max(128),
  driverId: z.enum(['codex', 'agy']),
  profileKey: z.string().min(1).max(128),
  title: z.string().min(1).max(200),
  sessionId: z.string().min(1).max(256).optional(),
  revision: z.number().int().nonnegative(),
  lastUsedAt: z.number().int().nonnegative(),
  createdAt: z.number().int().nonnegative(),
  state: conversationStateSchema,
  modelId: z.string().max(256).optional(),
  effort: z.string().max(64).optional(),
  presetId: z.string().max(128).optional(),
  uncertainCreate: z.boolean().optional(),
  /** True once at least one prompt turn succeeded on the current backend session. */
  hasPrompted: z.boolean().optional(),
})
export type Conversation = z.infer<typeof conversationSchema>

export const videoBindingSchema = z.object({
  workspaceId: z.string().min(1).max(128),
  materialId: z.string().min(1).max(64),
  conversationId: z.string().min(1).max(128),
  lastKnownPath: z.string().min(1).max(4096),
  sourceVersion: z.string().min(1).max(256),
  revision: z.number().int().nonnegative(),
  state: videoBindingStateSchema,
})
export type VideoBinding = z.infer<typeof videoBindingSchema>

export const conversationEditSchema = z.discriminatedUnion('op', [
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('rename'),
    title: z.string().trim().min(1).max(200),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('bind'),
    materialId: z.string().min(1).max(64),
    sourceVersion: z.string().min(1).max(256),
    lastKnownPath: z.string().min(1).max(4096).optional(),
    expectedBindingRevision: z.number().int().nonnegative().nullable(),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('unbind'),
    materialId: z.string().min(1).max(64),
    expectedBindingRevision: z.number().int().nonnegative(),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('archive'),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('unarchive'),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('forgetLocal'),
  }),
  z.object({
    conversationId: z.string().min(1).max(128),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    op: z.literal('delete'),
  }),
])
export type ConversationEdit = z.infer<typeof conversationEditSchema>

export type ConversationListRow = {
  conversation: Conversation
  video?: VideoBinding
  canResume: boolean
  localCopy: boolean
}

export type ConversationActivateResult = { seq: number; conversationId: string } & (
  | { state: 'ready'; sessionId: string; generation: number; incompleteReplay: boolean; configOptions: unknown[] }
  | { state: 'local'; reason: 'offline' | 'hidden' | 'login_required' | 'untrusted' }
  | {
      state: 'needs_attention'
      reason: 'missing' | 'profile_changed' | 'driver_changed' | 'unsupported' | 'uncertain_create' | 'source_changed' | 'resume_failed'
      message?: string
    }
)
