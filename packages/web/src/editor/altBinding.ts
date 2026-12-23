import type { Command, KeyBinding } from '@codemirror/view'
import { isKey } from '../lib/keys.ts'

/** An `Alt` shortcut that also works on macOS, where CodeMirror leaves Option combinations to typing. */
export function altBinding(char: string, code: string, run: Command): KeyBinding {
  return {
    key: `Alt-${char}`,
    run,
    any: (view, event) => event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && isKey(event, char, code) && run(view),
  }
}
