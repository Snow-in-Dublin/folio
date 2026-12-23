import { describe, expect, it } from 'vitest'
import { formatKeys, isKey } from '../src/lib/keys.ts'

describe('formatKeys', () => {
  it('keeps the text elsewhere and uses the macOS symbols and order there', () => {
    expect(formatKeys('Ctrl+Shift+P', false)).toBe('Ctrl+Shift+P')
    expect(formatKeys('Ctrl+Shift+P', true)).toBe('⇧⌘P')
    expect(formatKeys('Ctrl+Alt+B', true)).toBe('⌥⌘B')
    expect(formatKeys('Alt+← / Alt+→', true)).toBe('⌥← / ⌥→')
    expect(formatKeys('加粗 (Ctrl+B)', true)).toBe('加粗 (⌘B)')
    expect(formatKeys('Alt+点击编辑链接', true)).toBe('⌥ 点击编辑链接')
    expect(formatKeys('(Shift+click to excerpt)', true)).toBe('(⇧ click to excerpt)')
    expect(formatKeys('Space / K', true)).toBe('Space / K')
  })
})

describe('isKey', () => {
  it('falls back to the physical key only while Alt is down', () => {
    expect(isKey({ key: 'B', code: 'KeyB', altKey: false }, 'b', 'KeyB')).toBe(true)
    expect(isKey({ key: '∫', code: 'KeyB', altKey: true }, 'b', 'KeyB')).toBe(true)
    expect(isKey({ key: 'x', code: 'KeyB', altKey: false }, 'b', 'KeyB')).toBe(false)
  })
})
