import { COMPLETION_CUSTOM_TOKENS_MAX, COMPLETION_CUSTOM_TOKENS_MIN, formatTimestamp } from '@folio/shared'
import type { CompletionLength, CompletionScope } from '@folio/shared'
import type { FileCandidateKind } from '@folio/protocol'
import type { GatewayClient } from '../gateway/client.ts'
import type { WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { extractHeadings } from './markdownExport.ts'

export interface CompletionSourceTag {
  readonly id: string
  readonly kind: 'note' | 'video' | 'book' | 'linked' | 'workspace'
  readonly label: string
}

export interface CompletionExtraFile {
  readonly path: string
  readonly kind: FileCandidateKind
  readonly materialId?: string
}

export interface ActiveStudyContext {
  readonly video?: {
    readonly materialId: string
    readonly title: string
    readonly timeSec: number
  }
  readonly book?: {
    readonly path: string
    readonly title: string
    readonly page?: number
    readonly section?: string
  }
}

export interface CompletionContextInput {
  readonly scope: CompletionScope
  readonly docPath: string
  readonly docText: string
  readonly prefix: string
  readonly study: ActiveStudyContext
  readonly excludedSourceIds: ReadonlySet<string>
  readonly extraFiles?: readonly CompletionExtraFile[]
  readonly getOpenDocText?: (path: string) => string | undefined
  readonly client?: GatewayClient
  readonly stamp?: WorkspaceStamp | null
}

export interface AssembledCompletionContext {
  readonly pack?: string
  readonly candidates?: Array<{ source?: string; text: string }>
}

const MAX_PACK_CHARS = 6000
const TRANSCRIPT_WINDOW_SEC = 90

export function maxTokensForLength(length: CompletionLength, customMaxTokens?: number): number {
  if (length === 'custom') {
    if (typeof customMaxTokens === 'number' && Number.isFinite(customMaxTokens)) {
      return Math.max(COMPLETION_CUSTOM_TOKENS_MIN, Math.min(COMPLETION_CUSTOM_TOKENS_MAX, Math.round(customMaxTokens)))
    }
    return 384
  }
  if (length === 'long') return 1024
  if (length === 'medium') return 384
  return 128
}

/** Extracts unique `folio://m/<id>` material ids referenced in the current Markdown document. */
export function extractLinkedMaterialIds(docText: string): string[] {
  const ids = new Set<string>()
  for (const m of docText.matchAll(/folio:\/\/m\/([a-z0-9][a-z0-9_-]{0,63})/gi)) {
    if (m[1]) ids.add(m[1])
  }
  return [...ids]
}

/** Lists the human-readable context sources that will be attached for the active scope. */
export function describeCompletionSources(input: {
  scope: CompletionScope
  docName: string
  docText: string
  study: ActiveStudyContext
}): CompletionSourceTag[] {
  const tags: CompletionSourceTag[] = [{ id: 'note:current', kind: 'note', label: t('ed2.completion.currentNote', { name: input.docName }) }]
  if (input.scope === 'note') return tags

  if (input.study.video !== undefined) {
    const start = Math.max(0, Math.floor(input.study.video.timeSec - TRANSCRIPT_WINDOW_SEC))
    const end = Math.floor(input.study.video.timeSec + TRANSCRIPT_WINDOW_SEC)
    tags.push({
      id: `video:${input.study.video.materialId}`,
      kind: 'video',
      label: `${input.study.video.title} (${formatTimestamp(start)}–${formatTimestamp(end)})`,
    })
  }
  if (input.study.book !== undefined) {
    const loc = input.study.book.page !== undefined ? ` p.${input.study.book.page}` : ''
    tags.push({
      id: `book:${input.study.book.path}`,
      kind: 'book',
      label: `${input.study.book.title}${loc}`,
    })
  }
  if (input.scope === 'linked') {
    const linkedIds = extractLinkedMaterialIds(input.docText).filter(id => id !== input.study.video?.materialId)
    if (linkedIds.length > 0) {
      tags.push({ id: 'linked:materials', kind: 'linked', label: t('ed2.completion.linkedMaterials', { count: linkedIds.length }) })
    }
  }
  if (input.scope === 'workspace') {
    tags.push({ id: 'workspace:search', kind: 'workspace', label: t('ed2.completion.workspaceSearch') })
  }
  return tags
}

const transcriptCache = new Map<string, { fetchedAt: number; segments: readonly { start: number; end: number; text: string }[] }>()
const textFileCache = new Map<string, { fetchedAt: number; text: string }>()
const TRANSCRIPT_CACHE_TTL_MS = 30_000

async function readWorkspaceTextSnippet(
  path: string,
  getOpenDocText?: (path: string) => string | undefined,
  client?: GatewayClient,
): Promise<string | null> {
  const openText = getOpenDocText?.(path)
  if (openText !== undefined) {
    const trimmed = openText.trim()
    return trimmed.length > 0 ? trimmed.slice(0, 1400) : null
  }
  if (client === undefined) return null
  const now = Date.now()
  const cached = textFileCache.get(path)
  if (cached && now - cached.fetchedAt <= TRANSCRIPT_CACHE_TTL_MS) {
    return cached.text.length > 0 ? cached.text.slice(0, 1400) : null
  }
  try {
    const file = await client.request('fs/read', { path, encoding: 'utf8' })
    const trimmed = typeof file.content === 'string' ? file.content.trim() : ''
    textFileCache.set(path, { fetchedAt: now, text: trimmed })
    return trimmed.length > 0 ? trimmed.slice(0, 1400) : null
  } catch {
    return null
  }
}

async function readTranscriptWindow(
  client: GatewayClient,
  materialId: string,
  timeSec: number,
  stamp?: WorkspaceStamp | null,
): Promise<string | null> {
  const now = Date.now()
  let segments = transcriptCache.get(materialId)?.segments
  const cached = transcriptCache.get(materialId)
  if (!cached || now - cached.fetchedAt > TRANSCRIPT_CACHE_TTL_MS) {
    try {
      const res = await client.request('materials/transcript', {
        id: materialId,
        offset: 0,
        limit: 400,
        ...(stamp ?? {}),
      })
      segments = res.segments
      transcriptCache.set(materialId, { fetchedAt: now, segments })
    } catch {
      return null
    }
  }
  if (!segments || segments.length === 0) return null
  const from = Math.max(0, timeSec - TRANSCRIPT_WINDOW_SEC)
  const to = timeSec + TRANSCRIPT_WINDOW_SEC
  const lines = segments
    .filter(seg => seg.end >= from && seg.start <= to)
    .map(seg => `[${formatTimestamp(seg.start)}] ${seg.text.trim()}`)
  return lines.length > 0 ? lines.join('\n').slice(0, 1400) : null
}

/** Extracts a short search query from the end of `prefix` for workspace BM25 candidate retrieval. */
export function buildSearchQueryFromPrefix(prefix: string): string {
  const cleaned = prefix
    .slice(-180)
    .replace(/[#*_`>\[\]()$]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length < 4) return ''
  return cleaned.slice(-48).trim()
}

/** Assembles `pack` and `candidates` according to the active 4-level scope within the 4000-char budget. */
export async function assembleCompletionContext(input: CompletionContextInput): Promise<AssembledCompletionContext> {
  const sections: string[] = []

  // 1. Current document outline (stable prefix)
  if (!input.excludedSourceIds.has('note:current')) {
    const headings = extractHeadings(input.docText)
      .filter(h => h.level <= 3)
      .slice(0, 20)
      .map(h => `${'#'.repeat(h.level)} ${h.text}`)
    if (headings.length > 0) {
      sections.push(t('ed2.completion.pack.outline', { path: input.docPath, headings: headings.join('\n') }))
    }
  }

  // 2. Active study context (video transcript window / book position)
  if (input.scope !== 'note') {
    const v = input.study.video
    if (v !== undefined && !input.excludedSourceIds.has(`video:${v.materialId}`) && input.client !== undefined) {
      const excerpt = await readTranscriptWindow(input.client, v.materialId, v.timeSec, input.stamp)
      if (excerpt !== null) {
        sections.push(t('ed2.completion.pack.video', { title: v.title, time: formatTimestamp(v.timeSec), excerpt }))
      }
    }
    const b = input.study.book
    if (b !== undefined && !input.excludedSourceIds.has(`book:${b.path}`)) {
      const loc = b.page !== undefined ? t('ed2.completion.pack.bookPage', { page: b.page }) : b.section ?? ''
      sections.push(t('ed2.completion.pack.book', { title: b.title, loc: loc ? ` (${loc})` : '' }))
    }
  }

  // 3. Linked materials in current document
  if (input.scope === 'linked' && !input.excludedSourceIds.has('linked:materials') && input.client !== undefined) {
    const ids = extractLinkedMaterialIds(input.docText)
      .filter(id => id !== input.study.video?.materialId)
      .slice(0, 2)
    for (const id of ids) {
      const excerpt = await readTranscriptWindow(input.client, id, 0, input.stamp)
      if (excerpt !== null) {
        sections.push(t('ed2.completion.pack.linked', { id, excerpt: excerpt.slice(0, 600) }))
      }
    }
  }

  // 3b. Manually selected workspace reference files
  for (const file of input.extraFiles ?? []) {
    if (file.path === input.docPath) continue
    if (file.kind === 'markdown' || file.kind === 'text' || file.kind === 'subtitle') {
      const excerpt = await readWorkspaceTextSnippet(file.path, input.getOpenDocText, input.client)
      if (excerpt !== null) {
        sections.push(t('ed2.completion.pack.extraFile', { path: file.path, excerpt }))
      }
    } else if (file.kind === 'video' && file.materialId !== undefined && input.client !== undefined) {
      const excerpt = await readTranscriptWindow(input.client, file.materialId, 0, input.stamp)
      if (excerpt !== null) {
        sections.push(t('ed2.completion.pack.extraFile', { path: file.path, excerpt }))
      }
    } else if (file.kind === 'pdf' || file.kind === 'epub') {
      sections.push(t('ed2.completion.pack.book', { title: file.path, loc: '' }))
    }
  }

  // 4. Workspace search top-3 candidates
  let candidates: Array<{ source?: string; text: string }> | undefined
  if (input.scope === 'workspace' && !input.excludedSourceIds.has('workspace:search') && input.client !== undefined && input.stamp) {
    const query = buildSearchQueryFromPrefix(input.prefix)
    if (query !== '') {
      try {
        const res = await input.client.request('search/query', {
          ...input.stamp,
          requestId: `cmp-sq-${Date.now()}`,
          q: query,
          limit: 6,
        })
        const picks = res.rows
          .filter(row => row.relativePath !== input.docPath && row.excerpt.trim() !== '')
          .slice(0, 3)
          .map(row => ({ source: row.relativePath, text: row.excerpt.trim().slice(0, 320) }))
        if (picks.length > 0) candidates = picks
      } catch {
        // ignore search errors; degrade gracefully to pack only
      }
    }
  }

  const packRaw = sections.join('\n\n').trim()
  const pack = packRaw.length > MAX_PACK_CHARS ? packRaw.slice(0, MAX_PACK_CHARS) : packRaw
  return {
    ...(pack.length > 0 ? { pack } : {}),
    ...(candidates !== undefined ? { candidates } : {}),
  }
}
