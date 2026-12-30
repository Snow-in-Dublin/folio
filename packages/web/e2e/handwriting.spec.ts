import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { expect, openSettings, test } from './fixtures.ts'

const LONG_NOTE = [
  '# 手写测试笔记',
  '',
  ...Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段正文内容，用于验证整页手写滚轮滚动与跨模式同步。`),
  '',
].join('\n')

const PHYSICS_NOTE = [
  '---',
  'title: 物理公式批注实验',
  'tags: [物理, 相对论, 合成样本]',
  'course: 第1讲',
  '---',
  '',
  '# 质能方程推导',
  '',
  '这是一段用于测试正文换行的合成介绍文字。当视口变窄或切换到分栏模式时，这段文字会自动折成更多行，从而把下方的核心公式整体向下推移，方便我们精确测量自由画布墨迹与目标公式之间的位移偏差。',
  '',
  '$$E = mc^2$$',
  '',
  '这是公式后面的补充说明段落。',
  '',
].join('\n')

const DUPLICATE_MATH_NOTE = [
  '# 双公式防串绑测试',
  '',
  '第一处公式前文上下文。',
  '',
  '$$E = mc^2$$',
  '',
  '第一处公式后文说明。',
  '',
  '第二处独立段落与公式：',
  '',
  '$$E = mc^2$$',
  '',
  '结尾说明。',
  '',
].join('\n')

const TEMPLATE_INTRO = '根据已知条件，可得下面的静止能量公式：'
const TEMPLATE_TAIL = '代入题目给出的质量和光速，计算结果如下。'
const SAME_TEMPLATE_NOTE = [
  '# 例题一',
  '',
  TEMPLATE_INTRO,
  '',
  '$$E = mc^2$$',
  '',
  TEMPLATE_TAIL,
  '',
  '# 例题二',
  '',
  TEMPLATE_INTRO,
  '',
  '$$E = mc^2$$',
  '',
  TEMPLATE_TAIL,
  '',
  '结尾说明。',
].join('\n')

const LONG_ANCHOR_NOTE = [
  '# 长文档虚拟化测试',
  '',
  '开头的引导说明段落。',
  '',
  '$$E = mc^2$$',
  '',
  ...Array.from({ length: 110 }, (_, i) => `长文档占位段落 ${i + 1}：用于将上方公式滚动出 CodeMirror 视口后再返回验证不误判孤立。`),
  '',
].join('\n')

const DUP_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 260" width="720" height="260" data-folio-ink="1">',
  '  <metadata data-folio-ink-json="1">{"v":1,"kind":"inline-block","width":720,"height":260,"paper":"dot","strokes":[]}</metadata>',
  '  <rect width="720" height="260" rx="8" fill="#fbfaf7"/>',
  '  <g data-folio-ink-layer="strokes">',
  '  </g>',
  '</svg>',
  '',
].join('\n')

function countOverlayStrokes(rawJson: string): number {
  const parsed = JSON.parse(rawJson) as {
    strokes?: unknown[]
    groups?: Array<{ strokes?: unknown[] }>
  }
  if (Array.isArray(parsed.groups)) {
    return parsed.groups.reduce((sum, g) => sum + (Array.isArray(g.strokes) ? g.strokes.length : 0), 0)
  }
  return Array.isArray(parsed.strokes) ? parsed.strokes.length : 0
}

async function enableHandwritingPlugin(page: Page) {
  const settings = await openSettings(page, '插件')
  await expect(settings.getByTestId('plugin-item-folio.handwriting')).toBeVisible()
  await settings.getByTestId('plugin-toggle-folio.handwriting').click()
  const confirmDialog = page.getByRole('dialog', { name: /信任并启用/ })
  await expect(confirmDialog).toBeVisible()
  await confirmDialog.getByRole('button', { name: '确认信任并启用' }).click()
  await expect(settings.getByTestId('plugin-toggle-folio.handwriting')).toHaveText(/停用/)
  await settings.getByRole('button', { name: '关闭' }).click()
}

async function dispatchPenStroke(page: Page, points: ReadonlyArray<{ x: number; y: number }>, pointerId = 77) {
  await page.evaluate(({ pts, pid }) => {
    const first = pts[0]!
    const target = document.elementFromPoint(first.x, first.y) || document.querySelector('.cm-scroller')
    if (!target) throw new Error('no pointer target')
    const mk = (type: string, x: number, y: number, buttons: number, pressure: number) =>
      new PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: pid,
        pointerType: 'pen',
        isPrimary: true,
        button: type === 'pointermove' ? -1 : 0,
        buttons,
        pressure,
        clientX: x,
        clientY: y,
      })
    target.dispatchEvent(mk('pointerdown', first.x, first.y, 1, 0.58))
    for (let i = 1; i < pts.length; i++) {
      target.dispatchEvent(mk('pointermove', pts[i]!.x, pts[i]!.y, 1, 0.58))
    }
    const last = pts[pts.length - 1]!
    target.dispatchEvent(mk('pointerup', last.x, last.y, 0, 0))
  }, { pts: points, pid: pointerId })
}

async function drawPenEllipseAroundFormula(page: Page, formulaIndex = 0, pointerId = 77) {
  const f = await page.evaluate(idx => {
    const els = [...document.querySelectorAll('.cm-content .katex-html')]
    const el = els[idx]
    if (!el) return null
    const r = document.createRange()
    r.selectNodeContents(el)
    const b = r.getBoundingClientRect()
    return { cx: b.left + b.width / 2, cy: b.top + b.height / 2, w: b.width, h: b.height }
  }, formulaIndex)
  expect(f).not.toBeNull()
  const rx = f!.w * 0.5 + 24
  const ry = f!.h * 0.5 + 14
  const steps = 28
  const pts: Array<{ x: number; y: number }> = []
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2
    pts.push({ x: f!.cx + Math.cos(a) * rx, y: f!.cy + Math.sin(a) * ry })
  }
  await dispatchPenStroke(page, pts, pointerId)
  return f!
}

/** Independently measures rendered KaTeX glyph rect and actual non-transparent canvas ink RGBA pixels. */
async function measureFormulaAndInkPixels(page: Page, mode: 'edit' | 'preview', formulaIndex = 0) {
  await page.evaluate(() => document.fonts?.ready)
  await page.waitForTimeout(220)
  return page.evaluate(({ currentMode, idx }) => {
    const scope =
      currentMode === 'edit'
        ? document.querySelector('.cm-content')
        : document.querySelector('[data-testid="markdown-preview"]')
    const kh = [...(scope?.querySelectorAll('.katex-html') ?? [])][idx]
    const canvas = document.querySelector(`[data-testid="folio-hw-overlay-canvas-${currentMode}"]`)
    if (!kh || !(canvas instanceof HTMLCanvasElement)) return null

    const range = document.createRange()
    range.selectNodeContents(kh)
    const fr = range.getBoundingClientRect()
    const formulaBox = {
      left: fr.left,
      top: fr.top,
      right: fr.right,
      bottom: fr.bottom,
      w: fr.width,
      h: fr.height,
      cx: fr.left + fr.width / 2,
      cy: fr.top + fr.height / 2,
    }

    const cr = canvas.getBoundingClientRect()
    const g = canvas.getContext('2d')
    if (!g || canvas.width === 0 || canvas.height === 0) return { formulaBox, inkBox: null, pixels: 0 }
    const img = g.getImageData(0, 0, canvas.width, canvas.height).data
    const sx = cr.width / canvas.width
    const sy = cr.height / canvas.height
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    let pixels = 0
    for (let y = 0; y < canvas.height; y++) {
      const row = y * canvas.width * 4
      for (let x = 0; x < canvas.width; x++) {
        if (img[row + x * 4 + 3]! > 24) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
          pixels += 1
        }
      }
    }
    if (pixels === 0) return { formulaBox, inkBox: null, pixels: 0 }
    const left = cr.left + minX * sx
    const top = cr.top + minY * sy
    const right = cr.left + (maxX + 1) * sx
    const bottom = cr.top + (maxY + 1) * sy
    return {
      formulaBox,
      inkBox: {
        left,
        top,
        right,
        bottom,
        w: right - left,
        h: bottom - top,
        cx: (left + right) / 2,
        cy: (top + bottom) / 2,
      },
      pixels,
    }
  }, { currentMode: mode, idx: formulaIndex })
}

test.describe('folio.handwriting plugin end-to-end regressions', () => {
  test.use({
    workspaceFiles: {
      'long.md': LONG_NOTE,
      'other.md': '# 另一篇笔记\n\n分屏对照内容。\n',
      'same.md': '# 同名 MD\n\n内容 A。\n',
      'same.markdown': '# 同名 MARKDOWN\n\n内容 B。\n',
      'physics.md': PHYSICS_NOTE,
      'dup-math.md': DUPLICATE_MATH_NOTE,
      'dup-math-2.md': DUPLICATE_MATH_NOTE,
      'template-undo.md': SAME_TEMPLATE_NOTE,
      'template-save.md': SAME_TEMPLATE_NOTE,
      'long-anchor.md': LONG_ANCHOR_NOTE,
      'dup.md': '# 双引用测试\n\n![手写块](assets/ink-dup.svg)\n\n中间正文\n\n![手写块](assets/ink-dup.svg)\n\n结尾。\n',
      'short-free.md': '# 自由手写测试\n\n只有两行正文。\n',
      'assets/ink-dup.svg': DUP_SVG,
    },
  })

  test('covers trust enable, full-page overlay wheel/collapse/single-undo, inline SVG block, and split-pane isolation with zero CSP errors', async ({
    app: page,
    server,
    problems,
  }) => {
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'long.md' }).click()
    const toggleBtn = page.getByTestId('plugin-action-folio.handwriting-toggle-overlay')
    await expect(toggleBtn).toBeVisible()
    await toggleBtn.click()
    await expect(toggleBtn).toHaveAttribute('data-active', 'true')
    await expect(toggleBtn).toHaveText('退出手写')

    const dock = page.getByTestId('folio-hw-dock')
    await expect(dock).toBeVisible()
    const editCanvas = page.getByTestId('folio-hw-overlay-canvas-edit')
    await expect(editCanvas).toHaveAttribute('data-writing', 'true')

    // Switch explicitly from default hybrid pen-only mode to all-input (mouse drawing) via dock button
    await page.getByTestId('folio-hw-input-mode').click()

    const box = await editCanvas.boundingBox()
    expect(box).not.toBeNull()
    const drawLine = async (target: typeof editCanvas, yOffset: number) => {
      const b = await target.boundingBox()
      expect(b).not.toBeNull()
      await page.mouse.move(b!.x + Math.min(160, b!.width * 0.2), b!.y + yOffset)
      await page.mouse.down()
      await page.mouse.move(b!.x + Math.min(280, b!.width * 0.7), b!.y + yOffset + 12, { steps: 6 })
      await page.mouse.up()
    }

    await drawLine(editCanvas, 120)
    await drawLine(editCanvas, 170)

    // Wheel scroll must natively scroll editor scroller even while mouse-draw mode is active
    const beforeScroll = await page.locator('.cm-scroller').evaluate(el => el.scrollTop)
    await page.mouse.move(box!.x + 240, box!.y + 200)
    await page.mouse.wheel(0, 320)
    await expect.poll(() => page.locator('.cm-scroller').evaluate(el => el.scrollTop)).toBeGreaterThan(beforeScroll)

    // Collapsing the dock stays collapsed while drawing subsequent strokes
    await page.getByTestId('folio-hw-dock-collapse').click()
    await expect(dock).toHaveAttribute('data-collapsed', 'true')
    await drawLine(editCanvas, 220)
    await expect(dock).toHaveAttribute('data-collapsed', 'true')

    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/long.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(3)

    // Switch to Preview mode: edit overlay unmounts, single Ctrl+Z undoes exactly 1 stroke
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-preview')).toBeVisible()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveCount(0)

    await page.keyboard.press('Control+z')
    await expect
      .poll(async () => countOverlayStrokes(await server.read('assets/long.md.overlay.ink.json')))
      .toBe(2)

    // Focusing an external textarea (Agent composer) and pressing Ctrl+Z must NOT hijack ink undo
    const agentInput = page.getByRole('textbox', { name: '给 Agent 的消息' })
    await agentInput.click()
    await agentInput.fill('hello')
    await page.keyboard.press('Control+z')
    await page.waitForTimeout(350)
    expect(countOverlayStrokes(await server.read('assets/long.md.overlay.ink.json'))).toBe(2)

    // Exit full-page writing, return to Edit mode, and insert an inline SVG handwriting block
    await toggleBtn.click()
    await expect(toggleBtn).not.toHaveAttribute('data-active', 'true')
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '实时编辑' }).click()

    await page.getByTestId('plugin-action-folio.handwriting-insert-block').click()
    const inlineBlock = page.getByTestId('folio-hw-inline-block')
    await expect(inlineBlock).toBeVisible()
    await expect(page.getByTestId('folio-hw-dock')).toBeVisible()
    await expect(page.getByTestId('folio-hw-dock-mode')).toHaveText('手写块')
    await expect(page.getByTestId('folio-hw-visibility')).toBeHidden()

    const inlineCanvas = page.getByTestId('folio-hw-inline-canvas')
    await inlineCanvas.scrollIntoViewIfNeeded()
    await drawLine(inlineCanvas, 80)

    await expect
      .poll(async () => {
        const files = await readdir(join(server.dir, 'assets'))
        const svgName = files.find(f => f.startsWith('ink-') && f !== 'ink-dup.svg' && f.endsWith('.svg'))
        if (!svgName) return ''
        return server.read(`assets/${svgName}`)
      })
      .toContain('<path ')
    const svgFiles = (await readdir(join(server.dir, 'assets'))).filter(
      f => f.startsWith('ink-') && f !== 'ink-dup.svg' && f.endsWith('.svg'),
    )
    expect(svgFiles.length).toBeGreaterThanOrEqual(1)
    const savedSvg = await server.read(`assets/${svgFiles[0]!}`)
    expect(savedSvg).toContain('fill="#fbfaf7"')

    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    const previewImg = page.getByTestId('markdown-preview').locator('img[src*="/api/workspace-file"]')
    await expect(previewImg).toBeVisible()
    await expect.poll(() => previewImg.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

    // Split-view per-document action state isolation
    await page.getByRole('main').getByRole('button', { name: '拆分编辑器' }).click()
    await page.getByRole('treeitem', { name: 'other.md' }).click()
    const group1 = page.getByRole('region', { name: '编辑器分栏 1' })
    const group2 = page.getByRole('region', { name: '编辑器分栏 2' })
    const btn1 = group1.getByTestId('plugin-action-folio.handwriting-toggle-overlay')
    const btn2 = group2.getByTestId('plugin-action-folio.handwriting-toggle-overlay')
    await btn1.click()
    await expect(btn1).toHaveAttribute('data-active', 'true')
    await expect(btn1).toHaveText('退出手写')
    await expect(btn2).not.toHaveAttribute('data-active', 'true')
    await expect(btn2).toHaveText('整页手写')

    expect(problems).toEqual([])
  })

  test('P1-3 + P1-5 + P1-2: narrow-screen inline SVG stays unclipped across preview/reopen, duplicate refs share strokes, and sibling extensions stay separate', async ({
    app: page,
    server,
    problems,
  }) => {
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'dup.md' }).click()
    const blocks = page.getByTestId('folio-hw-inline-block')
    await expect(blocks).toHaveCount(2)

    const canvas0 = blocks.nth(0).getByTestId('folio-hw-inline-canvas')
    const canvas1 = blocks.nth(1).getByTestId('folio-hw-inline-canvas')
    await canvas0.scrollIntoViewIfNeeded()
    const b0 = await canvas0.boundingBox()
    expect(b0).not.toBeNull()
    await page.mouse.move(b0!.x + 60, b0!.y + 40)
    await page.mouse.down()
    await page.mouse.up()
    await page.getByTestId('folio-hw-hint-enable-all').click()

    await page.mouse.move(b0!.x + 60, b0!.y + 50)
    await page.mouse.down()
    await page.mouse.move(b0!.x + 180, b0!.y + 55, { steps: 5 })
    await page.mouse.up()
    await expect(blocks.nth(1)).toContainText('1 笔')

    await canvas1.scrollIntoViewIfNeeded()
    const b1 = await canvas1.boundingBox()
    expect(b1).not.toBeNull()
    await page.mouse.move(b1!.x + 60, b1!.y + 90)
    await page.mouse.down()
    await page.mouse.move(b1!.x + 180, b1!.y + 95, { steps: 5 })
    await page.mouse.up()
    await expect(blocks.nth(0)).toContainText('2 笔')

    await expect
      .poll(async () => {
        const svg = await server.read('assets/ink-dup.svg')
        const m = /<metadata[^>]*>([\s\S]*?)<\/metadata>/.exec(svg)
        if (!m?.[1]) return 0
        const parsed = JSON.parse(m[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&')) as { strokes: unknown[] }
        return parsed.strokes.length
      })
      .toBe(2)

    await page.getByRole('button', { name: '收起侧栏' }).click()
    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()
    await page.setViewportSize({ width: 400, height: 900 })
    await canvas0.scrollIntoViewIfNeeded()
    const narrowBox = await canvas0.boundingBox()
    expect(narrowBox).not.toBeNull()
    expect(narrowBox!.width).toBeLessThan(400)
    expect(narrowBox!.height).toBeLessThan(180)

    const bottomY = narrowBox!.y + narrowBox!.height * 0.85
    await page.mouse.move(narrowBox!.x + narrowBox!.width * 0.15, bottomY)
    await page.mouse.down()
    await page.mouse.move(narrowBox!.x + narrowBox!.width * 0.85, bottomY, { steps: 6 })
    await page.mouse.up()

    const resizeBar0 = blocks.nth(0).getByTestId('folio-hw-block-resize')
    const rb = await resizeBar0.boundingBox()
    expect(rb).not.toBeNull()
    await page.mouse.move(rb!.x + rb!.width / 2, rb!.y + rb!.height / 2)
    await page.mouse.down()
    await page.mouse.move(rb!.x + rb!.width / 2, rb!.y + rb!.height / 2 + 40, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(100)

    const resizedBox = await canvas0.boundingBox()
    expect(resizedBox).not.toBeNull()
    expect(resizedBox!.height).toBeGreaterThan(narrowBox!.height + 20)
    const resizedBottomY = resizedBox!.y + resizedBox!.height * 0.88
    await page.mouse.move(resizedBox!.x + resizedBox!.width * 0.2, resizedBottomY)
    await page.mouse.down()
    await page.mouse.move(resizedBox!.x + resizedBox!.width * 0.8, resizedBottomY, { steps: 6 })
    await page.mouse.up()

    await expect
      .poll(async () => {
        const svg = await server.read('assets/ink-dup.svg')
        const m = /<metadata[^>]*>([\s\S]*?)<\/metadata>/.exec(svg)
        if (!m?.[1]) return 0
        const parsed = JSON.parse(m[1].replaceAll('&quot;', '"').replaceAll('&amp;', '&')) as { strokes: unknown[] }
        return parsed.strokes.length
      })
      .toBe(4)

    const finalSvg = await server.read('assets/ink-dup.svg')
    const vbMatch = /viewBox="0 0 (\d+) (\d+)"/.exec(finalSvg)
    expect(vbMatch).not.toBeNull()
    const vbW = Number(vbMatch![1])
    const vbH = Number(vbMatch![2])
    expect(vbH).toBeGreaterThan(260)
    const metaMatch = /<metadata[^>]*>([\s\S]*?)<\/metadata>/.exec(finalSvg)
    const meta = JSON.parse(metaMatch![1]!.replaceAll('&quot;', '"').replaceAll('&amp;', '&')) as {
      strokes: Array<{ points: Array<{ x: number; y: number }> }>
    }
    const maxY = Math.max(...meta.strokes.flatMap(s => s.points.map(p => p.y)))
    expect(maxY).toBeGreaterThan(240)
    expect(maxY).toBeLessThanOrEqual(vbH)
    expect(vbW).toBeGreaterThanOrEqual(720)

    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    const previewImgs = page.getByTestId('markdown-preview').locator('img[src*="/api/workspace-file"]')
    await expect(previewImgs).toHaveCount(2)
    const natDims = await previewImgs.first().evaluate(el => ({
      w: (el as HTMLImageElement).naturalWidth,
      h: (el as HTMLImageElement).naturalHeight,
    }))
    expect(natDims.w).toBe(vbW)
    expect(natDims.h).toBe(vbH)

    await page.setViewportSize({ width: 1600, height: 960 })
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '实时编辑' }).click()
    await page.reload()
    await expect(page.getByTestId('folio-hw-inline-block').first()).toContainText('4 笔')

    // P1-2: Sibling notes `same.md` and `same.markdown` save to distinct overlay files
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('treeitem', { name: 'same.md', exact: true }).click()
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    const ovlA = page.getByTestId('folio-hw-overlay-canvas-edit')
    await expect(ovlA).toHaveAttribute('data-writing', 'true')
    const boxA = await ovlA.boundingBox()
    await page.mouse.move(boxA!.x + 120, boxA!.y + 100)
    await page.mouse.down()
    await page.mouse.move(boxA!.x + 220, boxA!.y + 110, { steps: 5 })
    await page.mouse.up()

    await page.getByRole('treeitem', { name: 'same.markdown', exact: true }).click()
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    const ovlB = page.getByTestId('folio-hw-overlay-canvas-edit')
    await expect(ovlB).toHaveAttribute('data-writing', 'true')
    const boxB = await ovlB.boundingBox()
    await page.mouse.move(boxB!.x + 120, boxB!.y + 140)
    await page.mouse.down()
    await page.mouse.move(boxB!.x + 220, boxB!.y + 150, { steps: 5 })
    await page.mouse.up()

    await expect
      .poll(async () => {
        try {
          const rawA = await server.read('assets/same.md.overlay.ink.json')
          const rawB = await server.read('assets/same.markdown.overlay.ink.json')
          const a = JSON.parse(rawA) as { docPath: string }
          const b = JSON.parse(rawB) as { docPath: string }
          return `${a.docPath}:${countOverlayStrokes(rawA)}|${b.docPath}:${countOverlayStrokes(rawB)}`
        } catch {
          return 'pending'
        }
      })
      .toBe('same.md:1|same.markdown:1')

    expect(problems).toEqual([])
  })

  test('P1-4 Phase 1: hybrid pen+mouse+keyboard input, 5-scenario pixel lock (<=5px), sequential undo/redo, post-reflow eraser, and inline isolation', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1600, height: 960 })
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'physics.md' }).click()
    await page.waitForSelector('.cm-content .katex-html')

    // Enable full-page pen writing ONCE (keep default pen-only hybrid mode!)
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveAttribute('data-writing', 'true')

    // 1. Stylus circles E = mc^2 -> must NOT open LaTeX quick editor popup
    await drawPenEllipseAroundFormula(page, 0, 71)
    await expect(page.getByTestId('latex-quick-editor')).toHaveCount(0)

    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    const rawAfterDraw = await server.read('assets/physics.md.overlay.ink.json')
    const diskDoc = JSON.parse(rawAfterDraw) as { v: number; groups: Array<{ anchor: { kind: string; blockType: string } }> }
    expect(diskDoc.v).toBe(2)
    expect(diskDoc.groups[0]?.anchor.kind).toBe('block')
    expect(diskDoc.groups[0]?.anchor.blockType).toBe('math-block')

    // Measure baseline rendered ink pixels vs KaTeX glyph rect
    const base = await measureFormulaAndInkPixels(page, 'edit')
    expect(base?.inkBox).not.toBeNull()
    const baseDx = base!.inkBox!.cx - base!.formulaBox.cx
    const baseDy = base!.inkBox!.cy - base!.formulaBox.cy

    const assertPixelLock = (m: Awaited<ReturnType<typeof measureFormulaAndInkPixels>>) => {
      expect(m?.inkBox).not.toBeNull()
      const dx = m!.inkBox!.cx - m!.formulaBox.cx
      const dy = m!.inkBox!.cy - m!.formulaBox.cy
      expect(Math.abs(dx - baseDx)).toBeLessThanOrEqual(5)
      expect(Math.abs(dy - baseDy)).toBeLessThanOrEqual(5)
      // Must tightly enclose formula with stable dimensions (no shrinkage/ballooning)
      expect(m!.inkBox!.left).toBeLessThan(m!.formulaBox.left)
      expect(m!.inkBox!.right).toBeGreaterThan(m!.formulaBox.right)
      expect(m!.inkBox!.top).toBeLessThan(m!.formulaBox.top)
      expect(m!.inkBox!.bottom).toBeGreaterThan(m!.formulaBox.bottom)
      expect(Math.abs(m!.inkBox!.w - base!.inkBox!.w)).toBeLessThanOrEqual(6)
      expect(Math.abs(m!.inkBox!.h - base!.inkBox!.h)).toBeLessThanOrEqual(6)
    }

    // 2. Narrow 520x900 wrapped layout -> stays locked within <= 5px
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()
    await page.setViewportSize({ width: 520, height: 900 })
    assertPixelLock(await measureFormulaAndInkPixels(page, 'edit'))

    // Restore 1600x960
    await page.setViewportSize({ width: 1600, height: 960 })
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()

    // 3. Edit -> Preview (frontmatter open) -> stays locked within <= 5px
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    await page.waitForSelector('[data-testid="markdown-preview"] .katex-html')
    assertPixelLock(await measureFormulaAndInkPixels(page, 'preview'))

    // 4. Collapse YAML frontmatter with native mouse click (NO need to exit pen writing!) -> stays locked
    await page.locator('[data-testid="markdown-preview"] button').first().click()
    assertPixelLock(await measureFormulaAndInkPixels(page, 'preview'))

    // Pure reflow & view switches must NOT rewrite the overlay file on disk
    expect(await server.read('assets/physics.md.overlay.ink.json')).toBe(rawAfterDraw)

    // 5. Return to Edit: WITHOUT exiting pen writing, click & type with mouse + keyboard above the formula!
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '实时编辑' }).click()
    await page.waitForSelector('.cm-content .katex-html')

    const headingLine = page.locator('.cm-line', { hasText: '质能方程推导' }).first()
    const hb = await headingLine.boundingBox()
    expect(hb).not.toBeNull()
    // Mouse clicks natively inside editor while pen writing is ON
    await page.mouse.click(hb!.x + hb!.width - 10, hb!.y + hb!.height / 2)
    await page.keyboard.type('补充')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('第一段实时键盘补写。')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('第二段实时键盘补写。')
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
    await page.keyboard.type('第三段实时键盘补写。')

    // Formula pushed down live -> circle follows within <= 5px!
    const afterLiveTyping = await measureFormulaAndInkPixels(page, 'edit')
    expect(afterLiveTyping!.formulaBox.cy).toBeGreaterThan(base!.formulaBox.cy + 60)
    assertPixelLock(afterLiveTyping)

    // Sequential hybrid Undo/Redo test: right after typing, Ctrl+Z undoes TEXT (not ink!)
    await page.keyboard.press('Control+z')
    await expect(page.locator('.cm-content')).not.toContainText('第三段实时键盘补写。')
    // Circle ink is still 1 stroke (untouched by text undo!)
    const afterTextUndo = await measureFormulaAndInkPixels(page, 'edit')
    expect(afterTextUndo?.inkBox).not.toBeNull()

    // Draw a 2nd pen stroke (arrow) -> now Ctrl+Z undoes ONLY the arrow (ink), NOT text!
    const fbNow = afterTextUndo!.formulaBox
    await dispatchPenStroke(
      page,
      [
        { x: fbNow.right + 45, y: fbNow.cy },
        { x: fbNow.right + 120, y: fbNow.cy },
      ],
      72,
    )
    await expect
      .poll(async () => countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json')))
      .toBe(2)

    await page.keyboard.press('Control+z')
    await expect
      .poll(async () => countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json')))
      .toBe(1)
    // Text typed earlier is still intact
    await expect(page.locator('.cm-content')).toContainText('第一段实时键盘补写。')

    // Save note, reload page -> circle still locked onto moved formula!
    await page.keyboard.press('Control+s')
    await page.waitForTimeout(300)
    await page.reload()
    await page.waitForSelector('.cm-content .katex-html')
    assertPixelLock(await measureFormulaAndInkPixels(page, 'edit'))

    // 6. Post-reflow eraser hits the circle at its NEW moved screen position and erases it!
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await page.getByTestId('folio-hw-tool-eraser').click()
    const beforeErase = await measureFormulaAndInkPixels(page, 'edit')
    expect(beforeErase?.inkBox).not.toBeNull()
    const eb = beforeErase!.inkBox!
    await dispatchPenStroke(
      page,
      [
        { x: eb.left - 4, y: eb.cy },
        { x: eb.left + 12, y: eb.cy },
        { x: eb.right + 4, y: eb.cy },
      ],
      73,
    )
    await page.waitForTimeout(350)
    const afterErase = await measureFormulaAndInkPixels(page, 'edit')
    expect(afterErase?.pixels ?? 0).toBe(0)

    // 7. Inline block + full-page overlay single-consumption: pen stroke on inline block must NOT add overlay stroke
    await page.getByTestId('folio-hw-tool-pen').click()
    await page.getByRole('treeitem', { name: 'dup.md' }).click()
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveAttribute('data-writing', 'true')
    const inlineCanvas = page.getByTestId('folio-hw-inline-block').first().getByTestId('folio-hw-inline-canvas')
    await inlineCanvas.scrollIntoViewIfNeeded()
    const icb = await inlineCanvas.boundingBox()
    expect(icb).not.toBeNull()
    await dispatchPenStroke(
      page,
      [
        { x: icb!.x + 40, y: icb!.y + 50 },
        { x: icb!.x + 140, y: icb!.y + 60 },
      ],
      74,
    )
    await expect(page.getByTestId('folio-hw-inline-block').first()).toContainText('1 笔')
    // Overlay for dup.md must have 0 strokes (no double consumption!)
    await page.waitForTimeout(350)
    const dupOverlayExists = await readdir(join(server.dir, 'assets')).then(files =>
      files.includes('dup.md.overlay.ink.json'),
    )
    expect(dupOverlayExists).toBe(false)

    expect(problems).toEqual([])
  })

  test('P1-4 Phase 1: margin grouping + narrow-screen peek, duplicate formula deletion + Undo re-attach, and long-doc off-screen virtualization', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1600, height: 960 })
    await enableHandwritingPlugin(page)

    // 1. Margin multi-stroke handwriting + delayed superscript -> 1 margin group + narrow-screen horizontal peek
    await page.getByRole('treeitem', { name: 'physics.md' }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveAttribute('data-writing', 'true')

    const fBox = await page.evaluate(() => {
      const kh = document.querySelector('.cm-content .katex-html')!
      const r = document.createRange()
      r.selectNodeContents(kh)
      const b = r.getBoundingClientRect()
      return { right: b.right, cy: b.top + b.height / 2 }
    })
    // Write 2 strokes in right margin beside E = mc^2, pause, then add superscript nearby
    await dispatchPenStroke(
      page,
      [
        { x: fBox.right + 190, y: fBox.cy - 6 },
        { x: fBox.right + 225, y: fBox.cy + 6 },
      ],
      81,
    )
    await page.waitForTimeout(250)
    await dispatchPenStroke(
      page,
      [
        { x: fBox.right + 235, y: fBox.cy - 14 },
        { x: fBox.right + 250, y: fBox.cy - 8 },
      ],
      82,
    )
    await expect
      .poll(async () => {
        try {
          const parsed = JSON.parse(await server.read('assets/physics.md.overlay.ink.json')) as {
            groups: Array<{ anchor: { kind: string }; strokes: unknown[] }>
          }
          return `${parsed.groups.length}:${parsed.groups[0]?.anchor.kind}:${parsed.groups[0]?.strokes.length}`
        } catch {
          return 'pending'
        }
      })
      .toBe('1:margin:2')

    // Narrow to 520x900 -> margin ink extends past viewport -> discoverable peek button appears & pans to show ink!
    await page.getByRole('button', { name: '收起侧栏' }).click()
    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()
    await page.setViewportSize({ width: 520, height: 900 })
    const peekBtn = page.getByTestId('folio-hw-margin-peek')
    await expect(peekBtn).toBeVisible()
    await peekBtn.click()
    await expect(peekBtn).toHaveAttribute('data-panned', 'true')
    const pannedCheck = await measureFormulaAndInkPixels(page, 'edit')
    expect(pannedCheck?.pixels ?? 0).toBeGreaterThan(20)
    await peekBtn.click()
    await expect(peekBtn).toHaveAttribute('data-panned', 'false')

    // Restore 1600x960
    await page.setViewportSize({ width: 1600, height: 960 })
    await page.getByRole('button', { name: '展开侧栏' }).click()
    await page.getByRole('button', { name: '显示或隐藏 Agent 面板' }).click()

    // 2. Duplicate identical formulas: delete target #1 -> alert shown (does NOT steal #2!) -> Undo re-attaches!
    await page.getByRole('treeitem', { name: 'dup-math.md' }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 83)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/dup-math.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    // Delete the 1st formula line using keyboard editing (mouse clicks line directly above, selects & deletes formula)
    const afterFirstLine = page.locator('.cm-line', { hasText: '第一处公式前文上下文' }).first()
    const lb = await afterFirstLine.boundingBox()
    await page.mouse.click(lb!.x + lb!.width - 4, lb!.y + lb!.height / 2)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Backspace')

    // Orphan alert MUST appear (proving it did NOT silently steal formula #2!)
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    // Undo in editor -> restores formula #1 -> click trailing line so selection toolbar dismisses and KaTeX renders both formulas!
    await page.keyboard.press('Control+z')
    await page.locator('.cm-line', { hasText: '结尾说明' }).first().click()
    await expect(page.locator('.cm-content .katex-html')).toHaveCount(2)
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeHidden()
    const reattached = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(reattached?.inkBox).not.toBeNull()
    expect(Math.abs(reattached!.inkBox!.cx - reattached!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(reattached!.inkBox!.cy - reattached!.formulaBox.cy)).toBeLessThanOrEqual(5)

    // 3. Long document off-screen virtualization: scroll formula out of viewport -> NO false orphan alert, no disk rewrite!
    await page.getByRole('treeitem', { name: 'long-anchor.md' }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 84)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/long-anchor.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)
    const rawLong = await server.read('assets/long-anchor.md.overlay.ink.json')

    // Scroll to very bottom so formula leaves CodeMirror viewport
    await page.locator('.cm-scroller').evaluate(el => {
      el.scrollTop = el.scrollHeight
    })
    await page.waitForTimeout(250)
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeHidden()

    // Scroll back to top -> circle still accurately locked on formula, disk file untouched!
    await page.locator('.cm-scroller').evaluate(el => {
      el.scrollTop = 0
    })
    await page.waitForSelector('.cm-content .katex-html')
    const afterReturn = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterReturn?.inkBox).not.toBeNull()
    expect(Math.abs(afterReturn!.inkBox!.cx - afterReturn!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(afterReturn!.inkBox!.cy - afterReturn!.formulaBox.cy)).toBeLessThanOrEqual(5)
    expect(await server.read('assets/long-anchor.md.overlay.ink.json')).toBe(rawLong)

    expect(problems).toEqual([])
  })

  test('P1-4 acceptance regressions: duplicate delete + save/reload/reopen stays orphaned; insert identical before target + save/reload/reopen stays on original', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1600, height: 960 })
    await enableHandwritingPlugin(page)

    // 1. Bug 1: Delete circled formula #1 (no extra strokes) -> Ctrl+S -> reload -> close tab & reopen -> MUST stay orphaned, NEVER steal formula #2
    await page.getByRole('treeitem', { name: 'dup-math.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 91)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/dup-math.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    const beforeLine = page.locator('.cm-line', { hasText: '第一处公式前文上下文' }).first()
    const b1 = await beforeLine.boundingBox()
    await page.mouse.click(b1!.x + b1!.width - 4, b1!.y + b1!.height / 2)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Backspace')
    await page.locator('.cm-line', { hasText: '结尾说明' }).first().click()
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()

    // Save Markdown (without drawing any more strokes) & reload!
    await page.keyboard.press('Control+s')
    await expect
      .poll(async () => {
        const raw = await server.read('assets/dup-math.md.overlay.ink.json')
        const parsed = JSON.parse(raw) as { groups?: Array<{ anchor?: { orphaned?: boolean } }> }
        return parsed.groups?.[0]?.anchor?.orphaned === true
      })
      .toBe(true)

    await page.reload()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    const afterDeleteReload = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterDeleteReload?.inkBox).not.toBeNull()
    // Ink MUST NOT jump onto remaining formula #2!
    expect(Math.abs(afterDeleteReload!.inkBox!.cy - afterDeleteReload!.formulaBox.cy)).toBeGreaterThan(35)

    // Close tab and reopen from file tree -> MUST STILL stay orphaned!
    await page.getByRole('button', { name: '关闭 dup-math.md' }).click()
    await page.getByRole('treeitem', { name: 'dup-math.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    const afterCloseReopen = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterCloseReopen?.inkBox).not.toBeNull()
    expect(Math.abs(afterCloseReopen!.inkBox!.cy - afterCloseReopen!.formulaBox.cy)).toBeGreaterThan(35)

    // 2. Bug 2: Insert identical `$$E = mc^2$$` right before circled formula #1 (no extra strokes) -> Ctrl+S -> reload -> close tab & reopen -> MUST stay on original #1 (index 1), NOT new #0!
    await page.getByRole('treeitem', { name: 'dup-math-2.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 92)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/dup-math-2.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    const beforeLine2 = page.locator('.cm-line', { hasText: '第一处公式前文上下文' }).first()
    const b2 = await beforeLine2.boundingBox()
    await page.mouse.click(b2!.x + b2!.width - 4, b2!.y + b2!.height / 2)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Home')
    await page.keyboard.insertText('\n$$E = mc^2$$\n')
    await page.locator('.cm-line', { hasText: '结尾说明' }).first().click()
    await expect(page.locator('.cm-content .katex-html')).toHaveCount(3)

    const liveThird = await measureFormulaAndInkPixels(page, 'edit', 1)
    expect(liveThird?.inkBox).not.toBeNull()
    expect(Math.abs(liveThird!.inkBox!.cx - liveThird!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(liveThird!.inkBox!.cy - liveThird!.formulaBox.cy)).toBeLessThanOrEqual(5)

    // Save Markdown (without drawing any more strokes) & reload!
    await page.keyboard.press('Control+s')
    await page.waitForTimeout(500)
    await page.reload()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.locator('.cm-content .katex-html')).toHaveCount(3)
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeHidden()

    const reloadNew0 = await measureFormulaAndInkPixels(page, 'edit', 0)
    const reloadOrig1 = await measureFormulaAndInkPixels(page, 'edit', 1)
    expect(reloadOrig1?.inkBox).not.toBeNull()
    // Locked onto ORIGINAL formula (index 1), NOT newly inserted formula (index 0)!
    expect(Math.abs(reloadOrig1!.inkBox!.cx - reloadOrig1!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(reloadOrig1!.inkBox!.cy - reloadOrig1!.formulaBox.cy)).toBeLessThanOrEqual(5)
    expect(Math.abs(reloadNew0!.inkBox!.cy - reloadNew0!.formulaBox.cy)).toBeGreaterThan(40)

    // Close tab & reopen from file tree -> STILL locked onto original formula (index 1)!
    await page.getByRole('button', { name: '关闭 dup-math-2.md' }).click()
    await page.getByRole('treeitem', { name: 'dup-math-2.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.locator('.cm-content .katex-html')).toHaveCount(3)
    const reopenOrig1 = await measureFormulaAndInkPixels(page, 'edit', 1)
    expect(reopenOrig1?.inkBox).not.toBeNull()
    expect(Math.abs(reopenOrig1!.inkBox!.cx - reopenOrig1!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(reopenOrig1!.inkBox!.cy - reopenOrig1!.formulaBox.cy)).toBeLessThanOrEqual(5)

    expect(problems).toEqual([])
  })

  test('P1-4 same-template regressions: delete without save stays orphaned & Ctrl+Z re-attaches; delete + save + reload/close-reopen stays orphaned', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1600, height: 960 })
    await enableHandwritingPlugin(page)

    // 1. Delete Formula #1 under `# 例题一` WITHOUT saving -> MUST immediately stay orphaned (NOT jump to `# 例题二`!) -> Ctrl+Z MUST re-attach to `# 例题一`!
    await page.getByRole('treeitem', { name: 'template-undo.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 95)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/template-undo.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    const intro1 = page.locator('.cm-line', { hasText: TEMPLATE_INTRO }).first()
    const ib1 = await intro1.boundingBox()
    await page.mouse.click(ib1!.x + ib1!.width - 6, ib1!.y + ib1!.height / 2)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Backspace')

    // Before any save: orphan alert MUST appear AND circle MUST NOT jump onto Formula #2 (index 0 after deletion)!
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    const beforeSave = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(beforeSave?.inkBox).not.toBeNull()
    expect(Math.abs(beforeSave!.inkBox!.cy - beforeSave!.formulaBox.cy)).toBeGreaterThan(100)
    expect(await server.read('template-undo.md')).toBe(SAME_TEMPLATE_NOTE)

    // Immediate Ctrl+Z -> restores Formula #1 -> alert hides & circle re-attaches within <= 5px of Formula #1!
    await page.keyboard.press('Control+z')
    await page.locator('.cm-line', { hasText: '结尾说明' }).first().click()
    await expect(page.locator('.cm-content .katex-html')).toHaveCount(2)
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeHidden()
    const afterUndo = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterUndo?.inkBox).not.toBeNull()
    expect(Math.abs(afterUndo!.inkBox!.cx - afterUndo!.formulaBox.cx)).toBeLessThanOrEqual(5)
    expect(Math.abs(afterUndo!.inkBox!.cy - afterUndo!.formulaBox.cy)).toBeLessThanOrEqual(5)

    // 2. Delete Formula #1 under `# 例题一` -> Ctrl+S -> reload -> close tab & reopen -> MUST persist `orphaned: true` + `orphanMeta` and NEVER steal `# 例题二`!
    await page.getByRole('treeitem', { name: 'template-save.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await drawPenEllipseAroundFormula(page, 0, 96)
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/template-save.md.overlay.ink.json'))
        } catch {
          return -1
        }
      })
      .toBe(1)

    const intro2 = page.locator('.cm-line', { hasText: TEMPLATE_INTRO }).first()
    const ib2 = await intro2.boundingBox()
    await page.mouse.click(ib2!.x + ib2!.width - 6, ib2!.y + ib2!.height / 2)
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Home')
    await page.keyboard.press('Shift+End')
    await page.keyboard.press('Backspace')
    await page.locator('.cm-line', { hasText: '结尾说明' }).first().click()
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()

    await page.keyboard.press('Control+s')
    await expect
      .poll(async () => {
        const raw = await server.read('assets/template-save.md.overlay.ink.json')
        const parsed = JSON.parse(raw) as {
          groups?: Array<{
            anchor?: {
              orphaned?: boolean
              orphanMeta?: { remainingCount?: number; excludedRanges?: unknown[] }
              source?: { headingPath?: string[] }
            }
          }>
        }
        const a = parsed.groups?.[0]?.anchor
        return (
          a?.orphaned === true
          && a?.orphanMeta?.remainingCount === 1
          && (a?.orphanMeta?.excludedRanges?.length ?? 0) === 1
          && a?.source?.headingPath?.[0] === '# 例题一'
        )
      })
      .toBe(true)

    await page.reload()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    const afterReload = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterReload?.inkBox).not.toBeNull()
    expect(Math.abs(afterReload!.inkBox!.cy - afterReload!.formulaBox.cy)).toBeGreaterThan(100)

    await page.getByRole('button', { name: '关闭 template-save.md' }).click()
    await page.getByRole('treeitem', { name: 'template-save.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await expect(page.getByTestId('folio-hw-anchor-alert')).toBeVisible()
    const afterCloseReopen = await measureFormulaAndInkPixels(page, 'edit', 0)
    expect(afterCloseReopen?.inkBox).not.toBeNull()
    expect(Math.abs(afterCloseReopen!.inkBox!.cy - afterCloseReopen!.formulaBox.cy)).toBeGreaterThan(100)

    expect(problems).toEqual([])
  })

  test('pen hovering and writing directly over body text activates non-editable canvas shield, suppresses I-beam cursor, never swallows strokes on pointercancel/selection, and hands back to mouse seamlessly', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 })
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'physics.md', exact: true }).click()
    await page.waitForSelector('.cm-content .katex-html')
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    const canvas = page.getByTestId('folio-hw-overlay-canvas-edit')
    await expect(canvas).toHaveAttribute('data-writing', 'true')

    const textLine = page.locator('.cm-line', { hasText: '这是一段用于测试正文换行的合成介绍文字' }).first()
    const tb = await textLine.boundingBox()
    expect(tb).not.toBeNull()

    // 1. Before pen approaches: mouse natively selects body text and sees normal `pointer-events: none` canvas
    await expect(canvas).not.toHaveAttribute('data-shield', 'true')
    await page.mouse.move(tb!.x + 12, tb!.y + 10)
    await page.mouse.down()
    await page.mouse.move(tb!.x + 140, tb!.y + 10, { steps: 8 })
    await page.mouse.up()
    const selectedBeforePen = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selectedBeforePen.length).toBeGreaterThan(2)

    // Even before pen hover, `.cm-content` already has `touch-action: none` while writing mode is ON (protects non-hover styluses)
    const contentTouchAction = await page.locator('.cm-content').evaluate(el => getComputedStyle(el).touchAction)
    expect(contentTouchAction).toBe('none')

    // 2. Pen tip hovers over the selected body text -> canvas shield activates IMMEDIATELY, cursor is `crosshair` (NOT `text` I-beam!), hit-test lands on `<canvas>` (non-editable!)
    const hoverX = tb!.x + 60
    const hoverY = tb!.y + 10
    await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)
      if (!target) throw new Error('no hover target')
      target.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          cancelable: true,
          pointerId: 101,
          pointerType: 'pen',
          isPrimary: true,
          buttons: 0,
          clientX: x,
          clientY: y,
        }),
      )
      target.dispatchEvent(
        new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 101,
          pointerType: 'pen',
          isPrimary: true,
          buttons: 0,
          clientX: x,
          clientY: y,
        }),
      )
    }, { x: hoverX, y: hoverY })

    await expect(canvas).toHaveAttribute('data-shield', 'true')
    const hitDuringPenHover = await page.evaluate(({ x, y }) => {
      const el = document.elementFromPoint(x, y)
      return {
        tag: el?.tagName ?? '',
        testId: el?.getAttribute('data-testid') ?? '',
        cursor: el ? getComputedStyle(el).cursor : '',
        touchAction: el ? getComputedStyle(el).touchAction : '',
      }
    }, { x: hoverX, y: hoverY })
    expect(hitDuringPenHover.tag).toBe('CANVAS')
    expect(hitDuringPenHover.testId).toBe('folio-hw-overlay-canvas-edit')
    expect(hitDuringPenHover.cursor).toBe('crosshair')
    expect(hitDuringPenHover.touchAction).toBe('none')

    // 3. Write directly over the selected body text (stroke #1) -> commits cleanly AND preserves existing text selection!
    await dispatchPenStroke(
      page,
      [
        { x: tb!.x + 20, y: tb!.y + 12 },
        { x: tb!.x + 80, y: tb!.y + 12 },
        { x: tb!.x + 160, y: tb!.y + 12 },
      ],
      101,
    )
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json'))
        } catch {
          return 0
        }
      })
      .toBe(1)
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe(selectedBeforePen)
    // Shield stays ON between consecutive hovering strokes (no flicker back to I-beam!)
    await expect(canvas).toHaveAttribute('data-shield', 'true')

    // 4. Even if OS fires `pointercancel` mid-stroke on body text after real pen movement -> commits stroke #2 instead of swallowing!
    await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)
      if (!target) throw new Error('no target')
      const mk = (type: string, px: number, py: number, buttons: number, pressure: number) =>
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          pointerId: 102,
          pointerType: 'pen',
          isPrimary: true,
          button: type === 'pointerdown' ? 0 : -1,
          buttons,
          pressure,
          clientX: px,
          clientY: py,
        })
      target.dispatchEvent(mk('pointerdown', x, y, 1, 0.55))
      target.dispatchEvent(mk('pointermove', x + 45, y + 6, 1, 0.6))
      target.dispatchEvent(mk('pointermove', x + 95, y + 8, 1, 0.6))
      window.dispatchEvent(mk('pointercancel', x + 95, y + 8, 0, 0))
    }, { x: tb!.x + 30, y: tb!.y + 24 })

    await expect
      .poll(async () => countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json')))
      .toBe(2)

    // 5. Moving mouse immediately drops the shield so mouse cursor & selection work natively again
    await page.mouse.move(tb!.x + 200, tb!.y + 10)
    await expect(canvas).not.toHaveAttribute('data-shield', 'true')
    await page.mouse.move(tb!.x + 12, tb!.y + 10)
    await page.mouse.down()
    await page.mouse.move(tb!.x + 90, tb!.y + 10, { steps: 6 })
    await page.mouse.up()
    expect((await page.evaluate(() => window.getSelection()?.toString() ?? '')).length).toBeGreaterThan(1)

    // 6. Switch to `全输入` (`all`) mode -> hovering body text shows `crosshair` (NO I-beam) and dragging mouse over body text draws stroke #3 without altering text selection!
    await page.getByTestId('folio-hw-input-mode').click()
    const allModeCursor = await page.locator('.cm-line', { hasText: '这是一段用于测试正文换行的合成介绍文字' }).first().evaluate(el => ({
      cursor: getComputedStyle(el).cursor,
      userSelect: getComputedStyle(el).userSelect,
    }))
    expect(allModeCursor.cursor).toBe('crosshair')
    expect(allModeCursor.userSelect).toBe('none')

    await page.mouse.move(tb!.x + 25, tb!.y + 14)
    await page.mouse.down()
    await page.mouse.move(tb!.x + 145, tb!.y + 18, { steps: 8 })
    await page.mouse.up()
    await expect
      .poll(async () => countOverlayStrokes(await server.read('assets/physics.md.overlay.ink.json')))
      .toBe(3)

    expect(problems).toEqual([])
  })

  test('realistic finger touch drags smoothly in Edit and Preview handwriting modes (including after pen hover and two-finger in all-input mode) while still rejecting oversized palms', async ({
    app: page,
    problems,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'long.md', exact: true }).click()
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    const editCanvas = page.getByTestId('folio-hw-overlay-canvas-edit')
    await expect(editCanvas).toHaveAttribute('data-writing', 'true')

    const cdp = await page.context().newCDPSession(page)
    const touchDrag = async (
      startX: number,
      startY: number,
      endY: number,
      opts: { radius: number; fingers?: number },
    ) => {
      const fingers = opts.fingers ?? 1
      const mkPts = (y: number) =>
        Array.from({ length: fingers }, (_, i) => ({
          x: Math.round(startX + i * 44),
          y: Math.round(y),
          radiusX: opts.radius,
          radiusY: opts.radius,
          id: i + 1,
        }))
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: mkPts(startY) })
      const steps = 10
      for (let i = 1; i <= steps; i++) {
        const y = startY + ((endY - startY) * i) / steps
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: mkPts(y) })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(60)
    }

    const editBox = await page.locator('.cm-scroller').boundingBox()
    expect(editBox).not.toBeNull()
    const cx = editBox!.x + editBox!.width * 0.45
    const cy = editBox!.y + editBox!.height * 0.65

    // 1. Edit mode (pen-only): realistic fingertip (radius=22 -> width=44px) scrolls cleanly without selecting text
    const editStart = await page.locator('.cm-scroller').evaluate(el => {
      el.scrollTop = 0
      return el.scrollTop
    })
    await touchDrag(cx, cy, cy - 260, { radius: 22 })
    const editAfter = await page.locator('.cm-scroller').evaluate(el => el.scrollTop)
    expect(editAfter).toBeGreaterThan(editStart + 180)
    expect(await page.evaluate(() => window.getSelection()?.toString() ?? '')).toBe('')

    // 2. Oversized palm (radius=48 -> width=96px) is rejected and does not scroll
    await page.locator('.cm-scroller').evaluate(el => {
      el.scrollTop = 0
    })
    await touchDrag(cx, cy, cy - 260, { radius: 48 })
    expect(await page.locator('.cm-scroller').evaluate(el => el.scrollTop)).toBe(0)

    // 3. Even immediately after pen hover activates the canvas shield, a realistic finger touch drops the shield and scrolls
    await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y)
      if (!target) throw new Error('no hover target')
      target.dispatchEvent(
        new PointerEvent('pointerover', {
          bubbles: true,
          cancelable: true,
          pointerId: 301,
          pointerType: 'pen',
          isPrimary: true,
          buttons: 0,
          clientX: x,
          clientY: y,
        }),
      )
    }, { x: cx, y: cy })
    await expect(editCanvas).toHaveAttribute('data-shield', 'true')
    await touchDrag(cx, cy, cy - 260, { radius: 22 })
    expect(await page.locator('.cm-scroller').evaluate(el => el.scrollTop)).toBeGreaterThan(180)
    await expect(editCanvas).not.toHaveAttribute('data-shield', 'true')

    // 4. Preview mode (pen-only): single-finger realistic touch drags smoothly
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    const preview = page.getByTestId('markdown-preview')
    await expect(preview).toBeVisible()
    await expect(page.getByTestId('folio-hw-overlay-canvas-preview')).toHaveAttribute('data-writing', 'true')
    const pBox = await preview.boundingBox()
    expect(pBox).not.toBeNull()
    const px = pBox!.x + pBox!.width * 0.45
    const py = pBox!.y + pBox!.height * 0.65

    await preview.evaluate(el => {
      el.scrollTop = 0
    })
    await touchDrag(px, py, py - 260, { radius: 22 })
    expect(await preview.evaluate(el => el.scrollTop)).toBeGreaterThan(180)

    // 5. All-input mode: two-finger realistic touch drags cleanly without drawing
    await page.getByTestId('folio-hw-input-mode').click()
    await preview.evaluate(el => {
      el.scrollTop = 0
    })
    await touchDrag(px, py, py - 260, { radius: 22, fingers: 2 })
    expect(await preview.evaluate(el => el.scrollTop)).toBeGreaterThan(180)
    await expect(page.getByTestId('folio-hw-undo')).toBeDisabled()

    await cdp.detach()
    expect(problems).toEqual([])
  })

  test('OneNote-style vertical freeform handwriting extends seamlessly past short body text on pull/scroll and preserves deep ink across exit, reload, and Preview', async ({
    app: page,
    server,
    problems,
  }) => {
    await page.setViewportSize({ width: 1280, height: 720 })
    await enableHandwritingPlugin(page)

    await page.getByRole('treeitem', { name: 'short-free.md', exact: true }).click()
    const scroller = page.locator('.cm-scroller')
    await expect(scroller).toBeVisible()

    // 1. Before entering handwriting mode, the 2-line note does not scroll past the viewport
    const naturalDims = await scroller.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }))
    expect(naturalDims.sh).toBeLessThanOrEqual(naturalDims.ch + 4)

    // 2. Enable handwriting mode -> does NOT prematurely expand or add extra bottom scrollable space
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveAttribute('data-writing', 'true')
    await page.waitForTimeout(150)
    const afterEnableDims = await scroller.evaluate(el => ({ sh: el.scrollHeight, ch: el.clientHeight }))
    expect(afterEnableDims.sh).toBeLessThanOrEqual(afterEnableDims.ch + 4)

    // 3. Pull downward repeatedly with realistic finger touch (4 drags) -> canvas extends on demand past body text!
    const cdp = await page.context().newCDPSession(page)
    const box = await scroller.boundingBox()
    expect(box).not.toBeNull()
    const cx = Math.round(box!.x + box!.width * 0.5)
    const startY = Math.round(box!.y + box!.height * 0.78)
    const endY = Math.round(box!.y + box!.height * 0.14)

    for (let drag = 0; drag < 4; drag++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x: cx, y: startY, radiusX: 22, radiusY: 22, id: 1 }],
      })
      for (let step = 1; step <= 8; step++) {
        const y = Math.round(startY + ((endY - startY) * step) / 8)
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: cx, y, radiusX: 22, radiusY: 22, id: 1 }],
        })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await page.waitForTimeout(80)
    }

    const deepScroll = await scroller.evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }))
    expect(deepScroll.top).toBeGreaterThan(1200)

    // One more touch pull-up at the bottom keeps extending infinitely on demand
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: cx, y: startY, radiusX: 22, radiusY: 22, id: 1 }],
    })
    for (let step = 1; step <= 8; step++) {
      const y = Math.round(startY + ((endY - startY) * step) / 8)
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: cx, y, radiusX: 22, radiusY: 22, id: 1 }],
      })
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await page.waitForTimeout(80)
    const deeperScroll = await scroller.evaluate(el => ({ top: el.scrollTop, sh: el.scrollHeight, ch: el.clientHeight }))
    expect(deeperScroll.top).toBeGreaterThan(deepScroll.top + 200)

    // 4. Write a freeform stroke deep below the 2-line body text
    await dispatchPenStroke(
      page,
      [
        { x: box!.x + 180, y: box!.y + 200 },
        { x: box!.x + 320, y: box!.y + 230 },
        { x: box!.x + 460, y: box!.y + 205 },
      ],
      401,
    )
    await expect
      .poll(async () => {
        try {
          return countOverlayStrokes(await server.read('assets/short-free.md.overlay.ink.json'))
        } catch {
          return 0
        }
      })
      .toBe(1)

    const savedDoc = JSON.parse(await server.read('assets/short-free.md.overlay.ink.json')) as {
      groups: Array<{ anchor: { kind: string }; strokes: Array<{ points: Array<{ y: number }> }> }>
    }
    expect(savedDoc.groups[0]?.anchor.kind).toBe('page')
    expect(savedDoc.groups[0]?.strokes[0]?.points[0]?.y).toBeGreaterThan(1400)

    // 5. Exit writing mode -> excess empty tail collapses, yet deep freeform ink stays fully scrollable (never clipped!)
    const heightWhileWriting = await scroller.evaluate(el => el.scrollHeight)
    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-edit')).toHaveAttribute('data-writing', 'false')
    await expect
      .poll(() => scroller.evaluate(el => el.scrollHeight))
      .toBeLessThan(heightWhileWriting - 150)
    const heightAfterExit = await scroller.evaluate(el => el.scrollHeight)
    expect(heightAfterExit).toBeGreaterThan(deeperScroll.top + 220)

    // 6. Switch to Preview mode -> deep freeform ink is ALSO scrollable, enabling writing mode does NOT pre-expand,
    //    and wheel overscrolling at the bottom extends Preview on demand WITHOUT overflowing clientHeight!
    await page.getByTestId('doc-more-btn').click()
    await page.getByRole('menuitem', { name: '阅读预览' }).click()
    const preview = page.getByTestId('markdown-preview')
    await expect(preview).toBeVisible()
    await expect
      .poll(() => preview.evaluate(el => el.scrollHeight))
      .toBeGreaterThan(deeperScroll.top + 220)

    const previewBoundsViewOnly = await preview.evaluate(el => ({
      clientH: el.clientHeight,
      scrollH: el.scrollHeight,
      bottom: Math.round(el.getBoundingClientRect().bottom),
      parentH: Math.round(el.parentElement?.getBoundingClientRect().height ?? 0),
    }))
    expect(previewBoundsViewOnly.clientH).toBeLessThanOrEqual(previewBoundsViewOnly.parentH + 1)
    expect(previewBoundsViewOnly.bottom).toBeLessThanOrEqual(721)

    await page.getByTestId('plugin-action-folio.handwriting-toggle-overlay').click()
    await expect(page.getByTestId('folio-hw-overlay-canvas-preview')).toHaveAttribute('data-writing', 'true')
    await page.waitForTimeout(150)
    // Enabling writing mode keeps Preview height identical (no sudden scrollbar shrink)
    const previewAfterEnable = await preview.evaluate(el => el.scrollHeight)
    expect(Math.abs(previewAfterEnable - previewBoundsViewOnly.scrollH)).toBeLessThanOrEqual(4)

    // Scroll to the bottom, pause briefly to distinguish deliberate overscroll, then wheel downward -> expands on demand!
    const previewBox = await preview.boundingBox()
    expect(previewBox).not.toBeNull()
    await preview.evaluate(el => {
      el.scrollTop = el.scrollHeight - el.clientHeight
    })
    await page.waitForTimeout(300)
    await page.mouse.move(previewBox!.x + previewBox!.width * 0.5, previewBox!.y + previewBox!.height * 0.5)
    await page.mouse.wheel(0, 260)
    await expect
      .poll(() => preview.evaluate(el => el.scrollHeight))
      .toBeGreaterThan(previewBoundsViewOnly.scrollH + 200)

    const previewBoundsWriting = await preview.evaluate(el => ({
      clientH: el.clientHeight,
      scrollH: el.scrollHeight,
      scrollTop: el.scrollTop,
      bottom: Math.round(el.getBoundingClientRect().bottom),
      parentH: Math.round(el.parentElement?.getBoundingClientRect().height ?? 0),
    }))
    expect(previewBoundsWriting.clientH).toBeLessThanOrEqual(previewBoundsWriting.parentH + 1)
    expect(previewBoundsWriting.bottom).toBeLessThanOrEqual(721)
    expect(previewBoundsWriting.scrollTop).toBeGreaterThan(previewBoundsViewOnly.scrollH - previewBoundsViewOnly.clientH + 50)
    expect(previewBoundsWriting.scrollH).toBeLessThan(10000)

    // 7. Reload app -> reopened short note still retains scrollable height for its deep freeform ink with aligned scrollbar
    await page.reload()
    await page.getByRole('treeitem', { name: 'short-free.md', exact: true }).click()
    await expect(preview).toBeVisible()
    await expect
      .poll(() => preview.evaluate(el => el.scrollHeight))
      .toBeGreaterThan(deeperScroll.top + 220)
    const previewBoundsReloaded = await preview.evaluate(el => ({
      clientH: el.clientHeight,
      bottom: Math.round(el.getBoundingClientRect().bottom),
      parentH: Math.round(el.parentElement?.getBoundingClientRect().height ?? 0),
    }))
    expect(previewBoundsReloaded.clientH).toBeLessThanOrEqual(previewBoundsReloaded.parentH + 1)
    expect(previewBoundsReloaded.bottom).toBeLessThanOrEqual(721)

    await cdp.detach()
    expect(problems).toEqual([])
  })
})
