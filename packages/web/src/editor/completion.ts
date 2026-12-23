import { StateEffect, StateField } from '@codemirror/state'
import type { EditorState, Extension } from '@codemirror/state'
import { Decoration, EditorView, ViewPlugin, WidgetType, keymap } from '@codemirror/view'
import type { DecorationSet, ViewUpdate } from '@codemirror/view'
import { evaluateM3CompletionGate } from '@folio/protocol'
import type { EnabledFeatures } from '@folio/protocol'
import { findWidgetBlocksInDoc } from '../widget/widgetBlock.ts'
import { detectLatexCommandTrigger } from './latexQuickEdit.ts'
import { findMathAtPosition } from './math.ts'
import { detectSlashTrigger } from './slash.ts'
import { altBinding } from './altBinding.ts'

export interface GhostSuggestion {
  readonly pos: number
  readonly text: string
}

export interface CompletionRequest {
  readonly prefix: string
  readonly suffix: string
  readonly signal: AbortSignal
  /** Optional streaming callback invoked as incremental chunks arrive. */
  readonly onDelta?: (partialText: string) => void
}

export interface CompletionExtensionOptions {
  /** Master enable flag (default true when omitted for backward compatibility; UI passes user setting which defaults false). */
  readonly enabled?: boolean
  /** Backend feature snapshot; completion stays completely off unless gated ready. */
  readonly features: EnabledFeatures | null | undefined
  /** True when Folio's LearningPort is wired. */
  readonly learningPortReady?: boolean
  /** True only when the active driver is verified for single-turn no-tool isolated completion. */
  readonly singleTurnNoToolsVerified?: boolean
  /** Trigger mode: `'manual'` (`Alt-\` on demand) or `'auto'` (debounced typing). */
  readonly mode?: 'manual' | 'auto'
  /** Debounce delay before issuing an automatic completion call after typing. Default 450 ms. */
  readonly debounceMs?: number
  /** Whether auto-completion may trigger inside `$...$` math or ordinary fenced code blocks. Default true. */
  readonly inMathAndCode?: boolean
  /** Optional cache namespace key (e.g. scope + active study source) to separate LRU entries. */
  readonly cacheKey?: string
  /** Maximum characters of prefix/suffix sent to `_folio/complete`. */
  readonly maxPrefixChars?: number
  readonly maxSuffixChars?: number
  /** Async provider calling `ai/complete` over the gateway. */
  readonly fetchSuggestion: (request: CompletionRequest) => Promise<string | null>
}

export const setGhostText = StateEffect.define<GhostSuggestion | null>()

class GhostTextWidget extends WidgetType {
  readonly text: string
  constructor(text: string) {
    super()
    this.text = text
  }
  override eq(other: GhostTextWidget): boolean {
    return other.text === this.text
  }
  toDOM(): HTMLElement {
    const span = document.createElement('span')
    span.className = 'cm-ghost-text'
    span.setAttribute('aria-hidden', 'true')
    span.dataset['testid'] = 'cm-ghost-text'
    span.textContent = this.text
    return span
  }
  override ignoreEvent(): boolean {
    return true
  }
}

export const ghostTextField = StateField.define<GhostSuggestion | null>({
  create: () => null,
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setGhostText)) return effect.value
    }
    if (value !== null && tr.docChanged) {
      // Smooth type-through: if the user typed the exact prefix of the active ghost text, advance without flicker.
      let matchedAdvance: GhostSuggestion | null = null
      let changeCount = 0
      tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
        changeCount += 1
        if (changeCount === 1 && fromA === value.pos && toA === value.pos) {
          const text = inserted.toString()
          if (text.length > 0 && value.text.startsWith(text)) {
            const rest = value.text.slice(text.length)
            matchedAdvance = rest.length > 0 ? { pos: value.pos + text.length, text: rest } : null
          }
        }
      })
      if (changeCount === 1 && matchedAdvance !== null) return matchedAdvance
      return null
    }
    if (value !== null && tr.selection !== undefined) {
      return null
    }
    return value
  },
  provide: field =>
    EditorView.decorations.from(field, (suggestion): DecorationSet => {
      if (suggestion === null || suggestion.text.length === 0) return Decoration.none
      return Decoration.set([
        Decoration.widget({
          widget: new GhostTextWidget(suggestion.text),
          side: 1,
        }).range(suggestion.pos),
      ])
    }),
})

