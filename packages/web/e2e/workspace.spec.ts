import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixtures.ts'

test.describe('explorer', () => {
  test('creates, renames and deletes files and folders, with the keyboard where it matters', async ({ app: page, server }) => {
    const tree = page.getByRole('tree', { name: '工作区文件' })

    // New file: typed name gets .md, the file opens in a tab and takes focus.
    await page.getByRole('button', { name: '新建文件', exact: true }).click()
    await page.getByRole('textbox', { name: '新建文件' }).fill('笔记本')
    await page.keyboard.press('Enter')
    await expect(tree.getByRole('treeitem', { name: '笔记本.md' })).toBeVisible()
    await expect(page.getByRole('tab', { name: '笔记本.md' })).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('textbox', { name: '编辑器：笔记本.md' })).toBeFocused()
    expect(await server.read('笔记本.md')).toBe('')

    // Duplicate names are refused inline.
    await page.getByRole('button', { name: '新建文件', exact: true }).click()
    await page.getByRole('textbox', { name: '新建文件' }).fill('welcome.md')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('alert')).toContainText('已存在同名文件或文件夹')
    await page.keyboard.press('Escape')

    // New folder.
    await page.getByRole('button', { name: '新建文件夹' }).click()
    await page.getByRole('textbox', { name: '新建文件夹' }).fill('资料')
    await page.keyboard.press('Enter')
    await expect(tree.getByRole('treeitem', { name: '资料' })).toBeVisible()

    // Keyboard: arrows move between rows, F2 renames, Delete asks first.
    const first = tree.getByRole('treeitem').first()
    await first.focus()
    await page.keyboard.press('ArrowDown')
    await expect(tree.getByRole('treeitem').nth(1)).toBeFocused()
    await tree.getByRole('treeitem', { name: '笔记本.md' }).focus()
    await page.keyboard.press('F2')
    await page.getByRole('textbox', { name: '重命名' }).fill('改名.md')
    await page.keyboard.press('Enter')
    await expect(tree.getByRole('treeitem', { name: '改名.md' })).toBeVisible()
    await expect(tree.getByRole('treeitem', { name: '笔记本.md' })).toHaveCount(0)
    // The open tab followed the rename.
    await expect(page.getByRole('tab', { name: '改名.md' })).toBeVisible()
    await expect.poll(() => server.read('改名.md')).toBe('')

    await tree.getByRole('treeitem', { name: '改名.md' }).focus()
    await page.keyboard.press('Delete')
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('确定删除“改名.md”')
    await dialog.getByRole('button', { name: '删除' }).click()
    await expect(tree.getByRole('treeitem', { name: '改名.md' })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: '改名.md' })).toHaveCount(0)
    await expect(readFile(join(server.dir, '改名.md'))).rejects.toThrow()
  })

  test('shows files changed outside the workbench', async ({ app: page, server }) => {
    await server.write('外部创建.md', '# 外部\n')
    await expect(page.getByRole('treeitem', { name: '外部创建.md' })).toBeVisible()
  })

  test('opens unsupported binary files as a placeholder tab and media files in their views', async ({ app: page, server }) => {
    await server.write('archive.zip', 'PK\x03\x04')
    await page.getByRole('treeitem', { name: 'archive.zip' }).click()
    const placeholder = page.getByTestId('media-placeholder')
    await expect(placeholder).toContainText('无法在编辑器中打开这种文件')
    await expect(page.getByRole('tab', { name: 'archive.zip' })).toHaveAttribute('aria-selected', 'true')

    await server.write('lecture.mp4', '')
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-error')).toBeVisible()
    await expect(page.getByRole('tab', { name: 'lecture.mp4' })).toHaveAttribute('aria-selected', 'true')
  })
})

