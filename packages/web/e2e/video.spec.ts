import { execFile } from 'node:child_process'
import { copyFile } from 'node:fs/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from './fixtures.ts'
import type { Page } from '@playwright/test'

const exec = promisify(execFile)

async function makeClip(file: string): Promise<void> {
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=20', '-f', 'lavfi', '-i', 'sine=f=440:d=20', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file], { timeout: 40_000 })
}

const SRT = `1
00:00:01,000 --> 00:00:03,000
first line

2
00:00:05,000 --> 00:00:07,000
second line
`

test.describe.configure({ mode: 'serial' })

test.describe('video player', () => {
  let clip = ''
  let scratch = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-video-'))
    clip = join(scratch, 'demo.mp4')
    await makeClip(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('reconnecting preserves video, hidden note, conversation and next question together', async ({ app: page, server, problems }) => {
    await copyFile(clip, join(server.dir, 'demo.mp4'))
    await server.write('demo.srt', SRT)
    await page.reload()
    // Open demo.mp4 first so conversation belongs to demo.mp4's R3 primary conversation throughout reconnect.
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('active-conversation-title')).toContainText('demo.mp4')
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const question = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await question.fill('before reconnect')
    await agent.getByRole('button', { name: '发送' }).click()
    await expect(agent.getByRole('log')).toContainText('Mock answer')
    await expect(question).toHaveValue('')
    await question.fill('next question')
    const original = await server.read('welcome.md')
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const editor = page.getByRole('textbox', { name: '编辑器：welcome.md' })
    await editor.click()
    await page.keyboard.press('ControlOrMeta+Home')
    await page.keyboard.type('before saving')
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await page.getByRole('button', { name: 'second line' }).click()
    const video = page.getByTestId('video-player').locator('video')
    const position = () => video.evaluate((el: HTMLVideoElement) => el.currentTime)
    await expect.poll(position).toBeCloseTo(5, 0)

    await page.evaluate(async () => {
      interface TestClient {
        dispose(): void
        connect(): void
        subscribe(listener: (message: { type: string }) => void): () => void
      }
      const client = (window as unknown as { __wbClient: TestClient }).__wbClient
      client.dispose()
      await new Promise<void>(resolve => {
        const stop = client.subscribe(message => {
          if (message.type !== 'hello') return
          stop()
          resolve()
        })
        client.connect()
      })
    })
    await expect.poll(position).toBeCloseTo(5, 0)
    await expect(question).toHaveValue('next question')
    await expect(agent.getByRole('log')).toContainText('before reconnect')
    await expect(page.getByTestId('draft-recovery')).toHaveCount(0)
    await page.getByRole('tab', { name: 'welcome.md' }).click()
    await expect(editor).toContainText('before saving')
    expect(await server.read('welcome.md')).toBe(original)
    await page.keyboard.press('ControlOrMeta+s')
    await expect.poll(() => server.read('welcome.md')).toBe('before saving' + original)
    expect(problems).toEqual([])
  })

  test('plays, seeks a transcript row, and inserts a time link', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await page.reload()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    const video = page.getByTestId('video-player').locator('video')
    await expect(video).toBeVisible()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement | null
      return node !== null && node.readyState >= 2
    })
    await video.evaluate((node: HTMLVideoElement) => node.play())
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement
      return node.currentTime > 0.2
    })
    await expect(page.getByTestId('transcript')).toContainText('second line')
    await page.getByRole('button', { name: 'second line' }).click()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement
      return Math.abs(node.currentTime - 5) < 0.5
    })
    // Open welcome.md in a co-visible split pane so CueRow exposes the per-row timestamp insert button.
    await page.getByRole('button', { name: '拆分编辑器' }).first().click()
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await page.getByRole('button', { name: 'second line' }).hover()
    await page.getByTestId('cue-insert-1').click({ force: true })
    await expect(page.locator('.cm-content')).toContainText('0:05')
  })

  test('a second window switches folders while the library and a same-name video are open', async ({ server, app: page, context }) => {
    await copyFile(clip, join(server.dir, 'demo.mp4'))
    await copyFile(clip, join(server.other, 'demo.mp4'))
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await writeFile(join(server.other, 'demo.srt'), SRT.replace('first line', 'other folder'))
    await mkdir(join(server.other, 'target'))
    await page.reload()
    const file = page.getByRole('treeitem', { name: 'demo.mp4' })
    const video = page.getByTestId('video-player').locator('video')
    await file.click()
    await page.getByRole('button', { name: 'second line' }).click()
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(5, 0)
    await page.getByRole('tab', { name: '资料库' }).click()
    await expect(page.getByRole('list', { name: '已登记素材' })).toContainText('demo.mp4')

    const other = await context.newPage()
    await other.goto(server.origin)
    const explorerTab = other.getByRole('tab', { name: '文件' })
    await expect(explorerTab).toBeVisible()
    if ((await explorerTab.getAttribute('aria-selected')) !== 'true') await explorerTab.click()
    await other.getByRole('button', { name: '切换文件夹' }).click()
    await other.getByRole('menuitem', { name: '打开文件夹…' }).click()
    const dialog = other.getByRole('dialog', { name: '打开文件夹' })
    await dialog.getByLabel('当前路径').fill(server.other)
    await dialog.getByLabel('当前路径').press('Enter')
    await expect(dialog.getByRole('option', { name: 'target' })).toBeVisible()
    await dialog.getByRole('button', { name: /^打开〈/ }).click()

    await expect(page.getByText('还没有素材')).toBeVisible()
    await expect(video).toHaveCount(0)
    await page.getByRole('tab', { name: '文件' }).click()
    await file.click()
    await expect(page.getByTestId('transcript')).toContainText('other folder')
    await expect.poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState)).toBeGreaterThan(0)
    expect(await video.evaluate((el: HTMLVideoElement) => el.currentTime)).toBe(0)
  })

  test('an anchor still opens the video after a reload', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await writeFile(join(server.dir, 'note.md'), '[0:08](folio://m/demo?t=8)\n')
    await page.reload()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.reload()
    await page.getByRole('treeitem', { name: 'note.md' }).click()
    // R2: anchor chip splits selectable text from clickable `.cm-anchor-jump` button.
    await page.locator('.cm-anchor-chip', { hasText: '0:08' }).locator('.cm-anchor-jump').click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement | null
      return node !== null && Number.isFinite(node.currentTime) && Math.abs(node.currentTime - 8) < 0.8
    })
  })

  test('closed notes never receive a late link and a new target supports undo', async ({ server, app: page }) => {
    await copyFile(clip, join(server.dir, 'demo.mp4'))
    await server.write('closed.md', 'unchanged')
    await page.reload()
    await page.getByRole('treeitem', { name: 'closed.md' }).click()
    await page.getByRole('button', { name: '关闭 closed.md' }).click()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    // Alt+T (while focus is inside the player) opens inline non-blocking new-note-panel when no note tab is open.
    await page.getByTestId('video-player').getByRole('button', { name: '播放' }).focus()
    await page.keyboard.press('Alt+t')
    const newNotePanel = page.getByTestId('new-note-panel')
    await expect(newNotePanel).toBeVisible()
    await newNotePanel.getByRole('textbox', { name: '笔记文件名' }).fill('记录')
    await newNotePanel.getByRole('button', { name: '创建并记录' }).click()
    await expect(page.getByRole('tab', { name: '记录.md' })).toBeVisible()
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(page.locator('.cm-content')).toHaveText('')
    await page.getByRole('treeitem', { name: 'closed.md' }).click()
    await expect(page.getByRole('textbox', { name: '编辑器：closed.md' })).toHaveText('unchanged')
  })

  test('inserts into the focused note, replaces a selection, and undoes', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await writeFile(join(server.dir, 'a.md'), 'keep this\n')
    await writeFile(join(server.dir, 'b.md'), 'other\n')
    await page.reload()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.getByRole('button', { name: '拆分编辑器' }).first().click()
    await page.getByRole('treeitem', { name: 'b.md' }).click()
    await page.getByRole('treeitem', { name: 'a.md' }).click()
    await page.locator('.cm-content').click()
    await page.keyboard.press('ControlOrMeta+a')
    // Insert via per-row cue button replaces active selection in co-visible focused note `a.md`.
    await page.getByRole('button', { name: 'first line' }).hover()
    await page.getByTestId('cue-insert-0').click({ force: true })
    await expect(page.locator('.cm-content')).toContainText('0:01')
    await page.getByRole('tab', { name: 'b.md' }).click()
    await expect(page.locator('.cm-content')).not.toContainText('0:01')
    // Refocus a.md so the second cue insert targets a.md.
    await page.getByRole('tab', { name: 'a.md' }).click()
    await page.getByRole('button', { name: 'second line' }).hover()
    await page.getByTestId('cue-insert-1').click({ force: true })
    await expect(page.locator('.cm-content')).not.toContainText('keep this')
    // Each insert has its own undo boundary: first undo removes only the second insert; second undo restores "keep this".
    await page.locator('.cm-content').click()
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.cm-content')).toContainText('0:01')
    await expect(page.locator('.cm-content')).not.toContainText('0:05')
    await page.keyboard.press('ControlOrMeta+z')
    await expect(page.locator('.cm-content')).toContainText('keep this')
  })

  test('sends the material id and the playback position with a question', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await page.reload()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    const video = page.getByTestId('video-player').locator('video')
    await video.evaluate((node: HTMLVideoElement) => {
      node.currentTime = 8
      node.dispatchEvent(new Event('timeupdate'))
    })
    await page.getByRole('textbox', { name: '给 Agent 的消息' }).fill('这里在讲什么')
    await page.getByRole('button', { name: '发送' }).click()
    await page.waitForFunction(() => {
      const reader = (window as unknown as { __wbLastPrompt?: { materialId?: string; position?: { t?: number } } }).__wbLastPrompt
      return reader?.materialId === 'demo' && reader.position?.t === 8
    })
  })

  test('a huge time anchor does not blank the page', async ({ server, app: page }) => {
    await writeFile(join(server.dir, 'huge.md'), `[boom](folio://m/x?t=${'9'.repeat(400)})\n`)
    await page.reload()
    await page.getByRole('treeitem', { name: 'huge.md' }).click()
    await page.locator('.cm-content').getByText('boom').click()
    await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
    await expect(page.locator('body')).not.toContainText('界面出错了')
  })

  test('jumps from a note anchor and a chat chip', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await page.reload()
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await page.locator('.cm-anchor-chip', { hasText: '0:08' }).locator('.cm-anchor-jump').click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement | null
      return node !== null && node.readyState >= 1 && Math.abs(node.currentTime - 8) < 0.8
    })
  })

  test('switching focus between a reader note and a video preserves an active reader conversation', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'demo.mp4'), bytes)
    await writeFile(join(server.dir, 'demo.srt'), SRT)
    await page.reload()

    // Start chatting while focused on the reader note (`welcome.md`).
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await expect(composer).toBeEnabled()
    await composer.fill('reader focus preserved')
    await composer.press('Enter')
    await expect(agent.getByRole('log')).toContainText('reader focus preserved')
    await expect(agent.getByRole('button', { name: '停止' })).toHaveCount(0)

    // Focus the video tab, then focus back to the reader tab — the active conversation stays intact.
    await page.getByRole('treeitem', { name: 'demo.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await expect(agent.getByRole('log')).toContainText('reader focus preserved')

    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await expect(agent.getByRole('log')).toContainText('reader focus preserved')
  })
})

