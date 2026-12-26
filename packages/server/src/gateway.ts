/**
 * Gateway protocol: the JSON messages exchanged over the browser WebSocket (`/ws`).
 *
 * This module is the contract between the local server and the web package. It
 * has no runtime dependency on the server: import it from `@folio/server/gateway`.
 *
 * Shape of the traffic
 *  - The client sends *requests* `{ type: 'request', id, method, params }` and gets one
 *    `{ type: 'response', id, ok, result | error }` back. Long requests (`session/prompt`,
 *    `ai/complete`, ...) answer when they finish; progress arrives as events in between.
 *  - A few client messages are fire-and-forget: `session/cancel`, `ai/cancel`,
 *    `permission/response`, `ping`.
 *  - The server pushes events: `hello`, `backend/status`, `session/update`,
 *    `permission/request`, `message/abandoned`, `complete/delta`, `task/progress`,
 *    `fs/changed`, `materials/changed`, ...
 *
 * ACP payloads (`SessionUpdate`, `ContentBlock`, ...) are forwarded untouched.
 */
import { z } from 'zod'
import type {
  ContentBlock,
  PermissionOption,
  SessionConfigOption,
  SessionInfo,
  SessionUpdate,
  StopReason,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk'
import { settingsSchema } from '@folio/shared'
import type { ChunkResult, FramesIndex, MaterialManifest, Outline, PipelineStage, TranscriptCorrection } from '@folio/shared'
import type { PluginLoadError, PluginSnapshot } from '@folio/plugin-sdk'
import type { SettingsView } from './settings/settings-types.ts'

export type { BackendCommandSource, SettingsError, SettingsScope, SettingsView } from './settings/settings-types.ts'
import {
  completeParamsSchema,
  contextPackInputSchema,
  conversationEditSchema,
  historyEditSchema,
  historyFileKindSchema,
  historyQuerySchema,
  mentionSpanSchema,
  modelsListParamsSchema,
  notePlanRequestSchema,
  noteTaskInputSchema,
  ocrParamsSchema,
  presetsGetParamsSchema,
  presetsListParamsSchema,
  rolesSetParamsSchema,
  taskParamsSchema,
  toolPolicySchema,
  transcribeParamsSchema,
  uploadFileSpecSchema,
} from '@folio/protocol'
import type {
  AgentCapabilitiesLike,
  BackendStatus,
  CompleteResult,
  ContextPackOutput,
  Conversation,
  ConversationActivateResult,
  ConversationListRow,
  EnabledFeatures,
  FileCandidate,
  FileHistoryEntry,
  ModelsListResult,
  NoteBacklinkHit,
  NoteBindingView,
  NoteHistoryVersion,
  NoteJobSnapshot,
  NotePlanResult,
  NoteSearchRow,
  NoteSourceHit,
  NoteTaskOutput,
  OcrResult,
  PresetsGetResult,
  PresetsListResult,
  ReviewProposal,
  RolesSetResult,
  SearchHit,
  TaskResult,
  TranscribeResult,
  UploadPrepareItem,
  UploadStatus,
  VideoBinding,
  WorkspaceHistoryEntry,
} from '@folio/protocol'

export const GATEWAY_PROTOCOL_VERSION = 2
/** WebSocket endpoint of the gateway. */
export const GATEWAY_PATH = '/ws'

// ───────────────────────── errors ─────────────────────────

export const GATEWAY_ERROR_CODES = [
  // protocol
  'invalid_message',
  'unknown_method',
  'invalid_params',
  'internal',
  // AI backend
  'backend_unavailable',
  'unsupported',
  'cancelled',
  'backend_error',
  // workspace
  'invalid_path',
  'outside_workspace',
  'not_found',
  'exists',
  'not_a_file',
  'not_a_directory',
  'not_empty',
  'too_large',
  /** Workspace switch refused: preprocessing is running, or another switch has not finished. */
  'busy',
  /** The open folder is not trusted, so preprocessing (and the AI backend) stays off. */
  'untrusted',
  /** Three causes share this code: the file changed since it was read (`fs/write` expected mtime), a file lock was not acquired in time, or a pipeline stage is `running`. */
  'conflict',
  'stale_workspace',
  /** A browser `fs/*` write into `.folio/` outside `presets/`. */
  'read_only',
  /** The file is not a video this build can import. */
  'not_a_video',
  /** An artifact file failed schema validation, or is not valid JSON. */
  'corrupt',
  /** The material is registered, but this artifact has not been written yet. */
  'not_ready',
] as const
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number]

export interface GatewayError {
  code: GatewayErrorCode
  message: string
  /** For `backend_error`: `{ acpCode, acpData }` of the JSON-RPC error the backend returned. */
  data?: unknown
}

// ───────────────────────── workspace types ─────────────────────────

export type FsEntryType = 'file' | 'dir' | 'symlink' | 'other'

export interface FsEntry {
  name: string
  /** Workspace-relative, `/` separated. */
  path: string
  type: FsEntryType
  size: number
  mtimeMs: number
}

export interface FsFile {
  path: string
  encoding: 'utf8' | 'base64'
  content: string
  size: number
  mtimeMs: number
}

export interface WorkspaceStamp {
  workspaceId: string
  workspaceEpoch: number
  backendInstanceId: string
}

export function sameWorkspaceStamp(a: WorkspaceStamp, b: WorkspaceStamp): boolean {
  return a.workspaceId === b.workspaceId && a.workspaceEpoch === b.workspaceEpoch && a.backendInstanceId === b.backendInstanceId
}

export type StaleWorkspaceData = { current: WorkspaceStamp }
export type FsWriteResult = { size: number; mtimeMs: number }
export type FsConflictData = {
  kind: 'file_version'
  path: string
  latest:
    | { state: 'missing' }
    | ({ state: 'file' } & FsWriteResult & (
        | { encoding: 'utf8' | 'base64'; content: string }
        | { encoding?: never; content?: never }
      ))
}

export interface FsChange {
  path: string
  /** `change`: created or modified (it exists now). `unlink`: gone. */
  kind: 'change' | 'unlink'
  isDir?: boolean
}

// ───────────────────────── backend state ─────────────────────────

export interface BackendState {
  status: BackendStatus
  /** What the UI may offer (degradation table, architecture §3.6). */
  features: EnabledFeatures
  /** The raw `agentCapabilities` of the last `initialize`, `null` when not running. */
  capabilities: AgentCapabilitiesLike | null
  agentInfo?: { name: string; title?: string | null; version: string }
  /** Downstream ACP protocol version when connected through a bridge (e.g. `1` for `agy acp`). */
  downstreamVersion?: number
  /** Downstream agent identity when connected through a bridge. */
  downstreamAgentInfo?: { name: string; title?: string | null; version: string }
  /** True when the driver reported `-32000 Authentication required`. */
  authRequired?: boolean
  /** OS-level read-only isolation status probed and applied for the live backend process. */
  isolation?: {
    supported: boolean
    backend: 'bwrap' | 'none'
    reason?: string
    active?: boolean
    verified?: boolean
    verifyReason?: string
  }
  /** True only when the active driver passed runtime single-turn no-tool isolation verification. */
  singleTurnNoToolsVerified?: boolean
  /** Human-readable explanation when `singleTurnNoToolsVerified` is false. */
  singleTurnNoToolsReason?: string
  /** Learning task kinds currently runnable for the active driver. */
  learningTaskKinds?: readonly string[]
  /** Detailed per-task availability & block reason (single source of truth for UI and runner). */
  taskAvailability?: Readonly<Record<string, { available: boolean; reason?: string }>>
  /** Honest driver-scoped model & effort candidates learned from live session `configOptions`. */
  sessionModels?: {
    driverId: string
    source: 'session' | 'none'
    models: readonly { value: string; name: string; description?: string }[]
    efforts: readonly { value: string; name: string; description?: string }[]
    currentModel?: string
    currentEffort?: string
    updatedAt: string
  }
  /** Why the backend is stopped or crashed. */
  error?: string
  pid?: number
  /** How many times the process was started since the server launched. */
  starts: number
  /** Command line, for the settings page. */
  command: string
  /** Active ACP wire version negotiated between Folio and the driver (strictly `2` in production). */
  protocolVersion?: 1 | 2
  /** Selected driver id from AgentDriverRegistry (e.g. 'codex', 'agy'). */
  driverId?: string
}