test.describe('editor', () => {
  test('asks before closing a tab with unsaved edits', async ({ app: page, server }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await editor.click()
    await page.keyboard.type('未保存')
    await page.getByRole('button', { name: '关闭 welcome.md' }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('保存更改？')
    // Cancel keeps the tab; "不保存" drops the edits.
    await dialog.getByRole('button', { name: '取消' }).click()
    await expect(page.getByRole('tab', { name: 'welcome.md' })).toBeVisible()
    await page.getByRole('button', { name: '关闭 welcome.md' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '不保存' }).click()
    await expect(page.getByRole('tab', { name: 'welcome.md' })).toHaveCount(0)
    expect(await server.read('welcome.md')).not.toContain('未保存')
  })

  test('reloads silently when the file changes on disk and the buffer is clean', async ({ app: page, server }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await expect(editor).toContainText('这是一篇')
    await server.write('welcome.md', '# 磁盘上的新内容\n')
    await expect(editor).toContainText('磁盘上的新内容')
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('prompts instead of overwriting when the file changes on disk while dirty', async ({ app: page, server }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await editor.click()
    await page.keyboard.type('我的修改')
    await server.write('welcome.md', '# 外部修改\n')

    const banner = page.getByRole('alert').filter({ hasText: '已在磁盘上被修改' })
    await expect(banner).toBeVisible()
    // The buffer is still mine.
    await expect(editor).toContainText('我的修改')

    await banner.getByRole('button', { name: '重新加载' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '放弃修改并重新加载' }).click()
    await expect(editor).toContainText('外部修改')
    await expect(editor).not.toContainText('我的修改')
    await expect(page.getByRole('tab', { name: 'welcome.md' }).getByRole('img', { name: '有未保存的修改' })).toHaveCount(0)
  })

  test('saving over an outside change needs a decision, and "overwrite" wins', async ({ app: page, server }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await editor.click()
    await page.keyboard.press('ControlOrMeta+End')
    await page.keyboard.type('我的结尾')
    await server.write('welcome.md', '# 外部修改\n')
    const banner = page.getByRole('alert').filter({ hasText: '已在磁盘上被修改' })
    await expect(banner).toBeVisible()
    await banner.getByRole('button', { name: '覆盖保存' }).click()
    await page.getByRole('dialog', { name: '确认覆盖磁盘版本？' }).getByRole('button', { name: '确认覆盖' }).click()
    await expect.poll(() => server.read('welcome.md')).toContain('我的结尾')
    await expect(banner).toHaveCount(0)
  })

  test('markers are hidden until the caret is on their line', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    // Just opened: nothing is revealed, headings and links read as rendered text.
    await expect(editor).toContainText('欢迎')
    await expect(editor).not.toContainText('# 欢迎')
    await expect(editor).not.toContainText('**测试**')
    await expect(editor).not.toContainText('example.com')

    // Clicking a line reveals its source, and only that line's.
    await editor.getByText('欢迎').click()
    await expect(editor).toContainText('# 欢迎')
    await expect(editor).not.toContainText('**测试**')
    await editor.getByText('这是一篇').click()
    await expect(editor).not.toContainText('# 欢迎')
    await expect(editor).toContainText('**测试**')
    await expect(editor).toContainText('(https://example.com)')
  })

  test('Ctrl+Enter opens the anchor the caret is in', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await editor.getByText('锚点：').click()
    // Into the first link's label: "锚点：[" is four characters.
    await page.keyboard.press('Home')
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight')
    await expect(editor).toContainText('folio://m/demo?t=750')
    await page.keyboard.press('ControlOrMeta+Enter')
    await expect(page.getByText('找不到素材“demo”')).toBeVisible()
  })
})

test.describe('layout', () => {
  test('panel sizes and visibility are remembered, and work without localStorage', async ({ app: page }) => {
    const side = page.getByRole('separator', { name: '调整侧边栏宽度' })
    await expect(side).toHaveAttribute('aria-valuenow', '224')
    await side.focus()
    for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowRight')
    await expect(side).toHaveAttribute('aria-valuenow', '272')

    // Dragging with the mouse works too.
    const box = await side.boundingBox()
    if (box === null) throw new Error('no separator box')
    await page.mouse.move(box.x + 1, box.y + 200)
    await page.mouse.down()
    await page.mouse.move(box.x + 41, box.y + 200, { steps: 4 })
    await page.mouse.up()
    await expect(side).toHaveAttribute('aria-valuenow', '312')

    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()
    await expect(page.getByRole('complementary', { name: 'Agent' })).toBeHidden()

    await page.reload()
    await expect(page.getByRole('separator', { name: '调整侧边栏宽度' })).toHaveAttribute('aria-valuenow', '312')
    await expect(page.getByRole('complementary', { name: 'Agent' })).toBeHidden()
  })

  test('survives a browser that refuses localStorage', async ({ page, server }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw new DOMException('denied', 'SecurityError')
        },
      })
    })
    await page.goto(server.url)
    await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
    await expect(page.getByRole('separator', { name: '调整侧边栏宽度' })).toHaveAttribute('aria-valuenow', '224')
  })

  test('splits the editor in two groups and merges them again', async ({ app: page, server }) => {
    await server.write('b.md', '# B\n')
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await page.getByRole('button', { name: '拆分编辑器' }).first().click()
    await page.getByRole('treeitem', { name: 'b.md' }).click()
    await expect(page.getByRole('region', { name: '编辑器分栏 1' }).getByRole('tab', { name: 'welcome.md' })).toBeVisible()
    await expect(page.getByRole('region', { name: '编辑器分栏 2' }).getByRole('tab', { name: 'b.md' })).toBeVisible()
    const divider = page.getByRole('separator', { name: '调整编辑器分栏比例' })
    await divider.focus()
    await page.keyboard.press('ArrowLeft')
    await expect(divider).toHaveAttribute('aria-valuenow', '0.48')
    await page.getByRole('button', { name: '合并编辑器分栏' }).first().click()
    await expect(page.getByRole('region', { name: '编辑器分栏 2' })).toHaveCount(0)
    await expect(page.getByRole('tab', { name: 'b.md' })).toBeVisible()
    await expect(page.getByRole('tab', { name: 'welcome.md' })).toBeVisible()
  })
})

