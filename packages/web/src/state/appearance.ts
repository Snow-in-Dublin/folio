import { useSyncExternalStore } from 'react'

export type Appearance = 'light' | 'dark'

const APPEARANCE_KEY = 'folio:theme'

let currentAppearance: Appearance = readAppearance()
const listeners = new Set<() => void>()

export function readAppearance(): Appearance {
  try {
    const raw = typeof window !== 'undefined' ? window.localStorage.getItem(APPEARANCE_KEY) : null
    return raw === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function getAppearance(): Appearance {
  return currentAppearance
}

export function applyAppearance(theme: Appearance): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset['theme'] = theme
}

export function saveAppearance(theme: Appearance): void {
  const changed = theme !== currentAppearance
  currentAppearance = theme
  applyAppearance(theme)
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(APPEARANCE_KEY, theme)
  } catch {
    // ignore storage errors
  }
  if (changed) {
    for (const listener of listeners) listener()
  }
}

export function subscribeAppearance(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(subscribeAppearance, getAppearance, () => 'light')
}

export function initAppearance(): Appearance {
  const theme = readAppearance()
  currentAppearance = theme
  applyAppearance(theme)
  return theme
}