// ───────────────────────── client -> server ─────────────────────────

const requestPath = z.string().max(4096)
const workspaceTarget = z.string().min(1).max(4096)
export const workspaceStampSchema = z.object({
  workspaceId: z.string().regex(/^[0-9a-f]{64}$/),
  workspaceEpoch: z.int().positive(),
  backendInstanceId: z.uuid(),
})

const RECOVERY_ACTIVITIES = ['explorer', 'library', 'search', 'presets', 'settings'] as const

export const isSafeRecoveryTab = (value: string): boolean => {
  if (value.length === 0 || value.length > 4096 || value.includes('\0')) return false
  if (value === 'folio:settings' || value.startsWith('wb:preset:') || value.startsWith('wb:plugin:') || value.startsWith('folio:plugin:')) {
    return !value.includes('..')
  }
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false
  return !value.split('/').some(seg => seg === '..' || seg === '.')
}

export const isSafeRecoveryRelativePath = (value: string): boolean => {
  if (value.length === 0 || value.length > 4096 || value.includes('\0')) return false
  if (value.startsWith('wb:')) return false
  if (value.startsWith('/') || value.startsWith('\\') || /^[A-Za-z]:/.test(value)) return false
  return !value.split('/').some(seg => seg === '..' || seg === '.')
}

export const recoveryLayoutSchema = z.object({
  activity: z.enum(RECOVERY_ACTIVITIES),
  sideOpen: z.boolean(),
  sideWidth: z.number().finite().min(180).max(520),
  agentOpen: z.boolean(),
  agentWidth: z.number().finite().min(280).max(640),
  splitRatio: z.number().finite().min(0.2).max(0.8),
})

export const recoveryTabsSchema = z.object({
  groups: z
    .array(
      z.object({
        tabs: z.array(z.string().refine(isSafeRecoveryTab, 'invalid tab path')).max(100),
        active: z.string().refine(isSafeRecoveryTab, 'invalid active tab').nullable(),
      }),
    )
    .min(1)
    .max(2),
  activeGroup: z.number().int().min(0).max(1),
})

export const playbackEntrySchema = z.object({
  time: z.number().finite().nonnegative().max(864_000),
  sourceVersion: z.string().min(1).max(256),
  updatedAt: z.number().int().nonnegative().optional(),
})

