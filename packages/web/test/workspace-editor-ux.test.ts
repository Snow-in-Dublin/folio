import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { appendInlineMarkdown, buildLivePreview, describeDecorations, markdownSupport } from '../src/editor/livePreview.ts'
import { detectSlashTrigger, filterSlashCommands } from '../src/editor/slash.ts'
import { anchorChipTitle } from '../src/lib/anchors.ts'
import { setMessages } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'

setMessages(zhCN)

function stateAt(doc: string, cursor = doc.length): EditorState {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [markdownSupport()],
  })
  ensureSyntaxTree(state, state.doc.length, 5000)
  return state
}

describe('slash command detection and filtering', () => {
  it('triggers at line start or after whitespace and captures query', () => {
    const start = stateAt('/')
    expect(detectSlashTrigger(start)).toEqual({ from: 0, to: 1, query: '' })

    const withQuery = stateAt('hello /tab')
    expect(detectSlashTrigger(withQuery)).toEqual({ from: 6, to: 10, query: 'tab' })
    expect(filterSlashCommands('tab').map(i => i.id)).toContain('table')
    expect(filterSlashCommands('公式').map(i => i.id)).toContain('math')
  })

  it('ignores slashes inside URLs, words, fenced code blocks, and inline code', () => {
    expect(detectSlashTrigger(stateAt('https://example.com/path'))).toBeNull()
    expect(detectSlashTrigger(stateAt('foo/bar'))).toBeNull()
    expect(detectSlashTrigger(stateAt('```\n/h1\n```', 7))).toBeNull()
    expect(detectSlashTrigger(stateAt('`/code`', 4))).toBeNull()
  })

  it('does not trigger when a non-empty range is selected', () => {
    const state = EditorState.create({
      doc: '/h1',
      selection: EditorSelection.range(0, 3),
      extensions: [markdownSupport()],
    })
    ensureSyntaxTree(state, state.doc.length, 5000)
    expect(detectSlashTrigger(state)).toBeNull()
  })
})

describe('multiline math card states and clean anchor tooltips', () => {
  it('applies collapsed open/close card classes when cursor is outside the block', () => {
    const doc = '$$\nA v = \\lambda v\n$$\n\nend'
    const state = stateAt(doc, doc.length)
    const tree = ensureSyntaxTree(state, doc.length, 5000)!
    const inactive = describeDecorations(buildLivePreview(state, [{ from: 0, to: doc.length }], tree))
    const classes = inactive.filter(i => i.kind === 'line').map(i => i.className)
    expect(classes).toContain('cm-lp-mathblock-open')
    expect(classes).toContain('cm-lp-mathblock-close')
    expect(classes).not.toContain('cm-lp-mathblock-active')
    expect(inactive.filter(i => i.kind === 'mark' && i.className === 'cm-lp-mathfence-hidden')).toHaveLength(2)

    const insideState = stateAt(doc, 5)
    const insideTree = ensureSyntaxTree(insideState, doc.length, 5000)!
    const active = describeDecorations(buildLivePreview(insideState, [{ from: 0, to: doc.length }], insideTree))
    const activeClasses = active.filter(i => i.kind === 'line').map(i => i.className)
    expect(activeClasses).toContain('cm-lp-mathblock-active')
    expect(activeClasses).toContain('cm-lp-mathblock-open-active')
    expect(active.filter(i => i.kind === 'mark' && i.className === 'cm-lp-marker')).toHaveLength(2)
  })

  it('never leaks raw folio:// URI syntax in anchor tooltips', () => {
    const tip = anchorChipTitle({ kind: 'time', materialId: 'lec01', t: 8, end: 16 })
    expect(tip).toContain('点击跳转播放器')
    expect(tip).not.toContain('folio://')
    const pageTip = anchorChipTitle({ kind: 'page', materialId: 'book1', page: 42 })
    expect(pageTip).toContain('阅读器')
    expect(pageTip).not.toContain('folio://')
  })
})

describe('table inline markdown DOM rendering (no raw innerHTML)', () => {
  it('renders math, bold, highlight, inline code, safe links, and escapes unsafe schemes', () => {
    // Minimal DOM stub for Node Vitest environment without jsdom.
    interface FakeEl {
      tag: string
      className: string
      href?: string
      textContent: string
      attributes: Record<string, string>
      children: Array<FakeEl | { kind: 'text'; textContent: string }>
      appendChild(child: FakeEl | { kind: 'text'; textContent: string }): void
      append(...items: Array<FakeEl | { kind: 'text'; textContent: string }>): void
      setAttribute(k: string, v: string): void
      addEventListener(): void
      title: string
    }
    const mk = (tag: string): FakeEl => ({
      tag,
      className: '',
      textContent: '',
      title: '',
      attributes: {},
      children: [],
      appendChild(c) { this.children.push(c) },
      append(...items) { this.children.push(...items) },
      setAttribute(k, v) { this.attributes[k] = v },
      addEventListener() {},
    })
    const fakeDoc = {
      createElement: (tag: string) => mk(tag),
      createTextNode: (textContent: string) => ({ kind: 'text' as const, textContent }),
    } as unknown as Document

    const root = mk('td')
    appendInlineMarkdown(
      fakeDoc,
      root as unknown as Node,
      '**粗体** `x` ==重点== $\\lambda_i$ [好链](https://example.com) [坏链](javascript:alert(1)) <script>',
      () => undefined,
    )

    const tags = root.children.map(c => ('tag' in c ? c.tag : '#text'))
    expect(tags).toEqual(['strong', '#text', 'code', '#text', 'mark', '#text', 'span', '#text', 'a', '#text', '#text', '#text'])
    const mathEl = root.children[6] as FakeEl
    expect(mathEl.attributes['role']).toBe('math')
    const safeLink = root.children[8] as FakeEl
    expect(safeLink.href).toBe('https://example.com')
    expect((root.children[10] as { textContent: string }).textContent).toBe('坏链')
    expect((root.children[11] as { textContent: string }).textContent).toContain('<script>')
  })
})
