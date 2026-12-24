import { createHash, randomBytes, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import {
  conversationEditSchema,
  conversationSchema,
  conversationStateSchema,
  videoBindingSchema,
  type Conversation,
  type ConversationEdit,
  type ConversationListRow,
  type ConversationState,
  type VideoBinding,
} from '@folio/protocol'
import { isPlainObject } from '@folio/shared'
import { writePrivateFileAtomic } from '../fs/atomic-write.ts'
import { isErrno } from '../fs/errno.ts'
import { readAfterUpdates, updateFileExclusively } from '../fs/exclusive-update.ts'

const INDEX_FILE = 'index.json'
const CONVERSATIONS_DIR = 'conversations'
const MAX_REQUEST_IDS = 500
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 500

const SAFE_WORKSPACE_ID = /^[A-Za-z0-9_-]{1,128}$/

interface ConversationIndexData {
  version: 1
  revision: number
  conversations: Conversation[]
  videoBindings: VideoBinding[]
  appliedRequestIds: string[]
}

export interface ResolveVideoInput {
  workspaceId: string
  materialId: string
  sourceVersion: string
  title: string
  path: string
  driverId: Conversation['driverId']
  /** Non-reversible opaque key (e.g. hash or `'default'`). Never raw credentials. */
  profileKey: string
  requestId: string
}

export interface ResolveVideoResult {
  conversation: Conversation
  binding: VideoBinding
  created: boolean
  sourceChanged: boolean
  revision: number
}

export interface CreateOrdinaryInput {
  workspaceId: string
  title: string
  driverId: Conversation['driverId']
  /** Non-reversible opaque key (e.g. hash or `'default'`). Never raw credentials. */
  profileKey: string
  requestId: string
}

export interface ListConversationsInput {
  workspaceId: string
  q?: string
  cursor?: string
  limit?: number
}

export interface ConversationListResult {
  rows: ConversationListRow[]
  nextCursor?: string
  revision: number
  total: number
  corrupt?: boolean
  error?: string
}

export interface ConfigMetaPatch {
  modelId?: string | null
  effort?: string | null
  presetId?: string | null
}

export interface ConversationStoreOptions {
  configDir: string
  now?: () => number
  idGenerator?: () => string
}

export class ConversationConflictError extends Error {
  override readonly name = 'ConversationConflictError'
  readonly currentRevision: number
  constructor(message: string, currentRevision: number) {
    super(message)
    this.currentRevision = currentRevision
  }
}

export class ConversationCorruptError extends Error {
  override readonly name = 'ConversationCorruptError'
  constructor(message: string) {
    super(message)
  }
}

export class ConversationValidationError extends Error {
  override readonly name = 'ConversationValidationError'
  constructor(message: string) {
    super(message)
  }
}

function emptyIndex(): ConversationIndexData {
  return {
    version: 1,
    revision: 0,
    conversations: [],
    videoBindings: [],
    appliedRequestIds: [],
  }
}

function assertSafeWorkspaceId(workspaceId: string): void {
  if (!SAFE_WORKSPACE_ID.test(workspaceId)) {
    throw new ConversationValidationError('Invalid workspaceId')
  }
}

function assertBoundedText(field: string, value: string, maxLen: number): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new ConversationValidationError(`Invalid ${field}`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLen) {
    throw new ConversationValidationError(`Invalid ${field}`)
  }
  return trimmed
}

function normalizeRelativePath(input: string, field = 'path'): string {
  if (typeof input !== 'string' || input.includes('\0')) {
    throw new ConversationValidationError(`Invalid ${field}`)
  }
  const slash = input.replaceAll('\\', '/')
  if (slash.startsWith('/') || /^[A-Za-z]:/.test(slash)) {
    throw new ConversationValidationError(`${field} must be workspace-relative`)
  }
  const segments = slash.split('/')
  const cleaned: string[] = []
  for (const seg of segments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      throw new ConversationValidationError(`${field} cannot contain parent traversal`)
    }
    cleaned.push(seg)
  }
  const result = cleaned.join('/')
  if (result.length === 0 || result.length > 4096) {
    throw new ConversationValidationError(`Invalid ${field}`)
  }
  return result
}

function deterministicConversationId(workspaceId: string, requestId: string): string {
  const digest = createHash('sha256').update(`${workspaceId}\0${requestId}`, 'utf8').digest('hex').slice(0, 24)
  return `conv_${digest}`
}

