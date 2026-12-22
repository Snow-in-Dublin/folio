import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { createEditorState } from '../src/editor/extensions.ts'
import {
  buildLivePreview,
  buildTableBlocks,
  describeDecorations,
  docPathFacet,
  findHighlightsInRange,
  markdownSupport,
  parseMarkdownTable,
  relativePathFromNote,
  resolveSafeImageUrl,
} from '../src/editor/livePreview.ts'
import {
  extractHeadings,
  renderSimpleMarkdownHtml,
  sanitizeImageFileName,
} from '../src/editor/MarkdownEditor.tsx'
import {
  computeTranscriptOffsets,
  computeVirtualRange,
  findRowAtOffset,
  pickSiblingVideos,
  readBookmarks,
  readSeekStep,
  SEEK_STEP_STORAGE_KEY,
  shouldLoopAB,
  toggleBookmarkAt,
  writeBookmarks,
} from '../src/player/VideoPlayer.tsx'
import type { VideoBookmark } from '../src/player/VideoPlayer.tsx'

function memoryStorage(seed: Record<string, string> = {}) {
  const data = new Map(Object.entries(seed))
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value) },
    data,
  }
}

function preview(doc: string, cursor = doc.length, docPath?: string) {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [markdownSupport(), docPathFacet.of(docPath)],
  })
  const tree = ensureSyntaxTree(state, state.doc.length, 5000)
  if (tree === null) throw new Error('syntax tree not ready')
  return {
    state,
    tree,
    infos: describeDecorations(buildLivePreview(state, [{ from: 0, to: state.doc.length }], tree)),
    tables: describeDecorations(buildTableBlocks(state, tree, true)),
  }
}

describe('VideoPlayer virtualization helpers', () => {
  it('computes offsets with measured overrides and keeps a 2,498-row window small', () => {
    const count = 2498
    const measured = new Map<number, number>([[0, 50], [1, 72], [100, 60]])
    const offsets = computeTranscriptOffsets(count, measured, 36)
    expect(offsets.length).toBe(count + 1)
    expect(offsets[0]).toBe(0)
    expect(offsets[1]).toBe(50)
    expect(offsets[2]).toBe(122)
    expect(offsets[count]).toBe(50 + 72 + 60 + (count - 3) * 36)

    expect(findRowAtOffset(offsets, 0)).toBe(0)
    expect(findRowAtOffset(offsets, 49)).toBe(0)
    expect(findRowAtOffset(offsets, 50)).toBe(1)
    expect(findRowAtOffset(offsets, 999999)).toBe(count - 1)

    const win = computeVirtualRange(offsets, offsets[1000]!, 420, 14)
    expect(win.start).toBeLessThanOrEqual(1000)
    expect(win.end).toBeGreaterThan(1000)
    expect(win.end - win.start).toBeLessThanOrEqual(45)
    expect(win.topSpacer + win.bottomSpacer).toBeLessThan(win.totalHeight)
  })
})

