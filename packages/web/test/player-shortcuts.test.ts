import { describe, expect, it } from 'vitest'
import { shortcutFor } from '../src/player/shortcuts.ts'
import { parseRate, stepRate } from '../src/player/videoHelpers.ts'

const press = (key: string, extra: Partial<KeyboardEvent> = {}) =>
  shortcutFor({ key, code: '', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false, ...extra })

describe('player shortcuts', () => {
  it('map plain keys, whatever the caps lock state', () => {
    expect(press(' ')).toEqual({ type: 'togglePlay' })
    expect(press('K')).toEqual({ type: 'togglePlay' })
    expect(press('ArrowLeft')).toEqual({ type: 'seekBy', seconds: -5 })
    expect(press('l')).toEqual({ type: 'step', direction: 1 })
    expect(press(']')).toEqual({ type: 'changeRate', direction: 1 })
    expect(press('x')).toBeUndefined()
    expect(press('constructor')).toBeUndefined()
  })

  it('leave repeats and combinations of other apps alone', () => {
    expect(press(' ', { repeat: true })).toBeUndefined()
    expect(press('b', { ctrlKey: true })).toBeUndefined()
    expect(press('m', { shiftKey: true })).toBeUndefined()
    expect(press('k', { altKey: true })).toBeUndefined()
    expect(press('f', { ctrlKey: true, shiftKey: true })).toBeUndefined()
  })

  it('open the search with Ctrl+F or Command+F and insert the time with Alt+T', () => {
    expect(press('f', { ctrlKey: true })).toEqual({ type: 'openSearch' })
    expect(press('f', { metaKey: true })).toEqual({ type: 'openSearch' })
    expect(press('t', { altKey: true })).toEqual({ type: 'insertTime' })
  })

  it('recognise Option+T on macOS, where it types a dagger', () => {
    expect(press('†', { altKey: true, code: 'KeyT' })).toEqual({ type: 'insertTime' })
    // On a Dvorak keyboard the same physical key is a different letter.
    expect(press('y', { altKey: true, code: 'KeyT' })).toBeUndefined()
  })
})

describe('playback rate', () => {
  it('steps through the presets', () => {
    expect(stepRate(1, 1)).toBe(1.25)
    expect(stepRate(1, -1)).toBe(0.75)
    expect(stepRate(2.5, 1)).toBe(2.5)
    expect(stepRate(0.5, -1)).toBe(0.5)
  })

  it('steps from a custom rate to its neighbours, never the wrong way', () => {
    expect(stepRate(1.1, 1)).toBe(1.25)
    expect(stepRate(1.1, -1)).toBe(1)
    expect(stepRate(4, 1)).toBe(4)
    expect(stepRate(4, -1)).toBe(2.5)
    expect(stepRate(0.25, -1)).toBe(0.25)
  })

  it('accepts typed rates inside the allowed range', () => {
    expect(parseRate(' 1.755 ')).toBe(1.76)
    expect(parseRate('0.2')).toBeNull()
    expect(parseRate('12')).toBeNull()
    expect(parseRate('fast')).toBeNull()
    expect(parseRate('')).toBeNull()
  })
})
