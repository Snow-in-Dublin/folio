/**
 * Shared inline SVG handwriting block store (`InlineDocStore`) and interactive widget
 * mounted inside Markdown Live Preview.
 *
 * - Multiple widgets referencing the same `(workspaceKey, workspacePath)` share one
 *   `StrokeHistory`, version (`mtimeMs`), dirty state, and save queue (fixes P1-5).
 * - Unifies display dimensions (`cssW` x `logicalHeight * scale`) with SVG `viewBox`
 *   coordinates so narrow/split screens never clip exported SVG strokes (fixes P1-3).
 * - Protects corrupt/unsupported/unreadable SVG files from overwrite and preserves
 *   both sides via non-destructive `.conflict-*.svg` backup on external modification.
 */

import {
  PAPER_STYLES,
  StrokeHistory,
  clamp,
  classifyPointerInput,
  computeSamplePressure,
  computeStrokeBBox,
  drawPaperBackground,
  hitTestStroke,
  isDarkTheme,
  makeStrokeId,
  markStrokeSanitized,
  renderStroke,
  renderStrokes,
  round2,
  sizeForTool,
} from './ink-engine.mjs'
import {
  DEFAULT_BLOCK_HEIGHT,
  DEFAULT_BLOCK_WIDTH,
  conflictCopyPath,
  decodeInkBlockSvgResult,
  encodeInkBlockSvg,
  resolveNoteRelativePath,
} from './svg-codec.mjs'
import { createSvgIcon } from './toolbar.mjs'

const MIN_BLOCK_HEIGHT = 140
const MAX_BLOCK_HEIGHT = 900
const SAVE_DEBOUNCE_MS = 500
const ERASE_SAMPLE_MIN_DIST_SQ = 4

function logPluginWarn(phase, error) {
  const msg = error instanceof Error ? error.message : String(error)
  console.warn('[folio:plugin]', 'folio.handwriting', `${phase}:`, msg)
}

function errorCodeOf(err) {
  return err && typeof err === 'object' && typeof err.code === 'string' ? err.code : ''
}

function isConflictError(err) {
  const code = errorCodeOf(err)
  return code === 'conflict' || code === 'exists'
}

function describeInlineDecodeError(reason, version) {
  if (reason === 'unsupported_version') {
    return `手写块格式版本（${String(version ?? '未知')}）不受支持，已保护原文件`
  }
  if (reason === 'invalid_kind') return '手写块文件类型不匹配，已保护原文件'
  if (reason === 'invalid_strokes') return '手写块笔迹数据异常，已保护原文件'
  return '手写块文件元数据已损坏，已保护原文件'
}

function describeInlineReadError(err) {
  const code = errorCodeOf(err)
  if (code === 'too_large') return '手写块文件超过读取上限，已保护原文件'
  if (code === 'read_only') return '无权读取手写块文件，已保护原文件'
  const msg = err instanceof Error ? err.message : String(err)
  return `读取手写块失败（${msg}），已保护原文件`
}

function findScrollContainer(el) {
  let cur = el.parentElement
  while (cur) {
    const style = window.getComputedStyle(cur)
    if (/(auto|scroll)/.test(style.overflowY) && cur.scrollHeight > cur.clientHeight) {
      return cur
    }
    cur = cur.parentElement
  }
  return null
}

function renderFallbackImage(container, info) {
  const wrap = document.createElement('span')
  wrap.className = 'cm-lp-image-wrap'
  const img = document.createElement('img')
  img.className = 'cm-lp-image'
  img.src = info.safeUrl
  img.alt = info.alt
  img.loading = 'lazy'
  img.addEventListener(
    'error',
    () => {
      const fallback = document.createElement('span')
      fallback.className = 'cm-lp-image-fallback'
      fallback.textContent = info.alt || info.rawUrl
      wrap.replaceChildren(fallback)
    },
    { once: true },
  )
  wrap.append(img)
  wrap.addEventListener('mousedown', event => {
    event.preventDefault()
    info.openSource()
  })
  container.replaceChildren(wrap)
}

/**
 * Shared per-SVG-resource store keyed by `(workspaceKey, workspacePath)` so duplicate
 * references in the same note or split panes share one history, version, and save queue.
 */
export class InlineDocStore {
  constructor(ctx, inkIo) {
    this.ctx = ctx
    this.inkIo = inkIo
    this.docs = new Map() // key -> record
  }

