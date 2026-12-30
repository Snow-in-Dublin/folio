declare module '*plugins/folio-handwriting/ink-engine.mjs' {
  export interface InkPoint {
    x: number
    y: number
    p?: number
    t?: number
    tx?: number
    ty?: number
  }

  export interface InkStroke {
    id?: string
    tool: 'pen' | 'highlighter'
    colorId?: string
    size: number
    points: InkPoint[]
    opacity?: number
    bbox?: readonly [number, number, number, number]
  }

  export interface PointerLike {
    pointerType?: string
    button?: number
    buttons?: number
    width?: number
    height?: number
    pressure?: number
    timeStamp?: number
    _localX?: number
    _localY?: number
  }

  export function clamp(val: number, min: number, max: number): number
  export function round2(val: number): number
  export function classifyPointerInput(
    event: PointerLike,
    inputMode: 'pen-only' | 'all',
    options?: { activePenCount?: number; activeTouchCount?: number },
  ): 'draw' | 'erase' | 'scroll' | 'ignore-palm' | 'reject-mouse' | 'ignore'
  export function computeSamplePressure(
    event: PointerLike,
    prevPoint: { x: number; y: number; p: number; t: number } | null,
  ): number
  export function computeStrokeBBox(points: readonly InkPoint[], size?: number): [number, number, number, number]
  export function strokeToSvgPath(stroke: InkStroke): string
  export function hitTestStroke(stroke: InkStroke, x: number, y: number, radius?: number): boolean
  export class StrokeHistory {
    undoStack: InkStroke[][]
    redoStack: InkStroke[][]
    strokes: InkStroke[]
    constructor(initialStrokes?: readonly InkStroke[])
    readonly canUndo: boolean
    readonly canRedo: boolean
    reset(strokes: readonly InkStroke[]): void
    commit(nextStrokes: InkStroke[]): void
    undo(): boolean
    redo(): boolean
  }
}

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

  export const INK_FORMAT_VERSION: number
  export const OVERLAY_FORMAT_VERSION: number
  export const DEFAULT_BLOCK_WIDTH: number
  export const DEFAULT_BLOCK_HEIGHT: number

  export interface OverlaySourceAnchor {
    from: number
    to: number
    exact: string
    prefix: string
    suffix: string
    headingPath?: string[]
  }

  export interface OverlayOrphanMeta {
    deletedFrom: number
    deletedTo: number
    excludedRanges: Array<{ from: number; to: number }>
    remainingCount: number
  }

  export type OverlayAnchor =
    | { kind: 'legacy-page'; refWidth: number }
    | { kind: 'page' }
    | { kind: 'block'; blockType: string; orphaned?: boolean; orphanMeta?: OverlayOrphanMeta; source: OverlaySourceAnchor }
    | {
        kind: 'margin'
        side: 'left' | 'right'
        edge: 'content' | 'block'
        blockType: string
        orphaned?: boolean
        orphanMeta?: OverlayOrphanMeta
        source: OverlaySourceAnchor
      }

  export interface OverlayGroup {
    id: string
    anchor: OverlayAnchor
    referenceBounds?: { x: number; y: number; width: number; height: number }
    fallbackOrigin?: { x: number; y: number }
    transform?: 'translate' | 'content-scale' | 'page'
    strokes: InkBlockStroke[]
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
    strokes?: InkBlockStroke[]
    groups?: OverlayGroup[]
  }

  export interface DecodedOverlayDoc {
    v: number
    docPath: string
    refWidth: number
    strokes: InkBlockStroke[]
    groups: OverlayGroup[]
  }

  export type DecodeResult<T> =
    | { ok: true; doc: T }
    | { ok: false; reason: 'not_folio_ink' | 'corrupt_json' | 'unsupported_version' | 'invalid_kind' | 'invalid_strokes'; version?: unknown; kind?: unknown }

  export function encodeInkBlockSvg(doc: InkBlockDoc): string
  export function decodeInkBlockSvg(svgText: string): Required<InkBlockDoc> | null
  export function decodeInkBlockSvgResult(svgText: string): DecodeResult<Required<InkBlockDoc>>
  export function encodeOverlayJson(doc: OverlayDoc): string
  export function decodeOverlayJson(rawText: string): DecodedOverlayDoc | null
  export function decodeOverlayJsonResult(rawText: string): DecodeResult<DecodedOverlayDoc>
  export function overlayPathForNote(docPath: string): string
  export function legacyOverlayPathForNote(docPath: string): string
  export function conflictCopyPath(relPath: string, now?: number): string
  export function v1BackupPath(relPath: string): string
  export function createInkBlockPaths(
    docPath: string,
    now?: number,
  ): { fileName: string; mdRel: string; workspacePath: string }
  export function resolveNoteRelativePath(docPath: string, rawUrl: string): string | null
  export function isInkBlockImage(alt: string, rawUrl: string): boolean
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
    peek(docPath: string): OverlayRecord | null
    isWriting(docPath: string): boolean
    canEdit(docPath: string): boolean
    getOrCreate(docPath: string): OverlayRecord
    retain(docPath: string): OverlayRecord
    release(docPath: string): void
    resetForWorkspace(): void
    clearUnsavedAnchorEdits(docPath: string): void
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
        | { status: 'matched'; block: { blockType: string; from: number; to: number; exact: string; prefix: string; suffix: string; headingPath?: readonly string[] } }
        | { status: 'ambiguous'; candidates: readonly unknown[] }
        | { status: 'deleted' },
    ): Promise<boolean>
    subscribe(docPath: string, fn: (rec: OverlayRecord) => void): () => void
    ensureLoaded(docPath: string, options?: { force?: boolean }): Promise<OverlayRecord>
    retryLoad(docPath: string): Promise<OverlayRecord | null>
    reloadFromDisk(docPath: string): Promise<OverlayRecord | null>
    markDirty(docPath: string, refWidth?: number): boolean
    flush(docPath: string): Promise<boolean>
    flushAll(targetDocPath?: string): Promise<boolean>
    setWriting(docPath: string, writing: boolean): void
    toggleWriting(docPath: string): boolean
    toggleVisibility(docPath: string): boolean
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
    peek(workspacePath: string, workspaceKey?: string | null): InlineRecord | null
    canEdit(rec: InlineRecord | null | undefined): boolean
    retain(workspacePath: string, docPath?: string): InlineRecord
    release(rec: InlineRecord): void
    resetForWorkspace(): void
    subscribe(rec: InlineRecord, fn: (rec: InlineRecord) => void): () => void
    ensureLoaded(rec: InlineRecord, options?: { force?: boolean }): Promise<InlineRecord>
    retryLoad(rec: InlineRecord): Promise<InlineRecord>
    reloadFromDisk(rec: InlineRecord): Promise<InlineRecord>
    markDirty(rec: InlineRecord): boolean
    flushRecord(rec: InlineRecord): Promise<{ ok: boolean; saved: boolean }>
    flushAll(docPath?: string): Promise<{ ok: boolean; anyWritten: boolean }>
  }
}

