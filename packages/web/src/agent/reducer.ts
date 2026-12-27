/**
 * State of the agent conversation, as a pure reducer over what the gateway pushes
 * (`session/update`, `permission/*`, `message/abandoned`) and what the UI does
 * (send, finish, create a session). No React and no I/O in here.
 */
import { isHiddenBlock } from '@folio/protocol'
import type { MentionSpan, ReaderContext } from '@folio/protocol'
import { t } from '../i18n/index.ts'
import type { ChatTimeNode } from '../state/appStore.ts'
import { currentModelName, currentPresetName } from './config.ts'
import { parseImageBlocks } from './imageAttachments.ts'
import type { UserImage } from './imageAttachments.ts'

export type { UserImage } from './imageAttachments.ts'
import type {
  ConfigOption,
  PermissionOption,
  PermissionRequestMessage,
  PermissionResolvedMessage,
  ReviewProposal,
  SessionUpdate,
  StopReason,
  ToolContent,
  ToolKind,
  ToolStatus,
} from '../gateway/types.ts'

export type SessionPhase = 'none' | 'creating' | 'ready' | 'failed'

export type NoticeCode = 'cancelled' | 'refusal' | 'max_tokens' | 'max_turn_requests' | 'failed' | 'session_lost' | 'connection_lost' | 'agent' | 'incomplete_replay'
export type NoticeTone = 'info' | 'warning' | 'error'

interface ItemBase {
  materialId?: string
  /** Stable React key, unique within the conversation. */
  key: string
}

export interface UserTimeNode {
  readonly label: string
  readonly materialId: string
  readonly t: number
  readonly endT?: number
}

export interface UserSubmissionSnapshot {
  readonly text: string
  readonly images?: readonly UserImage[]
  readonly mentions?: readonly MentionSpan[]
  readonly timeNodes?: readonly ChatTimeNode[]
  readonly readerContext?: ReaderContext
  readonly scopedPaths?: readonly string[]
}

export interface UserItem extends ItemBase {
  file?: string
  type: 'user'
  /** Client-generated submission id (`idempotencyKey`) for pending local echo correlation. */
  submissionId?: string
  /** Canonical agent-assigned user message id (used for echo deduplication, never text!). */
  messageId?: string
  text: string
  /** Images attached to this user turn (from local send or replayed ACP `image` content blocks). */
  images?: readonly UserImage[]
  /** What the agent was told the user is looking at (shown as a small chip). */
  context: string | null
  /** Explicit video time nodes pinned to this message. */
  timeNodes?: readonly UserTimeNode[]
  /** Original submission snapshot so regenerate replays exact mentions/timeNodes/readerContext/scope. */
  snapshot?: UserSubmissionSnapshot
}

/** A run of assistant text. The same `messageId` can appear in several items when tool cards interleave. */
export interface AssistantItem extends ItemBase {
  type: 'assistant'
  messageId: string | null
  text: string
  /** Display name of the preset that produced this answer. Absent for replayed history. */
  presetName?: string
  /** Display name of the model that produced this answer. Absent for replayed history. */
  modelName?: string
}

export interface ThoughtItem extends ItemBase {
  type: 'thought'
  messageId: string | null
  text: string
  /** Display name of the preset that produced this answer. Absent for replayed history. */
  presetName?: string
  modelName?: string
}

export interface ToolLocation {
  path: string
  line?: number | null
}

export interface ToolItem extends ItemBase {
  type: 'tool'
  toolCallId: string
  /** Display name of the preset in effect when this card was created. Absent for replayed history. */
  presetName?: string
  modelName?: string
  title: string
  kind: ToolKind | null
  status: ToolStatus
  content: ToolContent[]
  rawInput: unknown
  rawOutput: unknown
  locations?: ToolLocation[]
  toolName?: string
  meta?: Record<string, unknown>
}

export type PermissionState = 'pending' | 'answering' | 'resolved'