  #keyFor(workspaceKey, workspacePath) {
    return `${workspaceKey ?? ''}::${workspacePath}`
  }

  peek(workspacePath, workspaceKey = this.ctx.workspaceKey?.() ?? null) {
    return this.docs.get(this.#keyFor(workspaceKey, workspacePath)) ?? null
  }

  canEdit(rec) {
    return rec !== null && rec !== undefined && rec.status === 'ready'
  }

  retain(workspacePath, docPath) {
    const workspaceKey = this.ctx.workspaceKey?.() ?? null
    const key = this.#keyFor(workspaceKey, workspacePath)
    let rec = this.docs.get(key)
    if (!rec) {
      rec = {
        key,
        workspaceKey,
        workspacePath,
        docPaths: new Set(),
        history: new StrokeHistory([]),
        logicalWidth: DEFAULT_BLOCK_WIDTH,
        logicalHeight: DEFAULT_BLOCK_HEIGHT,
        paper: 'dot',
        mtimeMs: null,
        status: 'idle', // 'idle' | 'loading' | 'ready' | 'not_folio_ink' | 'error' | 'conflict'
        errorCode: null,
        errorMessage: null,
        saveError: null,
        conflictCopyPath: null,
        dirty: false,
        saving: false,
        wroteSinceMount: false,
        loading: null,
        inFlightSave: null,
        saveTimer: null,
        evictTimer: null,
        refCount: 0,
        listeners: new Set(),
      }
      this.docs.set(key, rec)
    }
    if (rec.evictTimer !== null) {
      clearTimeout(rec.evictTimer)
      rec.evictTimer = null
    }
    if (docPath) rec.docPaths.add(docPath)
    rec.refCount += 1
    return rec
  }

  release(rec) {
    if (!rec) return
    rec.refCount = Math.max(0, rec.refCount - 1)
    if (rec.refCount === 0 && rec.evictTimer === null) {
      rec.evictTimer = setTimeout(() => {
        rec.evictTimer = null
        if (this.docs.get(rec.key) !== rec || rec.refCount > 0) return
        const sameWorkspace = (this.ctx.workspaceKey?.() ?? null) === rec.workspaceKey
        const cleanup = () => {
          if (this.docs.get(rec.key) !== rec || rec.refCount > 0) return
          if (sameWorkspace && (rec.dirty || rec.saveError !== null || rec.status === 'conflict')) return
          this.docs.delete(rec.key)
        }
        if (rec.saveTimer !== null) {
          clearTimeout(rec.saveTimer)
          rec.saveTimer = null
        }
        if (sameWorkspace && (rec.dirty || rec.inFlightSave !== null)) {
          void this.flushRecord(rec).finally(cleanup)
        } else {
          cleanup()
        }
      }, 150)
    }
  }

  resetForWorkspace() {
    for (const rec of this.docs.values()) {
      if (rec.saveTimer !== null) {
        clearTimeout(rec.saveTimer)
        rec.saveTimer = null
      }
      if (rec.evictTimer !== null) {
        clearTimeout(rec.evictTimer)
        rec.evictTimer = null
      }
      rec.dirty = false
    }
    this.docs.clear()
  }

  subscribe(rec, fn) {
    rec.listeners.add(fn)
    return () => {
      rec.listeners.delete(fn)
    }
  }

  notify(rec) {
    for (const fn of [...rec.listeners]) {
      try {
        fn(rec)
      } catch (error) {
        logPluginWarn(`inlineStore.notify(${rec.workspacePath})`, error)
      }
    }
  }

  async ensureLoaded(rec, options = {}) {
    if (options.force !== true) {
      if (rec.status === 'ready' || rec.status === 'not_folio_ink' || rec.status === 'error' || rec.status === 'conflict') {
        return rec
      }
      if (rec.loading) return rec.loading
    }
    const originWsKey = rec.workspaceKey
    rec.status = 'loading'
    rec.errorCode = null
    rec.errorMessage = null
    this.notify(rec)

    const task = (async () => {
      try {
        const res = await this.inkIo.readText(rec.workspacePath, originWsKey, { withMeta: true })
        if (this.docs.get(rec.key) !== rec || (this.ctx.workspaceKey?.() ?? null) !== originWsKey) return rec
        if (!res?.exists || typeof res.content !== 'string') {
          rec.status = 'not_folio_ink'
          return rec
        }
        const decoded = decodeInkBlockSvgResult(res.content)
        if (!decoded.ok) {
          if (decoded.reason === 'not_folio_ink') {
            rec.status = 'not_folio_ink'
          } else {
            rec.status = 'error'
            rec.errorCode = decoded.reason
            rec.errorMessage = describeInlineDecodeError(decoded.reason, decoded.version)
          }
          return rec
        }
        rec.logicalWidth = decoded.doc.width
        rec.logicalHeight = clamp(decoded.doc.height, MIN_BLOCK_HEIGHT, MAX_BLOCK_HEIGHT)
        rec.paper = decoded.doc.paper
        rec.mtimeMs = typeof res.mtimeMs === 'number' ? res.mtimeMs : null
        rec.history.reset(decoded.doc.strokes)
        rec.status = 'ready'
        return rec
      } catch (error) {
        if (this.docs.get(rec.key) !== rec || (this.ctx.workspaceKey?.() ?? null) !== originWsKey) return rec
        logPluginWarn(`inlineStore.ensureLoaded(${rec.workspacePath})`, error)
        rec.status = 'error'
        rec.errorCode = errorCodeOf(error) || 'read_error'
        rec.errorMessage = describeInlineReadError(error)
        return rec
      } finally {
        if (rec.loading === task) rec.loading = null
        this.notify(rec)
      }
    })()

    rec.loading = task
    return task
  }

  async retryLoad(rec) {
    rec.loading = null
    return this.ensureLoaded(rec, { force: true })
  }

  async reloadFromDisk(rec) {
    if (rec.saveTimer !== null) {
      clearTimeout(rec.saveTimer)
      rec.saveTimer = null
    }
    rec.dirty = false
    rec.saveError = null
    rec.conflictCopyPath = null
    rec.loading = null
    return this.ensureLoaded(rec, { force: true })
  }

  markDirty(rec) {
    if (!rec || rec.status !== 'ready') return false
    rec.dirty = true
    rec.saveError = null
    this.notify(rec)
    if (rec.saveTimer !== null) clearTimeout(rec.saveTimer)
    rec.saveTimer = setTimeout(() => {
      void this.flushRecord(rec)
    }, SAVE_DEBOUNCE_MS)
    return true
  }

  async #handleConflict(rec, localSvg) {
    const backupPath = conflictCopyPath(rec.workspacePath)
    let savedBackup = null
    try {
      const res = await this.inkIo.writeText(backupPath, localSvg, rec.workspaceKey, {
        createExclusive: true,
        withMeta: true,
      })
      if (res?.ok && !res?.skipped) savedBackup = backupPath
    } catch (backupErr) {
      logPluginWarn(`inlineStore.conflictBackup(${rec.workspacePath})`, backupErr)
    }
    rec.status = 'conflict'
    rec.dirty = false
    rec.saving = false
    rec.conflictCopyPath = savedBackup
    rec.saveError = null
    rec.errorCode = 'conflict'
    rec.errorMessage = savedBackup
      ? `手写块已在外部修改，原文件已保留，本地笔迹已另存为 ${savedBackup}`
      : '手写块已在外部修改，已停止覆盖以保护原文件（本地笔迹保留在内存中）'
    this.ctx.notify(rec.errorMessage, 'warning')
    this.notify(rec)
  }

  async flushRecord(rec) {
    if (!rec) return { ok: true, saved: false }
    if (rec.saveTimer !== null) {
      clearTimeout(rec.saveTimer)
      rec.saveTimer = null
    }
    if (rec.status !== 'ready') {
      const healthy = rec.status !== 'conflict' && !rec.dirty && rec.saveError === null
      return { ok: healthy, saved: false }
    }
    if (rec.inFlightSave !== null) {
      const prev = await rec.inFlightSave
      if (this.docs.get(rec.key) !== rec) return { ok: true, saved: prev.saved }
      if (!rec.dirty) return { ok: prev.ok && rec.saveError === null && rec.status === 'ready', saved: prev.saved }
    }
    if (!rec.dirty) return { ok: rec.saveError === null, saved: false }

    let savedAny = false
    let ok = true
    const run = (async () => {
      while (rec.dirty) {
        if (rec.status !== 'ready') {
          ok = false
          return { ok: false, saved: savedAny }
        }
        if ((this.ctx.workspaceKey?.() ?? null) !== rec.workspaceKey) {
          rec.dirty = false
          return { ok: true, saved: savedAny }
        }
        rec.dirty = false
        rec.saving = true
        this.notify(rec)

        let maxX = Math.max(DEFAULT_BLOCK_WIDTH, rec.logicalWidth)
        let maxY = Math.max(MIN_BLOCK_HEIGHT, rec.logicalHeight)
        for (const st of rec.history.strokes) {
          const b = st.bbox ?? computeStrokeBBox(st.points, st.size)
          if (b[2] + 16 > maxX) maxX = Math.ceil(b[2] + 16)
          if (b[3] + 16 > maxY) maxY = Math.ceil(b[3] + 16)
        }
        rec.logicalWidth = maxX
        rec.logicalHeight = Math.max(rec.logicalHeight, maxY)

        const svgText = encodeInkBlockSvg({
          width: rec.logicalWidth,
          height: rec.logicalHeight,
          paper: rec.paper,
          strokes: rec.history.strokes,
        })
        try {
          const writeOpts = {
            withMeta: true,
            ...(rec.mtimeMs === null ? {} : { expectedMtimeMs: rec.mtimeMs }),
          }
          const res = await this.inkIo.writeText(rec.workspacePath, svgText, rec.workspaceKey, writeOpts)
          if (!res?.skipped) {
            if (typeof res?.mtimeMs === 'number') rec.mtimeMs = res.mtimeMs
            rec.wroteSinceMount = true
            rec.saveError = null
            savedAny = true
          }
        } catch (error) {
          if (isConflictError(error)) {
            await this.#handleConflict(rec, svgText)
            ok = false
            return { ok: false, saved: savedAny }
          }
          rec.dirty = true
          const msg = error instanceof Error ? error.message : String(error)
          rec.saveError = `保存手写块失败：${msg}`
          logPluginWarn(`inlineStore.flush(${rec.workspacePath})`, error)
          this.ctx.notify(rec.saveError, 'error')
          ok = false
          return { ok: false, saved: savedAny }
        } finally {
          rec.saving = false
          this.notify(rec)
        }
      }
      return { ok: true, saved: savedAny }
    })()

    rec.inFlightSave = run
    try {
      const outcome = await run
      ok = outcome.ok
      savedAny = outcome.saved
    } finally {
      if (rec.inFlightSave === run) rec.inFlightSave = null
    }
    return { ok, saved: savedAny }
  }

  async flushAll(docPath) {
    let allOk = true
    let anyWritten = false
    for (const rec of [...this.docs.values()]) {
      if (docPath !== undefined && !rec.docPaths.has(docPath)) continue
      const res = await this.flushRecord(rec)
      if (!res.ok) allOk = false
      if (res.saved || rec.wroteSinceMount) anyWritten = true
    }
    return { ok: allOk, anyWritten }
  }
}

