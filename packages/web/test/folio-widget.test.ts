import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownText } from '../src/agent/MarkdownText.tsx'
import { buildWidgetBlocks, describeDecorations, livePreview, setEditorFocused } from '../src/editor/livePreview.ts'
import { pluginTabId, pluginTabKeyOf } from '../src/state/editorGroups.ts'
import { findWidgetBlocksInDoc, getCachedWidgetHeight, parseWidgetFenceInfo, setCachedWidgetHeight } from '../src/widget/widgetBlock.ts'

describe('folio-widget parsing, Live Preview, and chat rendering', () => {
  it('parses folio-widget fence metadata and ignores ordinary code fences', () => {
    expect(parseWidgetFenceInfo('folio-widget title="泰勒展开" height="320"')).toEqual({
      isWidget: true,
      title: '泰勒展开',
      height: 320,
    })
    expect(parseWidgetFenceInfo('folio-widget')).toEqual({ isWidget: true })
    expect(parseWidgetFenceInfo('typescript')).toEqual({ isWidget: false })
  })

  it('replaces closed folio-widget blocks off the cursor line and reveals source when cursor enters', () => {
    const docText = '# 笔记\n\n```folio-widget title="动态公式"\n<div data-latex="E=mc^2"></div>\n```\n\n结尾'
    const blocks = findWidgetBlocksInDoc(EditorState.create({ doc: docText }).doc)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ title: '动态公式', html: '<div data-latex="E=mc^2"></div>' })

    const offState = EditorState.create({ doc: docText, selection: EditorSelection.cursor(docText.length) })
    const offInfos = describeDecorations(buildWidgetBlocks(offState, true))
    expect(offInfos).toHaveLength(1)
    expect(offInfos[0]).toMatchObject({ kind: 'widget', label: '动态公式' })

    const insideState = EditorState.create({ doc: docText, selection: EditorSelection.cursor(docText.indexOf('data-latex')) })
    expect(describeDecorations(buildWidgetBlocks(insideState, true))).toHaveLength(0)

    // Cross-block drag selection or Ctrl+A must NOT explode a rendered widget into raw HTML.
    const selectAllState = EditorState.create({ doc: docText, selection: EditorSelection.range(0, docText.length) })
    expect(describeDecorations(buildWidgetBlocks(selectAllState, true))).toHaveLength(1)
  })

  it('keeps an actively edited widget source open across focus loss and collapses once selection leaves', () => {
    const docText = '# 笔记\n\n```folio-widget title="实验"\n<div>ok</div>\n```\n\n结尾'
    const widgetDecos = (state: EditorState) => {
      const sets = state.facet(EditorView.decorations).filter(d => typeof d !== 'function')
      return sets.flatMap(set => describeDecorations(set)).filter(info => info.kind === 'widget')
    }

    let state = EditorState.create({ doc: docText, selection: EditorSelection.cursor(0), extensions: [livePreview()] })
    // Initially unfocused: widget is rendered.
    expect(widgetDecos(state)).toHaveLength(1)

    // Focus and place collapsed cursor inside the widget (e.g. clicking 源码): source is revealed.
    const insidePos = docText.indexOf('<div>ok</div>')
    state = state.update({ selection: EditorSelection.cursor(insidePos), effects: setEditorFocused.of(true) }).state
    expect(widgetDecos(state)).toHaveLength(0)

    // Losing focus (e.g. Ctrl+F search input or context menu) keeps the source open.
    state = state.update({ effects: setEditorFocused.of(false) }).state
    expect(widgetDecos(state)).toHaveLength(0)

    // Selecting text inside the revealed source keeps it open even when unfocused.
    state = state.update({ selection: EditorSelection.range(insidePos, insidePos + 5) }).state
    expect(widgetDecos(state)).toHaveLength(0)

    // Moving cursor outside the block collapses it cleanly back into a rendered widget.
    state = state.update({ selection: EditorSelection.cursor(docText.length), effects: setEditorFocused.of(true) }).state
    expect(widgetDecos(state)).toHaveLength(1)
  })

  it('caches measured widget heights in a bounded map', () => {
    const html = '<div>height-cache-test</div>'
    setCachedWidgetHeight(html, 412)
    expect(getCachedWidgetHeight(html)).toBe(412)
    setCachedWidgetHeight(html, Number.NaN)
    expect(getCachedWidgetHeight(html)).toBe(412)
  })

  it('renders folio-widget in Agent chat inside an isolated sandbox iframe without allow-same-origin', () => {
    const md = '```folio-widget\n<div data-latex="x^2"></div>\n```'
    const html = renderToStaticMarkup(MarkdownText({ text: md, onOpenAnchor: () => undefined }))
    expect(html).toContain('data-testid="folio-widget-frame"')
    expect(html).toContain('src="/sandbox/widget"')
    expect(html).toContain('sandbox="allow-scripts"')
    expect(html).not.toContain('allow-same-origin')

    const streamingHtml = renderToStaticMarkup(MarkdownText({ text: md, streaming: true, onOpenAnchor: () => undefined }))
    expect(streamingHtml).toContain('data-testid="folio-widget-streaming"')
  })
})

describe('FolioWidgetFrame i18n and fence edge cases', () => {
  it('renders localized widget controls in both zh-CN and en-US', async () => {
    const { setLocale } = await import('../src/i18n/index.ts')
    const { createElement } = await import('react')
    const { FolioWidgetFrame } = await import('../src/widget/FolioWidgetFrame.tsx')
    try {
      setLocale('zh-CN')
      const zhHtml = renderToStaticMarkup(createElement(FolioWidgetFrame, { html: '<div>ok</div>' }))
      expect(zhHtml).toContain('交互视图')
      expect(zhHtml).toContain('aria-label="重新运行"')

      setLocale('en-US')
      const enHtml = renderToStaticMarkup(createElement(FolioWidgetFrame, { html: '<div>ok</div>' }))
      expect(enHtml).toContain('Interactive view')
      expect(enHtml).toContain('aria-label="Re-run"')
    } finally {
      setLocale('zh-CN')
    }
  })

  it('ignores unclosed folio-widget fences in documents', () => {
    const unclosed = '# Note\n\n```folio-widget title="Broken"\n<div>no closing fence'
    expect(findWidgetBlocksInDoc(EditorState.create({ doc: unclosed }).doc)).toHaveLength(0)
  })
})

describe('plugin custom tab ids', () => {
  it('round-trips plugin tab keys cleanly', () => {
    const id = pluginTabId('my-plugin', 'dashboard')
    expect(pluginTabKeyOf(id)).toEqual({ pluginId: 'my-plugin', tabId: 'dashboard' })
    expect(pluginTabKeyOf('notes/foo.md')).toBeUndefined()
  })
})
