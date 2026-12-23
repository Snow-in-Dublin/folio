import { createStore } from 'zustand/vanilla'
import type { StoreApi } from 'zustand/vanilla'
import type { AppRuntime } from '../app/appRuntime.ts'
import type { MediaActions } from '../state/media.ts'
import { STALL_MS, shouldLoopAB } from './videoHelpers.ts'

export type PlaybackError = 'unsupported' | 'network' | 'decode' | 'generic'

export interface PlaybackState {
  playing: boolean
  /** Playhead in seconds; written several times a second while playing. */
  time: number
  duration: number
  bufferedEnd: number
  rate: number
  volume: number
  muted: boolean
  loopA: number | null
  loopB: number | null
  /** Set once loading has stalled for `STALL_MS`. */
  buffering: boolean
  error: PlaybackError | null
  /** Bumped by `retry` so React mounts a fresh `<video>`. */
  sourceVersion: number
}

export type PlaybackPatch = Partial<Pick<PlaybackState, 'rate' | 'volume' | 'muted'>>

export interface PlaybackVideo {
  readonly path: string
  readonly materialId: string
  readonly title: string
  readonly fingerprint: string
}

export interface PlaybackDeps {
  readonly video: PlaybackVideo
  readonly media: Pick<MediaActions, 'isCurrent' | 'read' | 'remember' | 'rateFor' | 'setPrefs' | 'setRate'>
  readonly videos: Pick<AppRuntime['videos'], 'attach' | 'cancel' | 'consume'>
  /** Writes the remembered position to the workspace state now instead of on the next flush. */
  readonly flush: () => void
}

export interface PlaybackListener {
  /** The playhead moved by itself. Not called when the tick ended a clip or wrapped an A-B loop. */
  onTick?(time: number): void
  /** Someone moved the playhead through `seek`. */
  onSeek?(time: number): void
}

const ERROR_BY_CODE: Record<number, PlaybackError> = { 2: 'network', 3: 'decode', 4: 'unsupported' }

/** `HTMLMediaElement.HAVE_FUTURE_DATA` */
const HAVE_FUTURE_DATA = 3

const tenths = (seconds: number): number => Math.round(seconds * 10) / 10

/**
 * Playback of one mounted video, independent of React. Components read `store` through selectors, so a
 * tick only re-renders those whose selected value changed. `getDeps` is called on use: a rename or a
 * workspace switch replaces the dependencies while the player stays mounted.
 */
