import { expect, test } from './fixtures.ts'
import type { Page } from '@playwright/test'

/** Presses Option plus a key the way macOS reports it: the typed character differs from the key. */
async function pressOption(page: Page, init: { key: string; code: string; keyCode: number; metaKey?: boolean }): Promise<boolean> {
  return page.evaluate(options => {
    const target = document.activeElement ?? document.body
    return !target.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, bubbles: true, cancelable: true, ...options }))
  }, init)
}

test.describe('on macOS', () => {
  test.use({ workspaceFiles: { 'a.md': 'alpha beta', 'b.md': 'second' } })
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel' }))
  })

  test('Option shortcuts work although Option changes the typed character', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'a.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：a.md' })
    await editor.click()
    await editor.evaluate(el => getSelection()?.selectAllChildren(el))
    expect(await pressOption(page, { key: '˙', code: 'KeyH', keyCode: 72 })).toBe(true)
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('tab', { name: 'a.md' }).getByRole('img', { name: '有未保存的修改' })).toBeVisible()

    const agent = page.getByRole('complementary', { name: 'Agent' })
    await expect(agent).toBeVisible()
    await pressOption(page, { key: '∫', code: 'KeyB', keyCode: 66, metaKey: true })
    await expect(agent).toBeHidden()
  })

  test('Option+Left moves by word in the editor and navigates back elsewhere', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'b.md' }).click()
    await page.getByRole('treeitem', { name: 'a.md' }).click()
    const tab = (name: string) => page.getByRole('tab', { name })
    await page.getByRole('textbox', { name: '编辑器：a.md' }).click()
    await pressOption(page, { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 })
    await expect(tab('a.md')).toHaveAttribute('aria-selected', 'true')
    await tab('a.md').focus()
    await pressOption(page, { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 })
    await expect(tab('b.md')).toHaveAttribute('aria-selected', 'true')
  })

  test('labels use the macOS symbols', async ({ app: page }) => {
    await page.keyboard.press('Meta+Shift+p')
    const palette = page.getByRole('dialog').filter({ has: page.getByRole('listbox') })
    await expect(palette).toContainText('⇧⌘P')
    await expect(palette).toContainText('⌘S')
    await expect(palette).not.toContainText('Ctrl')
  })
})
