import { isTextInput } from '../lib/keys.ts'
import { keyTargetIgnored } from './videoHelpers.ts'

export type PlayerShortcut =
  | { readonly type: 'insertTime' | 'togglePlay' | 'toggleSubtitle' | 'toggleFullscreen' | 'toggleBookmark' | 'toggleMute' | 'openSearch' }
  /** Moves the playhead by a fixed number of seconds. */
  | { readonly type: 'seekBy'; readonly seconds: number }
  /** Moves the playhead by the step chosen in the menu. */
  | { readonly type: 'step' | 'changeRate'; readonly direction: 1 | -1 }
  | { readonly type: 'changeVolume'; readonly by: number }

type ShortcutKey = Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'repeat'>

const PLAIN_KEYS: Readonly<Record<string, PlayerShortcut>> = {
  ' ': { type: 'togglePlay' },
  k: { type: 'togglePlay' },
  arrowleft: { type: 'seekBy', seconds: -5 },
  arrowright: { type: 'seekBy', seconds: 5 },
  j: { type: 'step', direction: -1 },
  l: { type: 'step', direction: 1 },
  arrowup: { type: 'changeVolume', by: 0.05 },
  arrowdown: { type: 'changeVolume', by: -0.05 },
  '[': { type: 'changeRate', direction: -1 },
  ']': { type: 'changeRate', direction: 1 },
  c: { type: 'toggleSubtitle' },
  f: { type: 'toggleFullscreen' },
  b: { type: 'toggleBookmark' },
  m: { type: 'toggleMute' },
}

/** What a key press asks the player to do, regardless of where the focus is. */
export function shortcutFor(event: ShortcutKey): PlayerShortcut | undefined {
  if (event.repeat) return undefined
  const key = event.key.toLowerCase()
  const command = event.ctrlKey || event.metaKey
  if (event.altKey) {
    // Option+T types `†` on macOS, so the physical key decides when the result is not a letter.
    const isT = key === 't' || (event.code === 'KeyT' && !/^[a-z]$/.test(key))
    return isT && !command ? { type: 'insertTime' } : undefined
  }
  if (command) return key === 'f' && !event.shiftKey ? { type: 'openSearch' } : undefined
  return event.shiftKey || !Object.hasOwn(PLAIN_KEYS, key) ? undefined : PLAIN_KEYS[key]
}

/**
 * Whether the focused element leaves the key to the player. Most shortcuts work while the player's tab
 * is active and no control has focus. `insertTime` needs the focus inside the player; `openSearch` also takes
 * the key when nothing has the focus, as after a click on one of the player's buttons.
 */
export function shortcutAllowed(shortcut: PlayerShortcut, target: EventTarget | null, player: HTMLElement | null): boolean {
  const inside = player !== null && target instanceof Node && player.contains(target)
  if (shortcut.type === 'insertTime') {
    return inside && !isTextInput(target) && !(target instanceof HTMLElement && target.closest('dialog') !== null)
  }
  if (keyTargetIgnored(target)) return false
  return shortcut.type !== 'openSearch' || inside || target === document.body
}