export const workspaceRecoveryStateSchema = z.object({
  version: z.literal(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  layoutUpdatedAt: z.number().int().nonnegative().optional(),
  tabsUpdatedAt: z.number().int().nonnegative().optional(),
  activeConversationUpdatedAt: z.number().int().nonnegative().optional(),
  layout: recoveryLayoutSchema.optional(),
  tabs: recoveryTabsSchema.optional(),
  activeConversationId: z.string().min(1).max(128).optional(),
  playback: z.record(z.string().refine(isSafeRecoveryRelativePath, 'invalid playback path'), playbackEntrySchema).optional(),
})

export const workspaceStatePatchSchema = z.object({
  baseRevision: z.number().int().nonnegative().optional(),
  clientUpdatedAt: z.number().int().nonnegative().optional(),
  layout: recoveryLayoutSchema.optional(),
  tabs: recoveryTabsSchema.optional(),
  activeConversationId: z.string().min(1).max(128).nullable().optional(),
  playback: z
    .record(
      z.string().refine(isSafeRecoveryRelativePath, 'invalid playback path'),
      z.object({ time: z.number().finite().nonnegative().max(864_000), sourceVersion: z.string().min(1).max(256) }).nullable(),
    )
    .optional(),
})

export type RecoveryLayout = z.infer<typeof recoveryLayoutSchema>
export type RecoveryTabs = z.infer<typeof recoveryTabsSchema>
export type PlaybackProgressEntry = z.infer<typeof playbackEntrySchema>
export type WorkspaceRecoveryState = z.infer<typeof workspaceRecoveryStateSchema>
export type WorkspaceStatePatch = z.infer<typeof workspaceStatePatchSchema>
const fsCreateParamsSchema = workspaceStampSchema.extend({
  path: requestPath,
  content: z.string(),
  encoding: z.enum(['utf8', 'base64']).optional(),
  createDirs: z.boolean().optional(),
})

/** One edited transcript line: 2000 characters is far above a subtitle cue and well under the transcript read limit. */
export const TRANSCRIPT_LINE_MAX_CHARS = 2000
/** Most lines one edit or one correction request may name. */
export const MAX_TRANSCRIPT_EDITS = 500

/** Params of every request method. The server validates them; the web package can reuse them. */
export const gatewayRequestSchemas = {
  // chat (ACP)
  'session/new': z.object({
    /** Initial value of the `preset` config option. */
    preset: z.string().min(1).optional(),
    /** Tool approval rules; defaults to `DEFAULT_TOOL_POLICY`. */
    toolPolicy: toolPolicySchema.optional(),
  }),
  'session/list': z.object({}),
  'session/load': z.object({
    sessionId: z.string().min(1),
    /** Omit when local history is retained; pass `{ type: 'start' }` for full replay. */
    replayFrom: z.object({ type: z.literal('start') }).optional(),
  }),
  'session/prompt': z.object({
    sessionId: z.string().min(1),
    /** Client-generated idempotency key correlated via `prompt/accepted`. */
    submissionId: z.string().min(1).max(128).optional(),
    /** Content blocks, including the hidden reader-context block. Validated by the backend. */
    prompt: z.array(z.looseObject({ type: z.string() })).min(1),
  }),
  'session/close': z.object({ sessionId: z.string().min(1) }),
  'session/set_config_option': z.object({
    sessionId: z.string().min(1),
    configId: z.string().min(1),
    value: z.union([z.string(), z.boolean()]),
  }),
  // Folio learning service (agent-independent)
  'learning/presets/list': presetsListParamsSchema,
  'learning/presets/get': presetsGetParamsSchema,
  'learning/context_pack': contextPackInputSchema.extend({ refresh: z.boolean().optional() }),
  'learning/context_pack/invalidate': z.object({ documentPath: z.string().min(1).optional() }),
  'learning/note': noteTaskInputSchema.extend({ submitProposal: z.boolean().optional(), sessionId: z.string().min(1).optional() }),
  'learning/verify': z.object({}),
  'ai/session_models': z.object({}),
  // Review proposals (`folio_propose_note_edit` & note drafts)
  'review/list': z.object({ sessionId: z.string().min(1).optional() }),
  'review/propose': z.object({
    sessionId: z.string().min(1),
    path: requestPath,
    newText: z.string(),
    kind: z.enum(['edit', 'create']).optional(),
  }),
  'review/decide': workspaceStampSchema.extend({
    proposalId: z.string().min(1),
    decision: z.enum(['approve', 'reject']),
  }),
  // AI extension (`_folio/*`); `requestId` is chosen by the client and echoed in the streamed events
  'ai/complete': completeParamsSchema,
  'ai/task': taskParamsSchema,
  'ai/transcribe': transcribeParamsSchema,
  'ai/ocr': ocrParamsSchema,
  'ai/presets/list': presetsListParamsSchema,
  'ai/presets/get': presetsGetParamsSchema,
  'ai/models/list': modelsListParamsSchema,
  'ai/roles/set': rolesSetParamsSchema,
  // AI backend process
  'backend/status': z.object({}),
  'backend/restart': z.object({}),
  'backend/logs': z.object({ limit: z.number().int().positive().max(1000).optional() }),
  // settings (user file under the config dir, workspace file at .folio/settings.yml)
  'settings/get': z.object({}),
  'settings/set': z.object({
    scope: z.enum(['user', 'workspace']),
    /** Fields to change. Omitted fields stay as they are; nested objects merge. */
    patch: settingsSchema,
  }),
  // workspace
  'fs/list': z.object({
    path: requestPath.optional(),
    recursive: z.boolean().optional(),
    /** Include names starting with `.`. */
    includeHidden: z.boolean().optional(),
    /** Filter before applying entry limits so >5000 mixed files do not truncate video discovery. */
    kind: z.enum(['video']).optional(),
    offset: z.number().int().nonnegative().optional(),
    limit: z.number().int().positive().max(5000).optional(),
  }),
  'fs/read': z.object({ path: requestPath, encoding: z.enum(['utf8', 'base64']).optional() }),
  'fs/create': fsCreateParamsSchema,
  'fs/write': fsCreateParamsSchema.extend({
    /** Fails with `conflict` unless the file's current mtime equals this (it changed on disk meanwhile). */
    expectedMtimeMs: z.number().optional(),
    historyReason: z.enum(['manual', 'autosave', 'ai', 'restore']).optional(),
  }),
  'fs/mkdir': workspaceStampSchema.extend({ path: requestPath }),
  'fs/rename': workspaceStampSchema.extend({ from: requestPath, to: requestPath }),
  'fs/delete': workspaceStampSchema.extend({
    path: requestPath,
    recursive: z.boolean().optional(),
    /** Fails with `conflict` when deleting a file whose current mtime differs from this baseline. */
    expectedMtimeMs: z.number().optional(),
  }),
  'fs/trash/list': z.object({}),
  'fs/trash/restore': workspaceStampSchema.extend({
    id: z.string().min(1).max(128),
    targetPath: requestPath.optional(),
  }),
  'fs/trash/empty': workspaceStampSchema.extend({
    id: z.string().min(1).max(128).optional(),
  }),
  'annotations/list': z.object({ path: requestPath }),
  'annotations/add': workspaceStampSchema.extend({
    path: requestPath,
    kind: z.enum(['pdf', 'epub']),
    page: z.number().int().positive().optional(),
    section: z.string().max(512).optional(),
    quote: z.string().min(1).max(4000),
    note: z.string().max(2000).optional(),
    color: z.enum(['yellow', 'blue', 'green']).optional(),
  }),
  'annotations/remove': workspaceStampSchema.extend({
    path: requestPath,
    id: z.string().min(1).max(128),
  }),
  'collections/list': z.object({}),
  'collections/save': workspaceStampSchema.extend({
    id: z.string().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(80),
    paths: z.array(requestPath).max(200),
  }),
  'collections/delete': workspaceStampSchema.extend({
    id: z.string().min(1).max(128),
  }),
  'fs/subscribe': z.object({}),
  'fs/unsubscribe': z.object({}),
  // materials (registry only; preprocessing is a later milestone)
  'materials/list': z.object({}),
  'materials/register': z.object({ path: requestPath }),
  'materials/relocate': z.object({ id: z.string().min(1).max(64), path: requestPath }),
  'materials/remove': z.object({ id: z.string().min(1).max(64) }),
  'materials/get': z.object({ id: z.string().min(1).max(64) }),
  'materials/transcript': z.object({
    revision: z.string().length(64).optional(),
    id: z.string().min(1).max(64),
    /** Keep segments that overlap `[from, to]` (seconds). */
    from: z.number().nonnegative().optional(),
    to: z.number().nonnegative().optional(),
    offset: z.number().int().nonnegative().optional(),
    /** Default 2000, at most 5000. */
    limit: z.number().int().positive().max(5000).optional(),
  }),
  'materials/frames': z.object({
    id: z.string().min(1).max(64),
    from: z.number().nonnegative().optional(),
    to: z.number().nonnegative().optional(),
    /** Index into the filtered frame list. Continue from the previous response's `nextOffset`. */
    offset: z.number().int().nonnegative().optional(),
    /** Default 1000, at most 5000, same as `materials/transcript`. */
    limit: z.number().int().positive().max(5000).optional(),
    /** Also return frames dedup dropped (`keep: false`). Default false. */
    includeDropped: z.boolean().optional(),
  }),
  'materials/chunk': z.object({ id: z.string().min(1).max(64), n: z.number().int().nonnegative() }),
  'materials/outline': z.object({ id: z.string().min(1).max(64) }),
  /** Accepts that the source file changed: stores its current fingerprint. Does not touch the manifest. */
  'materials/refresh': z.object({ id: z.string().min(1).max(64) }),
  /** Rewrites a few transcript lines by hand. `n` is the index in `materials/transcript`'s list. */
  'materials/transcript/edit': z.object({
    revision: z.string().length(64),
    id: z.string().min(1).max(64),
    edits: z
      .array(z.object({ n: z.number().int().nonnegative(), text: z.string().min(1).max(TRANSCRIPT_LINE_MAX_CHARS) }))
      .min(1)
      .max(MAX_TRANSCRIPT_EDITS),
  }),
  /**
   * Hands the selected transcript lines to the model. `all: true` corrects every line; `ns` names
   * individual lines. `persist: false` only previews the changes.
   */
  'materials/transcript/cancel': z.object({ id: z.string().min(1).max(64) }),
  'materials/transcript/correct': z
    .object({
      id: z.string().min(1).max(64),
      revision: z.string().length(64),
      ns: z.array(z.number().int().nonnegative()).min(1).max(MAX_TRANSCRIPT_EDITS).optional(),
      all: z.boolean().optional(),
      /** Default true. */
      persist: z.boolean().optional(),
    })
    .refine(params => params.all === true || params.ns !== undefined, { message: 'either all or ns is required' }),
  /** Copies `transcript.original.json` back over `transcript.json`. */
  'materials/transcript/restore': z.object({ revision: z.string().length(64), id: z.string().min(1).max(64) }),
  // preprocessing
  'preprocess/start': z.object({
    materialId: z.string().min(1).max(64),
    presetId: z.string().min(1).max(128).optional(),
    /** `continue` (default) is a normal start; `retry-failed` retries exhausted chunks; `restart` reruns from probe. */
    mode: z.enum(['continue', 'retry-failed', 'restart']).optional(),
    /** Run `subtitle-correction` after the subtitles stage. Part of the subtitles stage hash, so changing it reruns that stage. */
    correctSubtitles: z.boolean().optional(),
    /** Transcript revision observed by the user before confirming an overwrite/restart. */
    expectedTranscriptRevision: z.string().length(64).optional(),
  }),
  'preprocess/cancel': z.object({ materialId: z.string().min(1).max(64) }),
  /** Without `materialId`, every registered material. */
  'preprocess/status': z.object({ materialId: z.string().min(1).max(64).optional() }),
  'preprocess/presets': z.object({}),
  'preprocess/batch/create': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    title: z.string().max(120).optional(),
    source: z.enum(['batch', 'single', 'import']).optional(),
    materialIds: z.array(z.string().min(1).max(64)).min(1).max(500),
    presetId: z.string().min(1).max(128).optional(),
    correctSubtitles: z.boolean().optional(),
    mode: z.enum(['continue', 'retry-failed', 'restart']).optional(),
    /** Optional per-material transcript revisions observed during confirmation. */
    expectedTranscriptRevisions: z.record(z.string().min(1).max(64), z.string().length(64)).optional(),
    /** Preflight only: returns server-verified disposition per item without persisting or enqueueing. */
    dryRun: z.boolean().optional(),
  }),
  'preprocess/queue/status': z.object({}),
  'preprocess/queue/control': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    expectedRevision: z.number().int().nonnegative().optional(),
    target: z.discriminatedUnion('scope', [
      z.object({ scope: z.literal('queue') }),
      z.object({ scope: z.literal('batch'), batchId: z.string().min(1).max(128) }),
      z.object({
        scope: z.literal('item'),
        itemId: z.string().min(1).max(128),
        expectedAttempt: z.number().int().nonnegative().optional(),
      }),
    ]),
    action: z.enum([
      'pause',
      'resume',
      'cancel',
      'retry-failed',
      'confirm-recovery',
      'confirm-item',
      'clear-finished',
      'dismiss-corrupt',
    ]),
    /** Confirmation binding for `confirm-item`: verified against live transcript/ASR state on the server. */
    confirmationContext: z
      .object({
        kind: z
          .enum([
            'unknown_external_call',
            'transcript_conflict',
            'read_error',
            'checkpoint_missing',
            'checkpoint_corrupt',
            'checkpoint_unreadable',
            'checkpoint_archive_failed',
            'asr_config_changed',
            'legacy_migration_authorization',
          ])
          .optional(),
        transcriptRevision: z.string().length(64).optional(),
        asrConfigSignature: z.string().max(128).optional(),
      })
      .optional(),
    /** For `queue/pause`: wait up to `waitTimeoutMs` until active execution reaches a safe pause boundary. */
    wait: z.boolean().optional(),
    waitTimeoutMs: z.number().int().positive().max(60_000).optional(),
    reason: z.enum(['user', 'workspace_switch', 'keep_transcript', 'keep_original']).optional(),
  }),
  /** Lists child directories of an absolute path. Omitted `path` is the user's home directory. */
  'workspace/browse': z.object({ path: z.string().max(4096).optional() }),
  /** Creates a new subdirectory inside a browsable parent folder. */
  'workspace/mkdir': z.object({ parent: z.string().min(1).max(4096), name: z.string().min(1).max(255) }),
  /** Creates (if empty) and returns the path of a local sample workspace for first-time onboarding. */
  'workspace/createSample': z.object({ locale: z.enum(['zh-CN', 'en-US']).optional() }),
  /** Opens the operating-system folder dialog. `unavailable` means the page should show its own list. */
  'workspace/pick': z.object({}),
  /** Switches the open folder. The WebSocket stays up; a new `hello` follows. */
  'workspace/open': workspaceStampSchema.extend({ path: workspaceTarget }),
  'workspace/validate': z.object({ path: workspaceTarget }),
  'workspace/recent': z.object({}),
  /** Drops one path from the recent list (only revokes trust when `revokeTrust: true`). */
  'workspace/forget': z.object({ path: z.string().min(1).max(4096), revokeTrust: z.boolean().optional() }),
  /** Revokes trust for one path while keeping it in the recent list. */
  'workspace/untrust': z.object({ path: z.string().min(1).max(4096) }),
  /** Trusts or untrusts the folder that is open now. */
  'workspace/trust': workspaceStampSchema.extend({ trusted: z.boolean() }),
  /** Reads persisted layout/tabs/playback recovery state for the currently bound workspace. */
  'workspace/state/get': z.object({}),
  // Unbound Start page & global history
  'home/open': z.object({
    backendInstanceId: z.uuid(),
    requestId: z.string().min(1).max(128),
    path: workspaceTarget,
  }),
  'history/list': historyQuerySchema,
  'history/update': historyEditSchema,
  'history/fileOpened': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    relativePath: requestPath,
    kind: historyFileKindSchema,
    sourceVersion: z.string().min(1).max(256),
    lastLine: z.number().int().positive().optional(),
    time: z.number().finite().nonnegative().optional(),
    duration: z.number().finite().nonnegative().optional(),
  }),
  'history/filePosition': workspaceStampSchema.extend({
    relativePath: requestPath,
    sourceVersion: z.string().min(1).max(256),
    lastLine: z.number().int().positive().optional(),
    time: z.number().finite().nonnegative().optional(),
    duration: z.number().finite().nonnegative().optional(),
  }),
  'history/recover': z.object({}),
  'workspaces/trusted/list': z.object({}),
  // Notes core (N0–N6)
  'notes/search': z.object({
    q: z.string().max(500).optional(),
    limit: z.number().int().positive().max(200).optional(),
    offset: z.number().int().nonnegative().optional(),
    boundMaterialId: z.string().min(1).max(64).optional(),
    recentPaths: z.array(requestPath).max(100).optional(),
  }),
  'notes/bindings/get': z.object({ materialId: z.string().min(1).max(64) }),
  'notes/bindings/set': workspaceStampSchema.extend({
    materialId: z.string().min(1).max(64),
    defaultNotePath: requestPath.nullable().optional(),
    defaultNoteId: z.string().min(1).nullable().optional(),
    companionPaths: z.array(requestPath).max(10).optional(),
    companionDocIds: z.array(z.string().min(1)).max(10).optional(),
    expectedVersion: z.number().int().nonnegative().optional(),
  }),
  'notes/capture': z.object({
    materialId: z.string().min(1).max(64),
    timeSec: z.number().finite().nonnegative(),
    expectedFingerprint: z.string().min(1).optional(),
    notePath: requestPath.optional(),
  }),
  'notes/plan': notePlanRequestSchema,
  'notes/start': workspaceStampSchema.extend({
    planId: z.string().min(1),
    planDigest: z.string().min(1),
    requestId: z.string().min(1).max(128),
  }),
  'notes/status': z.object({ jobId: z.string().min(1).optional() }),
  'notes/cancel': z.object({ jobId: z.string().min(1) }),
  'notes/draft': z.object({ jobId: z.string().min(1) }),
  'notes/propose': workspaceStampSchema.extend({
    jobId: z.string().min(1),
    draftVersion: z.number().int().positive(),
    acceptedSlotIds: z.array(z.string().min(1)).max(200),
  }),
  'notes/revertSlot': workspaceStampSchema.extend({
    path: requestPath,
    slotId: z.string().min(1),
  }),
  'notes/sources': z.object({
    path: requestPath,
    line: z.number().int().positive().optional(),
    heading: z.string().max(300).optional(),
    overlayText: z.string().max(2_000_000).optional(),
  }),
  'notes/backlinks': z.object({
    materialId: z.string().min(1).max(64).optional(),
    docPath: requestPath.optional(),
    tSec: z.number().finite().nonnegative().optional(),
    fromSec: z.number().finite().nonnegative().optional(),
    toSec: z.number().finite().nonnegative().optional(),
    overlay: z.object({ path: requestPath, text: z.string().max(2_000_000) }).optional(),
  }),
  'notes/possibleSources': z.object({
    queryText: z.string().min(1).max(2000),
    materialId: z.string().min(1).max(64).optional(),
    limit: z.number().int().positive().max(50).optional(),
  }),
  'notes/refs/rebuild': z.object({}),
  'notes/history/list': z.object({ path: requestPath }),
  'notes/history/read': z.object({ path: requestPath, versionId: z.string().min(1) }),
  'notes/history/restore': workspaceStampSchema.extend({
    path: requestPath,
    versionId: z.string().min(1),
    expectedMtimeMs: z.number().optional(),
  }),
  'notes/history/clear': workspaceStampSchema.extend({ path: requestPath }),
  'notes/draft/save': workspaceStampSchema.extend({
    windowId: z.string().min(1).max(128),
    path: requestPath,
    baseDigest: z.string().nullable(),
    text: z.string().max(2_000_000),
  }),
  'notes/draft/list': z.object({ windowId: z.string().min(1).max(128).optional() }),
  'notes/draft/clear': workspaceStampSchema.extend({ windowId: z.string().min(1).max(128), path: requestPath }),
  // Video conversations & history (R3)
  'conversation/resolveVideo': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    materialId: z.string().min(1).max(64),
    sourceVersion: z.string().min(1).max(256),
    title: z.string().min(1).max(200).optional(),
    path: requestPath.optional(),
  }),
  'conversation/create': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    title: z.string().min(1).max(200).optional(),
  }),
  'conversation/activate': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
    knownRevision: z.number().int().nonnegative().optional(),
    visible: z.boolean().optional(),
    replay: z.boolean().optional(),
    resetSession: z.boolean().optional(),
  }),
  'conversation/detach': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(128),
    seq: z.number().int().nonnegative(),
  }),
  'conversation/list': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    q: z.string().max(500).default(''),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().positive().max(200).default(50),
  }),
  'conversation/update': workspaceStampSchema.extend({
    edit: conversationEditSchema,
  }).or(workspaceStampSchema.extend(conversationEditSchema.options[0].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[1].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[2].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[3].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[4].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[5].shape))
    .or(workspaceStampSchema.extend(conversationEditSchema.options[6].shape)),
  // File mentions & workspace full-text search (R4)
  'files/suggest': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    q: z.string().max(500).default(''),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().positive().max(200).default(20),
    recentPaths: z.array(z.string().max(4096)).max(100).optional(),
    openPaths: z.array(z.string().max(4096)).max(100).optional(),
  }),
  'search/query': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    q: z.string().max(500),
    cursor: z.string().max(512).optional(),
    limit: z.number().int().positive().max(200).default(50),
    overlays: z.record(z.string(), z.string().max(512_000)).optional(),
  }),
  // External file drag-drop streaming uploads (R5)
  'uploads/prepare': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    targetDir: z.string().max(4096).default(''),
    files: z.array(uploadFileSpecSchema).min(1).max(200),
    choices: z.record(z.string(), z.enum(['keepBoth', 'skip'])).default({}),
  }),
  'uploads/status': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    uploadId: z.string().min(1).max(128),
  }),
  'uploads/finish': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    uploadId: z.string().min(1).max(128),
  }),
  'uploads/cancel': workspaceStampSchema.extend({
    requestId: z.string().min(1).max(128),
    uploadId: z.string().min(1).max(128),
  }),
  // Note mention validation helper (R4)
  'mentions/resolve': workspaceStampSchema.extend({
    mentions: z.array(mentionSpanSchema).max(50),
  }),
  /** Updates persisted recovery state for the bound workspace (excludes note contents, chat history, credentials). */
  'workspace/state/set': workspaceStampSchema.extend(workspaceStatePatchSchema.shape),
  // Plugin host (user-scoped trusted local plugins + declarative extensions)
  'plugins/list': z.object({}).default({}),
  'plugins/installLocal': z.object({
    path: z.string().min(1).max(4096),
    mode: z.enum(['link', 'managed']).default('link'),
    acknowledgeLocalCode: z.boolean().optional(),
  }),
  'plugins/setEnabled': z.object({
    id: z.string().min(1).max(80),
    enabled: z.boolean(),
    acknowledgeLocalCode: z.boolean().optional(),
  }),
  'plugins/reload': z.object({ id: z.string().min(1).max(80) }),
  'plugins/uninstall': z.object({ id: z.string().min(1).max(80) }),
  'plugins/command': z.object({
    id: z.string().min(1).max(80),
    command: z.string().min(1).max(80),
    args: z.unknown().optional(),
    workspaceId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    workspaceEpoch: z.int().positive().optional(),
    backendInstanceId: z.uuid().optional(),
  }),
  'plugins/storage/get': z.object({ pluginId: z.string().min(1).max(80), key: z.string().min(1).max(128) }),
  'plugins/storage/set': z.object({ pluginId: z.string().min(1).max(80), key: z.string().min(1).max(128), value: z.unknown() }),
} as const

