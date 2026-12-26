import { useEffect, useRef } from 'react'
import type { Dispatch } from 'react'
import { resolveCompletionSettings, textHash } from '@folio/shared'
import type { CompletionSettings } from '@folio/shared'
import type { GatewayClient } from '../gateway/client.ts'
import type { ConnectionState, WorkspaceStamp } from '../gateway/types.ts'
import { setLocale, t } from '../i18n/index.ts'
import { isKey } from '../lib/keys.ts'
import { fileKind } from '../lib/files.ts'
import type { AppStore } from '../state/appStore.ts'
import { saveAppearance } from '../state/appearance.ts'
import type { DocumentStore } from '../state/documents.ts'
import { presetIdOfTab } from '../state/editorGroups.ts'
import type { EditorViewMode } from '../state/editorPrefs.ts'
import type { LayoutAction } from '../state/layout.ts'
import { doneToastKey, summarizeQueue } from '../state/preprocess.ts'
import type { ToastApi } from '../ui/Toast.tsx'

export interface AppLifecycleEffectsParams {
  readonly app: AppStore
  readonly client: GatewayClient
  readonly connection: ConnectionState
  readonly docs: DocumentStore
  readonly documents: ReturnType<DocumentStore['getSnapshot']>
  readonly workspaceId: string | null
  readonly workspaceStamp: WorkspaceStamp | null
  readonly windowId: string
  readonly activeTab: string | null
  readonly autoSaveMode: '1s' | '3s' | 'blur' | 'off'
  readonly toast: ToastApi
  readonly dispatchLayout: Dispatch<LayoutAction>
  readonly refreshWorkspace: () => void
  readonly saveTab: (tab: string, reason?: 'manual' | 'autosave' | 'ai' | 'restore') => Promise<boolean>
  readonly setShellViewRaw: (view: 'start' | 'workbench') => void
  readonly setVideoChatAutoSwitch: (on: boolean) => void
  readonly setAutoSaveMode: (mode: '1s' | '3s' | 'blur' | 'off') => void
  readonly setCompletionSettings: (settings: CompletionSettings) => void
  readonly hydrateEditorWideMode: (wide: boolean) => void
  readonly hydrateEditorViewMode: (mode: EditorViewMode) => void
  readonly hydrateAttachReader: (on: boolean) => void
  readonly touchedUserPrefsRef: { current: Set<string> }
  readonly setActiveConversationId: (id: string | null) => void
}

/**
 * Window-level lifecycle effects for AppProvider:
 * focus refresh, viewport resize, beforeunload guard, preprocess-done toasts,
 * global keyboard shortcuts, user preference hydration, draft snapshots, and autosave.
 */
