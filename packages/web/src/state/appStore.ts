import { createStore } from 'zustand/vanilla'
import type { AppRuntime } from '../app/appRuntime.ts'
import { chatReducer, initialChatState } from '../agent/reducer.ts'
import type { ChatAction, ChatState } from '../agent/reducer.ts'
import { createChatActions } from '../agent/store.ts'
import { sameStamp } from '../gateway/client.ts'
import type { CursorPosition } from '../editor/extensions.ts'
import { GATEWAY_PROTOCOL_VERSION } from '../gateway/types.ts'
import type { BackendState, ConfigOption, ConnectionState, HelloMessage, ServerMessage, SessionUpdate, WorkspaceStamp } from '../gateway/types.ts'
import { readJson } from '../lib/storage.ts'
import type { PlannedDiscardItem } from '../workspace/switchWorkspace.ts'
import type { DocEntry } from './documents.ts'
import { editorGroupsReducer, fromRecoveryTabs, initialEditorGroups, parseEditorGroups } from './editorGroups.ts'
import type { EditorAction, EditorGroupsState } from './editorGroups.ts'
import { createMediaActions, emptyMedia } from './media.ts'
import type { MediaState } from './media.ts'
import type { SettingsSection } from './settingsNav.ts'
import { tabsStorageKey } from './layout.ts'

export type WatchStatus = 'watching' | 'degraded' | 'unknown'

interface WorkspaceState {
  connection: ConnectionState
  // Keep the previous owner for draft recovery even if an incompatible hello blocks writes.
  owner: (WorkspaceStamp & { workspacePath: string; workspaceName: string }) | null
  stamp: WorkspaceStamp | null
  trust: HelloMessage['trust'] | null
  connectionId: number
  watchStatus: WatchStatus
  backend: BackendState | null
}

export interface IsolatedDraft {
  id: string
  workspaceId: string
  workspacePath: string
  workspaceName: string
  path: string
  text: string
  diskText: string
  mtimeMs: number
  stamp: WorkspaceStamp | null
}

export interface ChatTimeNode {
  readonly key: string
  readonly materialId: string
  readonly materialTitle: string
  readonly path?: string
  readonly t: number
  readonly endT?: number
  readonly quote?: string
}

interface AppState {
  workspace: WorkspaceState
  chat: ChatState
  media: MediaState
  documents: ReadonlyMap<string, DocEntry>
  editor: { groups: EditorGroupsState; cursor: CursorPosition | null; settingsSection: SettingsSection }
  drafts: readonly IsolatedDraft[]
  chatTimeNodes: Readonly<Record<string, readonly ChatTimeNode[]>>
}

