import { z } from 'zod'
import { READER_CONTEXT_URI, FOLIO_META_KEY } from './constants.ts'

/**
 * Reader position attached to every `session/prompt` as a hidden embedded
 * resource (architecture §3.2, §9.4):
 *
 *   { type: 'resource',
 *     resource: { uri: 'folio://context/reader', mimeType: 'text/markdown', text },
 *     annotations: { audience: ['assistant'] },
 *     _meta: { workbench: { hidden: true, reader } } }
 *
 * `text` is what the model reads (backends flatten it into the user message);
 * `_meta.folio.reader` carries the same data structured, for the client.
 * The UI and history replay drop blocks marked `hidden`.
 */
export const readerPositionSchema = z.object({
  /** Seconds, for video and audio. */
  t: z.number().nonnegative().optional(),
  /** 1-based page number, for PDF. */
  page: z.number().int().positive().optional(),
  /** EPUB CFI. */
  cfi: z.string().min(1).optional(),
})
export type ReaderPosition = z.infer<typeof readerPositionSchema>

export const readerContextSchema = z.object({
  /** Workspace-relative path of the open file. */
  file: z.string().min(1).optional(),
  /** What kind of file is in the active pane. */
  kind: z.enum(['note', 'video', 'pdf', 'epub']).optional(),
  materialId: z.string().min(1).optional(),
  title: z.string().optional(),
  position: readerPositionSchema.optional(),
  /** Selected text in the reader or editor. */
  selection: z.string().optional(),
  /**
   * The video the user was watching before the active file changed.
   * Absent when the active file is itself a video (that lives in `position`).
   */
  lastVideo: z
    .object({
      materialId: z.string().min(1),
      title: z.string().optional(),
      /** Seconds. */
      t: z.number().nonnegative().finite(),
    })
    .optional(),
})
export type ReaderContext = z.infer<typeof readerContextSchema>

// A type alias, not an interface: it must stay assignable to index-signature types such as ACP's `ContentBlock`.
export type ReaderContextBlock = {
  type: 'resource'
  resource: { uri: typeof READER_CONTEXT_URI; mimeType: string; text: string }
  annotations: { audience: ['assistant'] }
  _meta: { folio: { hidden: true; reader: ReaderContext } }
}

/** `mm:ss` or `h:mm:ss` (kept local: `protocol` must not depend on `shared`). */
function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Human-readable rendering for the model. Deterministic. */
export function renderReaderContextText(ctx: ReaderContext): string {
  const lines = ['Reader context (what the user currently has open):']
  const label = ctx.title ?? ctx.file
  if (label !== undefined) lines.push(`- Open: ${label}${ctx.kind === undefined ? '' : ` (${ctx.kind})`}`)
  if (ctx.file !== undefined && ctx.title !== undefined) lines.push(`- File: ${ctx.file}`)
  if (ctx.materialId !== undefined) lines.push(`- Material id: ${ctx.materialId}`)
  const pos = ctx.position
  if (pos?.t !== undefined) lines.push(`- Position: ${clock(pos.t)}`)
  if (pos?.page !== undefined) lines.push(`- Position: page ${pos.page}`)
  if (pos?.cfi !== undefined) lines.push(`- Position: ${pos.cfi}`)
  if (ctx.selection !== undefined && ctx.selection.length > 0) {
    lines.push('- Selection:', ...ctx.selection.split('\n').map(l => `  > ${l}`))
  }
  const recent = ctx.lastVideo
  if (recent !== undefined) lines.push(`- Recent video: ${recent.title ?? recent.materialId} ${clock(recent.t)}`)
  return lines.join('\n')
}

export function buildReaderContextBlock(input: ReaderContext): ReaderContextBlock {
  const reader = readerContextSchema.parse(input)
  return {
    type: 'resource',
    resource: { uri: READER_CONTEXT_URI, mimeType: 'text/markdown', text: renderReaderContextText(reader) },
    annotations: { audience: ['assistant'] },
    _meta: { [FOLIO_META_KEY]: { hidden: true, reader } },
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** True when `_meta.folio.hidden === true`, on the block or on its resource. */
export function isHiddenBlock(block: unknown): boolean {
  const b = asRecord(block)
  if (b === undefined) return false
  const blockHidden = asRecord(asRecord(b['_meta'])?.[FOLIO_META_KEY])?.['hidden'] === true
  const resourceHidden =
    asRecord(asRecord(asRecord(b['resource'])?.['_meta'])?.[FOLIO_META_KEY])?.['hidden'] === true
  return blockHidden || resourceHidden
}

/** True for the reader-position block. */
export function isReaderContextBlock(block: unknown): boolean {
  const b = asRecord(block)
  return b?.['type'] === 'resource' && asRecord(b['resource'])?.['uri'] === READER_CONTEXT_URI
}

/**
 * Parses a reader-position block. Returns `undefined` for any other block.
 * Falls back to an empty context when the structured data is missing (for example
 * after a backend replayed the history without `_meta`).
 */
export function parseReaderContextBlock(block: unknown): ReaderContext | undefined {
  if (!isReaderContextBlock(block)) return undefined
  const b = asRecord(block)
  const structured = asRecord(asRecord(b?.['_meta'])?.[FOLIO_META_KEY])?.['reader']
  const parsed = readerContextSchema.safeParse(structured)
  return parsed.success ? parsed.data : {}
}

/** Drops hidden blocks (reader position) before showing or replaying content. */
export function stripHiddenBlocks<T>(blocks: readonly T[]): T[] {
  return blocks.filter(b => !isHiddenBlock(b))
}
