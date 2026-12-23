import { useSyncExternalStore } from 'react'
import { zhCN, zhCNEditorPhrases } from './zh-CN.ts'
import { enUS, enUSEditorPhrases } from './en-US.ts'
import { formatKeys, IS_MAC } from '../lib/keys.ts'

export type Locale = 'zh-CN' | 'en-US'
export type MessageKey = keyof typeof zhCN
export type Messages = Record<MessageKey, string>
export type MessageVars = Record<string, string | number>

const LOCALE_STORAGE_KEY = 'folio:locale'

/** Messages spell shortcuts as `Ctrl+S`; macOS gets its own symbols. */
function forPlatform(source: Messages): Messages {
  if (!IS_MAC) return source
  return Object.fromEntries(Object.entries(source).map(([key, text]) => [key, formatKeys(text)])) as Messages
}

const LOCALES: Record<Locale, Messages> = {
  'zh-CN': forPlatform(zhCN),
  'en-US': forPlatform(enUS),
}

export function detectBrowserLocale(languages?: readonly string[] | string | null): Locale {
  const list = Array.isArray(languages)
    ? languages
    : typeof languages === 'string' && languages.trim() !== ''
      ? [languages]
      : []
  for (const raw of list) {
    const tag = raw.trim().toLowerCase()
    if (tag === '') continue
    return tag.startsWith('zh') ? 'zh-CN' : 'en-US'
  }
  return 'zh-CN'
}

function readStoredLocale(): Locale {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(LOCALE_STORAGE_KEY) : null
    if (raw === 'en-US' || raw === 'zh-CN') return raw
  } catch {
    // ignore storage errors in restricted environments
  }
  if (typeof window !== 'undefined' && typeof navigator !== 'undefined') {
    const langs =
      Array.isArray(navigator.languages) && navigator.languages.length > 0
        ? navigator.languages
        : navigator.language
    return detectBrowserLocale(langs)
  }
  return 'zh-CN'
}

let currentLocale: Locale = readStoredLocale()
let messages: Messages = LOCALES[currentLocale]
const listeners = new Set<() => void>()

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale
  }
}

syncDocumentLang(currentLocale)

export function getLocale(): Locale {
  return currentLocale
}

export function setLocale(next: Locale): void {
  if (next === currentLocale) return
  currentLocale = next
  messages = LOCALES[next]
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(LOCALE_STORAGE_KEY, next)
  } catch {
    // ignore storage errors
  }
  syncDocumentLang(next)
  for (const listener of listeners) listener()
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, () => 'zh-CN')
}

export function getEditorPhrases(): Record<string, string> {
  return currentLocale === 'en-US' ? enUSEditorPhrases : zhCNEditorPhrases
}

export function setMessages(next: Messages): void {
  messages = next
  for (const listener of listeners) listener()
}

/** Looks up a message and fills `{name}` placeholders. Unknown placeholders stay as written. */
export function t(key: MessageKey, vars?: MessageVars): string {
  const template = messages[key]
  if (vars === undefined) return template
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole))
}
