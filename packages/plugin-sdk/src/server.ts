import type { PluginManifest, PluginPermission } from './index.ts'

export interface WorkspaceEntrySummary {
  readonly path: string
  readonly type: 'file' | 'dir'
  readonly size: number
}

export interface MaterialSummary {
  readonly id: string
  readonly path: string
  readonly title: string
  readonly kind: string
}

export interface PluginStorageApi {
  get<T = unknown>(key: string): Promise<T | undefined>
  set(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  keys(): Promise<string[]>
}

export interface PluginWorkspaceTextFile {
  readonly content: string
  readonly size: number
  readonly mtimeMs: number
}

export interface PluginWorkspaceWriteResult {
  readonly size: number
  readonly mtimeMs: number
}

export interface PluginWorkspaceReadApi {
  readonly rootName: string | null
  listFiles(options?: { ext?: readonly string[]; maxEntries?: number }): Promise<WorkspaceEntrySummary[]>
  readText(relativePath: string, options?: { readonly maxBytes?: number }): Promise<string>
  readTextWithMeta?(relativePath: string, options?: { readonly maxBytes?: number }): Promise<PluginWorkspaceTextFile>
}

export interface PluginWorkspaceWriteApi {
  writeText(relativePath: string, content: string): Promise<void>
  writeTextWithMeta?(
    relativePath: string,
    content: string,
    options?: { readonly expectedMtimeMs?: number; readonly createExclusive?: boolean },
  ): Promise<PluginWorkspaceWriteResult>
  deleteFile?(relativePath: string, options?: { readonly expectedMtimeMs?: number }): Promise<boolean>
}

export interface PluginMaterialsReadApi {
  list(): Promise<MaterialSummary[]>
  readTranscript(materialId: string): Promise<{ segments: readonly { start: number; end: number; text: string }[] } | null>
}

export interface PluginNotesReadApi {
  listDocs(): Promise<readonly { docId: string; path: string; title: string }[]>
  getBacklinks(materialId: string): Promise<readonly { notePath: string; line: number; text: string }[]>
}

export type PluginCommandHandler = (
  args: unknown,
  ctx: ServerPluginContext,
) => Promise<unknown> | unknown

export interface PluginMcpToolSpec {
  /** Local tool name (automatically namespaced as `plugin_<pluginId>_<name>`). */
  readonly name: string
  readonly description: string
  /** Optional JSON-schema-like object describing string/number/boolean properties. */
  readonly properties?: Readonly<Record<string, { readonly type: 'string' | 'number' | 'boolean'; readonly description?: string; readonly optional?: boolean }>>
  readonly riskLevel?: 'read' | 'write'
  readonly handler: (args: Record<string, unknown>, ctx: ServerPluginContext) => Promise<string> | string
}

export interface PluginWidgetTemplateSpec {
  readonly id: string
  readonly title: string
  readonly hint: string
}

export interface ServerPluginContext {
  readonly pluginId: string
  readonly manifest: PluginManifest
  readonly permissions: ReadonlySet<PluginPermission>
  readonly log: (message: string) => void
  onDispose(cleanup: () => void | Promise<void>): void
  setInterval(fn: () => void, ms: number): () => void
  setTimeout(fn: () => void, ms: number): () => void
  onWorkspaceChange(handler: (info: { workspaceName: string | null; trusted: boolean }) => void): () => void
  registerCommand(commandId: string, handler: PluginCommandHandler): () => void
  registerMcpTool?(spec: PluginMcpToolSpec): () => void
  registerWidgetTemplate?(spec: PluginWidgetTemplateSpec): () => void
  readonly workspaceRead?: PluginWorkspaceReadApi
  readonly workspaceWrite?: PluginWorkspaceWriteApi
  readonly materialsRead?: PluginMaterialsReadApi
  readonly notesRead?: PluginNotesReadApi
  readonly storage?: PluginStorageApi
}

export interface ServerPluginModule {
  activate(ctx: ServerPluginContext): void | Promise<void>
  deactivate?(): void | Promise<void>
}