function pickConversation(conv: Conversation): Conversation {
  return {
    id: conv.id,
    workspaceId: conv.workspaceId,
    driverId: conv.driverId,
    profileKey: conv.profileKey,
    title: conv.title,
    revision: conv.revision,
    lastUsedAt: conv.lastUsedAt,
    createdAt: conv.createdAt,
    state: conv.state,
    ...(conv.sessionId === undefined ? {} : { sessionId: conv.sessionId }),
    ...(conv.modelId === undefined ? {} : { modelId: conv.modelId }),
    ...(conv.effort === undefined ? {} : { effort: conv.effort }),
    ...(conv.presetId === undefined ? {} : { presetId: conv.presetId }),
    ...(conv.uncertainCreate === undefined ? {} : { uncertainCreate: conv.uncertainCreate }),
    ...(conv.hasPrompted === undefined ? {} : { hasPrompted: conv.hasPrompted }),
  }
}

function pickBinding(binding: VideoBinding): VideoBinding {
  return {
    workspaceId: binding.workspaceId,
    materialId: binding.materialId,
    conversationId: binding.conversationId,
    lastKnownPath: binding.lastKnownPath,
    sourceVersion: binding.sourceVersion,
    revision: binding.revision,
    state: binding.state,
  }
}

function parseIndex(text: string): ConversationIndexData {
  const json: unknown = JSON.parse(text)
  if (!isPlainObject(json) || json['version'] !== 1) {
    throw new Error('index.json version or format unrecognized')
  }
  const revision = json['revision']
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) {
    throw new Error('index.json revision invalid')
  }
  if (!Array.isArray(json['conversations']) || !Array.isArray(json['videoBindings'])) {
    throw new Error('index.json arrays invalid')
  }
  if (json['appliedRequestIds'] !== undefined && !Array.isArray(json['appliedRequestIds'])) {
    throw new Error('index.json appliedRequestIds invalid')
  }

  const conversations: Conversation[] = []
  for (const row of json['conversations']) {
    const parsed = conversationSchema.safeParse(row)
    if (!parsed.success) {
      throw new Error('index.json contains invalid conversation record')
    }
    conversations.push(pickConversation(parsed.data))
  }

  const videoBindings: VideoBinding[] = []
  for (const row of json['videoBindings']) {
    const parsed = videoBindingSchema.safeParse(row)
    if (!parsed.success) {
      throw new Error('index.json contains invalid video binding record')
    }
    videoBindings.push(pickBinding({
      ...parsed.data,
      lastKnownPath: normalizeRelativePath(parsed.data.lastKnownPath, 'lastKnownPath'),
    }))
  }

  const rawRequestIds = Array.isArray(json['appliedRequestIds']) ? json['appliedRequestIds'] : []
  const appliedRequestIds = rawRequestIds
    .filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128)
    .slice(-MAX_REQUEST_IDS)

  return {
    version: 1,
    revision,
    conversations,
    videoBindings,
    appliedRequestIds,
  }
}

function encodeCursor(revision: number, querySig: string, offset: number): string {
  return Buffer.from(JSON.stringify({ r: revision, s: querySig, o: offset }), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string, revision: number, querySig: string): number | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      r?: unknown
      s?: unknown
      o?: unknown
    }
    if (
      parsed.r !== revision
      || parsed.s !== querySig
      || typeof parsed.o !== 'number'
      || !Number.isInteger(parsed.o)
      || parsed.o < 0
    ) {
      return null
    }
    return parsed.o
  } catch {
    return null
  }
}

function recordRequestId(data: ConversationIndexData, requestId: string): void {
  data.appliedRequestIds.push(requestId)
  if (data.appliedRequestIds.length > MAX_REQUEST_IDS) {
    data.appliedRequestIds.splice(0, data.appliedRequestIds.length - MAX_REQUEST_IDS)
  }
}

function primaryBindingFor(bindings: VideoBinding[]): VideoBinding | undefined {
  if (bindings.length === 0) return undefined
  return (
    bindings.find(b => b.state === 'bound')
    ?? bindings.find(b => b.state === 'source_changed')
    ?? bindings[0]
  )
}

function toListRow(conversation: Conversation, bindings: VideoBinding[]): ConversationListRow {
  const video = primaryBindingFor(bindings)
  const canResume =
    conversation.sessionId !== undefined
    && conversation.state !== 'archived'
    && conversation.uncertainCreate !== true
  return {
    conversation: pickConversation(conversation),
    ...(video === undefined ? {} : { video: pickBinding(video) }),
    canResume,
    localCopy: true,
  }
}

