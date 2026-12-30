import { expect, test } from './fixtures.ts'

const WIDGET_NOTE = `---
title: 交互视图测试
tags: [测试]
---

# 交互视图回归测试

开头段落，包含锚点 [开场](folio://m/m-missing?t=19)。

> 引用内容，用于验证预览模式下可正常拖选文字而不触发重挂载。

| 列一 | 列二 |
| --- | --- |
| 表格单元格一 | 表格单元格二 |

紧邻视图上方的说明文字。

\`\`\`folio-widget title="状态保持测试"
<style>
  .box { display: flex; gap: 8px; align-items: center; padding: 12px; }
  button[aria-pressed="true"] { font-weight: bold; }
</style>
<div class="box">
  <button id="btn-a" aria-pressed="true">选项 A</button>
  <button id="btn-b" aria-pressed="false">选项 B</button>
  <span id="state-label">A</span>
  <button id="btn-eval">运行测试验证</button>
  <span id="eval-result"></span>
</div>
<script>
  const a = document.getElementById('btn-a');
  const b = document.getElementById('btn-b');
  const label = document.getElementById('state-label');
  const evalBtn = document.getElementById('btn-eval');
  const evalResult = document.getElementById('eval-result');
  a.onclick = () => { a.setAttribute('aria-pressed', 'true'); b.setAttribute('aria-pressed', 'false'); label.textContent = 'A'; };
  b.onclick = () => { a.setAttribute('aria-pressed', 'false'); b.setAttribute('aria-pressed', 'true'); label.textContent = 'B'; };
  evalBtn.onclick = () => {
    try {
      const fn = new Function('a', 'x', 'let l = 0, r = a.length - 1; while (l <= r) { const m = l + ((r - l) >> 1); if (a[m] === x) return m; if (x < a[m]) r = m - 1; else l = m + 1; } return -1;');
      evalResult.textContent = 'idx=' + fn([3, 8, 12, 17, 25, 31, 42, 56], 56);
    } catch (err) {
      evalResult.textContent = 'ERR:' + (err && err.message ? err.message : String(err));
    }
  };
</script>
\`\`\`

紧邻视图下方的正文段落。

结尾总结段落。
`

test.use({ workspaceFiles: { 'widget.md': WIDGET_NOTE } })

test('preview mode keeps folio-widget mounted across clicks, text selection, and controls', async ({ app: page, problems }) => {
  let sandboxReqs = 0
  page.on('request', req => {
    if (req.url().includes('/sandbox/widget')) sandboxReqs += 1
  })

  await page.getByRole('treeitem', { name: 'widget.md' }).click()
  await expect(page.getByTestId('folio-widget-cm')).toHaveCount(1)

  // Switch to read-only Preview mode: widget loads exactly once.
  const reqsBeforePreview = sandboxReqs
  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: '切换为纯阅读预览' }).click()
  await expect(page.getByTestId('markdown-preview')).toBeVisible()
  const previewFrame = page.frameLocator('[data-testid="folio-widget-frame"] iframe').first()
  await expect(previewFrame.locator('#btn-b')).toBeVisible()
  expect(sandboxReqs - reqsBeforePreview).toBe(1)

  // Mutate internal state inside the sandboxed widget, including dynamic Function evaluation (code quiz / expression runner).
  await previewFrame.locator('#btn-b').click()
  await expect(previewFrame.locator('#btn-b')).toHaveAttribute('aria-pressed', 'true')
  await expect(previewFrame.locator('#state-label')).toHaveText('B')
  await previewFrame.locator('#btn-eval').click()
  await expect(previewFrame.locator('#eval-result')).toHaveText('idx=7')

  // Clicking headings, paragraphs, frontmatter toggle, and anchor chips must NOT reload the widget.
  const reqsStableStart = sandboxReqs
  await page.locator('[data-testid="markdown-preview"] h1').click()
  await page.locator('[data-testid="markdown-preview"] p', { hasText: '紧邻视图下方的正文段落' }).click()
  await page.locator('[data-testid="markdown-preview"] button', { hasText: '笔记属性' }).click()
  await page.locator('[data-testid="markdown-preview"] button', { hasText: '0:19' }).click()
  await expect(page.getByRole('status')).toContainText('找不到素材')

  // Drag-selecting text inside blockquote and table cells succeeds without wiping selection or reloading.
  const bq = page.locator('[data-testid="markdown-preview"] blockquote').first()
  const bqBox = await bq.boundingBox()
  expect(bqBox).not.toBeNull()
  await page.mouse.move(bqBox!.x + 16, bqBox!.y + bqBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(bqBox!.x + 200, bqBox!.y + bqBox!.height / 2, { steps: 6 })
  await page.mouse.up()
  const bqSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(bqSelection.trim().length).toBeGreaterThan(2)

  const td = page.locator('[data-testid="markdown-preview"] td').first()
  const tdBox = await td.boundingBox()
  expect(tdBox).not.toBeNull()
  await page.mouse.move(tdBox!.x + 10, tdBox!.y + tdBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(tdBox!.x + 100, tdBox!.y + tdBox!.height / 2, { steps: 6 })
  await page.mouse.up()
  const tdSelection = await page.evaluate(() => window.getSelection()?.toString() ?? '')
  expect(tdSelection.trim().length).toBeGreaterThan(1)

  expect(sandboxReqs).toBe(reqsStableStart)
  await expect(previewFrame.locator('#btn-b')).toHaveAttribute('aria-pressed', 'true')
  await expect(previewFrame.locator('#state-label')).toHaveText('B')

  // Widget header buttons (expand and view source) work on the first click.
  await page.locator('[data-testid="folio-widget-frame"] button[aria-label="放大查看"]').click()
  await expect(page.getByTestId('folio-widget-frame')).toHaveAttribute('data-expanded', 'true')
  await page.locator('[data-testid="folio-widget-frame"] button[aria-label="退出放大"]').click()
  await expect(page.getByTestId('folio-widget-frame')).not.toHaveAttribute('data-expanded', 'true')
  expect(sandboxReqs).toBe(reqsStableStart)

  await page.locator('[data-testid="folio-widget-frame"] button[aria-label="查看源码"]').click()
  await expect(page.locator('[data-testid="folio-widget-frame"] pre code')).toContainText('btn-b')
  await page.locator('[data-testid="folio-widget-frame"] button[aria-label="返回视图"]').click()
  await expect(previewFrame.locator('#btn-a')).toBeVisible()

  expect(problems).toEqual([])
})

