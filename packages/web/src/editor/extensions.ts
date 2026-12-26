import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { markdownKeymap } from '@codemirror/lang-markdown'
import { foldGutter, foldKeymap } from '@codemirror/language'
import { search, searchKeymap } from '@codemirror/search'
import { Annotation, Compartment, EditorSelection, EditorState } from '@codemirror/state'
import type { Extension } from '@codemirror/state'
import { drawSelection, EditorView, highlightActiveLine, keymap } from '@codemirror/view'
import type { KeyBinding, ViewUpdate } from '@codemirror/view'
import { getEditorPhrases, t } from '../i18n/index.ts'
import { acceptGhostText } from './completion.ts'
import { anchorOpener, docPathFacet, livePreview, markdownSupport, mathOpener, openAnchorAtCursor } from './livePreview.ts'
import type { AnchorOpener, MathOpener } from './livePreview.ts'
import { workbenchTheme } from './theme.ts'
import { altBinding } from './altBinding.ts'

/** Marks transactions that replace the document from disk: they are not user edits. */
export const externalChange = Annotation.define<boolean>()

/**
 * Extension point for later milestones. The Tab ghost-text completion (M3) goes in here:
 * `view.dispatch({ effects: completionSlot.reconfigure(ghostTextExtension) })`, with the
 * `.cm-ghost-text` class already themed (text/ghost). Nothing is installed in M1b.
 */
export const completionSlot = new Compartment()

/** Dynamic slot for CodeMirror 6 extensions registered by trusted plugins (`editor:extend`). */
export const pluginExtensionsSlot = new Compartment()

/** Dynamic slot for custom inline image widgets registered by trusted plugins (`editor:extend`). */
export const pluginImageWidgetsSlot = new Compartment()

/** Dynamic slot for CodeMirror UI phrases so live locale switches update open editors. */
export const phrasesSlot = new Compartment()

export interface CursorPosition {
  /** 1-based */
  line: number
  /** 1-based */
  col: number
}

export interface EditorHandlers {
  /** The user changed the document (not a reload from disk). */
  onUserEdit(): void
  onSave(): void
  onCursor(position: CursorPosition): void
  /** The current selection, so an insert from another tab can replace it. */
  onSelection?(from: number, to: number): void
  /** Notifies generic editor observers of CodeMirror document/layout/viewport transactions. */
  onDocUpdate?(update: ViewUpdate): void
  onOpenAnchor: AnchorOpener
  onOpenMath?: MathOpener
  onQuickMathShortcut?: () => void
}

export interface EditorStateOptions {
  /** Read lazily, so a cached state keeps working when the component re-renders with new callbacks. */
  handlers: () => EditorHandlers
  /** Markdown source with live preview; otherwise plain text. */
  markdown: boolean
  /** Accessible name of the text area. */
  label: string
  /** Workspace-relative path of the active document (for resolving relative image previews). */
  docPath?: string | undefined
  /** CSP nonce for the `<style>` elements CodeMirror adds. */
  nonce?: string | undefined
  /** Caret offset to start at. */
  caret?: number
}

export function cursorPosition(state: EditorState): CursorPosition {
  const head = state.selection.main.head
  const line = state.doc.lineAt(head)
  return { line: line.number, col: head - line.from + 1 }
}

/** Tab accepts ghost-text completion first when active, skips during IME composition, else indents/outdents. */
export const smartTabBinding: KeyBinding = {
  key: 'Tab',
  run: view => {
    if (view.composing) return false
    if (acceptGhostText(view)) return true
    return indentWithTab.run?.(view) ?? false
  },
  shift: view => {
    if (view.composing) return false
    return indentWithTab.shift?.(view) ?? false
  },
}

const safeMarkdownKeymap: KeyBinding[] = markdownKeymap.map(binding => ({
  ...binding,
  run: view => {
    if (view.composing) return false
    return binding.run?.(view) ?? false
  },
}))

