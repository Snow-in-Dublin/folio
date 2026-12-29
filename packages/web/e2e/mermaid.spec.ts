import { expect, test } from './fixtures.ts'

const MERMAID_NOTE = `# Mermaid 图表测试

上方段落说明。

\`\`\`mermaid title="核心流程"
flowchart TD
  A[开始学习] --> B{理解了吗?}
  B -->|是| C[整理笔记]
  B -->|否| D[回看视频]
\`\`\`

中间说明段落。

\`\`\`mermaid
sequenceDiagram
  Alice->>Bob: 你好 Folio
  Bob-->>Alice: 渲染正常
\`\`\`

\`\`\`mermaid title="语法错误示例"
graph TD
  A --> --> B
\`\`\`

结尾总结段落。
`

test.use({ workspaceFiles: { 'mermaid.md': MERMAID_NOTE } })

test('renders Mermaid diagrams in Live Preview, handles source toggle, lightbox zoom, and errors with zero CSP issues', async ({ app: page, problems }) => {
  await page.getByRole('treeitem', { name: 'mermaid.md' }).click()

  // Live Preview renders all 3 mermaid blocks: 2 valid SVGs + 1 graceful error card.
  const cmCards = page.getByTestId('mermaid-cm')
  await expect(cmCards).toHaveCount(3)

  const firstCard = cmCards.nth(0)
  await expect(firstCard).toHaveAttribute('data-state', 'ready')
  await expect(firstCard.locator('[data-testid="mermaid-svg"] svg')).toBeVisible()
  const box = await firstCard.locator('[data-testid="mermaid-svg"] svg').boundingBox()
  expect(box).not.toBeNull()
  expect(box!.width).toBeGreaterThan(80)
  expect(box!.height).toBeGreaterThan(80)

  // Verify embedded <style> sheet loaded under Folio's strict nonce CSP (not blocked!).
  const styleLoaded = await firstCard.locator('[data-testid="mermaid-svg"] svg style').first().evaluate(
    el => Boolean((el as HTMLStyleElement).sheet && (el as HTMLStyleElement).sheet!.cssRules.length > 0),
  )
  expect(styleLoaded).toBe(true)

  const secondCard = cmCards.nth(1)
  await expect(secondCard).toHaveAttribute('data-state', 'ready')
  await expect(secondCard.locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  // Invalid Mermaid shows soft error banner + raw source fallback.
  const errorCard = cmCards.nth(2)
  await expect(errorCard).toHaveAttribute('data-state', 'error')
  await expect(errorCard.getByTestId('mermaid-error')).toContainText('Mermaid 语法解析失败')
  await expect(errorCard.getByTestId('mermaid-error')).toContainText('A --> --> B')

  // Lightbox expand, zoom in/out, reset, and Escape close.
  await firstCard.getByRole('button', { name: '放大查看' }).click()
  const lightbox = page.getByTestId('mermaid-lightbox')
  await expect(lightbox).toBeVisible()
  const lightboxSvg = lightbox.locator('[data-testid="mermaid-lightbox-svg"] svg')
  await expect(lightboxSvg).toBeVisible()
  const lbBox = await lightboxSvg.boundingBox()
  expect(lbBox).not.toBeNull()
  expect(lbBox!.width).toBeGreaterThan(200)
  expect(lbBox!.height).toBeGreaterThan(200)
  await expect(lightbox.getByTestId('mermaid-zoom-label')).toHaveText('100%')
  await lightbox.getByRole('button', { name: '放大' }).click()
  await expect(lightbox.getByTestId('mermaid-zoom-label')).toHaveText('125%')
  await lightbox.getByRole('button', { name: '重置缩放' }).click()
  await expect(lightbox.getByTestId('mermaid-zoom-label')).toHaveText('100%')
  await page.keyboard.press('Escape')
  await expect(lightbox).toHaveCount(0)

  // Ctrl+A must NOT explode rendered Mermaid blocks.
  await page.locator('.cm-line', { hasText: '结尾总结段落' }).first().click()
  await page.keyboard.press('Control+a')
  await expect(cmCards).toHaveCount(3)

  // Insert lines above, then click 源码 on first card to reveal source at updated offset.
  await page.locator('.cm-line').first().click()
  await page.keyboard.type('新增一行\n')
  await firstCard.locator('.cm-lp-mermaid-btn').click()
  await expect(cmCards).toHaveCount(2)
  await expect(page.locator('.cm-line', { hasText: '```mermaid title="核心流程"' })).toBeVisible()

  // Ctrl+F while editing keeps raw source open.
  await page.keyboard.press('Control+f')
  await expect(page.locator('.cm-panel.cm-search')).toBeVisible()
  await expect(cmCards).toHaveCount(2)
  await page.keyboard.press('Escape')

  // Clicking outside collapses back into the rendered Mermaid card.
  await page.locator('.cm-line', { hasText: '结尾总结段落' }).first().click()
  await expect(cmCards).toHaveCount(3)
  await expect(cmCards.nth(0).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  // Switch to Read-only Preview mode: diagrams render, View Source toggles, Lightbox works.
  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: '切换为纯阅读预览' }).click()
  const preview = page.getByTestId('markdown-preview')
  await expect(preview).toBeVisible()
  const previewCards = preview.getByTestId('mermaid-block')
  await expect(previewCards).toHaveCount(3)
  await expect(previewCards.nth(0).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()
  await expect(previewCards.nth(1).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()
  await expect(previewCards.nth(2).getByTestId('mermaid-error')).toBeVisible()

  // Toggle View Source in Preview mode.
  await previewCards.nth(0).getByRole('button', { name: '查看源码' }).click()
  await expect(previewCards.nth(0).locator('pre code')).toContainText('开始学习')
  await previewCards.nth(0).getByRole('button', { name: '返回图表' }).click()
  await expect(previewCards.nth(0).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  // Switch light/dark theme and verify diagram re-renders cleanly with zero errors.
  const themeBtn = page.getByRole('button', { name: /切换到(?:浅色|深色)模式/ })
  await themeBtn.click()
  await expect(previewCards.nth(0).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  expect(problems).toEqual([])
})

test('inserts Mermaid via /mermaid slash command and renders Mermaid in Agent chat', async ({ app: page, problems }) => {
  await page.getByRole('treeitem', { name: 'mermaid.md' }).click()
  const cmCards = page.getByTestId('mermaid-cm')
  await expect(cmCards).toHaveCount(3)

  // Move to end of document and trigger /mermaid slash command.
  const lastLine = page.locator('.cm-line', { hasText: '结尾总结段落' }).first()
  await lastLine.click()
  await page.keyboard.press('End')
  await page.keyboard.type('\n\n/merm')
  const slashMenu = page.getByTestId('slash-command-menu')
  await expect(slashMenu).toBeVisible()
  await slashMenu.getByRole('option', { name: /Mermaid 图表/ }).click()

  // While cursor stays inside the newly inserted block, it stays open for editing.
  await expect(page.locator('.cm-line', { hasText: 'A[开始] --> B[处理]' })).toBeVisible()
  // Click back to top heading to collapse and render the new diagram.
  await page.locator('.cm-line').first().click()
  await expect(cmCards).toHaveCount(4)
  await expect(cmCards.nth(3)).toHaveAttribute('data-state', 'ready')
  await expect(cmCards.nth(3).locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  // Agent chat renders Mermaid diagram in assistant reply.
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill('给我画一个 mermaid 流程图')
  await agent.getByRole('button', { name: '发送' }).click()
  const agentMermaid = agent.getByRole('log').getByTestId('mermaid-block')
  await expect(agentMermaid).toHaveCount(1)
  await expect(agentMermaid).toHaveAttribute('data-state', 'ready')
  await expect(agentMermaid.locator('[data-testid="mermaid-svg"] svg')).toBeVisible()

  expect(problems).toEqual([])
})