export type GatewayMethod = keyof typeof gatewayRequestSchemas
export type GatewayParams<M extends GatewayMethod> = z.infer<(typeof gatewayRequestSchemas)[M]>
export type FsCreateParams = GatewayParams<'fs/create'>
export type FsWriteParams = GatewayParams<'fs/write'>

/** One pipeline stage as the browser sees it. */
export interface PreprocessStageStatus {
  stage: PipelineStage
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped' | 'cancelled'
  progress?: { done: number; total: number }
  /** A step inside the stage that did not work without failing it (the optional subtitle correction). */
  warning?: string
}

/**
 * Preprocessing of one material. `aiAvailable` is false when the backend has no `_folio/task`:
 * understanding and summary are `skipped` and that is not an error.
 */
export interface PreprocessStatus {
  materialId: string
  phase: 'idle' | 'queued' | 'running' | 'pausing' | 'paused' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  stage?: PipelineStage
  stages: PreprocessStageStatus[]
  currentChunk?: number
  chunks?: { done: number; failed: number; total: number }
  error?: string
  /** Untranslated cause, shown only inside the expandable detail. */
  errorDetail?: string
  retryable: boolean
  aiAvailable: boolean
  /** Earliest stage start in the manifest. A later run that resumes finished stages keeps this value. */
  startedAt?: string
  /** Id of the run that produced this status. Absent when no stage has recorded one. */
  runId?: string
  /** Start time of the first stage of `runId`. Later than `startedAt` when a run resumes finished stages. */
  runStartedAt?: string
  finishedAt?: string
  /** Queue metadata when managed by a workspace preprocess batch. */
  batchId?: string
  queueItemId?: string
  userPaused?: boolean
  waitingForInFlightRequest?: boolean
  needsConfirmation?: boolean
  confirmationKind?: PreprocessConfirmationKind
  confirmationReason?: string
  confirmationTarget?: PreprocessConfirmationTarget
  transcriptRevision?: string
}

