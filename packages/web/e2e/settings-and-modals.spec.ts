import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, openSettings, test } from './fixtures.ts'
import { startServer } from './server.ts'

const exec = promisify(execFile)

async function makeClip(file: string): Promise<void> {
  await exec(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'color=c=#1e2436:s=320x180:d=20', '-f', 'lavfi', '-i', 'sine=f=440:d=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
    { timeout: 40_000 },
  )
}

const SRT = `1
00:00:01,000 --> 00:00:03,000
first line

2
00:00:05,000 --> 00:00:08,000
second line at five seconds
`

test.describe('UI revision regressions', () => {
  let scratch = ''
  let clip = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-ui-rev-'))
    clip = join(scratch, 'clip.mp4')
    await makeClip(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('persists dual-pane split, active second group, and ratio across full reload with no invalid_params', async ({ app: page, server }) => {
    const errors: string[] = []
    page.on('console', msg => {
      if (msg.type() === 'error') errors.push(msg.text())
    })
    await server.write('a.md', 'alpha')
    await server.write('b.md', 'beta')
    await page.reload()
    const split = page.getByRole('main').getByRole('button', { name: '拆分编辑器' })
    await page.getByRole('treeitem', { name: 'a.md' }).click()
    await split.click()
    // The new group is empty and focused, so the next file opens there.
    await page.getByRole('treeitem', { name: 'b.md' }).click()
    await page.getByRole('region', { name: '编辑器分栏 2' }).getByRole('textbox', { name: '编辑器：b.md' }).click()
    const divider = page.getByRole('separator', { name: '调整编辑器分栏比例' })
    await divider.press('ArrowLeft')
    await expect(divider).toHaveAttribute('aria-valuenow', '0.48')
    await page.waitForTimeout(700)

    await page.reload()
    await expect(page.getByRole('region', { name: '编辑器分栏 1' }).getByRole('tab', { name: 'a.md' })).toBeVisible()
    await expect(page.getByRole('region', { name: '编辑器分栏 2' }).getByRole('tab', { name: 'b.md' })).toBeVisible()
    await expect(page.getByRole('region', { name: '编辑器分栏 2' }).locator('[data-focused="true"]')).toBeVisible()
    await expect(page.getByRole('separator', { name: '调整编辑器分栏比例' })).toHaveAttribute('aria-valuenow', '0.48')

    // Unsplit and re-split to verify arbitrary runtime ID (3) still serializes as index 1.
    await page.getByRole('main').getByRole('button', { name: '合并编辑器分栏' }).click()
    await split.click()
    await page.waitForTimeout(700)
    await page.reload()
    await expect(page.getByRole('region', { name: /编辑器分栏/ })).toHaveCount(2)
    expect(errors.filter(e => e.includes('invalid_params'))).toHaveLength(0)
  })

  test('renders exactly one visible SettingsNav at 899, 600, and 390px', async ({ app: page }) => {
    await openSettings(page)
    for (const [w, h] of [[899, 800], [600, 800], [390, 844]] as const) {
      await page.setViewportSize({ width: w, height: h })
      await expect(page.locator('[data-testid="settings-nav-bar"]:visible, [data-testid="settings-nav-side"]:visible')).toHaveCount(1)
    }
  })

  test('keeps ImportDialog visible and interactive across 1440 -> 390 -> 1440 resize', async ({ app: page, server }) => {
    await copyFile(clip, join(server.dir, 'lesson.mp4'))
    await page.reload()
    const openImport = async () => {
      await page.getByRole('tab', { name: '资料库', exact: true }).click()
      // An empty library offers a second button below the toolbar's.
      await page.getByRole('button', { name: '导入素材' }).first().click()
    }
    await openImport()
    const dialog = page.getByRole('dialog', { name: '导入素材' })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('checkbox', { name: /lesson\.mp4/ }).check()

    await page.setViewportSize({ width: 390, height: 844 })
    await expect(dialog).toBeVisible()
    await expect(dialog.getByRole('checkbox', { name: /lesson\.mp4/ })).toBeChecked()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    // Underlying page must remain clickable.
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('tab', { name: '文件', exact: true }).click()
    await expect(page.getByRole('treeitem', { name: 'lesson.mp4' })).toBeVisible()
    await page.setViewportSize({ width: 1440, height: 900 })
    await openImport()
    await expect(dialog).toBeVisible()
  })

  test('Select supports keyboard navigation and returns focus to trigger on Escape', async ({ app: page }) => {
    await openSettings(page)
    const trigger = page.getByTestId('agent-driver-select')
    await trigger.focus()
    await page.keyboard.press('ArrowDown')
    const listbox = page.getByRole('listbox', { name: 'Agent 驱动' })
    await expect(listbox).toBeVisible()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await expect(listbox).toHaveCount(0)
    await expect(trigger).toBeFocused()
  })

  test('per-row cue insert keeps playback position intact and isolates rapid undo steps', async ({ app: page, server }) => {
    await copyFile(clip, join(server.dir, 'demo.mp4'))
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await writeFile(join(server.dir, 'notes.md'), 'start:')
    await page.reload()
    await page.getByRole('treeitem', { name: 'notes.md' }).click()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    const video = page.getByTestId('video-player').locator('video')
    await video.evaluate((node: HTMLVideoElement) => {
      node.currentTime = 12.5
      node.dispatchEvent(new Event('timeupdate'))
    })

    // Click row 2 (0:05) insert button while playback sits at 12.5s.
    await page.getByTestId('cue-insert-1').click()
    expect(await video.evaluate((node: HTMLVideoElement) => node.currentTime)).toBeCloseTo(12.5, 1)

    // Rapid second insert via row 1 (0:01) cue-insert button.
    await page.getByTestId('cue-insert-0').click()
    await page.getByRole('tab', { name: 'notes.md' }).click()
    const content = page.locator('.cm-content')
    await expect(content).toContainText('0:05')
    await expect(content).toContainText('0:01')

    // Single Ctrl+Z must undo ONLY the second insert (0:01), keeping 0:05!
    await content.click()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(content).toContainText('0:05')
    await expect(content).not.toContainText('0:01')
  })

  test('opens model roles without an error when the backend lacks global model listing', async ({ page }) => {
    const srv = await startServer({ 'welcome.md': '# hi\n' }, { noWorkbench: true })
    try {
      await page.goto(srv.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
      const settings = await openSettings(page, '模型角色')
      // Candidates come from the current session instead.
      await settings.getByTestId('role-select-vision').click()
      await expect(page.getByRole('listbox', { name: '视觉理解' }).getByRole('option', { name: /Mock Large/ })).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(settings.getByTestId('current-session-model-row')).toContainText('Mock Large')
      await expect(page.getByRole('alert')).toHaveCount(0)
    } finally {
      await srv.stop()
    }
  })

  test('renders compact C1 no-subtitle bar without duplicate preprocess button, removes context-pack UI, and opens the note generation dialog', async ({ app: page, server }) => {
    await copyFile(clip, join(server.dir, 'nosub.mp4'))
    await page.reload()
    await page.getByRole('treeitem', { name: 'nosub.mp4' }).click()
    const emptyBar = page.getByTestId('transcript-empty')
    await expect(emptyBar).toBeVisible()
    await expect(emptyBar).toContainText('没有可用字幕')
    await expect(page.getByTestId('transcript-reload')).toBeVisible()
    // Ensure empty bar does NOT duplicate the toolbar 预处理 button.
    await expect(emptyBar.getByRole('button', { name: '预处理' })).toHaveCount(0)

    const box = await emptyBar.boundingBox()
    expect(box?.height ?? 999).toBeLessThanOrEqual(124)

    // architecture-1221 explicitly removed the standalone context-pack button.
    await expect(page.getByTestId('open-context-pack')).toHaveCount(0)

    // Generation needs a verified driver: the dialog says why it cannot start and stays open.
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: 'AI 生成笔记…' }).click()
    const generate = page.getByTestId('note-generate-modal')
    await expect(generate).toBeVisible()
    await generate.getByRole('button', { name: /^开始生成/ }).click()
    await expect(generate.getByRole('alert')).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(generate).toHaveCount(0)
  })

  test('loads and edits learning presets via Folio LearningService even when backend has no _wb', async ({ page }) => {
    const srv = await startServer({ 'welcome.md': '# hi\n' }, { noWorkbench: true })
    try {
      await page.goto(srv.url)
      const settings = await openSettings(page, '提示词预设')
      await settings.getByRole('button', { name: /编辑预设/ }).first().click()
      await expect(page.getByTestId('preset-editor')).toBeVisible()
    } finally {
      await srv.stop()
    }
  })

  test('persists theme, locale, editor width, and attach-reader preferences on server across localStorage clear', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await expect(page.getByTestId('reader-summary')).toBeVisible()

    // Toggle dark theme in sidebar.
    await page.getByRole('button', { name: '切换到深色模式' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

    // Toggle wide editor width.
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '切换为宽屏阅读' }).click()
    await expect(page.locator('[data-width="wide"]')).toBeVisible()

    // Turn off attachReader context chip in Agent composer.
    await page.getByTestId('reader-summary').locator('button').click()
    await expect(page.getByTestId('reader-summary')).toHaveCount(0)

    // Switch interface language to English in Settings > Workspace.
    const settings = await openSettings(page, '工作区')
    await settings.getByTestId('interface-language-select').click()
    await page.getByRole('option', { name: 'English' }).click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await page.getByRole('dialog', { name: 'Settings' }).getByRole('button', { name: 'Close' }).click()

    // Confirm all four user settings landed on disk via settings/get, then wipe localStorage and reload.
    await expect.poll(() =>
      page.evaluate(async () => {
        const client = (window as unknown as { __wbClient: { request(m: string, p: unknown): Promise<{ user: Record<string, unknown> }> } }).__wbClient
        const view = await client.request('settings/get', {})
        return view.user
      }),
    ).toMatchObject({
      ui: { theme: 'dark', locale: 'en-US' },
      editor: { wideMode: true },
      agent: { attachReader: false },
    })

    await page.evaluate(() => localStorage.clear())
    await page.reload()

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
    await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
    await expect(page.locator('[data-width="wide"]')).toBeVisible()
    await expect(page.getByTestId('reader-summary')).toHaveCount(0)
  })
})