describe('VideoPlayer study control helpers', () => {
  it('reads seek step from storage with safe default of 10s', () => {
    expect(readSeekStep(memoryStorage())).toBe(10)
    expect(readSeekStep(memoryStorage({ [SEEK_STEP_STORAGE_KEY]: '5' }))).toBe(5)
    expect(readSeekStep(memoryStorage({ [SEEK_STEP_STORAGE_KEY]: '15' }))).toBe(15)
    expect(readSeekStep(memoryStorage({ [SEEK_STEP_STORAGE_KEY]: '99' }))).toBe(10)
  })

  it('adds, sorts, removes, and persists bookmarks safely', () => {
    const storage = memoryStorage({ 'folio:bookmarks:bad': '{not-json' })
    expect(readBookmarks('bad', storage)).toEqual([])

    let list: VideoBookmark[] = []
    const added1 = toggleBookmarkAt(list, 120.04, 'Intro to gradients')
    expect(added1.action).toBe('added')
    list = added1.next

    const added2 = toggleBookmarkAt(list, 15.2, 'Agenda')
    expect(added2.action).toBe('added')
    expect(added2.next.map(b => b.time)).toEqual([15.2, 120])

    writeBookmarks('mat-1', added2.next, storage)
    expect(readBookmarks('mat-1', storage)).toEqual([
      { time: 15.2, label: 'Agenda' },
      { time: 120, label: 'Intro to gradients' },
    ])

    const removed = toggleBookmarkAt(added2.next, 120.8)
    expect(removed.action).toBe('removed')
    expect(removed.next.map(b => b.time)).toEqual([15.2])
  })

  it('evaluates A-B loop wrap conditions', () => {
    expect(shouldLoopAB(20, null, 15)).toBeNull()
    expect(shouldLoopAB(20, 10, null)).toBeNull()
    expect(shouldLoopAB(12, 10, 10.05)).toBeNull()
    expect(shouldLoopAB(14.9, 10, 15)).toBeNull()
    expect(shouldLoopAB(15, 10, 15)).toBe(10)
    expect(shouldLoopAB(16.5, 10, 15)).toBe(10)
  })

  it('picks naturally sorted sibling videos in the same folder', () => {
    const entries = [
      { path: 'course/notes.md', name: 'notes.md', type: 'file' as const },
      { path: 'course/sub', name: 'sub', type: 'dir' as const },
      { path: 'course/第10讲.mp4', name: '第10讲.mp4', type: 'file' as const },
      { path: 'course/第2讲.mp4', name: '第2讲.mp4', type: 'file' as const },
      { path: 'course/第1讲.mkv', name: '第1讲.mkv', type: 'file' as const },
    ]
    expect(pickSiblingVideos(entries, 'course/第2讲.mp4')).toEqual({
      siblings: ['course/第1讲.mkv', 'course/第2讲.mp4', 'course/第10讲.mp4'],
      prev: 'course/第1讲.mkv',
      next: 'course/第10讲.mp4',
    })
    expect(pickSiblingVideos(entries, 'course/第1讲.mkv').prev).toBeNull()
    expect(pickSiblingVideos(entries, 'course/第10讲.mp4').next).toBeNull()
  })
})

describe('Markdown live preview parity', () => {
  it('detects ==highlight== outside excluded ranges and decorates inactive vs active lines', () => {
    expect(findHighlightsInRange('a ==hi== and \\==no==', 0)).toEqual([{ from: 2, to: 8 }])
    expect(findHighlightsInRange('a ==hi== and \\==no\\== and ====', 0)).toEqual([{ from: 2, to: 8 }])
    expect(findHighlightsInRange('`==code==` and ==real==', 0, [{ from: 0, to: 10 }])).toEqual([{ from: 15, to: 23 }])

    const doc = 'Key ==concept== here\n`==nope==`\n\nend'
    const inactive = preview(doc, doc.length).infos
    expect(inactive.filter(i => i.className === 'cm-lp-highlight').map(i => doc.slice(i.from, i.to))).toEqual(['concept'])
    expect(inactive.filter(i => i.kind === 'hide').map(i => doc.slice(i.from, i.to))).toEqual(['==', '==', '`', '`'])

    const active = preview(doc, 6).infos
    expect(active.filter(i => i.className === 'cm-lp-highlight')).toHaveLength(1)
    expect(active.filter(i => i.className === 'cm-lp-marker').map(i => doc.slice(i.from, i.to))).toEqual(['==', '=='])
  })

  it('renders GFM task checkboxes off the cursor line and raw markers on the cursor line', () => {
    const doc = '- [ ] todo item\n- [x] done item\n\nend'
    const inactive = preview(doc, doc.length).infos
    const checkboxes = inactive.filter(i => i.kind === 'checkbox')
    expect(checkboxes.map(c => c.checked)).toEqual([false, true])
    expect(inactive.some(i => i.kind === 'line' && i.className === 'cm-lp-task-done')).toBe(true)

    const active = preview(doc, 4).infos
    expect(active.filter(i => i.kind === 'checkbox').map(c => c.checked)).toEqual([true])
  })

  it('parses GFM tables and only emits block widgets when cursor is outside the table', () => {
    const raw = '| Name | Score | Note |\n| :--- | ---: | :---: |\n| Alice | 95 | a \\| b |\n| Bob | 88 | ok |'
    expect(parseMarkdownTable(raw)).toEqual({
      headers: ['Name', 'Score', 'Note'],
      alignments: ['left', 'right', 'center'],
      rows: [
        ['Alice', '95', 'a | b'],
        ['Bob', '88', 'ok'],
      ],
    })
    expect(parseMarkdownTable('not a table\nstill not')).toBeNull()

    const doc = `${raw}\n\nafter`
    expect(preview(doc, doc.length).tables.filter(i => i.kind === 'table')).toHaveLength(1)
    expect(preview(doc, 4).tables.filter(i => i.kind === 'table')).toHaveLength(0)
  })

  it('allows safe same-origin/workspace images and blocks remote or traversal URLs', () => {
    expect(resolveSafeImageUrl('/api/notes/staging/abc.png')).toBe('/api/notes/staging/abc.png')
    expect(resolveSafeImageUrl('/media/m1/frame.png')).toBe('/media/m1/frame.png')
    expect(resolveSafeImageUrl('attachments/a.png', 'note.md')).toBe('/api/workspace-file?path=attachments%2Fa.png')
    expect(resolveSafeImageUrl('../attachments/a.png', 'notes/ch1.md')).toBe('/api/workspace-file?path=attachments%2Fa.png')
    expect(resolveSafeImageUrl('assets/frame.png', 'notes/ch1.md')).toBe('/api/workspace-file?path=notes%2Fassets%2Fframe.png')

    expect(resolveSafeImageUrl('https://tracker.example/p.png')).toBeNull()
    expect(resolveSafeImageUrl('http://evil.example/p.png')).toBeNull()
    expect(resolveSafeImageUrl('javascript:alert(1)')).toBeNull()
    expect(resolveSafeImageUrl('data:image/png;base64,abc')).toBeNull()
    expect(resolveSafeImageUrl('../../outside.png', 'notes/ch1.md')).toBeNull()
    expect(resolveSafeImageUrl('.folio/secret.png')).toBeNull()
    expect(resolveSafeImageUrl('notes/readme.md')).toBeNull()

    expect(relativePathFromNote('lecture.md', 'attachments/1-a.png')).toBe('attachments/1-a.png')
    expect(relativePathFromNote('notes/lecture.md', 'attachments/1-a.png')).toBe('../attachments/1-a.png')

    const doc = '![diagram](../attachments/d.png) ![ext](https://example.com/t.png)\n\nend'
    const infos = preview(doc, doc.length, 'notes/ch1.md').infos
    const imgs = infos.filter(i => i.kind === 'image')
    expect(imgs).toHaveLength(1)
    expect(imgs[0]).toMatchObject({ alt: 'diagram', url: '/api/workspace-file?path=attachments%2Fd.png' })
  })
})