function serializeIndex(data: ConversationIndexData): string {
  const payload: ConversationIndexData = {
    version: 1,
    revision: data.revision,
    conversations: data.conversations.map(pickConversation),
    videoBindings: data.videoBindings.map(pickBinding),
    appliedRequestIds: data.appliedRequestIds.slice(-MAX_REQUEST_IDS),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

/**
 * Per-workspace local conversation and video-binding index persisted at
 * `<configDir>/conversations/<workspaceId>/index.json`.
 *
 * Strictly never persists tokens, raw credentials, absolute home directories,
 * or prompt/message text.
 */
export class ConversationStore {
  readonly #configDir: string
  readonly #now: () => number
  readonly #newId: () => string
  readonly #listeners = new Set<(workspaceId: string, revision: number) => void>()

  constructor(options: ConversationStoreOptions) {
    this.#configDir = options.configDir
    this.#now = options.now ?? Date.now
    this.#newId = options.idGenerator ?? randomUUID
  }

  /** Subscribes to committed index revision changes (invoked outside the write lock). */
  subscribe(listener: (workspaceId: string, revision: number) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  #emit(workspaceId: string, revision: number): void {
    for (const listener of this.#listeners) {
      listener(workspaceId, revision)
    }
  }

  #indexFile(workspaceId: string): string {
    assertSafeWorkspaceId(workspaceId)
    return path.join(this.#configDir, CONVERSATIONS_DIR, workspaceId, INDEX_FILE)
  }

  #read<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    return readAfterUpdates(this.#indexFile(workspaceId), work)
  }

  #change<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    return updateFileExclusively(this.#indexFile(workspaceId), work)
  }

  async #load(workspaceId: string): Promise<{ data: ConversationIndexData; corrupt: boolean; error?: string }> {
    const file = this.#indexFile(workspaceId)
    let raw: string
    try {
      raw = await fs.readFile(file, 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) {
        return { data: emptyIndex(), corrupt: false }
      }
      throw error
    }
    try {
      return { data: parseIndex(raw), corrupt: false }
    } catch (error) {
      return {
        data: emptyIndex(),
        corrupt: true,
        error: `conversations/index.json 损坏：${(error as Error).message}`,
      }
    }
  }

  async #save(workspaceId: string, data: ConversationIndexData): Promise<void> {
    await writePrivateFileAtomic(this.#indexFile(workspaceId), serializeIndex(data))
  }

  async #mutate<T>(
    workspaceId: string,
    work: (data: ConversationIndexData) => Promise<{ result: T; changed: boolean }> | { result: T; changed: boolean },
  ): Promise<T> {
    let emittedRevision: number | undefined
    const result = await this.#change(workspaceId, async () => {
      const loaded = await this.#load(workspaceId)
      if (loaded.corrupt) {
        throw new ConversationCorruptError(loaded.error ?? 'conversations/index.json 已损坏，请先执行恢复')
      }
      const outcome = await work(loaded.data)
      if (outcome.changed) {
        await this.#save(workspaceId, loaded.data)
        emittedRevision = loaded.data.revision
      }
      return outcome.result
    })
    if (emittedRevision !== undefined) {
      this.#emit(workspaceId, emittedRevision)
    }
    return result
  }

  /**
   * Resolves (or atomically creates) the single local conversation bound to
   * `(workspaceId, materialId)`. Concurrent calls serialize on the workspace
   * lock so strictly one conversation and one unique binding are created.
   *
   * If an existing binding has a different `sourceVersion`, it is marked
   * `source_changed` without replacing the conversation or overwriting
   * `sourceVersion`.
   */
  async resolveVideo(input: ResolveVideoInput): Promise<ResolveVideoResult> {
    assertSafeWorkspaceId(input.workspaceId)
    const materialId = assertBoundedText('materialId', input.materialId, 64)
    const sourceVersion = assertBoundedText('sourceVersion', input.sourceVersion, 256)
    const title = assertBoundedText('title', input.title, 200)
    const relPath = normalizeRelativePath(input.path, 'path')
    const profileKey = assertBoundedText('profileKey', input.profileKey, 128)
    const requestId = assertBoundedText('requestId', input.requestId, 128)
    if (input.driverId !== 'codex' && input.driverId !== 'agy') {
      throw new ConversationValidationError('Invalid driverId')
    }

    return this.#mutate<ResolveVideoResult>(input.workspaceId, data => {
      const existingBinding = data.videoBindings.find(b => b.materialId === materialId)
      const existingConv = existingBinding === undefined
        ? undefined
        : data.conversations.find(c => c.id === existingBinding.conversationId)

      if (data.appliedRequestIds.includes(requestId) && existingBinding !== undefined && existingConv !== undefined) {
        return {
          changed: false,
          result: {
            conversation: pickConversation(existingConv),
            binding: pickBinding(existingBinding),
            created: false,
            sourceChanged: existingBinding.state === 'source_changed',
            revision: data.revision,
          },
        }
      }

      if (existingBinding !== undefined && existingConv !== undefined) {
        if (existingBinding.sourceVersion !== sourceVersion) {
          let changed = false
          if (existingBinding.state !== 'source_changed') {
            existingBinding.state = 'source_changed'
            existingBinding.revision += 1
            changed = true
          }
          if (existingBinding.lastKnownPath !== relPath) {
            existingBinding.lastKnownPath = relPath
            if (!changed) existingBinding.revision += 1
            changed = true
          }
          recordRequestId(data, requestId)
          if (changed) {
            data.revision += 1
          }
          return {
            changed,
            result: {
              conversation: pickConversation(existingConv),
              binding: pickBinding(existingBinding),
              created: false,
              sourceChanged: true,
              revision: data.revision,
            },
          }
        }

        let changed = false
        if (existingBinding.state !== 'bound') {
          existingBinding.state = 'bound'
          changed = true
        }
        if (existingBinding.lastKnownPath !== relPath) {
          existingBinding.lastKnownPath = relPath
          changed = true
        }
        if (changed) {
          existingBinding.revision += 1
          recordRequestId(data, requestId)
          data.revision += 1
        }
        return {
          changed,
          result: {
            conversation: pickConversation(existingConv),
            binding: pickBinding(existingBinding),
            created: false,
            sourceChanged: false,
            revision: data.revision,
          },
        }
      }

      const now = this.#now()
      const conv: Conversation = {
        id: this.#newId(),
        workspaceId: input.workspaceId,
        driverId: input.driverId,
        profileKey,
        title,
        revision: 1,
        createdAt: now,
        lastUsedAt: now,
        state: 'local',
      }
      data.conversations.push(conv)

      let binding: VideoBinding
      if (existingBinding !== undefined) {
        // Previous bound conversation was forgotten locally; re-point the unique binding.
        existingBinding.conversationId = conv.id
        existingBinding.lastKnownPath = relPath
        existingBinding.sourceVersion = sourceVersion
        existingBinding.state = 'bound'
        existingBinding.revision += 1
        binding = existingBinding
      } else {
        binding = {
          workspaceId: input.workspaceId,
          materialId,
          conversationId: conv.id,
          lastKnownPath: relPath,
          sourceVersion,
          revision: 1,
          state: 'bound',
        }
        data.videoBindings.push(binding)
      }

      recordRequestId(data, requestId)
      data.revision += 1
      return {
        changed: true,
        result: {
          conversation: pickConversation(conv),
          binding: pickBinding(binding),
          created: true,
          sourceChanged: false,
          revision: data.revision,
        },
      }
    })
  }

  /** Creates a new unbound ordinary conversation (idempotent on `requestId`). */
  async createOrdinary(input: CreateOrdinaryInput): Promise<Conversation> {
    assertSafeWorkspaceId(input.workspaceId)
    const title = assertBoundedText('title', input.title, 200)
    const profileKey = assertBoundedText('profileKey', input.profileKey, 128)
    const requestId = assertBoundedText('requestId', input.requestId, 128)
    if (input.driverId !== 'codex' && input.driverId !== 'agy') {
      throw new ConversationValidationError('Invalid driverId')
    }

    const convId = deterministicConversationId(input.workspaceId, requestId)
    return this.#mutate(input.workspaceId, data => {
      if (data.appliedRequestIds.includes(requestId)) {
        const existing = data.conversations.find(c => c.id === convId)
        if (existing !== undefined) {
          return { changed: false, result: pickConversation(existing) }
        }
        throw new ConversationConflictError('该对话请求已处理，对应本地记录已移除', data.revision)
      }

      const now = this.#now()
      const conv: Conversation = {
        id: convId,
        workspaceId: input.workspaceId,
        driverId: input.driverId,
        profileKey,
        title,
        revision: 1,
        createdAt: now,
        lastUsedAt: now,
        state: 'local',
      }
      data.conversations.push(conv)
      recordRequestId(data, requestId)
      data.revision += 1
      return { changed: true, result: pickConversation(conv) }
    })
  }

  /** Lists conversations with title/path search and revision-bound cursor pagination. */
  async list(input: ListConversationsInput): Promise<ConversationListResult> {
    assertSafeWorkspaceId(input.workspaceId)
    const limit = input.limit ?? DEFAULT_LIST_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
      throw new ConversationValidationError(`limit must be an integer between 1 and ${MAX_LIST_LIMIT}`)
    }
    const q = (input.q ?? '').trim().replaceAll('\\', '/').toLowerCase()
    const querySig = JSON.stringify([q, limit])

    return this.#read(input.workspaceId, async () => {
      const loaded = await this.#load(input.workspaceId)
      const data = loaded.data
      let offset = 0
      if (input.cursor !== undefined && input.cursor !== '') {
        const decoded = decodeCursor(input.cursor, data.revision, querySig)
        if (decoded === null) {
          throw new ConversationConflictError('对话列表已更新，请重新读取', data.revision)
        }
        offset = decoded
      }

      const bindingsByConv = new Map<string, VideoBinding[]>()
      for (const b of data.videoBindings) {
        let bucket = bindingsByConv.get(b.conversationId)
        if (bucket === undefined) {
          bucket = []
          bindingsByConv.set(b.conversationId, bucket)
        }
        bucket.push(b)
      }

      const filtered = data.conversations
        .filter(conv => {
          if (q === '') return true
          if (conv.title.toLowerCase().includes(q)) return true
          const bindings = bindingsByConv.get(conv.id)
          if (bindings === undefined) return false
          return bindings.some(b => b.lastKnownPath.toLowerCase().includes(q))
        })
        .sort((a, b) => b.lastUsedAt - a.lastUsedAt || a.id.localeCompare(b.id))

      const page = filtered
        .slice(offset, offset + limit)
        .map(conv => toListRow(conv, bindingsByConv.get(conv.id) ?? []))
      const nextCursor = offset + page.length < filtered.length
        ? encodeCursor(data.revision, querySig, offset + page.length)
        : undefined

      return {
        rows: page,
        total: filtered.length,
        revision: data.revision,
        ...(nextCursor === undefined ? {} : { nextCursor }),
        ...(loaded.corrupt ? { corrupt: true } : {}),
        ...(loaded.error === undefined ? {} : { error: loaded.error }),
      }
    })
  }

  /** Validates a `delete` edit's revision and target before mutating any external AI backend session. */
  async preflightDelete(input: {
    workspaceId: string
    edit: Extract<ConversationEdit, { op: 'delete' }>
  }): Promise<{ status: 'already_applied'; revision: number } | { status: 'ready'; conversation: Conversation }> {
    assertSafeWorkspaceId(input.workspaceId)
    const edit = conversationEditSchema.parse(input.edit) as Extract<ConversationEdit, { op: 'delete' }>
    return this.#read(input.workspaceId, async () => {
      const loaded = await this.#load(input.workspaceId)
      if (loaded.corrupt) {
        throw new ConversationCorruptError(loaded.error ?? 'conversations/index.json 已损坏，请先执行恢复')
      }
      const data = loaded.data
      if (data.appliedRequestIds.includes(edit.requestId)) {
        return { status: 'already_applied' as const, revision: data.revision }
      }
      if (edit.baseRevision !== data.revision) {
        throw new ConversationConflictError('对话记录已被其他窗口修改，请刷新后重试', data.revision)
      }
      const conv = data.conversations.find(c => c.id === edit.conversationId)
      if (conv === undefined) {
        throw new ConversationConflictError('找不到要删除的对话', data.revision)
      }
      return { status: 'ready' as const, conversation: pickConversation(conv) }
    })
  }

  /**
   * Applies an atomic, revision-checked `ConversationEdit`.
   * Checks `baseRevision` against the workspace index revision and
   * `expectedBindingRevision` on `bind`/`unbind`.
   */
  async update(input: {
    workspaceId: string
    edit: ConversationEdit
  }): Promise<{ revision: number; conversation?: Conversation }> {
    assertSafeWorkspaceId(input.workspaceId)
    const edit = conversationEditSchema.parse(input.edit)

    return this.#mutate(input.workspaceId, data => {
      if (data.appliedRequestIds.includes(edit.requestId)) {
        const existing = data.conversations.find(c => c.id === edit.conversationId)
        return {
          changed: false,
          result: {
            revision: data.revision,
            ...(existing === undefined ? {} : { conversation: pickConversation(existing) }),
          },
        }
      }

      if (edit.baseRevision !== data.revision) {
        throw new ConversationConflictError('对话记录已被其他窗口修改，请刷新后重试', data.revision)
      }

      let updated: Conversation | undefined
      switch (edit.op) {
        case 'rename': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError('找不到要重命名的对话', data.revision)
          }
          conv.title = assertBoundedText('title', edit.title, 200)
          conv.revision += 1
          updated = conv
          break
        }
        case 'bind': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError('找不到要绑定的对话', data.revision)
          }
          const materialId = assertBoundedText('materialId', edit.materialId, 64)
          const sourceVersion = assertBoundedText('sourceVersion', edit.sourceVersion, 256)
          const existing = data.videoBindings.find(b => b.materialId === materialId)

          if (edit.expectedBindingRevision === null) {
            if (existing !== undefined) {
              throw new ConversationConflictError('该视频已存在绑定，请刷新后重试', data.revision)
            }
          } else if (existing === undefined || existing.revision !== edit.expectedBindingRevision) {
            throw new ConversationConflictError('视频绑定版本已变更，请刷新后重试', data.revision)
          }

          const nextPath = edit.lastKnownPath !== undefined
            ? normalizeRelativePath(edit.lastKnownPath, 'lastKnownPath')
            : existing?.lastKnownPath ?? materialId

          if (existing !== undefined) {
            existing.conversationId = conv.id
            existing.sourceVersion = sourceVersion
            existing.lastKnownPath = nextPath
            existing.state = 'bound'
            existing.revision += 1
          } else {
            data.videoBindings.push({
              workspaceId: input.workspaceId,
              materialId,
              conversationId: conv.id,
              lastKnownPath: nextPath,
              sourceVersion,
              revision: 1,
              state: 'bound',
            })
          }
          conv.revision += 1
          updated = conv
          break
        }
        case 'unbind': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError('找不到要解绑的对话', data.revision)
          }
          const materialId = assertBoundedText('materialId', edit.materialId, 64)
          const existing = data.videoBindings.find(b => b.materialId === materialId)
          if (
            existing === undefined
            || existing.conversationId !== conv.id
            || existing.revision !== edit.expectedBindingRevision
          ) {
            throw new ConversationConflictError('视频绑定版本已变更，请刷新后重试', data.revision)
          }
          existing.state = 'detached'
          existing.revision += 1
          conv.revision += 1
          updated = conv
          break
        }
        case 'archive': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError('找不到要归档的对话', data.revision)
          }
          conv.state = 'archived'
          conv.revision += 1
          updated = conv
          break
        }
        case 'unarchive': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError('找不到要取消归档的对话', data.revision)
          }
          conv.state = conv.sessionId !== undefined ? 'ready' : 'local'
          conv.revision += 1
          updated = conv
          break
        }
        case 'forgetLocal':
        case 'delete': {
          const conv = data.conversations.find(c => c.id === edit.conversationId)
          if (conv === undefined) {
            throw new ConversationConflictError(
              edit.op === 'delete' ? '找不到要删除的对话' : '找不到要移除的对话',
              data.revision,
            )
          }
          data.conversations = data.conversations.filter(c => c.id !== edit.conversationId)
          for (const binding of data.videoBindings) {
            if (binding.conversationId === edit.conversationId && binding.state !== 'detached') {
              binding.state = 'detached'
              binding.revision += 1
            }
          }
          updated = undefined
          break
        }
      }

      recordRequestId(data, edit.requestId)
      data.revision += 1
      return {
        changed: true,
        result: {
          revision: data.revision,
          ...(updated === undefined ? {} : { conversation: pickConversation(updated) }),
        },
      }
    })
  }

  /** Updates `lastKnownPath` for exact file matches and directory prefixes. */
  async syncRename(
    workspaceId: string,
    fromRel: string,
    toRel: string,
  ): Promise<{ revision: number; changed: boolean }> {
    assertSafeWorkspaceId(workspaceId)
    const fromNorm = normalizeRelativePath(fromRel, 'fromRel')
    const toNorm = normalizeRelativePath(toRel, 'toRel')

    let emittedRevision: number | undefined
    const result = await this.#change(workspaceId, async () => {
      const loaded = await this.#load(workspaceId)
      if (loaded.corrupt) {
        return { revision: loaded.data.revision, changed: false }
      }
      let changed = false
      for (const binding of loaded.data.videoBindings) {
        if (binding.lastKnownPath === fromNorm) {
          binding.lastKnownPath = toNorm
          binding.revision += 1
          changed = true
        } else if (binding.lastKnownPath.startsWith(`${fromNorm}/`)) {
          binding.lastKnownPath = `${toNorm}${binding.lastKnownPath.slice(fromNorm.length)}`
          binding.revision += 1
          changed = true
        }
      }
      if (changed) {
        loaded.data.revision += 1
        await this.#save(workspaceId, loaded.data)
        emittedRevision = loaded.data.revision
      }
      return { revision: loaded.data.revision, changed }
    })
    if (emittedRevision !== undefined) {
      this.#emit(workspaceId, emittedRevision)
    }
    return result
  }

  /** Marks matching video bindings `detached` without deleting any conversation. */
  async syncDelete(
    workspaceId: string,
    relPath: string,
  ): Promise<{ revision: number; changed: boolean }> {
    assertSafeWorkspaceId(workspaceId)
    const target = normalizeRelativePath(relPath, 'relPath')

    let emittedRevision: number | undefined
    const result = await this.#change(workspaceId, async () => {
      const loaded = await this.#load(workspaceId)
      if (loaded.corrupt) {
        return { revision: loaded.data.revision, changed: false }
      }
      let changed = false
      for (const binding of loaded.data.videoBindings) {
        if (binding.lastKnownPath === target || binding.lastKnownPath.startsWith(`${target}/`)) {
          if (binding.state !== 'detached') {
            binding.state = 'detached'
            binding.revision += 1
            changed = true
          }
        }
      }
      if (changed) {
        loaded.data.revision += 1
        await this.#save(workspaceId, loaded.data)
        emittedRevision = loaded.data.revision
      }
      return { revision: loaded.data.revision, changed }
    })
    if (emittedRevision !== undefined) {
      this.#emit(workspaceId, emittedRevision)
    }
    return result
  }

  /** Attaches a backend ACP `sessionId`, clears `uncertainCreate`, and updates state/config metadata. */
  async attachSessionId(
    workspaceId: string,
    conversationId: string,
    sessionId: string,
    options?: { state?: ConversationState; configMeta?: ConfigMetaPatch },
  ): Promise<{ revision: number; conversation: Conversation }> {
    assertSafeWorkspaceId(workspaceId)
    const cleanSessionId = assertBoundedText('sessionId', sessionId, 256)
    const nextState = options?.state === undefined ? 'ready' : conversationStateSchema.parse(options.state)

    return this.#mutate(workspaceId, data => {
      const conv = data.conversations.find(c => c.id === conversationId)
      if (conv === undefined) {
        throw new ConversationConflictError('找不到目标对话', data.revision)
      }
      const replacedSession = conv.sessionId !== cleanSessionId
      conv.sessionId = cleanSessionId
      if (replacedSession) delete conv.hasPrompted
      delete conv.uncertainCreate
      conv.state = nextState
      conv.lastUsedAt = this.#now()
      if (options?.configMeta !== undefined) {
        applyConfigMeta(conv, options.configMeta)
      }
      conv.revision += 1
      data.revision += 1
      return {
        changed: true,
        result: { revision: data.revision, conversation: pickConversation(conv) },
      }
    })
  }

  /**
   * Marks the conversation currently bound to `sessionId` as having completed at least one prompt turn.
   * When `autoCreate` is supplied and no conversation owns `sessionId` yet (e.g. a default chat
   * started via raw `session/new`), creates and binds a persisted ordinary conversation so it
   * survives restarts and appears in conversation history without storing any prompt text.
   */
  async markSessionPrompted(
    workspaceId: string,
    sessionId: string,
    autoCreate?: { driverId: 'codex' | 'agy'; profileKey: string; title: string },
  ): Promise<boolean> {
    assertSafeWorkspaceId(workspaceId)
    const cleanSessionId = assertBoundedText('sessionId', sessionId, 256)
    return this.#mutate(workspaceId, data => {
      const conv = data.conversations.find(c => c.sessionId === cleanSessionId)
      if (conv !== undefined) {
        if (conv.hasPrompted === true) {
          return { changed: false, result: false }
        }
        conv.hasPrompted = true
        conv.lastUsedAt = this.#now()
        conv.revision += 1
        data.revision += 1
        return { changed: true, result: true }
      }
      if (autoCreate === undefined) {
        return { changed: false, result: false }
      }
      const now = this.#now()
      const created: Conversation = {
        id: this.#newId(),
        workspaceId,
        driverId: autoCreate.driverId,
        profileKey: assertBoundedText('profileKey', autoCreate.profileKey, 128),
        title: assertBoundedText('title', autoCreate.title, 200),
        sessionId: cleanSessionId,
        hasPrompted: true,
        revision: 1,
        createdAt: now,
        lastUsedAt: now,
        state: 'ready',
      }
      data.conversations.push(created)
      data.revision += 1
      return { changed: true, result: true }
    })
  }

  /** Marks or clears the `uncertainCreate` flag on a conversation. */
  async markUncertainCreate(
    workspaceId: string,
    conversationId: string,
    uncertain = true,
  ): Promise<{ revision: number; conversation: Conversation }> {
    assertSafeWorkspaceId(workspaceId)
    return this.#mutate(workspaceId, data => {
      const conv = data.conversations.find(c => c.id === conversationId)
      if (conv === undefined) {
        throw new ConversationConflictError('找不到目标对话', data.revision)
      }
      if (uncertain) {
        conv.uncertainCreate = true
        conv.state = 'needs_attention'
      } else {
        delete conv.uncertainCreate
      }
      conv.revision += 1
      data.revision += 1
      return {
        changed: true,
        result: { revision: data.revision, conversation: pickConversation(conv) },
      }
    })
  }

  /** Updates a conversation's lifecycle state. */
  async markState(
    workspaceId: string,
    conversationId: string,
    state: ConversationState,
  ): Promise<{ revision: number; conversation: Conversation }> {
    assertSafeWorkspaceId(workspaceId)
    const nextState = conversationStateSchema.parse(state)
    return this.#mutate(workspaceId, data => {
      const conv = data.conversations.find(c => c.id === conversationId)
      if (conv === undefined) {
        throw new ConversationConflictError('找不到目标对话', data.revision)
      }
      conv.state = nextState
      if (nextState === 'ready' || nextState === 'opening') {
        conv.lastUsedAt = this.#now()
      }
      conv.revision += 1
      data.revision += 1
      return {
        changed: true,
        result: { revision: data.revision, conversation: pickConversation(conv) },
      }
    })
  }

  /** Updates cached model/effort/preset metadata without storing prompt or credential data. */
  async updateConfigMeta(
    workspaceId: string,
    conversationId: string,
    meta: ConfigMetaPatch,
  ): Promise<{ revision: number; conversation: Conversation }> {
    assertSafeWorkspaceId(workspaceId)
    return this.#mutate(workspaceId, data => {
      const conv = data.conversations.find(c => c.id === conversationId)
      if (conv === undefined) {
        throw new ConversationConflictError('找不到目标对话', data.revision)
      }
      const changed = applyConfigMeta(conv, meta)
      if (!changed) {
        return {
          changed: false,
          result: { revision: data.revision, conversation: pickConversation(conv) },
        }
      }
      conv.revision += 1
      data.revision += 1
      return {
        changed: true,
        result: { revision: data.revision, conversation: pickConversation(conv) },
      }
    })
  }

  /** Returns a single local conversation record, or `undefined` if missing or corrupt. */
  async get(workspaceId: string, conversationId: string): Promise<Conversation | undefined> {
    assertSafeWorkspaceId(workspaceId)
    return this.#read(workspaceId, async () => {
      const loaded = await this.#load(workspaceId)
      if (loaded.corrupt) return undefined
      const conv = loaded.data.conversations.find(c => c.id === conversationId)
      return conv === undefined ? undefined : pickConversation(conv)
    })
  }

  /** Returns the video binding for `materialId`, or `undefined` if missing or corrupt. */
  async getBinding(workspaceId: string, materialId: string): Promise<VideoBinding | undefined> {
    assertSafeWorkspaceId(workspaceId)
    return this.#read(workspaceId, async () => {
      const loaded = await this.#load(workspaceId)
      if (loaded.corrupt) return undefined
      const binding = loaded.data.videoBindings.find(b => b.materialId === materialId)
      return binding === undefined ? undefined : pickBinding(binding)
    })
  }

  /** Backs up a corrupt `index.json` verbatim and initializes a clean empty file. */
  async recoverCorrupt(workspaceId: string): Promise<{ revision: number; backupPath?: string }> {
    assertSafeWorkspaceId(workspaceId)
    let emittedRevision: number | undefined
    const result = await this.#change(workspaceId, async () => {
      const file = this.#indexFile(workspaceId)
      let backupPath: string | undefined
      try {
        await fs.access(file)
        let candidate = `${file}.corrupt-${this.#now()}`
        try {
          await fs.access(candidate)
          candidate = `${candidate}-${randomBytes(3).toString('hex')}`
        } catch {
          // backup target is unused
        }
        await fs.rename(file, candidate)
        backupPath = candidate
      } catch {
        // missing file is fine
      }
      const fresh = emptyIndex()
      fresh.revision = 1
      await this.#save(workspaceId, fresh)
      emittedRevision = fresh.revision
      return { revision: fresh.revision, ...(backupPath === undefined ? {} : { backupPath }) }
    })
    if (emittedRevision !== undefined) {
      this.#emit(workspaceId, emittedRevision)
    }
    return result
  }
}

