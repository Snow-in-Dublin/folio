import type { NoteBacklinkHit } from '@folio/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import type { Playback } from './playback.ts'
import { useEvent } from './useEvent.ts'

/** Every note about the video, those at one moment, or those within 15 seconds of it. */
export type BacklinkScope = 'all' | 'time' | 'window'

const WINDOW_SEC = 15

export function backlinkQuery(scope: BacklinkScope, anchor: number): { tSec?: number; fromSec?: number; toSec?: number } {
  if (scope === 'time') return { tSec: anchor }
  if (scope === 'window') return { fromSec: Math.max(0, anchor - WINDOW_SEC), toSec: anchor + WINDOW_SEC }
  return {}
}

export interface Backlinks {
  readonly scope: BacklinkScope
  /** Second the `time` and `window` scopes are about. */
  readonly anchor: number
  readonly hits: readonly NoteBacklinkHit[]
  /** Index statistics, `null` until the first answer. */
  readonly status: { scanned: number; skipped: number; broken: number; truncated: boolean } | null
  readonly loading: boolean
  readonly error: string | null
  readonly query: string
  readonly possible: readonly NoteBacklinkHit[]
  /** Moves the anchor to the playhead without changing the scope. */
  anchorHere(): void
  changeScope(scope: BacklinkScope): void
  rebuild(): void
  changeQuery(query: string): void
  searchPossible(): void
}

/** Notes that link to this video. Loaded while the tab is `active`. */
export function useBacklinks(materialId: string, playback: Playback, active: boolean): Backlinks {
  const { client, connection, toast } = useApp()
  const [scope, setScope] = useState<BacklinkScope>('all')
  const [anchor, setAnchor] = useState(0)
  const [hits, setHits] = useState<NoteBacklinkHit[]>([])
  const [status, setStatus] = useState<Backlinks['status']>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [possible, setPossible] = useState<NoteBacklinkHit[]>([])
  const latestLoad = useRef(0)

  const load = useCallback(async (): Promise<void> => {
    if (connection !== 'open') return
    const id = ++latestLoad.current
    setLoading(true)
    setError(null)
    try {
      const result = await client.request('notes/backlinks', { materialId, ...backlinkQuery(scope, anchor) })
      // An answer for the previous scope can arrive after the one for this scope.
      if (id !== latestLoad.current) return
      setHits(result.hits)
      setStatus(result.status)
    } catch (cause) {
      if (id === latestLoad.current) setError(describeError(cause))
    } finally {
      if (id === latestLoad.current) setLoading(false)
    }
  }, [client, connection, materialId, scope, anchor])

  useEffect(() => {
    if (active) void load()
  }, [active, load])

  const rebuildIndex = async (): Promise<void> => {
    setLoading(true)
    try {
      await client.request('notes/refs/rebuild', {})
      toast(t('player2.backlinksRebuilt'), 'success')
      await load()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setLoading(false)
    }
  }

  const findPossible = async (): Promise<void> => {
    const queryText = query.trim()
    if (queryText === '') return
    try {
      setPossible((await client.request('notes/possibleSources', { queryText, materialId, limit: 10 })).hits)
    } catch (cause) {
      setError(describeError(cause))
    }
  }

  const anchorHere = useEvent((): void => setAnchor(Math.floor(playback.currentTime())))
  const changeScope = useEvent((next: BacklinkScope): void => {
    if (next !== 'all') anchorHere()
    setScope(next)
  })
  const rebuild = useEvent((): void => void rebuildIndex())
  const searchPossible = useEvent((): void => void findPossible())

  return useMemo(
    () => ({
      scope, anchor, hits, status, loading, error, query, possible,
      anchorHere, changeScope, rebuild, changeQuery: setQuery, searchPossible,
    }),
    [scope, anchor, hits, status, loading, error, query, possible, anchorHere, changeScope, rebuild, searchPossible],
  )
}
