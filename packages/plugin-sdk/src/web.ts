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

export interface WebPluginEditorApi {
  /** Shared host CodeMirror 6 constructors (avoids duplicate `@codemirror/state` instanceof errors). */
  readonly cm: Readonly<Record<string, unknown>>
  registerExtension(extension: unknown): () => void
  registerSlashCommand(item: PluginSlashCommandSpec): () => void
  registerSelectionAction(action: PluginSelectionActionSpec): () => void
  insertText(text: string): boolean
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