export type PreprocessConfirmationKind =
  | 'unknown_external_call'
  | 'transcript_conflict'
  | 'read_error'
  | 'checkpoint_missing'
  | 'checkpoint_corrupt'
  | 'checkpoint_unreadable'
  | 'checkpoint_archive_failed'
  | 'asr_config_changed'
  | 'legacy_migration_authorization'

export interface PreprocessConfirmationTarget {
  transcriptRevision?: string
  asrConfigSignature?: string
  checkpointOpId?: string
}

export type PreprocessQueueMode = 'running' | 'pausing' | 'paused' | 'recovery-required'

export type PreprocessQueueItemState =
  | 'queued'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'interrupted'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'skipped'

export type PreprocessBatchItemDisposition = 'accepted' | 'skipped' | 'rejected'

export type PreprocessBatchReasonCode =
  | 'already_done'
  | 'already_in_queue'
  | 'duplicate_in_request'
  | 'not_found'
  | 'not_video'
  | 'missing_source'
  | 'stale_source'
  | 'corrupt_manifest'
  | 'unsupported_manifest'
  | 'manual_transcript_conflict'
  | 'transcript_conflict'
  | 'read_error'
  | 'untrusted'
  | 'invalid'

export interface PreprocessBatchReceiptItem {
  materialId: string
  title?: string
  path?: string
  disposition: PreprocessBatchItemDisposition
  itemId?: string
  existingItemId?: string
  existingBatchId?: string
  reasonCode?: PreprocessBatchReasonCode
  reason?: string
}

