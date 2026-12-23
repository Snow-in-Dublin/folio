import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixtures.ts'

test('opens another folder, stays untrusted, then trusts it', async ({ app: page, server }) => {
  await mkdir(join(server.other, 'notes'))
  await writeFile(join(server.other, 'notes', 'second.md'), '第二份')

  await page.getByRole('button', { name: '切换文件夹' }).click()
  await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
  const dialog = page.getByRole('dialog', { name: '打开文件夹' })
  await expect(dialog).toBeVisible()
  await page.screenshot({ path: test.info().outputPath('folder.png') })
  await dialog.getByLabel('当前路径').fill(server.other)
  await dialog.getByLabel('当前路径').press('Enter')
  await dialog.getByRole('option', { name: 'notes' }).dblclick()
  await dialog.getByRole('button', { name: /^打开〈/ }).click()

  const trust = page.getByRole('dialog', { name: '是否信任此文件夹？' })
  await expect(trust).toContainText(server.other)
  await trust.getByRole('button', { name: '暂不信任，仅浏览和编辑' }).click()
  await expect(page.getByRole('treeitem', { name: 'second.md' })).toBeVisible()
  await expect(page.getByRole('button', { name: '未信任，打开 AI 后端设置' })).toBeVisible()
})

test('asks before switching away from unsaved edits', async ({ app: page, server }) => {
  // Disable 1s autosave so welcome.md stays dirty while FolderDialog browses server.other.
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '工作区', exact: true }).click()
  await page.getByTestId('editor-autosave-select').click()
  await page.getByRole('option', { name: '仅手动保存' }).click()
  await page.keyboard.press('Escape')

  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  await page.getByRole('textbox', { name: '编辑器：welcome.md' }).click()
  await page.keyboard.type('未保存')
  await page.getByRole('button', { name: '切换文件夹' }).click()
  await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
  const dialog = page.getByRole('dialog', { name: '打开文件夹' })
  await dialog.getByLabel('当前路径').fill(server.other)
  await dialog.getByLabel('当前路径').press('Enter')
  await dialog.getByRole('button', { name: /^打开〈/ }).click()
  await expect(page.getByRole('dialog', { name: '保存更改？' })).toBeVisible()
  await page.getByRole('button', { name: '取消' }).click()
  await expect(page.getByRole('treeitem', { name: 'welcome.md' })).toBeVisible()
  expect(server.dir).not.toBe(server.other)
})

test('a path typed while the first listing is loading is not mixed with it', async ({ app: page, server }) => {
  let release = (): void => undefined
  const released = new Promise<void>(resolve => { release = resolve })
  await page.routeWebSocket(/.*/, socket => {
    socket.connectToServer().onMessage(async message => {
      if (String(message).includes('"entries"') && String(message).includes('"parent"')) await released
      socket.send(message)
    })
  })
  await page.reload()
  await page.getByRole('button', { name: '切换文件夹' }).click()
  await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
  const path = page.getByRole('dialog', { name: '打开文件夹' }).getByLabel('当前路径')
  await path.click()
  await expect(path).toHaveValue('')
  release()
  await expect(path).not.toHaveValue('')
  await page.keyboard.insertText(server.other)
  await expect(path).toHaveValue(server.other)
})

test.describe('empty explorer', () => {
  test.use({ workspaceFiles: {} })

  test('offers a new file and the folder list', async ({ app: page, server }) => {
    await page.getByTestId('empty-new-file').click()
    await page.getByRole('textbox', { name: '新建文件' }).fill('笔记')
    await page.keyboard.press('Enter')
    await expect(page.getByRole('treeitem', { name: '笔记.md' })).toBeVisible()
    expect(await server.read('笔记.md')).toBe('')

    await page.getByRole('button', { name: '切换文件夹' }).click()
    await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
    await expect(page.getByRole('dialog', { name: '打开文件夹' })).toBeVisible()
  })

  test('the empty open-folder button uses the same list when the system dialog is off', async ({ app: page }) => {
    await page.setViewportSize({ width: 390, height: 700 })
    const expandSide = page.getByRole('button', { name: '展开侧栏' })
    if (await expandSide.isVisible()) await expandSide.click()
    const open = page.getByTestId('empty-open-folder')
    await expect(page.getByTestId('empty-new-file')).toBeVisible()
    await expect(open).toBeVisible()
    const button = await open.boundingBox()
    expect(button).not.toBeNull()
    expect((button?.x ?? 0) + (button?.width ?? 0)).toBeLessThanOrEqual(390)
    await open.click()
    const dialog = page.getByRole('dialog', { name: '打开文件夹' })
    await expect(dialog).toBeVisible()
    const box = await dialog.boundingBox()
    expect(box).not.toBeNull()
    expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
  })
})

test('fits the folder dialog at 390px', async ({ app: page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  const expandSide = page.getByRole('button', { name: '展开侧栏' })
  if (await expandSide.isVisible()) await expandSide.click()
  await page.getByRole('button', { name: '切换文件夹' }).click()
  await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
  const dialog = page.getByRole('dialog', { name: '打开文件夹' })
  const box = await dialog.boundingBox()
  expect(box).not.toBeNull()
  expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(390)
})

test('a second window switches folders while a hidden note has unsaved edits', async ({ app: page, server, context, problems }) => {
  await mkdir(join(server.other, 'target'))
  const original = await server.read('welcome.md')
  await writeFile(join(server.other, 'welcome.md'), 'Other folder')
  await server.write('hidden.md', 'Another tab')
  // Prepare the second window's folder picker first so 1s autosave does not flush welcome.md before switching.
  const other = await context.newPage()
  await other.goto(server.origin)
  await other.getByRole('button', { name: '切换文件夹' }).click()
  await other.getByRole('menuitem', { name: '打开文件夹…' }).click()
  const dialog = other.getByRole('dialog', { name: '打开文件夹' })
  await dialog.getByLabel('当前路径').fill(server.other)
  await dialog.getByLabel('当前路径').press('Enter')
  await expect(dialog.getByRole('option', { name: 'target' })).toBeVisible()

  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
  await editor.click()
  await page.keyboard.press('ControlOrMeta+Home')
  await page.keyboard.type('unsaved in first folder')
  await page.getByRole('treeitem', { name: 'hidden.md' }).click()
  await expect(editor).toHaveCount(0)

  await dialog.getByRole('button', { name: /^打开〈/ }).click()

  const restore = page.getByRole('button', { name: '切回原工作区' })
  await expect(restore).toBeVisible()
  await page.getByRole('button', { name: '暂不信任，仅浏览和编辑' }).click()
  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  await expect(editor).toHaveText('Other folder')
  await restore.click()
  await expect(restore).toHaveCount(0)
  await expect(editor).toContainText('unsaved in first folder')
  expect(await server.read('welcome.md')).toBe(original)
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => server.read('welcome.md')).toBe('unsaved in first folder' + original)
  expect(await readFile(join(server.other, 'welcome.md'), 'utf8')).toBe('Other folder')
  expect(problems).toEqual([])
})
