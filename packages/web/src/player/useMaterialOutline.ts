import { useEffect, useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import type { PreprocessStatus } from '../state/preprocess.ts'
import { buildChapters, parseChunk } from './outline.ts'
import type { OutlineChunk } from './outline.ts'
import type { ChapterSection, OutlineItem } from './videoHelpers.ts'

/** Chunks fetched per video; more would delay the key points without being read. */
const MAX_CHUNKS = 60

export interface MaterialOutline {
  readonly chapters: readonly ChapterSection[]
  readonly summary: string | undefined
  readonly chunks: readonly OutlineChunk[]
}

/** Chapters, summary and key points of a preprocessed video. All empty until the job is done. */
export function useMaterialOutline({
  materialId,
  registered,
  job,
  duration,
}: {
  materialId: string
  registered: boolean
  job: PreprocessStatus | undefined
  duration: number
}): MaterialOutline {
  const { client, connection } = useApp()
  const [items, setItems] = useState<OutlineItem[]>([])
  const [summary, setSummary] = useState<string | undefined>(undefined)
  const [chunks, setChunks] = useState<OutlineChunk[]>([])
  const ready = connection === 'open' && registered && job?.phase === 'done'
  const runId = job?.runId

  useEffect(() => {
    setItems([])
    setSummary(undefined)
    if (!ready) return
    let cancelled = false
    void client.request('materials/outline', { id: materialId }).then(
      result => {
        if (cancelled) return
        setItems(result.outline)
        setSummary(result.summary)
      },
      // Without an outline the transcript simply has no chapters.
      () => undefined,
    )
    return () => { cancelled = true }
  }, [client, materialId, ready])

  // Loaded ahead of time so the key-points toggle shows them at once.
  useEffect(() => {
    setChunks([])
    if (!ready) return
    let cancelled = false
    const load = async (): Promise<void> => {
      const { manifest } = await client.request('materials/get', { id: materialId })
      if (cancelled) return
      const done = (manifest?.chunks ?? []).filter(chunk => chunk.status === 'done').slice(0, MAX_CHUNKS)
      if (done.length === 0) return
      const loaded = await Promise.all(
        done.map(({ n }) => client.request('materials/chunk', { id: materialId, n }).then(body => parseChunk(body, n), () => null)),
      )
      if (!cancelled) setChunks(loaded.filter(chunk => chunk !== null))
    }
    void load().catch(() => undefined)
    return () => { cancelled = true }
  }, [client, materialId, ready, runId])

  const chapters = useMemo(() => buildChapters(items, duration), [items, duration])
  return useMemo(() => ({ chapters, summary, chunks }), [chapters, summary, chunks])
}
