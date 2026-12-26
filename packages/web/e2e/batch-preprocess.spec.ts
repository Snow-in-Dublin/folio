import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { expect, test } from '@playwright/test'
import type { Page } from '@playwright/test'
import { startServer } from './server.ts'
import type { TestServer } from './server.ts'

const exec = promisify(execFile)
const EVIDENCE_DIR = process.env['FOLIO_E2E_EVIDENCE_DIR'] ?? ''

const SAMPLE_SRT = [
  '1',
  '00:00:00,000 --> 00:00:01,000',
  'First concept introduction.',
  '',
  '2',
  '00:00:01,000 --> 00:00:02,000',
  'Second key derivation.',
  '',
].join('\n')

async function makeSyntheticVideo(file: string): Promise<void> {
  await exec(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi', '-i', 'color=c=navy:s=160x90:d=2',
      '-f', 'lavfi', '-i', 'sine=f=440:d=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-shortest',
      file,
    ],
    { timeout: 40_000 },
  )
}

async function seedVideo(dir: string, relPath: string, clip: string, srt = SAMPLE_SRT): Promise<void> {
  const abs = join(dir, relPath)
  await mkdir(dirname(abs), { recursive: true })
  await copyFile(clip, abs)
  const srtPath = abs.replace(/\.mp4$/i, '.srt')
  await writeFile(srtPath, srt, 'utf8')
}

function wsIdFromPath(dir: string): string {
  return createHash('sha256').update(dir).digest('hex').slice(0, 16)
}

async function registerViaWs(page: Page, paths: string[]): Promise<Record<string, string>> {
  return page.evaluate(async filePaths => {
    const client = (window as unknown as {
      __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>> }
    }).__wbClient
    const map: Record<string, string> = {}
    for (const p of filePaths) {
      const res = (await client.request('materials/register', { path: p })) as { material: { id: string } }
      map[p] = res.material.id
    }
    return map
  }, paths)
}

async function getStamp(page: Page): Promise<{ workspaceId: string; workspaceEpoch: number; backendInstanceId: string }> {
  return page.evaluate(async () => {
    const client = (window as unknown as {
      __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<Record<string, unknown>> }
    }).__wbClient
    const q = (await client.request('preprocess/queue/status', {})) as {
      workspaceId: string
      workspaceEpoch: number
      backendInstanceId: string
    }
    return {
      workspaceId: q.workspaceId,
      workspaceEpoch: q.workspaceEpoch,
      backendInstanceId: q.backendInstanceId,
    }
  })
}

async function readAiLog(logFile: string): Promise<Array<{ ts: number; kind: string; materialId?: string; n?: number }>> {
  const raw = await readFile(logFile, 'utf8').catch(() => '')
  return raw
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => JSON.parse(l) as { ts: number; kind: string; materialId?: string; n?: number })
}

async function readQueueDisk(configDir: string): Promise<{ file: string; data: Record<string, unknown> } | null> {
  const dir = join(configDir, 'preprocess-queues')
  const files = await readdir(dir).catch(() => [])
  const jsonFile = files.find(f => f.endsWith('.json'))
  if (jsonFile === undefined) return null
  const full = join(dir, jsonFile)
  return { file: full, data: JSON.parse(await readFile(full, 'utf8')) as Record<string, unknown> }
}

async function saveShot(page: Page, name: string): Promise<void> {
  if (EVIDENCE_DIR === '') return
  await mkdir(EVIDENCE_DIR, { recursive: true })
  await page.screenshot({ path: join(EVIDENCE_DIR, name), fullPage: false })
}

async function saveJsonEvidence(name: string, data: unknown): Promise<void> {
  if (EVIDENCE_DIR === '') return
  await mkdir(EVIDENCE_DIR, { recursive: true })
  await writeFile(join(EVIDENCE_DIR, name), JSON.stringify(data, null, 2), 'utf8')
}

function recordServerEvents(page: Page): Array<{ type: string; revision?: number; mode?: string; materialId?: string; phase?: string }> {
  const events: Array<{ type: string; revision?: number; mode?: string; materialId?: string; phase?: string }> = []
  page.on('websocket', ws => {
    ws.on('framereceived', frame => {
      if (typeof frame.payload !== 'string') return
      try {
        const msg = JSON.parse(frame.payload) as Record<string, unknown>
        if (msg['type'] === 'preprocess/queue/changed') {
          const q = msg['queue'] as { mode?: string } | undefined
          events.push({
            type: 'preprocess/queue/changed',
            revision: typeof msg['revision'] === 'number' ? msg['revision'] : undefined,
            mode: q?.mode,
          })
        } else if (msg['type'] === 'preprocess/progress') {
          const st = msg['status'] as { materialId?: string; phase?: string } | undefined
          events.push({
            type: 'preprocess/progress',
            materialId: st?.materialId,
            phase: st?.phase,
          })
        }
      } catch {
        // ignore non-json frames
      }
    })
  })
  return events
}

