import { describe, expect, it } from 'vitest'
import { isImeComposing } from '../src/lib/keyboard.ts'

describe('isImeComposing', () => {
  it('returns true when nativeEvent.isComposing is true', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: true } as KeyboardEvent, keyCode: 13 })).toBe(true)
  })

  it('returns true when keyCode is 229 even if isComposing is false', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: false } as KeyboardEvent, keyCode: 229 })).toBe(true)
  })

  it('returns false for normal non-IME Enter key', () => {
    expect(isImeComposing({ nativeEvent: { isComposing: false } as KeyboardEvent, keyCode: 13 })).toBe(false)
  })
})