export interface PermissionItem extends ItemBase {
  attachedFile?: string
  type: 'permission'
  requestId: string
  toolCallId: string
  /** Display name of the preset in effect when this card was created. Absent for replayed history. */
  presetName?: string
  modelName?: string
  title: string
  kind: ToolKind | null
  content: ToolContent[]
  rawInput?: unknown
  locations?: ToolLocation[]
  toolName?: string
  meta?: Record<string, unknown>
  options: PermissionOption[]
  state: PermissionState
  /** How it ended; `null` while pending. */
  outcome: 'selected' | 'cancelled' | null
  /** The option picked (or being sent, while `answering`). */
  optionId: string | null
}

export interface NoticeItem extends ItemBase {
  staleApproval?: string
  type: 'notice'
  tone: NoticeTone
  code: NoticeCode
  detail: string | null
}

export interface ProposalItem extends ItemBase {
  type: 'proposal'
  proposal: ReviewProposal
  deciding?: boolean
}

export type ChatItem = UserItem | AssistantItem | ThoughtItem | ToolItem | PermissionItem | ProposalItem | NoticeItem

export interface ChatState {
  resumeId?: string
  phase: SessionPhase
  sessionId: string | null
  sessionError: string | null
  configOptions: ConfigOption[]
  items: ChatItem[]
  /** A prompt is in flight. */
  running: boolean
  /** Ids of abandoned messages: their chunks, even late ones, are dropped. */
  abandoned: string[]
  counter: number
}

export const initialChatState: ChatState = {
  phase: 'none',
  sessionId: null,
  sessionError: null,
  configOptions: [],
  items: [],
  running: false,
  abandoned: [],
  counter: 0,
}

const MAX_ABANDONED = 200

export type ChatAction =
  | { type: 'session/creating' }
  | { type: 'session/created'; sessionId: string; configOptions: ConfigOption[] }
  | { type: 'session/failed'; message: string }
  /** The backend went away: the session is gone, the transcript stays. */
  | { type: 'session/lost' }
  | { type: 'session/suspended' }
  | { type: 'config/updated'; configOptions: ConfigOption[] }
  /** Empty transcript and no session (a new one is created next). The preset list stays visible meanwhile. */
  | { type: 'reset' }
  | { type: 'prompt/sent'; submissionId?: string; materialId?: string; text: string; images?: readonly UserImage[]; context: string | null; file?: string; timeNodes?: readonly UserTimeNode[]; snapshot?: UserSubmissionSnapshot }
  | { type: 'prompt/accepted'; submissionId: string; messageId: string }
  | { type: 'prompt/done'; stopReason: StopReason | 'error' }
  | { type: 'prompt/failed'; message: string }
  /** The socket dropped while an answer was still running. */
  | { type: 'connection/lost' }
  | { type: 'update'; update: SessionUpdate }
  | { type: 'abandon'; messageId: string }
  | { type: 'permission/request'; request: Pick<PermissionRequestMessage, 'requestId' | 'toolCall' | 'options'> }
  | { type: 'permission/answering'; requestId: string; optionId: string }
  | { type: 'permission/retry'; requestId: string }
  | { type: 'permission/resolved'; resolved: Pick<PermissionResolvedMessage, 'requestId' | 'outcome' | 'optionId'> }
  | { type: 'proposal/upsert'; proposal: ReviewProposal }
  | { type: 'proposal/deciding'; proposalId: string }
  | { type: 'replay/incomplete' }

function withKey(state: ChatState): [string, ChatState] {
  const counter = state.counter + 1
  return [`k${counter}`, { ...state, counter }]
}

function push(state: ChatState, make: (key: string) => ChatItem): ChatState {
  const [key, next] = withKey(state)
  return { ...next, items: [...next.items, make(key)] }
}

function replaceAt(items: readonly ChatItem[], index: number, item: ChatItem): ChatItem[] {
  return items.map((existing, i) => (i === index ? item : existing))
}

/** Text carried by a content block; links to resources become Markdown links, other kinds are skipped. */
export function blockText(block: unknown): string {
  if (typeof block !== 'object' || block === null) return ''
  const b = block as { type?: unknown; text?: unknown; name?: unknown; uri?: unknown }
  if (b.type === 'text' && typeof b.text === 'string') return b.text
  if (b.type === 'resource_link' && typeof b.name === 'string' && typeof b.uri === 'string') return `[${b.name}](${b.uri})`
  return ''
}

