import { expect, test } from './fixtures.ts'

test('C5 start page navigation, search, filter, pin, and Agent draft preservation', async ({ app: page, problems }) => {
  // Open welcome.md and type an unsent draft in Agent panel first.
  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await composer.fill('保留这段草稿')

  // Enter C5 Start page from sidebar footer Start button.
  await page.getByRole('button', { name: '开始页', exact: true }).click()
  const startPage = page.getByTestId('start-page')
  await expect(startPage).toBeVisible()
  await expect(startPage.getByTestId('start-ws-count')).toHaveText('1')
  await expect(startPage.getByTestId('start-file-row').first()).toContainText('welcome.md')

  // Search box filters by `/` shortcut and clears on first Escape without leaving Start page.
  await page.keyboard.press('/')
  await expect(startPage.getByTestId('start-search')).toBeFocused()
  await startPage.getByTestId('start-search').fill('welcome')
  await expect(startPage.getByTestId('start-file-row')).toHaveCount(1)
  await startPage.getByTestId('start-search').fill('no-such-file-xyz')
  await expect(startPage.getByTestId('start-file-row')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(startPage).toBeVisible()
  await expect(startPage.getByTestId('start-search')).toHaveValue('')

  // Pin current workspace via row context menu.
  const wsRow = startPage.getByTestId('start-ws-row').first()
  await wsRow.getByRole('button', { name: /更多操作/ }).click()
  await page.getByRole('menuitem', { name: '置顶' }).click()
  await expect(wsRow.getByLabel('已置顶')).toBeVisible()

  // Return to workbench; Agent draft MUST remain intact (not unmounted across Start page!).
  await startPage.getByTestId('start-back').click()
  await expect(startPage).toHaveCount(0)
  await expect(composer).toHaveValue('保留这段草稿')
  expect(problems).toEqual([])
})

test('N0-N6 note sources drawer, history restore, and independent generation manifest', async ({ app: page, server, problems }) => {
  // Open welcome.md, edit and save so at least one history version exists.
  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('\n版本二内容\n')
  await page.keyboard.press('ControlOrMeta+s')
  await expect.poll(() => server.read('welcome.md')).toContain('版本二内容')

  // Open Sources / History drawer.
  await page.getByTestId('doc-sources-btn').click()
  const drawer = page.getByTestId('note-sources-drawer')
  await expect(drawer).toBeVisible()
  await expect(drawer.getByTestId('note-sources-list')).toContainText('demo')

  // Switch to history tab and inspect saved version snapshot.
  await drawer.getByRole('tab', { name: '历史版本' }).click()
  await expect(drawer).toContainText('手动保存')
  await drawer.getByRole('button', { name: '关闭' }).last().click()

  // Open NoteGenerateModal from document header more menu.
  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: 'AI 生成笔记…' }).click()
  const gen = page.getByTestId('note-generate-modal')
  await expect(gen).toBeVisible()
  await expect(gen).toContainText('welcome.md')
  await gen.getByRole('button', { name: '取消' }).click()
  await expect(gen).toHaveCount(0)

  expect(problems).toEqual([])
})
