import type { PluginManifest, PluginPermission } from './index.ts'

export interface PluginSlashCommandSpec {
  readonly id: string
  readonly label: string
  readonly hint: string
  readonly keywords?: readonly string[]
  readonly insert?: string
  readonly caretOffset?: number
  readonly run?: () => void | Promise<void>
}

export interface PluginSelectionActionSpec {
  readonly id: string
  readonly label: string
  readonly run: (selectedText: string) => void | Promise<void>
}

export interface PluginSourceRange {
  readonly from: number
  readonly to: number
}

export interface PluginDocumentRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export interface PluginDocumentBlock {
  readonly blockType: string
  readonly from: number
  readonly to: number
  readonly exact: string
  readonly prefix: string
  readonly suffix: string
  readonly headingPath?: readonly string[]
}

export interface PluginOrphanMeta {
  readonly deletedFrom: number
  readonly deletedTo: number
  readonly excludedRanges: readonly PluginSourceRange[]
  readonly remainingCount: number
}

export interface PluginDocumentAnchor {
  readonly blockType: string
  readonly orphaned?: boolean
  readonly orphanMeta?: PluginOrphanMeta
  readonly source: {
    readonly from: number
    readonly to: number
    readonly exact: string
    readonly prefix: string
    readonly suffix: string
    readonly headingPath?: readonly string[]
  }
}

export interface PluginAnchorResolveOptions {
  readonly liveRange?: PluginSourceRange | null
  readonly deletedInSession?: boolean
  readonly deletedRange?: PluginSourceRange | null
  readonly restoredRange?: PluginSourceRange | null
  readonly excludedRanges?: readonly PluginSourceRange[] | null
}

export type PluginResolvedAnchor =
  | {
      readonly status: 'resolved'
      readonly block: PluginDocumentBlock
      readonly rect: PluginDocumentRect
      readonly contentRect: PluginDocumentRect
      readonly sourceMode?: boolean
    }
  | {
      readonly status: 'not_rendered'
      readonly block: PluginDocumentBlock
    }
  | {
      readonly status: 'ambiguous'
      readonly candidates: readonly PluginDocumentBlock[]
    }
  | {
      readonly status: 'deleted'
    }

export interface PluginDocumentHit {
  readonly block: PluginDocumentBlock
  readonly rect: PluginDocumentRect
  readonly contentRect: PluginDocumentRect
}

export interface PluginDocumentChange {
  readonly docPath: string
  readonly isExternal: boolean
  readonly isUndo: boolean
  readonly isRedo: boolean
  readonly mapPos: (pos: number, assoc?: number) => number
  readonly changes: readonly {
    readonly fromA: number
    readonly toA: number
    readonly fromB: number
    readonly toB: number
  }[]
  readonly docLength: number
  readonly getSlice: (from: number, to: number) => string
}

export interface PluginEditorAnchorService {
  getBlocks(): readonly PluginDocumentBlock[]
  getVisibleBlocks(): readonly PluginDocumentHit[]
  hitTest(point: { readonly x: number; readonly y: number }): PluginDocumentHit | null
  capture(range: PluginSourceRange, preferredBlockType?: string): PluginDocumentAnchor | null
  resolve(
    anchor: PluginDocumentAnchor,
    options?: PluginAnchorResolveOptions,
  ): PluginResolvedAnchor
  getRects(range: PluginSourceRange): readonly PluginDocumentRect[]
  getBlockAt(position: number): PluginDocumentBlock | null
  onLayoutChange(listener: () => void): () => void
  onDocumentChange(listener: (change: PluginDocumentChange) => void): () => void
}

export interface PluginEditorOverlayContext {
  readonly docPath: string
  readonly mode: 'edit' | 'preview'
  readonly scrollEl: HTMLElement
  readonly contentEl: HTMLElement
  readonly wideMode: boolean
  readonly onLayoutChange: (listener: () => void) => () => void
  readonly anchors?: PluginEditorAnchorService
}

export interface PluginEditorOverlaySpec {
  readonly modes?: readonly ('edit' | 'preview')[]
  readonly mount: (container: HTMLElement, ctx: PluginEditorOverlayContext) => void | (() => void)
}

export interface PluginEditorImageWidgetInfo {
  readonly alt: string
  readonly rawUrl: string
  readonly safeUrl: string
  readonly docPath?: string
}

export interface PluginEditorImageWidgetSpec {
  readonly match: (info: PluginEditorImageWidgetInfo) => boolean
  readonly mount: (
    container: HTMLElement,
    info: PluginEditorImageWidgetInfo & { readonly openSource: () => void },
  ) => void | (() => void)
}

export interface PluginEditorInsertTarget {
  readonly targetPath: string
}

export interface PluginEditorInsertResult {
  readonly ok: boolean
  readonly status: 'inserted' | 'queued' | 'stale_scope' | 'closed' | 'version_changed' | 'unavailable'
}

export interface PluginSaveParticipant {
  readonly flush: (reason: 'workspace-switch' | 'doc-close' | 'plugin-unload', docPath?: string) => Promise<boolean> | boolean
}

