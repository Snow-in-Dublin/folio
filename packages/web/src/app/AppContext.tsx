import { isolateHistory } from '@codemirror/commands'
import type { EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { DEFAULT_COMPLETION_SETTINGS, resolveCompletionSettings } from '@folio/shared'
import type { Anchor, CompletionSettings } from '@folio/shared'
import type { FileHistoryEntry, NoteJobSnapshot } from '@folio/protocol'
import { useStore } from 'zustand'
import { applyFrozenInsert, captureInsertTarget } from '../notes/record.ts'
import type { FrozenInsertTarget, LiveInsertContext } from '../notes/record.ts'
import { WebPluginHost } from '../plugins/host.ts'
import type { PluginHostSnapshot } from '../plugins/host.ts'
import { createAppRuntime } from './appRuntime.ts'
import { createAppStore } from '../state/appStore.ts'
import type { IsolatedDraft, WatchStatus } from '../state/appStore.ts'
import { sameStamp } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { setLocale, t, useLocale } from '../i18n/index.ts'
import type { Locale } from '../i18n/index.ts'
import { readAttachReader, writeAttachReader } from '../agent/useChat.ts'
import { anchorOpenMessage } from '../lib/anchors.ts'
import { describeError } from '../lib/errors.ts'
import { basename, fileKind } from '../lib/files.ts'
import { defaultStore, readJson, removeKey } from '../lib/storage.ts'
import { dispatchAnchor } from '../player/openAnchor.ts'
import { saveAppearance } from '../state/appearance.ts'
import type { Appearance } from '../state/appearance.ts'
import { activeTabOf, allTabs, findTab, pluginTabId, presetIdOfTab, toRecoveryTabs } from '../state/editorGroups.ts'
import type { EditorGroupsState } from '../state/editorGroups.ts'
import { readEditorViewMode, readEditorWideMode, writeEditorViewMode, writeEditorWideMode } from '../state/editorPrefs.ts'
import type { EditorViewMode } from '../state/editorPrefs.ts'
import { fitLayout, LAYOUT_KEY, loadLayout, sanitizeLayout, saveLayout, splitGeometry, tabsStorageKey, viewportReducer } from '../state/layout.ts'
import type { LayoutState } from '../state/layout.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { useToast } from '../ui/Toast.tsx'
import { createPreprocessSwitchHooks, switchWorkspace } from '../workspace/switchWorkspace.ts'
import { readOrCreateWindowId } from './appContextTypes.ts'
import type { AppContextValue, NavigationIntent, OpenOptions } from './appContextTypes.ts'
import { useAppLifecycleEffects } from './useAppLifecycleEffects.ts'

export type { AppContextValue, NavigationIntent, OpenOptions, WatchStatus }

export const AppContext = createContext<AppContextValue | null>(null)

export function useApp(): AppContextValue {
  const value = useContext(AppContext)
  if (value === null) throw new Error('useApp needs an AppProvider')
  return value
}

export function AppProvider({ children }: { children: ReactNode }) {
  const locale = useLocale()
  const toast = useToast()
  const confirm = useConfirm()
  const [runtime] = useState(createAppRuntime)
  const [app] = useState(() => createAppStore(runtime))
  const { client, docs, editors: { editorCache, pendingEditorInsert } } = runtime
  const { media, store, dispatchEditor, getEditor, markPlannedDiscard, clearPlannedDiscard, confirmPlannedDiscard, discardIsolatedDraft } = app
  const { connection, owner, stamp: workspaceStamp, connectionId, backend, trust, watchStatus } = useStore(store, state => state.workspace)
  const workspaceName = owner?.workspaceName ?? null
  const workspacePath = owner?.workspacePath ?? null
  const workspaceId = workspaceStamp?.workspaceId ?? null
  const workspaceEpoch = workspaceStamp?.workspaceEpoch ?? 0
  const backendInstanceId = workspaceStamp?.backendInstanceId ?? null
  const isolatedDrafts = useStore(store, state => state.drafts)
  const editor = useStore(store, state => state.editor.groups)
  const documents = useStore(store, state => state.documents)
  const lastVideo = useStore(store, state => state.media.lastVideo)
  const [{ current: layout, desktop }, dispatchLayout] = useReducer(viewportReducer, undefined,
    () => fitLayout(loadLayout(), typeof window === 'undefined' ? 1600 : window.innerWidth))
  const desktopRef = useRef(desktop)
  desktopRef.current = desktop
  const pendingFocus = useRef<{ path: string; entryId: number; options: OpenOptions } | null>(null)
  const pendingRestoreRef = useRef<IsolatedDraft | null>(null)
  const [revealTarget, setRevealTarget] = useState<{ path: string; seq: number } | null>(null)
  const [recentFiles, setRecentFiles] = useState<string[]>([])
  const [explorerIntent, setExplorerIntent] = useState<{ kind: 'new-file' | 'open-folder'; seq: number } | null>(null)
  const [shellView, setShellViewRaw] = useState<'start' | 'workbench'>('workbench')
  const [unbound, setUnbound] = useState(false)
  const [homeInfo, setHomeInfo] = useState<{ backendInstanceId: string; revision: number; launchMode: string; reason?: string } | null>(null)
  const [windowId] = useState<string>(readOrCreateWindowId)
  const [videoChatAutoSwitch, setVideoChatAutoSwitch] = useState(true)
  const [autoSaveMode, setAutoSaveMode] = useState<'1s' | '3s' | 'blur' | 'off'>('1s')
  const [completionSettings, setCompletionSettings] = useState<CompletionSettings>(DEFAULT_COMPLETION_SETTINGS)
  const [editorWideMode, setEditorWideModeRaw] = useState(readEditorWideMode)
  const [editorViewMode, setEditorViewModeRaw] = useState<EditorViewMode>(readEditorViewMode)
  const [attachReader, setAttachReaderRaw] = useState(readAttachReader)
  const [recoveredConversation, setRecoveredConversation] = useState<{ stampKey: string; conversationId: string | null; authoritative: boolean } | null>(null)
  const touchedUserPrefsRef = useRef(new Set<string>())
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null)
  const [activePluginPanelKey, setActivePluginPanelKey] = useState<string | null>(null)
  const [noteJobs, setNoteJobs] = useState<ReadonlyMap<string, NoteJobSnapshot>>(() => new Map())
  const [navStack, setNavStack] = useState<{ items: string[]; index: number }>({ items: [], index: -1 })
  const skipNavRecordRef = useRef(false)
  const [navigationSeq, setNavigationSeq] = useState(0)
  const lastNavigationIntentRef = useRef<NavigationIntent>('restore')
  const lastNavigationPathRef = useRef<string | null>(null)
  const pendingOpenRef = useRef<{ seq: number; targetPath: string; file: FileHistoryEntry } | null>(null)
  const pendingOpenSeqRef = useRef(0)
  const subscribeSeqRef = useRef(0)
  const treeRefreshRef = useRef<(() => void) | null>(null)

  const setShellView = useCallback((next: 'start' | 'workbench') => {
    if (next === 'workbench' && unbound) return
    setShellViewRaw(next)
  }, [unbound])

  const recordHistoryFileOpened = useCallback((
    relPath: string,
    kind: 'markdown' | 'text' | 'video' | 'pdf' | 'epub',
    sourceVersion: string,
    extra: { lastLine?: number; time?: number; duration?: number } = {},
  ) => {
    const stamp = docs.workspaceStamp
    if (stamp === null) return
    void client.request('history/fileOpened', {
      ...stamp,
      requestId: `fo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      relativePath: relPath,
      kind,
      sourceVersion,
      ...extra,
    }).catch(() => undefined)
  }, [client, docs])

  const revealFile = useCallback((path: string): void => {
    dispatchLayout({ type: 'showActivity', activity: 'explorer' })
    setRevealTarget(prev => ({ path, seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  const clearReveal = useCallback((seq: number): void => {
    setRevealTarget(prev => (prev?.seq === seq ? null : prev))
  }, [])

  const requestNewNote = useCallback((): void => {
    dispatchLayout({ type: 'showActivity', activity: 'explorer' })
    setExplorerIntent(prev => ({ kind: 'new-file', seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  const requestOpenFolder = useCallback((): void => {
    dispatchLayout({ type: 'showActivity', activity: 'explorer' })
    setExplorerIntent(prev => ({ kind: 'open-folder', seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  const clearExplorerIntent = useCallback((seq: number): void => {
    setExplorerIntent(prev => (prev?.seq === seq ? null : prev))
  }, [])

  const recoveryRef = useRef<{ stamp: WorkspaceStamp; ready: boolean; baseRevision?: number } | null>(null)
  const pendingPatchRef = useRef<{
    layout?: LayoutState
    tabs?: EditorGroupsState
    activeConversationId?: string | null
    playback?: Record<string, { time: number; sourceVersion: string } | null>
  }>({})
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const userTouchedLayoutRef = useRef(false)
  const userTouchedTabsRef = useRef(false)
  const skipNextLayoutSyncRef = useRef<LayoutState | null>(null)
  const skipNextTabsSyncRef = useRef<EditorGroupsState | null>(null)
  const dirtyPlaybackPathsRef = useRef(new Set<string>())
  const removeLegacyTabsKeyOnFlushRef = useRef<string | null>(null)

  const flushStatePatch = useCallback((): void => {
    if (flushTimerRef.current !== undefined) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = undefined
    }
    const rec = recoveryRef.current
    if (rec === null || !rec.ready || !sameStamp(docs.workspaceStamp, rec.stamp)) return
    const patch = pendingPatchRef.current
    const hasPlayback = patch.playback !== undefined && Object.keys(patch.playback).length > 0
    const hasConv = patch.activeConversationId !== undefined
    if (patch.layout === undefined && patch.tabs === undefined && !hasPlayback && !hasConv) return
    pendingPatchRef.current = {}
    const payload = {
      ...rec.stamp,
      ...(rec.baseRevision === undefined ? {} : { baseRevision: rec.baseRevision }),
      clientUpdatedAt: Date.now(),
      ...(patch.layout === undefined ? {} : { layout: patch.layout }),
      ...(patch.tabs === undefined ? {} : { tabs: toRecoveryTabs(patch.tabs) }),
      ...(hasConv ? { activeConversationId: patch.activeConversationId } : {}),
      ...(hasPlayback ? { playback: patch.playback } : {}),
    }
    const expectedStamp = rec.stamp
    void client.request('workspace/state/set', payload).then(
      result => {
        if (recoveryRef.current !== null && sameStamp(recoveryRef.current.stamp, expectedStamp)) {
          recoveryRef.current.baseRevision = Math.max(recoveryRef.current.baseRevision ?? 0, result.state.revision)
          if (removeLegacyTabsKeyOnFlushRef.current === expectedStamp.workspaceId) {
            removeKey(tabsStorageKey(expectedStamp.workspaceId))
            removeLegacyTabsKeyOnFlushRef.current = null
          }
        }
      },
      () => undefined,
    )
  }, [client, docs])

  const scheduleStatePatch = useCallback((delayMs: number): void => {
    if (recoveryRef.current === null || !recoveryRef.current.ready) return
    if (delayMs === 0) {
      flushStatePatch()
      return
    }
    if (flushTimerRef.current === undefined) {
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = undefined
        flushStatePatch()
      }, delayMs)
    }
  }, [flushStatePatch])

  const persistActiveConversationId = useCallback(
    (id: string | null): void => {
      const rec = recoveryRef.current
      if (rec === null || docs.workspaceStamp === null || !sameStamp(rec.stamp, docs.workspaceStamp)) return
      const stampKey = `${rec.stamp.workspaceId}:${rec.stamp.workspaceEpoch}:${rec.stamp.backendInstanceId}`
      setRecoveredConversation({ stampKey, conversationId: id, authoritative: true })
      pendingPatchRef.current.activeConversationId = id
      scheduleStatePatch(150)
    },
    [docs, scheduleStatePatch],
  )

  const registerTreeRefresh = useCallback((fn: (() => void) | null) => {
    treeRefreshRef.current = fn
  }, [])

  const refreshWorkspace = useCallback(() => {
    docs.recheckAll()
    treeRefreshRef.current?.()
  }, [docs])

  const toastRef = useRef(toast)
  toastRef.current = toast
  const refreshRef = useRef(refreshWorkspace)
  refreshRef.current = refreshWorkspace
  const openFileRef = useRef<(path: string, opts?: { line?: number }) => void>(() => undefined)
  const activeTabRef = useRef<string | null>(null)

  const pluginHost = useMemo(
    () =>
      new WebPluginHost({
        client,
        getStamp: () => docs.workspaceStamp,
        getActiveFile: () => {
          const cur = activeTabRef.current
          return cur !== null && !cur.startsWith('wb:preset:') && !cur.startsWith('folio:plugin:') ? cur : null
        },
        getActiveFileText: () => {
          const cur = activeTabRef.current
          return cur !== null ? (docs.getText(cur) ?? null) : null
        },
        openFile: (relPath, opts) => openFileRef.current(relPath, opts),
        openPluginTab: (pluginId, tabId) => {
          dispatchEditor({ type: 'open', tab: pluginTabId(pluginId, tabId) })
        },
        captureInsertTarget: targetPath => {
          const cur = targetPath ?? activeTabRef.current
          if (cur === null || cur.startsWith('wb:preset:') || cur.startsWith('folio:plugin:')) return null
          const liveCtx: LiveInsertContext = {
            docs,
            liveEditors: runtime.editors.liveEditors as unknown as Map<string, EditorView>,
            editorCache: runtime.editors.editorCache as unknown as Map<string, { entryId: number; revision: number; state: EditorState }>,
            pendingEditorInsert: runtime.editors.pendingEditorInsert,
            openTabs: () => allTabs(store.getState().editor.groups),
            currentStamp: () => docs.workspaceStamp,
            activateTab: tab => dispatchEditor({ type: 'activate', tab }),
          }
          return captureInsertTarget(liveCtx, cur)
        },
        applyFrozenInsert: (target, text, opts) => {
          const frozen = target as FrozenInsertTarget
          const liveView = runtime.editors.liveEditors.get(frozen.targetPath)
          const cachedView = runtime.editors.editorCache.get(frozen.targetPath)
          if (opts?.allowQueue === false && liveView === undefined && cachedView === undefined) {
            return { ok: false, status: 'unavailable' }
          }
          const liveCtx: LiveInsertContext = {
            docs,
            liveEditors: runtime.editors.liveEditors as unknown as Map<string, EditorView>,
            editorCache: runtime.editors.editorCache as unknown as Map<string, { entryId: number; revision: number; state: EditorState }>,
            pendingEditorInsert: runtime.editors.pendingEditorInsert,
            openTabs: () => allTabs(store.getState().editor.groups),
            currentStamp: () => docs.workspaceStamp,
            activateTab: tab => dispatchEditor({ type: 'activate', tab }),
          }
          const outcome = applyFrozenInsert(liveCtx, frozen, text)
          if (!outcome.ok) {
            return { ok: false, status: outcome.reason ?? 'unavailable' }
          }
          if (outcome.reason === 'queued') {
            return { ok: true, status: 'queued' }
          }
          const updatedLive = runtime.editors.liveEditors.get(frozen.targetPath)
          if (updatedLive !== undefined) {
            updatedLive.dispatch({ effects: EditorView.scrollIntoView(updatedLive.state.selection.main.head) })
          }
          return { ok: true, status: 'inserted' }
        },
        insertEditorText: (text, opts) => {
          const cur = opts?.targetPath ?? activeTabRef.current
          if (cur === null) return false
          const view = runtime.editors.liveEditors.get(cur)
          if (view !== undefined) {
            const range = view.state.selection.main
            view.dispatch({
              changes: { from: range.from, to: range.to, insert: text },
              selection: { anchor: range.from + text.length },
              annotations: isolateHistory.of('full'),
              scrollIntoView: true,
            })
            view.focus()
            return true
          }
          if (opts?.targetPath !== undefined) {
            runtime.editors.pendingEditorInsert.queue(cur, text)
            return true
          }
          return false
        },
        notify: (msg, tone) => toastRef.current(msg, tone),
      }),
    [client, dispatchEditor, docs, runtime, store],
  )
  const [pluginSnapshot, setPluginSnapshot] = useState<PluginHostSnapshot>(() => pluginHost.getSnapshot())
  useEffect(() => pluginHost.subscribe(() => setPluginSnapshot(pluginHost.getSnapshot())), [pluginHost])
  useEffect(
    () =>
      docs.onSaved(event =>
        pluginHost.notifyDocumentSaved({
          docPath: event.path,
          text: event.text,
          mtimeMs: event.mtimeMs,
          reason: event.reason,
        }),
      ),
    [docs, pluginHost],
  )
  useEffect(() => () => { void pluginHost.dispose() }, [pluginHost])

  const updateCompletionSettings = useCallback(
    (patch: Partial<CompletionSettings>) => {
      setCompletionSettings(prev => {
        const next = resolveCompletionSettings({ ...prev, ...patch })
        void client.request('settings/set', { scope: 'user', patch: { completion: { ...next } } }).catch(err => {
          setCompletionSettings(prev)
          toastRef.current(describeError(err), 'error')
        })
        return next
      })
    },
    [client],
  )

  const hydrateEditorWideMode = useCallback((wide: boolean): void => {
    writeEditorWideMode(wide)
    setEditorWideModeRaw(wide)
  }, [])

  const hydrateEditorViewMode = useCallback((mode: EditorViewMode): void => {
    writeEditorViewMode(mode)
    setEditorViewModeRaw(mode)
  }, [])

  const hydrateAttachReader = useCallback((on: boolean): void => {
    writeAttachReader(on)
    setAttachReaderRaw(on)
  }, [])

  const setEditorWideMode = useCallback(
    (wide: boolean): void => {
      touchedUserPrefsRef.current.add('wideMode')
      writeEditorWideMode(wide)
      setEditorWideModeRaw(wide)
      void client.request('settings/set', { scope: 'user', patch: { editor: { wideMode: wide } } }).catch(() => undefined)
    },
    [client],
  )

  const setEditorViewMode = useCallback(
    (mode: EditorViewMode): void => {
      touchedUserPrefsRef.current.add('viewMode')
      writeEditorViewMode(mode)
      setEditorViewModeRaw(mode)
      void client.request('settings/set', { scope: 'user', patch: { editor: { viewMode: mode } } }).catch(() => undefined)
    },
    [client],
  )

  const setAttachReader = useCallback(
    (on: boolean): void => {
      touchedUserPrefsRef.current.add('attachReader')
      writeAttachReader(on)
      setAttachReaderRaw(on)
      void client.request('settings/set', { scope: 'user', patch: { agent: { attachReader: on } } }).catch(() => undefined)
    },
    [client],
  )

  const setAppLocale = useCallback(
    (next: Locale): void => {
      touchedUserPrefsRef.current.add('locale')
      setLocale(next)
      void client.request('settings/set', { scope: 'user', patch: { ui: { locale: next } } }).catch(() => undefined)
    },
    [client],
  )

  const setAppTheme = useCallback(
    (next: Appearance): void => {
      touchedUserPrefsRef.current.add('theme')
      saveAppearance(next)
      void client.request('settings/set', { scope: 'user', patch: { ui: { theme: next } } }).catch(() => undefined)
    },
    [client],
  )

  const updateWatchStatus = useCallback((next: WatchStatus, notifyRecovered = false) => {
    const previous = store.getState().workspace.watchStatus
    app.updateWorkspace({ watchStatus: next })
    if (notifyRecovered && previous === 'degraded' && next === 'watching') {
      toastRef.current(t('status.watch.recovered'), 'info')
    }
  }, [app, store])

  const restoreDraftNow = useCallback(
    async (draft: IsolatedDraft, expectedStamp: WorkspaceStamp): Promise<void> => {
      const ok = await docs.restoreIsolatedDraft(draft.path, draft.text, draft.diskText, draft.mtimeMs)
      if (!sameStamp(docs.workspaceStamp, expectedStamp)) return
      if (!ok) {
        const current = docs.get(draft.path)
        toastRef.current(t(current?.dirty || current?.saving ? 'workspace.drafts.busy' : 'workspace.drafts.restoreFailed', { path: draft.path }), 'warning')
        return
      }
      userTouchedTabsRef.current = true
      dispatchEditor({ type: 'open', tab: draft.path })
      discardIsolatedDraft(draft.id)
    },
    [docs, dispatchEditor, discardIsolatedDraft],
  )

  // ── connection and pushed messages ──
  useEffect(() => {
    const stopMessages = client.subscribe(message => {
      switch (message.type) {
        case 'home/hello': {
          app.acceptHomeHello(message.connectionId)
          setUnbound(true)
          setRecoveredConversation(null)
          setHomeInfo({
            backendInstanceId: message.backendInstanceId,
            revision: message.revision,
            launchMode: message.launchMode,
            ...(message.reason === undefined ? {} : { reason: message.reason }),
          })
          setShellViewRaw('start')
          pluginHost.notifyWorkspaceChanged(null)
          void pluginHost.refresh()
          break
        }
        case 'hello': {
          setUnbound(false)
          setHomeInfo(null)
          const subscribeSeq = ++subscribeSeqRef.current
          const transition = app.acceptHello(message)
          const nextStamp = docs.workspaceStamp
          if (nextStamp === null) {
            toastRef.current(t('error.generic'), 'error')
            break
          }
          app.media.connect()
          pluginHost.notifyWorkspaceChanged(`${nextStamp.workspaceId}:${nextStamp.workspaceEpoch}`)
          void pluginHost.refresh()
          if (transition === 'initial' || transition === 'switched') {
            setNoteJobs(new Map())
            setNavStack({ items: [], index: -1 })
            void client.request('notes/status', {}).then(
              res => {
                if (subscribeSeq !== subscribeSeqRef.current || !sameStamp(docs.workspaceStamp, nextStamp)) return
                const next = new Map<string, NoteJobSnapshot>()
                for (const job of res.jobs) next.set(job.jobId, job)
                setNoteJobs(next)
              },
              () => undefined,
            )
            if (flushTimerRef.current !== undefined) {
              clearTimeout(flushTimerRef.current)
              flushTimerRef.current = undefined
            }
            pendingPatchRef.current = {}
            dirtyPlaybackPathsRef.current.clear()
            removeLegacyTabsKeyOnFlushRef.current = null
            userTouchedLayoutRef.current = false
            userTouchedTabsRef.current = false
            skipNextLayoutSyncRef.current = desktopRef.current
            skipNextTabsSyncRef.current = getEditor()
            recoveryRef.current = { stamp: nextStamp, ready: false }
            setRecoveredConversation(null)

            void client.request('workspace/state/get', {}).then(
              result => {
                if (subscribeSeq !== subscribeSeqRef.current || !sameStamp(docs.workspaceStamp, nextStamp)) return
                const state = result.state
                const stampKey = `${nextStamp.workspaceId}:${nextStamp.workspaceEpoch}:${nextStamp.backendInstanceId}`
                recoveryRef.current = { stamp: nextStamp, ready: true, baseRevision: state?.revision }
                if (state !== null) {
                  setRecoveredConversation({
                    stampKey,
                    conversationId: state.activeConversationId ?? null,
                    authoritative: state.activeConversationId !== undefined || state.activeConversationUpdatedAt !== undefined,
                  })
                  if (state.layout !== undefined && !userTouchedLayoutRef.current) {
                    const hydratedLayout = sanitizeLayout(state.layout)
                    skipNextLayoutSyncRef.current = hydratedLayout
                    dispatchLayout({ type: 'hydrateDesktop', layout: hydratedLayout })
                  }
                  if (state.tabs !== undefined && !userTouchedTabsRef.current) {
                    app.hydrateTabs(state.tabs)
                    const hydratedGroups = store.getState().editor.groups
                    skipNextTabsSyncRef.current = hydratedGroups
                    for (const tab of allTabs(hydratedGroups)) {
                      if (!tab.startsWith('wb:preset:') && !tab.startsWith('folio:plugin:') && tab !== 'folio:settings') docs.open(tab)
                    }
                  }
                  if (state.playback !== undefined) {
                    app.media.hydratePlayback(state.playback, dirtyPlaybackPathsRef.current)
                  }
                  removeKey(tabsStorageKey(nextStamp.workspaceId))
                } else {
                  setRecoveredConversation({ stampKey, conversationId: null, authoritative: false })
                  const legacyStore = defaultStore()
                  const legacyLayout = readJson(LAYOUT_KEY, legacyStore)
                  const legacyTabsKey = tabsStorageKey(nextStamp.workspaceId)
                  const legacyTabs = readJson(legacyTabsKey, legacyStore)
                  if (legacyLayout !== undefined && pendingPatchRef.current.layout === undefined) {
                    pendingPatchRef.current.layout = desktopRef.current
                  }
                  if (legacyTabs !== undefined && pendingPatchRef.current.tabs === undefined) {
                    pendingPatchRef.current.tabs = getEditor()
                    removeLegacyTabsKeyOnFlushRef.current = nextStamp.workspaceId
                  }
                }
                flushStatePatch()
                // Consume a pending cross-workspace file open ONLY after hello + restore complete and seq is still latest.
                const pendingOpen = pendingOpenRef.current
                if (pendingOpen !== null && pendingOpen.seq === pendingOpenSeqRef.current && pendingOpen.targetPath === message.workspacePath) {
                  pendingOpenRef.current = null
                  const file = pendingOpen.file
                  setShellViewRaw('workbench')
                  docs.open(file.relativePath)
                  if (file.lastLine !== undefined) {
                    const entry = docs.get(file.relativePath)
                    pendingFocus.current = entry ? { path: file.relativePath, entryId: entry.entryId, options: { line: file.lastLine, focus: true } } : null
                    setNavigationSeq(n => n + 1)
                  }
                  dispatchEditor({ type: 'open', tab: file.relativePath })
                  if (file.kind === 'video' && file.time !== undefined && file.time > 0) {
                    const mat = store.getState().media.index.byPath.get(file.relativePath)
                    if (mat !== undefined && (file.sourceVersion === 'opened' || mat.fingerprint === file.sourceVersion)) {
                      runtime.videos.jump(file.relativePath, file.time, undefined, mat.id)
                    }
                  }
                }
              },
              () => {
                if (subscribeSeq === subscribeSeqRef.current && sameStamp(docs.workspaceStamp, nextStamp)) {
                  if (pendingOpenRef.current?.targetPath === message.workspacePath) {
                    pendingOpenRef.current = null
                  }
                  setRecoveredConversation({
                    stampKey: `${nextStamp.workspaceId}:${nextStamp.workspaceEpoch}:${nextStamp.backendInstanceId}`,
                    conversationId: null,
                    authoritative: false,
                  })
                  recoveryRef.current = { stamp: nextStamp, ready: true }
                  flushStatePatch()
                }
              },
            )
          }

          if (transition === 'switched') {
            setRecentFiles([])
            pendingFocus.current = null
            const pendingRestore = pendingRestoreRef.current
            pendingRestoreRef.current = null
            if (pendingRestore?.workspaceId === message.workspaceId) {
              void restoreDraftNow(pendingRestore, nextStamp)
            }
          } else if (transition === 'same') {
            refreshRef.current()
          }

          void client.request('fs/subscribe', {}).then(
            result => {
              if (subscribeSeq === subscribeSeqRef.current && sameStamp(docs.workspaceStamp, nextStamp)) {
                updateWatchStatus(result.watching ? 'watching' : 'degraded', true)
                if (!result.watching) refreshRef.current()
              }
            },
            () => {
              if (subscribeSeq === subscribeSeqRef.current && sameStamp(docs.workspaceStamp, nextStamp)) {
                updateWatchStatus('degraded')
                refreshRef.current()
              }
            },
          )
          break
        }
        case 'backend/status':
          app.updateWorkspace({ backend: message.backend })
          break
        case 'prompt/accepted':
        case 'review/proposal':
        case 'review/resolved':
        case 'session/update':
        case 'message/abandoned':
        case 'permission/request':
        case 'permission/resolved':
          app.chat.receive(message)
          break
        case 'fs/changed':
          if (sameStamp(docs.workspaceStamp, message)) {
            docs.handleChanges(message.changes)
          }
          break
        case 'fs/watch-status':
          if (sameStamp(docs.workspaceStamp, message)) {
            updateWatchStatus(message.watching ? 'watching' : 'degraded', message.reason === 'recovered')
            if (!message.watching || message.reason === 'missing_filename' || message.reason === 'recovered') {
              refreshRef.current()
            }
          }
          break
        case 'plugins/changed':
          void pluginHost.refresh()
          break
        case 'notes/jobUpdated':
          if (sameStamp(docs.workspaceStamp, message as unknown as WorkspaceStamp) || !('workspaceId' in message)) {
            setNoteJobs(prev => {
              const next = new Map(prev)
              next.set(message.job.jobId, message.job)
              return next
            })
          }
          break
      }
    })
    const stopState = client.onState(connection => {
      if (connection !== 'open') subscribeSeqRef.current += 1
      app.updateWorkspace({ connection })
    })
    client.connect()
    return () => {
      subscribeSeqRef.current += 1
      stopMessages()
      stopState()
      app.media.stop()
      runtime.videos.clear()
      client.dispose()
    }
  }, [app, client, dispatchEditor, docs, flushStatePatch, getEditor, pluginHost, restoreDraftNow, runtime, store, updateWatchStatus])

  // ── persistence ──
  useEffect(() => {
    saveLayout(desktop)
    desktopRef.current = desktop
    if (skipNextLayoutSyncRef.current === desktop) {
      skipNextLayoutSyncRef.current = null
      return
    }
    if (recoveryRef.current === null || workspaceStamp === null || !sameStamp(recoveryRef.current.stamp, workspaceStamp)) return
    userTouchedLayoutRef.current = true
    pendingPatchRef.current.layout = desktop
    scheduleStatePatch(400)
  }, [desktop, workspaceStamp, scheduleStatePatch])

  useEffect(() => {
    if (skipNextTabsSyncRef.current === editor) {
      skipNextTabsSyncRef.current = null
      return
    }
    if (recoveryRef.current === null || workspaceStamp === null || !sameStamp(recoveryRef.current.stamp, workspaceStamp)) return
    userTouchedTabsRef.current = true
    pendingPatchRef.current.tabs = editor
    scheduleStatePatch(400)
  }, [editor, workspaceStamp, scheduleStatePatch])

  useEffect(() => {
    if (lastVideo === undefined || lastVideo.sourceVersion === undefined || workspaceStamp === null) return
    if (recoveryRef.current === null || !sameStamp(recoveryRef.current.stamp, workspaceStamp)) return
    dirtyPlaybackPathsRef.current.add(lastVideo.path)
    pendingPatchRef.current.playback = {
      ...pendingPatchRef.current.playback,
      [lastVideo.path]: { time: lastVideo.t, sourceVersion: lastVideo.sourceVersion },
    }
    scheduleStatePatch(1500)
  }, [lastVideo, workspaceStamp, scheduleStatePatch])

  useEffect(() => {
    const onPageHide = (): void => flushStatePatch()
    const onVisibility = (): void => {
      if (document.visibilityState === 'hidden') flushStatePatch()
    }
    window.addEventListener('pagehide', onPageHide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      document.removeEventListener('visibilitychange', onVisibility)
      if (flushTimerRef.current !== undefined) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = undefined
      }
    }
  }, [flushStatePatch])

  // Restored tabs load once the socket is up and workspace stamp is bound.
  useEffect(() => {
    if (connection !== 'open' || workspaceStamp === null || !sameStamp(docs.workspaceStamp, workspaceStamp)) return
    for (const tab of allTabs(editor)) {
      if (!tab.startsWith('wb:preset:') && !tab.startsWith('folio:plugin:') && tab !== 'folio:settings') docs.open(tab)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connection, workspaceId, workspaceEpoch, backendInstanceId])

  // Tabs of files that no longer exist close by themselves, unless there are unsaved edits to rescue.
  useEffect(() => {
    if (documents !== docs.getSnapshot()) return
    for (const tab of allTabs(editor)) {
      const entry = documents.get(tab)
      if (entry === undefined) continue
      if ((entry.status === 'error' && entry.errorCode === 'not_found') || (entry.external === 'deleted' && !entry.dirty)) {
        dispatchEditor({ type: 'close', tab })
        editorCache.delete(tab)
        pendingEditorInsert.drop(tab)
        runtime.videos.cancel(tab)
        media.clear(tab)
        if (fileKind(tab) === 'video') {
          dirtyPlaybackPathsRef.current.add(tab)
          pendingPatchRef.current.playback = { ...pendingPatchRef.current.playback, [tab]: null }
          scheduleStatePatch(400)
        }
        docs.forget(tab)
      }
    }
  }, [documents, editor, docs, dispatchEditor, editorCache, pendingEditorInsert, media, runtime, scheduleStatePatch])

  // ── isolated draft recovery actions ──
  const saveIsolatedDraftAs = useCallback(
    async (id: string, targetPath: string, targetStamp: WorkspaceStamp): Promise<void> => {
      const draft = isolatedDrafts.find(item => item.id === id)
      if (draft === undefined) return
      if (docs.workspaceStamp === null || !sameStamp(docs.workspaceStamp, targetStamp)) {
        throw new GatewayRequestError('stale_workspace', 'workspace is not bound')
      }
      await client.request('fs/create', {
        ...targetStamp,
        path: targetPath,
        content: draft.text,
        encoding: 'utf8',
        createDirs: true,
      })
      discardIsolatedDraft(id)
      if (sameStamp(docs.workspaceStamp, targetStamp)) {
        docs.open(targetPath)
        dispatchEditor({ type: 'open', tab: targetPath })
      }
    },
    [client, docs, isolatedDrafts, dispatchEditor, discardIsolatedDraft],
  )

  const switchBackToDraftWorkspace = useCallback(
    async (id: string): Promise<void> => {
      const draft = isolatedDrafts.find(item => item.id === id)
      if (draft === undefined || workspaceStamp === null) return
      const currentHello = docs.workspaceStamp
      if (currentHello !== null && currentHello.workspaceId === draft.workspaceId) {
        await restoreDraftNow(draft, currentHello)
        return
      }
      pendingRestoreRef.current = draft
      try {
        await client.request('workspace/open', { ...workspaceStamp, path: draft.workspacePath })
        // If another window already switched back to A right before open ran, the server returns same-workspace without a new hello.
        const afterHello = docs.workspaceStamp
        if (pendingRestoreRef.current?.id === id && afterHello !== null && afterHello.workspaceId === draft.workspaceId) {
          pendingRestoreRef.current = null
          await restoreDraftNow(draft, afterHello)
        }
      } catch (error) {
        if (pendingRestoreRef.current?.id === id) pendingRestoreRef.current = null
        throw error
      }
    },
    [client, docs, isolatedDrafts, restoreDraftNow, workspaceStamp],
  )

  const openMaterialTask = useCallback((materialId: string): void => {
    if (!media.isCurrent()) return
    media.focusTask(materialId)
    dispatchLayout({ type: 'showActivity', activity: 'library' })
  }, [media])

  // ── actions ──
  const saveTab = useCallback(
    async (tab: string, historyReason: 'manual' | 'autosave' | 'ai' | 'restore' = 'manual'): Promise<boolean> => {
      const entry = docs.get(tab)
      if (entry === undefined || (!entry.dirty && entry.external !== 'deleted')) return true
      const presetId = presetIdOfTab(tab)
      const label =
        presetId !== undefined
          ? t('tab.preset', { name: docs.getPreset(presetId)?.info.name ?? presetId })
          : basename(tab)
      const outcome = await docs.save(tab, false, historyReason)
      if (outcome.result === 'conflict') {
        toast(t('editor.conflict.toast', { name: label }), 'warning')
        return false
      }
      if (outcome.result === 'error') {
        if (outcome.error instanceof GatewayRequestError && outcome.error.code === 'stale_workspace') {
          toast(t('workspace.staleError'), 'warning')
        } else {
          toast(t('editor.saveFailed', { message: describeError(outcome.error) }), 'error')
        }
        return false
      }
      if (presetId !== undefined && outcome.result === 'saved') {
        toast(t('presets.saved'), 'success')
      }
      const savedNow = docs.get(tab)?.dirty !== true
      if (savedNow && presetId === undefined && (fileKind(tab) === 'markdown' || fileKind(tab) === 'text')) {
        const stamp = docs.workspaceStamp
        if (stamp !== null) {
          void client.request('notes/draft/clear', { ...stamp, windowId, path: tab }).catch(() => undefined)
        }
      }
      return savedNow
    },
    [client, docs, toast, windowId],
  )

  const closeTab = useCallback(
    async (tab: string): Promise<void> => {
      const capturedStamp = store.getState().workspace.owner
      const presetId = presetIdOfTab(tab)
      const capturedEntryId = docs.get(tab)?.entryId
      if (docs.get(tab)?.dirty === true) {
        const label =
          presetId !== undefined
            ? t('tab.preset', { name: docs.getPreset(presetId)?.info.name ?? presetId })
            : basename(tab)
        const choice = await confirm({
          title: t('editor.dirtyClose.title'),
          message: t('editor.dirtyClose.message', { name: label }),
          confirmLabel: t('editor.dirtyClose.save'),
          secondaryLabel: t('editor.dirtyClose.discard'),
        })
        if (choice === 'cancel') return
        if (capturedStamp !== null && !sameStamp(docs.workspaceStamp, capturedStamp)) return
        if (capturedEntryId !== undefined && docs.get(tab)?.entryId !== capturedEntryId) return
        if (choice === 'confirm' && !(await saveTab(tab))) return
        if (capturedStamp !== null && !sameStamp(docs.workspaceStamp, capturedStamp)) return
        if (capturedEntryId !== undefined && docs.get(tab)?.entryId !== capturedEntryId) return
      }
      if (presetId === undefined && !tab.startsWith('folio:plugin:')) {
        const pluginFlushed = await pluginHost.flushSaveParticipants('doc-close', { docPath: tab })
        if (capturedStamp !== null && !sameStamp(docs.workspaceStamp, capturedStamp)) return
        if (capturedEntryId !== undefined && docs.get(tab)?.entryId !== capturedEntryId) return
        if (!pluginFlushed) {
          const choice = await confirm({
            title: t('editor.dirtyClose.title'),
            message: t('editor.dirtyClose.message', { name: basename(tab) }),
            confirmLabel: t('common.retry'),
            secondaryLabel: t('editor.dirtyClose.discard'),
          })
          if (choice === 'cancel') return
          if (choice === 'confirm') {
            if (!(await pluginHost.flushSaveParticipants('doc-close', { docPath: tab }))) return
          }
          if (capturedStamp !== null && !sameStamp(docs.workspaceStamp, capturedStamp)) return
          if (capturedEntryId !== undefined && docs.get(tab)?.entryId !== capturedEntryId) return
        }
      }
      dispatchEditor({ type: 'close', tab })
      if (presetId === undefined) {
        editorCache.delete(tab)
        pendingEditorInsert.drop(tab)
        runtime.videos.cancel(tab)
        if (fileKind(tab) === 'markdown' || fileKind(tab) === 'text') {
          const stamp = docs.workspaceStamp
          if (stamp !== null) {
            void client.request('notes/draft/clear', { ...stamp, windowId, path: tab }).catch(() => undefined)
          }
        }
      }
      docs.forget(tab)
    },
    [client, confirm, docs, saveTab, dispatchEditor, editorCache, pendingEditorInsert, pluginHost, store, runtime, windowId],
  )

  const consumeFocus = useCallback((path: string, entryId: number): OpenOptions | null => {
    const pending = pendingFocus.current
    if (!pending || pending.path !== path || pending.entryId !== entryId) return null
    pendingFocus.current = null
    return pending.options
  }, [])

  const isNotePath = (tab: string | null | undefined): tab is string =>
    tab !== null && tab !== undefined && !tab.startsWith('wb:preset:') && (fileKind(tab) === 'markdown' || fileKind(tab) === 'text')

  const openFileInCurrent = useCallback(
    (path: string, options: OpenOptions & { intent?: NavigationIntent } = {}): void => {
      const intent = options.intent ?? 'user'
      docs.open(path)
      setRecentFiles(prev => [path, ...prev.filter(item => item !== path)].slice(0, 6))
      if (intent !== 'background') {
        const entry = docs.get(path)
        pendingFocus.current = entry && (options.focus || options.line !== undefined)
          ? { path, entryId: entry.entryId, options }
          : null
        lastNavigationIntentRef.current = intent
        lastNavigationPathRef.current = path
        setNavigationSeq(n => n + 1)
      }
      const curState = store.getState().editor.groups
      const curActive = activeTabOf(curState)
      const shouldPairVideoWithNote =
        intent === 'user' &&
        options.group === undefined &&
        fileKind(path) === 'video' &&
        typeof window !== 'undefined' &&
        window.innerWidth >= 900 &&
        curState.groups.length === 1 &&
        isNotePath(curActive)
      if (shouldPairVideoWithNote) {
        const mainWidth = document.querySelector('main')?.getBoundingClientRect().width ?? 0
        if (desktopRef.current.sideOpen && mainWidth > 0 && !splitGeometry(mainWidth, desktopRef.current.splitRatio).canFit) {
          dispatchLayout({ type: 'toggleSide' })
        }
        const firstGroup = curState.groups[0]!
        const leftTabs = [...firstGroup.tabs.filter(t => t !== curActive && t !== path), path]
        const rightGroupId = curState.nextId
        dispatchEditor({
          type: 'replace',
          state: {
            groups: [
              { id: firstGroup.id, tabs: leftTabs, active: path },
              { id: rightGroupId, tabs: [curActive], active: curActive },
            ],
            activeGroup: firstGroup.id,
            nextId: rightGroupId + 1,
          },
        })
      } else {
        dispatchEditor({ type: 'open', tab: path, ...(options.group === undefined ? {} : { group: options.group }) })
      }
      if (intent === 'user' && !path.startsWith('wb:preset:')) {
        const k = fileKind(path)
        if (k === 'markdown' || k === 'text' || k === 'video' || k === 'pdf' || k === 'epub') {
          recordHistoryFileOpened(path, k, 'opened', options.line === undefined ? {} : { lastLine: options.line })
        }
      }
    },
    [docs, dispatchEditor, dispatchLayout, recordHistoryFileOpened, store],
  )

  const openFile = useCallback(
    (path: string, options: OpenOptions = {}): void => {
      openFileInCurrent(path, { ...options, intent: 'user' })
      if (!skipNavRecordRef.current && !path.startsWith('wb:preset:')) {
        setNavStack(prev => {
          if (prev.items[prev.index] === path) return prev
          const sliced = prev.items.slice(0, prev.index + 1)
          sliced.push(path)
          const trimmed = sliced.length > 40 ? sliced.slice(sliced.length - 40) : sliced
          return { items: trimmed, index: trimmed.length - 1 }
        })
      }
    },
    [openFileInCurrent],
  )
  openFileRef.current = (relPath, opts) => openFile(relPath, opts)

  const canGoBack = navStack.index > 0
  const canGoForward = navStack.index >= 0 && navStack.index < navStack.items.length - 1
  const goBack = useCallback(() => {
    setNavStack(prev => {
      if (prev.index <= 0) return prev
      const nextIdx = prev.index - 1
      const target = prev.items[nextIdx]
      if (target) {
        skipNavRecordRef.current = true
        try { openFileInCurrent(target, { intent: 'user' }) } finally { skipNavRecordRef.current = false }
      }
      return { ...prev, index: nextIdx }
    })
  }, [openFileInCurrent])
  const goForward = useCallback(() => {
    setNavStack(prev => {
      if (prev.index < 0 || prev.index >= prev.items.length - 1) return prev
      const nextIdx = prev.index + 1
      const target = prev.items[nextIdx]
      if (target) {
        skipNavRecordRef.current = true
        try { openFileInCurrent(target, { intent: 'user' }) } finally { skipNavRecordRef.current = false }
      }
      return { ...prev, index: nextIdx }
    })
  }, [openFileInCurrent])

  const openWorkspaceFromStart = useCallback(
    async (absPath: string, pendingFile?: FileHistoryEntry): Promise<void> => {
      const seq = ++pendingOpenSeqRef.current
      if (unbound && homeInfo !== null) {
        if (pendingFile !== undefined) pendingOpenRef.current = { seq, targetPath: absPath, file: pendingFile }
        try {
          const opened = await client.request('home/open', {
            backendInstanceId: homeInfo.backendInstanceId,
            requestId: `ho-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            path: absPath,
          })
          if (pendingFile !== undefined && pendingOpenRef.current?.seq === seq) {
            pendingOpenRef.current = { ...pendingOpenRef.current, targetPath: opened.path }
          }
          setShellViewRaw('workbench')
        } catch (cause) {
          if (pendingOpenRef.current?.seq === seq) pendingOpenRef.current = null
          toast(describeError(cause), 'error')
        }
        return
      }
      if (workspaceStamp === null) return
      if (workspacePath === absPath) {
        setShellViewRaw('workbench')
        if (pendingFile !== undefined) {
          openFileInCurrent(pendingFile.relativePath, { intent: 'user', line: pendingFile.lastLine })
          if (pendingFile.kind === 'video' && pendingFile.time !== undefined && pendingFile.time > 0) {
            const mat = store.getState().media.index.byPath.get(pendingFile.relativePath)
            if (mat !== undefined) runtime.videos.jump(pendingFile.relativePath, pendingFile.time, undefined, mat.id)
          }
        }
        return
      }
      if (pendingFile !== undefined) {
        pendingOpenRef.current = { seq, targetPath: absPath, file: pendingFile }
      }
      const outcome = await switchWorkspace({
        client,
        targetPath: absPath,
        sourceStamp: workspaceStamp,
        currentWorkspaceId: workspaceId,
        getEditor,
        docs,
        confirm,
        saveTab,
        ...createPreprocessSwitchHooks({ client, media, toast }),
        beforeOpenFlush: () => pluginHost.flushSaveParticipants('workspace-switch'),
        onBeforeOpen: (discarded, src, target) => markPlannedDiscard(discarded, src, target),
        onOpenFailed: src => clearPlannedDiscard(src),
        onAfterOpen: opened => {
          confirmPlannedDiscard(workspaceStamp)
          if (pendingFile !== undefined && pendingOpenRef.current?.seq === seq) {
            pendingOpenRef.current = { ...pendingOpenRef.current, targetPath: opened.path }
          }
          setShellViewRaw('workbench')
        },
      })
      if (outcome.status === 'cancelled' || outcome.status === 'aborted') {
        if (pendingOpenRef.current?.seq === seq) pendingOpenRef.current = null
        if (outcome.status === 'aborted' && outcome.error !== undefined) {
          toast(describeError(outcome.error), 'error')
        }
      } else if (outcome.status === 'same_workspace') {
        if (pendingOpenRef.current?.seq === seq) pendingOpenRef.current = null
        setShellViewRaw('workbench')
        if (pendingFile !== undefined) {
          openFileInCurrent(pendingFile.relativePath, { intent: 'user', line: pendingFile.lastLine })
          if (pendingFile.kind === 'video' && pendingFile.time !== undefined && pendingFile.time > 0) {
            const mat = store.getState().media.index.byPath.get(pendingFile.relativePath)
            if (mat !== undefined) runtime.videos.jump(pendingFile.relativePath, pendingFile.time, undefined, mat.id)
          }
        }
      }
    },
    [clearPlannedDiscard, client, confirm, confirmPlannedDiscard, docs, getEditor, homeInfo, markPlannedDiscard, media, openFileInCurrent, pluginHost, runtime, saveTab, store, toast, unbound, workspaceId, workspacePath, workspaceStamp],
  )

  const [settingsOpen, setSettingsOpen] = useState(false)
  const openSettings = useCallback((): void => setSettingsOpen(true), [])
  const closeSettings = useCallback((): void => setSettingsOpen(false), [])

  const renamePath = useCallback(
    (from: string, to: string): void => {
      pendingEditorInsert.drop(from)
      const gen = editorCache.currentGen()
      // Snapshot every live mounted editor under `from` into editorCache BEFORE docs.rename
      // removes the old key so unmount cleanup doesn't drop unsaved edits or undo history.
      for (const [livePath, view] of [...runtime.editors.liveEditors.entries()]) {
        if (livePath === from || livePath.startsWith(from + '/')) {
          const liveEntry = docs.get(livePath)
          if (liveEntry !== undefined && liveEntry.status === 'ready') {
            const existing = editorCache.get(livePath, gen)
            const liveVisible = view.scrollDOM.isConnected && view.scrollDOM.clientHeight > 0
            editorCache.set(
              livePath,
              {
                state: view.state,
                revision: liveEntry.revision,
                entryId: liveEntry.entryId,
                scrollTop: liveVisible ? view.scrollDOM.scrollTop : (existing?.scrollTop ?? 0),
                scrollSnapshot: liveVisible ? view.scrollSnapshot() : existing?.scrollSnapshot,
                scrollSnapshotDocLength: liveVisible ? view.state.doc.length : existing?.scrollSnapshotDocLength,
              },
              gen,
            )
            const liveText = view.state.doc.toString()
            docs.registerBuffer(livePath, () => liveText, liveEntry.entryId)
          }
        }
      }
      for (const tab of allTabs(store.getState().editor.groups)) {
        if (tab === from || tab.startsWith(from + '/')) {
          runtime.videos.cancel(tab)
        }
      }
      media.rename(from, to)
      setRecentFiles(prev =>
        prev.map(item => (item === from ? to : item.startsWith(from + '/') ? `${to}${item.slice(from.length)}` : item)),
      )
      docs.rename(from, to)
      editorCache.rename(from, to)
      dispatchEditor({ type: 'rename', from, to })
    },
    [docs, dispatchEditor, editorCache, pendingEditorInsert, media, runtime, store],
  )

  const removePath = useCallback(
    (path: string): void => {
      for (const tab of allTabs(store.getState().editor.groups)) {
        if (tab === path || tab.startsWith(path + '/')) {
          editorCache.delete(tab)
          runtime.videos.cancel(tab)
          media.clear(tab)
          if (fileKind(tab) === 'video') {
            dirtyPlaybackPathsRef.current.add(tab)
            pendingPatchRef.current.playback = { ...pendingPatchRef.current.playback, [tab]: null }
            scheduleStatePatch(400)
          }
        }
      }
      setRecentFiles(prev => prev.filter(item => item !== path && !item.startsWith(path + '/')))
      pendingEditorInsert.drop(path)
      dispatchEditor({ type: 'closeUnder', path })
      docs.forget(path, true)
    },
    [docs, dispatchEditor, editorCache, pendingEditorInsert, media, runtime, scheduleStatePatch, store],
  )

  const activeTab = activeTabOf(editor)
  activeTabRef.current = activeTab
  useEffect(() => {
    if (activeTab !== null && !activeTab.startsWith('wb:preset:') && (fileKind(activeTab) === 'markdown' || fileKind(activeTab) === 'text')) {
      media.focusNote(activeTab)
    }
    const activeFilePath =
      activeTab !== null && !activeTab.startsWith('wb:preset:') && !activeTab.startsWith('folio:plugin:') ? activeTab : null
    pluginHost.notifyActiveFileChanged(activeFilePath)
  }, [activeTab, media, pluginHost])

  const openAnchor = useCallback(
    (anchor: Anchor): void => {
      if (!media.isCurrent()) return
      const decision = dispatchAnchor(anchor, media.read().index)
      if (decision.action === 'unsupported') {
        toast(anchorOpenMessage(anchor), 'info')
        return
      }
      if (decision.action === 'missing') {
        toast(t('player.anchorMissing', { id: anchor.materialId }), 'error')
        return
      }
      const curGroups = store.getState().editor.groups
      const existingVideoGroup = findTab(curGroups, decision.jump.path)
      const currentActive = activeTabOf(curGroups)
      if (curGroups.groups.length > 1 && existingVideoGroup === undefined && isNotePath(currentActive)) {
        const otherGroup = curGroups.groups.find(g => g.id !== curGroups.activeGroup)
        openFile(decision.jump.path, otherGroup === undefined ? {} : { group: otherGroup.id })
      } else {
        openFile(decision.jump.path)
      }
      if (decision.jump.kind === 'time') {
        runtime.videos.jump(decision.jump.path, decision.jump.t, decision.jump.end, decision.jump.materialId)
      } else if (decision.jump.kind === 'page') {
        media.jumpBook(decision.jump.path, { page: decision.jump.page })
      } else {
        media.jumpBook(decision.jump.path, { section: decision.jump.cfi })
      }
    },
    [media, openFile, runtime, store, toast],
  )

  useAppLifecycleEffects({
    app,
    client,
    connection,
    docs,
    documents,
    workspaceId,
    workspaceStamp,
    windowId,
    activeTab,
    autoSaveMode,
    toast,
    dispatchLayout,
    refreshWorkspace,
    saveTab,
    setShellViewRaw,
    setVideoChatAutoSwitch,
    setAutoSaveMode,
    setCompletionSettings,
    hydrateEditorWideMode,
    hydrateEditorViewMode,
    hydrateAttachReader,
    touchedUserPrefsRef,
    setActiveConversationId,
  })

  const value = useMemo<AppContextValue>(
    () => ({
      app,
      runtime,
      media,
      client,
      connection,
      workspaceId,
      workspaceName,
      workspacePath,
      trust,
      workspaceEpoch,
      connectionId,
      backendInstanceId,
      workspaceStamp,
      watchStatus,
      backend,
      docs,
      editor,
      getEditor,
      dispatchEditor,
      layout,
      dispatchLayout,
      activeTab,
      activeFile: activeTab !== null && !activeTab.startsWith('wb:preset:') && findTab(editor, activeTab) !== undefined ? activeTab : null,
      toast,
      isolatedDrafts,
      discardIsolatedDraft,
      saveIsolatedDraftAs,
      switchBackToDraftWorkspace,
      markPlannedDiscard,
      clearPlannedDiscard,
      confirmPlannedDiscard,
      openMaterialTask,
      registerTreeRefresh,
      refreshWorkspace,
      openFile,
      consumeFocus,
      openSettings,
      closeSettings,
      settingsOpen,
      closeTab,
      saveTab,
      renamePath,
      removePath,
      openAnchor,
      flushWorkspaceState: flushStatePatch,
      shellView,
      setShellView,
      unbound,
      homeInfo,
      openWorkspaceFromStart,
      openFileInCurrent,
      recordHistoryFileOpened,
      revealTarget,
      revealFile,
      clearReveal,
      recentFiles,
      explorerIntent,
      requestNewNote,
      requestOpenFolder,
      clearExplorerIntent,
      windowId,
      videoChatAutoSwitch,
      setVideoChatAutoSwitch,
      autoSaveMode,
      setAutoSaveMode,
      completionSettings,
      updateCompletionSettings,
      editorWideMode,
      setEditorWideMode,
      editorViewMode,
      setEditorViewMode,
      attachReader,
      setAttachReader,
      setAppLocale,
      setAppTheme,
      recoveredConversation,
      persistActiveConversationId,
      activeConversationId,
      setActiveConversationId,
      navigationSeq,
      lastNavigationIntentRef,
      lastNavigationPathRef,
      pluginHost,
      pluginSnapshot,
      activePluginPanelKey,
      setActivePluginPanelKey,
      noteJobs,
      canGoBack,
      canGoForward,
      goBack,
      goForward,
      locale,
    }),
    [
      app,
      runtime,
      media,
      client,
      connection,
      workspaceId,
      workspaceName,
      workspacePath,
      trust,
      workspaceEpoch,
      connectionId,
      backendInstanceId,
      workspaceStamp,
      watchStatus,
      backend,
      docs,
      editor,
      getEditor,
      dispatchEditor,
      layout,
      activeTab,
      toast,
      isolatedDrafts,
      discardIsolatedDraft,
      saveIsolatedDraftAs,
      switchBackToDraftWorkspace,
      markPlannedDiscard,
      clearPlannedDiscard,
      confirmPlannedDiscard,
      openMaterialTask,
      registerTreeRefresh,
      refreshWorkspace,
      openFile,
      consumeFocus,
      openSettings,
      closeSettings,
      settingsOpen,
      closeTab,
      saveTab,
      renamePath,
      removePath,
      openAnchor,
      flushStatePatch,
      shellView,
      setShellView,
      unbound,
      homeInfo,
      openWorkspaceFromStart,
      openFileInCurrent,
      recordHistoryFileOpened,
      revealTarget,
      revealFile,
      clearReveal,
      recentFiles,
      explorerIntent,
      requestNewNote,
      requestOpenFolder,
      clearExplorerIntent,
      windowId,
      videoChatAutoSwitch,
      autoSaveMode,
      completionSettings,
      updateCompletionSettings,
      editorWideMode,
      setEditorWideMode,
      editorViewMode,
      setEditorViewMode,
      attachReader,
      setAttachReader,
      setAppLocale,
      setAppTheme,
      recoveredConversation,
      persistActiveConversationId,
      activeConversationId,
      navigationSeq,
      pluginHost,
      pluginSnapshot,
      activePluginPanelKey,
      noteJobs,
      canGoBack,
      canGoForward,
      goBack,
      goForward,
      locale,
    ],
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}