export interface PreprocessBatchView {
  id: string
  requestId: string
  title: string
  source: 'batch' | 'single' | 'import'
  createdAt: number
  presetId: string
  presetRevision: string
  correctSubtitles: boolean
  mode: 'continue' | 'retry-failed' | 'restart'
  acceptedCount: number
  skippedCount: number
  rejectedCount: number
  /** Counts of terminal items cleared from this active batch by history cleanup or trimming. */
  clearedSucceeded?: number
  clearedFailed?: number
  clearedCancelled?: number
  clearedSkipped?: number
  receipts: PreprocessBatchReceiptItem[]
}

export interface PreprocessQueueItemView {
  id: string
  batchId: string
  materialId: string
  title: string
  path: string
  order: number
  state: PreprocessQueueItemState
  userPaused: boolean
  attempt: number
  runId?: string
  mode: 'continue' | 'retry-failed' | 'restart'
  sourceFingerprint: string
  acceptedTranscriptRevision?: string
  publishedTranscriptRevision?: string
  createdAt: number
  updatedAt: number
  startedAt?: number
  finishedAt?: number
  stage?: PipelineStage
  stageProgress?: { done: number; total: number }
  errorCode?: string
  error?: string
  needsConfirmation?: boolean
  confirmationKind?: PreprocessConfirmationKind
  confirmationReason?: string
  confirmationTarget?: PreprocessConfirmationTarget
  skipReason?: string
  waitingForInFlightRequest?: boolean
}

export interface PreprocessQueueSnapshot {
  version: 1
  workspaceId: string
  revision: number
  /** Monotonic event sequence within this server instance; advances even on transient fault notices. */
  eventSeq?: number
  mode: PreprocessQueueMode
  userPaused?: boolean
  pauseReason?: string
  pauseDetail?: string
  corruptBackupPath?: string
  unsupportedVersion?: { found: number; supported: number; filePath: string }
  migrationBackupPath?: string
  persistenceError?: string
  activeItemId?: string
  batches: PreprocessBatchView[]
  items: PreprocessQueueItemView[]
}