export function mountInlineInkBlock(container, info, deps) {
  const { ctx, toolStore, controller, inlineStore } = deps
  const workspacePath = resolveNoteRelativePath(info.docPath ?? '', info.rawUrl)
  if (!workspacePath) {
    renderFallbackImage(container, info)
    return undefined
  }

  const rec = inlineStore.retain(workspacePath, info.docPath ?? '')
  let disposed = false
  let activeStroke = null
  let activeStrokeId = null
  let erasingPointerId = null
  let erasedAny = false
  let preEraseStrokes = null
  const activePenIds = new Set()
  const activeTouchMap = new Map() // pointerId -> { x, y }
  let scrollDrag = null
  let rafId = null

  // DOM skeleton
  const card = document.createElement('div')
  card.className = 'folio-hw-block'
  card.dataset['testid'] = 'folio-hw-inline-block'
  card.dataset['inkPath'] = workspacePath

  const header = document.createElement('div')
  header.className = 'folio-hw-block-head'

  const headLeft = document.createElement('div')
  headLeft.className = 'folio-hw-block-meta'
  const titleEl = document.createElement('span')
  titleEl.className = 'folio-hw-block-title'
  titleEl.append(createSvgIcon('pen', 12))
  const titleText = document.createElement('span')
  titleText.textContent = info.alt && info.alt !== 'image' ? info.alt : '手写块'
  titleEl.append(titleText)

  const statusEl = document.createElement('span')
  statusEl.className = 'folio-hw-block-status'
  statusEl.textContent = '加载中…'
  headLeft.append(titleEl, statusEl)

  const headRight = document.createElement('div')
  headRight.className = 'folio-hw-block-actions'

  function makeMiniBtn(label, title, onClick, testId) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'folio-hw-mini-btn'
    btn.title = title
    btn.textContent = label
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

  const paperBtn = makeMiniBtn(
    '点阵',
    '切换纸张底纹（点阵/网格/横线/空白）',
    () => {
      if (!inlineStore.canEdit(rec)) return
      const idx = PAPER_STYLES.findIndex(p => p.id === rec.paper)
      const next = PAPER_STYLES[(idx + 1) % PAPER_STYLES.length]
      rec.paper = next.id
      inlineStore.markDirty(rec)
    },
    'folio-hw-block-paper',
  )

  const srcBtn = makeMiniBtn('源码', '编辑 Markdown 图片源码', () => info.openSource(), 'folio-hw-block-source')
  headRight.append(paperBtn, srcBtn)
  header.append(headLeft, headRight)

  const banner = document.createElement('div')
  banner.className = 'folio-hw-block-banner'
  banner.setAttribute('role', 'status')
  banner.dataset['testid'] = 'folio-hw-inline-banner'
  banner.hidden = true
  const bannerText = document.createElement('span')
  bannerText.className = 'folio-hw-banner-text'
  const bannerActions = document.createElement('div')
  bannerActions.className = 'folio-hw-banner-actions'
  banner.append(bannerText, bannerActions)

  const stage = document.createElement('div')
  stage.className = 'folio-hw-block-stage'
  stage.style.height = `${rec.logicalHeight}px`

  const canvas = document.createElement('canvas')
  canvas.className = 'folio-hw-block-canvas'
  canvas.dataset['testid'] = 'folio-hw-inline-canvas'

  const emptyHint = document.createElement('div')
  emptyHint.className = 'folio-hw-block-empty'
  emptyHint.textContent = '手写笔落笔即可书写 · 点击右侧「仅笔」可切换鼠标/触屏'

  stage.append(canvas, emptyHint)

  const resizeBar = document.createElement('div')
  resizeBar.className = 'folio-hw-block-resize'
  resizeBar.setAttribute('role', 'separator')
  resizeBar.setAttribute('aria-orientation', 'horizontal')
  resizeBar.setAttribute('aria-label', '拖动调整手写块高度')
  resizeBar.dataset['testid'] = 'folio-hw-block-resize'
  const resizeGrip = document.createElement('span')
  resizeGrip.className = 'folio-hw-block-resize-grip'
  resizeBar.append(resizeGrip)

  card.append(header, banner, stage, resizeBar)
  container.append(card)

  const targetHandle = {
    kind: 'inline',
    docPath: info.docPath ?? '',
    workspacePath,
    undo() {
      if (!inlineStore.canEdit(rec)) return
      if (!rec.history.undo()) return
      inlineStore.markDirty(rec)
      controller.syncDock()
    },
    redo() {
      if (!inlineStore.canEdit(rec)) return
      if (!rec.history.redo()) return
      inlineStore.markDirty(rec)
      controller.syncDock()
    },
    clear() {
      if (!inlineStore.canEdit(rec)) return
      if (rec.history.strokes.length === 0) return
      rec.history.commit([])
      inlineStore.markDirty(rec)
      controller.syncDock()
    },
    exit() {
      controller.clearInlineTarget(targetHandle)
    },
    flush: () => inlineStore.flushRecord(rec),
    hasWritten: () => rec.wroteSinceMount,
    canUndo: () => inlineStore.canEdit(rec) && rec.history.canUndo,
    canRedo: () => inlineStore.canEdit(rec) && rec.history.canRedo,
    hasStrokes: () => inlineStore.canEdit(rec) && rec.history.strokes.length > 0,
    setActive(active) {
      card.dataset['active'] = String(active)
    },
  }
  const unregisterBlock = controller.registerInlineBlock(targetHandle)

  function currentScale(cssW) {
    return cssW > 0 && cssW < rec.logicalWidth ? clamp(cssW / rec.logicalWidth, 0.25, 1) : 1
  }

  function displayHeightForWidth(cssW) {
    const scale = currentScale(cssW)
    return Math.max(80, Math.round(rec.logicalHeight * scale))
  }

  function syncBanner() {
    if (rec.status === 'error') {
      banner.hidden = false
      banner.dataset['tone'] = 'error'
      bannerText.textContent = rec.errorMessage ?? '读取手写块失败，已保护原文件'
      bannerActions.replaceChildren(
        makeMiniBtn('重试读取', '重新读取手写块文件', () => void inlineStore.retryLoad(rec), 'folio-hw-inline-retry-load'),
      )
      return
    }
    if (rec.status === 'conflict') {
      banner.hidden = false
      banner.dataset['tone'] = 'warning'
      bannerText.textContent = rec.errorMessage ?? '手写块已在外部修改，已保留双方数据'
      bannerActions.replaceChildren(
        makeMiniBtn('加载磁盘版本', '加载外部更新后的版本', () => void inlineStore.reloadFromDisk(rec), 'folio-hw-inline-reload'),
      )
      return
    }
    if (rec.saveError !== null) {
      banner.hidden = false
      banner.dataset['tone'] = 'error'
      bannerText.textContent = rec.saveError
      bannerActions.replaceChildren(
        makeMiniBtn('重试保存', '重试保存未落盘笔迹', () => void inlineStore.flushRecord(rec), 'folio-hw-inline-retry-save'),
      )
      return
    }
    banner.hidden = true
  }

  let lastStatusSig = ''
  const staticCanvas = document.createElement('canvas')
  let staticDirty = true
  let lastRenderDpr = 1
  let lastRenderScale = 1
  let lastErasePos = null

  function invalidateStatic() {
    staticDirty = true
  }

  function updateStatusText() {
    const mode = toolStore.getState().inputMode
    const sig = `${rec.status}|${rec.paper}|${rec.saving}|${rec.dirty}|${rec.saveError ?? ''}|${rec.history.strokes.length}|${mode}|${activeStroke !== null}`
    if (sig === lastStatusSig) return
    lastStatusSig = sig
    const pLabel = PAPER_STYLES.find(p => p.id === rec.paper)?.label ?? '点阵'
    paperBtn.textContent = pLabel
    paperBtn.disabled = !inlineStore.canEdit(rec)
    card.dataset['status'] = rec.status
    syncBanner()
    if (rec.status === 'loading' || rec.status === 'idle') {
      statusEl.textContent = '加载中…'
    } else if (rec.status === 'error') {
      statusEl.textContent = '读取失败（只读保护）'
    } else if (rec.status === 'conflict') {
      statusEl.textContent = '存在冲突'
    } else if (rec.saving) {
      statusEl.textContent = '保存中…'
    } else if (rec.saveError !== null) {
      statusEl.textContent = '保存失败'
    } else if (rec.dirty) {
      statusEl.textContent = '未保存'
    } else {
      const modeText = mode === 'pen-only' ? '仅手写笔' : '笔+鼠标'
      statusEl.textContent = rec.history.strokes.length > 0 ? `${rec.history.strokes.length} 笔 · ${modeText}` : modeText
    }
    emptyHint.hidden = rec.status !== 'ready' || rec.history.strokes.length > 0 || activeStroke !== null
  }

  function renderNow() {
    rafId = null
    if (disposed || rec.status === 'not_folio_ink') return
    if (rec.status !== 'ready' && rec.status !== 'conflict') {
      updateStatusText()
      return
    }
    const g = canvas.getContext('2d')
    if (!g) return

    // Fast path during live stroke: blit cached static paper+strokes bitmap and draw ONLY activeStroke!
    if (
      !staticDirty
      && activeStroke
      && staticCanvas.width > 0
      && staticCanvas.height > 0
      && canvas.width === staticCanvas.width
      && canvas.height === staticCanvas.height
    ) {
      const dark = isDarkTheme()
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, canvas.width, canvas.height)
      g.drawImage(staticCanvas, 0, 0)
      g.setTransform(lastRenderDpr * lastRenderScale, 0, 0, lastRenderDpr * lastRenderScale, 0, 0)
      renderStroke(g, activeStroke, dark)
      return
    }

    const stageRect = stage.getBoundingClientRect()
    const cssW = Math.max(120, Math.round(stageRect.width || rec.logicalWidth))
    const scale = currentScale(cssW)
    const displayH = displayHeightForWidth(cssW)
    const desiredStyleH = `${displayH}px`
    if (stage.style.height !== desiredStyleH) {
      stage.style.height = desiredStyleH
    }
    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    const targetW = Math.round(cssW * dpr)
    const targetH = Math.round(displayH * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
      staticDirty = true
    }
    if (staticCanvas.width !== targetW || staticCanvas.height !== targetH) {
      staticCanvas.width = targetW
      staticCanvas.height = targetH
      staticDirty = true
    }
    lastRenderDpr = dpr
    lastRenderScale = scale
    const dark = isDarkTheme()

    if (staticDirty) {
      const sg = staticCanvas.getContext('2d')
      if (!sg) return
      sg.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0)
      const logicalViewW = cssW / scale
      const logicalViewH = displayH / scale
      sg.clearRect(0, 0, logicalViewW, logicalViewH)
      drawPaperBackground(sg, logicalViewW, logicalViewH, rec.paper, dark)
      renderStrokes(sg, rec.history.strokes, { dark })
      staticDirty = false
    }

    g.setTransform(1, 0, 0, 1, 0, 0)
    g.clearRect(0, 0, targetW, targetH)
    g.drawImage(staticCanvas, 0, 0)
    if (activeStroke) {
      g.setTransform(dpr * scale, 0, 0, dpr * scale, 0, 0)
      renderStroke(g, activeStroke, dark)
    }
    updateStatusText()
  }

  function scheduleRender() {
    if (rafId !== null || disposed) return
    rafId = window.requestAnimationFrame(renderNow)
  }

  function localCoordsWithRect(ev, rect, scale) {
    return {
      x: round2((ev.clientX - rect.left) / scale),
      y: round2((ev.clientY - rect.top) / scale),
      scale,
    }
  }

  function appendEventPoints(ev) {
    if (!activeStroke) return
    const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : []
    const list = events && events.length > 0 ? events : [ev]
    const rect = canvas.getBoundingClientRect()
    const scale = currentScale(rect.width)
    for (const sample of list) {
      const pos = localCoordsWithRect(sample, rect, scale)
      const prev = activeStroke.points[activeStroke.points.length - 1] ?? null
      const p = computeSamplePressure(
        {
          pointerType: sample.pointerType || ev.pointerType,
          pressure: sample.pressure,
          timeStamp: sample.timeStamp,
          _localX: pos.x,
          _localY: pos.y,
        },
        prev,
      )
      const pt = { x: pos.x, y: pos.y, p, t: sample.timeStamp ?? Date.now() }
      if (typeof sample.tiltX === 'number' && sample.tiltX !== 0) pt.tx = Math.round(sample.tiltX)
      if (typeof sample.tiltY === 'number' && sample.tiltY !== 0) pt.ty = Math.round(sample.tiltY)
      activeStroke.points.push(pt)
    }
  }

  function eraseAtEvent(ev) {
    const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : []
    const list = events && events.length > 0 ? events : [ev]
    if (rec.history.strokes.length === 0) return
    const rect = canvas.getBoundingClientRect()
    const scale = currentScale(rect.width)
    const radius = 12 / scale
    let removed = false
    let strokes = rec.history.strokes
    for (const sample of list) {
      const pos = localCoordsWithRect(sample, rect, scale)
      if (lastErasePos !== null) {
        const dx = pos.x - lastErasePos.x
        const dy = pos.y - lastErasePos.y
        if (dx * dx + dy * dy < ERASE_SAMPLE_MIN_DIST_SQ) continue
      }
      lastErasePos = pos
      let next = null
      for (let i = 0; i < strokes.length; i++) {
        const st = strokes[i]
        if (hitTestStroke(st, pos.x, pos.y, radius)) {
          if (next === null) next = strokes.slice(0, i)
        } else if (next !== null) {
          next.push(st)
        }
      }
      if (next !== null) {
        strokes = next
        removed = true
        erasedAny = true
        if (strokes.length === 0) break
      }
    }
    if (removed) {
      rec.history.strokes = strokes
      invalidateStatic()
      inlineStore.notify(rec)
    }
  }

  // Pointer handling (pressure + tilt + palm rejection + finger scroll forwarding + ready guard)
  canvas.addEventListener('pointerdown', e => {
    if (!inlineStore.canEdit(rec)) return
    const isIgnoredPen = e.pointerType === 'pen' && e.button === 2
    if (e.pointerType === 'pen' && !isIgnoredPen) activePenIds.add(e.pointerId)
    if (e.pointerType === 'touch') {
      if (activePenIds.size > 0 && activeStroke === null && erasingPointerId === null) {
        activePenIds.clear()
      }
      activeTouchMap.set(e.pointerId, { x: e.clientX, y: e.clientY })
    }

    const inputMode = toolStore.getState().inputMode
    const action = classifyPointerInput(e, inputMode, {
      activePenCount: activePenIds.size,
      activeTouchCount: activeTouchMap.size,
    })

    if (action === 'ignore' || action === 'ignore-palm') return

    if (action === 'scroll') {
      if (activeStroke !== null && activeTouchMap.has(activeStrokeId)) {
        activeStroke = null
        activeStrokeId = null
        scheduleRender()
      }
      if (erasingPointerId !== null && activeTouchMap.has(erasingPointerId)) {
        erasingPointerId = null
        if (preEraseStrokes) {
          rec.history.strokes = preEraseStrokes
          inlineStore.notify(rec)
        }
        preEraseStrokes = null
        erasedAny = false
      }
      scrollDrag = {
        pointerId: e.pointerId,
        lastX: e.clientX,
        lastY: e.clientY,
        scroller: findScrollContainer(card),
      }
      try {
        canvas.setPointerCapture(e.pointerId)
      } catch {
        // synthetic events in tests may not support capture
      }
      return
    }

    controller.activateInlineTarget(targetHandle)
    if (document.activeElement instanceof HTMLElement && !card.contains(document.activeElement)) {
      document.activeElement.blur()
    }

    if (action === 'reject-mouse') {
      controller.showPenOnlyHint(info.docPath ?? '')
      return
    }

    if (e.pointerType === 'pen' && scrollDrag !== null) {
      scrollDrag = null
    }

    e.preventDefault()
    e.stopPropagation()
    try {
      canvas.setPointerCapture(e.pointerId)
    } catch {
      // ignore synthetic events
    }

    const toolState = toolStore.getState()
    if (action === 'erase' || toolState.tool === 'eraser') {
      erasingPointerId = e.pointerId
      erasedAny = false
      lastErasePos = null
      preEraseStrokes = rec.history.strokes
      eraseAtEvent(e)
      return
    }

    const tool = toolState.tool === 'highlighter' ? 'highlighter' : 'pen'
    activeStrokeId = e.pointerId
    activeStroke = {
      id: makeStrokeId(),
      tool,
      colorId: toolState.colorId,
      size: sizeForTool(toolState.sizeId, tool),
      points: [],
      _live: true,
    }
    appendEventPoints(e)
    scheduleRender()
  })

  canvas.addEventListener('pointermove', e => {
    if (scrollDrag && scrollDrag.pointerId === e.pointerId) {
      e.preventDefault()
      const dx = scrollDrag.lastX - e.clientX
      const dy = scrollDrag.lastY - e.clientY
      scrollDrag.lastX = e.clientX
      scrollDrag.lastY = e.clientY
      scrollDrag.scroller?.scrollBy(dx, dy)
      return
    }
    if (erasingPointerId === e.pointerId) {
      e.preventDefault()
      eraseAtEvent(e)
      return
    }
    if (activeStroke && activeStrokeId === e.pointerId) {
      e.preventDefault()
      appendEventPoints(e)
      scheduleRender()
    }
  })

  function finishPointer(e) {
    activePenIds.delete(e.pointerId)
    activeTouchMap.delete(e.pointerId)
    if (scrollDrag && scrollDrag.pointerId === e.pointerId) {
      scrollDrag = null
      return
    }
    if (erasingPointerId === e.pointerId) {
      erasingPointerId = null
      lastErasePos = null
      if (erasedAny && preEraseStrokes && inlineStore.canEdit(rec)) {
        const after = rec.history.strokes
        rec.history.strokes = preEraseStrokes
        rec.history.commit(after)
        invalidateStatic()
        inlineStore.markDirty(rec)
        controller.syncDock()
      } else if (preEraseStrokes && !inlineStore.canEdit(rec)) {
        rec.history.strokes = preEraseStrokes
        invalidateStatic()
        inlineStore.notify(rec)
      }
      preEraseStrokes = null
      erasedAny = false
      return
    }
    if (activeStroke && activeStrokeId === e.pointerId) {
      const finished = markStrokeSanitized({
        id: activeStroke.id,
        tool: activeStroke.tool,
        colorId: activeStroke.colorId,
        size: activeStroke.size,
        points: activeStroke.points.map(({ t: _t, ...pt }) => pt),
        bbox: computeStrokeBBox(activeStroke.points, activeStroke.size),
      })
      activeStroke = null
      activeStrokeId = null
      if (finished.points.length > 0 && inlineStore.canEdit(rec)) {
        rec.history.commit([...rec.history.strokes, finished])
        invalidateStatic()
        inlineStore.markDirty(rec)
        controller.syncDock()
      }
      scheduleRender()
    }
  }

  function cancelPointer(e) {
    if (activeStroke && activeStrokeId === e.pointerId && e.pointerType === 'pen' && activeStroke.points.length >= 2) {
      finishPointer(e)
      return
    }
    activePenIds.delete(e.pointerId)
    activeTouchMap.delete(e.pointerId)
    if (scrollDrag && scrollDrag.pointerId === e.pointerId) {
      scrollDrag = null
      return
    }
    if (erasingPointerId === e.pointerId) {
      erasingPointerId = null
      lastErasePos = null
      if (preEraseStrokes) {
        rec.history.strokes = preEraseStrokes
        invalidateStatic()
        inlineStore.notify(rec)
      }
      preEraseStrokes = null
      erasedAny = false
      return
    }
    if (activeStroke && activeStrokeId === e.pointerId) {
      activeStroke = null
      activeStrokeId = null
      scheduleRender()
    }
  }

  const onTouchBlockStylus = e => {
    const lists = [e.touches, e.changedTouches]
    for (const list of lists) {
      if (!list) continue
      for (let i = 0; i < list.length; i++) {
        if (list[i]?.touchType === 'stylus') {
          e.preventDefault()
          e.stopPropagation()
          return
        }
      }
    }
  }

  const onWindowPointerEnd = e => {
    activePenIds.delete(e.pointerId)
    activeTouchMap.delete(e.pointerId)
  }

  canvas.addEventListener('pointerup', finishPointer)
  canvas.addEventListener('pointercancel', cancelPointer)
  canvas.addEventListener('touchstart', onTouchBlockStylus, { passive: false })
  canvas.addEventListener('touchmove', onTouchBlockStylus, { passive: false })
  window.addEventListener('pointerup', onWindowPointerEnd, true)
  window.addEventListener('pointercancel', onWindowPointerEnd, true)

  // Bottom vertical resize drag (scaled cleanly in logical units so narrow screens stay consistent!)
  let resizeDrag = null
  resizeBar.addEventListener('pointerdown', e => {
    if (e.button !== 0 || !inlineStore.canEdit(rec)) return
    e.preventDefault()
    e.stopPropagation()
    const cssW = stage.getBoundingClientRect().width || rec.logicalWidth
    const scale = currentScale(cssW)
    resizeDrag = { pointerId: e.pointerId, startY: e.clientY, startLogicalH: rec.logicalHeight, scale }
    try {
      resizeBar.setPointerCapture(e.pointerId)
    } catch {
      // ignore
    }
  })
  resizeBar.addEventListener('pointermove', e => {
    if (!resizeDrag || resizeDrag.pointerId !== e.pointerId) return
    e.preventDefault()
    const deltaLogical = (e.clientY - resizeDrag.startY) / resizeDrag.scale
    rec.logicalHeight = clamp(Math.round(resizeDrag.startLogicalH + deltaLogical), MIN_BLOCK_HEIGHT, MAX_BLOCK_HEIGHT)
    inlineStore.notify(rec)
  })
  const endResize = e => {
    if (!resizeDrag || resizeDrag.pointerId !== e.pointerId) return
    resizeDrag = null
    inlineStore.markDirty(rec)
  }
  resizeBar.addEventListener('pointerup', endResize)
  resizeBar.addEventListener('pointercancel', endResize)

  let ro
  if (typeof ResizeObserver !== 'undefined') {
    ro = new ResizeObserver(() => {
      invalidateStatic()
      scheduleRender()
    })
    ro.observe(stage)
  }
  let mo
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver(() => {
      invalidateStatic()
      scheduleRender()
    })
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
  const unsubTools = toolStore.subscribe(() => {
    updateStatusText()
  })

  let resourcesReleased = false
  function releaseResources() {
    if (resourcesReleased) return
    resourcesReleased = true
    staticCanvas.width = 0
    staticCanvas.height = 0
    if (rafId !== null) {
      window.cancelAnimationFrame(rafId)
      rafId = null
    }
    window.removeEventListener('pointerup', onWindowPointerEnd, true)
    window.removeEventListener('pointercancel', onWindowPointerEnd, true)
    unregisterBlock()
    controller.clearInlineTarget(targetHandle)
    ro?.disconnect()
    mo?.disconnect()
    unsubTools()
    unsubRec()
    inlineStore.release(rec)
  }

  const unsubRec = inlineStore.subscribe(rec, () => {
    if (disposed) return
    if (rec.status === 'not_folio_ink') {
      releaseResources()
      renderFallbackImage(container, info)
      return
    }
    invalidateStatic()
    scheduleRender()
    controller.syncDock()
  })

  void inlineStore.ensureLoaded(rec).then(() => {
    if (disposed) return
    if (rec.status === 'not_folio_ink') {
      releaseResources()
      renderFallbackImage(container, info)
      return
    }
    renderNow()
    if (rec.status === 'ready' && controller.consumeAutoFocusPath(workspacePath)) {
      controller.activateInlineTarget(targetHandle)
      if (document.activeElement instanceof HTMLElement && !card.contains(document.activeElement)) {
        document.activeElement.blur()
      }
    }
  })

  return () => {
    disposed = true
    releaseResources()
    card.remove()
  }
}
