import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { DiffView } from '../src/agent/DiffView.tsx'
import { MarkdownText, nodeText, urlTransform } from '../src/agent/MarkdownText.tsx'
import { permissionTitle } from '../src/agent/PermissionCard.tsx'
import { displayToolTitle, inputSummary, toolVerb, workspaceRelative } from '../src/agent/ToolCards.tsx'
import { presetSelect } from '../src/agent/config.ts'
import { readerContextFor } from '../src/agent/useChat.ts'
import { MessageList, toBlocks } from '../src/agent/MessageList.tsx'
import { anchorChipLabel, anchorOpenMessage, parseAnchorHref } from '../src/lib/anchors.ts'
import type { ChatItem } from '../src/agent/reducer.ts'
import type { ConfigOption } from '../src/gateway/types.ts'

const markdown = (text: string): string => renderToStaticMarkup(createElement(MarkdownText, { text, onOpenAnchor: vi.fn() }))

describe('anchors in chat Markdown', () => {
  it('renders folio:// links as chips, with the kind and the label', () => {
    const html = markdown('see [12:30](folio://m/demo?t=750) and [第 42 页](folio://m/demo-book?page=42)')
    expect(html).toContain('data-anchor-kind="time"')
    expect(html).toContain('data-anchor-kind="page"')
    expect(html).toMatch(/<button[^>]*data-anchor-kind="time"[^>]*>.*12:30<\/span><\/button>/)
    expect(html).not.toContain('href="wb:')
    expect(html).toContain('素材 demo · 12:30')
  })

  it('turns bare folio:// anchors in model text into chips labelled with the time', () => {
    const html = markdown('重试 → folio://m/m-75429f78?t=510、folio://m/m-75429f78?t=3790\n\n代码里 `folio://m/x?t=1` 不变')
    expect(html.match(/data-anchor-kind="time"/g)).toHaveLength(2)
    expect(html).toMatch(/<button[^>]*data-anchor-kind="time"[^>]*>.*8:30<\/span><\/button>/)
    expect(html).toContain('1:03:10')
    expect(html).toContain('重试 → ')
    expect(html).toContain('<code>folio://m/x?t=1</code>')
  })

  it('turns [t=] citations into chips when a material is known, and leaves them as text otherwise', () => {
    const linked = renderToStaticMarkup(
      createElement(MarkdownText, { text: '见 [t=494] 与 (t=8:14)，以及 [t=1:02:05]', onOpenAnchor: vi.fn(), citationMaterial: 'lec4' }),
    )
    expect(linked.match(/data-anchor-kind="time"/g)).toHaveLength(3)
    expect(linked).toContain('8:14')
    expect(linked).toContain('1:02:05')
    expect(linked).toContain('素材 lec4 · 8:14')
    expect(linked).toContain('素材 lec4 · 1:02:05')
    expect(linked).not.toContain('folio://')
    expect(linked).not.toContain('[t=494]')
    const plain = markdown('没有素材时 [t=494] 保持原文')
    expect(plain).not.toContain('data-anchor-kind')
    expect(plain).toContain('[t=494]')
  })

  it('does not turn malformed anchors into links or chips', () => {
    const html = markdown('[x](folio://m/demo?t=abc) [y](folio://other/demo?t=1)')
    expect(html).not.toContain('data-anchor-kind')
    expect(html).not.toContain('<a ')
    expect(html).toContain('x')
  })

  it('opens web links in a new tab without leaking the opener, and drops unsafe schemes', () => {
    const html = markdown('[ok](https://example.com) [bad](javascript:alert(1)) [data](data:text/html;base64,AAAA)')
    expect(html).toContain('href="https://example.com"')
    expect(html).toContain('target="_blank"')
    expect(html).toContain('rel="noopener noreferrer"')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('data:text/html')
  })

  it('shows raw HTML as plain text and never loads images', () => {
    const html = markdown('<script>alert(1)</script>\n\nx <img src="https://evil.example/x.png" onerror="x()"> y\n\n![alt text](https://evil.example/y.png)')
    expect(html).not.toMatch(/<script|<img|<iframe/)
    expect(html).toContain('&lt;script&gt;')
    expect(html).not.toMatch(/<[a-z][^>]*\ssrc=/i) // no element carries a src; the text above is escaped
    expect(html).not.toContain('evil.example/y.png')
    expect(html).toContain('[图片：alt text]')
  })

  it('renders GFM tables and lists', () => {
    const html = markdown('| a | b |\n|---|---|\n| 1 | 2 |\n\n- one\n- two')
    expect(html).toContain('<table>')
    expect(html).toContain('<li>one</li>')
  })

  it('keeps folio:// URLs through the URL filter and filters the rest like react-markdown', () => {
    expect(urlTransform('folio://m/demo?t=1')).toBe('folio://m/demo?t=1')
    expect(urlTransform('https://example.com')).toBe('https://example.com')
    expect(urlTransform('javascript:alert(1)')).toBe('')
    expect(nodeText(['a', createElement('b', null, 'c'), 1])).toBe('ac1')
  })
})