test.describe('subtitle overlay and playback rate', () => {
  let clip = ''
  let scratch = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-subs-'))
    clip = join(scratch, 'subs.mp4')
    await makeClip(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  async function openVideo(page: Page): Promise<void> {
    await page.reload()
    await page.getByRole('treeitem', { name: 'subs.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement | null
      return node !== null && node.readyState >= 2
    })
  }

  test('shows the current cue over the video, and the toggle, size and drag persist', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'subs.mp4'), bytes)
    await writeFile(join(server.dir, 'subs.srt'), SRT)
    await openVideo(page)

    const overlay = page.getByTestId('subtitle-overlay')
    await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => {
      node.currentTime = 5.5
    })
    await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => node.play())
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement
      return node.currentTime >= 5.2
    })
    await expect(overlay).toContainText('second line')

    // Drag: the stored position is the overlay centre, so moving by a quarter of the stage moves it.
    const stage = (await page.getByTestId('video-stage').boundingBox())!
    const box = (await overlay.boundingBox())!
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + stage.width / 4, box.y + box.height / 2)
    await page.mouse.up()
    const moved = (await overlay.boundingBox())!
    expect(Math.abs(moved.x + moved.width / 2 - (box.x + box.width / 2 + stage.width / 4))).toBeLessThan(6)

    await page.getByTestId('cc-trigger').click()
    const size = page.getByTestId('subtitle-size')
    const before = Number(await size.innerText())
    await page.getByRole('button', { name: '放大字幕' }).click()
    await expect(size).toHaveText(String(before + 1))
    expect(await overlay.evaluate((node: HTMLElement) => getComputedStyle(node).fontSize)).toBe(`${before + 1}px`)

    // Reload: the overlay comes back with the same size and place.
    await openVideo(page)
    await page.getByTestId('cc-trigger').click()
    await expect(page.getByTestId('subtitle-size')).toHaveText(String(before + 1))
    await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => {
      node.currentTime = 5.5
      node.dispatchEvent(new Event('timeupdate'))
    })
    await expect(page.getByTestId('subtitle-overlay')).toContainText('second line')

    await page.getByRole('checkbox', { name: '画面字幕' }).uncheck()
    await expect(page.getByTestId('subtitle-overlay')).toHaveCount(0)
    await page.reload()
    await page.getByRole('treeitem', { name: 'subs.mp4' }).click()
    await page.getByTestId('cc-trigger').click()
    await expect(page.getByRole('checkbox', { name: '画面字幕' })).not.toBeChecked()
  })

  test('subtitle keyboard, long lines and maximum size stay within the resized image', async ({ server, app: page }) => {
    await copyFile(clip, join(server.dir, 'subs.mp4'))
    await server.write('subs.srt', SRT.replace('first line', '很长的一句话'.repeat(12)))
    await openVideo(page)
    await page.getByRole('button', { name: 'second line' }).click()
    const overlay = page.getByTestId('subtitle-overlay')
    await expect(overlay).toBeVisible()
    const x = (await overlay.boundingBox())!.x
    await overlay.press('ArrowLeft')
    await expect.poll(async () => (await overlay.boundingBox())!.x).toBeCloseTo(x - 2, 0)
    await page.getByRole('button', { name: /很长的一句话/ }).click()
    await page.getByTestId('cc-trigger').click()
    await page.getByRole('button', { name: '重置样式' }).click()
    for (let i = 0; i < 30; i++) {
      const btn = page.getByRole('button', { name: '放大字幕' })
      if (await btn.isDisabled()) break
      await btn.click()
    }
    await expect(page.getByTestId('subtitle-size')).toHaveText('40')
    await page.keyboard.press('Escape')
    for (const width of [390, 1600]) {
      await page.setViewportSize({ width, height: 844 })
      await expect.poll(async () => {
        const box = (await overlay.boundingBox())!
        const stage = (await page.getByTestId('video-stage').boundingBox())!
        return box.x >= stage.x - 1 && box.x + box.width <= stage.x + stage.width + 1
      }).toBe(true)
    }
  })

  test('transcript search takes the very next key and shows the first match', async ({ server, app: page }) => {
    await copyFile(clip, join(server.dir, 'subs.mp4'))
    const stamp = (seconds: number): string => `00:00:${String(Math.floor(seconds)).padStart(2, '0')},${seconds % 1 === 0 ? '000' : '500'}`
    await server.write('subs.srt', Array.from({ length: 38 }, (_, i) =>
      `${i + 1}\n${stamp(i / 2)} --> ${stamp(i / 2 + 0.5)}\n${i >= 30 ? 'needle' : 'line'} number ${i}\n`).join('\n'))
    await openVideo(page)
    const input = page.getByTestId('transcript-search-input')

    // Dispatched inside the page, so nothing can run between the shortcut and the check.
    const focusAfterShortcut = (): Promise<string | null | undefined> => page.getByTestId('video-player').evaluate((player: HTMLElement) => {
      player.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }))
      return document.activeElement?.getAttribute('data-testid')
    })
    expect(await focusAfterShortcut()).toBe('transcript-search-input')
    await input.press('Escape')
    await page.getByRole('tab', { name: /书签/ }).click()
    expect(await focusAfterShortcut()).toBe('transcript-search-input')
    await input.press('Escape')
    await page.getByTestId('transcript-collapse').click()
    await expect(page.getByTestId('transcript')).toHaveCount(0)
    expect(await focusAfterShortcut()).toBe('transcript-search-input')
    await input.press('Escape')
    expect(await page.getByTestId('transcript-search-toggle').evaluate((button: HTMLElement) => {
      button.click()
      return document.activeElement?.getAttribute('data-testid')
    })).toBe('transcript-search-input')

    // A click on a player button leaves the focus on the page.
    await input.press('Escape')
    await page.getByTestId('video-player').getByRole('button', { name: '播放', exact: true }).click()
    await page.keyboard.press('ControlOrMeta+f')
    await expect(input).toBeFocused()

    const row = (n: number) => page.getByTestId('transcript').getByRole('button', { name: `needle number ${n}`, exact: true })
    await expect(row(30)).not.toBeInViewport()
    await page.keyboard.type('needle')
    await expect(page.getByTestId('video-player')).toContainText('1/8')
    await expect(row(30)).toBeInViewport()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('video-player')).toContainText('2/8')
    await expect(row(31)).toBeInViewport()
  })

  test('custom rate applies and each video keeps its own speed', async ({ server, app: page }) => {
    const bytes = await (await import('node:fs/promises')).readFile(clip)
    await writeFile(join(server.dir, 'subs.mp4'), bytes)
    await openVideo(page)

    const speed = page.getByTestId('player-speed')
    await speed.click()
    await page.getByRole('menu', { name: '倍速' }).getByRole('menuitemradio', { name: '1.5×' }).click()
    expect(await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => node.playbackRate)).toBe(1.5)

    await speed.click()
    const custom = page.getByRole('spinbutton', { name: '自定义倍速' })
    await custom.fill('1.75')
    await custom.press('Enter')
    expect(await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => node.playbackRate)).toBe(1.75)

    await expect(speed).toContainText('1.75×')
    // An out-of-range value is refused and leaves the rate alone.
    await speed.click()
    await page.getByRole('spinbutton', { name: '自定义倍速' }).fill('12')
    await page.getByRole('spinbutton', { name: '自定义倍速' }).press('Enter')
    expect(await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => node.playbackRate)).toBe(1.75)

    await expect(speed).toContainText('1.75×')
    await page.reload()
    await page.getByRole('treeitem', { name: 'subs.mp4' }).click()
    expect(await page.locator('[data-testid="video-player"] video').evaluate((node: HTMLVideoElement) => node.playbackRate)).toBe(1.75)
  })
})

