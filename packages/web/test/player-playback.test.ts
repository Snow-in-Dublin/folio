import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAppRuntime } from '../src/app/appRuntime.ts'
import { createPlayback } from '../src/player/playback.ts'
import type { PlaybackVideo } from '../src/player/playback.ts'
import { STALL_MS } from '../src/player/videoHelpers.ts'
import { testMedia } from './media-fixture.ts'

/** Just enough of an HTMLVideoElement for playback logic; events are fired by the tests. */
class FakeVideo {
  currentTime = 0
  duration = 100
  readyState = 1
  paused = true
  playbackRate = 1
  volume = 1
  muted = false
  error: { code: number } | null = null
  src: string | null = '/media/m1'
  buffered = { length: 0, end: () => 0 }
  play(): Promise<void> { this.paused = false; return Promise.resolve() }
  pause(): void { this.paused = true }
  load(): void { this.readyState = 0 }
  getAttribute(): string | null { return this.src }
  removeAttribute(): void { this.src = null }
}

function setup(video: Partial<PlaybackVideo> = {}) {
  const media = testMedia()
  const { videos } = createAppRuntime()
  const flush = vi.fn()
  const source: PlaybackVideo = { path: 'a.mp4', materialId: 'm1', title: 'A', fingerprint: 'f1', ...video }
  const playback = createPlayback(() => ({ video: source, media, videos, flush }))
  const element = new FakeVideo()
  playback.videoRef.current = element as unknown as HTMLVideoElement
  const tickTo = (time: number): void => {
    element.currentTime = time
    playback.videoEvents.onTimeUpdate()
  }
  return { playback, element, media, videos, flush, tickTo, state: () => playback.store.getState() }
}

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

describe('ticks', () => {
  it('publish the time and tell listeners', () => {
    const { playback, state, tickTo } = setup()
    const onTick = vi.fn()
    const stop = playback.listen({ onTick })
    tickTo(3)
    expect(state().time).toBe(3)
    expect(onTick).toHaveBeenCalledWith(3)
    stop()
    tickTo(4)
    expect(onTick).toHaveBeenCalledTimes(1)
  })

  it('remember the position at most once a second', () => {
    const { media, tickTo } = setup()
    tickTo(3.04)
    vi.advanceTimersByTime(500)
    tickTo(3.5)
    expect(media.read().lastVideo?.t).toBe(3)
    vi.advanceTimersByTime(500)
    tickTo(4)
    expect(media.read().lastVideo?.t).toBe(4)
  })

  it('stop at the end of a clip once, sync store time, and clear stopAt on resetSource', () => {
    const { playback, element, tickTo, state } = setup()
    playback.seek(10, 20)
    void element.play()
    tickTo(20.2)
    expect(element.paused).toBe(true)
    expect(element.currentTime).toBe(20)
    expect(state().time).toBe(20)
    void element.play()
    tickTo(21)
    expect(element.paused).toBe(false)

    playback.seek(10, 25)
    playback.resetSource()
    void element.play()
    tickTo(26)
    expect(element.paused).toBe(false)
  })

  it('wrap an A-B loop, unless a clip is playing', () => {
    const { playback, element, tickTo, state } = setup()
    const onTick = vi.fn()
    playback.listen({ onTick })
    playback.setLoop({ loopA: 5, loopB: 8 })
    tickTo(8.1)
    expect(element.currentTime).toBe(5)
    expect(state().time).toBe(5)
    expect(onTick).not.toHaveBeenCalled()
    playback.seek(7, 30)
    tickTo(9)
    expect(element.currentTime).toBe(9)
  })
})

describe('seeking', () => {
  it('clamps relative moves to the video', () => {
    const { playback, element } = setup()
    element.currentTime = 3
    playback.seekBy(-5)
    expect(element.currentTime).toBe(0)
    element.currentTime = 98
    playback.seekBy(5)
    expect(element.currentTime).toBe(100)
  })

  it('before the metadata arrived is applied once the video can seek and respected by currentTime/seekBy', () => {
    const { playback, element, media } = setup()
    media.remember({ materialId: 'm1', title: 'A', path: 'a.mp4', t: 40, sourceVersion: 'f1' })
    element.readyState = 0
    playback.seek(12)
    expect(playback.currentTime()).toBe(12)
    playback.seekBy(5)
    expect(playback.currentTime()).toBe(17)
    expect(element.currentTime).toBe(0)
    element.readyState = 1
    playback.videoEvents.onLoadedMetadata()
    expect(element.currentTime).toBe(17)
  })

  it('gives way to an anchor opened after it', () => {
    const { playback, element, videos } = setup()
    element.readyState = 0
    playback.attach(() => null)
    playback.seek(12)
    videos.jump('a.mp4', 30, undefined, 'm1')
    element.readyState = 1
    playback.videoEvents.onLoadedMetadata()
    expect(element.currentTime).toBe(30)
  })
})