/**
 * Name stamped on the first fragment of an answer. While a prompt is in flight the name is the
 * preset selected at that moment; replayed history (`session/load`) arrives with `running` false
 * and gets no name, so the UI does not label it with whatever preset is selected now.
 */
function presetAt(state: ChatState): string | undefined {
  return state.running ? currentPresetName(state.configOptions) : undefined
}

/** Model name stamped the same way as the preset: only while the answer is being produced. */
function modelAt(state: ChatState): string | undefined {
  return state.running ? currentModelName(state.configOptions) : undefined
}

function stamped<T extends { type: string; presetName?: string; modelName?: string }>(state: ChatState, item: T): T {
  const presetName = presetAt(state)
  const modelName = modelAt(state)
  if (presetName !== undefined) item.presetName = presetName
  if (modelName !== undefined) item.modelName = modelName
  return item
}

function applyChunk(state: ChatState, kind: 'assistant' | 'thought', messageId: string | null | undefined, text: string): ChatState {
  const id = messageId ?? null
  if (text === '') return state
  if (id !== null && state.abandoned.includes(id)) return state
  const last = state.items[state.items.length - 1]
  if (last !== undefined && last.type === kind && last.messageId === id) {
    return { ...state, items: replaceAt(state.items, state.items.length - 1, { ...last, text: last.text + text }) }
  }
  const materialId = state.running ? state.items.findLast(item => item.type === 'user')?.materialId : undefined
  return push(state, key => stamped(state, { type: kind, key, messageId: id, text, materialId }))
}

/** Strips flattened `folio://context/reader` wrapper blocks echoed back by Codex history replay. */
const FLATTENED_READER_CONTEXT_RE = /(?:\[[^\]]*\]\(folio:\/\/context\/reader\)\s*)?<context\s+ref="folio:\/\/context\/reader">[\s\S]*?<\/context>/g

function stripFlattenedReaderContext(text: string): string {
  if (!text.includes('folio://context/reader')) return text
  return text.replace(FLATTENED_READER_CONTEXT_RE, '').trim()
}

function mergeUserImages(
  incoming: readonly UserImage[],
  existing: readonly UserImage[] | undefined,
): readonly UserImage[] | undefined {
  if (incoming.length === 0) return existing
  if (existing === undefined || existing.length === 0) return incoming
  return incoming.map((img, idx) => {
    const match = existing[idx]
    if (
      match !== undefined
      && match.name !== undefined
      && match.mimeType === img.mimeType
      && match.data === img.data
    ) {
      return { ...img, name: match.name }
    }
    return img
  })
}

function applyUserChunk(state: ChatState, text: string, images: readonly UserImage[], messageId?: string | null): ChatState {
  const cleaned = stripFlattenedReaderContext(text)
  if (cleaned === '' && images.length === 0) return state
  const id = typeof messageId === 'string' && messageId !== '' ? messageId : undefined
  if (id !== undefined) {
    const byId = state.items.findIndex(item => item.type === 'user' && item.messageId === id)
    if (byId >= 0) {
      const existing = state.items[byId] as UserItem
      // Append only when extending a live chunked message (not duplicating a local echo).
      if (existing.submissionId !== undefined) return state
      const nextImages = images.length > 0 ? [...(existing.images ?? []), ...images] : existing.images
      return {
        ...state,
        items: replaceAt(state.items, byId, {
          ...existing,
          text: existing.text + cleaned,
          ...(nextImages !== undefined && nextImages.length > 0 ? { images: nextImages } : {}),
        }),
      }
    }
    return push(state, key => ({
      type: 'user',
      key,
      messageId: id,
      text: cleaned,
      ...(images.length > 0 ? { images } : {}),
      context: null,
    }))
  }
  const last = state.items[state.items.length - 1]
  // Replayed history arrives as chunks of one user message; a local echo is never extended.
  if (last !== undefined && last.type === 'user' && last.context === null && last.submissionId === undefined && state.sessionId !== null && !state.running) {
    const nextImages = images.length > 0 ? [...(last.images ?? []), ...images] : last.images
    return {
      ...state,
      items: replaceAt(state.items, state.items.length - 1, {
        ...last,
        text: last.text + cleaned,
        ...(nextImages !== undefined && nextImages.length > 0 ? { images: nextImages } : {}),
      }),
    }
  }
  return push(state, key => ({
    type: 'user',
    key,
    text: cleaned,
    ...(images.length > 0 ? { images } : {}),
    context: null,
  }))
}

