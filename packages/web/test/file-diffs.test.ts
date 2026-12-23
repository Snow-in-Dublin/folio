import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { fileDiffs } from '../src/agent/fileDiffs.ts'
import { PermissionCard, permissionTitle } from '../src/agent/PermissionCard.tsx'
import type { ToolContent } from '../src/gateway/types.ts'
import { parseGitPatch } from '../src/lib/diff.ts'
import { setLocale } from '../src/i18n/index.ts'

const content = (...blocks: unknown[]) => blocks as ToolContent[]
const v2 = (changes: unknown[], text?: string) => ({
  type: 'diff',
  changes,
  ...(text === undefined ? {} : { patch: { format: 'git_patch', text } }),
})

// The text codex-acp sends: absolute paths, line counts of 1 left out.
const UPDATE = `diff --git /ws/笔记/a.md /ws/笔记/a.md
--- /ws/笔记/a.md
+++ /ws/笔记/a.md
@@ -10,3 +10,4 @@ ## 小节
 上文
-旧
+新
+--- 分隔线
 下文
@@ -40 +41 @@
-x
\\ No newline at end of file
+y
\\ No newline at end of file
`

describe('parseGitPatch', () => {
  it('keeps the line numbers of the patch and is not fooled by content that looks like a header', () => {
    const [hunks, ...rest] = parseGitPatch(UPDATE)
    expect(rest).toEqual([])
    expect(hunks).toHaveLength(2)
    expect(hunks![0]!.lines.map(l => [l.kind, l.text, l.oldNo, l.newNo])).toEqual([
      ['context', '上文', 10, 10],
      ['removed', '旧', 11, null],
      ['added', '新', null, 11],
      ['added', '--- 分隔线', null, 12],
      ['context', '下文', 12, 13],
    ])
    expect(hunks![1]).toMatchObject({ oldStart: 40, oldCount: 1, newStart: 41, newCount: 1 })
    expect(hunks![1]!.lines.map(l => l.text)).toEqual(['x', 'y'])
  })

  it('separates files, with or without diff --git lines', () => {
    const body = (name: string) => `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-1\n+2\n`
    expect(parseGitPatch(body('a') + body('b')).map(f => f.length)).toEqual([1, 1])
    expect(parseGitPatch(`diff --git a/a b/a\n${body('a')}diff --git a/b b/c\nsimilarity index 100%\nrename from b\nrename to c\n`).map(f => f.length)).toEqual([1, 0])
  })

  it('survives truncated and empty patches', () => {
    expect(parseGitPatch('')).toEqual([])
    expect(parseGitPatch('@@ -1,5 +1,5 @@\n a')[0]![0]!.lines).toHaveLength(1)
    expect(parseGitPatch('@@ -1,5 +1,5 @@\n a\n')[0]![0]!.lines).toHaveLength(1)
  })
})