declare module '*plugins/folio-handwriting/overlay-anchors.mjs' {
  export interface AnchorPoint {
    x: number
    y: number
    p?: number
    tx?: number
    ty?: number
  }
  export interface AnchorStroke {
    id?: string
    tool: 'pen' | 'highlighter'
    colorId?: string
    size: number
    points: AnchorPoint[]
    opacity?: number
    bbox?: readonly [number, number, number, number]
  }
  export interface AnchorGroup {
    id: string
    anchor: {
      kind: 'legacy-page' | 'page' | 'block' | 'margin'
      refWidth?: number
      side?: 'left' | 'right'
      edge?: 'content' | 'block'
      blockType?: string
      orphaned?: boolean
      orphanMeta?: {
        deletedFrom: number
        deletedTo: number
        excludedRanges: Array<{ from: number; to: number }>
        remainingCount: number
      }
      source?: {
        from: number
        to: number
        exact: string
        prefix: string
        suffix: string
        headingPath?: readonly string[]
      }
    }
    referenceBounds?: { x: number; y: number; width: number; height: number }
    fallbackOrigin?: { x: number; y: number }
    transform?: 'translate' | 'content-scale' | 'page'
    strokes: AnchorStroke[]
  }
  export interface LiveAnchorTrackState {
    from: number
    to: number
    deletedInSession: boolean
    deletedRange?: { from: number; to: number } | null
    excludedSiblings?: Array<{ from: number; to: number }>
    restoredRange?: { from: number; to: number } | null
    resolvedBlock?: unknown
  }
  export interface GroupProjection {
    visible: boolean
    status: 'resolved' | 'not_rendered' | 'ambiguous' | 'deleted'
    tx: number
    ty: number
    sx: number
    sy: number
    alpha: number
    resolvedBlock: { blockType: string; from: number; to: number; exact: string; prefix: string; suffix: string } | null
    candidates: readonly unknown[]
    originViewportX: number | null
    originViewportY: number | null
  }
  export class GroupHistory {
    groups: AnchorGroup[]
    strokes: AnchorStroke[]
    readonly canUndo: boolean
    readonly canRedo: boolean
    constructor(initialGroups?: readonly AnchorGroup[])
    resetGroups(groups: readonly AnchorGroup[]): void
    commitGroups(nextGroups: readonly AnchorGroup[]): void
    undo(): boolean
    redo(): boolean
  }
  export function computeGroupProjection(
    group: AnchorGroup,
    resolved: Record<string, unknown> | null,
    contentBox: { left: number; top: number; width: number; height: number },
    hostRect: { left: number; top: number; width: number; height: number },
    panX?: number,
  ): GroupProjection
  export function unprojectPoint(proj: GroupProjection, canvasX: number, canvasY: number): { x: number; y: number }
  export function selectTargetGroupForStroke(args: {
    viewportPoints: readonly AnchorPoint[]
    strokeSize: number
    visibleBlocks: readonly Record<string, unknown>[]
    existingGroups: readonly AnchorGroup[]
    getProjection: (group: AnchorGroup) => GroupProjection
    contentBox: { left: number; top: number; width: number; height: number }
    hostRect: { left: number; top: number; width: number; height: number }
    panX?: number
  }): { kind: 'existing' | 'new'; group: AnchorGroup; proj: GroupProjection }
  export function convertViewportStrokeToGroupLocal(
    viewportStroke: { id: string; tool: 'pen' | 'highlighter'; colorId: string; size: number; points: AnchorPoint[] },
    proj: GroupProjection,
    hostRect: { left: number; top: number; width: number; height: number },
  ): AnchorStroke
  export function applyDocumentChangeToLiveAnchors(
    groups: readonly AnchorGroup[],
    liveStateMap: Map<string, LiveAnchorTrackState>,
    change: Record<string, unknown>,
    currentBlocks?: ReadonlyArray<{
      blockType: string
      from: number
      to: number
      exact: string
      prefix: string
      suffix: string
      headingPath?: readonly string[]
    }>,
  ): boolean
  export function computeHorizontalOverflow(
    groups: readonly AnchorGroup[],
    getUnpannedProjection: (group: AnchorGroup) => GroupProjection,
    hostWidth: number,
  ): { hasOverflow: boolean; rightOverflowPx: number; leftOverflowPx: number }
  export function computeMaxInkBottomDocY(
    groups: readonly AnchorGroup[],
    getUnpannedProjection: ((group: AnchorGroup) => GroupProjection | null) | null,
    contentBox: { left: number; top: number; width: number; height: number },
    hostRect: { left: number; top: number; width: number; height: number },
  ): number
  export function computeFreeformExtraBottom(args: {
    writing: boolean
    visible: boolean
    viewportHeight: number
    docTopOffset: number
    naturalContentBottom: number
    baseBottomPadding: number
    maxInkBottomDocY: number
    desiredScrollTop: number
    currentExtraBottom: number
    expandRequested?: boolean
    inkTriggered?: boolean
  }): number
}