test.describe('subtitle correction', () => {
  let clip = ''
  let scratch = ''
  const SRC = `1
00:00:01,000 --> 00:00:03,000
错别子一

2
00:00:05,000 --> 00:00:07,000
错别子二
`

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-fix-'))
    clip = join(scratch, 'fix.mp4')
    await makeClip(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('edits a line in place and offers correction of the selection', async ({ server, app: page }) => {
    await copyFile(clip, join(server.dir, 'fix.mp4'))
    await writeFile(join(server.dir, 'fix.srt'), SRC)
    await page.reload()
    await page.getByRole('treeitem', { name: 'fix.mp4' }).click()
    await expect(page.getByTestId('transcript')).toContainText('错别子一')

    await expect(page.getByTestId('transcript-bar')).toHaveCount(0)
    await page.getByRole('button', { name: /错别子一/ }).first().dblclick()
    await expect(page.getByRole('textbox', { name: '编辑第 1 行字幕' })).toHaveCount(0)
    const video = page.locator('video')
    const original = await video.elementHandle()
    await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 6 })
    await page.getByTestId('preprocess-trigger').click()
    await page.getByTestId('preprocess-dialog').getByRole('button', { name: '开始预处理' }).click()
    await page.getByRole('button', { name: '关闭预处理面板' }).click()
    await expect(page.getByTestId('transcript-bar')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '编辑第 1 行', exact: true })).toBeAttached({ timeout: 30000 })
    expect(await video.evaluate((v, before) => v === before, original)).toBe(true)
    expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(6)
    await expect(page.getByRole('checkbox', { name: '选择第 2 行' })).toHaveCount(0)
    await page.getByRole('button', { name: '批量纠错' }).click()
    await expect(page.getByTestId('transcript-bar')).toBeVisible()
    await page.getByRole('checkbox', { name: '选择第 2 行' }).check()
    await expect(page.getByTestId('transcript-bar')).toContainText('已选 1 行')
    await page.getByTestId('correct-selected').click()
    await expect(page.getByTestId('transcript')).toContainText('错别子二。')
    await page.getByRole('button', { name: '更多' }).click()
    await page.getByRole('button', { name: '还原原始字幕' }).click()
    await page.getByRole('dialog').getByRole('button', { name: '取消' }).click()
    await expect(page.getByTestId('transcript')).toContainText('错别子二。')
    await page.getByRole('button', { name: '更多' }).click()
    await page.getByRole('button', { name: '还原原始字幕' }).click()
    await page.getByRole('button', { name: '确认全部还原' }).click()
    await expect(page.getByTestId('transcript')).not.toContainText('错别子二。')

    // Selecting everything ticks every row.
    await page.getByRole('button', { name: '批量纠错' }).click()
    await page.getByRole('checkbox', { name: '全选本版字幕' }).check()
    await expect(page.getByTestId('transcript-bar')).toContainText('已选 2 行')
    await page.getByRole('checkbox', { name: '全选本版字幕' }).uncheck()
    await expect(page.getByTestId('transcript-bar')).toContainText('全选 2 行')
    await page.getByRole('button', { name: '退出选择' }).click()
    await page.getByRole('button', { name: '编辑第 1 行', exact: true }).click({ force: true })
    await page.getByRole('textbox', { name: '编辑第 1 行字幕' }).press('Escape')

    // Double-click edits in place; Enter saves through materials/transcript/edit.
    await page.getByRole('button', { name: /错别子一/ }).first().dblclick()
    const editor = page.getByRole('textbox', { name: '编辑第 1 行字幕' })
    await editor.fill('手动改好的第一句')
    await editor.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await expect(editor).toBeVisible()
    await page.screenshot({ path: test.info().outputPath('inline-edit.png') })
    await editor.press('Enter')
    await expect(editor).toHaveCount(0)
    await expect(page.getByTestId('transcript')).toContainText('手动改好的第一句')
    await page.getByRole('button', { name: /手动改好的第一句/ }).first().dblclick()
    await expect(editor).toBeVisible()
    await editor.fill('保留这份草稿')
    const other = await page.context().newPage()
    await other.goto(server.origin)
    await other.getByRole('treeitem', { name: 'fix.mp4' }).click()
    await other.getByRole('button', { name: /手动改好的第一句/ }).first().dblclick()
    const otherEditor = other.getByRole('textbox', { name: '编辑第 1 行字幕' })
    await otherEditor.fill('另一个窗口的修改')
    await otherEditor.press('Enter')
    const review = page.getByRole('button', { name: '保留草稿并查看新版' })
    await expect(review).toBeVisible()
    await expect(editor).toHaveValue('保留这份草稿')
    await review.click()
    await expect(page.getByTestId('transcript')).toContainText('另一个窗口的修改')
    await expect(page.getByLabel('待复核的字幕草稿')).toHaveValue('保留这份草稿')
    await other.close()
  })

  test('the preprocess card offers the correction switch', async ({ server, app: page }) => {
    await copyFile(clip, join(server.dir, 'fix.mp4'))
    await page.reload()
    await page.getByRole('treeitem', { name: 'fix.mp4' }).click()
    await page.getByTestId('preprocess-trigger').click()
    const toggle = page.getByTestId('preprocess-dialog').getByTestId('correct-subtitles')
    await toggle.scrollIntoViewIfNeeded()
    await expect(toggle).not.toBeChecked()
    await toggle.check()
    await expect(toggle).toBeChecked()
    await page.getByRole('button', { name: '开始预处理' }).click()
    await expect(page.getByTestId('task-card')).toContainText('字幕')
  })
})
