declare module '*plugins/folio-handwriting/svg-codec.mjs' {
  export interface InkBlockStroke {
    id?: string
    tool: 'pen' | 'highlighter'
    colorId?: string
    size: number
    points: Array<{ x: number; y: number; p?: number; t?: number; tx?: number; ty?: number }>
    opacity?: number
    bbox?: readonly [number, number, number, number]
  }

  export interface InkBlockDoc {
    v?: number
    width?: number
    height?: number
    paper?: 'dot' | 'grid' | 'ruled' | 'blank'
    strokes: InkBlockStroke[]
  }

  export interface OverlayDoc {
    v?: number
    docPath: string
    refWidth: number
    strokes: InkBlockStroke[]
  }

  export function encodeInkBlockSvg(doc: InkBlockDoc): string
  export function encodeOverlayJson(doc: OverlayDoc): string
  export function overlayPathForNote(docPath: string): string
  export function v1BackupPath(relPath: string): string
}

declare module '*plugins/folio-handwriting/overlay-layer.mjs' {
  export interface OverlayStroke {
    id?: string
    tool: 'pen' | 'highlighter'
    colorId?: string
    size: number
    points: Array<{ x: number; y: number; p?: number; t?: number; tx?: number; ty?: number }>
    opacity?: number
    bbox?: readonly [number, number, number, number]
  }

  export interface OverlayHistory {
    strokes: OverlayStroke[]
    groups: Array<Record<string, unknown>>
    readonly canUndo: boolean
    readonly canRedo: boolean
    reset(strokes: readonly OverlayStroke[]): void
    resetGroups(groups: readonly Record<string, unknown>[]): void
    commit(nextStrokes: OverlayStroke[]): void
    commitGroups(nextGroups: readonly Record<string, unknown>[]): void
    undo(): boolean
    redo(): boolean
  }

  export interface OverlayRecord {
    docPath: string
    workspaceKey: string | null
    overlayPath: string
    canonicalPath: string
    legacyPath: string
    migratedFromLegacyPath: string | null
    history: OverlayHistory
    refWidth: number
    refWidthLocked: boolean
    sidecarExists: boolean
    mtimeMs: number | null
    status: 'idle' | 'loading' | 'ready' | 'error' | 'conflict'
    errorCode: string | null
    errorMessage: string | null
    saveError: string | null
    conflictCopyPath: string | null
    visible: boolean
    writing: boolean
    loaded: boolean
    dirty: boolean
    anchorDirty: boolean
    liveAnchors: Map<
      string,
      {
        from: number
        to: number
        deletedInSession: boolean
        deletedRange?: { from: number; to: number } | null
        excludedSiblings?: Array<{ from: number; to: number }>
        restoredRange?: { from: number; to: number } | null
        resolvedBlock?: unknown
      }
    >
    refCount: number
  }

  export interface OverlayStoreCtx {
    workspaceKey?: () => string | null
    notify: (msg: string, tone?: string) => void
  }

  export interface OverlayInkIo {
    readText: (
      relPath: string,
      wsKey?: string | null,
      options?: { withMeta?: boolean },
    ) => Promise<{ exists: boolean; content: string | null; mtimeMs?: number | null; size?: number }>
    writeText: (
      relPath: string,
      content: string,
      wsKey?: string | null,
      options?: { withMeta?: boolean; expectedMtimeMs?: number; createExclusive?: boolean },
    ) => Promise<{ ok: boolean; path?: string; skipped?: boolean; mtimeMs?: number; size?: number }>
    deleteFile: (
      relPath: string,
      wsKey?: string | null,
      options?: { expectedMtimeMs?: number },
    ) => Promise<{ deleted: boolean; skipped?: boolean }>
  }

