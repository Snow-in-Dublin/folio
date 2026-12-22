import type { KeyboardEvent } from 'react'

/** True while an IME composition (e.g. Chinese Pinyin) is active on the key event. */
export function isImeComposing(event: Pick<KeyboardEvent, 'nativeEvent' | 'keyCode'>): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}
