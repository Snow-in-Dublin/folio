import { beforeEach, describe, expect, it, vi } from 'vitest'

/** The stores read `window.localStorage` at call time, so one map can stand in for it. */
const data = new Map<string, string>()

beforeEach(() => {
  data.clear()
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) } },
  })
  vi.resetModules()
})

async function playback() {
  return (await import('./media-fixture.ts')).testMedia()
}

async function subtitles() {
  return (await import('../src/state/subtitlePrefs.ts')).createSubtitlePrefs()
}

describe('playback rate per video', () => {
  it('remembers a rate for one video without changing the others', async () => {
    const store = await playback()
    store.setRate('a', 1.5)
    expect(store.rateFor('a')).toBe(1.5)
    expect(store.rateFor('b')).toBe(1.5)
    store.setRate('b', 2)
    expect(store.rateFor('a')).toBe(1.5)
    expect(store.rateFor('b')).toBe(2)
  })

  it('ignores rates outside the sane range', async () => {
    const store = await playback()
    store.setRate('a', 0)
    store.setRate('a', 99)
    store.setRate('a', Number.NaN)
    expect(store.rateFor('a')).toBe(1)
  })

  it('survives a reload and drops bad stored values', async () => {
    const first = await playback()
    first.setRate('a', 1.25)
    vi.resetModules()
    const second = await playback()
    expect(second.rateFor('a')).toBe(1.25)

    data.set('wb.playback.v1', JSON.stringify({ rate: 2, rates: { a: 'fast', b: 8 } }))
    vi.resetModules()
    const third = await playback()
    expect(third.rateFor('a')).toBe(2)
    expect(third.rateFor('b')).toBe(8)
  })
})

describe('subtitle overlay preferences', () => {
  it('starts each video from the last setting and remembers per-video changes', async () => {
    const prefs = await subtitles()
    const start = prefs.get('a')
    expect(start).toMatchObject({ visible: true })

    prefs.set('a', { size: 24, x: 0.3, y: 0.2 })
    expect(prefs.get('a')).toMatchObject({ size: 24, x: 0.3, y: 0.2 })
    expect(prefs.get('b').size).toBe(24)

    prefs.set('b', { visible: false })
    expect(prefs.get('a').visible).toBe(true)
    expect(prefs.get('b').visible).toBe(false)
  })

  it('keeps dragged positions on the stage and sizes in range', async () => {
    const prefs = await subtitles()
    prefs.set('a', { x: 2, y: -1, size: 999 })
    expect(prefs.get('a')).toMatchObject({ x: 0.96, y: 0.04, size: 40 })
  })

  it('resets one video without touching the others', async () => {
    const prefs = await subtitles()
    prefs.set('a', { size: 30 })
    prefs.set('b', { size: 14 })
    prefs.reset('a')
    expect(prefs.get('a').size).toBe(14)
    expect(prefs.get('b').size).toBe(14)
  })

  it('falls back to defaults when storage holds junk', async () => {
    data.set('wb.subtitles.v1', '{not json')
    vi.resetModules()
    const prefs = await subtitles()
    expect(prefs.get('a')).toMatchObject({ visible: true, size: 15, x: 0.5, y: 0.9 })
  })
})