export function createAppStore({ client, docs, editors, videos }: AppRuntime) {
  const store = createStore<AppState>(() => ({
    workspace: { connection: 'connecting', owner: null, stamp: null, trust: null, connectionId: 0, watchStatus: 'unknown', backend: null },
    documents: docs.getSnapshot(),
    editor: { groups: initialEditorGroups, cursor: null, settingsSection: 'backend' },
    media: emptyMedia(0),
    chat: initialChatState,
    drafts: [],
    chatTimeNodes: {},
  }))
  const { getState, setState } = store
  function actionsFor(generation: number) {
    return createMediaActions(
      client,
      () => getState().media,
      patch => {
        setState(state => ({ media: { ...state.media, ...patch } }))
      },
      generation,
      () => getState().workspace.stamp,
    )
  }
  let media = actionsFor(0)
  // Only unsent text survives a round trip to another folder or conversation, in this window's memory.
  const DEFAULT_CONV_KEY = '__default__'
  const convStateKey = (convId: string | null) => convId ?? DEFAULT_CONV_KEY
  const composerDrafts = new Map<string, string>()
  const conversationStates = new Map<string, ChatState>()
  const replayBuffers = new Map<symbol, Map<string, SessionUpdate[]>>()
  let currentConvKey: string | null = null
  const draftKeyFor = (wsId: string, convId?: string | null) => `${wsId}::${convId ?? '__default__'}`

  function captureReplayMessage(message: ServerMessage) {
    if (replayBuffers.size === 0 || message.type !== 'session/update') return
    for (const bySession of replayBuffers.values()) {
      let list = bySession.get(message.sessionId)
      if (list === undefined) {
        list = []
        bySession.set(message.sessionId, list)
      }
      list.push(message.update)
    }
  }

  function beginConversationReplay(): (sessionId?: string) => SessionUpdate[] {
    const token = Symbol('replay')
    const bySession = new Map<string, SessionUpdate[]>()
    replayBuffers.set(token, bySession)
    let finished = false
    return (sessionId?: string) => {
      if (finished) return []
      finished = true
      replayBuffers.delete(token)
      return sessionId === undefined ? [] : (bySession.get(sessionId) ?? [])
    }
  }

  function hasConversationItems(convId: string | null): boolean {
    const key = convStateKey(convId)
    if (key === convStateKey(currentConvKey)) return getState().chat.items.length > 0
    return (conversationStates.get(key)?.items.length ?? 0) > 0
  }

  function dispatchChat(action: ChatAction) {
    const { chat, workspace } = getState()
    const id = workspace.owner?.workspaceId
    if (action.type === 'prompt/sent' && id) {
      const k = draftKeyFor(id, currentConvKey)
      if (composerDrafts.get(k)?.trim() === action.text) composerDrafts.delete(k)
      else if (currentConvKey === null && composerDrafts.get(id)?.trim() === action.text) composerDrafts.delete(id)
    }
    const next = chatReducer(chat, action)
    if (next !== chat) {
      conversationStates.set(convStateKey(currentConvKey), next)
      setState({ chat: next })
    }
  }

  function chatActions(): ReturnType<typeof createChatActions> {
    const actions = createChatActions(
      { client, docs },
      () => getState().chat,
      dispatchChat,
      () => {
        const { workspace } = getState()
        return chat === actions && workspace.connection === 'open' && workspace.trust === 'trusted' && workspace.backend?.status === 'running'
      },
      captureReplayMessage,
    )
    return actions
  }
  let chat = chatActions()

  function activateConversationState(
    nextConvId: string | null,
    sessionId: string | null,
    configOptions: ConfigOption[] = [],
    options: { incompleteReplay?: boolean; replayedUpdates?: readonly SessionUpdate[] } = {},
  ) {
    const current = getState().chat
    const replayed = options.replayedUpdates ?? []
    const sameLiveSession =
      replayed.length === 0
      && nextConvId === currentConvKey
      && sessionId !== null
      && current.phase === 'ready'
      && current.sessionId === sessionId
    if (sameLiveSession) {
      let nextState = chatReducer(current, { type: 'config/updated', configOptions })
      if (options.incompleteReplay === true) {
        nextState = chatReducer(nextState, { type: 'replay/incomplete' })
      }
      conversationStates.set(convStateKey(nextConvId), nextState)
      if (nextState !== current) setState({ chat: nextState })
      return
    }
    conversationStates.set(convStateKey(currentConvKey), current)
    currentConvKey = nextConvId
    chat = chatActions()
    const cached = conversationStates.get(convStateKey(nextConvId))
    let nextState = replayed.length > 0 ? initialChatState : (cached ?? initialChatState)
    if (sessionId !== null) {
      nextState = chatReducer(nextState, { type: 'session/created', sessionId, configOptions })
      for (const update of replayed) {
        nextState = chatReducer(nextState, { type: 'update', update })
      }
      if (options.incompleteReplay === true) {
        nextState = chatReducer(nextState, { type: 'replay/incomplete' })
      }
    }
    conversationStates.set(convStateKey(nextConvId), nextState)
    setState({ chat: nextState })
  }

  function newSession(source: typeof chat, presetOverride?: string) {
    if (!source.isCurrent() || getState().chat.phase === 'creating') return
    source.cancel()
    const preset = presetOverride ?? source.selectedPreset()
    currentConvKey = null
    chat = chatActions()
    dispatchChat({ type: 'reset' })
    void chat.createSession(preset)
  }

  // Invalidate callbacks synchronously, even if React batches several workspace updates.
  function transitionChat(workspace: WorkspaceState, disconnected = false) {
    const { workspace: previous, chat: state } = getState()
    const lostBackend = workspace.backend?.starts !== previous.backend?.starts
      || (previous.backend?.status === 'running' && workspace.backend?.status !== 'running')
      || (previous.trust === 'trusted' && workspace.trust !== 'trusted')
      || (previous.stamp !== null && workspace.stamp === null)
    const lostConnection = disconnected || workspace.connectionId !== previous.connectionId
    if (lostBackend || lostConnection) chat = chatActions()
    if (lostConnection && !lostBackend && state.phase === 'ready' && state.sessionId && !state.running
      && !state.items.some(item => item.type === 'permission' && item.state !== 'resolved')) {
      chat.deferRecovery(state.sessionId)
      return state
    }
    if ((lostBackend || lostConnection) && (state.sessionId || state.resumeId)) {
      // Keep the original id during recovery. No messages or approvals are
      // accepted until the new connection has finished loading the session.
      if (!lostBackend || state.resumeId || previous.backend?.capabilities?.loadSession || workspace.backend?.capabilities?.loadSession) {
        return chatReducer(state, { type: 'session/suspended' })
      }
    }
    if (lostBackend || (lostConnection && state.phase === 'creating')) return chatReducer(state, { type: 'session/lost' })
    return lostConnection ? chatReducer(state, { type: 'connection/lost' }) : state
  }

  let nextDraftId = 0
  let planned: { stamp: WorkspaceStamp; targetPath: string; snapshots: Map<string, PlannedDiscardItem> } | null = null
  // The switch broadcast precedes the requesting window's response. Preserve unconfirmed
  // discards even if another window switches again before that response arrives.
  const pendingDiscards = new Map<WorkspaceStamp, IsolatedDraft[]>()

  function markPlannedDiscard(items: readonly PlannedDiscardItem[], stamp: WorkspaceStamp, targetPath: string) {
    planned = { stamp, targetPath, snapshots: new Map(items.map(item => [item.path, item])) }
  }

  function finishDiscard(source: WorkspaceStamp, confirmed: boolean) {
    if (planned && sameStamp(planned.stamp, source)) planned = null
    for (const [stamp, drafts] of pendingDiscards) {
      if (!sameStamp(stamp, source)) continue
      pendingDiscards.delete(stamp)
      if (!confirmed) setState(state => ({ drafts: [...state.drafts, ...drafts] }))
    }
  }

  function isolateDrafts(owner: NonNullable<WorkspaceState['owner']>, targetPath: string) {
    const snapshots = planned && sameStamp(planned.stamp, owner) && planned.targetPath === targetPath ? planned.snapshots : undefined
    planned = null
    const kept: IsolatedDraft[] = []
    const pending: IsolatedDraft[] = []
    for (const { entryId, ...item } of docs.captureDirty()) {
      const draft = {
        ...item,
        id: String(++nextDraftId),
        workspaceId: owner.workspaceId,
        workspacePath: owner.workspacePath,
        workspaceName: owner.workspaceName,
      }
      const original = snapshots?.get(item.path)
      if (original?.entryId === entryId && original.text === item.text) pending.push(draft)
      else kept.push(draft)
    }
    if (pending.length) pendingDiscards.set(owner, pending)
    return [...getState().drafts, ...kept]
  }

  // DocumentStore owns I/O and version checks. React reads its snapshots only through
  // Zustand, so the intermediate clearing of the previous folder is never published.
  let resetting = false
  docs.subscribe(() => {
    if (!resetting) setState({ documents: docs.getSnapshot() })
  })

  function resetWorkspace(workspace: WorkspaceState, stamp: WorkspaceStamp, targetPath: string) {
    const previous = getState().workspace.owner
    const groups = parseEditorGroups(readJson(tabsStorageKey(stamp.workspaceId)))
    const drafts = previous ? isolateDrafts(previous, targetPath) : getState().drafts
    resetting = true
    try {
      docs.resetWorkspace(stamp)
      editors.editorCache.clear()
      editors.pendingEditorInsert.clear()
    } finally {
      resetting = false
    }
    media.stop()
    videos.clear()
    conversationStates.clear()
    replayBuffers.clear()
    currentConvKey = null
    const next = emptyMedia(media.generation + 1, getState().media.prefs)
    media = actionsFor(next.generation)
    chat = chatActions()
    const editor = { groups, cursor: null, settingsSection: getState().editor.settingsSection }
    setState({ workspace, chat: initialChatState, media: next, documents: docs.getSnapshot(), editor, drafts })
  }

  function updateWorkspace(patch: Partial<Pick<WorkspaceState, 'connection' | 'watchStatus' | 'backend'>>) {
    // A socket can open before the server confirms which directory it serves.
    const workspace = { ...getState().workspace, ...patch }
    if (patch.connection === 'open') workspace.connection = 'connecting'
    const awaitingHello = patch.connection !== undefined
    if (awaitingHello) {
      media.stop()
      docs.setWorkspaceStamp(null)
      workspace.watchStatus = 'unknown'
    }
    setState({ workspace, chat: transitionChat(workspace, awaitingHello) })
  }

  function acceptHomeHello(connectionId: number) {
    const current = getState().workspace
    setState({ workspace: { ...current, connection: 'open', connectionId } })
  }

  function acceptHello(message: HelloMessage) {
    if (message.protocol !== GATEWAY_PROTOCOL_VERSION) {
      media.stop()
      docs.setWorkspaceStamp(null)
      const workspace: WorkspaceState = { ...getState().workspace, connection: 'closed', stamp: null, watchStatus: 'unknown' }
      setState({ workspace, chat: transitionChat(workspace) })
      return 'incompatible'
    }
    const { workspaceId, workspaceEpoch, backendInstanceId, workspacePath, trust, connectionId, backend } = message
    const current = getState().workspace
    const next = { workspaceId, workspaceEpoch, backendInstanceId }
    const stamp = current.stamp && sameStamp(current.stamp, next) ? current.stamp : next
    const owner = { ...stamp, workspacePath, workspaceName: message.workspace }
    const workspace: WorkspaceState = { ...current, owner, stamp, trust, connectionId, backend, connection: 'open' }
    if (sameStamp(current.owner, stamp)) {
      docs.setWorkspaceStamp(stamp)
      setState({ workspace, chat: transitionChat(workspace) })
      return 'same'
    }
    resetWorkspace({ ...workspace, watchStatus: 'unknown' }, stamp, workspacePath)
    return current.owner === null ? 'initial' : 'switched'
  }

  function dispatchEditor(action: EditorAction) {
    const { editor } = getState()
    const groups = editorGroupsReducer(editor.groups, action)
    if (groups !== editor.groups) setState({ editor: { ...editor, groups } })
  }

  function hydrateTabs(rawTabs: unknown) {
    const { editor } = getState()
    const groups = fromRecoveryTabs(rawTabs)
    setState({ editor: { ...editor, groups } })
  }

  function setCursor(cursor: CursorPosition | null) {
    const { editor } = getState()
    if (editor.cursor?.line !== cursor?.line || editor.cursor?.col !== cursor?.col) setState({ editor: { ...editor, cursor } })
  }

  return {
    store,
    get media() { return media },
    get chat() { return chat },
    newSession,
    activateConversationState,
    beginConversationReplay,
    hasConversationItems,
    composerDraft: (id: string, convId?: string | null) => {
      const k = draftKeyFor(id, convId)
      return composerDrafts.get(k) ?? (convId == null ? composerDrafts.get(id) ?? '' : '')
    },
    setComposerDraft(id: string, text: string, convId?: string | null) {
      const k = draftKeyFor(id, convId)
      if (text) composerDrafts.set(k, text)
      else composerDrafts.delete(k)
    },
    chatTimeNodeKey: (wsId: string | null, convId?: string | null) => draftKeyFor(wsId ?? '__ws__', convId ?? currentConvKey),
    addChatTimeNode(node: Omit<ChatTimeNode, 'key'>, convId?: string | null) {
      const wsId = getState().workspace.owner?.workspaceId ?? '__ws__'
      const k = draftKeyFor(wsId, convId ?? currentConvKey)
      const nodeKey = `${node.materialId}:${Math.round(node.t * 10)}`
      setState(state => {
        const list = state.chatTimeNodes[k] ?? []
        if (list.some(item => item.key === nodeKey)) return state
        return { chatTimeNodes: { ...state.chatTimeNodes, [k]: [...list, { ...node, key: nodeKey }] } }
      })
    },
    removeChatTimeNode(key: string, convId?: string | null) {
      const wsId = getState().workspace.owner?.workspaceId ?? '__ws__'
      const k = draftKeyFor(wsId, convId ?? currentConvKey)
      setState(state => {
        const list = state.chatTimeNodes[k]
        if (!list) return state
        const next = list.filter(item => item.key !== key)
        if (next.length === 0) {
          const rest = { ...state.chatTimeNodes }
          delete rest[k]
          return { chatTimeNodes: rest }
        }
        return { chatTimeNodes: { ...state.chatTimeNodes, [k]: next } }
      })
    },
    clearChatTimeNodes(convId?: string | null) {
      const wsId = getState().workspace.owner?.workspaceId ?? '__ws__'
      const k = draftKeyFor(wsId, convId ?? currentConvKey)
      setState(state => {
        if (!state.chatTimeNodes[k]) return state
        const rest = { ...state.chatTimeNodes }
        delete rest[k]
        return { chatTimeNodes: rest }
      })
    },
    conversationDraftIds(wsId: string): ReadonlySet<string> {
      const out = new Set<string>()
      const prefix = `${wsId}::`
      for (const [key, val] of composerDrafts) {
        if (val.trim() !== '' && key.startsWith(prefix)) {
          const conv = key.slice(prefix.length)
          if (conv !== '__default__') out.add(conv)
        }
      }
      return out
    },
    acceptHomeHello,
    acceptHello,
    updateWorkspace,
    getEditor: () => getState().editor.groups,
    setSettingsSection(settingsSection: SettingsSection) {
      const { editor } = getState()
      if (editor.settingsSection !== settingsSection) setState({ editor: { ...editor, settingsSection } })
    },
    dispatchEditor,
    hydrateTabs,
    setCursor,
    markPlannedDiscard,
    clearPlannedDiscard: (stamp: WorkspaceStamp) => finishDiscard(stamp, false),
    confirmPlannedDiscard: (stamp: WorkspaceStamp) => finishDiscard(stamp, true),
    discardIsolatedDraft: (id: string) => setState(state => ({ drafts: state.drafts.filter(item => item.id !== id) })),
    hasUnsaved: () => docs.hasDirty() || getState().drafts.length > 0 || pendingDiscards.size > 0,
  }
}

export type AppStore = ReturnType<typeof createAppStore>
