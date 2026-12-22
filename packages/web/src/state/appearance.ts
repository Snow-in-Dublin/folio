export type Appearance = 'light' | 'dark'

const APPEARANCE_KEY = 'folio:theme'

export function readAppearance(): Appearance {
  try {
    const raw = window.localStorage.getItem(APPEARANCE_KEY)
    return raw === 'dark' ? 'dark' : 'light'
  } catch {
    return 'light'
  }
}

export function applyAppearance(theme: Appearance): void {
  if (typeof document === 'undefined') return
  document.documentElement.dataset['theme'] = theme
}

export function saveAppearance(theme: Appearance): void {
  applyAppearance(theme)
  try {
    window.localStorage.setItem(APPEARANCE_KEY, theme)
  } catch {
    // ignore storage errors
  }
}

export function initAppearance(): Appearance {
  const theme = readAppearance()
  applyAppearance(theme)
  return theme
}
