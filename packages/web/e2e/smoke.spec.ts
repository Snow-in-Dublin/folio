import { expect, test } from './fixtures.ts'

test('direct local launch needs no URL credentials, including after a session expires', async ({ page, server }) => {
  expect(server.url).toBe(`${server.origin}/`)
  const response = await page.goto(server.origin)
  expect(response?.status()).toBe(200)
  expect(response?.request().redirectedFrom()).toBeNull()
  await expect(page.getByRole('treeitem', { name: 'welcome.md' })).toBeVisible()
  await page.context().clearCookies()
  await page.reload()
  await expect(page.getByRole('treeitem', { name: 'welcome.md' })).toBeVisible()
  await expect(page).toHaveURL(server.url)
})

test('opens a note, edits and saves it, asks the agent and approves an edit', async ({ app: page, server, problems }) => {
  // The shell: title bar with the backend pill driven by `backend/status`, explorer from `fs/list`.
  await expect(page).toHaveTitle('Folio')
  await expect(page.getByRole('button', { name: /Folio E2E Fake Backend/ })).toBeVisible()
  await expect(page.getByRole('banner')).toContainText(/workspace/)

  // Open a Markdown file from the explorer.
  await page.getByRole('treeitem', { name: 'welcome.md' }).click()
  const tab = page.getByRole('tab', { name: 'welcome.md' })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
  await expect(editor).toContainText('这是一篇')

  // Live preview: anchors are chips, source markers are hidden away from the caret.
  const chip = editor.locator('.cm-anchor-chip').first()
  await expect(chip).toHaveText('12:30')
  await expect(editor).not.toContainText('folio://m/demo')
  await expect(editor).not.toContainText('**')

  // The video is not registered, so the chip says so instead of opening a player.
  await chip.click()
  await expect(page.getByText('找不到素材“demo”')).toBeVisible()

  // Edit: the tab shows an unsaved marker; Ctrl+S writes the file through `fs/write`.
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('新增的一行')
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toBeVisible()
  await page.keyboard.press('Control+s')
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toHaveCount(0)
  await expect.poll(() => server.read('welcome.md')).toContain('新增的一行')

  // Ask the agent. The composer attach row names the active file; "edit" makes the mock propose a change.
  const agent = page.getByRole('complementary', { name: 'Agent' })
  await expect(agent.getByTestId('reader-summary')).toContainText('welcome.md')
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill('请 edit 这篇笔记')
  await composer.press('Enter')

  // Streamed answer with a tool card, then the permission card with a diff.
  await expect(agent.getByText('请 edit 这篇笔记').first()).toBeVisible()
  const card = agent.getByRole('group', { name: '修改 mock-note.md' })
  await expect(card).toBeVisible()
  await expect(card.getByText('等待你的决定')).toBeVisible()
  await expect(card).toContainText('修改目标与本轮附带的“welcome.md”不同')
  await expect(agent.getByText('正在回答…')).toHaveCount(0)
  await expect(card.getByTestId('diff')).toContainText('New line from the mock backend.')
  await expect(card.locator('[data-kind="added"]')).toHaveCount(1)
  await expect(card.locator('[data-kind="removed"]')).toHaveCount(1)
  await expect(card.locator('[data-kind="context"]')).toHaveCount(2)
  const tools = agent.locator('summary').filter({ hasText: '工具调用' }).first()
  await expect(tools).toBeVisible()
  await expect(agent.getByRole('button', { name: /Search materials/ })).toHaveCount(0)
  await tools.click()
  await expect(agent.getByRole('button', { name: /Search materials/ })).toBeVisible()

  // Approve: the turn finishes and the anchors in the answer are chips.
  await card.getByRole('button', { name: '允许修改' }).click()
  await expect(card.getByText('已允许')).toBeVisible()
  await expect(agent.getByRole('button', { name: '停止' })).toHaveCount(0)
  const answerChip = agent.locator('button[data-anchor-kind="time"]')
  await expect(answerChip).toHaveText('12:30')
  await expect(agent.locator('button[data-anchor-kind="page"]')).toHaveText('第 42 页')
  await answerChip.click()
  await expect(page.getByText('找不到素材“demo”').last()).toBeVisible()

  expect(problems).toEqual([])
})

test('rejecting the edit leaves the card marked as rejected', async ({ app: page }) => {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill('modify please')
  await composer.press('Enter')
  const card = agent.getByRole('group', { name: '修改 mock-note.md' })
  await card.getByRole('button', { name: '拒绝' }).click()
  await expect(card.getByText('已拒绝')).toBeVisible()
})
