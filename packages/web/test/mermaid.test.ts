import { EditorSelection, EditorState } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MarkdownText } from '../src/agent/MarkdownText.tsx'
import { MarkdownPreview } from '../src/editor/MarkdownPreview.tsx'
import { MermaidDiagram } from '../src/editor/MermaidDiagram.tsx'
import { buildMermaidBlocks, describeDecorations, livePreview, setEditorFocused } from '../src/editor/livePreview.ts'
import { findMermaidBlocksInDoc, mermaidDownloadFilename, parseMermaidFenceInfo } from '../src/editor/mermaid.ts'
import { filterSlashCommands } from '../src/editor/slash.ts'

describe('mermaid fence parsing, Live Preview, Preview, and Agent chat rendering', () => {
  it('parses mermaid fence metadata case-insensitively and ignores other languages', () => {
    expect(parseMermaidFenceInfo('mermaid')).toEqual({ isMermaid: true })
    expect(parseMermaidFenceInfo('Mermaid title="系统架构"')).toEqual({ isMermaid: true, title: '系统架构' })
    expect(parseMermaidFenceInfo("MERMAID title='Flow'")).toEqual({ isMermaid: true, title: 'Flow' })
    expect(parseMermaidFenceInfo('typescript')).toEqual({ isMermaid: false })
    expect(parseMermaidFenceInfo('mermaidjs')).toEqual({ isMermaid: false })
  })

  it('finds closed backtick and tilde mermaid blocks and ignores unclosed fences', () => {
    const docText = [
      '# Diagram',
      '',
      '```mermaid title="流程图"',
      'flowchart TD',
      '  A --> B',
      '```',
      '',
      '~~~mermaid',
      'sequenceDiagram',
      '  Alice->>Bob: Hi',
      '~~~',
      '',
      '```mermaid',
      'graph LR',
      '  unclosed',
    ].join('\n')
    const blocks = findMermaidBlocksInDoc(EditorState.create({ doc: docText }).doc)
    expect(blocks).toHaveLength(2)
    expect(blocks[0]).toMatchObject({ title: '流程图', code: 'flowchart TD\n  A --> B' })
    expect(blocks[1]).toMatchObject({ code: 'sequenceDiagram\n  Alice->>Bob: Hi' })
  })

  it('replaces closed mermaid blocks off the cursor line and protects against Ctrl+A / drag selection', () => {
    const docText = '# 笔记\n\n```mermaid title="核心链路"\nflowchart TD\n  A --> B\n```\n\n结尾'
    const offState = EditorState.create({ doc: docText, selection: EditorSelection.cursor(docText.length) })
    const offInfos = describeDecorations(buildMermaidBlocks(offState, true))
    expect(offInfos).toHaveLength(1)
    expect(offInfos[0]).toMatchObject({ kind: 'mermaid', label: '核心链路' })

    const insideState = EditorState.create({ doc: docText, selection: EditorSelection.cursor(docText.indexOf('A --> B')) })
    expect(describeDecorations(buildMermaidBlocks(insideState, true))).toHaveLength(0)

    // Cross-block drag selection or Ctrl+A must NOT explode rendered diagrams into raw source.
    const selectAllState = EditorState.create({ doc: docText, selection: EditorSelection.range(0, docText.length) })
    expect(describeDecorations(buildMermaidBlocks(selectAllState, true))).toHaveLength(1)
  })

  it('keeps an actively edited mermaid block open across focus loss and collapses once cursor leaves', () => {
    const docText = '# 笔记\n\n```mermaid\nflowchart TD\n  A --> B\n```\n\n结尾'
    const mermaidDecos = (state: EditorState) => {
      const sets = state.facet(EditorView.decorations).filter(d => typeof d !== 'function')
      return sets.flatMap(set => describeDecorations(set)).filter(info => info.kind === 'mermaid')
    }

    let state = EditorState.create({ doc: docText, selection: EditorSelection.cursor(0), extensions: [livePreview()] })
    // Initially unfocused: rendered as a diagram widget.
    expect(mermaidDecos(state)).toHaveLength(1)

    // Focusing and placing collapsed cursor inside reveals raw Markdown source.
    const insidePos = docText.indexOf('A --> B')
    state = state.update({ selection: EditorSelection.cursor(insidePos), effects: setEditorFocused.of(true) }).state
    expect(mermaidDecos(state)).toHaveLength(0)

    // Focus loss (Ctrl+F / menu) keeps raw source open.
    state = state.update({ effects: setEditorFocused.of(false) }).state
    expect(mermaidDecos(state)).toHaveLength(0)

    // Selecting text inside revealed source keeps it open even while unfocused.
    state = state.update({ selection: EditorSelection.range(insidePos, insidePos + 7) }).state
    expect(mermaidDecos(state)).toHaveLength(0)

    // Moving cursor outside collapses cleanly back into the rendered diagram.
    state = state.update({ selection: EditorSelection.cursor(docText.length), effects: setEditorFocused.of(true) }).state
    expect(mermaidDecos(state)).toHaveLength(1)
  })

  it('renders MermaidDiagram in Read-only Preview with source offset attributes', () => {
    const md = '# 标题\n\n```mermaid title="状态机"\nstateDiagram-v2\n  [*] --> Active\n```\n'
    const html = renderToStaticMarkup(createElement(MarkdownPreview, { text: md, onOpenAnchor: () => undefined }))
    expect(html).toContain('data-testid="mermaid-block"')
    expect(html).toContain('状态机')
    expect(html).toContain('data-folio-src-from=')
    expect(html).toContain('data-folio-src-to=')
  })

  it('renders MermaidDiagram in Agent chat and shows a calm placeholder while streaming', () => {
    const md = '```mermaid\nflowchart LR\n  A --> B\n```'
    const html = renderToStaticMarkup(createElement(MarkdownText, { text: md, onOpenAnchor: () => undefined }))
    expect(html).toContain('data-testid="mermaid-block"')

    const streamingHtml = renderToStaticMarkup(createElement(MarkdownText, { text: md, streaming: true, onOpenAnchor: () => undefined }))
    expect(streamingHtml).toContain('data-testid="mermaid-streaming"')
  })

  it('provides the /mermaid slash command and sanitizes SVG export filenames', () => {
    const matches = filterSlashCommands('mermaid')
    expect(matches.some(item => item.id === 'mermaid')).toBe(true)
    const cmd = matches.find(item => item.id === 'mermaid')!
    expect(cmd.insert).toContain('```mermaid\n')
    expect(cmd.caretOffset).toBe('```mermaid\n'.length)

    expect(mermaidDownloadFilename('系统/架构:图')).toBe('系统-架构-图.svg')
    expect(mermaidDownloadFilename(undefined)).toBe('mermaid-diagram.svg')
  })

  it('localizes MermaidDiagram controls in both zh-CN and en-US', async () => {
    const { setLocale } = await import('../src/i18n/index.ts')
    try {
      setLocale('zh-CN')
      const zhHtml = renderToStaticMarkup(createElement(MermaidDiagram, { code: 'graph TD\nA-->B' }))
      expect(zhHtml).toContain('aria-label="复制源码"')
      expect(zhHtml).toContain('aria-label="导出 SVG"')
      expect(zhHtml).toContain('aria-label="查看源码"')
      expect(zhHtml).toContain('aria-label="放大查看"')

      setLocale('en-US')
      const enHtml = renderToStaticMarkup(createElement(MermaidDiagram, { code: 'graph TD\nA-->B' }))
      expect(enHtml).toContain('aria-label="Copy source"')
      expect(enHtml).toContain('aria-label="Export SVG"')
      expect(enHtml).toContain('aria-label="View source"')
      expect(enHtml).toContain('aria-label="Expand view"')
    } finally {
      setLocale('zh-CN')
    }
  })
})
