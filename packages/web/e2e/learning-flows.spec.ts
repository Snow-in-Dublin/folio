import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, openSettings, test } from './fixtures.ts'

const exec = promisify(execFile)

async function makeClip(file: string, color: string): Promise<void> {
  await exec(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:d=3`, '-f', 'lavfi', '-i', 'sine=f=440:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
    { timeout: 40_000 },
  )
}

test.describe('architecture-1221 R0–R7 flows', () => {
  let scratch = ''
  let clipA = ''
  let clipB = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'folio-arch-1221-'))
    clipA = join(scratch, 'alpha.mp4')
    clipB = join(scratch, 'beta.mp4')
    await makeClip(clipA, 'blue')
    await makeClip(clipB, 'red')
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('per-video primary conversations isolate drafts, keep current on note switch, and list history without auto-prompting', async ({ app: page, server, problems }) => {
    await copyFile(clipA, join(server.dir, 'alpha.mp4'))
    await copyFile(clipB, join(server.dir, 'beta.mp4'))
    await writeFile(join(server.dir, 'alpha.srt'), '1\n00:00:00,000 --> 00:00:01,500\nAlpha line one\n', 'utf8')
    await writeFile(join(server.dir, 'beta.srt'), '1\n00:00:00,000 --> 00:00:01,500\nBeta line one\n', 'utf8')
    await page.reload()

    // Open alpha.mp4 -> auto-binds primary conversation WITHOUT sending any prompt.
    await page.getByRole('treeitem', { name: 'alpha.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    // Ensure removed E01 bars stay gone.
    await expect(page.getByTestId('watch-and-note-btn')).toHaveCount(0)
    await expect(page.getByTestId('open-context-pack')).toHaveCount(0)

    // Subtitle collapse toggle works cleanly.
    const collapse = page.getByTestId('transcript-collapse')
    await expect(collapse).toHaveAttribute('aria-expanded', 'true')
    await collapse.click()
    await expect(collapse).toHaveAttribute('aria-expanded', 'false')
    await collapse.click()
    await expect(collapse).toHaveAttribute('aria-expanded', 'true')

    const convBadge = page.getByTestId('active-conversation-title')
    await expect(convBadge).toContainText('alpha.mp4')
    const composer = page.getByRole('textbox', { name: '给 Agent 的消息' })
    await composer.fill('alpha 专属草稿')

    // Switch to beta.mp4 -> switches conversation and clears visible composer box (draft A preserved).
    await page.getByRole('treeitem', { name: 'beta.mp4' }).click()
    await expect(convBadge).toContainText('beta.mp4')
    await expect(composer).toHaveValue('')
    await composer.fill('beta 专属草稿')

    // Switch to note welcome.md -> keeps beta.mp4 conversation!
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await expect(convBadge).toContainText('beta.mp4')
    await expect(composer).toHaveValue('beta 专属草稿')

    // Switch back to alpha.mp4 -> restores alpha conversation & draft!
    await page.getByRole('treeitem', { name: 'alpha.mp4' }).click()
    await expect(convBadge).toContainText('alpha.mp4')
    await expect(composer).toHaveValue('alpha 专属草稿')

    // History list shows both conversations with draft indicator.
    await page.getByTestId('open-conversation-history').click()
    const history = page.getByTestId('conversation-history')
    await expect(history).toBeVisible()
    await expect(history).toContainText('alpha.mp4')
    await expect(history).toContainText('beta.mp4')
    await expect(history).toContainText('有草稿')
    await page.getByRole('button', { name: '返回对话' }).click()
    await expect(history).toHaveCount(0)

    expect(problems).toEqual([])
  })

  test('@ mentions insert on first Enter without sending, Ctrl+Shift+F searches workspace, and activeLine stays transparent', async ({ app: page, server, problems }) => {
    await server.write('notes/guide.md', '# 学习指南\n\n这里包含关键词 FolioSearchNeedle。\n')
    await page.reload()
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()

    // Active line background must be transparent (no bright dark stripe covering text).
    const activeLineBg = await page.locator('.cm-activeLine').first().evaluate(el => getComputedStyle(el).backgroundColor)
    expect(activeLineBg).toBe('rgba(0, 0, 0, 0)')

    // `@` mention menu appears; first Enter inserts, does NOT send.
    const composer = page.getByRole('textbox', { name: '给 Agent 的消息' })
    await composer.click()
    await composer.fill('看看 @gui')
    const menu = page.getByTestId('mention-menu')
    await expect(menu).toBeVisible()
    await expect(menu).toContainText('guide.md')
    await page.keyboard.press('Enter')
    await expect(menu).toHaveCount(0)
    await expect(composer).toHaveValue('看看 @notes/guide.md ')

    // Ctrl+Shift+F opens full-workspace search panel and finds needle.
    await page.keyboard.press('ControlOrMeta+Shift+f')
    const searchPanel = page.getByTestId('workspace-search-panel')
    await expect(searchPanel).toBeVisible()
    await searchPanel.getByTestId('workspace-search-input').fill('FolioSearchNeedle')
    await expect(searchPanel).toContainText('guide.md')

    expect(problems).toEqual([])
  })

  test('narrow settings keeps rowMeta uncollapsed (390px E10)', async ({ app: page, problems }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.getByRole('button', { name: '展开侧栏' })).toBeVisible()
    await openSettings(page)
    await page.getByTestId('settings-nav-bar').getByRole('combobox').click()
    await page.getByRole('option', { name: '工作区' }).click()
    const metaBox = await page.locator('#settings-workspace [class*="rowMeta"]').first().boundingBox()
    expect(metaBox?.width ?? 0).toBeGreaterThan(200)
    expect(problems).toEqual([])
  })
})