export function currentGhostText(state: EditorState): GhostSuggestion | null {
  return state.field(ghostTextField, false) ?? null
}

/** Splits the next word / CJK phrase / punctuation token for partial ghost-text acceptance (`Mod-ArrowRight`). */
export function nextGhostChunk(text: string): string {
  if (text.length === 0) return ''
  const match = /^(\s*(?:[\u4e00-\u9fff]{1,4}|[A-Za-z0-9_]+|[^\s\u4e00-\u9fffA-Za-z0-9_]+))/.exec(text)
  return match?.[1] ?? text.slice(0, 1)
}

/** Accepts the active ghost suggestion into the document at its anchor position. Returns true if accepted. */
export function acceptGhostText(view: EditorView): boolean {
  const suggestion = currentGhostText(view.state)
  if (suggestion === null || suggestion.text.length === 0) return false
  view.dispatch({
    changes: { from: suggestion.pos, to: suggestion.pos, insert: suggestion.text },
    selection: { anchor: suggestion.pos + suggestion.text.length },
    effects: setGhostText.of(null),
  })
  return true
}

/** Accepts only the next word/phrase of the active ghost suggestion, keeping the remaining tail visible. */
export function acceptGhostWord(view: EditorView): boolean {
  const suggestion = currentGhostText(view.state)
  if (suggestion === null || suggestion.text.length === 0) return false
  const chunk = nextGhostChunk(suggestion.text)
  if (chunk.length === 0) return false
  const rest = suggestion.text.slice(chunk.length)
  view.dispatch({
    changes: { from: suggestion.pos, to: suggestion.pos, insert: chunk },
    selection: { anchor: suggestion.pos + chunk.length },
    effects: setGhostText.of(rest.length > 0 ? { pos: suggestion.pos + chunk.length, text: rest } : null),
  })
  return true
}

/** Dismisses the active ghost suggestion without altering document text. Returns true if a suggestion was cleared. */
export function dismissGhostText(view: EditorView): boolean {
  const suggestion = currentGhostText(view.state)
  if (suggestion === null) return false
  view.dispatch({ effects: setGhostText.of(null) })
  return true
}