test('live preview stays stable on cross-widget selection, stale-offset source open, and Ctrl+F', async ({ app: page, problems }) => {
  let sandboxReqs = 0
  page.on('request', req => {
    if (req.url().includes('/sandbox/widget')) sandboxReqs += 1
  })

  await page.getByRole('treeitem', { name: 'widget.md' }).click()
  const cmWidget = page.getByTestId('folio-widget-cm')
  await expect(cmWidget).toHaveCount(1)
  const cmFrame = page.frameLocator('[data-testid="folio-widget-cm"] iframe').first()
  await expect(cmFrame.locator('#btn-b')).toBeVisible()
  await cmFrame.locator('#btn-eval').click()
  await expect(cmFrame.locator('#eval-result')).toHaveText('idx=7')

  // Drag-selecting from above the widget to below it does NOT explode raw HTML or reload the iframe.
  const beforeLine = page.locator('.cm-line', { hasText: '紧邻视图上方的说明文字' }).first()
  const afterLine = page.locator('.cm-line', { hasText: '紧邻视图下方的正文段落' }).first()
  const reqsBeforeDrag = sandboxReqs
  const bBox = await beforeLine.boundingBox()
  const aBox = await afterLine.boundingBox()
  expect(bBox).not.toBeNull()
  expect(aBox).not.toBeNull()
  await page.mouse.move(bBox!.x + 12, bBox!.y + bBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(aBox!.x + 120, aBox!.y + aBox!.height / 2, { steps: 10 })
  await page.mouse.up()
  await expect(cmWidget).toHaveCount(1)
  expect(sandboxReqs).toBe(reqsBeforeDrag)

  // Ctrl+A does NOT explode the widget either.
  await page.keyboard.press('Escape')
  await afterLine.click()
  await page.keyboard.press('Control+a')
  await expect(cmWidget).toHaveCount(1)
  expect(sandboxReqs).toBe(reqsBeforeDrag)

  // Insert lines above the widget, then click its 源码 button: opens the widget at its new offset.
  await page.locator('.cm-line').first().click()
  await page.keyboard.type('新增第一行\n新增第二行\n新增第三行\n')
  await cmWidget.locator('.cm-lp-widget-btn').click()
  await expect(cmWidget).toHaveCount(0)
  await expect(page.locator('.cm-line', { hasText: '```folio-widget' })).toBeVisible()

  // Opening Ctrl+F while editing widget source keeps source open instead of collapsing back into an iframe.
  const reqsBeforeFind = sandboxReqs
  await page.keyboard.press('Control+f')
  await expect(page.locator('.cm-panel.cm-search')).toBeVisible()
  await expect(cmWidget).toHaveCount(0)
  expect(sandboxReqs).toBe(reqsBeforeFind)

  // Closing find and clicking a paragraph outside collapses back to the rendered widget cleanly.
  await page.keyboard.press('Escape')
  await page.locator('.cm-line', { hasText: '结尾总结段落' }).first().click()
  await expect(cmWidget).toHaveCount(1)
  await expect(cmFrame.locator('#btn-a')).toBeVisible()

  expect(problems).toEqual([])
})
