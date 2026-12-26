/**
 * Right-side compact vertical floating dock for Folio Handwriting plugin.
 *
 * - Pure DOM + SVG `createElementNS` (zero `innerHTML`, zero inline `style` attributes — 100% CSP-safe).
 * - Controls shared tool state (pen / highlighter / eraser, 5 theme-adaptive colors, 3 sizes,
 *   strict pen-only palm rejection toggle) and target-specific actions (undo / redo / visibility / clear / done).
 */

import { INK_COLORS, INK_SIZES } from './ink-engine.mjs'

const SVG_NS = 'http://www.w3.org/2000/svg'

const ICONS = {
  pen: ['M12 19l7-7 3 3-7 7-3-3z', 'M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z', 'M2 2l7.586 7.586'],
  highlighter: ['M9 11l-6 6v3h9l3-3', 'M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4'],
  eraser: ['M20 20H7L3 16c-.8-.8-.8-2 0-2.8l10-10c.8-.8 2-.8 2.8 0l5.2 5.2c.8.8.8 2 0 2.8L13 19'],
  stylus: ['M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z', 'M15 5l4 4'],
  hand: ['M18 11V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2', 'M14 10V4a2 2 0 0 0-2-2 2 2 0 0 0-2 2v2', 'M10 10.5V6a2 2 0 0 0-2-2 2 2 0 0 0-2 2v8', 'M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15'],
  undo: ['M3 7v6h6', 'M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13'],
  redo: ['M21 7v6h-6', 'M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13'],
  eye: ['M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z', 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z'],
  eyeOff: ['M9.88 9.88a3 3 0 1 0 4.24 4.24', 'M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68', 'M6.61 6.61A13.52 13.52 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61', 'M2 2l20 20'],
  trash: ['M3 6h18', 'M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6', 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2'],
  check: ['M20 6L9 17l-5-5'],
  chevronRight: ['M9 18l6-6-6-6'],
  chevronLeft: ['M15 18l-6-6 6-6'],
}

export function createSvgIcon(name, size = 15) {
  const svg = document.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.85')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const paths = ICONS[name] ?? []
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path')
    p.setAttribute('d', d)
    svg.append(p)
  }
  return svg
}

function makeButton({ className, title, ariaLabel, testId, onClick }) {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = className
  if (title) btn.title = title
  if (ariaLabel) btn.setAttribute('aria-label', ariaLabel)
  if (testId) btn.dataset['testid'] = testId
  btn.addEventListener('pointerdown', e => e.stopPropagation())
  btn.addEventListener('mousedown', e => {
    e.preventDefault()
    e.stopPropagation()
  })
  btn.addEventListener('click', e => {
    e.stopPropagation()
    onClick()
  })
  return btn
}

function makeDivider() {
  const hr = document.createElement('div')
  hr.className = 'folio-hw-dock-sep'
  hr.setAttribute('aria-hidden', 'true')
  return hr
}

/**
 * Mounts the right-side vertical floating handwriting dock inside `parent`.
 * Call `update(target)` whenever tool state or active target changes.
 */
export function createHandwritingDock(parent, toolStore) {
  const root = document.createElement('aside')
  root.className = 'folio-hw-dock'
  root.setAttribute('role', 'toolbar')
  root.setAttribute('aria-label', '笔记手写工具条')
  root.setAttribute('aria-orientation', 'vertical')
  root.dataset['testid'] = 'folio-hw-dock'
  root.hidden = true

  let collapsed = false
  let currentTarget = null
  let hintTimer = null

  // Floating hint popover attached beside the input-mode button when mouse tries to draw in pen-only mode
  const hintPop = document.createElement('div')
  hintPop.className = 'folio-hw-hint'
  hintPop.setAttribute('role', 'status')
  hintPop.hidden = true
  const hintText = document.createElement('span')
  hintText.textContent = '当前仅手写笔可画（防误触）'
  const hintSwitchBtn = makeButton({
    className: 'folio-hw-hint-btn',
    title: '允许鼠标与触屏直接书写',
    ariaLabel: '切换为允许鼠标和触屏书写',
    testId: 'folio-hw-hint-enable-all',
    onClick: () => {
      toolStore.setInputMode('all')
      hideHint()
    },
  })
  hintSwitchBtn.textContent = '切为笔+鼠标'
  hintPop.append(hintText, hintSwitchBtn)

  function hideHint() {
    if (hintTimer !== null) {
      clearTimeout(hintTimer)
      hintTimer = null
    }
    hintPop.hidden = true
  }

  function showPenOnlyHint() {
    if (root.hidden) return
    hintPop.hidden = false
    if (hintTimer !== null) clearTimeout(hintTimer)
    hintTimer = setTimeout(() => {
      hintTimer = null
      hintPop.hidden = true
    }, 3600)
  }

  // Collapse pill button
  const collapseBtn = makeButton({
    className: 'folio-hw-dock-collapse',
    title: '折叠/展开手写工具条',
    ariaLabel: '折叠手写工具条',
    testId: 'folio-hw-dock-collapse',
    onClick: () => {
      collapsed = !collapsed
      sync()
    },
  })
  const collapseIconHost = document.createElement('span')
  collapseBtn.append(collapseIconHost)

  // Mode badge ('整页' / '手写块')
  const modeBadge = document.createElement('div')
  modeBadge.className = 'folio-hw-dock-mode'
  modeBadge.dataset['testid'] = 'folio-hw-dock-mode'

  const body = document.createElement('div')
  body.className = 'folio-hw-dock-body'

  // Tools: Pen, Highlighter, Eraser
  const toolButtons = new Map()
  const toolDefs = [
    { id: 'pen', icon: 'pen', title: '压感钢笔' },
    { id: 'highlighter', icon: 'highlighter', title: '荧光笔' },
    { id: 'eraser', icon: 'eraser', title: '笔画橡皮擦' },
  ]
  for (const def of toolDefs) {
    const btn = makeButton({
      className: 'folio-hw-dock-btn',
      title: def.title,
      ariaLabel: def.title,
      testId: `folio-hw-tool-${def.id}`,
      onClick: () => toolStore.setTool(def.id),
    })
    btn.append(createSvgIcon(def.icon, 15))
    toolButtons.set(def.id, btn)
    body.append(btn)
  }

  body.append(makeDivider())

  // Color dots
  const colorWrap = document.createElement('div')
  colorWrap.className = 'folio-hw-dock-colors'
  const colorButtons = new Map()
  for (const color of INK_COLORS) {
    const btn = makeButton({
      className: 'folio-hw-color-btn',
      title: color.label,
      ariaLabel: `颜色：${color.label}`,
      testId: `folio-hw-color-${color.id}`,
      onClick: () => {
        toolStore.setColor(color.id)
        if (toolStore.getState().tool === 'eraser') toolStore.setTool('pen')
      },
    })
    btn.dataset['color'] = color.id
    const dot = document.createElement('span')
    dot.className = 'folio-hw-color-dot'
    btn.append(dot)
    colorButtons.set(color.id, btn)
    colorWrap.append(btn)
  }
  body.append(colorWrap)

  body.append(makeDivider())

  // Stroke sizes
  const sizeWrap = document.createElement('div')
  sizeWrap.className = 'folio-hw-dock-sizes'
  const sizeButtons = new Map()
  for (const sz of INK_SIZES) {
    const btn = makeButton({
      className: 'folio-hw-size-btn',
      title: `粗细：${sz.label}`,
      ariaLabel: `粗细：${sz.label}`,
      testId: `folio-hw-size-${sz.id}`,
      onClick: () => toolStore.setSize(sz.id),
    })
    btn.dataset['size'] = sz.id
    const dot = document.createElement('span')
    dot.className = 'folio-hw-size-dot'
    btn.append(dot)
    sizeButtons.set(sz.id, btn)
    sizeWrap.append(btn)
  }
  body.append(sizeWrap)

  body.append(makeDivider())

  // Strict Pen-Only (Palm Rejection) toggle
  const inputModeBtn = makeButton({
    className: 'folio-hw-dock-btn folio-hw-dock-input-mode',
    title: '仅手写笔模式（防误触）',
    ariaLabel: '切换仅手写笔防误触模式',
    testId: 'folio-hw-input-mode',
    onClick: () => {
      const next = toolStore.getState().inputMode === 'pen-only' ? 'all' : 'pen-only'
      toolStore.setInputMode(next)
      hideHint()
    },
  })
  const inputIconHost = document.createElement('span')
  inputIconHost.className = 'folio-hw-dock-input-icon'
  const inputLabel = document.createElement('span')
  inputLabel.className = 'folio-hw-dock-input-label'
  inputModeBtn.append(inputIconHost, inputLabel)
  body.append(inputModeBtn)

  body.append(makeDivider())

  // Undo / Redo / Visibility / Clear / Done
  const undoBtn = makeButton({
    className: 'folio-hw-dock-btn',
    title: '撤销 (Ctrl+Z)',
    ariaLabel: '撤销笔画',
    testId: 'folio-hw-undo',
    onClick: () => currentTarget?.undo?.(),
  })
  undoBtn.append(createSvgIcon('undo', 14))

  const redoBtn = makeButton({
    className: 'folio-hw-dock-btn',
    title: '重做 (Ctrl+Shift+Z)',
    ariaLabel: '重做笔画',
    testId: 'folio-hw-redo',
    onClick: () => currentTarget?.redo?.(),
  })
  redoBtn.append(createSvgIcon('redo', 14))

  const visBtn = makeButton({
    className: 'folio-hw-dock-btn',
    title: '显示/隐藏整页墨迹',
    ariaLabel: '切换整页墨迹显示',
    testId: 'folio-hw-visibility',
    onClick: () => currentTarget?.toggleVisibility?.(),
  })
  const visIconHost = document.createElement('span')
  visBtn.append(visIconHost)

  const clearBtn = makeButton({
    className: 'folio-hw-dock-btn folio-hw-dock-danger',
    title: '清空当前墨迹（可撤销）',
    ariaLabel: '清空当前墨迹',
    testId: 'folio-hw-clear',
    onClick: () => currentTarget?.clear?.(),
  })
  clearBtn.append(createSvgIcon('trash', 14))

  const doneBtn = makeButton({
    className: 'folio-hw-dock-btn folio-hw-dock-done',
    title: '完成手写并返回文字编辑 (Esc)',
    ariaLabel: '完成手写',
    testId: 'folio-hw-done',
    onClick: () => currentTarget?.exit?.(),
  })
  doneBtn.append(createSvgIcon('check', 15))

  body.append(undoBtn, redoBtn, visBtn, clearBtn, makeDivider(), doneBtn)
  root.append(collapseBtn, modeBadge, body, hintPop)
  parent.append(root)

  function sync() {
    const state = toolStore.getState()
    const visible = currentTarget !== null
    root.hidden = !visible
    if (!visible) {
      hideHint()
      return
    }
    root.dataset['collapsed'] = String(collapsed)
    body.hidden = collapsed
    modeBadge.hidden = collapsed
    modeBadge.textContent = currentTarget.kind === 'overlay' ? '整页' : '手写块'
    collapseIconHost.replaceChildren(createSvgIcon(collapsed ? 'chevronLeft' : 'chevronRight', 13))
    collapseBtn.setAttribute('aria-label', collapsed ? '展开手写工具条' : '折叠手写工具条')

    for (const [id, btn] of toolButtons) {
      const active = state.tool === id
      btn.dataset['active'] = String(active)
      btn.setAttribute('aria-pressed', String(active))
    }
    for (const [id, btn] of colorButtons) {
      const active = state.colorId === id
      btn.dataset['active'] = String(active)
      btn.setAttribute('aria-pressed', String(active))
    }
    for (const [id, btn] of sizeButtons) {
      const active = state.sizeId === id
      btn.dataset['active'] = String(active)
      btn.setAttribute('aria-pressed', String(active))
    }

    const penOnly = state.inputMode === 'pen-only'
    inputModeBtn.dataset['active'] = String(penOnly)
    inputModeBtn.setAttribute('aria-pressed', String(penOnly))
    inputModeBtn.title = penOnly
      ? '仅手写笔模式（防误触）：仅手写笔可画，手指滚动，鼠标禁用；点击切为笔+鼠标触屏'
      : '全输入模式：手写笔、鼠标、单指触屏均可绘制，双指滚动；点击切回仅手写笔防误触'
    inputIconHost.replaceChildren(createSvgIcon(penOnly ? 'stylus' : 'hand', 13))
    inputLabel.textContent = penOnly ? '仅笔' : '全'

    undoBtn.disabled = !(currentTarget.canUndo?.() ?? false)
    redoBtn.disabled = !(currentTarget.canRedo?.() ?? false)
    clearBtn.disabled = !(currentTarget.hasStrokes?.() ?? false)

    const supportsVis = typeof currentTarget.toggleVisibility === 'function'
    visBtn.hidden = !supportsVis
    if (supportsVis) {
      const shown = currentTarget.isVisible?.() ?? true
      visIconHost.replaceChildren(createSvgIcon(shown ? 'eye' : 'eyeOff', 14))
      visBtn.dataset['active'] = String(!shown)
      visBtn.title = shown ? '隐藏整页墨迹' : '显示整页墨迹'
    }
  }

  const unsub = toolStore.subscribe(sync)

  return {
    el: root,
    setTarget(target) {
      const changed = currentTarget !== target
      currentTarget = target
      if (changed && target !== null) collapsed = false
      sync()
    },
    sync,
    showPenOnlyHint,
    dispose() {
      hideHint()
      unsub()
      root.remove()
    },
  }
}