function toggleInlineWrap(view: EditorView, marker: string): boolean {
  if (view.composing) return false
  const range = view.state.selection.main
  const selected = view.state.sliceDoc(range.from, range.to)
  const mLen = marker.length
  const before = range.from >= mLen ? view.state.sliceDoc(range.from - mLen, range.from) : ''
  const after = range.to + mLen <= view.state.doc.length ? view.state.sliceDoc(range.to, range.to + mLen) : ''
  if (before === marker && after === marker) {
    view.dispatch({
      changes: [
        { from: range.from - mLen, to: range.from, insert: '' },
        { from: range.to, to: range.to + mLen, insert: '' },
      ],
      selection: EditorSelection.range(range.from - mLen, range.to - mLen),
    })
    return true
  }
  const insert = `${marker}${selected}${marker}`
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: range.empty
      ? EditorSelection.cursor(range.from + mLen)
      : EditorSelection.range(range.from + mLen, range.from + mLen + selected.length),
  })
  return true
}

function insertMarkdownLink(view: EditorView): boolean {
  if (view.composing) return false
  const range = view.state.selection.main
  const selected = view.state.sliceDoc(range.from, range.to)
  const label = selected || t('ed2.linkText')
  const insert = `[${label}](url)`
  const urlStart = range.from + label.length + 3
  view.dispatch({
    changes: { from: range.from, to: range.to, insert },
    selection: EditorSelection.range(urlStart, urlStart + 3),
  })
  return true
}

const markdownFormattingKeymap: KeyBinding[] = [
  { key: 'Mod-b', preventDefault: true, run: view => toggleInlineWrap(view, '**') },
  { key: 'Mod-i', preventDefault: true, run: view => toggleInlineWrap(view, '*') },
  { key: 'Mod-k', preventDefault: true, run: insertMarkdownLink },
  altBinding('h', 'KeyH', view => toggleInlineWrap(view, '==')),
]

export function createEditorState(doc: string, options: EditorStateOptions): EditorState {
  const { handlers } = options
  let editedDuringComposition = false
  const extensions: Extension[] = [
    history(),
    drawSelection(),
    highlightActiveLine(),
    EditorView.lineWrapping,
    search({ top: true }),
    phrasesSlot.of(EditorState.phrases.of(getEditorPhrases())),
    keymap.of([
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          handlers().onSave()
          return true
        },
      },
      // Keyboard route to the anchor chips (they turn into source on the cursor line); falls through to "insert blank line".
      { key: 'Mod-Enter', run: openAnchorAtCursor },
      ...(options.markdown
        ? [
            {
              key: 'Mod-Shift-m',
              preventDefault: true,
              run: () => {
                handlers().onQuickMathShortcut?.()
                return true
              },
            },
            ...markdownFormattingKeymap,
            ...safeMarkdownKeymap,
          ]
        : []),
      smartTabBinding,
      ...foldKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...defaultKeymap,
    ]),
    ...(options.markdown ? [foldGutter()] : []),
    workbenchTheme,
    EditorView.contentAttributes.of({ 'aria-label': options.label, spellcheck: 'false' }),
    anchorOpener.of((anchor, label) => handlers().onOpenAnchor(anchor, label)),
    mathOpener.of((pos, latex, display) => handlers().onOpenMath?.(pos, latex, display)),
    docPathFacet.of(options.docPath),
    EditorView.domEventHandlers({
      compositionend: () => {
        if (!editedDuringComposition) return
        editedDuringComposition = false
        handlers().onUserEdit()
      },
    }),
    EditorView.updateListener.of(update => {
      if (update.docChanged && !update.transactions.some(tr => tr.annotation(externalChange) === true)) {
        if (update.view.composing) editedDuringComposition = true
        else {
          editedDuringComposition = false
          handlers().onUserEdit()
        }
      }
      if (update.docChanged || update.viewportChanged || update.geometryChanged) {
        handlers().onDocUpdate?.(update)
      }
      if (update.selectionSet || update.docChanged) {
        handlers().onCursor(cursorPosition(update.state))
        const range = update.state.selection.main
        handlers().onSelection?.(range.from, range.to)
      }
    }),
    completionSlot.of([]),
    pluginExtensionsSlot.of([]),
    pluginImageWidgetsSlot.of([]),
  ]
  if (options.markdown) extensions.push(markdownSupport(), livePreview())
  if (options.nonce !== undefined) extensions.push(EditorView.cspNonce.of(options.nonce))
  const caret = Math.min(Math.max(options.caret ?? 0, 0), doc.length)
  return EditorState.create({ doc, selection: EditorSelection.cursor(caret), extensions })
}
