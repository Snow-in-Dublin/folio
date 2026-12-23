import { expect, test } from './fixtures.ts'
import type { Locator } from '@playwright/test'

const NOTE = `# 公式

向量 $\\vec{ab}$ 和 $a + b$。

行内 $E = mc^2$ 结束。

$$
\\int_0^1 x^2 dx = \\frac{1}{3}
$$

| 量 | 式 |
|---|---|
| 根 | $\\sqrt{x}$ |

结尾
`

test.use({ workspaceFiles: { 'math.md': NOTE } })

/**
 * KaTeX positions glyphs with inline styles. When the page CSP drops them the markup still
 * looks right in the DOM, so check the geometry: superscripts up, denominators down.
 */
async function expectTypeset(scope: Locator) {
  const inline = scope.getByRole('math', { name: 'E = mc^2' })
  await expect(inline.locator('.katex-html')).toBeVisible()
  const layout = await inline.evaluate(root => {
    const box = (text: string) => {
      const hit = [...root.querySelectorAll('.katex-html span')].find(el => el.children.length === 0 && el.textContent === text)
      if (hit === undefined) throw new Error(`no glyph ${text}`)
      return hit.getBoundingClientRect()
    }
    return { base: box('c').bottom, exponent: box('2').bottom, baseRight: box('c').right, exponentLeft: box('2').left }
  })
  expect(layout.exponent).toBeLessThan(layout.base - 2)
  expect(layout.exponentLeft).toBeGreaterThanOrEqual(layout.baseRight - 1)

  const block = scope.getByRole('math', { name: /int_0/ })
  const fraction = await block.evaluate(root => {
    const digits = [...root.querySelectorAll('.katex-html .mfrac span')].filter(el => el.children.length === 0 && /^[13]$/.test(el.textContent ?? ''))
    const top = (digit: string) => digits.find(el => el.textContent === digit)!.getBoundingClientRect().top
    return { numerator: top('1'), denominator: top('3') }
  })
  expect(fraction.numerator).toBeLessThan(fraction.denominator - 8)

  const dropped = await scope.locator('.katex [style]').evaluateAll(
    els => els.filter(el => el.getAttribute('style') !== '' && (el as HTMLElement).style.length === 0).length,
  )
  expect(dropped).toBe(0)
}

test('formulas are laid out in the editor and in the preview', async ({ app: page, problems }) => {
  await page.getByRole('treeitem', { name: 'math.md' }).click()
  const editor = page.getByRole('textbox', { name: '编辑器：math.md' })
  await expectTypeset(editor)
  await expect(editor.getByRole('math', { name: '\\sqrt{x}' }).locator('svg')).toBeVisible()

  await page.getByTestId('doc-more-btn').click()
  await page.getByRole('menuitem', { name: '切换为纯阅读预览' }).click()
  await expect(editor).toBeHidden()
  await expectTypeset(page.getByRole('tabpanel'))
  expect(problems).toEqual([])
})

test('formulas are laid out in an agent answer', async ({ app: page, problems }) => {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill('给我一个公式')
  await agent.getByRole('button', { name: '发送' }).click()
  await expect(agent.getByRole('log')).toContainText('Mock answer')
  await expectTypeset(agent.getByRole('log'))
  expect(problems).toEqual([])
})

test('clicking a formula opens the LaTeX editor, which previews, reports errors and applies', async ({ app: page, problems }) => {
  await page.getByRole('treeitem', { name: 'math.md' }).click()
  const editor = page.getByRole('textbox', { name: '编辑器：math.md' })
  const glyphs = (latex: string) => editor.getByRole('math', { name: latex }).locator('.katex-html .mord').first()
  await glyphs('E = mc^2').click()
  const dialog = page.getByTestId('latex-quick-editor')
  const input = dialog.getByRole('textbox')
  await expect(input).toHaveValue('E = mc^2')
  await input.fill('\\frac{1}{')
  await expect(dialog.getByRole('status')).toBeVisible()
  await input.fill('\\frac{1}{3}')
  await expect(dialog.getByRole('status')).toHaveCount(0)
  await expect(dialog.getByRole('math', { name: '\\frac{1}{3}' }).locator('.mfrac')).toBeVisible()

  // Clicking another formula switches to it.
  await glyphs('a + b').click()
  await expect(input).toHaveValue('a + b')
  await input.fill('a - b')
  await dialog.getByRole('button', { name: '应用' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(editor.getByRole('math', { name: 'a - b' })).toHaveCount(0)
  await expect(editor).toContainText('$a - b$')
  expect(problems).toEqual([])
})