/** Determines whether auto-completion should stay silent at `pos` (manual `Alt-\` can still override). */
export function shouldSuppressAutoCompletion(
  state: EditorState,
  pos: number,
  options: { inMathAndCode?: boolean } = {},
): boolean {
  if (!state.selection.main.empty) return true
  if (detectSlashTrigger(state, pos) !== null) return true
  if (detectLatexCommandTrigger(state, pos) !== null) return true

  const line = state.doc.lineAt(pos)
  const rel = pos - line.from
  const before = line.text.slice(0, rel)
  const after = line.text.slice(rel)

  // Avoid triggering inside a word or right before CJK/alphanumeric text.
  if (after.length > 0 && /^[A-Za-z0-9_\u4e00-\u9fff]/.test(after)) return true
  // Avoid triggering inside a `folio://` anchor URL.
  if (/folio:\/\/[^\s)]*$/.test(before)) return true

  // Never auto-trigger inside ` ```folio-widget ` HTML/JS blocks.
  for (const wb of findWidgetBlocksInDoc(state.doc)) {
    if (pos >= wb.openFrom && pos <= wb.closeTo) return true
  }

  if (options.inMathAndCode === false) {
    if (findMathAtPosition(state.doc, pos) !== null) return true
    let inFence = false
    for (let n = 1; n <= line.number; n++) {
      if (/^\s*(?:`{3,}|~{3,})/.test(state.doc.line(n).text)) inFence = !inFence
    }
    if (inFence) return true
  }

  return false
}

/** Pure CodeMirror 6 ghost-text state + Tab / Mod-ArrowRight / Escape keymap (mounted inside `completionSlot`). */
export function ghostTextExtension(): Extension {
  return [
    ghostTextField,
    keymap.of([
      { key: 'Tab', run: acceptGhostText },
      { key: 'Mod-ArrowRight', run: acceptGhostWord },
      { key: 'Escape', run: dismissGhostText },
    ]),
  ]
}

const MAX_CACHE_ENTRIES = 16

/**
 * M3 Tab completion extension strictly gated on `evaluateM3CompletionGate(features)` and `enabled`.
 * Returns `[]` (completely inactive: zero listeners, timers, or requests) whenever disabled or
 * the backend has not been verified for safe tool-free completion.
 */
export function createCompletionExtension(options: CompletionExtensionOptions): Extension {
  if (options.enabled === false) return []
  const gate = evaluateM3CompletionGate(options.features, {
    learningPortReady: options.learningPortReady,
    singleTurnNoToolsVerified: options.singleTurnNoToolsVerified,
  })
  if (!gate.ready) return []

  const mode = options.mode ?? 'manual'
  const debounceMs = options.debounceMs ?? 450
  const maxPrefix = options.maxPrefixChars ?? 2000
  const maxSuffix = options.maxSuffixChars ?? 500
  const inMathAndCode = options.inMathAndCode !== false
  const cacheNamespace = options.cacheKey ?? ''
  const cache = new Map<string, string>()
  let activeAbort: AbortController | undefined

  const readCache = (key: string): string | undefined => {
    const hit = cache.get(key)
    if (hit === undefined) return undefined
    cache.delete(key)
    cache.set(key, hit)
    return hit
  }

  const writeCache = (key: string, value: string): void => {
    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(key, value)
  }

  const triggerNow = (view: EditorView, manual = true): boolean => {
    if (view.composing) return false
    const selection = view.state.selection.main
    if (!selection.empty) return false
    const head = selection.head
    if (!manual && shouldSuppressAutoCompletion(view.state, head, { inMathAndCode })) return false
    const prefix = view.state.sliceDoc(Math.max(0, head - maxPrefix), head)
    const suffix = view.state.sliceDoc(head, Math.min(view.state.doc.length, head + maxSuffix))
    if (prefix.trim().length === 0) return false

    const key = `${cacheNamespace}|${prefix.slice(-200)}|${suffix.slice(0, 60)}`
    const cached = readCache(key)
    if (cached !== undefined && cached.length > 0) {
      view.dispatch({ effects: setGhostText.of({ pos: head, text: cached }) })
      return true
    }

    activeAbort?.abort()
    const controller = new AbortController()
    activeAbort = controller
    void options
      .fetchSuggestion({
        prefix,
        suffix,
        signal: controller.signal,
        onDelta: partial => {
          if (controller.signal.aborted || partial.length === 0) return
          if (view.state.selection.main.head !== head) return
          view.dispatch({ effects: setGhostText.of({ pos: head, text: partial }) })
        },
      })
      .then(text => {
        if (controller.signal.aborted || text === null || text.length === 0) return
        writeCache(key, text)
        if (view.state.selection.main.head !== head) return
        view.dispatch({ effects: setGhostText.of({ pos: head, text }) })
      })
      .catch(() => undefined)
    return true
  }

  const driver = ViewPlugin.fromClass(
    class {
      timer: ReturnType<typeof setTimeout> | undefined

      update(update: ViewUpdate): void {
        if (!update.docChanged) {
          if (update.selectionSet) this.cancel()
          return
        }
        if (mode !== 'auto' || update.view.composing) {
          this.cancel()
          return
        }
        const selection = update.state.selection.main
        if (!selection.empty) {
          this.cancel()
          return
        }
        // If type-through kept an active ghost suggestion, do not re-fetch.
        if (currentGhostText(update.state) !== null) return
        this.schedule(update.view, selection.head)
      }

      schedule(view: EditorView, pos: number): void {
        this.cancel()
        this.timer = setTimeout(() => {
          this.timer = undefined
          if (view.state.selection.main.head !== pos || !view.state.selection.main.empty) return
          triggerNow(view, false)
        }, debounceMs)
      }

      cancel(): void {
        if (this.timer !== undefined) {
          clearTimeout(this.timer)
          this.timer = undefined
        }
        if (activeAbort !== undefined) {
          activeAbort.abort()
          activeAbort = undefined
        }
      }

      destroy(): void {
        this.cancel()
      }
    },
  )

  return [
    ghostTextExtension(),
    keymap.of([altBinding('\\', 'Backslash', view => triggerNow(view, true))]),
    driver,
  ]
}
