import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './fixtures.ts'

/** Screenshots of the running app for comparing it with the Figma frames (M1B_SHOTS_DIR, default test-results/shots). */
const SHOTS = process.env['M1B_SHOTS_DIR'] ?? join(import.meta.dirname, '..', 'test-results', 'shots')

const LECTURE_NOTE = `# 第4讲 特征值与特征向量

来源 [线代第4讲](folio://m/la04?t=0) · 10-21 由预处理生成 · 已修订

## 1. 为什么要研究特征向量

我们先问一个问题：矩阵作用在向量上，有没有哪些方向是不会改变的？ [10:05](folio://m/la04?t=605)

> **定义** 若 Av = λv 且 v ≠ 0，则称 λ 为 A 的特征值，v 为属于 λ 的特征向量。 [12:30](folio://m/la04?t=750)

## 2. 几何直观

- 一般的向量经过变换后方向会改变。 [12:04](folio://m/la04?t=724)
- 特征向量只被拉伸或压缩[12:48](folio://m/la04?t=768)，方向保持不变；当 λ < 0 时方向反转。

## 3. 求特征值

由 Av = λv 得 (A − λI)v = 0。要有非零解，必须 det(A − λI) = 0，这就是特征方程。 [18:40](folio://m/la04?t=1120)
`

test.use({
  workspaceFiles: {
    '笔记/第3讲 矩阵乘法.md': '# 第3讲 矩阵乘法\n',
    '笔记/第4讲 特征值.md': LECTURE_NOTE,
    '笔记/样本/线代第3讲.md': '# 样本\n',
    '术语表.md': '# 术语表\n',
    '线代第4讲.mp4': '',
  },
})

test('screenshots: main screen and settings', async ({ app: page }) => {
  await mkdir(SHOTS, { recursive: true })

  // Like the Figma frame: the lecture video on the left, the note on the right.
  await page.getByRole('treeitem', { name: '笔记', exact: true }).click()
  await page.getByRole('treeitem', { name: '线代第4讲.mp4' }).click()
  await expect(page.getByTestId('video-error')).toBeVisible()
  await page.getByRole('banner').getByRole('button', { name: '拆分编辑器' }).click()
  await page.getByRole('treeitem', { name: '第4讲 特征值.md' }).click()
  const editor = page.getByRole('textbox', { name: '编辑器：第4讲 特征值.md' })
  await expect(editor.locator('.cm-anchor-chip').first()).toBeVisible()
  await editor.getByText('特征向量只被拉伸或压缩').click()

  // A question that makes the mock propose an edit: first the pending approval card ...
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill('老师在这里画的图我没看懂，为什么说特征向量的方向不变？请修改笔记，补进 λ < 0 的情况。')
  await composer.press('Enter')
  const card = agent.getByRole('group', { name: '修改 mock-note.md' })
  await expect(card.getByText('等待你的决定')).toBeVisible()
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(SHOTS, 'main-approval.png') })

  // ... then the finished turn.
  await card.getByRole('button', { name: '允许修改' }).click()
  await expect(card.getByText('已允许')).toBeVisible()
  await expect(agent.locator('button[data-anchor-kind="page"]')).toBeVisible()
  await editor.getByText('特征向量只被拉伸或压缩').click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(SHOTS, 'main.png') })

  // Settings: the AI backend card with live status, capabilities and logs.
  await page.getByRole('navigation', { name: '活动栏' }).getByRole('button', { name: '设置' }).click()
  await expect(page.getByTestId('backend-status')).toHaveAttribute('data-status', 'running')
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(SHOTS, 'settings.png') })
  await page.getByRole('button', { name: '日志' }).click()
  await expect(page.getByTestId('backend-logs')).toBeVisible()
  await page.screenshot({ path: join(SHOTS, 'settings-logs.png') })
})