export function useAppLifecycleEffects(params: AppLifecycleEffectsParams): void {
  const {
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
  } = params
  const { store } = app

  useEffect(() => {
    const onFocus = (): void => {
      if (connection === 'open' && docs.workspaceStamp !== null) refreshWorkspace()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [connection, docs, refreshWorkspace])

  useEffect(() => {
    const fit = (): void => {
      dispatchLayout({ type: 'fitViewport', width: window.innerWidth })
    }
    window.addEventListener('resize', fit)
    return () => window.removeEventListener('resize', fit)
  }, [dispatchLayout])

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!app.hasUnsaved()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [app])

  useEffect(() => {
    const seenFinishedBatches = new Set<string>()
    return store.subscribe((state, previous) => {
      if (state.workspace.stamp === null) return
      const wsId = state.workspace.stamp.workspaceId
      const current = app.media

      if (state.media.jobs !== previous.media.jobs) {
        const { jobs, index, source, queue, hideTopbarTasks } = state.media
        const { seenDone, markDoneNotified, consumeImportedRun, consumePendingImport } = current.notifications
        if (source === 'snapshot') {
          for (const [id, status] of jobs) {
            if (status.phase === 'done') seenDone.add(doneToastKey(id, status, wsId))
          }
        } else {
          for (const [id, status] of jobs) {
            const key = doneToastKey(id, status, wsId)
            if (status.phase === 'done' && !seenDone.has(key)) {
              seenDone.add(key)
              markDoneNotified(wsId, id, status.runId)
              const batch =
                status.batchId === undefined
                  ? queue?.batches.find(b =>
                      queue.items.some(i => i.batchId === b.id && i.materialId === id && i.state === 'succeeded'),
                    )
                  : queue?.batches.find(b => b.id === status.batchId)
              const isMultiItemBatch =
                batch !== undefined && (batch.source === 'batch' || batch.acceptedCount > 1)
              if (isMultiItemBatch || hideTopbarTasks) continue
              const title = index.byId.get(id)?.title ?? id
              const mergedFromImport = consumeImportedRun(wsId, id, status.runId) || consumePendingImport(wsId, id)
              toast(
                t(mergedFromImport ? 'preprocess.doneWithImportToast' : 'preprocess.doneToast', { title }),
                mergedFromImport ? 'success' : 'info',
                {
                  key: `done:${key}`,
                  action: {
                    label: t('preprocess.viewMaterial'),
                    run: () => {
                      if (!current.isCurrent()) return
                      current.focusTask(id)
                      dispatchLayout({ type: 'showActivity', activity: 'library' })
                    },
                  },
                },
              )
            }
          }
        }
      }

      if (state.media.queue !== previous.media.queue && state.media.queue !== null) {
        const prevQueue = previous.media.queue
        const curQueue = state.media.queue
        if (state.media.queueSource === 'snapshot' || prevQueue === null || prevQueue.workspaceId !== curQueue.workspaceId) {
          const snapSummary = summarizeQueue(curQueue)
          for (const b of snapSummary.batchSummaries) {
            if (b.remaining === 0) seenFinishedBatches.add(`${wsId}\u0000${b.batch.id}`)
          }
          return
        }
        const prevSummary = summarizeQueue(prevQueue)
        const curSummary = summarizeQueue(curQueue)
        const prevById = new Map(prevSummary.batchSummaries.map(b => [b.batch.id, b]))
        for (const b of curSummary.batchSummaries) {
          const batchKey = `${wsId}\u0000${b.batch.id}`
          if (b.remaining > 0 || seenFinishedBatches.has(batchKey)) continue
          const prevBatch = prevById.get(b.batch.id)
          if (prevBatch === undefined || prevBatch.remaining === 0) {
            seenFinishedBatches.add(batchKey)
            continue
          }
          seenFinishedBatches.add(batchKey)
          if (state.media.hideTopbarTasks) continue
          if (b.batch.source !== 'batch' && b.batch.acceptedCount <= 1) continue
          toast(
            t('batch.toastBatchFinished', {
              title: b.batch.title,
              succeeded: b.succeeded,
              failed: b.failed,
            }),
            b.failed > 0 ? 'warning' : 'success',
            {
              key: `batch-done:${batchKey}`,
              action: {
                label: t('batch.toastViewTasks'),
                run: () => {
                  if (!current.isCurrent()) return
                  current.openTasksPopover('titlebar')
                },
              },
            },
          )
        }
      }
    })
  }, [app, dispatchLayout, store, toast])

  const keys = useRef({ activeTab, saveTab })
  keys.current = { activeTab, saveTab }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) return
      const mod = event.ctrlKey || event.metaKey
      if (!mod) return
      const key = event.key.toLowerCase()
      if (key === 's' && !event.altKey) {
        if (event.defaultPrevented) return
        event.preventDefault()
        const tab = keys.current.activeTab
        if (tab !== null) void keys.current.saveTab(tab)
      } else if (key === 'f' && event.shiftKey && !event.altKey) {
        event.preventDefault()
        setShellViewRaw('workbench')
        dispatchLayout({ type: 'showActivity', activity: 'search' })
      } else if (isKey(event, 'b', 'KeyB') && event.altKey && !event.shiftKey) {
        event.preventDefault()
        dispatchLayout({ type: 'toggleAgent' })
      } else if (key === 'b' && event.shiftKey && !event.altKey) {
        event.preventDefault()
        dispatchLayout({ type: 'toggleSide' })
      } else if (event.key === '\\' && !event.shiftKey && !event.altKey) {
        event.preventDefault()
        dispatchLayout({ type: 'toggleSide' })
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [dispatchLayout, setShellViewRaw])

  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void client.request('settings/get', {}).then(
      view => {
        if (cancelled) return
        setVideoChatAutoSwitch(view.user.videoChat?.autoSwitch !== false)
        setAutoSaveMode(view.user.editor?.autoSave ?? '1s')
        setCompletionSettings(resolveCompletionSettings(view.effective.completion ?? view.user.completion))
        if (view.user.ui?.theme !== undefined && !touchedUserPrefsRef.current.has('theme')) {
          saveAppearance(view.user.ui.theme)
        }
        if (view.user.ui?.locale !== undefined && !touchedUserPrefsRef.current.has('locale')) {
          setLocale(view.user.ui.locale)
        }
        if (view.user.editor?.wideMode !== undefined && !touchedUserPrefsRef.current.has('wideMode')) {
          hydrateEditorWideMode(view.user.editor.wideMode)
        }
        if (view.user.editor?.viewMode !== undefined && !touchedUserPrefsRef.current.has('viewMode')) {
          hydrateEditorViewMode(view.user.editor.viewMode)
        }
        if (view.user.agent?.attachReader !== undefined && !touchedUserPrefsRef.current.has('attachReader')) {
          hydrateAttachReader(view.user.agent.attachReader)
        }
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [
    client,
    connection,
    hydrateAttachReader,
    hydrateEditorViewMode,
    hydrateEditorWideMode,
    setAutoSaveMode,
    setCompletionSettings,
    setVideoChatAutoSwitch,
    touchedUserPrefsRef,
  ])

  useEffect(() => {
    setActiveConversationId(null)
  }, [workspaceId, setActiveConversationId])

  useEffect(() => {
    if (connection !== 'open' || workspaceStamp === null) return
    const saveAllDirtySnapshots = () => {
      const stamp = docs.workspaceStamp
      if (stamp === null) return
      for (const dirtyPath of docs.dirtyPaths()) {
        if (presetIdOfTab(dirtyPath) !== undefined) continue
        if (fileKind(dirtyPath) !== 'markdown' && fileKind(dirtyPath) !== 'text') continue
        const entry = docs.get(dirtyPath)
        const text = docs.getText(dirtyPath)
        if (entry === undefined || text === undefined) continue
        void client.request('notes/draft/save', {
          ...stamp,
          windowId,
          path: dirtyPath,
          baseDigest: textHash(entry.text),
          text,
        }).catch(() => undefined)
      }
    }
    const interval = window.setInterval(saveAllDirtySnapshots, 30_000)
    const dirtyNotes = [...docs.dirtyPaths()].filter(
      p => presetIdOfTab(p) === undefined && (fileKind(p) === 'markdown' || fileKind(p) === 'text'),
    )
    const debounce = dirtyNotes.length > 0 ? window.setTimeout(saveAllDirtySnapshots, 5000) : undefined
    return () => {
      window.clearInterval(interval)
      if (debounce !== undefined) window.clearTimeout(debounce)
    }
  }, [client, connection, docs, documents, windowId, workspaceStamp])

  useEffect(() => {
    if (connection !== 'open' || workspaceStamp === null) return
    if (autoSaveMode === 'off') return
    if (autoSaveMode === 'blur') {
      const onBlur = () => {
        for (const p of docs.dirtyPaths()) {
          const entry = docs.get(p)
          if (
            presetIdOfTab(p) === undefined
            && (fileKind(p) === 'markdown' || fileKind(p) === 'text')
            && entry?.external === 'none'
            && !entry.saving
          ) {
            void saveTab(p, 'autosave')
          }
        }
      }
      window.addEventListener('blur', onBlur)
      return () => window.removeEventListener('blur', onBlur)
    }
    const delayMs = autoSaveMode === '3s' ? 3000 : 1000
    const dirtyNotes = [...docs.dirtyPaths()].filter(
      p => presetIdOfTab(p) === undefined && (fileKind(p) === 'markdown' || fileKind(p) === 'text'),
    )
    if (dirtyNotes.length === 0) return
    const timer = window.setTimeout(() => {
      for (const p of dirtyNotes) {
        const entry = docs.get(p)
        if (entry?.dirty === true && entry.external === 'none' && !entry.saving) {
          void saveTab(p, 'autosave')
        }
      }
    }, delayMs)
    return () => window.clearTimeout(timer)
  }, [autoSaveMode, connection, docs, documents, saveTab, workspaceStamp])
}