describe('anchor helpers', () => {
  it('parses hrefs and words the toast for the player or the reader', () => {
    const time = parseAnchorHref('folio://m/demo?t=750')
    const page = parseAnchorHref('folio://m/demo-book?page=42')
    expect(time && anchorOpenMessage(time)).toBe('将在播放器中打开 demo 12:30')
    expect(page && anchorOpenMessage(page)).toBe('将在阅读器中打开 demo-book 第 42 页')
    expect(parseAnchorHref(undefined)).toBeUndefined()
    expect(parseAnchorHref('https://x')).toBeUndefined()
    expect(time && anchorChipLabel(time, '  ')).toBe('12:30')
    // A time chip always shows the clock, even when the link text is a title or a raw URI.
    expect(time && anchorChipLabel(time, '线代第4讲')).toBe('12:30')
    expect(time && anchorChipLabel(time, 'folio://m/demo?t=750')).toBe('12:30')
  })
})

describe('diff rendering', () => {
  const html = (props: { oldText: string | null; newText: string; maxLines?: number }): string =>
    renderToStaticMarkup(createElement(DiffView, { path: '/ws/note.md', ...props }))

  it('tints added and removed lines and keeps context', () => {
    const out = html({ oldText: '# Note\n\nOld line.\n', newText: '# Note\n\nNew line.\n' })
    expect(out.match(/data-kind="added"/g)).toHaveLength(1)
    expect(out.match(/data-kind="removed"/g)).toHaveLength(1)
    expect(out.match(/data-kind="context"/g)).toHaveLength(2)
    expect(out).toContain('Old line.')
    expect(out).toContain('New line.')
    expect(out).toContain('+1')
    expect(out).toContain('-1')
    expect(out).toContain('aria-label="/ws/note.md 的差异"')
  })

  it('labels a new file and shows only additions', () => {
    const out = html({ oldText: null, newText: 'a\nb\n' })
    expect(out).toContain('新文件')
    expect(out.match(/data-kind="added"/g)).toHaveLength(2)
    expect(out).not.toContain('data-kind="removed"')
  })

  it('says so when nothing changed, and truncates long diffs with a count', () => {
    expect(html({ oldText: 'same\n', newText: 'same\n' })).toContain('内容没有变化')
    expect(html({ oldText: 'same\r\n', newText: 'same\n' })).toContain('换行格式')
    expect(html({ oldText: 'same', newText: 'same\n' })).toContain('换行格式')
    expect(html({ oldText: null, newText: '' })).toContain('将创建空文件')
    const long = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
    const out = html({ oldText: null, newText: long, maxLines: 8 })
    expect(out.match(/data-kind="added"/g)).toHaveLength(8)
    expect(out).toContain('还有 12 行未显示')
  })

  it('escapes the text of the diff', () => {
    const out = html({ oldText: null, newText: '<b onclick="x()">hi</b>\n' })
    expect(out).not.toContain('<b onclick')
    expect(out).toContain('&lt;b onclick=')
  })
})

