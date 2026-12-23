/** macOS and iPadOS, where Cmd takes the place of Ctrl. */
export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

const MAC_MODIFIERS = [['Alt', '⌥'], ['Shift', '⇧'], ['Ctrl', '⌘']] as const

/** Writes the shortcuts in a text (`Ctrl+Shift+P`) the way the platform does (`⇧⌘P` on macOS). */
export function formatKeys(text: string, mac = IS_MAC): string {
  if (!mac) return text
  return text.replace(/((?:\b(?:Ctrl|Alt|Shift)\+)+)(?=(点击|click)?)/gi, (_match, run: string, click: string | undefined) => {
    const lower = run.toLowerCase()
    const symbols = MAC_MODIFIERS.filter(([name]) => lower.includes(name.toLowerCase())).map(([, symbol]) => symbol).join('')
    return click === undefined ? symbols : `${symbols} `
  })
}

/**
 * Whether the letter or symbol key `char` was pressed. Option changes the typed character on
 * macOS (Option+B gives `∫`), so shortcuts with Alt fall back to the physical key when `key` is
 * not an ASCII letter and the combo is not Windows AltGr (`Ctrl+Alt`).
 */
export function isKey(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'altKey'> & { readonly ctrlKey?: boolean },
  char: string,
  code: string,
  mac = IS_MAC,
): boolean {
  if (event.key.toLowerCase() === char) return true
  if (!event.altKey) return false
  if (!mac && event.ctrlKey === true) return false
  return !/^[a-z]$/i.test(event.key) && event.code === code
}

/** Whether typing goes into the element: inputs, text areas and editable content. */
export function isTextInput(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
}