export function createPlayback(getDeps: () => PlaybackDeps) {
  const { media: initialMedia, video: initialVideo } = getDeps()
  const { volume, muted } = initialMedia.read().prefs
  const store: StoreApi<PlaybackState> = createStore<PlaybackState>(() => ({
    playing: false,
    time: 0,
    duration: 0,
    bufferedEnd: 0,
    rate: initialMedia.rateFor(initialVideo.materialId),
    volume,
    muted,
    loopA: null,
    loopB: null,
    buffering: false,
    error: null,
    sourceVersion: 0,
  }))
  const videoRef: { current: HTMLVideoElement | null } = { current: null }
  const listeners = new Set<PlaybackListener>()

  /** The playhead was moved or started on purpose, so the saved position must not override it. */
  let touched = false
  let resumed = false
  /** Seek requested before the metadata arrived; applied once the element can seek. */
  let earlySeek: number | undefined
  /** End of the clip being played, from an anchor such as `?t=10&end=20`. */
  let stopAt: number | undefined
  let rememberedAt = 0
  let stallTimer: ReturnType<typeof setTimeout> | undefined

  const currentTime = (): number => earlySeek ?? videoRef.current?.currentTime ?? store.getState().time

  function remember(seconds: number): void {
    const { media, video } = getDeps()
    rememberedAt = Date.now()
    media.remember({ materialId: video.materialId, title: video.title, path: video.path, t: tenths(seconds), sourceVersion: video.fingerprint })
  }

  function armStall(): void {
    clearTimeout(stallTimer)
    // The download can stall while the video still has enough to play on.
    stallTimer = setTimeout(() => store.setState({ buffering: (videoRef.current?.readyState ?? 0) < HAVE_FUTURE_DATA }), STALL_MS)
  }

  function clearStall(): void {
    clearTimeout(stallTimer)
    stallTimer = undefined
    store.setState({ buffering: false })
  }

  function readBuffered(video: HTMLVideoElement): void {
    if (video.buffered.length > 0) store.setState({ bufferedEnd: video.buffered.end(video.buffered.length - 1) })
  }

  function seek(seconds: number, end?: number): void {
    const video = videoRef.current
    if (video === null || !Number.isFinite(seconds)) return
    const { videos, video: { path } } = getDeps()
    touched = true
    videos.cancel(path)
    if (video.readyState >= 1) {
      earlySeek = undefined
      video.currentTime = seconds
    } else {
      earlySeek = seconds
    }
    stopAt = end !== undefined && Number.isFinite(end) ? end : undefined
    remember(seconds)
    store.setState({ time: seconds })
    for (const listener of listeners) listener.onSeek?.(seconds)
  }

  /** Moves the playhead by `delta` seconds, clamped to the video. */
  function seekBy(delta: number): void {
    const video = videoRef.current
    if (video === null) return
    const target = currentTime() + delta
    seek(delta < 0 ? Math.max(0, target) : Math.min(Number.isFinite(video.duration) ? video.duration : target, target))
  }

  function togglePlay(): void {
    const video = videoRef.current
    if (video === null) return
    // A refusal needs no handling: the state follows the element's events, and a broken video fires `error`.
    if (video.paused) void video.play().catch(() => undefined)
    else video.pause()
  }

  function applyPrefs(patch: PlaybackPatch): void {
    const { media, video } = getDeps()
    if (!media.isCurrent()) return
    const { rate, ...sharedPrefs } = patch
    if (rate !== undefined) media.setRate(video.materialId, rate)
    if (sharedPrefs.volume !== undefined || sharedPrefs.muted !== undefined) media.setPrefs(sharedPrefs)
    store.setState(patch)
    syncElement()
  }

  /** Copies rate, volume and mute to the element; needed again whenever a new element mounts. */
  function syncElement(): void {
    const video = videoRef.current
    if (video === null) return
    const { rate, volume, muted } = store.getState()
    video.defaultPlaybackRate = rate
    video.playbackRate = rate
    video.volume = volume
    video.muted = muted
  }

  function onTimeUpdate(): void {
    const video = videoRef.current
    if (video === null) return
    const now = video.currentTime
    if (!Number.isFinite(now)) return
    if (Date.now() - rememberedAt >= 1000) remember(now)
    store.setState({ time: now })
    readBuffered(video)
    if (stopAt !== undefined) {
      if (now >= stopAt) {
        const end = stopAt
        stopAt = undefined
        video.currentTime = end
        store.setState({ time: end })
        video.pause()
        return
      }
    } else {
      const { loopA, loopB } = store.getState()
      const target = shouldLoopAB(now, loopA, loopB)
      if (target !== null) {
        video.currentTime = target
        store.setState({ time: target })
        return
      }
    }
    for (const listener of listeners) listener.onTick?.(now)
  }

  function onLoadedMetadata(): void {
    clearStall()
    const video = videoRef.current
    store.setState({ duration: video?.duration ?? 0 })
    if (video === null) return
    const { media, videos, video: { path, fingerprint } } = getDeps()
    if (videos.consume(path, video)) {
      touched = true
      return
    }
    if (earlySeek !== undefined) {
      video.currentTime = earlySeek
      earlySeek = undefined
      return
    }
    if (touched || resumed) return
    const { times, savedPlayback } = media.read()
    const saved = savedPlayback.get(path)
    const resume = times.get(path) ?? (saved !== undefined && saved.sourceVersion === fingerprint && saved.time > 0 ? saved.time : undefined)
    if (resume === undefined || resume <= 0 || video.currentTime !== 0) return
    // A video left at its very end starts over instead of resuming on the last frame.
    const finished = Number.isFinite(video.duration) && video.duration > 1 && resume >= video.duration - 0.5
    if (!finished) {
      video.currentTime = resume
      store.setState({ time: resume })
    }
    resumed = true
  }

  /** React props for the `<video>` element. */
  const videoEvents = {
    onPlay(): void {
      touched = true
      store.setState({ playing: true })
      clearStall()
    },
    onPause(): void {
      store.setState({ playing: false })
      const video = videoRef.current
      if (video !== null && Number.isFinite(video.currentTime)) remember(video.currentTime)
      getDeps().flush()
    },
    onEnded(): void {
      store.setState({ playing: false })
      remember(0)
      getDeps().flush()
    },
    onLoadStart(): void {
      if (videoRef.current?.getAttribute('src') && videoRef.current.readyState === 0) armStall()
    },
    onProgress(): void {
      if (videoRef.current !== null) readBuffered(videoRef.current)
    },
    onTimeUpdate,
    onLoadedMetadata,
    onRateChange(): void {
      const video = videoRef.current
      // Ignore resets triggered by unloading a detached video without a source.
      if (video === null || !video.getAttribute('src')) return
      const next = video.playbackRate
      // The element also reports the rate it was given. Storing that would give every opened video a rate of its own.
      if (Number.isFinite(next) && next !== store.getState().rate) applyPrefs({ rate: next })
    },
    onVolumeChange(): void {
      const video = videoRef.current
      if (video === null || !video.getAttribute('src')) return
      const state = store.getState()
      if (video.volume !== state.volume || video.muted !== state.muted) {
        applyPrefs({ volume: video.volume, muted: video.muted })
      }
    },
    onLoadedData: clearStall,
    onWaiting: armStall,
    onStalled: armStall,
    onPlaying: clearStall,
    onCanPlay: clearStall,
    onError(): void {
      clearStall()
      store.setState({ error: ERROR_BY_CODE[videoRef.current?.error?.code ?? 0] ?? 'generic' })
    },
  }

  return {
    store,
    videoRef,
    videoEvents,
    currentTime,
    seek,
    seekBy,
    togglePlay,
    applyPrefs,
    syncElement,
    setLoop(loop: Partial<Pick<PlaybackState, 'loopA' | 'loopB'>>): void {
      store.setState(loop)
    },
    /** Replaces a failed `<video>` with a fresh one, which starts paused. */
    retry(): void {
      store.setState(state => ({ error: null, playing: false, duration: 0, bufferedEnd: 0, sourceVersion: state.sourceVersion + 1 }))
    },
    listen(listener: PlaybackListener): () => void {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** Forgets what was known about the previous source. Call before `attach`, which may seek. */
    resetSource(): void {
      touched = false
      resumed = false
      earlySeek = undefined
      stopAt = undefined
      rememberedAt = 0
    },
    /** Lets anchors and the chat reach this player; returns the detach function. */
    attach(transcript: () => HTMLElement | null): () => void {
      const element = videoRef.current
      const { media, videos, video } = getDeps()
      if (element === null || !media.isCurrent()) return () => undefined
      const detach = videos.attach(video.path, {
        element,
        materialId: video.materialId,
        // Folding the pane replaces the node, so it is looked up on each read.
        get transcript() {
          return transcript()
        },
        seek,
      })
      return () => {
        clearTimeout(stallTimer)
        detach()
      }
    },
    pause(): void {
      const video = videoRef.current
      if (video !== null && !video.paused) video.pause()
    },
    /** Stops loading a video that is no longer registered. */
    unload(): void {
      clearStall()
      const video = videoRef.current
      if (video === null) return
      video.pause()
      video.removeAttribute('src')
      video.load()
    },
  }
}

export type Playback = ReturnType<typeof createPlayback>