function applyConfigMeta(conv: Conversation, meta: ConfigMetaPatch): boolean {
  let changed = false
  if (meta.modelId !== undefined) {
    if (meta.modelId === null) {
      if (conv.modelId !== undefined) {
        delete conv.modelId
        changed = true
      }
    } else {
      if (meta.modelId.includes('\0') || meta.modelId.length > 256) {
        throw new ConversationValidationError('Invalid modelId')
      }
      if (conv.modelId !== meta.modelId) {
        conv.modelId = meta.modelId
        changed = true
      }
    }
  }
  if (meta.effort !== undefined) {
    if (meta.effort === null) {
      if (conv.effort !== undefined) {
        delete conv.effort
        changed = true
      }
    } else {
      if (meta.effort.includes('\0') || meta.effort.length > 64) {
        throw new ConversationValidationError('Invalid effort')
      }
      if (conv.effort !== meta.effort) {
        conv.effort = meta.effort
        changed = true
      }
    }
  }
  if (meta.presetId !== undefined) {
    if (meta.presetId === null) {
      if (conv.presetId !== undefined) {
        delete conv.presetId
        changed = true
      }
    } else {
      if (meta.presetId.includes('\0') || meta.presetId.length > 128) {
        throw new ConversationValidationError('Invalid presetId')
      }
      if (conv.presetId !== meta.presetId) {
        conv.presetId = meta.presetId
        changed = true
      }
    }
  }
  return changed
}