export type PluginSavedAnchorMatch =
  | { readonly status: 'matched'; readonly block: PluginDocumentBlock }
  | { readonly status: 'ambiguous'; readonly candidates: readonly PluginDocumentBlock[] }
  | { readonly status: 'deleted' }

export interface PluginDocumentSavedEvent {
  readonly docPath: string
  readonly text: string
  readonly mtimeMs: number
  readonly reason: 'manual' | 'autosave' | 'ai' | 'restore'
  readonly getBlocks: () => readonly PluginDocumentBlock[]
  readonly resolveAnchor: (
    anchor: PluginDocumentAnchor,
    options?: PluginAnchorResolveOptions,
  ) => PluginSavedAnchorMatch
}

export interface WebPluginEditorApi {
  /** Shared host CodeMirror 6 constructors (avoids duplicate `@codemirror/state` instanceof errors). */
  readonly cm: Readonly<Record<string, unknown>>
  registerExtension(extension: unknown): () => void
  registerSlashCommand(item: PluginSlashCommandSpec): () => void
  registerSelectionAction(action: PluginSelectionActionSpec): () => void
  registerOverlay?(overlayId: string, spec: PluginEditorOverlaySpec): () => void
  registerImageWidget?(widgetId: string, spec: PluginEditorImageWidgetSpec): () => void
  captureInsertTarget?(targetPath?: string): PluginEditorInsertTarget | null
  applyFrozenInsert?(
    target: PluginEditorInsertTarget,
    text: string,
    options?: { readonly allowQueue?: boolean },
  ): PluginEditorInsertResult
  insertText(text: string, options?: { readonly targetPath?: string }): boolean
}

export interface PluginPlayerSideTabMountContext {
  readonly materialId: string | undefined
  readonly currentTime: () => number
  readonly seek: (seconds: number) => void
}

export interface PluginPlayerCueActionSpec {
  readonly id: string
  readonly label: string
  readonly run: (cue: { readonly start: number; readonly end: number; readonly text: string; readonly materialId?: string }) => void | Promise<void>
}

export type PluginExcerptFormatter = (input: {
  readonly text: string
  readonly start: number
  readonly end?: number
  readonly materialId?: string
  readonly defaultMarkdown: string
}) => string | null | undefined

export interface WebPluginPlayerApi {
  registerSideTab(
    tabId: string,
    options: { readonly title: string; readonly mount: (container: HTMLElement, ctx: PluginPlayerSideTabMountContext) => void | (() => void) },
  ): () => void
  registerCueAction(action: PluginPlayerCueActionSpec): () => void
  registerExcerptFormatter(formatter: PluginExcerptFormatter): () => void
}

export interface PluginReaderSelectionActionSpec {
  readonly id: string
  readonly label: string
  readonly kinds?: readonly ('pdf' | 'epub')[]
  readonly run: (
    quote: string,
    info: { readonly kind: 'pdf' | 'epub'; readonly path: string; readonly page?: number; readonly cfi?: string },
  ) => void | Promise<void>
}

export interface WebPluginReaderApi {
  registerSelectionAction(action: PluginReaderSelectionActionSpec): () => void
}

export interface WebPluginContext {
  readonly pluginId: string
  readonly manifest: PluginManifest
  readonly permissions: ReadonlySet<PluginPermission>
  readonly activeFile: () => string | null
  readonly activeFileText: () => string | null
  readonly workspaceKey?: () => string | null
  onActiveFileChange?(listener: (path: string | null) => void): () => void
  onWorkspaceChange?(listener: (workspaceKey: string | null) => void): () => void
  onDocumentSaved?(listener: (event: PluginDocumentSavedEvent) => void | Promise<void>): () => void
  registerSaveParticipant?(participant: PluginSaveParticipant): () => void
  setEditorActionState?(
    actionId: string,
    state: {
      readonly active?: boolean
      readonly title?: string
      readonly docPath?: string
      readonly resetDocs?: boolean
    },
  ): void
  notify(message: string, tone?: 'info' | 'success' | 'warning' | 'error'): void
  openFile(relativePath: string, options?: { line?: number }): void
  openTab?(tabId: string): void
  runServerCommand(commandId: string, args?: unknown): Promise<unknown>
  downloadTextFile(filename: string, content: string, mime?: string): void
  readonly storage?: {
    get<T = unknown>(key: string): Promise<T | undefined>
    set(key: string, value: unknown): Promise<void>
  }
  readonly editor?: WebPluginEditorApi
  readonly player?: WebPluginPlayerApi
  readonly reader?: WebPluginReaderApi
  registerCommand(commandId: string, handler: (args?: unknown) => void | Promise<void>): () => void
  registerPanel(panelId: string, mount: (container: HTMLElement) => void | (() => void)): () => void
  registerTab?(
    tabId: string,
    options: { title: string; icon?: string; mount: (container: HTMLElement) => void | (() => void) },
  ): () => void
  registerStatusBar(
    itemId: string,
    initial: { text: string; title?: string; onClick?: () => void },
  ): {
    update(next: { text: string; title?: string; onClick?: () => void }): void
    dispose(): void
  }
  onDispose(cleanup: () => void | Promise<void>): void
}

export interface WebPluginModule {
  activate(ctx: WebPluginContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}
