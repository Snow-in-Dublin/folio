import type { Locale } from '../i18n/index.ts'
import type { Dispatch } from 'react'
import type { FileHistoryEntry, NoteJobSnapshot } from '@folio/protocol'
import type { Anchor, CompletionSettings } from '@folio/shared'
import type { GatewayClient } from '../gateway/client.ts'
import type { BackendState, ConnectionState, WorkspaceStamp } from '../gateway/types.ts'
import type { PluginHostSnapshot, WebPluginHost } from '../plugins/host.ts'
import type { Appearance } from '../state/appearance.ts'
import type { AppStore, IsolatedDraft, WatchStatus } from '../state/appStore.ts'
import type { DocumentStore } from '../state/documents.ts'
import type { EditorAction, EditorGroupsState } from '../state/editorGroups.ts'
import type { EditorViewMode } from '../state/editorPrefs.ts'
import type { LayoutAction, LayoutState } from '../state/layout.ts'
import type { MediaActions } from '../state/media.ts'
import type { ToastApi } from '../ui/Toast.tsx'
import type { PlannedDiscardItem } from '../workspace/switchWorkspace.ts'
import type { AppRuntime } from './appRuntime.ts'

export type NavigationIntent = 'user' | 'restore' | 'background' | 'anchor'

export function readOrCreateWindowId(): string {
  if (typeof window === 'undefined') return 'win-ssr'
  try {
    const existing = window.sessionStorage.getItem('folio:window-id')
    if (existing) return existing
    const next = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `win-${crypto.randomUUID()}`
      : `win-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    window.sessionStorage.setItem('folio:window-id', next)
    return next
  } catch {
    return `win-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  }
}

export interface OpenOptions {
  /** Editor group to open in (default: the focused one). */
  group?: number
  /** Move keyboard focus into the editor. */
  focus?: boolean
  /** One-based text position, shared by search hits and backlinks. */
  line?: number
  column?: number
}

export type { WatchStatus }