describe('fileDiffs', () => {
  it('reads an ACP v2 edit', () => {
    const [file] = fileDiffs(content(v2([{ operation: 'modify', path: '/ws/笔记/a.md' }], UPDATE)))
    expect(file).toMatchObject({ path: '/ws/笔记/a.md', operation: 'edit', diff: { added: 3, removed: 2, isNewFile: false } })
  })

  it('reads creation, deletion and moves', () => {
    const add = 'diff --git /ws/a /ws/a\nnew file mode 100644\n--- /dev/null\n+++ /ws/a\n@@ -0,0 +1,2 @@\n+1\n+2\n'
    expect(fileDiffs(content(v2([{ operation: 'add', path: '/ws/a' }], add)))[0]).toMatchObject({ operation: 'create', diff: { added: 2, isNewFile: true } })
    expect(fileDiffs(content(v2([{ operation: 'add', path: '/ws/a' }], 'diff --git /ws/a /ws/a\nnew file mode 100644\n')))[0]!.diff).toMatchObject({ identical: true, isNewFile: true })
    expect(fileDiffs(content(v2([{ operation: 'delete', path: '/ws/a' }], 'diff --git /ws/a /ws/a\ndeleted file mode 100644\n--- /ws/a\n+++ /dev/null\n@@ -1 +0,0 @@\n-1\n')))[0])
      .toMatchObject({ operation: 'delete', diff: { removed: 1, added: 0 } })
    expect(fileDiffs(content(v2([{ operation: 'move', oldPath: '/ws/a', path: '/ws/b' }], 'diff --git /ws/a /ws/b\nsimilarity index 100%\nrename from /ws/a\nrename to /ws/b\n')))[0])
      .toMatchObject({ operation: 'move', oldPath: '/ws/a', path: '/ws/b', diff: { identical: true } })
  })

  it('names files whose text is missing or cannot be matched, without inventing a diff', () => {
    const changes = [{ operation: 'modify', path: '/ws/a' }, { operation: 'modify', path: '/ws/b' }]
    expect(fileDiffs(content(v2(changes)))).toEqual([
      { path: '/ws/a', operation: 'edit', diff: null },
      { path: '/ws/b', operation: 'edit', diff: null },
    ])
    expect(fileDiffs(content(v2(changes, UPDATE))).map(f => f.diff)).toEqual([null, null])
  })

  it('prefers the original texts kept by agy-bridge and still reads ACP v1', () => {
    const texts = { path: '/ws/a', oldText: 'a\nb\n', newText: 'a\nc\n' }
    const wholeFile = '--- a//ws/a\n+++ b//ws/a\n@@ -1,3 +1,3 @@\n-a\n-b\n-\n+a\n+c\n+'
    const bridged = { ...v2([{ operation: 'modify', path: '/ws/a' }], wholeFile), _meta: { folioV1Diff: texts } }
    for (const block of [bridged, { type: 'diff', ...texts }]) {
      expect(fileDiffs(content(block))).toMatchObject([{ path: '/ws/a', operation: 'edit', diff: { added: 1, removed: 1 } }])
    }
  })

  it('matches multi-file ACP v2 patches by path even when ordered differently from changes', () => {
    const patch = [
      'diff --git a/b.md b/b.md',
      '--- a/b.md',
      '+++ b/b.md',
      '@@ -1 +1 @@',
      '-old-b',
      '+new-b',
      'diff --git a/a.md b/a.md',
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -1 +1,2 @@',
      ' keep-a',
      '+added-a',
      '',
    ].join('\n')
    const diffs = fileDiffs(content(v2([
      { operation: 'modify', path: '/ws/a.md' },
      { operation: 'modify', path: '/ws/b.md' },
    ], patch)))
    expect(diffs[0]).toMatchObject({ path: '/ws/a.md', diff: { added: 1, removed: 0 } })
    expect(diffs[1]).toMatchObject({ path: '/ws/b.md', diff: { added: 1, removed: 1 } })
  })

  it('marks added binary files unavailable and handles prototype-named operations safely', () => {
    const binaryPatch = 'diff --git a/img.png b/img.png\nnew file mode 100644\nBinary files /dev/null and b/img.png differ\n'
    expect(fileDiffs(content(v2([{ operation: 'add', path: '/ws/img.png' }], binaryPatch)))[0]!.diff).toBeNull()
    expect(fileDiffs(content(v2([{ operation: 'toString', path: '/ws/a.md' }]))))
      .toEqual([{ path: '/ws/a.md', operation: 'edit', diff: null }])
    expect(permissionTitle({ title: 'Edit', kind: 'edit', content: content(v2([{ operation: 'toString', path: '/ws/a.md' }])) }))
      .toBe('修改 a.md')
  })

  it('preserves line-ending-only diffs on ACP v1 and renders the line endings note', () => {
    const block = { type: 'diff', path: '/ws/a.md', oldText: 'a\r\nb\r\n', newText: 'a\nb\n' }
    expect(fileDiffs(content(block))[0]).toMatchObject({ lineEndingsOnly: true, diff: { identical: true } })
    const html = renderToStaticMarkup(createElement(PermissionCard, {
      item: { type: 'permission', key: 'p', requestId: 'p', toolCallId: 't', title: 'Edit', kind: 'edit', content: content(block), options: [], state: 'pending', outcome: null, optionId: null } as never,
      workspacePath: '/ws',
      onAnswer: () => undefined,
    }))
    expect(html).toContain('换行格式')
  })

  it('ignores blocks it cannot read', () => {
    expect(fileDiffs(content({ type: 'diff' }, { type: 'diff', changes: [{ operation: '_custom' }] }, { type: 'content', content: { type: 'text', text: 'x' } }))).toEqual([])
  })
})

describe('permission card', () => {
  setLocale('zh-CN')
  const title = (block: unknown) => permissionTitle({ title: 'Editing files', kind: 'edit', content: content(block) })

  it('names the file and operation of an ACP v2 change', () => {
    expect(title(v2([{ operation: 'modify', path: '/ws/笔记/a.md' }], UPDATE))).toBe('修改 a.md')
    expect(title(v2([{ operation: 'delete', path: '/ws/a.md' }]))).toBe('删除 a.md')
    expect(title(v2([{ operation: 'move', oldPath: '/ws/a.md', path: '/ws/b.md' }]))).toBe('移动 b.md')
  })

  it('shows the changed lines, and says so when the agent sent none', () => {
    const html = (block: unknown) => renderToStaticMarkup(createElement(PermissionCard, {
      item: { type: 'permission', key: 'p', requestId: 'p', toolCallId: 't', title: 'Edit', kind: 'edit', content: content(block), options: [], state: 'pending', outcome: null, optionId: null } as never,
      workspacePath: '/ws',
      onAnswer: () => undefined,
    }))
    expect(html(v2([{ operation: 'modify', path: '/ws/笔记/a.md' }], UPDATE))).toContain('修改 笔记/a.md')
    expect(html(v2([{ operation: 'modify', path: '/ws/笔记/a.md' }], UPDATE))).toContain('--- 分隔线')
    expect(html(v2([{ operation: 'modify', path: '/ws/a.md' }]))).toContain('没有提供这处改动的内容')
  })
})