describe('permission cards and tool cards', () => {
  it('titles the card after the file and what happens to it', () => {
    const diff = (oldText: string | null) => [{ type: 'diff' as const, path: '/ws/笔记/第4讲.md', oldText, newText: 'x' }]
    expect(permissionTitle({ title: 'Edit', kind: 'edit', content: diff('old') })).toBe('修改 第4讲.md')
    const windows = [{ type: 'diff' as const, path: 'D:\\笔记\\第4讲.md', oldText: 'old', newText: 'x' }]
    expect(permissionTitle({ title: 'Edit', kind: 'edit', content: windows })).toBe('修改 第4讲.md')
    expect(permissionTitle({ title: 'Write', kind: 'edit', content: diff(null) })).toBe('新建 第4讲.md')
    expect(permissionTitle({ title: 'Remove', kind: 'delete', content: diff('old') })).toBe('删除 第4讲.md')
    expect(permissionTitle({ title: 'Run tests', kind: 'execute', content: [] })).toBe('请求权限：Run tests')
    expect(permissionTitle({ title: '', kind: null, content: [] })).toBe('请求权限')
  })

  it('summarises a tool call input in one line', () => {
    expect(inputSummary({ query: '特征向量' })).toBe('特征向量')
    expect(inputSummary({ command: 'ls -la' })).toBe('ls -la')
    expect(inputSummary({ file_path: '/very/long/path/to/mock-note.md' })).toBe('mock-note.md')
    expect(inputSummary({ path: 'C:\\notes\\a.md' })).toBe('a.md')
    expect(inputSummary('raw text')).toBe('raw text')
    expect(inputSummary(null)).toBe('')
    expect(inputSummary({ other: 1 })).toBe('')
    // Agent tool titles: `<name> <absolute path>` and `mcp__<server>__<tool> <json>`.
    expect(displayToolTitle('read /tmp/ws/笔记/第4讲 特征值.md')).toBe('read /tmp/ws/笔记/第4讲 特征值.md')
    expect(displayToolTitle('mcp__folio__folio_reader_state {"session":"s"}')).toBe('folio_reader_state {"session":"s"}')
    expect(displayToolTitle('mcp__foo {"a":1}')).toBe('mcp__foo {"a":1}')
    expect(displayToolTitle('mcp__folio__ {"a":1}')).toBe('mcp__folio__ {"a":1}')
    expect(toolVerb('glob')).toBe('查找文件')
    expect(toolVerb('mcp__folio__folio_material_search')).toBe('搜索课程素材')
    expect(toolVerb('folio_reader_state')).toBe('查看当前位置')
    expect(toolVerb('write')).toBe('写入/修改')
    expect(toolVerb('edit')).toBe('写入/修改')
    expect(toolVerb('unknown_tool')).toBeUndefined()
    expect(workspaceRelative('/tmp/ws/笔记/第4讲.md', '/tmp/ws')).toBe('笔记/第4讲.md')
    expect(inputSummary({ file_path: '/tmp/ws/笔记/第4讲.md' }, '/tmp/ws')).toBe('笔记/第4讲.md')
    expect(permissionTitle({ title: 'mcp__folio__folio_capture_frame', kind: 'other', content: [] })).toBe('请求权限：folio_capture_frame')
  })

  it('groups the transcript into user messages and agent blocks', () => {
    const items: ChatItem[] = [
      { type: 'user', key: 'k1', text: 'q', context: null },
      { type: 'assistant', key: 'k2', messageId: 'm', text: 'a' },
      { type: 'notice', key: 'k3', tone: 'info', code: 'cancelled', detail: null },
      { type: 'user', key: 'k4', text: 'q2', context: null },
      { type: 'assistant', key: 'k5', messageId: 'm2', text: 'b' },
    ]
    const blocks = toBlocks(items)
    expect(blocks.map(b => b.type)).toEqual(['user', 'agent', 'user', 'agent'])
    expect(blocks[1]).toMatchObject({ items: [{ key: 'k2' }, { key: 'k3' }] })
  })

  it('signs each answer with the preset it was produced under, and omits the signature otherwise', () => {
    const items: ChatItem[] = [
      { type: 'assistant', key: 'k1', messageId: 'm1', text: 'old', presetName: 'Tutor' },
      { type: 'user', key: 'k2', text: 'q', context: null },
      { type: 'assistant', key: 'k3', messageId: 'm2', text: 'replayed' },
    ]
    const html = renderToStaticMarkup(createElement(MessageList, { items, running: false, onOpenAnchor: vi.fn(), onAnswer: vi.fn(), onCopy: vi.fn() }))
    expect(html).toContain('Tutor')
    expect(html).not.toContain('Note writer')
    expect(html.match(/_signature_/g) ?? html.match(/class="[^"]*signature[^"]*"/g)).toHaveLength(1)
  })
})

describe('agent session helpers', () => {
  it('finds the preset select, flattening groups', () => {
    const options = [
      { type: 'select', id: 'preset', name: 'Preset', currentValue: 'b', options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B', description: 'bee' }] }, { value: 'c', name: 'C' }] },
      { type: 'select', id: 'model', name: 'Model', currentValue: 'x', options: [] },
    ] as unknown as ConfigOption[]
    const select = presetSelect(options)
    expect(select?.currentValue).toBe('b')
    expect(select?.choices.map(c => c.value)).toEqual(['a', 'b', 'c'])
    expect(select?.choices[1]?.description).toBe('bee')
    expect(presetSelect([])).toBeUndefined()
    expect(presetSelect([{ type: 'boolean', id: 'preset', name: 'x', currentValue: true }] as unknown as ConfigOption[])).toBeUndefined()
  })

  it('tells the agent what the user is looking at', () => {
    expect(readerContextFor(null, '')).toBeUndefined()
    expect(readerContextFor('笔记/第4讲.md', '选中的话')).toEqual({ file: '笔记/第4讲.md', title: '第4讲.md', kind: 'note', selection: '选中的话' })
    expect(readerContextFor('a.pdf', '')).toEqual({ file: 'a.pdf', title: 'a.pdf', kind: 'pdf' })
    expect(readerContextFor('x.png', '')).toEqual({ file: 'x.png', title: 'x.png' })
  })
})