describe('Markdown editor outline, export, and image filename helpers', () => {
  it('extracts H1-H4 headings while skipping fenced code blocks', () => {
    const doc = [
      '# Main Title',
      '```bash',
      '# comment in code',
      '```',
      '## Section 1',
      '### Sub 1.1',
      '#### Deep 1.1.1',
      '##### Ignored H5',
    ].join('\n')
    const headings = extractHeadings(doc)
    expect(headings.map(h => ({ level: h.level, text: h.text, line: h.line }))).toEqual([
      { level: 1, text: 'Main Title', line: 1 },
      { level: 2, text: 'Section 1', line: 5 },
      { level: 3, text: 'Sub 1.1', line: 6 },
      { level: 4, text: 'Deep 1.1.1', line: 7 },
      { level: 5, text: 'Ignored H5', line: 8 },
    ])
  })

  it('escapes HTML in export output and renders markdown structures safely', () => {
    const html = renderSimpleMarkdownHtml('<script>x</script>', '# Hi <world>\n\n==mark== [bad](javascript:alert(1))')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;')
    expect(html).toContain('<h1>Hi &lt;world&gt;</h1>')
    expect(html).toContain('<mark>mark</mark>')
    expect(html).not.toContain('javascript:')
  })

  it('sanitizes pasted/dropped image filenames cleanly', () => {
    expect(sanitizeImageFileName({ name: 'My Shot: 1/2.PNG', type: 'image/png' }, 1700)).toBe('1700-My-Shot-1-2.png')
    expect(sanitizeImageFileName({ name: '', type: 'image/webp' }, 1700)).toBe('1700-image.webp')
  })

  it('creates markdown editor state with docPathFacet populated', () => {
    const state = createEditorState('# Hello\n- [ ] task', {
      markdown: true,
      label: 'note',
      docPath: 'notes/a.md',
      handlers: () => ({
        onUserEdit: () => undefined,
        onSave: () => undefined,
        onCursor: () => undefined,
        onOpenAnchor: () => undefined,
      }),
    })
    expect(state.facet(docPathFacet)).toBe('notes/a.md')
  })
})