describe('resuming', () => {
  it('continues at the remembered position when nothing else moved the playhead', () => {
    const { playback, element, media, state } = setup()
    media.remember({ materialId: 'm1', title: 'A', path: 'a.mp4', t: 40, sourceVersion: 'f1' })
    playback.videoEvents.onLoadedMetadata()
    expect(element.currentTime).toBe(40)
    expect(state().time).toBe(40)
  })

  it('ignores a saved position of another version of the file and restarts a finished video', () => {
    const stale = setup()
    stale.media.hydratePlayback({ 'a.mp4': { time: 40, sourceVersion: 'old' } })
    stale.playback.videoEvents.onLoadedMetadata()
    expect(stale.element.currentTime).toBe(0)

    const finished = setup()
    finished.media.remember({ materialId: 'm1', title: 'A', path: 'a.mp4', t: 99.8, sourceVersion: 'f1' })
    finished.playback.videoEvents.onLoadedMetadata()
    expect(finished.element.currentTime).toBe(0)
  })
})

describe('the element', () => {
  it('gets rate and volume, persists combined patches, and ignores rate resets after unload', () => {
    const { playback, element, media, state } = setup()
    playback.applyPrefs({ rate: 1.5, volume: 0.4, muted: true })
    expect(element).toMatchObject({ playbackRate: 1.5, volume: 0.4, muted: true })
    expect(media.rateFor('m1')).toBe(1.5)
    expect(media.read().prefs).toMatchObject({ volume: 0.4, muted: true })
    element.playbackRate = 2
    playback.videoEvents.onRateChange()
    expect(state().rate).toBe(2)
    // Unloading removes src and calls load(), which resets playbackRate to 1; that must not overwrite user rate.
    playback.unload()
    element.playbackRate = 1
    playback.videoEvents.onRateChange()
    expect(state().rate).toBe(2)
    expect(media.rateFor('m1')).toBe(2)
  })

  it('does not store the shared rate as the rate of one video', () => {
    const { playback, media } = setup()
    media.setPrefs({ rate: 1.5 })
    const opened = createPlayback(() => ({ video: { path: 'b.mp4', materialId: 'm2', title: 'B', fingerprint: 'f2' }, media, videos: createAppRuntime().videos, flush: vi.fn() }))
    opened.videoRef.current = playback.videoRef.current
    opened.syncElement()
    opened.videoEvents.onRateChange()
    expect(opened.store.getState().rate).toBe(1.5)
    expect(media.read().prefs.rates?.['m2']).toBeUndefined()
  })

  it('shows no buffering when only the download stalled', () => {
    const { playback, element, state } = setup()
    element.readyState = 4
    playback.videoEvents.onStalled()
    vi.advanceTimersByTime(STALL_MS)
    expect(state().buffering).toBe(false)
  })

  it('shows buffering only after a long stall', () => {
    const { playback, state } = setup()
    playback.videoEvents.onWaiting()
    vi.advanceTimersByTime(STALL_MS - 1)
    expect(state().buffering).toBe(false)
    vi.advanceTimersByTime(1)
    expect(state().buffering).toBe(true)
    playback.videoEvents.onPlaying()
    expect(state().buffering).toBe(false)
  })

  it('is replaced by a paused one when a failed video is retried', () => {
    const { playback, element, state } = setup()
    playback.videoEvents.onPlay()
    element.error = { code: 2 }
    playback.videoEvents.onError()
    expect(state().error).toBe('network')
    playback.retry()
    expect(state()).toMatchObject({ error: null, playing: false, sourceVersion: 1 })
  })

  it('saves the position when it pauses and starts over after the end', () => {
    const { playback, element, media, flush } = setup()
    element.currentTime = 7.26
    playback.videoEvents.onPause()
    expect(media.read().lastVideo?.t).toBe(7.3)
    playback.videoEvents.onEnded()
    expect(media.read().lastVideo?.t).toBe(0)
    expect(flush).toHaveBeenCalledTimes(2)
  })
})

it('hands the chat the transcript that is mounted now, not the one from when the video loaded', () => {
  const { playback, videos } = setup()
  let transcript = { id: 'before folding' } as unknown as HTMLElement
  playback.attach(() => transcript)
  transcript = { id: 'after unfolding' } as unknown as HTMLElement
  expect(videos.transcript('a.mp4', 'm1')).toBe(transcript)
})
