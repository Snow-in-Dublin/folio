import { z } from 'zod'
import { reasoningEffortSchema } from './common.ts'

// ───────────────────────── Start page & global history ─────────────────────────

export const HISTORY_FILE_KINDS = ['markdown', 'text', 'video', 'pdf', 'epub'] as const
export const historyFileKindSchema = z.enum(HISTORY_FILE_KINDS)
export type HistoryFileKind = z.infer<typeof historyFileKindSchema>

export const STARTUP_MODES = ['resume', 'home'] as const
export const startupModeSchema = z.enum(STARTUP_MODES)
export type StartupMode = z.infer<typeof startupModeSchema>

export const workspaceHistoryEntrySchema = z.object({
  workspaceId: z.string().min(1),
  canonicalPath: z.string().min(1),
  displayName: z.string().min(1),
  addedAt: z.number().int().nonnegative(),
  lastOpened: z.number().int().nonnegative(),
  pinned: z.boolean(),
  available: z.boolean().optional(),
  trusted: z.boolean().optional(),
})
export type WorkspaceHistoryEntry = z.infer<typeof workspaceHistoryEntrySchema>

export const fileHistoryEntrySchema = z.object({
  workspaceId: z.string().min(1),
  workspaceName: z.string().min(1).optional(),
  workspacePath: z.string().min(1).optional(),
  relativePath: z.string().min(1),
  kind: historyFileKindSchema,
  sourceVersion: z.string().min(1),
  lastOpened: z.number().int().nonnegative(),
  lastLine: z.number().int().positive().optional(),
  time: z.number().finite().nonnegative().optional(),
  duration: z.number().finite().nonnegative().optional(),
})
export type FileHistoryEntry = z.infer<typeof fileHistoryEntrySchema>

export const historyQuerySchema = z.object({
  q: z.string().max(500).optional(),
  workspaceId: z.string().min(1).max(128).optional(),
  list: z.enum(['files', 'workspaces']),
  order: z.enum(['recent', 'name']).default('recent'),
  cursor: z.string().max(256).optional(),
  limit: z.number().int().positive().max(200).default(50),
})
export type HistoryQuery = z.infer<typeof historyQuerySchema>

export const historyEditSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('pin'),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    workspaceId: z.string().min(1),
    pinned: z.boolean(),
  }),
  z.object({
    op: z.literal('forgetWorkspace'),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    workspaceId: z.string().min(1),
  }),
  z.object({
    op: z.literal('forgetFile'),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    workspaceId: z.string().min(1),
    relativePath: z.string().min(1).max(4096),
  }),
  z.object({
    op: z.literal('clearFiles'),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
  }),
  z.object({
    op: z.literal('relocate'),
    baseRevision: z.number().int().nonnegative(),
    requestId: z.string().min(1).max(128),
    workspaceId: z.string().min(1),
    validatedPath: z.string().min(1).max(4096),
  }),
])
export type HistoryEdit = z.infer<typeof historyEditSchema>

// ───────────────────────── Notes contracts (N0–N6) ─────────────────────────

export const NOTE_SOURCE_ROLES = ['primary', 'reference', 'style', 'outline'] as const
export const noteSourceRoleSchema = z.enum(NOTE_SOURCE_ROLES)
export type NoteSourceRole = z.infer<typeof noteSourceRoleSchema>

export const NOTE_TEMPLATES = ['lecture', 'knowledge', 'outline', 'transcript', 'qa', 'review'] as const
export const noteTemplateSchema = z.enum(NOTE_TEMPLATES)
export type NoteTemplateKind = z.infer<typeof noteTemplateSchema>

export const NOTE_DEPTHS = ['concise', 'balanced', 'detailed'] as const
export const noteDepthSchema = z.enum(NOTE_DEPTHS)
export type NoteDepth = z.infer<typeof noteDepthSchema>

export const NOTE_CONTEXT_MODES = ['raw', 'memory', 'summary'] as const
export const noteContextModeSchema = z.enum(NOTE_CONTEXT_MODES)
export type NoteContextMode = z.infer<typeof noteContextModeSchema>

export const NOTE_OUTPUT_MODES = ['create', 'append', 'selection', 'incremental', 'rewrite'] as const
export const noteOutputModeSchema = z.enum(NOTE_OUTPUT_MODES)
export type NoteOutputMode = z.infer<typeof noteOutputModeSchema>