function applyFullMessage(
  state: ChatState,
  kind: 'user' | 'assistant' | 'thought',
  messageId: string,
  content: unknown,
): ChatState {
  if (messageId === '') return state
  if ((kind === 'assistant' || kind === 'thought') && state.abandoned.includes(messageId)) return state
  const hasContent = content !== undefined
  const rawText = content === null ? '' : Array.isArray(content) ? content.map(blockText).join('') : ''
  const text = kind === 'user' ? stripFlattenedReaderContext(rawText) : rawText

  if (kind === 'user') {
    const images = parseImageBlocks(content)
    const idx = state.items.findIndex(item => item.type === 'user' && item.messageId === messageId)
    if (idx >= 0) {
      const existing = state.items[idx] as UserItem
      // Preserve local echo text/images if omitted or keep explicit replacement when non-empty.
      if (!hasContent) return state
      const nextText = existing.submissionId !== undefined && text === '' ? existing.text : text
      const nextImages = mergeUserImages(images, existing.images)
      return {
        ...state,
        items: replaceAt(state.items, idx, {
          ...existing,
          text: nextText,
          ...(nextImages !== undefined && nextImages.length > 0 ? { images: nextImages } : {}),
        }),
      }
    }
    if (text === '' && images.length === 0) return state
    return push(state, key => ({
      type: 'user',
      key,
      messageId,
      text,
      ...(images.length > 0 ? { images } : {}),
      context: null,
    }))
  }

  const idx = state.items.findLastIndex(item => item.type === kind && item.messageId === messageId)
  if (idx >= 0) {
    if (!hasContent) return state
    const existing = state.items[idx] as AssistantItem | ThoughtItem
    return { ...state, items: replaceAt(state.items, idx, { ...existing, text }) }
  }
  if (!hasContent || text === '') return state
  const materialId = state.running ? state.items.findLast(item => item.type === 'user')?.materialId : undefined
  return push(state, key => stamped(state, { type: kind, key, messageId, text, materialId }))
}

function extractLocations(raw: unknown): ToolLocation[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ToolLocation[] = []
  for (const entry of raw) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      out.push({ path: entry })
    } else if (typeof entry === 'object' && entry !== null) {
      const rec = entry as { path?: unknown; line?: unknown }
      if (typeof rec.path === 'string' && rec.path.trim() !== '') {
        out.push({
          path: rec.path,
          ...(typeof rec.line === 'number' ? { line: rec.line } : rec.line === null ? { line: null } : {}),
        })
      }
    }
  }
  return out.length > 0 ? out : undefined
}

function extractToolName(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : undefined
}

function extractMeta(raw: unknown): Record<string, unknown> | undefined {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined
}

function toolFromUpdate(update: SessionUpdate & { toolCallId: string }, key: string, names: { presetName?: string; modelName?: string }): ToolItem {
  const rec = update as unknown as Record<string, unknown>
  const u = update as {
    title?: string | null
    kind?: ToolKind | null
    status?: ToolStatus | null
    content?: ToolContent[] | null
    rawInput?: unknown
    rawOutput?: unknown
  }
  const locations = extractLocations(rec['locations'])
  const toolName = extractToolName(rec['name'])
  const meta = extractMeta(rec['_meta'])
  return {
    type: 'tool',
    key,
    toolCallId: update.toolCallId,
    ...(names.presetName === undefined ? {} : { presetName: names.presetName }),
    ...(names.modelName === undefined ? {} : { modelName: names.modelName }),
    title: u.title ?? '',
    kind: u.kind ?? null,
    status: u.status ?? 'pending',
    content: u.content ?? [],
    rawInput: u.rawInput,
    rawOutput: u.rawOutput,
    ...(locations === undefined ? {} : { locations }),
    ...(toolName === undefined ? {} : { toolName }),
    ...(meta === undefined ? {} : { meta }),
  }
}