/** Result of every request method. */
export interface GatewayResults {
  'session/new': { sessionId: string; configOptions: SessionConfigOption[] }
  'session/list': { sessions: SessionInfo[] }
  'session/load': { configOptions: SessionConfigOption[]; incompleteReplay?: boolean }
  'session/prompt': { stopReason: StopReason }
  'session/close': Record<string, never>
  'session/set_config_option': { configOptions: SessionConfigOption[] }
  'learning/presets/list': PresetsListResult
  'learning/presets/get': PresetsGetResult
  'learning/context_pack': ContextPackOutput
  'learning/context_pack/invalidate': { invalidated: boolean }
  'learning/note': { draft: NoteTaskOutput; proposal?: ReviewProposal }
  'learning/verify': { driverId: string; verified: boolean; reason: string; verifiedAt?: string }
  'ai/session_models': NonNullable<BackendState['sessionModels']>
  'review/list': { proposals: ReviewProposal[] }
  'review/propose': { proposal: ReviewProposal }
  'review/decide': { status: ReviewProposal['status']; proposal: ReviewProposal; written?: FsWriteResult; reason?: string }
  'ai/complete': CompleteResult
  'ai/task': TaskResult
  'ai/transcribe': TranscribeResult
  'ai/ocr': OcrResult
  'ai/presets/list': PresetsListResult
  'ai/presets/get': PresetsGetResult
  'ai/models/list': ModelsListResult
  'ai/roles/set': RolesSetResult
  'backend/status': BackendState
  'backend/restart': BackendState
  'backend/logs': { lines: string[] }
  'settings/get': SettingsView
  'settings/set': SettingsView
  'fs/list': { entries: FsEntry[]; truncated: boolean; total?: number; nextOffset?: number }
  'fs/read': FsFile
  'fs/create': FsWriteResult
  'fs/write': FsWriteResult
  'fs/mkdir': Record<string, never>
  'fs/rename': Record<string, never>
  'fs/delete': Record<string, never>
  'fs/trash/list': { entries: { id: string; originalPath: string; type: 'file' | 'directory'; deletedAt: number; size: number }[] }
  'fs/trash/restore': { path: string }
  'fs/trash/empty': { removed: number }
  'annotations/list': { annotations: { id: string; path: string; kind: 'pdf' | 'epub'; page?: number; section?: string; quote: string; note?: string; color: 'yellow' | 'blue' | 'green'; createdAt: number }[] }
  'annotations/add': { annotation: { id: string; path: string; kind: 'pdf' | 'epub'; page?: number; section?: string; quote: string; note?: string; color: 'yellow' | 'blue' | 'green'; createdAt: number } }
  'annotations/remove': { removed: boolean }
  'collections/list': { collections: { id: string; name: string; paths: string[]; createdAt: number; updatedAt: number }[] }
  'collections/save': { collection: { id: string; name: string; paths: string[]; createdAt: number; updatedAt: number } }
  'collections/delete': { removed: boolean }
  'fs/subscribe': { watching: boolean }
  'fs/unsubscribe': Record<string, never>
  'materials/list': { materials: MaterialView[]; registryError?: string }
  'materials/register': { material: MaterialView }
  'materials/relocate': { material: MaterialView }
  'materials/remove': Record<string, never>
  'materials/get': {
    material: MaterialView
    manifest?: MaterialManifest
    /** Current transcript revision (covering fingerprint, transcript bytes, and backup; exists even without a transcript). */
    transcriptRevision?: string
    /** Set when the manifest exists but cannot be parsed. The request still succeeds. */
    manifestError?: { code: 'corrupt' | 'unsupported' | 'not_a_file' | 'too_large'; message: string }
  }
  /**
   * `limit` (default 2000, max 5000) caps how many segments are considered. The JSON of one
   * response also stops at 4 MiB. Either cap sets `truncated` and `nextOffset` (an index into the
   * filtered list, so the next call passes it as `offset`). A single segment larger than 4 MiB is
   * still returned, with `truncated: true`, so paging can move forward.
   */
  'materials/transcript': {
    revision: string
    segments: { start: number; end: number; text: string }[]
    total: number
    language?: string
    source: 'external' | 'embedded' | 'asr'
    coverageEnd?: number
    /** Who corrected the transcript, when it has been corrected. */
    corrected?: TranscriptCorrection
    truncated?: boolean
    nextOffset?: number
  }
  /**
   * `offset`/`limit` (default 1000, max 5000) page the filtered frame list by index, then the same
   * 4 MiB cap as transcript applies. `nextOffset` is the index to pass back as `offset`.
   */
  'materials/frames': {
    intervalSec: number
    frames: FramesIndex['frames']
    total: number
    truncated?: boolean
    nextOffset?: number
  }
  'materials/chunk': ChunkResult
  'materials/outline': { outline: Outline['outline']; summary?: string }
  'materials/refresh': { material: MaterialView }
  /** The edited lines as they now read, plus what the correction record says. */
  'materials/transcript/edit': {
    revision: string
    segments: { n: number; start: number; end: number; text: string }[]
    corrected?: TranscriptCorrection
  }
  /** `updated` lists only the lines that actually changed. `persist: false` leaves the file alone. */
  'materials/transcript/cancel': { cancelled: boolean }
  'materials/transcript/correct': {
    review?: boolean
    revision: string
    updated: { n: number; text: string; before: string }[]
    corrected?: TranscriptCorrection
  }
  /** Every segment after the restore, paged like `materials/transcript`. A missing backup is `not_ready`. */
  'materials/transcript/restore': {
    revision: string
    segments: { start: number; end: number; text: string }[]
    total: number
    truncated?: boolean
    nextOffset?: number
  }
  'preprocess/start': { status: PreprocessStatus }
  'preprocess/cancel': { status: PreprocessStatus }
  'preprocess/status': { items: PreprocessStatus[] }
  'preprocess/presets': { presets: { id: string; title: string; isDefault: boolean }[] }
  'preprocess/batch/create': {
    batchId?: string
    revision: number
    replayed?: boolean
    dryRun?: boolean
    receipts: PreprocessBatchReceiptItem[]
    acceptedCount: number
    skippedCount: number
    rejectedCount: number
    queue: PreprocessQueueSnapshot
  }
  'preprocess/queue/status': WorkspaceStamp & {
    queue: PreprocessQueueSnapshot
  }
  'preprocess/queue/control': {
    revision: number
    replayed?: boolean
    affectedItemIds: string[]
    queue: PreprocessQueueSnapshot
  }
  'workspace/browse': {
    path: string
    /** Parent directory, or `null` at a filesystem root (and for the Windows drive list). */
    parent: string | null
    entries: { name: string; path: string }[]
    truncated?: boolean
  }
  'workspace/mkdir': { path: string }
  'workspace/createSample': { path: string }
  'workspace/pick': { status: 'picked'; path: string } | { status: 'cancelled' } | { status: 'unavailable' } | { status: 'busy' }
  'workspace/validate': { path: string; workspaceId: string }
  'workspace/open': WorkspaceStamp & { path: string; name: string; trust: 'trusted' | 'untrusted' }
  'workspace/recent': {
    recent: { path: string; name: string; lastOpened: number; trusted: boolean }[]
    /** Set when `workspaces.json` could not be parsed. The list is then empty. */
    errors?: string[]
  }
  'workspace/forget': Record<string, never>
  'workspace/untrust': { path: string; currentUntrusted: boolean }
  'workspace/trust': { path: string; trust: 'trusted' | 'untrusted' }
  'workspace/state/get': { workspaceId: string; state: WorkspaceRecoveryState | null }
  'workspace/state/set': { state: WorkspaceRecoveryState }
  // Start page & global history
  'home/open': WorkspaceStamp & { path: string; name: string; trust: 'trusted' | 'untrusted' }
  'history/list': {
    revision: number
    rows: (WorkspaceHistoryEntry | FileHistoryEntry)[]
    total: number
    nextCursor?: string
    corrupt?: boolean
    error?: string
    lastActiveId: string | null
  }
  'history/update': { revision: number }
  'history/fileOpened': { revision: number }
  'history/filePosition': Record<string, never>
  'history/recover': { revision: number; backupPath?: string }
  'workspaces/trusted/list': { trusted: { path: string; displayName: string }[] }
  // Notes core (N0–N6)
  'notes/search': { rows: NoteSearchRow[]; total: number; truncated: boolean }
  'notes/bindings/get': NoteBindingView
  'notes/bindings/set': NoteBindingView
  'notes/capture': { frameId: string; digest: string; url: string; relativePath?: string; timeSec: number; sourceVersion: string; width?: number; height?: number }
  'notes/plan': NotePlanResult
  'notes/start': { job: NoteJobSnapshot }
  'notes/status': { jobs: NoteJobSnapshot[] }
  'notes/cancel': { job: NoteJobSnapshot }
  'notes/draft': { job: NoteJobSnapshot }
  'notes/propose': { job: NoteJobSnapshot; proposal: ReviewProposal }
  'notes/revertSlot': { proposal: ReviewProposal }
  'notes/sources': { hits: NoteSourceHit[] }
  'notes/backlinks': {
    hits: NoteBacklinkHit[]
    status: { scanned: number; pending: number; skipped: number; broken: number; truncated: boolean; ready: boolean }
  }
  'notes/possibleSources': { hits: NoteBacklinkHit[] }
  'notes/refs/rebuild': { scanned: number; pending: number; skipped: number; broken: number; truncated: boolean }
  'notes/history/list': { noteId: string; versions: NoteHistoryVersion[] }
  'notes/history/read': { meta: NoteHistoryVersion; content: string }
  'notes/history/restore': { path: string; versionId: string; backupVersionId?: string; size: number; mtimeMs: number }
  'notes/history/clear': { removed: number }
  'notes/draft/save': { savedAt: number }
  'notes/draft/list': {
    drafts: { windowId: string; noteId: string; path: string; baseDigest: string | null; text: string; savedAt: number }[]
  }
  'notes/draft/clear': Record<string, never>
  'conversation/resolveVideo': { conversation: Conversation; binding: VideoBinding; created: boolean; sourceChanged: boolean }
  'conversation/create': { conversation: Conversation }
  'conversation/activate': ConversationActivateResult
  'conversation/detach': { retainedForPendingWork: boolean }
  'conversation/list': { rows: ConversationListRow[]; nextCursor?: string; revision: number; corrupt?: boolean; error?: string }
  'conversation/update': { revision: number }
  'files/suggest': { rows: FileCandidate[]; nextCursor?: string; revision: number }
  'search/query': { rows: SearchHit[]; nextCursor?: string; revision: number; skipped?: { path: string; reason: string }[] }
  'uploads/prepare': { items: UploadPrepareItem[] }
  'uploads/status': UploadStatus
  'uploads/finish': UploadStatus
  'uploads/cancel': UploadStatus
  'mentions/resolve': {
    results: {
      fileId: string
      relativePath: string
      ok: boolean
      reason?: string
      current?: { fileId: string; relativePath: string; sourceVersion: string }
    }[]
  }
  'plugins/list': { plugins: PluginSnapshot[]; errors: PluginLoadError[]; revision: number }
  'plugins/installLocal': { plugin: PluginSnapshot }
  'plugins/setEnabled': { plugin: PluginSnapshot }
  'plugins/reload': { plugin: PluginSnapshot }
  'plugins/uninstall': { removed: boolean }
  'plugins/command': { result: unknown }
  'plugins/storage/get': { value: unknown }
  'plugins/storage/set': { ok: true }
}
export type GatewayResult<M extends GatewayMethod> = GatewayResults[M]

/** One request message per method, so that `params` is typed by `method`. */
export type GatewayRequest = {
  [M in GatewayMethod]: { type: 'request'; id: string; method: M; params: GatewayParams<M> }
}[GatewayMethod]

export interface PermissionResponseMessage {
  type: 'permission/response'
  /** The `requestId` of the `permission/request` event. */
  requestId: string
  /** The chosen option; leave out to dismiss the request (outcome `cancelled`). */
  optionId?: string
}

export type ClientMessage =
  | GatewayRequest
  | PermissionResponseMessage
  | { type: 'session/cancel'; sessionId: string }
  /** Cancels an in-flight `ai/*` request (sends `$/cancel_request`). */
  | { type: 'ai/cancel'; requestId: string }
  | { type: 'ping' }

