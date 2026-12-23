import { expect, test } from './fixtures.ts'

const NOTE = '# Mock note\n\nOld line.\n'

test.use({ workspaceFiles: { 'mock-note.md': NOTE }, applyEdits: true })

test('a later edit survives approval and a fresh diff can be rejected', async ({ app: page, server, problems }) => {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await composer.fill('请修改笔记')
  await agent.getByRole('button', { name: '发送' }).click()
  const cards = agent.getByRole('group', { name: '修改 mock-note.md' })
  await expect(cards.first()).toContainText('Old line.')
  const latest = '# My revised note\nKeep this line.\n'
  await server.write('mock-note.md', latest)
  await cards.first().getByRole('button', { name: '允许修改' }).click()
  await expect(agent).toContainText('目标文件已变化')
  expect(await server.read('mock-note.md')).toBe(latest)
  await agent.getByRole('button', { name: '重新请求审批' }).click()
  await expect(cards).toHaveCount(2)
  await expect(cards.last()).toContainText('Keep this line.')
  await cards.last().getByRole('button', { name: '拒绝' }).click()
  await expect(cards.last()).toContainText('已拒绝')
  expect(await server.read('mock-note.md')).toBe(latest)
  expect(problems).toEqual([])
})

// Folio's own edit tool never writes by itself: the server checks the file again on approval.
test('a proposed note edit is written on approval and refused once the note has changed', async ({ app: page, server, problems }) => {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  const cards = agent.getByTestId('review-proposal-card')
  const propose = async () => {
    await composer.fill('请提议一处补充')
    await agent.getByRole('button', { name: '发送' }).click()
  }

  await propose()
  await expect(cards).toHaveCount(1)
  await expect(cards.first().locator('[data-kind="added"]').last()).toContainText('Proposed line.')
  expect(await server.read('mock-note.md')).toBe(NOTE)
  await cards.first().getByRole('button', { name: '确认写入' }).click()
  await expect(cards.first()).toContainText('已写入磁盘')
  expect(await server.read('mock-note.md')).toBe(`${NOTE}\nProposed line.\n`)

  await propose()
  await expect(cards).toHaveCount(2)
  const latest = '# My revised note\nKeep this line.\n'
  await server.write('mock-note.md', latest)
  await cards.last().getByRole('button', { name: '确认写入' }).click()
  await expect(cards.last()).toContainText('已失效（文件已变化）')
  expect(await server.read('mock-note.md')).toBe(latest)
  expect(problems).toEqual([])
})

// The agent reads and writes files on disk. A note with unsaved edits used to end in a conflict
// after an accepted edit: reload lost the user's text, overwrite lost the agent's.
test('unsaved note edits are saved before the agent edits the same note', async ({ app: page, server, problems }) => {
  await page.getByRole('treeitem', { name: 'mock-note.md' }).click()
  const tab = page.getByRole('tab', { name: 'mock-note.md' })
  const editor = page.getByRole('textbox', { name: '编辑器：mock-note.md' })
  await expect(editor).toContainText('Old line.')

  // Type without saving.
  await editor.click()
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.type('我的时间点')
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toBeVisible()

  // Sending saves the note first, so the agent sees what the user sees.
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await composer.fill('请 edit 这篇笔记')
  await agent.getByRole('button', { name: '发送' }).click()
  await expect.poll(() => server.read('mock-note.md')).toContain('我的时间点')
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toHaveCount(0)

  // Accepting writes the agent's version; the editor follows the disk without a conflict bar.
  const card = agent.getByRole('group', { name: '修改 mock-note.md' })
  await card.getByRole('button', { name: '允许修改' }).click()
  await expect(card.getByText('已允许')).toBeVisible()
  await expect.poll(() => server.read('mock-note.md')).toContain('New line from the mock backend.')
  await expect(editor).toContainText('New line from the mock backend.')
  await expect(page.getByText('已在磁盘上被修改')).toHaveCount(0)
  await expect(tab.getByRole('img', { name: '有未保存的修改' })).toHaveCount(0)

  expect(problems).toEqual([])
})