  export class OverlayDocStore {
    docs: Map<string, OverlayRecord>
    constructor(ctx: OverlayStoreCtx, inkIo: OverlayInkIo)
    canEdit(docPath: string): boolean
    retain(docPath: string): OverlayRecord
    release(docPath: string): void
    ensureLoaded(docPath: string, options?: { force?: boolean }): Promise<OverlayRecord>
    syncAnchorsOnDocumentSave(
      docPath: string,
      savedText: string,
      getBlocks: () => ReadonlyArray<{
        blockType: string
        from: number
        to: number
        exact: string
        prefix: string
        suffix: string
        headingPath?: readonly string[]
      }>,
      resolveAnchor?: (
        anchor: Record<string, unknown>,
        options?: Record<string, unknown>,
      ) =>
        | {
            status: 'matched'
            block: {
              blockType: string
              from: number
              to: number
              exact: string
              prefix: string
              suffix: string
              headingPath?: readonly string[]
            }
          }
        | { status: 'ambiguous'; candidates: readonly unknown[] }
        | { status: 'deleted' },
    ): Promise<boolean>
    markDirty(docPath: string, refWidth?: number): boolean
    flush(docPath: string): Promise<boolean>
    flushAll(targetDocPath?: string): Promise<boolean>
  }
}

declare module '*plugins/folio-handwriting/inline-block.mjs' {
  export interface InlineStroke {
    id?: string
    tool: 'pen' | 'highlighter'
    colorId?: string
    size: number
    points: Array<{ x: number; y: number; p?: number; t?: number; tx?: number; ty?: number }>
    opacity?: number
    bbox?: readonly [number, number, number, number]
  }

  export interface InlineHistory {
    strokes: InlineStroke[]
    readonly canUndo: boolean
    readonly canRedo: boolean
    reset(strokes: readonly InlineStroke[]): void
    commit(nextStrokes: InlineStroke[]): void
    undo(): boolean
    redo(): boolean
  }

  export interface InlineStoreCtx {
    workspaceKey?: () => string | null
    notify: (msg: string, tone?: string) => void
  }

  export interface InlineInkIo {
    readText: (
      relPath: string,
      wsKey?: string | null,
      options?: { withMeta?: boolean },
    ) => Promise<{ exists: boolean; content: string | null; mtimeMs?: number | null; size?: number }>
    writeText: (
      relPath: string,
      content: string,
      wsKey?: string | null,
      options?: { withMeta?: boolean; expectedMtimeMs?: number; createExclusive?: boolean },
    ) => Promise<{ ok: boolean; path?: string; skipped?: boolean; mtimeMs?: number; size?: number }>
    deleteFile: (
      relPath: string,
      wsKey?: string | null,
      options?: { expectedMtimeMs?: number },
    ) => Promise<{ deleted: boolean; skipped?: boolean }>
  }

  export interface InlineRecord {
    key: string
    workspaceKey: string | null
    workspacePath: string
    docPaths: Set<string>
    history: InlineHistory
    logicalWidth: number
    logicalHeight: number
    paper: 'dot' | 'grid' | 'ruled' | 'blank'
    mtimeMs: number | null
    status: 'idle' | 'loading' | 'ready' | 'not_folio_ink' | 'error' | 'conflict'
    errorCode: string | null
    errorMessage: string | null
    saveError: string | null
    conflictCopyPath: string | null
    dirty: boolean
    saving: boolean
    wroteSinceMount: boolean
    refCount: number
  }

  export class InlineDocStore {
    docs: Map<string, InlineRecord>
    constructor(ctx: InlineStoreCtx, inkIo: InlineInkIo)
    retain(workspacePath: string, docPath?: string): InlineRecord
    release(rec: InlineRecord): void
    ensureLoaded(rec: InlineRecord, options?: { force?: boolean }): Promise<InlineRecord>
    markDirty(rec: InlineRecord): boolean
    flushRecord(rec: InlineRecord): Promise<{ ok: boolean; saved: boolean }>
    flushAll(docPath?: string): Promise<{ ok: boolean; anyWritten: boolean }>
  }
}
