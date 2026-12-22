import { z } from 'zod'

/** Correlates `_folio/*` streaming notifications with the request that started them. */
export const requestIdSchema = z.string().min(1).max(256)

/**
 * Reasoning effort is chosen per call (inline completion defaults to `off`).
 * `auto` means the caller leaves the field unset and the model service decides.
 */
export const REASONING_EFFORTS = ['auto', 'off', 'low', 'medium', 'high', 'max'] as const
export const reasoningEffortSchema = z.enum(REASONING_EFFORTS)
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>

/** `_folio/complete` defaults to no thinking when `reasoningEffort` is omitted. `auto` is not that default. */
export const DEFAULT_COMPLETE_REASONING_EFFORT: ReasoningEffort = 'off'

/** Model roles (requirements §3): one model per purpose. */
export const MODEL_ROLES = ['agent', 'completion', 'vision', 'summary', 'asr', 'ocr'] as const
export const modelRoleSchema = z.enum(MODEL_ROLES)
export type ModelRole = z.infer<typeof modelRoleSchema>

/** Preset kinds. `chat` presets are the backend's agent presets (prompt, tools, skills). */
export const PRESET_KINDS = ['chat', 'completion', 'preprocess', 'note'] as const
export const presetKindSchema = z.enum(PRESET_KINDS)
export type PresetKind = z.infer<typeof presetKindSchema>

/** `_folio/task` kinds (§3.3). */
export const TASK_KINDS = ['chunk-understanding', 'summarize', 'context-pack', 'note', 'subtitle-correction'] as const
export const taskKindSchema = z.enum(TASK_KINDS)
export type TaskKind = z.infer<typeof taskKindSchema>

export const jsonObjectSchema = z.record(z.string(), z.unknown())
export type JsonObject = z.infer<typeof jsonObjectSchema>

/** Production ACP v2 agent drivers (Claude Code is explicitly excluded). */
export const AGENT_DRIVER_IDS = ['codex', 'agy'] as const
export type AgentDriverId = (typeof AGENT_DRIVER_IDS)[number]

/** All driver identifiers recognized by CLI/settings (`mock` is strictly dev/test only). */
export const ALL_DRIVER_IDS = ['codex', 'agy', 'mock'] as const
export type AnyDriverId = (typeof ALL_DRIVER_IDS)[number]

/** Session isolation purpose: foreground chat vs background learning tasks. */
export const SESSION_PURPOSES = ['chat', 'completion', 'task'] as const
export type SessionPurpose = (typeof SESSION_PURPOSES)[number]

/**
 * A workspace preset file sent along with a request (§8): the backend applies
 * it on top of its own preset of the same kind and id. `content` is the raw
 * Markdown (frontmatter + `## ` sections).
 */
export const presetOverrideSchema = z.object({
  kind: presetKindSchema,
  id: z.string().min(1),
  content: z.string(),
})
export type PresetOverride = z.infer<typeof presetOverrideSchema>

// ───────────────────────── learning task schemas (context-pack / note) ─────────────────────────

export const contextPackInputSchema = z.object({
  documentPath: z.string().min(1),
  documentRevision: z.string().min(1),
  section: z.string().optional(),
  query: z.string().optional(),
  presetId: z.string().min(1).optional(),
  budgetChars: z.number().int().positive().max(24_000).optional(),
})
export const contextPackOutputSchema = z.object({
  styleSummary: z.string(),
  references: z.array(z.object({ source: z.string(), excerpt: z.string(), anchor: z.string().optional() })),
  terms: z.array(z.string()),
  text: z.string(),
  cacheKey: z.string(),
  generatedAt: z.string(),
  model: z.string().optional(),
})
export type ContextPackInput = z.infer<typeof contextPackInputSchema>
export type ContextPackOutput = z.infer<typeof contextPackOutputSchema>

export const noteTaskInputSchema = z.object({
  materialId: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  targetPath: z.string().min(1).optional(),
  selection: z.string().optional(),
  transcriptExcerpt: z.string().optional(),
  anchors: z.array(z.string()).optional(),
  presetId: z.string().min(1).optional(),
  mode: z.enum(['note', 'transcript']).optional(),
})
export const noteTaskOutputSchema = z.object({
  title: z.string().min(1),
  markdown: z.string(),
  suggestedPath: z.string().min(1).optional(),
  anchors: z.array(z.string()).optional(),
})
export type NoteTaskInput = z.infer<typeof noteTaskInputSchema>
export type NoteTaskOutput = z.infer<typeof noteTaskOutputSchema>

// ───────────────────────── review proposals (folio_propose_note_edit) ─────────────────────────

export const reviewProposalOwnerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chat'), sessionId: z.string().min(1) }),
  z.object({ kind: z.literal('note'), jobId: z.string().min(1) }),
])
export type ReviewProposalOwner = z.infer<typeof reviewProposalOwnerSchema>

export const reviewProposalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired', 'stale'])
export const reviewProposalSchema = z.object({
  proposalId: z.string().min(1),
  sessionId: z.string().min(1),
  owner: reviewProposalOwnerSchema.optional(),
  path: z.string().min(1),
  kind: z.enum(['edit', 'create']),
  oldText: z.string().nullable(),
  newText: z.string(),
  oldDigest: z.string().nullable(),
  baseMtimeMs: z.number().nullable(),
  attachments: z.array(z.string().min(1)).optional(),
  expiresAt: z.number().int().positive(),
  status: reviewProposalStatusSchema,
  reason: z.string().optional(),
})
export type ReviewProposal = z.infer<typeof reviewProposalSchema>
