import type { GatewayClient } from '../gateway/client.ts'
import { isPreprocessProgress, preprocessRequest } from '../gateway/preprocess.ts'
import { indexMaterials, readPrefs, writePrefs } from './materials.ts'
import type { LastVideo, MaterialIndex, MaterialRow, PlaybackPrefs } from './materials.ts'
import { createRunNotifications, isNewerStatus, mergeSnapshot } from './preprocess.ts'
import type { PreprocessStatus } from './preprocess.ts'

export interface SavedPlayback {
  time: number
  sourceVersion: string
}

export interface BookJump {
  page?: number
  section?: string
  seq: number
}

export interface BookPosition {
  page?: number
  cfi?: string
}

export interface MediaState {
  generation: number
  index: MaterialIndex
  registryError: string | undefined
  jobs: ReadonlyMap<string, PreprocessStatus>
  loaded: boolean
  source: 'snapshot' | 'live'
  focusedTask: string | null
  times: ReadonlyMap<string, number>
  savedPlayback: ReadonlyMap<string, SavedPlayback>
  bookJumps: ReadonlyMap<string, BookJump>
  bookPositions: ReadonlyMap<string, BookPosition>
  lastVideo: LastVideo | undefined
  lastNote: string | undefined
  prefs: PlaybackPrefs
}

export function emptyMedia(generation: number, prefs = readPrefs()): MediaState {
  return {
    generation, prefs, index: indexMaterials([]), registryError: undefined,
    jobs: new Map(), loaded: false, source: 'snapshot', focusedTask: null,
    times: new Map(), savedPlayback: new Map(), bookJumps: new Map(), bookPositions: new Map(),
    lastVideo: undefined, lastNote: undefined,
  }
}

/** A request can be overtaken by a manual refresh, a reconnect or a workspace change. */
function createLoader<T>(request: () => Promise<T>, apply: (value: T, live: boolean) => void) {
  let sequence = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function cancel() {
    sequence++
    clearTimeout(timer)
    timer = undefined
  }
  async function load(live: boolean, retries = 0): Promise<void> {
    cancel()
    const id = sequence
    try {
      const value = await request()
      if (id === sequence) apply(value, live)
    } catch (error) {
      if (id !== sequence) return
      if (!retries) throw error
      timer = setTimeout(() => void load(live, retries - 1).catch(() => undefined), 1000)
    }
  }
  return { cancel, load }
}

