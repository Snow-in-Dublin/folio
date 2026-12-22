import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from './fixtures.ts'

const exec = promisify(execFile)

test.describe('import material dialog', () => {
  let clip = ''
  let scratch = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-import-'))
    clip = join(scratch, 'clip.mp4')
    await exec(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', clip],
      { timeout: 40_000 },
    )
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('registers a workspace video without starting preprocess', async ({ server, page }) => {
    await writeFile(join(server.dir, '线代第4讲.mp4'), await readFile(clip))
    await writeFile(join(server.dir, 'notes.md'), '# notes\n')
    await page.setViewportSize({ width: 1600, height: 900 })
    await page.goto(server.url)
    await expect(page).toHaveURL(`${server.origin}/`)
    await page.getByRole('tab', { name: '素材' }).click()
    await expect(page.getByText('还没有素材')).toBeVisible()
    await page.getByRole('button', { name: '导入素材' }).first().click()
    const dialog = page.getByRole('dialog', { name: '导入素材' })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByLabel('浏览工作区视频')).toBeVisible()
    await expect(dialog.getByRole('checkbox', { name: /notes\.md/ })).toHaveCount(0)
    const file = dialog.getByRole('checkbox', { name: /线代第4讲\.mp4/ })
    await file.check()
    // R6: ImportDialog defaults startNow to false so accidental bulk import never triggers paid preprocess.
    await expect(dialog.getByRole('button', { name: '导入', exact: true })).toBeVisible()
    await dialog.getByRole('checkbox', { name: '导入后立即开始预处理（按顺序排队）' }).check()
    await expect(dialog.getByRole('button', { name: '导入并开始' })).toBeVisible()
    await dialog.getByRole('checkbox', { name: '导入后立即开始预处理（按顺序排队）' }).uncheck()
    await dialog.getByRole('button', { name: '导入', exact: true }).click()
    await expect(dialog).toBeHidden()
    await expect(page.getByRole('list', { name: '已登记素材' })).toContainText('线代第4讲.mp4')
    await expect(page.getByRole('status')).toContainText('已导入 1 个文件')
    const registry = JSON.parse(await readFile(join(server.dir, '.folio', 'materials.json'), 'utf8')) as {
      materials: { path: string }[]
    }
    expect(registry.materials.map(row => row.path)).toContain('线代第4讲.mp4')

    const trigger = page.getByRole('button', { name: '导入素材' })
    await trigger.click()
    const again = page.getByRole('dialog', { name: '导入素材' })
    const registered = again.getByRole('checkbox', { name: /线代第4讲\.mp4/ })
    await expect(registered).toBeDisabled()
    await expect(again.getByText('已登记')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(again).toBeHidden()
    await expect(trigger).toBeFocused()
  })

  test('traps focus, closes on Escape, and does not overflow at 390', async ({ server, page }) => {
    await page.setViewportSize({ width: 390, height: 800 })
    await page.goto(server.url)
    await expect(page).toHaveURL(`${server.origin}/`)
    const expandSide = page.getByRole('button', { name: '展开侧栏' })
    if (await expandSide.isVisible()) await expandSide.click()
    await page.getByRole('tab', { name: '素材' }).click()
    await page.getByRole('button', { name: '导入素材' }).first().click()
    const dialog = page.getByRole('dialog', { name: '导入素材' })
    await expect(dialog).toBeVisible()
    await expect
      .poll(() =>
        page.evaluate(() => {
          const open = document.querySelector('dialog[open]')
          const active = document.activeElement
          return open !== null && active !== null && open.contains(active)
        }),
      )
      .toBe(true)
    await page.keyboard.press('Tab')
    await expect
      .poll(() =>
        page.evaluate(() => {
          const open = document.querySelector('dialog[open]')
          const active = document.activeElement
          const root = document.documentElement
          return open !== null && active !== null && open.contains(active) && root.scrollWidth === root.clientWidth
        }),
      )
      .toBe(true)
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
  })
})