test.describe('settings', () => {
  test('shows the backend status, logs, restart, and persists tool approval policy', async ({ app: page }) => {
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const status = page.getByTestId('backend-status')
    await expect(status).toContainText('已连接')

    await page.getByRole('button', { name: '日志' }).click()
    await expect(page.getByTestId('backend-logs')).toBeVisible()

    await page.getByRole('button', { name: '重启', exact: true }).click()
    await expect(status).toHaveAttribute('data-status', 'running')

    // Tool policy is editable: choosing 拒绝 writes the user settings and survives a reload.
    await page.getByRole('button', { name: '工具审批' }).click()
    const writeRow = page.getByRole('radiogroup', { name: 'write 的审批方式' })
    await expect(writeRow.getByRole('radio', { name: '询问' })).toHaveAttribute('aria-checked', 'true')
    await writeRow.getByRole('radio', { name: '拒绝' }).click()
    await expect(writeRow.getByRole('radio', { name: '拒绝' })).toHaveAttribute('aria-checked', 'true')
    await page.reload()
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await page.getByRole('button', { name: '工具审批' }).click()
    await expect(page.getByRole('radiogroup', { name: /write/ }).getByRole('radio', { name: '拒绝' })).toHaveAttribute('aria-checked', 'true')
  })
})

test('layout keeps real groups, focus and desktop preferences across four widths', async ({ app: page, server }, info) => {
  await server.write('second.md', '# Second\n')
  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  await page.getByRole('button', { name: '拆分编辑器' }).first().click()
  await page.getByRole('treeitem', { name: 'second.md' }).click()
  const divider = page.getByRole('separator', { name: '调整编辑器分栏比例' })
  await divider.press('ArrowLeft')
  const layout = () => page.evaluate(() => localStorage.getItem('wb.layout.v1'))
  await expect.poll(layout).toContain('0.48')
  const saved = await layout()
  for (const [width, height] of [[1600, 960], [1440, 900], [900, 800], [390, 844]] as const) {
    await page.setViewportSize({ width, height })
    await expect(page.getByRole('region', { name: /编辑器分栏/ })).toHaveCount(width >= 1440 ? 2 : 1)
    await expect(page.locator('main').getByRole('tab', { selected: true }).first()).toBeVisible()
    await page.screenshot({ path: info.outputPath(`layout-${width}.png`) })
  }
  await expect(page.getByRole('group', { name: '切换编辑组' })).toHaveCount(0)
  await page.setViewportSize({ width: 1600, height: 960 })
  await page.getByRole('tab', { name: 'welcome.md' }).click()
  await expect(page.getByRole('tab', { name: 'welcome.md' })).toHaveAttribute('aria-selected', 'true')
  const note = page.getByRole('textbox', { name: '编辑器：welcome.md' })
  await note.click()
  await expect(divider).toHaveAttribute('aria-valuenow', '0.48')
  await expect(note).toBeFocused()
  await expect(page.getByRole('region', { name: '编辑器分栏 2' }).getByRole('tab', { name: 'second.md' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Agent' })).toBeVisible()
  expect(await layout()).toEqual(saved)
})

test('overflow picker and keyboard switch tabs without changing the focused group', async ({ app: page, server }) => {
  const names = Array.from({ length: 5 }, (_, i) => `long-document-title-number-${i}.md`)
  for (const name of names) await server.write(name, 'note')
  await page.reload()
  for (const name of ['welcome.md', ...names]) await page.getByRole('treeitem', { name }).click()
  await page.getByRole('button', { name: '拆分编辑器' }).first().click()
  const line = () => page.locator('main').getByRole('tab', { selected: true }).evaluateAll(tabs =>
    tabs.map(tab => getComputedStyle(tab.parentElement!).borderTopColor !== 'rgba(0, 0, 0, 0)'))
  await expect.poll(line).toEqual([false, true])
  await page.getByLabel('所有已打开的标签').click()
  await page.getByRole('menu', { name: '所有已打开的标签' }).getByRole('menuitem', { name: /welcome\.md/ }).click()
  await expect.poll(line).toEqual([true, false])
  await page.getByRole('tab', { name: 'welcome.md' }).press('End')
  await expect(page.getByRole('tab', { name: names[3]! })).toBeFocused()
  await page.getByRole('tab', { name: 'welcome.md' }).press('Home')
  const tab = page.getByRole('tab', { name: 'welcome.md' })
  const width = (await tab.boundingBox())?.width
  await page.getByRole('textbox', { name: '编辑器：welcome.md' }).press('x')
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toBeAttached()
  expect((await tab.boundingBox())?.width).toEqual(width)
})

test('preserves markdown reading scroll position across tab switches and Edit/Preview mode switches', async ({
  app: page,
  server,
  problems,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  const makeLongDoc = (title: string) =>
    [
      `# ${title}`,
      '',
      ...Array.from(
        { length: 90 },
        (_, i) => `## 第 ${i + 1} 节\n\n这是 ${title} 的第 ${i + 1} 段正文内容，用于验证切换标签页与阅读预览时保持阅读进度不回到顶部。`,
      ),
      '',
    ].join('\n')

  await server.write('alpha.md', makeLongDoc('文档 Alpha'))
  await server.write('beta.md', makeLongDoc('文档 Beta'))
  await page.reload()

  await page.getByRole('treeitem', { name: 'alpha.md', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'alpha.md' })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('treeitem', { name: 'beta.md', exact: true }).click()
  await expect(page.getByRole('tab', { name: 'beta.md' })).toHaveAttribute('aria-selected', 'true')

  // 1. Edit mode: scroll alpha.md and beta.md to distinct positions (caret remains at top), switch tabs back and forth
  await page.getByRole('tab', { name: 'alpha.md' }).click()
  await expect(page.locator('.cm-scroller')).toBeVisible()
  const alphaEditTarget = await page.locator('.cm-scroller').evaluate(el => {
    const target = Math.min(1800, Math.floor((el.scrollHeight - el.clientHeight) * 0.6))
    el.scrollTop = target
    return el.scrollTop
  })
  expect(alphaEditTarget).toBeGreaterThan(600)
  await page.waitForTimeout(80)

  await page.getByRole('tab', { name: 'beta.md' }).click()
  await expect(page.locator('.cm-scroller')).toBeVisible()
  const betaEditTarget = await page.locator('.cm-scroller').evaluate(el => {
    const target = Math.min(900, Math.floor((el.scrollHeight - el.clientHeight) * 0.3))
    el.scrollTop = target
    return el.scrollTop
  })
  expect(betaEditTarget).toBeGreaterThan(300)
  await page.waitForTimeout(80)

  // Switch back to alpha.md (and wait a couple frames to ensure CodeMirror measure doesn't jump back to 0)
  await page.getByRole('tab', { name: 'alpha.md' }).click()
  await expect
    .poll(() => page.locator('.cm-scroller').evaluate(el => el.scrollTop))
    .toBeGreaterThan(alphaEditTarget - 120)
  await page.waitForTimeout(150)
  const alphaEditRestored = await page.locator('.cm-scroller').evaluate(el => el.scrollTop)
  expect(Math.abs(alphaEditRestored - alphaEditTarget)).toBeLessThan(120)

  // Switch back to beta.md -> also preserved
  await page.getByRole('tab', { name: 'beta.md' }).click()
  await expect
    .poll(() => page.locator('.cm-scroller').evaluate(el => el.scrollTop))
    .toBeGreaterThan(betaEditTarget - 120)

  // 2. Preview mode: scroll alpha.md & beta.md in Preview, switch tabs back and forth
  await page.getByRole('tab', { name: 'alpha.md' }).click()
  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: '阅读预览' }).click()
  const preview = page.getByTestId('markdown-preview')
  await expect(preview).toBeVisible()

  const alphaPreviewTarget = await preview.evaluate(el => {
    const target = Math.min(2000, Math.floor((el.scrollHeight - el.clientHeight) * 0.65))
    el.scrollTop = target
    return el.scrollTop
  })
  expect(alphaPreviewTarget).toBeGreaterThan(600)
  await page.waitForTimeout(80)

  await page.getByRole('tab', { name: 'beta.md' }).click()
  await expect(preview).toBeVisible()
  const betaPreviewTarget = await preview.evaluate(el => {
    const target = Math.min(1000, Math.floor((el.scrollHeight - el.clientHeight) * 0.35))
    el.scrollTop = target
    return el.scrollTop
  })
  expect(betaPreviewTarget).toBeGreaterThan(300)
  await page.waitForTimeout(80)

  // Switch back to alpha.md in Preview -> exact reading progress preserved
  await page.getByRole('tab', { name: 'alpha.md' }).click()
  await expect(preview).toBeVisible()
  await expect
    .poll(() => preview.evaluate(el => el.scrollTop))
    .toBeGreaterThan(alphaPreviewTarget - 20)
  const alphaPreviewRestored = await preview.evaluate(el => el.scrollTop)
  expect(Math.abs(alphaPreviewRestored - alphaPreviewTarget)).toBeLessThan(20)

  // Switch back to beta.md in Preview -> also preserved
  await page.getByRole('tab', { name: 'beta.md' }).click()
  await expect(preview).toBeVisible()
  await expect
    .poll(() => preview.evaluate(el => el.scrollTop))
    .toBeGreaterThan(betaPreviewTarget - 20)

  // 3. Switch back to alpha.md -> back to Edit mode -> Edit scroll position survived display:none AND tab switch!
  await page.getByRole('tab', { name: 'alpha.md' }).click()
  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: '实时编辑' }).click()
  await expect(page.locator('.cm-scroller')).toBeVisible()
  await expect
    .poll(() => page.locator('.cm-scroller').evaluate(el => el.scrollTop))
    .toBeGreaterThan(alphaEditTarget - 120)

  expect(problems).toEqual([])
})
