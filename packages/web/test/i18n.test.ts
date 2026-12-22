import { afterEach, describe, expect, it } from 'vitest'
import { enUS } from '../src/i18n/en-US.ts'
import { detectBrowserLocale, getEditorPhrases, getLocale, setLocale, subscribeLocale, t } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'

afterEach(() => {
  setLocale('zh-CN')
})

describe('i18n', () => {
  it('has complete key and placeholder parity between zh-CN and en-US', () => {
    const zhKeys = Object.keys(zhCN).sort()
    const enKeys = Object.keys(enUS).sort()
    expect(enKeys).toEqual(zhKeys)
    const placeholders = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort()
    for (const key of zhKeys as Array<keyof typeof zhCN>) {
      expect(enUS[key].trim(), `empty en-US value for ${key}`).not.toBe('')
      expect(placeholders(enUS[key]), `placeholder mismatch for ${key}`).toEqual(placeholders(zhCN[key]))
    }
  })

  it('switches locale cleanly, notifies subscribers, updates editor phrases, and interpolates placeholders', () => {
    let calls = 0
    const unsub = subscribeLocale(() => { calls += 1 })
    try {
      expect(getLocale()).toBe('zh-CN')
      expect(t('start.openWorkspace')).toBe('打开工作区')
      expect(getEditorPhrases()['Find']).toBe('查找')

      setLocale('en-US')
      expect(calls).toBe(1)
      expect(getLocale()).toBe('en-US')
      expect(t('start.openWorkspace')).toBe('Open workspace')
      expect(t('about.version', { version: '0.1.0' })).toBe('Version: 0.1.0')
      expect(getEditorPhrases()['Find']).toBeUndefined()
    } finally {
      unsub()
    }
  })

  it('detects browser locale from navigator languages with zh-CN fallback', () => {
    expect(detectBrowserLocale(['en-US', 'zh-CN'])).toBe('en-US')
    expect(detectBrowserLocale(['ja-JP'])).toBe('en-US')
    expect(detectBrowserLocale(['zh-TW', 'en-US'])).toBe('zh-CN')
    expect(detectBrowserLocale('zh-CN')).toBe('zh-CN')
    expect(detectBrowserLocale('en-GB')).toBe('en-US')
    expect(detectBrowserLocale([])).toBe('zh-CN')
  })
})
