import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, openSettings, test } from './fixtures.ts'
import type { Locator, Page } from '@playwright/test'

async function ask(page: Page, text: string) {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill(text)
  await composer.press('Enter')
  return { agent, composer }
}

/** Clicks the send button. Enter after `fill` is swallowed by the IME composition guard. */
async function send(page: Page, text: string) {
  const agent = page.getByRole('complementary', { name: 'Agent' })
  const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
  await expect(composer).toBeEnabled()
  await composer.fill(text)
  await agent.getByRole('button', { name: '发送' }).click()
  return { agent, composer }
}

/** Picks an entry of one of the composer's menus (`模型`, `学习预设`). */
async function pick(agent: Locator, menu: string, entry: RegExp) {
  await agent.getByRole('button', { name: menu, exact: true }).click()
  await agent.getByRole('dialog', { name: menu }).getByRole('button', { name: entry }).click()
}

test.describe('agent panel', () => {
  test('a second window switches folders during approval and unsent questions stay in their own folder', async ({ app: page, context, server, problems }) => {
    const { agent, composer } = await send(page, 'edit in folder A')
    const card = agent.getByRole('group', { name: '修改 mock-note.md' })
    await expect(card.getByText('等待你的决定')).toBeVisible()
    await composer.fill('A 未发出的问题')
    const other = await context.newPage()
    await other.goto(server.origin)
    async function switchFolder(path: string, marker: string) {
      await mkdir(join(path, marker))
      await other.getByRole('button', { name: '切换文件夹' }).click()
      await other.getByRole('menuitem', { name: '打开文件夹…' }).click()
      const dialog = other.getByRole('dialog', { name: '打开文件夹' })
      await dialog.getByLabel('当前路径').fill(path)
      await dialog.getByLabel('当前路径').press('Enter')
      await expect(dialog.getByRole('option', { name: marker })).toBeVisible()
      await dialog.getByRole('button', { name: /^打开〈/ }).click()
      await expect(page.getByRole('treeitem', { name: marker })).toBeVisible()
    }
    await switchFolder(server.other, 'folder-b')
    await expect(card).toHaveCount(0)
    await expect(composer).toHaveValue('')
    await expect(agent).not.toContainText('edit in folder A')
    await other.getByRole('button', { name: '暂不信任，仅浏览和编辑' }).click()
    await page.getByRole('button', { name: '信任此文件夹并启用 AI' }).click()
    await send(page, 'hello from B')
    await expect(agent.getByRole('log')).toContainText('Mock answer')
    await expect(composer).toHaveValue('')
    await composer.fill('B 未发出的问题')
    await switchFolder(server.dir, 'folder-a')
    await expect(composer).toHaveValue('A 未发出的问题')
    await expect(agent).not.toContainText('hello from B')
    await expect(card).toHaveCount(0)
    expect(problems).toEqual([])
  })

  test('Enter sends, Shift+Enter adds a line, and the answer streams in with anchor chips', async ({ app: page }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await expect(composer).toBeEnabled()
    await composer.fill('第一行')
    await composer.press('Shift+Enter')
    await composer.pressSequentially('第二行')
    await expect(composer).toHaveValue('第一行\n第二行')
    await composer.press('Enter')
    await expect(composer).toHaveValue('')
    await expect(agent.getByRole('log')).toContainText('第一行')
    await expect(agent.getByRole('log')).toContainText('第二行')
    await expect(agent.locator('button[data-anchor-kind="time"]')).toHaveText('12:30')
    await expect(agent.locator('button[data-anchor-kind="page"]')).toHaveText('第 42 页')
    // No edit was requested: no permission card.
    await expect(agent.getByText('等待你的决定')).toHaveCount(0)
  })

  test('does not send while an IME composition is confirmed with Enter', async ({ app: page }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await expect(composer).toBeEnabled()
    await composer.fill('nihao')
    await composer.evaluate(element => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, isComposing: true, bubbles: true, cancelable: true }))
    })
    await expect(composer).toHaveValue('nihao')
    await expect(agent.getByRole('log').getByText('nihao')).toHaveCount(0)
  })

  test('switches the preset through session/set_config_option', async ({ app: page }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const preset = agent.getByRole('button', { name: '学习预设', exact: true })
    await expect(preset).toContainText('Tutor')
    await pick(agent, '学习预设', /^Concise/)
    await expect(preset).toContainText('Concise')
    await ask(page, 'hi')
    await expect(agent.getByRole('log')).toContainText('Mock answer')
    await expect(agent.getByRole('log')).not.toContainText('[Concise · Mock Large]')
  })

  test('the reader toggle drops the position block from the next prompt', async ({ app: page }) => {
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    const agent = page.getByRole('complementary', { name: 'Agent' })
    await agent.getByRole('button', { name: '不附带位置' }).click()
    await send(page, 'where am I')
    await expect(agent.getByRole('log')).toContainText('Mock answer')
    const reader = await page.evaluate(() => (window as unknown as { __wbLastPrompt?: unknown }).__wbLastPrompt)
    expect(reader).toBeUndefined()
    await expect(agent.getByRole('log').locator('[class*="contextChip"]')).toHaveCount(0)
  })

  test('keeps each answer signed with the preset and model that produced it', async ({ app: page }) => {
    const { agent } = await send(page, 'first question')
    const log = agent.getByRole('log')
    await expect(log.getByText('Mock answer')).toBeVisible()
    const signatures = log.locator('[class*="_signature_"]')
    await expect(signatures).toHaveText(['Tutor · Mock Large'])

    await pick(agent, '学习预设', /^Concise/)
    await expect(signatures).toHaveText(['Tutor · Mock Large'])

    await send(page, 'second question')
    await expect(log.getByText('Mock answer')).toHaveCount(2)
    await expect(log).not.toContainText('[Concise · Mock Large]')
    await expect(signatures).toHaveText(['Tutor · Mock Large', 'Concise · Mock Large'])

    await pick(agent, '模型', /^Mock Small/)
    await send(page, 'third question')
    await expect(signatures).toHaveText(['Tutor · Mock Large', 'Concise · Mock Large', 'Concise · Mock Small'])
  })

  test('edits a chat preset and restores the built-in prompt', async ({ app: page, server }) => {
    const settings = await openSettings(page, '提示词预设')
    await settings.getByRole('button', { name: /^学习答疑/ }).click()
    const editor = page.getByTestId('preset-editor')
    const area = editor.getByRole('textbox', { name: '系统提示' })
    await expect(area).toBeVisible()
    await area.fill('每句话都以喵结尾。')
    await editor.getByRole('button', { name: '保存' }).click()
    await expect(editor.getByText('已被本工作区修改').first()).toBeVisible()
    const saved = await server.read('.folio/presets/chat/wb-tutor.md')
    expect(saved).toContain('每句话都以喵结尾。')
    expect(saved).toContain('kind: chat')
    await editor.getByRole('button', { name: '恢复默认' }).click()
    await expect(editor.getByText('已恢复默认。新建对话时生效，当前会话不受影响。')).toBeVisible()
    await expect(server.read('.folio/presets/chat/wb-tutor.md')).rejects.toThrow()
  })

  test('cancels a running answer', async ({ app: page }) => {
    const { agent, composer } = await ask(page, 'slow answer please')
    await expect(composer).toHaveValue('')
    await composer.fill('下一问')
    const stop = agent.getByRole('button', { name: '停止' })
    await expect(stop).toBeVisible()
    await stop.click()
    await expect(agent.getByText('已取消')).toBeVisible()
    await expect(composer).toHaveValue('下一问')
    await expect(agent.getByRole('button', { name: '发送' })).toBeVisible()
  })

  test('drops an abandoned message', async ({ app: page }) => {
    const { agent } = await ask(page, 'please retry')
    await expect(agent.locator('button[data-anchor-kind="time"]')).toBeVisible()
    await expect(agent.getByRole('log')).not.toContainText('Let me think about this')
    await expect(agent.getByRole('log')).toContainText('Mock answer')
  })

  test('reader context: the active file shows in the bar and is mentioned by the agent', async ({ app: page }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    await expect(agent.getByTestId('reader-summary')).toHaveCount(0)
    await page.getByRole('treeitem', { name: 'welcome.md' }).click()
    await expect(agent.getByTestId('reader-summary')).toContainText('welcome.md')
    await ask(page, 'where am I')
    await expect(agent.getByRole('log')).toContainText('You have welcome.md open.')
  })

  test('keeps the conversation when the panel is hidden and shown again', async ({ app: page }) => {
    const { agent } = await ask(page, 'remember me')
    await expect(agent.getByRole('log')).toContainText('remember me')
    const toggle = page.getByRole('button', { name: '显示或隐藏 Agent 面板' })
    await toggle.click()
    await expect(agent).toBeHidden()
    await toggle.click()
    await expect(agent.getByRole('log')).toContainText('remember me')
  })

  test('restores the previous conversation and replays its messages after page reload', async ({ app: page }) => {
    const { agent } = await send(page, 'persist across reload')
    await expect(agent.getByRole('log')).toContainText('persist across reload')
    await expect(agent.getByRole('log')).toContainText('Mock answer')

    await page.reload()
    const reloadedAgent = page.getByRole('complementary', { name: 'Agent' })
    await expect(reloadedAgent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await expect(reloadedAgent.getByRole('log')).toContainText('persist across reload')
    await expect(reloadedAgent.getByRole('log')).toContainText('Mock answer')
  })

  test('restores the active conversation from server workspace state even after clearing localStorage', async ({ app: page }) => {
    const readServerActiveConvId = () =>
      page.evaluate(async () => {
        const client = (window as unknown as { __wbClient: { request(m: string, p: unknown): Promise<{ state: { activeConversationId?: string } | null }> } }).__wbClient
        const res = await client.request('workspace/state/get', {})
        return res.state?.activeConversationId ?? null
      })

    const agent = page.getByRole('complementary', { name: 'Agent' })
    await expect(agent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await agent.getByRole('button', { name: '新建会话' }).click()
    await expect(agent.getByText('向 Agent 提问')).toBeVisible()
    let conv1Id: string | null = null
    await expect.poll(async () => {
      conv1Id = await readServerActiveConvId()
      return conv1Id
    }).not.toBeNull()

    await send(page, 'first persisted conv')
    await expect(agent.getByRole('log')).toContainText('first persisted conv')
    await expect(agent.getByRole('log')).toContainText('Mock answer')

    await agent.getByRole('button', { name: '新建会话' }).click()
    await expect(agent.getByText('向 Agent 提问')).toBeVisible()
    await expect(agent.getByText('first persisted conv')).toHaveCount(0)
    await expect.poll(async () => {
      const current = await readServerActiveConvId()
      return current !== null && current !== conv1Id
    }).toBe(true)

    await send(page, 'second newer conv')
    await expect(agent.getByRole('log')).toContainText('second newer conv')
    await expect(agent.getByRole('log')).toContainText('Mock answer')

    // Switch back to the older first conversation (second row in newest-first history) so recovery cannot rely on "most recent".
    await agent.getByTestId('open-conversation-history').click()
    await agent.getByRole('button', { name: '新对话 普通对话' }).nth(1).click()
    await expect(agent.getByRole('log')).toContainText('first persisted conv')
    await expect(agent.getByRole('log')).not.toContainText('second newer conv')

    await expect.poll(readServerActiveConvId).toBe(conv1Id)

    await page.evaluate(() => localStorage.clear())
    await page.reload()

    const reloadedAgent = page.getByRole('complementary', { name: 'Agent' })
    await expect(reloadedAgent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await expect(reloadedAgent.getByRole('log')).toContainText('first persisted conv')
    await expect(reloadedAgent.getByRole('log')).not.toContainText('second newer conv')
  })

  test('starts a new session on request and when the backend restarts', async ({ app: page }) => {
    const { agent } = await ask(page, 'old question')
    await expect(agent.getByRole('log')).toContainText('old question')
    await agent.getByRole('button', { name: '新建会话' }).click()
    await expect(agent.getByText('向 Agent 提问')).toBeVisible()
    await expect(agent.getByText('old question')).toHaveCount(0)

    await ask(page, 'second')
    await expect(agent.getByRole('log')).toContainText('second')
    const settings = await openSettings(page)
    await settings.getByRole('button', { name: '重启', exact: true }).click()
    // The old session is gone with the old process; a new one is created, the transcript says so.
    await expect(agent.getByText('AI 后端已断开，当前会话已结束')).toBeVisible()
    await settings.getByRole('button', { name: '关闭' }).click()
    await expect(agent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await ask(page, 'third')
    await expect(agent.getByRole('log')).toContainText('third')
  })

  test('marks a running answer interrupted when the connection drops', async ({ app: page, context }) => {
    const { agent, composer } = await send(page, '请 slow 一点')
    await expect(agent.getByText('正在回答…')).toBeVisible()
    await context.setOffline(true)
    await page.evaluate(() => {
      const client = (window as unknown as { __wbClient?: { dispose(): void } }).__wbClient
      client?.dispose()
    })
    await expect(agent.getByText('连接已断开，回答没有完成，可以重新发送')).toBeVisible()
    await expect(composer).toBeEnabled()
    await context.setOffline(false)
  })
})

test('streaming does not poll backend info', async ({ app: page }) => {
  await expect(page.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
  await page.evaluate(() => {
    const client = (window as unknown as { __wbClient: { request(method: string, params: unknown): Promise<unknown> } }).__wbClient
    const request = client.request.bind(client)
    client.request = (method, params) => {
      if (method === 'ai/backend/info') document.body.dataset.extraInfo = 'yes'
      return request(method, params)
    }
  })
  const { agent } = await ask(page, 'please retry')
  await expect(agent.locator('button[data-anchor-kind="time"]')).toBeVisible()
  expect(await page.locator('body').getAttribute('data-extra-info')).toBeNull()
})

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

test.describe('agent image input', () => {
  test('supports file pick, paste, drag-and-drop, image-only send, lightbox zoom, and reload replay', async ({ app: page, problems }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await expect(composer).toBeEnabled()

    const imageBtn = agent.getByTestId('composer-image-btn')
    await expect(imageBtn).toBeVisible()
    await expect(imageBtn).toBeEnabled()

    // 1. Attach first image via file input
    await agent.getByTestId('composer-image-input').setInputFiles({
      name: 'diagram.png',
      mimeType: 'image/png',
      buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
    })
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(1)

    // 2. Attach second image via clipboard paste
    await composer.evaluate((el, b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], 'pasted.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      const event = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })
      el.dispatchEvent(event)
    }, TINY_PNG_BASE64)
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(2)

    // Remove the pasted thumbnail before sending
    await agent.getByRole('button', { name: '移除图片 pasted.png' }).click()
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(1)

    // 3. Send image + text
    await composer.fill('请看这张图')
    await agent.getByRole('button', { name: '发送' }).click()
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(0)
    await expect(agent.getByRole('log')).toContainText('请看这张图')
    await expect(agent.getByRole('log')).toContainText('Received 1 image(s): image/png.')
    await expect(agent.getByTestId('user-message-image')).toHaveCount(1)

    // 4. Open lightbox preview and close with Escape, then close with button
    await agent.getByTestId('user-message-image').first().click()
    const lightbox = page.getByTestId('image-lightbox')
    await expect(lightbox).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(lightbox).toHaveCount(0)

    await agent.getByTestId('user-message-image').first().click()
    await expect(lightbox).toBeVisible()
    await page.getByTestId('image-lightbox-close').click()
    await expect(lightbox).toHaveCount(0)

    // 5. Drag-and-drop image and send image-only (no text)
    const composerBox = agent.locator('form').locator('> div').first()
    await composerBox.evaluate((el, b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], 'dropped.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      el.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }))
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, TINY_PNG_BASE64)
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(1)
    const sendBtn = agent.getByRole('button', { name: '发送' })
    await expect(sendBtn).toBeEnabled()
    await sendBtn.click()
    await expect(agent.getByTestId('user-message-image')).toHaveCount(2)
    await expect(agent.getByRole('log').getByText('Received 1 image(s): image/png.')).toHaveCount(2)

    // 6. Verify sent images replay after reload
    await page.reload()
    const reloadedAgent = page.getByRole('complementary', { name: 'Agent' })
    await expect(reloadedAgent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await expect(reloadedAgent.getByTestId('user-message-image')).toHaveCount(2)
    expect(problems).toEqual([])
  })

  test('waits for in-flight image reads before sending and preserves draft on read failure', async ({ app: page, problems }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    const log = agent.getByRole('log')
    await expect(composer).toBeEnabled()

    // Install a controllable FileReader queue in the page so we can deterministically trigger Enter/click mid-read.
    await page.evaluate(() => {
      const NativeFileReader = window.FileReader
      const pending: Array<{ finish(): void; fail(): void }> = []
      class ControlledFileReader extends NativeFileReader {
        override readAsDataURL(blob: Blob): void {
          pending.push({
            finish: () => super.readAsDataURL(blob),
            fail: () => {
              this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>)
            },
          })
        }
      }
      ;(window as unknown as { __pendingReads: typeof pending }).__pendingReads = pending
      window.FileReader = ControlledFileReader as unknown as typeof FileReader
    })

    // 1. Type text, paste image, and immediately press Enter while FileReader is still pending
    await composer.fill('fast paste question')
    await composer.evaluate((el, b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'fast.png', { type: 'image/png' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    }, TINY_PNG_BASE64)

    await expect.poll(() => page.evaluate(() => (window as unknown as { __pendingReads: unknown[] }).__pendingReads.length)).toBe(1)
    await expect(log.getByText('fast paste question')).toHaveCount(0)

    // Release the pending FileReader -> Turn 1 must carry the pasted image and leave 0 images in draft
    await page.evaluate(() => {
      const reads = (window as unknown as { __pendingReads: Array<{ finish(): void }> }).__pendingReads
      reads.shift()?.finish()
    })
    await expect(log).toContainText('fast paste question')
    await expect(log).toContainText('Received 1 image(s): image/png.')
    await expect(agent.getByTestId('user-message-image')).toHaveCount(1)
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(0)

    // 2. Follow-up unrelated question must carry 0 images
    await composer.fill('unrelated follow-up')
    await agent.getByRole('button', { name: '发送' }).click()
    await expect(log).toContainText('unrelated follow-up')
    await expect(log.getByText('Mock answer')).toHaveCount(2)
    await expect(log.getByText('Received 1 image(s): image/png.')).toHaveCount(1)
    await expect(agent.getByTestId('user-message-image')).toHaveCount(1)

    // 3. Button click while an image read is pending must wait and abort cleanly if reading fails, preserving draft text
    await composer.fill('keep my draft on failure')
    await composer.evaluate((el, b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const dt = new DataTransfer()
      dt.items.add(new File([bytes], 'broken.png', { type: 'image/png' }))
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, TINY_PNG_BASE64)
    await expect.poll(() => page.evaluate(() => (window as unknown as { __pendingReads: unknown[] }).__pendingReads.length)).toBe(1)
    await agent.getByRole('button', { name: '发送' }).click()
    await page.evaluate(() => {
      const reads = (window as unknown as { __pendingReads: Array<{ fail(): void }> }).__pendingReads
      reads.shift()?.fail()
    })
    await expect(page.getByText('读取图片失败，请重试')).toBeVisible()
    await expect(composer).toHaveValue('keep my draft on failure')
    await expect(log.getByText('keep my draft on failure')).toHaveCount(0)
    expect(problems).toEqual([])
  })

  test('keeps regenerate turn and image counts identical before and after reload', async ({ app: page, problems }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    const log = agent.getByRole('log')
    await expect(composer).toBeEnabled()

    await agent.getByTestId('composer-image-input').setInputFiles({
      name: 'diagram.png',
      mimeType: 'image/png',
      buffer: Buffer.from(TINY_PNG_BASE64, 'base64'),
    })
    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(1)
    await composer.fill('diagram')
    await agent.getByRole('button', { name: '发送' }).click()
    await expect(log.getByText('Received 1 image(s): image/png.')).toHaveCount(1)

    await agent.getByTestId('agent-regenerate').last().click()
    await expect(log.getByText('Received 1 image(s): image/png.')).toHaveCount(2)
    await expect(log.locator('[data-role="user"]')).toHaveCount(2)
    await expect(agent.getByTestId('user-message-image')).toHaveCount(2)

    await page.reload()
    const reloadedAgent = page.getByRole('complementary', { name: 'Agent' })
    const reloadedLog = reloadedAgent.getByRole('log')
    await expect(reloadedAgent.getByRole('textbox', { name: '给 Agent 的消息' })).toBeEnabled()
    await expect(reloadedLog.locator('[data-role="user"]')).toHaveCount(2)
    await expect(reloadedAgent.getByTestId('user-message-image')).toHaveCount(2)
    await expect(reloadedLog.getByText('Received 1 image(s): image/png.')).toHaveCount(2)
    expect(problems).toEqual([])
  })
})

test.describe('agent image input without backend capability', () => {
  test.use({ noImage: true })

  test('disables the image button with tooltip and warns on paste when unsupported', async ({ app: page, problems }) => {
    const agent = page.getByRole('complementary', { name: 'Agent' })
    const composer = agent.getByRole('textbox', { name: '给 Agent 的消息' })
    await expect(composer).toBeEnabled()

    const imageBtn = agent.getByTestId('composer-image-btn')
    await expect(imageBtn).toBeVisible()
    await expect(imageBtn).toBeDisabled()
    await expect(imageBtn).toHaveAttribute('title', '当前 AI 后端不支持图片输入')

    await composer.evaluate((el, b64) => {
      const bin = atob(b64)
      const bytes = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
      const file = new File([bytes], 'blocked.png', { type: 'image/png' })
      const dt = new DataTransfer()
      dt.items.add(file)
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    }, TINY_PNG_BASE64)

    await expect(agent.getByTestId('composer-image-thumb')).toHaveCount(0)
    await expect(page.getByText('当前 AI 后端不支持图片输入')).toBeVisible()
    expect(problems).toEqual([])
  })
})
