import type { ChunkResult, MaterialIndex, Transcript } from '@folio/shared'

const K1 = 1.2
const B = 0.75
const SEARCH_LIMIT = 20
const EXCERPT_LIMIT = 300
export const TOKENIZER = 'zh-bigram+en-word'
export const TOKENIZER_VERSION = '1'

const STOP = new Set(['a', 'an', 'the', 'of', 'to', 'and', 'or', 'in', 'on', 'for', 'is', 'are', '的', '了', '和', '与'])

export interface IndexDocument {
  id: string
  materialId: string
  start: number
  end: number
  text: string
  source: 'transcript' | 'keypoint' | 'onScreenText' | 'term'
}

export interface SearchHit {
  materialId: string
  start: number
  end: number
  text: string
  source: IndexDocument['source']
  score: number
}

interface Posting {
  doc: number
  tf: number
}

type StoredDoc = {
  [key: string]: unknown
  id: string
  materialId: string
  start: number
  end: number
  text: string
  source: IndexDocument['source']
  length: number
}

export interface BuiltIndex {
  index: MaterialIndex
  search(query: string, limit: number): SearchHit[]
}

/** Chinese characters become overlapping bigrams; Latin words are lowercased. */
export function tokenize(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  const han = lower.match(/[\u3400-\u9fff]+/g) ?? []
  for (const run of han) {
    if (run.length === 1) {
      if (!STOP.has(run)) out.push(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const gram = run.slice(i, i + 2)
      if (!STOP.has(gram)) out.push(gram)
    }
  }
  const words = lower.match(/[a-z0-9]+/g) ?? []
  for (const word of words) {
    if (word.length > 1 && !STOP.has(word)) out.push(word)
  }
  return out
}

export function documentsFrom(materialId: string, transcript: Transcript | undefined, chunks: readonly ChunkResult[]): IndexDocument[] {
  const docs: IndexDocument[] = []
  let n = 0
  for (const segment of transcript?.segments ?? []) {
    const text = segment.text.trim()
    if (text === '') continue
    docs.push({ id: `t${n}`, materialId, start: segment.start, end: segment.end, text, source: 'transcript' })
    n += 1
  }
  for (const chunk of chunks) {
    const push = (source: IndexDocument['source'], text: string, i: number): void => {
      const trimmed = text.trim()
      if (trimmed === '') return
      docs.push({ id: `c${chunk.n}-${source}-${i}`, materialId, start: chunk.start, end: chunk.end, text: trimmed, source })
    }
    chunk.keyPoints.forEach((point, i) => push('keypoint', point.text, i))
    chunk.onScreenText.forEach((text, i) => push('onScreenText', text, i))
    chunk.terms.forEach((text, i) => push('term', text, i))
  }
  return docs
}

export function buildBm25(materialId: string, docs: readonly IndexDocument[], builtAt: string): BuiltIndex {
  const stored: StoredDoc[] = []
  const postings = new Map<string, Posting[]>()
  let total = 0
  docs.forEach((doc, index) => {
    const tokens = tokenize(doc.text)
    const counts = new Map<string, number>()
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1)
    total += tokens.length
    stored.push({ ...doc, length: tokens.length })
    for (const [token, tf] of counts) {
      const list = postings.get(token) ?? []
      list.push({ doc: index, tf })
      postings.set(token, list)
    }
  })
  const avg = stored.length === 0 ? 0 : total / stored.length
  const index = {
    version: 1 as const,
    algorithm: 'bm25' as const,
    tokenizer: TOKENIZER,
    tokenizerVersion: TOKENIZER_VERSION,
    builtAt,
    docCount: stored.length,
    materialId,
    avgDocLength: avg,
    documents: stored,
    postings: Object.fromEntries(postings),
  }
  return {
    index,
    search: (query, limit) => rank(stored, postings, avg, query, limit),
  }
}

export function searchIndex(index: MaterialIndex, query: string, limit: number): SearchHit[] {
  // Postings address documents by their position in the stored array. Documents for another
  // material are blanked in place, not removed: removing them would shift every later position,
  // and hits would then come back for the wrong rows.
  const documents = (Array.isArray(index['documents']) ? (index['documents'] as StoredDoc[]) : [])
    .map(doc => (doc.materialId === index.materialId ? doc : undefined))
  const raw = index['postings']
  const postings = new Map<string, Posting[]>()
  if (raw !== null && typeof raw === 'object') {
    for (const [token, list] of Object.entries(raw as Record<string, Posting[]>)) postings.set(token, list)
  }
  const avg = typeof index['avgDocLength'] === 'number' ? index['avgDocLength'] : 0
  return rank(documents, postings, avg, query, limit)
}

function rank(docs: readonly (StoredDoc | undefined)[], postings: Map<string, Posting[]>, avg: number, query: string, limit: number): SearchHit[] {
  const terms = [...new Set(tokenize(query))]
  const scores = new Map<number, number>()
  const n = docs.length
  for (const term of terms) {
    const list = postings.get(term) ?? []
    if (list.length === 0) continue
    const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5))
    for (const posting of list) {
      const doc = docs[posting.doc]
      if (doc === undefined) continue
      const denom = posting.tf + K1 * (1 - B + B * (avg === 0 ? 1 : doc.length / avg))
      const score = idf * ((posting.tf * (K1 + 1)) / denom)
      scores.set(posting.doc, (scores.get(posting.doc) ?? 0) + score)
    }
  }
  return [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, Math.min(limit, SEARCH_LIMIT))
    .flatMap(([doc, score]) => {
      const row = docs[doc]
      if (row === undefined) return []
      return [{ materialId: row.materialId, start: row.start, end: row.end, text: row.text.slice(0, EXCERPT_LIMIT), source: row.source, score }]
    })
}

/** Substring fallback for a material that has a transcript but no index. */
export function searchTranscript(materialId: string, transcript: Transcript, query: string, limit: number): SearchHit[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return []
  const hits: SearchHit[] = []
  for (const segment of transcript.segments) {
    if (!segment.text.toLowerCase().includes(needle)) continue
    hits.push({ materialId, start: segment.start, end: segment.end, text: segment.text, source: 'transcript', score: 0 })
    if (hits.length >= limit) break
  }
  return hits
}