export interface AppContextValue {
  media: MediaActions
  runtime: AppRuntime
  app: AppStore
  client: GatewayClient
  connection: ConnectionState
  /** Stable hash identity of the open workspace folder. */
  workspaceId: string | null
  /** Folder name of the workspace, from the server's `hello`. */
  workspaceName: string | null
  /** Canonical path of the open folder. */
  workspacePath: string | null
  /** Server-owned trust of the open folder. */
  trust: 'trusted' | 'untrusted' | null
  /** Monotonic epoch per workspace open. */
  workspaceEpoch: number
  /** Per-connection numeric id. */
  connectionId: number
  /** Per-backend-host instance uuid. */
  backendInstanceId: string | null
  /** Combined workspace binding stamp for protected writes. */
  workspaceStamp: WorkspaceStamp | null
  watchStatus: WatchStatus
  backend: BackendState | null
  docs: DocumentStore
  editor: EditorGroupsState
  getEditor: () => EditorGroupsState
  dispatchEditor: Dispatch<EditorAction>
  layout: LayoutState
  dispatchLayout: Dispatch<LayoutAction>
  /** Tab of the focused editor group. */
  activeTab: string | null
  /** The workspace file the user is looking at (`null` for the settings page or nothing). */
  activeFile: string | null
  toast: ToastApi
  isolatedDrafts: readonly IsolatedDraft[]
  discardIsolatedDraft(id: string): void
  saveIsolatedDraftAs(id: string, targetPath: string, targetStamp: WorkspaceStamp): Promise<void>
  switchBackToDraftWorkspace(id: string): Promise<void>
  markPlannedDiscard(items: readonly PlannedDiscardItem[], sourceStamp: WorkspaceStamp, targetPath: string): void
  clearPlannedDiscard(sourceStamp: WorkspaceStamp): void
  confirmPlannedDiscard(sourceStamp: WorkspaceStamp): void
  openMaterialTask(materialId: string): void
  registerTreeRefresh(fn: (() => void) | null): void
  refreshWorkspace(): void
  openFile(path: string, options?: OpenOptions): void
  consumeFocus(path: string, entryId: number): OpenOptions | null
  openSettings(): void
  closeSettings(): void
  settingsOpen: boolean
  /** Closes a tab, asking first when it has unsaved edits. */
  closeTab(tab: string): Promise<void>
  /** Saves a tab. Returns true when nothing is left unsaved. */
  saveTab(tab: string, historyReason?: 'manual' | 'autosave' | 'ai' | 'restore'): Promise<boolean>
  /** Carries open tabs and documents over after a rename in the explorer. */
  renamePath(from: string, to: string): void
  /** Closes the tabs of a path (and everything below it) that was deleted. */
  removePath(path: string): void
  openAnchor(anchor: Anchor, label?: string): void
  flushWorkspaceState(): void
  /** Start page view state (`start` | `workbench`) and true unbound server status. */
  shellView: 'start' | 'workbench'
  setShellView(view: 'start' | 'workbench'): void
  unbound: boolean
  homeInfo: { backendInstanceId: string; revision: number; launchMode: string; reason?: string } | null
  openWorkspaceFromStart(absPath: string, pendingFile?: FileHistoryEntry): Promise<void>
  openFileInCurrent(path: string, options?: OpenOptions & { intent?: NavigationIntent }): void
  recordHistoryFileOpened(path: string, kind: 'markdown' | 'text' | 'video' | 'pdf' | 'epub', sourceVersion: string, extra?: { lastLine?: number; time?: number; duration?: number }): void
  revealTarget: { path: string; seq: number } | null
  revealFile(path: string): void
  clearReveal(seq: number): void
  recentFiles: readonly string[]
  explorerIntent: { kind: 'new-file' | 'open-folder'; seq: number } | null
  requestNewNote(): void
  requestOpenFolder(): void
  clearExplorerIntent(seq: number): void
  /** Persistent per-tab-window id (survives reloads, isolates window drafts). */
  windowId: string
  /** User setting: automatically switch conversation when opening a video (default true). */
  videoChatAutoSwitch: boolean
  setVideoChatAutoSwitch(on: boolean): void
  /** User setting: editor autosave strategy (`1s` | `3s` | `blur` | `off`). */
  autoSaveMode: '1s' | '3s' | 'blur' | 'off'
  setAutoSaveMode(mode: '1s' | '3s' | 'blur' | 'off'): void
  /** User setting: editor AI Tab completion preferences (default disabled). */
  completionSettings: CompletionSettings
  updateCompletionSettings(patch: Partial<CompletionSettings>): void
  /** User setting: editor content width (`wide` vs `standard`), synced to user settings. */
  editorWideMode: boolean
  setEditorWideMode(wide: boolean): void
  /** User setting: editor view mode (`edit` vs `preview`), synced to user settings. */
  editorViewMode: EditorViewMode
  setEditorViewMode(mode: EditorViewMode): void
  /** User setting: attach active reader context to Agent prompts, synced to user settings. */
  attachReader: boolean
  setAttachReader(on: boolean): void
  /** Updates interface language locally and persists it in user settings. */
  setAppLocale(next: Locale): void
  /** Updates appearance theme locally and persists it in user settings. */
  setAppTheme(next: Appearance): void
  /** Server-recovered active conversation id for the current workspace binding. */
  recoveredConversation: { stampKey: string; conversationId: string | null; authoritative: boolean } | null
  /** Persists the active conversation id (or clears it with null) in server workspace recovery state. */
  persistActiveConversationId(id: string | null): void
  /** Active conversation id tracked across AgentPanel / VideoConversationController. */
  activeConversationId: string | null
  setActiveConversationId(id: string | null): void
  /** Monotonic counter incremented on every explicit foreground file navigation. */
  navigationSeq: number
  lastNavigationIntentRef: { current: NavigationIntent }
  lastNavigationPathRef: { current: string | null }
  /** Cordis-backed web plugin host & reactive snapshot. */
  pluginHost: WebPluginHost
  pluginSnapshot: PluginHostSnapshot
  activePluginPanelKey: string | null
  setActivePluginPanelKey(key: string | null): void
  /** Global background AI note generation jobs (`notes/status` + `notes/jobUpdated`). */
  noteJobs: ReadonlyMap<string, NoteJobSnapshot>
  /** Navigation history across visited workspace files. */
  canGoBack: boolean
  canGoForward: boolean
  goBack(): void
  goForward(): void
  /** Part of the value so that switching the language re-renders everything that reads the context. */
  locale: Locale
}