/** Actions captured by the old UI expire even when the same path is opened again. */
export function createMediaActions(client: GatewayClient, read: () => MediaState, update: (patch: Partial<MediaState>) => void, generation: number) {
  const isCurrent = () => read().generation === generation
  function patch(changes: Partial<MediaState>) {
    if (isCurrent()) update(changes)
  }

  function setMaterials(rows: readonly MaterialRow[], error?: string) {
    patch({ index: indexMaterials(rows), registryError: error || undefined })
  }

  function setJobs(rows: readonly PreprocessStatus[], source: MediaState['source'] = 'snapshot') {
    patch({ jobs: mergeSnapshot(read().jobs, rows), loaded: true, source })
  }

  function progress(status: PreprocessStatus) {
    const jobs = read().jobs
    const previous = jobs.get(status.materialId)
    if (previous === status || (previous && isNewerStatus(previous, status))) return
    patch({ jobs: new Map(jobs).set(status.materialId, status), source: 'live' })
  }

  const registry = createLoader(
    () => client.request('materials/list', {}),
    result => setMaterials(result.materials, result.registryError),
  )
  const tasks = createLoader(
    () => preprocessRequest(client, 'preprocess/status', {}),
    (result, live) => setJobs(result.items, live ? 'live' : 'snapshot'),
  )

  let unsubscribe: (() => void) | undefined
  function stop() {
    unsubscribe?.()
    unsubscribe = undefined
    registry.cancel()
    tasks.cancel()
  }
  // Called synchronously after a compatible hello, including a same-folder reconnect.
  function connect() {
    if (!isCurrent()) return
    stop()
    function refresh(live: boolean) {
      void registry.load(live, 4).catch(() => undefined)
      void tasks.load(live, 4).catch(() => undefined)
    }
    let active = true
    const off = client.subscribe(message => {
      if (!active || !isCurrent()) return
      if (isPreprocessProgress(message)) progress(message.status)
      if (message.type === 'materials/changed') refresh(true)
    })
    unsubscribe = () => {
      active = false
      off()
    }
    refresh(false)
  }

  function dropMaterial(id: string) {
    const { index, jobs, focusedTask } = read()
    const remaining = new Map(jobs)
    remaining.delete(id)
    patch({
      index: indexMaterials([...index.byId.values()].filter(row => row.id !== id)),
      jobs: remaining, focusedTask: focusedTask === id ? null : focusedTask,
    })
  }

  function setPrefs(changes: Partial<PlaybackPrefs>) {
    if (!isCurrent()) return
    const prefs = read().prefs
    const next = { ...prefs, ...changes }
    if (next.rate === prefs.rate && next.volume === prefs.volume && next.muted === prefs.muted && next.rates === prefs.rates) return
    writePrefs(next)
    patch({ prefs: next })
  }

  function setRate(id: string, rate: number) {
    if (!Number.isFinite(rate) || rate <= 0 || rate > 16) return
    setPrefs({ rate, rates: { ...read().prefs.rates, [id]: rate } })
  }

  function remember(video: LastVideo) {
    const { times, savedPlayback, lastVideo } = read()
    const nextTimes = times.get(video.path) === video.t ? times : new Map(times).set(video.path, video.t)
    let nextSaved = savedPlayback
    if (video.sourceVersion !== undefined) {
      const existing = savedPlayback.get(video.path)
      if (existing?.time !== video.t || existing.sourceVersion !== video.sourceVersion) {
        nextSaved = new Map(savedPlayback).set(video.path, { time: video.t, sourceVersion: video.sourceVersion })
      }
    }
    if (
      lastVideo?.path === video.path
      && lastVideo.materialId === video.materialId
      && lastVideo.t === video.t
      && lastVideo.sourceVersion === video.sourceVersion
      && nextTimes === times
      && nextSaved === savedPlayback
    ) {
      return
    }
    patch({ times: nextTimes, savedPlayback: nextSaved, lastVideo: video })
  }

  function hydratePlayback(record: Record<string, { time: number; sourceVersion: string }> | undefined, skipPaths?: ReadonlySet<string>) {
    if (record === undefined) return
    const { savedPlayback, times } = read()
    const nextSaved = new Map(savedPlayback)
    let changed = false
    for (const [path, entry] of Object.entries(record)) {
      if (skipPaths?.has(path) || times.has(path)) continue
      nextSaved.set(path, { time: entry.time, sourceVersion: entry.sourceVersion })
      changed = true
    }
    if (changed) patch({ savedPlayback: nextSaved })
  }

  function clear(path: string) {
    const { times, savedPlayback, lastNote } = read()
    if (!times.has(path) && !savedPlayback.has(path) && lastNote !== path) return
    const next = new Map(times)
    next.delete(path)
    const nextSaved = new Map(savedPlayback)
    nextSaved.delete(path)
    patch({ times: next, savedPlayback: nextSaved, lastNote: lastNote === path ? undefined : lastNote })
  }

  function rename(from: string, to: string) {
    const { times, savedPlayback, lastNote, lastVideo } = read()
    let changed = false
    const moveKey = (p: string) => (p === from ? to : p.startsWith(from + '/') ? `${to}${p.slice(from.length)}` : p)
    const nextTimes = new Map<string, number>()
    for (const [k, v] of times) {
      const m = moveKey(k)
      if (m !== k) changed = true
      nextTimes.set(m, v)
    }
    const nextSaved = new Map<string, { time: number; sourceVersion: string }>()
    for (const [k, v] of savedPlayback) {
      const m = moveKey(k)
      if (m !== k) changed = true
      nextSaved.set(m, v)
    }
    const nextLastNote = lastNote === undefined ? undefined : moveKey(lastNote)
    const nextLastVideo = lastVideo === undefined ? undefined : { ...lastVideo, path: moveKey(lastVideo.path) }
    if (nextLastNote !== lastNote || nextLastVideo?.path !== lastVideo?.path) changed = true
    if (!changed) return
    patch({
      times: nextTimes,
      savedPlayback: nextSaved,
      ...(nextLastNote === undefined ? {} : { lastNote: nextLastNote }),
      ...(nextLastVideo === undefined ? {} : { lastVideo: nextLastVideo }),
    })
  }

  let bookJumpSeq = 0
  function jumpBook(path: string, target: { page?: number; section?: string }) {
    bookJumpSeq += 1
    patch({ bookJumps: new Map(read().bookJumps).set(path, { ...target, seq: bookJumpSeq }) })
  }

  function setBookPosition(path: string, pos: BookPosition) {
    const prev = read().bookPositions.get(path)
    if (prev?.page === pos.page && prev?.cfi === pos.cfi) return
    patch({ bookPositions: new Map(read().bookPositions).set(path, pos) })
  }

  return {
    generation, isCurrent, read, connect, stop, setMaterials, setJobs, progress, dropMaterial,
    reloadMaterials: async () => { if (isCurrent()) await registry.load(false) },
    focusTask: (focusedTask: string | null) => patch({ focusedTask }),
    focusNote: (lastNote: string) => patch({ lastNote }),
    jumpBook, setBookPosition,
    remember, hydratePlayback, clear, rename, setPrefs, setRate,
    rateFor: (id: string) => read().prefs.rates?.[id] ?? read().prefs.rate,
    notifications: createRunNotifications(),
  }
}

export type MediaActions = ReturnType<typeof createMediaActions>