test.describe('library batch preprocessing & background task management (A1-A9)', () => {
  test.setTimeout(120_000)

  let scratch = ''
  let clip = ''

  test.beforeAll(async () => {
    scratch = await mkdtemp(join(tmpdir(), 'folio-batch-e2e-'))
    clip = join(scratch, 'clip.mp4')
    await makeSyntheticVideo(clip)
  })

  test.afterAll(async () => {
    if (scratch !== '') await rm(scratch, { recursive: true, force: true })
  })

  test('A1 + A9: 24 videos (4 already done), filtered indeterminate selection, duplicate titles, double-click dedup, 1600x960 & 390x800 & en-US', async ({ page }) => {
    const server = await startServer({ 'welcome.md': '# Study Notes\n' })
    const events = recordServerEvents(page)
    try {
      const paths: string[] = []
      // Duplicate title across two subdirectories: 01-intro.mp4 in ch01 and ch02.
      for (let i = 1; i <= 12; i++) {
        const name = i === 1 ? '01-intro.mp4' : `${String(i).padStart(2, '0')}-lesson.mp4`
        paths.push(`ch01/${name}`)
        paths.push(`ch02/${name}`)
      }
      for (const rel of paths) await seedVideo(server.dir, rel, clip)

      await page.setViewportSize({ width: 1600, height: 960 })
      await page.goto(server.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()

      // Register all 24 videos via real gateway.
      const idMap = await registerViaWs(page, paths)
      expect(Object.keys(idMap)).toHaveLength(24)

      // Pre-complete 4 videos using the REAL server pipeline so manifests & config hashes are genuine.
      const stamp = await getStamp(page)
      const firstFour = paths.slice(0, 4).map(p => idMap[p]!)
      await page.evaluate(
        async ({ stamp, ids }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('preprocess/batch/create', {
            ...stamp,
            requestId: 'seed-four-done',
            materialIds: ids,
            source: 'batch',
          })
        },
        { stamp, ids: firstFour },
      )
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ state: string }> | undefined) ?? []
            return items.filter(i => i.state === 'succeeded').length
          },
          { timeout: 45_000 },
        )
        .toBe(4)

      // Clear finished seed history so empty-state recovery entry can be verified too.
      await page.evaluate(
        async ({ stamp }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('preprocess/queue/control', {
            ...stamp,
            requestId: 'clear-seed-history',
            target: { scope: 'queue' },
            action: 'clear-finished',
          })
        },
        { stamp },
      )
      await page.reload()
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()

      // TitleBar tasks icon must stay silent when there is no active/unread task.
      await expect(page.getByTestId('titlebar-tasks-btn')).toHaveCount(0)

      // Switch to 资料库 tab (unified terminology) and verify empty tasks popover + Esc focus return.
      await page.getByRole('tab', { name: '资料库' }).click()
      const moreBtn = page.getByTestId('library-more-btn')
      await moreBtn.click()
      await page.getByRole('menuitem', { name: /后台任务/ }).click()
      await expect(page.getByTestId('background-tasks-popover')).toBeVisible()
      await expect(page.getByTestId('tasks-empty')).toBeVisible()
      await page.keyboard.press('Escape')
      await expect(page.getByTestId('background-tasks-popover')).toHaveCount(0)
      await expect(moreBtn).toBeFocused()

      // Enter batch selection mode from Library "更多 → 批量预处理".
      await moreBtn.click()
      await page.getByRole('menuitem', { name: '批量预处理' }).click()
      await expect(page.getByTestId('batch-selection-controls')).toBeVisible()

      // Duplicate titles (`01-intro.mp4`) show relative path to disambiguate.
      await expect(page.getByText('ch01/01-intro.mp4')).toBeVisible()
      await expect(page.getByText('ch02/01-intro.mp4')).toBeVisible()

      // Directory filter -> tri-state select-all -> uncheck 1 -> indeterminate -> switch dir -> hidden count hint.
      await page.getByLabel('按目录筛选').click()
      await page.getByRole('option', { name: 'ch01' }).click()
      const selectAll = page.getByRole('checkbox', { name: '全选筛选结果' })
      await selectAll.click()
      await expect(selectAll).toHaveAttribute('aria-checked', 'true')
      await expect(page.getByTestId('batch-selected-count')).toContainText('已选 12 项')

      // Uncheck one item -> selectAll becomes indeterminate (aria-checked="mixed").
      await page.getByTestId(`batch-row-${idMap['ch01/01-intro.mp4']}`).click()
      await expect(selectAll).toHaveAttribute('aria-checked', 'mixed')
      await expect(page.getByTestId('batch-selected-count')).toContainText('已选 11 项')

      // Switch directory filter to ch02 -> hidden selection hint appears.
      await page.getByLabel('按目录筛选').click()
      await page.getByRole('option', { name: 'ch02' }).click()
      await expect(page.getByTestId('batch-hidden-selection-hint')).toContainText('已选 11 项，其中 11 项不在当前列表')

      // Back to all directories and select all 24 videos.
      await page.getByLabel('按目录筛选').click()
      await page.getByRole('option', { name: '全部目录' }).click()
      await selectAll.click()
      await expect(page.getByTestId('batch-selected-count')).toContainText('已选 24 项')
      await saveShot(page, 'a1-library-selection.png')

      // Open confirmation dialog and check server dryRun breakdown: 20 new + 4 already done skipped.
      await page.getByTestId('batch-next-btn').click()
      const dialog = page.getByTestId('batch-preprocess-dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByTestId('batch-breakdown')).toContainText('20 个未处理')
      await expect(dialog.getByTestId('batch-breakdown')).toContainText('4 个已完成，将跳过')
      await dialog.getByRole('button', { name: '查看清单' }).click()
      await expect(dialog.getByTestId('batch-confirm-list').locator('li')).toHaveCount(24)
      await saveShot(page, 'a1-batch-confirm-dialog.png')

      // Rapid double click submit button -> idempotent single batch creation (20 accepted, 4 skipped).
      const submitBtn = dialog.getByTestId('batch-submit-btn')
      await expect(submitBtn).toContainText('加入后台队列（20）')
      await submitBtn.dblclick()
      await expect(dialog).toHaveCount(0)

      // Verify single batch on disk and TitleBar tasks entry appears without StatusBar preprocess bar.
      const diskAfterSubmit = await readQueueDisk(server.configDir)
      const batches = (diskAfterSubmit?.data['batches'] as Array<{ acceptedCount: number; skippedCount: number }> | undefined) ?? []
      expect(batches).toHaveLength(1)
      expect(batches[0]?.acceptedCount).toBe(20)
      expect(batches[0]?.skippedCount).toBe(4)

      const titlebarTasksBtn = page.getByTestId('titlebar-tasks-btn')
      await expect(titlebarTasksBtn).toBeVisible()
      await expect(titlebarTasksBtn).toHaveAttribute('aria-label', /后台任务/)
      await expect(page.locator('footer[aria-label="状态栏"]')).toHaveCount(0)

      // Open BackgroundTasksPopover on desktop 1600x960.
      await titlebarTasksBtn.click()
      const popover = page.getByTestId('background-tasks-popover')
      await expect(popover).toBeVisible()
      await expect(popover.getByTestId('tasks-headline-progress')).toContainText('/20')
      await saveShot(page, 'a9-desktop-popover-zh.png')

      // Pause queue cleanly so we can inspect narrow screen + en-US copy calmly.
      await popover.getByTestId('tasks-pause-queue-btn').click()
      await expect(popover.getByTestId('tasks-paused-banner')).toBeVisible({ timeout: 25_000 })

      // A9 narrow screen (390x800): no horizontal overflow, popover fits viewport,
      // and opening popover auto-dismisses the "已加入 20 项" toast so it never covers the primary header button!
      await page.setViewportSize({ width: 390, height: 800 })
      await expect(popover).toBeVisible()
      await expect(page.getByText('已加入 20 项')).toHaveCount(0)
      const noOverflow = await page.evaluate(() => {
        const root = document.documentElement
        const pop = document.querySelector('[data-testid="background-tasks-popover"]')?.getBoundingClientRect()
        const btn = document.querySelector('[data-testid="tasks-resume-queue-btn"]')?.getBoundingClientRect()
        const centerHit = btn
          ? document.elementFromPoint(btn.left + btn.width / 2, btn.top + btn.height / 2)
          : null
        const btnUnobstructed =
          btn !== undefined
          && centerHit !== null
          && (centerHit.closest('[data-testid="tasks-resume-queue-btn"]') !== null)
        return (
          root.scrollWidth === root.clientWidth
          && pop !== undefined
          && pop.left >= 0
          && pop.right <= window.innerWidth + 1
          && btnUnobstructed
        )
      })
      expect(noOverflow).toBe(true)
      await saveShot(page, 'a9-narrow-popover-390.png')

      // A9 en-US locale check.
      await page.setViewportSize({ width: 1600, height: 960 })
      await page.evaluate(async () => {
        const client = (window as unknown as {
          __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
        }).__wbClient
        await client.request('settings/set', { scope: 'user', patch: { ui: { locale: 'en-US' } } })
      })
      await page.reload()
      await expect(page.getByTestId('titlebar-tasks-btn')).toHaveAttribute('aria-label', /Background tasks/i)
      await page.getByTestId('titlebar-tasks-btn').click()
      await expect(page.getByTestId('background-tasks-popover')).toContainText('Background tasks')
      await expect(page.getByTestId('background-tasks-popover')).toContainText('Queue paused')
      await saveShot(page, 'a9-popover-en-us.png')

      await saveJsonEvidence('a1-a9-evidence.json', {
        eventsCount: events.length,
        sampleEvents: events.slice(0, 12),
        diskBatch: batches[0],
      })
    } finally {
      await server.stop()
    }
  })

  test('A2 + A3: hide topbar, watch video, edit note, Agent chat, refresh, close ALL browser tabs while Node server finishes queue on disk', async ({ browser }) => {
    const gateFile = join(scratch, 'a2-gate')
    const logFile = join(scratch, 'a2-ai.jsonl')
    await writeFile(`${gateFile}.hold`, '*', 'utf8')

    const server = await startServer(
      { 'study.md': '# Study Log\n\nInitial paragraph.\n' },
      { env: { FOLIO_FAKE_AI_GATE_FILE: gateFile, FOLIO_FAKE_AI_LOG_FILE: logFile, FOLIO_FAKE_AI_DELAY_MS: '120' } },
    )
    try {
      const vids = ['v1.mp4', 'v2.mp4', 'v3.mp4', 'v4.mp4']
      for (const v of vids) await seedVideo(server.dir, v, clip)

      const ctx1 = await browser.newContext({ viewport: { width: 1600, height: 960 }, locale: 'zh-CN', colorScheme: 'dark' })
      const page = await ctx1.newPage()
      const events = recordServerEvents(page)
      const doneToastsSeen: string[] = []
      await page.goto(server.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()

      const idMap = await registerViaWs(page, vids)
      const stamp = await getStamp(page)
      // Hold only v1 so after release v2..v4 continue smoothly.
      await writeFile(`${gateFile}.hold`, idMap['v1.mp4']!, 'utf8')

      // Submit 4 videos via UI batch flow.
      await page.getByRole('tab', { name: '资料库' }).click()
      await page.getByTestId('library-more-btn').click()
      await page.getByRole('menuitem', { name: '批量预处理' }).click()
      await page.getByRole('checkbox', { name: '全选筛选结果' }).click()
      await page.getByTestId('batch-next-btn').click()
      await expect(page.getByTestId('batch-submit-btn')).toContainText('加入后台队列（4）')
      await page.getByTestId('batch-submit-btn').click()
      await expect(page.getByTestId('batch-preprocess-dialog')).toHaveCount(0)

      // Wait until v1 enters fake AI call.
      await expect.poll(() => access(`${gateFile}.entered`).then(() => true, () => false), { timeout: 25_000 }).toBe(true)

      // Hide topbar entry via Popover more menu -> verify disappears + recoverable via Library.
      await page.getByTestId('titlebar-tasks-btn').click()
      await page.getByTestId('tasks-more-btn').click()
      await page.getByRole('menuitem', { name: '隐藏顶栏入口' }).click()
      await expect(page.getByTestId('titlebar-tasks-btn')).toHaveCount(0)
      await page.getByTestId('tasks-close-btn').click()
      await expect(page.getByTestId('background-tasks-popover')).toHaveCount(0)

      // Switch to Files, open video & note, collapse sidebar, play video, edit note, open Agent chat.
      await page.getByRole('tab', { name: '文件' }).click()
      await page.getByRole('treeitem', { name: 'v1.mp4' }).click()
      await expect(page.getByTestId('video-player')).toBeVisible()
      await page.getByRole('treeitem', { name: 'study.md' }).click()
      const editor = page.locator('.cm-content').first()
      await expect(editor).toBeVisible()
      await editor.click()
      await page.keyboard.type('\nTyping while batch runs in background.')
      await expect(editor).toContainText('Typing while batch runs in background.')

      // Collapse sidebar while background batch runs.
      await page.getByRole('button', { name: '收起侧栏' }).click()
      await expect(page.locator('footer[aria-label="状态栏"]')).toHaveCount(0)

      // Open Agent panel on demand (only if closed) and send a message -> verify normal chat interaction.
      const agentToggle = page.getByRole('button', { name: '显示或隐藏 Agent 面板' })
      if ((await agentToggle.getAttribute('aria-pressed')) !== 'true') {
        await agentToggle.click()
      }
      const agentInput = page.getByLabel('给 Agent 的消息')
      await expect(agentInput).toBeVisible({ timeout: 10_000 })
      await agentInput.fill('hello')
      await agentInput.press('Enter')
      await expect(page.getByText(/Mock answer:/)).toBeVisible({ timeout: 15_000 })
      await saveShot(page, 'a2-non-intrusive-study.png')

      // Release v1 gate so v1 completes while user is focused in editor & topbar is hidden.
      await unlink(`${gateFile}.hold`)
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string }> | undefined) ?? []
            return items.find(i => i.materialId === idMap['v1.mp4'])?.state
          },
          { timeout: 25_000 },
        )
        .toBe('succeeded')

      // Check zero per-video "预处理完成" toasts appeared.
      const toasts = await page.locator('[role="status"]').allInnerTexts()
      for (const txt of toasts) {
        if (txt.includes('预处理完成')) doneToastsSeen.push(txt)
      }
      expect(doneToastsSeen).toEqual([])

      // Recover tasks view from Library 「更多 → 后台任务」 and restore topbar entry.
      await page.getByRole('button', { name: '展开侧栏' }).click()
      await page.getByRole('tab', { name: '资料库' }).click()
      await page.getByTestId('library-more-btn').click()
      await page.getByRole('menuitem', { name: /后台任务/ }).click()
      await expect(page.getByTestId('background-tasks-popover')).toBeVisible()
      await page.getByTestId('tasks-more-btn').click()
      await page.getByRole('menuitem', { name: '显示顶栏入口' }).click()
      await expect(page.getByTestId('titlebar-tasks-btn')).toBeVisible()

      // Hold v3 briefly so we can verify browser reload + full browser close BEFORE v3 & v4 finish!
      await writeFile(`${gateFile}.hold`, idMap['v3.mp4']!, 'utf8')
      // Refresh browser -> verify state intact and no duplicate batch.
      await page.reload()
      await expect(page.getByTestId('titlebar-tasks-btn')).toBeVisible()

      // Wait until v2 finishes and v3 is held, then CLOSE ALL BROWSER PAGES AND CONTEXT!
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string }> | undefined) ?? []
            return items.find(i => i.materialId === idMap['v2.mp4'])?.state
          },
          { timeout: 25_000 },
        )
        .toBe('succeeded')

      const diskBeforeClose = await readQueueDisk(server.configDir)
      await ctx1.close()

      // Release v3 AFTER ALL BROWSER TABS ARE CLOSED — same local Node server continues & completes v3 and v4!
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ state: string }> | undefined) ?? []
            return items.filter(i => i.state === 'succeeded').length
          },
          { timeout: 35_000 },
        )
        .toBe(4)

      // Verify all 4 manifests on disk are `done`.
      for (const v of vids) {
        const manifestPath = join(server.dir, '.folio', 'materials', idMap[v]!, 'manifest.json')
        const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { stages: Record<string, { status: string }> }
        expect(manifest.stages['index']?.status).toBe('done')
      }

      // Reopen a brand new browser context & page -> verify UI matches disk!
      const ctx2 = await browser.newContext({ viewport: { width: 1600, height: 960 }, locale: 'zh-CN', colorScheme: 'dark' })
      try {
        const page2 = await ctx2.newPage()
        await page2.goto(server.url)
        await expect(page2.getByRole('tab', { name: '资料库' })).toBeVisible()
        await page2.getByRole('tab', { name: '资料库' }).click()
        await page2.getByTestId('library-more-btn').click()
        await page2.getByRole('menuitem', { name: /后台任务/ }).click()
        const pop2 = page2.getByTestId('background-tasks-popover')
        await expect(pop2).toBeVisible()
        await expect(pop2.getByTestId('tasks-headline-progress')).toContainText('4/4')
        await saveShot(page2, 'a3-after-close-reopen.png')
      } finally {
        await ctx2.close()
      }

      const diskAfterAll = await readQueueDisk(server.configDir)
      await saveJsonEvidence('a2-a3-evidence.json', {
        stamp,
        eventsCount: events.length,
        diskBeforeClose: diskBeforeClose?.data,
        diskAfterAll: diskAfterAll?.data,
        aiCallsCount: (await readAiLog(logFile)).length,
      })
    } finally {
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await server.stop()
    }
  })

  test('A4 + A5: pause queue during in-flight AI request (no repeated chunk on resume), pause running item yields slot, single-paused survives global pause/resume', async ({ page }) => {
    const gateFile = join(scratch, 'a4-gate')
    const logFile = join(scratch, 'a4-ai.jsonl')

    const server = await startServer(
      { 'notes.md': '# Notes\n' },
      { env: { FOLIO_FAKE_AI_GATE_FILE: gateFile, FOLIO_FAKE_AI_LOG_FILE: logFile } },
    )
    const events = recordServerEvents(page)
    try {
      const vids = ['p1.mp4', 'p2.mp4', 'p3.mp4', 'p4.mp4']
      for (const v of vids) await seedVideo(server.dir, v, clip)

      await page.goto(server.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
      const idMap = await registerViaWs(page, vids)
      const [id1, id2, id3, id4] = vids.map(v => idMap[v]!)

      // Hold p1 on chunk-understanding.
      await writeFile(`${gateFile}.hold`, `chunk-understanding:${id1}`, 'utf8')

      await page.getByRole('tab', { name: '资料库' }).click()
      await page.getByTestId('library-more-btn').click()
      await page.getByRole('menuitem', { name: '批量预处理' }).click()
      await page.getByRole('checkbox', { name: '全选筛选结果' }).click()
      await page.getByTestId('batch-next-btn').click()
      await page.getByTestId('batch-submit-btn').click()
      await expect(page.getByTestId('batch-preprocess-dialog')).toHaveCount(0)

      // Wait until p1 enters chunk-understanding.
      await expect.poll(() => access(`${gateFile}.entered`).then(() => true, () => false), { timeout: 25_000 }).toBe(true)

      // Open popover and click "暂停队列" while external AI call is in flight.
      await page.getByTestId('titlebar-tasks-btn').click()
      const popover = page.getByTestId('background-tasks-popover')
      await popover.getByTestId('tasks-pause-queue-btn').click()

      // Must show explicit waiting-for-request status while pausing.
      await expect(popover.getByTestId('tasks-active-sub')).toContainText('正在暂停，等待当前请求结束')
      await saveShot(page, 'a4-pausing-inflight.png')

      // Release gate -> p1 saves chunk and pauses safely; p2 is NOT dispatched!
      await unlink(`${gateFile}.hold`)
      await unlink(`${gateFile}.entered`).catch(() => undefined)
      await expect(popover.getByTestId('tasks-paused-banner')).toBeVisible({ timeout: 20_000 })
      const logsAtPause = await readAiLog(logFile)
      expect(logsAtPause.filter(c => c.materialId === id1 && c.kind === 'chunk-understanding')).toHaveLength(1)
      expect(logsAtPause.filter(c => c.materialId === id2)).toHaveLength(0)

      // Hold p2 on chunk-understanding before resuming queue -> p1 finishes summarize WITHOUT repeating chunk-understanding!
      await writeFile(`${gateFile}.hold`, `chunk-understanding:${id2}`, 'utf8')
      await popover.getByTestId('tasks-resume-queue-btn').click()
      await expect.poll(() => access(`${gateFile}.entered`).then(() => true, () => false), { timeout: 25_000 }).toBe(true)

      const logsWhenP2Running = await readAiLog(logFile)
      expect(logsWhenP2Running.filter(c => c.materialId === id1 && c.kind === 'chunk-understanding')).toHaveLength(1)
      expect(logsWhenP2Running.filter(c => c.materialId === id1 && c.kind === 'summarize')).toHaveLength(1)

      // A5: While p2 is running, pause queued item p4 individually -> moves to 已暂停 immediately.
      await popover.getByTestId('tasks-section-waiting').click()
      await popover.getByTestId(`tasks-item-${id4}`).getByRole('button', { name: '暂停' }).click()
      await expect(popover.getByTestId('tasks-section-paused')).toContainText('1')

      // Pause running item p2 -> release p2 gate -> p2 pauses safely AND yields slot so p3 runs & finishes!
      await popover.getByTestId('tasks-pause-active-btn').click()
      await unlink(`${gateFile}.hold`)
      await unlink(`${gateFile}.entered`).catch(() => undefined)

      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string; userPaused: boolean }> | undefined) ?? []
            return {
              p2: items.find(i => i.materialId === id2)?.state,
              p2UserPaused: items.find(i => i.materialId === id2)?.userPaused,
              p3: items.find(i => i.materialId === id3)?.state,
              p4: items.find(i => i.materialId === id4)?.state,
            }
          },
          { timeout: 25_000 },
        )
        .toEqual({ p2: 'paused', p2UserPaused: true, p3: 'succeeded', p4: 'paused' })

      // Pause global queue and resume global queue -> individually paused p2 & p4 MUST stay paused!
      await popover.getByTestId('tasks-pause-queue-btn').click()
      await expect(popover.getByTestId('tasks-paused-banner')).toBeVisible()
      await popover.getByTestId('tasks-resume-queue-btn').click()
      await expect(popover.getByTestId('tasks-paused-banner')).toHaveCount(0)
      await expect(popover.getByTestId('tasks-section-paused')).toContainText('2')
      await saveShot(page, 'a5-single-pause-isolation.png')

      // Resume p2 and p4 individually -> both finish cleanly.
      await popover.getByTestId(`tasks-item-${id2}`).getByRole('button', { name: '继续' }).click()
      await popover.getByTestId(`tasks-item-${id4}`).getByRole('button', { name: '继续' }).click()
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(server.configDir)
            const items = (disk?.data['items'] as Array<{ state: string }> | undefined) ?? []
            return items.filter(i => i.state === 'succeeded').length
          },
          { timeout: 30_000 },
        )
        .toBe(4)

      await saveJsonEvidence('a4-a5-evidence.json', {
        eventsCount: events.length,
        aiCalls: await readAiLog(logFile),
        finalDisk: (await readQueueDisk(server.configDir))?.data,
      })
    } finally {
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await server.stop()
    }
  })

  test('A6 + A7 + A8: failure continues + retry-failed; SIGKILL restart recovery with ZERO paid calls before confirm; workspace A -> B pause-and-switch & isolation', async ({ page }) => {
    const base = await mkdtemp(join(tmpdir(), 'folio-a678-'))
    const dirA = join(base, 'ws-a')
    const dirB = join(base, 'ws-b')
    const configDir = join(base, 'config')
    const gateFile = join(base, 'gate')
    const failFile = join(base, 'fail')
    const logFile = join(base, 'ai.jsonl')
    await mkdir(dirA, { recursive: true })
    await mkdir(dirB, { recursive: true })
    await mkdir(configDir, { recursive: true })
    await writeFile(join(dirA, 'a.md'), '# Workspace A\n', 'utf8')
    await writeFile(join(dirB, 'b.md'), '# Workspace B\n', 'utf8')
    await mkdir(join(dirB, 'target'), { recursive: true })

    const env = {
      FOLIO_FAKE_AI_GATE_FILE: gateFile,
      FOLIO_FAKE_AI_FAIL_FILE: failFile,
      FOLIO_FAKE_AI_LOG_FILE: logFile,
    }

    let server: TestServer = await startServer({}, { reuse: { dir: dirA, other: dirB, configDir }, env })
    try {
      const vids = ['f1.mp4', 'f2.mp4', 'f3.mp4']
      for (const v of vids) await seedVideo(dirA, v, clip)
      // Same-named video in Workspace B for A8 isolation check.
      await seedVideo(dirB, 'f1.mp4', clip)

      await page.goto(server.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
      const idMap = await registerViaWs(page, vids)
      const [id1, id2, id3] = vids.map(v => idMap[v]!)

      // Persist trust for Workspace A so returning A -> B -> A keeps A trusted.
      const stampA = await getStamp(page)
      await page.evaluate(
        async ({ stamp }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('workspace/trust', { ...stamp, trusted: true })
        },
        { stamp: stampA },
      )

      // ── A6: single item failure continues queue + retry failed ──
      await writeFile(failFile, id1!, 'utf8')
      await page.evaluate(
        async ({ stamp, ids }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('preprocess/batch/create', {
            ...stamp,
            requestId: 'a6-fail-batch',
            materialIds: ids,
            source: 'batch',
          })
        },
        { stamp: stampA, ids: [id1!, id2!, id3!] },
      )

      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string }> | undefined) ?? []
            return {
              f1: items.find(i => i.materialId === id1)?.state,
              f2: items.find(i => i.materialId === id2)?.state,
              f3: items.find(i => i.materialId === id3)?.state,
            }
          },
          { timeout: 30_000 },
        )
        .toEqual({ f1: 'failed', f2: 'succeeded', f3: 'succeeded' })

      await page.getByTestId('titlebar-tasks-btn').click()
      const pop = page.getByTestId('background-tasks-popover')
      await expect(pop.getByTestId('tasks-section-attention')).toContainText('1')
      await saveShot(page, 'a6-failure-and-retry.png')

      // Clear fail flag and click "重试失败项" -> f1 succeeds.
      await unlink(failFile)
      await pop.getByTestId('tasks-retry-failed-batch-btn').click()
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string }> | undefined) ?? []
            return items.find(i => i.materialId === id1)?.state
          },
          { timeout: 25_000 },
        )
        .toBe('succeeded')

      // ── A7: SIGKILL crash during in-flight AI call -> restart -> ZERO paid calls before confirm ──
      const crashVids = ['c1.mp4', 'c2.mp4']
      for (const v of crashVids) await seedVideo(dirA, v, clip)
      const crashMap = await registerViaWs(page, crashVids)
      const [cid1, cid2] = crashVids.map(v => crashMap[v]!)

      await writeFile(`${gateFile}.hold`, `chunk-understanding:${cid1}`, 'utf8')
      await page.evaluate(
        async ({ stamp, ids }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('preprocess/batch/create', {
            ...stamp,
            requestId: 'a7-crash-batch',
            materialIds: ids,
            source: 'batch',
          })
        },
        { stamp: stampA, ids: [cid1!, cid2!] },
      )
      await expect.poll(() => access(`${gateFile}.entered`).then(() => true, () => false), { timeout: 25_000 }).toBe(true)

      // Real SIGKILL crash!
      await server.killHard({ keepFiles: true })
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await unlink(`${gateFile}.entered`).catch(() => undefined)
      const aiCallsBeforeRestart = (await readAiLog(logFile)).length

      // Restart real server on SAME workspace & SAME configDir.
      server = await startServer({}, { reuse: { dir: dirA, other: dirB, configDir }, env })
      await page.goto(server.url)
      await expect(page.getByRole('tree', { name: '工作区文件' })).toBeVisible()
      await page.waitForTimeout(1500)

      // Prove ZERO paid AI/ASR calls occurred automatically on restart!
      const aiCallsAfterRestartBeforeConfirm = (await readAiLog(logFile)).length
      expect(aiCallsAfterRestartBeforeConfirm).toBe(aiCallsBeforeRestart)

      await expect(page.getByTestId('titlebar-tasks-btn')).toBeVisible()
      await page.getByTestId('titlebar-tasks-btn').click()
      const popAfterCrash = page.getByTestId('background-tasks-popover')
      await expect(popAfterCrash.getByTestId('tasks-recovery-banner')).toBeVisible()
      await expect(popAfterCrash).toContainText('需确认（1）')
      await saveShot(page, 'a7-crash-recovery-banner.png')

      // Confirm queue recovery -> c2 runs & finishes while unknown-outcome c1 still waits for explicit item confirmation!
      await popAfterCrash.getByTestId('tasks-confirm-recovery-btn').click()
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string; needsConfirmation?: boolean }> | undefined) ?? []
            return {
              c1State: items.find(i => i.materialId === cid1)?.state,
              c1NeedsConfirm: items.find(i => i.materialId === cid1)?.needsConfirmation === true,
              c2State: items.find(i => i.materialId === cid2)?.state,
            }
          },
          { timeout: 25_000 },
        )
        .toEqual({ c1State: 'interrupted', c1NeedsConfirm: true, c2State: 'succeeded' })

      // Explicitly confirm the unknown-outcome interrupted item c1 -> now c1 finishes too!
      const needsConfirmSection = popAfterCrash.locator('section[aria-label^="需确认"]')
      await expect(needsConfirmSection).toBeVisible()
      await needsConfirmSection.getByRole('button', { name: '确认继续' }).first().click()
      await expect
        .poll(
          async () => {
            const disk = await readQueueDisk(configDir)
            const items = (disk?.data['items'] as Array<{ materialId: string; state: string }> | undefined) ?? []
            return {
              c1: items.find(i => i.materialId === cid1)?.state,
              c2: items.find(i => i.materialId === cid2)?.state,
            }
          },
          { timeout: 30_000 },
        )
        .toEqual({ c1: 'succeeded', c2: 'succeeded' })

      // ── A8: Workspace A -> B "暂停并切换" & cross-workspace isolation ──
      await seedVideo(dirA, 's1.mp4', clip)
      await seedVideo(dirA, 's2.mp4', clip)
      const switchMap = await registerViaWs(page, ['s1.mp4', 's2.mp4'])
      const [sid1, sid2] = [switchMap['s1.mp4']!, switchMap['s2.mp4']!]
      const stampA2 = await getStamp(page)
      await writeFile(`${gateFile}.hold`, `chunk-understanding:${sid1}`, 'utf8')
      await page.evaluate(
        async ({ stamp, ids }) => {
          const client = (window as unknown as {
            __wbClient: { request: (m: string, p: Record<string, unknown>) => Promise<unknown> }
          }).__wbClient
          await client.request('preprocess/batch/create', {
            ...stamp,
            requestId: 'a8-switch-batch',
            materialIds: ids,
            source: 'batch',
          })
        },
        { stamp: stampA2, ids: [sid1, sid2] },
      )
      await expect.poll(() => access(`${gateFile}.entered`).then(() => true, () => false), { timeout: 25_000 }).toBe(true)

      // Close popover and trigger workspace switch to dirB from Explorer.
      await page.keyboard.press('Escape')
      await page.getByRole('tab', { name: '文件' }).click()
      const openFolderDialog = async () => {
        await page.getByRole('button', { name: '切换文件夹' }).click()
        await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
        const dlg = page.getByRole('dialog', { name: '打开文件夹' })
        await dlg.getByLabel('当前路径').fill(dirB)
        await dlg.getByLabel('当前路径').press('Enter')
        await expect(dlg.getByRole('option', { name: 'target' })).toBeVisible()
        await dlg.getByRole('button', { name: /^打开〈/ }).click()
      }

      await openFolderDialog()
      const switchConfirm = page.getByRole('dialog', { name: '切换工作区前先暂停预处理？' })
      await expect(switchConfirm).toBeVisible()
      await saveShot(page, 'a8-switch-pause-dialog.png')

      // Click "留在当前工作区" -> stays in Workspace A!
      await switchConfirm.getByRole('button', { name: '留在当前工作区' }).click()
      await expect(page.getByRole('treeitem', { name: 'a.md' })).toBeVisible()

      // Switch again and choose "暂停并切换" (release gate right after clicking so safe pause completes).
      await openFolderDialog()
      await expect(switchConfirm).toBeVisible()
      const pauseClick = switchConfirm.getByRole('button', { name: '暂停并切换' }).click()
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await pauseClick

      // Now in Workspace B -> Workspace A files/tasks do NOT leak into B!
      await expect(page.getByRole('treeitem', { name: 'b.md' })).toBeVisible({ timeout: 20_000 })
      // Decline trust dialog if shown.
      const declineTrust = page.getByRole('button', { name: /暂不信任/ })
      if (await declineTrust.isVisible().catch(() => false)) {
        await declineTrust.click()
      }
      await expect(page.getByTestId('titlebar-tasks-btn')).toHaveCount(0)

      // Return to Workspace A -> paused queue recovers cleanly!
      await page.getByRole('button', { name: '切换文件夹' }).click()
      await page.getByRole('menuitem', { name: '打开文件夹…' }).click()
      const dlgBack = page.getByRole('dialog', { name: '打开文件夹' })
      await dlgBack.getByLabel('当前路径').fill(dirA)
      await dlgBack.getByLabel('当前路径').press('Enter')
      await dlgBack.getByRole('button', { name: /^打开〈/ }).click()
      await expect(page.getByRole('treeitem', { name: 'a.md' })).toBeVisible({ timeout: 20_000 })
      await expect(page.getByTestId('titlebar-tasks-btn')).toBeVisible()
      await page.getByTestId('titlebar-tasks-btn').click()
      await expect(page.getByTestId('tasks-paused-banner')).toBeVisible()

      // P1-2 live browser check: make queue directory read-only while page is ALREADY connected,
      // resume queue so server hits EACCES while persisting inFlightExternalCall -> page receives
      // incremented-revision persistenceError banner in real time WITHOUT reloading!
      const queueDirPath = join(configDir, 'preprocess-queues')
      const { chmod } = await import('node:fs/promises')
      await chmod(queueDirPath, 0o500)
      try {
        await page.getByTestId('tasks-resume-queue-btn').click()
        await expect(page.getByTestId('tasks-persist-error-banner')).toBeVisible({ timeout: 15_000 })
      } finally {
        await chmod(queueDirPath, 0o700)
      }

      await saveJsonEvidence('a6-a7-a8-evidence.json', {
        wsAId: wsIdFromPath(dirA),
        aiCallsBeforeRestart,
        aiCallsAfterRestartBeforeConfirm,
        totalAiCalls: (await readAiLog(logFile)).length,
        diskA: (await readQueueDisk(configDir))?.data,
      })
    } finally {
      await unlink(`${gateFile}.hold`).catch(() => undefined)
      await server.stop({ keepFiles: true })
      await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  })
})