export const NOTE_ORGANIZE_MODES = ['lesson', 'topic'] as const
export const noteOrganizeModeSchema = z.enum(NOTE_ORGANIZE_MODES)
export type NoteOrganizeMode = z.infer<typeof noteOrganizeModeSchema>

export const timeRangeMsSchema = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])
export const utf16RangeSchema = z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()])

export const noteSourceInputSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('video'),
    materialId: z.string().min(1).max(64),
    role: noteSourceRoleSchema.default('primary'),
    rangesMs: z.array(timeRangeMsSchema).optional(),
    includeTranscript: z.boolean().optional(),
    includeFrames: z.boolean().optional(),
    includeSummary: z.boolean().optional(),
    excluded: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('text'),
    path: z.string().min(1).max(4096),
    docId: z.string().min(1).optional(),
    role: noteSourceRoleSchema.default('reference'),
    ranges: z.array(utf16RangeSchema).optional(),
    excluded: z.boolean().optional(),
  }),
])
export type NoteSourceInput = z.infer<typeof noteSourceInputSchema>

export const noteEvidenceSchema = z.object({
  id: z.string().min(1),
  sourceKind: z.enum(['video', 'text']),
  sourceId: z.string().min(1),
  sourcePath: z.string().min(1).optional(),
  sourceTitle: z.string().min(1).optional(),
  revision: z.string().min(1),
  digest: z.string().min(1),
  locator: z.string().min(1),
  kind: z.enum(['cue', 'frame', 'paragraph']),
  startMs: z.number().int().nonnegative().optional(),
  endMs: z.number().int().nonnegative().optional(),
  range: utf16RangeSchema.optional(),
  excerpt: z.string().optional(),
  frameId: z.string().optional(),
})
export type NoteEvidence = z.infer<typeof noteEvidenceSchema>

export const noteSelectionSpanSchema = z.object({
  slotId: z.string().min(1).max(128),
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  expectedHash: z.string().min(1),
  excerpt: z.string(),
})
export type NoteSelectionSpan = z.infer<typeof noteSelectionSpanSchema>

export const noteOptionsSchema = z.object({
  includeAnchors: z.boolean().default(true),
  includeImages: z.boolean().default(false),
  includeConcepts: z.boolean().default(true),
  includeFormulasAndCode: z.boolean().default(true),
  includeReviewQuestions: z.boolean().default(false),
  mergeUserNotes: z.boolean().default(true),
})
export type NoteGenerateOptions = z.infer<typeof noteOptionsSchema>

export const notePlanRequestSchema = z.object({
  title: z.string().min(1).max(200).optional(),
  targetPath: z.string().min(1).max(4096),
  outputMode: noteOutputModeSchema.default('create'),
  template: noteTemplateSchema.default('lecture'),
  depth: noteDepthSchema.default('balanced'),
  organizeBy: noteOrganizeModeSchema.default('lesson'),
  contextMode: noteContextModeSchema.default('raw'),
  presetId: z.string().min(1).max(128).optional(),
  sources: z.array(noteSourceInputSchema).min(1).max(32),
  instruction: z.string().max(4000).optional(),
  memoryExcerpts: z.array(z.object({ id: z.string().min(1), label: z.string().min(1), text: z.string().max(8000) })).max(20).optional(),
  selectionSpans: z.array(noteSelectionSpanSchema).max(50).optional(),
  options: noteOptionsSchema.optional(),
  maxBudgetChars: z.number().int().positive().max(200_000).optional(),
  model: z.string().min(1).optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
})
export type NotePlanRequest = z.infer<typeof notePlanRequestSchema>

export interface NoteManifestSourceEntry {
  readonly key: string
  readonly kind: 'video' | 'text'
  readonly id: string
  readonly path: string
  readonly title: string
  readonly role: NoteSourceRole
  readonly availability: 'ready' | 'needs_preprocess' | 'stale' | 'missing' | 'unreadable'
  readonly revision: string
  readonly included: boolean
  readonly charCount: number
  readonly sentChars: number
  readonly imageCount: number
  readonly previewExcerpt: string
  readonly rangeSummary: string
  readonly missingReason?: string
  readonly omittedNote?: string
}