/** Envelope check; `params` are validated per method by `gatewayRequestSchemas`. */
export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('request'),
    id: z.string().min(1).max(128),
    method: z.string().min(1).max(64),
    params: z.unknown().optional(),
  }),
  z.object({
    type: z.literal('permission/response'),
    requestId: z.string().min(1).max(128),
    optionId: z.string().min(1).max(256).optional(),
  }),
  z.object({ type: z.literal('session/cancel'), sessionId: z.string().min(1) }),
  z.object({ type: z.literal('ai/cancel'), requestId: z.string().min(1).max(256) }),
  z.object({ type: z.literal('ping') }),
])

// ───────────────────────── server -> client ─────────────────────────

export interface HelloMessage extends WorkspaceStamp {
  type: 'hello'
  protocol: typeof GATEWAY_PROTOCOL_VERSION
  /** Base name of the workspace folder. */
  workspace: string
  /** Canonical path of the open folder. */
  workspacePath: string
  /** Whether this folder is trusted. Untrusted means the AI backend is not started. */
  trust: 'trusted' | 'untrusted'
  backend: BackendState
  connectionId: number
}

export type ResponseMessage =
  | { type: 'response'; id: string; ok: true; result: unknown }
  | { type: 'response'; id: string; ok: false; error: GatewayError }

/** Typed response for one method. */
export type TypedResponse<M extends GatewayMethod> =
  | { type: 'response'; id: string; ok: true; result: GatewayResult<M> }
  | { type: 'response'; id: string; ok: false; error: GatewayError }

export interface BackendStatusMessage {
  type: 'backend/status'
  backend: BackendState
}

/** A forwarded ACP `session/update` notification. */
export interface SessionUpdateMessage {
  type: 'session/update'
  sessionId: string
  update: SessionUpdate
}

/** A forwarded ACP `session/request_permission`. Answer with a `permission/response` message. */
export interface PermissionRequestMessage {
  type: 'permission/request'
  requestId: string
  sessionId: string
  /** For edits, `content` carries `diff` blocks as the agent sent them. ACP v1 and v2 shape them differently. */
  toolCall: ToolCallUpdate
  options: PermissionOption[]
}

/** The request was answered (by any tab) or withdrawn by the backend. Remove the card. */
export interface PermissionResolvedMessage {
  type: 'permission/resolved'
  requestId: string
  outcome: 'selected' | 'cancelled'
  optionId?: string
}

/**
 * Forwarded `_folio/message/abandoned`: discard the message already streamed under `messageId`
 * (the backend retried; ACP v1 cannot retract chunks). The server drops chunks of that
 * message that are still in flight, but chunks forwarded before this notice are the
 * client's to discard. Key on `messageId`; do not rely on the order of this notice
 * relative to `session/update` events.
 */
export interface MessageAbandonedMessage {
  type: 'message/abandoned'
  sessionId: string
  messageId: string
  reason?: string
}

/** Forwarded `_folio/complete/delta`; `requestId` is the one the client sent. */
export interface CompleteDeltaMessage {
  type: 'complete/delta'
  requestId: string
  index: number
  text: string
}

/** Forwarded `_folio/task/progress`; `requestId` is the one the client sent. */
export interface TaskProgressMessage {
  type: 'task/progress'
  requestId: string
  stage?: string
  progress?: number
  message?: string
}

/** Batched file changes, sent to connections that called `fs/subscribe`. */
export interface FsChangedMessage extends WorkspaceStamp {
  type: 'fs/changed'
  changes: FsChange[]
}

export type FsWatchStatusMessage = WorkspaceStamp & (
  | { type: 'fs/watch-status'; watching: true; reason: 'missing_filename' | 'recovered' }
  | { type: 'fs/watch-status'; watching: false; reason: 'watch_error' }
)

/** One row of `.folio/materials.json`, plus whether the source file has changed since import. */
export interface MaterialView {
  id: string
  kind: 'video' | 'pdf' | 'epub'
  path: string
  title: string
  addedAt: string
  fingerprint: string
  stale: boolean
}

/** The registry changed (register or remove). Clients should reload with `materials/list`. */
export interface MaterialsChangedMessage {
  type: 'materials/changed'
}

/** One pipeline event. Terminal events are always pushed; others follow the runner's 250 ms throttle. */
export interface PreprocessProgressMessage {
  type: 'preprocess/progress'
  status: PreprocessStatus
  workspaceId?: string
  workspaceEpoch?: number
  backendInstanceId?: string
}

/** Workspace preprocessing queue state change (authoritative snapshot with monotonic revision + instance eventSeq). */
export interface PreprocessQueueChangedMessage extends WorkspaceStamp {
  type: 'preprocess/queue/changed'
  revision: number
  eventSeq?: number
  queue: PreprocessQueueSnapshot
}

/** A client message that could not be handled at all (no request id to answer). */
export interface ErrorMessage {
  type: 'error'
  error: GatewayError
}

/** Immediately emitted when `session/prompt` returns the agent's canonical user `messageId`. */
export interface PromptAcceptedMessage {
  type: 'prompt/accepted'
  sessionId: string
  submissionId: string
  messageId: string
}

export interface ReviewProposalMessage {
  type: 'review/proposal'
  proposal: ReviewProposal
}

export interface ReviewResolvedMessage {
  type: 'review/resolved'
  proposal: ReviewProposal
}

export interface HomeHelloMessage {
  type: 'home/hello'
  protocol: typeof GATEWAY_PROTOCOL_VERSION
  backendInstanceId: string
  revision: number
  launchMode: 'explicit' | 'resume' | 'home'
  reason?: string
  connectionId: number
}

export interface HistoryChangedMessage {
  type: 'history/changed'
  revision: number
}

export interface NoteJobUpdatedMessage {
  type: 'notes/jobUpdated'
  job: NoteJobSnapshot
}

export interface ConversationChangedMessage extends WorkspaceStamp {
  type: 'conversation/changed'
  revision: number
}

export interface UploadsProgressMessage extends WorkspaceStamp {
  type: 'uploads/progress'
  item: UploadStatus
}

export interface PluginsChangedMessage {
  type: 'plugins/changed'
  revision: number
}

export type ServerMessage =
  | HelloMessage
  | HomeHelloMessage
  | HistoryChangedMessage
  | NoteJobUpdatedMessage
  | ConversationChangedMessage
  | UploadsProgressMessage
  | PluginsChangedMessage
  | ResponseMessage
  | BackendStatusMessage
  | SessionUpdateMessage
  | PromptAcceptedMessage
  | PermissionRequestMessage
  | PermissionResolvedMessage
  | ReviewProposalMessage
  | ReviewResolvedMessage
  | MessageAbandonedMessage
  | CompleteDeltaMessage
  | TaskProgressMessage
  | FsChangedMessage
  | FsWatchStatusMessage
  | { type: 'materials/transcriptChanged'; id: string; revision: string }
  | MaterialsChangedMessage
  | PreprocessProgressMessage
  | PreprocessQueueChangedMessage
  | ErrorMessage
  | { type: 'pong' }

export type ServerMessageType = ServerMessage['type']

/** Narrows a request's content blocks for callers that build prompts. */
export type PromptBlocks = ContentBlock[]

// ───────────────────────── preprocess: names used by the web client ─────────────────────────
// The contract itself is declared above (request schemas in `gatewayRequestSchemas`, results in
// `GatewayResults`, the push in `ServerMessage`). These aliases keep the web imports stable.

export type PreprocessPreset = GatewayResults['preprocess/presets']['presets'][number]
export type PreprocessResults = Pick<
  GatewayResults,
  | 'preprocess/start'
  | 'preprocess/cancel'
  | 'preprocess/status'
  | 'preprocess/presets'
  | 'preprocess/batch/create'
  | 'preprocess/queue/status'
  | 'preprocess/queue/control'
>
