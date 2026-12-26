import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from './fixtures.ts'
import { doneStatus, idleStatus, installPreprocessMock, scriptJob, stageList } from './preprocess-mock.ts'

const exec = promisify(execFile)

async function makeClip(file: string): Promise<void> {
  await exec(
    'ffmpeg',
    ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=160x90:d=4', '-f', 'lavfi', '-i', 'sine=f=440:d=4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
    { timeout: 40_000 },
  )
}

async function refreshJobs(page: import('@playwright/test').Page): Promise<void> {
  await page.evaluate(() => {
    const client = (window as unknown as { __wbClient?: { __listeners?: Set<(message: unknown) => void> } }).__wbClient
    const listeners = client?.__listeners
    if (listeners === undefined) return
    for (const listener of listeners) listener({ type: 'materials/changed' })
  })
}

async function registeredId(dir: string): Promise<string> {
  const file = join(dir, '.folio', 'materials.json')
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const registry = JSON.parse(await readFile(file, 'utf8')) as { materials: { id: string }[] }
      const id = registry.materials[0]?.id
      if (id !== undefined) return id
    } catch {
      // The registry is written just after the toast.
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('no material registered')
}

test.describe('material library', () => {
  let clip = ''
  let scratch = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'wb-e2e-lib-'))
    clip = join(scratch, 'lecture.mp4')
    await makeClip(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('imports, preprocesses, and jumps from the outline', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await server.write('lecture.srt', Array.from({ length: 50 }, (_, i) =>
      `${i + 1}\n00:00:00,000 --> 00:00:01,000\nline ${i}\n`).join('\n'))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await expect(page).toHaveURL(`${server.origin}/`)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click({ button: 'right' })
    await page.getByRole('menuitem', { name: '添加为素材' }).click()
    // The agent may also report its startup status while the first import runs.
    const notifications = page.locator('[role="status"][aria-live="polite"]')
    await expect(notifications).toContainText('已添加《lecture.mp4》')
    const list = page.getByRole('list', { name: '已登记素材' })
    await expect(list).toContainText('lecture.mp4')
    await expect(list).toContainText('未处理')
    const id = await registeredId(server.dir)
    const folder = join(server.dir, '.folio', 'materials', id)
    await mkdir(folder, { recursive: true })
    await writeFile(
      join(folder, 'outline.json'),
      JSON.stringify({ version: 1, outline: [{ title: '开场', start: 1 }, { title: '结尾', start: 3000 }] }),
    )
    await writeFile(join(folder, 'summary.md'), `# 总结\n\n见 [开场](folio://m/${id}?t=1)。${'\n\n课后笔记'.repeat(35)}\n`)
    const firstRun = { startedAt: '2026-10-28T00:00:00.000Z', runId: 'run-1', runStartedAt: '2026-10-28T00:00:00.000Z' }
    await scriptJob(page, id, [
      { materialId: id, phase: 'running', stage: 'probe', stages: stageList(0, 'probe'), retryable: false, aiAvailable: true, ...firstRun },
      { materialId: id, phase: 'running', stage: 'frames', stages: stageList(2, 'frames'), retryable: false, aiAvailable: true, ...firstRun },
      { ...doneStatus(id), ...firstRun },
    ])
    await page.getByRole('button', { name: '打开 lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    await page.getByTestId('preprocess-trigger').click()
    await page.getByRole('dialog').getByRole('button', { name: '开始预处理' }).first().click()
    await expect(notifications).toContainText('《lecture.mp4》预处理完成')
    await expect(page.getByRole('dialog')).toContainText('已完成')
    await page.keyboard.press('Escape')
    // The library card header follows the phase once a run ends; it used to fall back to 未处理.
    await page.getByRole('button', { name: '展开 lecture.mp4' }).click()
    const libraryCard = page.locator('aside').getByTestId('task-card')
    await expect(libraryCard).toContainText('已完成')
    await expect(libraryCard).not.toContainText('未处理')
    await page.getByRole('button', { name: '重新处理' }).click()
    await page.getByRole('dialog', { name: '重新处理' }).getByRole('button', { name: '重新处理' }).click()
    await expect
      .poll(async () =>
        page.evaluate(() => (window as unknown as { __wbPreprocess: { calls: { method: string; params: { mode?: string } }[] } }).__wbPreprocess.calls.some(call => call.params.mode === 'restart')),
      )
      .toBe(true)
    await page.waitForFunction(() =>
      (window as unknown as { __wbPreprocess: { statuses: Record<string, { phase?: string; runId?: string }> } }).__wbPreprocess.statuses[
        Object.keys((window as unknown as { __wbPreprocess: { statuses: Record<string, unknown> } }).__wbPreprocess.statuses)[0] ?? ''
      ]?.runId === 'run-restart',
    )
    await expect(page.getByRole('status').filter({ hasText: '预处理完成' })).toHaveCount(1)
    await refreshJobs(page)
    await expect(page.getByRole('status').filter({ hasText: '预处理完成' })).toHaveCount(1)
    const video = page.locator('video')
    const original = await video.elementHandle()
    await page.getByTestId('preprocess-trigger').click()
    await expect(page.getByRole('dialog')).toContainText('已完成')
    await page.keyboard.press('Escape')
    const transcript = page.getByTestId('transcript')
    await expect(transcript).toContainText('line 1')
    // Outline chapters and summary are merged into the unified transcript stream.
    await expect(page.getByTestId('script-page')).toContainText('开场')
    expect(await video.evaluate((v, before) => v === before, original)).toBe(true)
    await page.getByTestId('script-page').getByRole('button', { name: /开场/ }).first().click()
    await page.waitForFunction(() => {
      const node = document.querySelector('[data-testid="video-player"] video') as HTMLVideoElement | null
      return node !== null && Math.abs(node.currentTime - 1) < 0.6
    })
  })

  test('shows a failure and sends retry-failed', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    const id = await registeredId(server.dir)
    await scriptJob(page, id, [
      {
        materialId: id,
        phase: 'failed',
        stage: 'understanding',
        stages: stageList(4, 'understanding').map(stage => (stage['stage'] === 'understanding' ? { ...stage, status: 'failed' } : stage)),
        error: '模型超时',
        retryable: true,
        aiAvailable: true,
      },
    ])
    await refreshJobs(page)
    await page.getByTestId('preprocess-trigger').click()
    await expect(page.getByTestId('preprocess-error')).toContainText('模型超时')
    await page.getByRole('dialog').getByRole('button', { name: '重新逐段理解' }).first().click()
    await expect
      .poll(async () =>
        page.evaluate(() => (window as unknown as { __wbPreprocess: { calls: { method: string; params: { mode?: string } }[] } }).__wbPreprocess.calls.some(call => call.params.mode === 'retry-failed')),
      )
      .toBe(true)
  })

  test('cancels a running job after confirmation', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    const id = await registeredId(server.dir)
    await scriptJob(
      page,
      id,
      [
        idleStatus(id),
        { materialId: id, phase: 'running', stage: 'frames', stages: stageList(2, 'frames'), retryable: false, aiAvailable: true, startedAt: new Date().toISOString() },
      ],
      5000,
    )
    await refreshJobs(page)
    await page.getByTestId('preprocess-trigger').click()
    await page.getByRole('dialog').getByRole('button', { name: '开始预处理' }).first().click()
    await page.getByRole('dialog').getByRole('button', { name: '取消', exact: true }).first().click()
    await page.getByRole('dialog', { name: '取消预处理' }).locator('[data-role="confirm"]').click()
    await page.keyboard.press('Escape')
    await page.getByRole('tab', { name: '资料库' }).click()
    await expect(page.getByRole('list', { name: '已登记素材' })).toContainText('已取消')
  })

  test('removes a material without deleting the video, then shows an unregistered player', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    const id = await registeredId(server.dir)
    await page.getByRole('tab', { name: '资料库' }).click()
    await page.getByRole('button', { name: '展开 lecture.mp4' }).click()
    await page.getByRole('button', { name: '删除素材' }).click()
    const dialog = page.getByRole('dialog', { name: '删除素材' })
    await expect(dialog).toContainText('不删除视频文件本身')
    await dialog.getByRole('button', { name: '删除素材' }).click()
    await expect(page.getByRole('list', { name: '已登记素材' })).toHaveCount(0)
    await expect(page.getByText('还没有素材')).toBeVisible()
    await expect(page.getByTestId('player-removed')).toContainText('这个视频已从资料库删除')
    const hits: string[] = []
    page.on('request', request => {
      if (request.url().includes(`/media/${id}`)) hits.push(request.url())
    })
    await page.waitForTimeout(600)
    expect(hits).toEqual([])
    await expect(page.getByTestId('video-player').locator('video')).toBeVisible()
    await page.getByRole('button', { name: '重新添加为素材' }).click()
    await expect.poll(async () => page.getByTestId('video-player').locator('video').evaluate(node => (node as HTMLVideoElement).readyState)).toBeGreaterThanOrEqual(1)
    const again = await registeredId(server.dir)
    expect(again).not.toBe(id)
    // 素材库 side panel is already open from line 205; re-clicking toggles it closed.
    await expect(page.getByRole('list', { name: '已登记素材' })).toContainText('lecture.mp4')
    await expect.poll(async () => {
      const { access } = await import('node:fs/promises')
      return access(join(server.dir, 'lecture.mp4')).then(() => true, () => false)
    }).toBe(true)
  })

  test('warns when the source file changes and clears the warning on ignore', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    const other = join(scratch, 'other.mp4')
    await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:d=2', '-f', 'lavfi', '-i', 'sine=f=880:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', other], { timeout: 40_000 })
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(other))
    await refreshJobs(page)
    await page.getByTestId('preprocess-trigger').click()
    await expect(page.getByTestId('material-stale')).toContainText('视频文件已改变，预处理结果可能过期')
    await page.getByTestId('material-stale').getByRole('button', { name: '忽略（保留旧结果）' }).click()
    await expect(page.getByTestId('material-stale')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.getByRole('tab', { name: '资料库' }).click()
    await page.getByRole('button', { name: '展开 lecture.mp4' }).click()
    await expect(page.getByTestId('material-stale')).toHaveCount(0)
  })

  test('offers continue after an interrupt and explains a missing AI backend', async ({ server, page }) => {
    await writeFile(join(server.dir, 'lecture.mp4'), await readFile(clip))
    await installPreprocessMock(page)
    await page.goto(server.url)
    await page.getByRole('treeitem', { name: 'lecture.mp4' }).click()
    await expect(page.getByTestId('video-player')).toBeVisible()
    const id = await registeredId(server.dir)
    await scriptJob(page, id, [{ ...idleStatus(id, false), phase: 'interrupted', stage: 'frames', stages: stageList(2, 'frames') }])
    await refreshJobs(page)
    await page.getByTestId('preprocess-trigger').click()
    await expect(page.getByRole('dialog').getByRole('button', { name: '继续处理' }).first()).toBeVisible()
    await expect(page.getByText('当前 AI 后端不支持逐段理解')).toBeVisible()
  })
})