function applyToolUpdate(state: ChatState, update: SessionUpdate & { toolCallId: string }): ChatState {
  const index = state.items.findIndex(item => item.type === 'tool' && item.toolCallId === update.toolCallId)
  if (index < 0) return push(state, key => toolFromUpdate(update, key, { presetName: presetAt(state), modelName: modelAt(state) }))
  const existing = state.items[index] as ToolItem
  const rec = update as unknown as Record<string, unknown>
  const u = update as {
    title?: string | null
    kind?: ToolKind | null
    status?: ToolStatus | null
    content?: ToolContent[] | null
    rawInput?: unknown
    rawOutput?: unknown
  }
  const locations = extractLocations(rec['locations']) ?? existing.locations
  const toolName = extractToolName(rec['name']) ?? existing.toolName
  const meta = extractMeta(rec['_meta']) ?? existing.meta
  const merged: ToolItem = {
    ...existing,
    title: u.title ?? existing.title,
    kind: u.kind ?? existing.kind,
    status: u.status ?? existing.status,
    content: u.content ?? existing.content,
    rawInput: u.rawInput !== undefined ? u.rawInput : existing.rawInput,
    rawOutput: u.rawOutput !== undefined ? u.rawOutput : existing.rawOutput,
    ...(locations === undefined ? {} : { locations }),
    ...(toolName === undefined ? {} : { toolName }),
    ...(meta === undefined ? {} : { meta }),
  }
  return { ...state, items: replaceAt(state.items, index, merged) }
}

function applyUpdate(state: ChatState, update: SessionUpdate): ChatState {
  const rec = update as unknown as Record<string, unknown>
  const kindName = typeof rec['sessionUpdate'] === 'string' ? rec['sessionUpdate'] : ''
  if (kindName === 'agent_message' || kindName === 'agent_thought' || kindName === 'user_message') {
    const kind = kindName === 'agent_message' ? 'assistant' : kindName === 'agent_thought' ? 'thought' : 'user'
    const rawContent = Array.isArray(rec['content'])
      ? rec['content'].filter(block => !isHiddenBlock(block))
      : rec['content']
    return applyFullMessage(state, kind, typeof rec['messageId'] === 'string' ? rec['messageId'] : '', rawContent)
  }
  switch (update.sessionUpdate) {
    case 'agent_message_chunk':
      return applyChunk(state, 'assistant', update.messageId, blockText(update.content))
    case 'agent_thought_chunk':
      return applyChunk(state, 'thought', update.messageId, blockText(update.content))
    case 'user_message_chunk':
      return isHiddenBlock(update.content)
        ? state
        : applyUserChunk(state, blockText(update.content), parseImageBlocks([update.content]), update.messageId)
    case 'tool_call':
    case 'tool_call_update':
      return applyToolUpdate(state, update)
    case 'config_option_update':
      return { ...state, configOptions: update.configOptions }
    case 'notice': {
      const meta = update._meta?.['folio'] as { staleApproval?: unknown } | undefined
      return push(state, key => ({
        type: 'notice',
        key,
        ...(typeof meta?.staleApproval === 'string' ? { staleApproval: meta.staleApproval } : {}),
        tone: update.severity === 'error' ? 'error' : update.severity === 'warning' ? 'warning' : 'info',
        code: 'agent',
        detail: update.description != null && update.description !== '' ? `${update.title}: ${update.description}` : update.title,
      }))
    }
    default:
      // plan, commands, mode, usage, session info, compaction, state_update, replay_complete
      return state
  }
}

/** Pending permission cards cannot be answered once the turn is over; show them as cancelled. */
function settlePermissions(items: readonly ChatItem[]): ChatItem[] {
  return items.map(item =>
    item.type === 'permission' && item.state !== 'resolved' ? { ...item, state: 'resolved', outcome: 'cancelled' } : item,
  )
}