export interface NotePlanResult {
  readonly planId: string
  readonly planDigest: string
  readonly targetPath: string
  readonly targetExists: boolean
  readonly targetDigest: string | null
  readonly targetMtimeMs: number | null
  readonly outputMode: NoteOutputMode
  readonly template: NoteTemplateKind
  readonly depth: NoteDepth
  readonly organizeBy: NoteOrganizeMode
  readonly contextMode: NoteContextMode
  readonly presetId: string
  readonly resolvedDriver: string
  readonly resolvedModel: string | null
  readonly resolvedEffort: string | null
  readonly sources: readonly NoteManifestSourceEntry[]
  readonly evidenceCount: number
  readonly totalChars: number
  readonly estimatedTokens: number
  readonly outputReserveTokens: number
  readonly imageCount: number
  readonly estimatedCallsMin: number
  readonly estimatedCallsMax: number
  readonly overBudget: boolean
  readonly missing: readonly string[]
  readonly warnings: readonly string[]
  readonly canStart: boolean
  readonly blockedReason?: string
  readonly createdAt: string
}

export const NOTE_JOB_PHASES = [
  'planned',
  'queued',
  'evidence',
  'chunking',
  'synthesizing',
  'validating',
  'draft',
  'proposed',
  'applied',
  'no_update',
  'failed',
  'cancelled',
  'expired',
  'stale',
] as const
export type NoteJobPhase = (typeof NOTE_JOB_PHASES)[number]

export interface NoteDraftSlot {
  readonly slotId: string
  readonly title: string
  readonly kind: 'insert' | 'replace' | 'append' | 'conflict'
  readonly status: 'pending' | 'accepted' | 'rejected'
  readonly from?: number
  readonly to?: number
  readonly headingPath?: readonly string[]
  readonly baseText?: string | null
  readonly liveText?: string | null
  readonly proposedText: string
  readonly evidenceIds: readonly string[]
  readonly frameIds: readonly string[]
  readonly reason?: string
  readonly conflictNote?: string
}

export interface NoteJobSnapshot {
  readonly jobId: string
  readonly planId: string
  readonly planDigest: string
  readonly seq: number
  readonly phase: NoteJobPhase
  readonly targetPath: string
  readonly outputMode: NoteOutputMode
  readonly template: NoteTemplateKind
  readonly progress: number
  readonly message?: string
  readonly error?: string
  readonly retryable: boolean
  readonly proposalId?: string
  readonly draftVersion: number
  readonly slots: readonly NoteDraftSlot[]
  readonly evidence: readonly NoteEvidence[]
  readonly stagedAttachments: readonly { frameId: string; digest: string; url: string; caption?: string }[]
  readonly invalidDropped?: readonly string[]
  readonly noUpdateReason?: string
  readonly updatedAt: string
  readonly createdAt: string
  readonly requiresResumeConfirm?: boolean
}

export interface NoteBindingView {
  readonly materialId: string
  readonly defaultNoteId: string | null
  readonly defaultNotePath: string | null
  readonly defaultNoteStatus: 'ok' | 'missing' | 'ambiguous' | 'none'
  readonly companionDocIds: readonly string[]
  readonly companions: readonly { docId: string; path: string; status: 'ok' | 'missing' | 'ambiguous' }[]
  readonly version: number
}

export interface NoteSearchRow {
  readonly docId: string
  readonly path: string
  readonly title: string
  readonly dir: string
  readonly mtimeMs: number
  readonly boundMaterialIds: readonly string[]
  readonly isRecent?: boolean
}

export interface NoteHistoryVersion {
  readonly versionId: string
  readonly noteId: string
  readonly path: string
  readonly digest: string
  readonly size: number
  readonly createdAt: number
  readonly reason: 'manual_save' | 'autosave' | 'ai_approve' | 'restore_backup' | 'restore' | 'draft_snapshot'
  readonly label?: string
}

export interface NoteSourceHit {
  readonly kind: 'video' | 'doc'
  readonly targetId: string
  readonly title: string
  readonly path?: string
  readonly startSec?: number
  readonly endSec?: number
  readonly heading?: string
  readonly line: number
  readonly rawLink: string
  readonly excerpt?: string
  readonly status: 'ok' | 'stale' | 'missing'
  readonly from: number
  readonly to: number
}

export interface NoteBacklinkHit {
  readonly noteId: string
  readonly path: string
  readonly title: string
  readonly heading?: string
  readonly line: number
  readonly startSec?: number
  readonly endSec?: number
  readonly snippet: string
  readonly isDraft: boolean
  readonly matchKind: 'link' | 'possible'
  readonly score?: number
}

export const MAX_COMPANION_DOCS = 5
export const MAX_STYLE_SAMPLES = 3
export const MAX_GLOBAL_HISTORY_FILES = 100