const STOP_NOTICES: Partial<Record<StopReason | 'error', { code: NoticeCode; tone: NoticeTone }>> = {
  cancelled: { code: 'cancelled', tone: 'info' },
  refusal: { code: 'refusal', tone: 'warning' },
  max_tokens: { code: 'max_tokens', tone: 'warning' },
  max_turn_requests: { code: 'max_turn_requests', tone: 'warning' },
  error: { code: 'failed', tone: 'error' },
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'session/suspended': {
      const resumeId = state.sessionId ?? state.resumeId
      if (!resumeId) return state
      const settled = chatReducer(state, { type: 'connection/lost' })
      return { ...settled, phase: 'none', resumeId, items: settlePermissions(settled.items) }
    }
    case 'session/creating':
      return { ...state, phase: 'creating', sessionError: null }
    case 'session/created':
      return { ...state, phase: 'ready', resumeId: undefined, sessionId: action.sessionId, sessionError: null, configOptions: action.configOptions }
    case 'session/failed':
      return { ...state, phase: 'failed', sessionId: null, sessionError: action.message }
    case 'session/lost': {
      if (state.phase === 'none' && state.sessionId === null) return state
      const settled: ChatState = { ...state, phase: 'none', resumeId: undefined, sessionId: null, running: false, items: settlePermissions(state.items) }
      return state.sessionId === null ? settled : push(settled, key => ({ type: 'notice', key, tone: 'warning', code: 'session_lost', detail: null }))
    }
    case 'config/updated':
      return { ...state, configOptions: action.configOptions }
    case 'reset':
      // Detached from the old session on the spot: its late updates and its answer no longer match `sessionId`.
      return { ...initialChatState, counter: state.counter, configOptions: state.configOptions }
    case 'prompt/sent':
      return {
        ...push(state, key => ({
          type: 'user',
          key,
          ...(action.submissionId === undefined ? {} : { submissionId: action.submissionId }),
          text: action.text,
          ...(action.images !== undefined && action.images.length > 0 ? { images: action.images } : {}),
          context: action.context,
          file: action.file,
          materialId: action.materialId,
          ...(action.timeNodes !== undefined && action.timeNodes.length > 0 ? { timeNodes: action.timeNodes } : {}),
          ...(action.snapshot === undefined ? {} : { snapshot: action.snapshot }),
        })),
        running: true,
      }
    case 'prompt/accepted': {
      // Correlate `submissionId` with canonical `messageId`. If echo arrived first, merge into one item!
      const pendingIdx = state.items.findIndex(item => item.type === 'user' && item.submissionId === action.submissionId)
      const echoIdx = state.items.findIndex(item => item.type === 'user' && item.messageId === action.messageId)
      if (pendingIdx >= 0 && echoIdx >= 0 && pendingIdx !== echoIdx) {
        const pending = state.items[pendingIdx] as UserItem
        const echo = state.items[echoIdx] as UserItem
        const nextImages = pending.images !== undefined && pending.images.length > 0 ? pending.images : echo.images
        const merged: UserItem = {
          ...pending,
          ...(nextImages !== undefined && nextImages.length > 0 ? { images: nextImages } : {}),
          messageId: action.messageId,
        }
        const items = state.items
          .map((item, idx) => (idx === pendingIdx ? merged : item))
          .filter((_, idx) => idx !== echoIdx)
        return { ...state, items }
      }
      if (pendingIdx >= 0) {
        const pending = state.items[pendingIdx] as UserItem
        return { ...state, items: replaceAt(state.items, pendingIdx, { ...pending, messageId: action.messageId }) }
      }
      return state
    }
    case 'prompt/done': {
      const settled: ChatState = { ...state, running: false, items: settlePermissions(state.items) }
      const notice = STOP_NOTICES[action.stopReason]
      return notice === undefined ? settled : push(settled, key => ({ type: 'notice', key, tone: notice.tone, code: notice.code, detail: action.stopReason === 'error' ? t('agent2.reducer.agentFailed') : null }))
    }
    case 'prompt/failed': {
      const settled: ChatState = { ...state, running: false, items: settlePermissions(state.items) }
      return push(settled, key => ({ type: 'notice', key, tone: 'error', code: 'failed', detail: action.message }))
    }
    case 'connection/lost': {
      if (!state.running) return state
      const settled: ChatState = { ...state, running: false, items: settlePermissions(state.items) }
      return push(settled, key => ({ type: 'notice', key, tone: 'warning', code: 'connection_lost', detail: null }))
    }
    case 'update':
      return applyUpdate(state, action.update)
    case 'abandon': {
      const abandoned = state.abandoned.includes(action.messageId) ? state.abandoned : [...state.abandoned, action.messageId].slice(-MAX_ABANDONED)
      const items = state.items.filter(item => !((item.type === 'assistant' || item.type === 'thought') && item.messageId === action.messageId))
      return { ...state, abandoned, items }
    }
    case 'permission/request': {
      const { requestId, toolCall, options } = action.request
      if (state.items.some(item => item.type === 'permission' && item.requestId === requestId)) return state
      const tc = toolCall as unknown as Record<string, unknown>
      const tool = state.items.find((item): item is ToolItem => item.type === 'tool' && item.toolCallId === toolCall.toolCallId)
      const content = toolCall.content != null && toolCall.content.length > 0 ? toolCall.content : (tool?.content ?? [])
      const rawInput = toolCall.rawInput !== undefined ? toolCall.rawInput : tool?.rawInput
      const locations = extractLocations(tc['locations']) ?? tool?.locations
      const toolName = extractToolName(tc['name']) ?? tool?.toolName
      const meta = extractMeta(tc['_meta']) ?? tool?.meta
      return push(state, key =>
        stamped(state, {
          type: 'permission',
          key,
          requestId,
          attachedFile: state.items.findLast(entry => entry.type === 'user')?.file,
          toolCallId: toolCall.toolCallId,
          title: toolCall.title ?? tool?.title ?? '',
          kind: toolCall.kind ?? tool?.kind ?? null,
          content,
          ...(rawInput === undefined ? {} : { rawInput }),
          ...(locations === undefined ? {} : { locations }),
          ...(toolName === undefined ? {} : { toolName }),
          ...(meta === undefined ? {} : { meta }),
          options,
          state: 'pending',
          outcome: null,
          optionId: null,
        }),
      )
    }
    case 'permission/answering':
      return {
        ...state,
        items: state.items.map(item =>
          item.type === 'permission' && item.requestId === action.requestId && item.state === 'pending'
            ? { ...item, state: 'answering', optionId: action.optionId }
            : item,
        ),
      }
    case 'permission/retry':
      return {
        ...state,
        items: state.items.map(item =>
          item.type === 'permission' && item.requestId === action.requestId && item.state === 'answering'
            ? { ...item, state: 'pending', optionId: null }
            : item,
        ),
      }
    case 'permission/resolved':
      return {
        ...state,
        items: state.items.map(item =>
          item.type === 'permission' && item.requestId === action.resolved.requestId
            ? { ...item, state: 'resolved', outcome: action.resolved.outcome, optionId: action.resolved.optionId ?? item.optionId }
            : item,
        ),
      }
    case 'proposal/upsert': {
      const idx = state.items.findIndex(item => item.type === 'proposal' && item.proposal.proposalId === action.proposal.proposalId)
      if (idx >= 0) {
        const existing = state.items[idx] as ProposalItem
        return { ...state, items: replaceAt(state.items, idx, { ...existing, proposal: action.proposal, deciding: false }) }
      }
      return push(state, key => ({ type: 'proposal', key, proposal: action.proposal, deciding: false }))
    }
    case 'proposal/deciding':
      return {
        ...state,
        items: state.items.map(item =>
          item.type === 'proposal' && item.proposal.proposalId === action.proposalId && item.proposal.status === 'pending'
            ? { ...item, deciding: true }
            : item,
        ),
      }
    case 'replay/incomplete':
      return push(state, key => ({
        type: 'notice',
        key,
        tone: 'warning',
        code: 'incomplete_replay',
        detail: null,
      }))
  }
}
