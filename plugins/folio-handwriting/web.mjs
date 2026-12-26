/**
 * Folio Handwriting Plugin (`folio.handwriting`) — Web Entry
 *
 * Provides both:
 * 1. Inline SVG handwriting blocks inside Markdown notes (`/ink`, `/手写`, `+ 手写块`)
 * 2. Full-page transparent ink overlay synced across Edit and Preview modes (`整页手写`)
 *
 * Defaults to strict pen-only palm rejection (`inputMode: 'pen-only'`), with a compact
 * right-side vertical floating dock to switch pen/highlighter/eraser, color, width, and input mode.
 */

import { InlineDocStore, mountInlineInkBlock } from './inline-block.mjs'
import { OverlayDocStore, mountPageInkOverlay } from './overlay-layer.mjs'
import {
  DEFAULT_BLOCK_HEIGHT,
  DEFAULT_BLOCK_WIDTH,
  createInkBlockPaths,
  encodeInkBlockSvg,
  isInkBlockImage,
} from './svg-codec.mjs'

const PREFS_KEY = 'handwriting.prefs.v1'

function logPluginWarn(phase, error) {
  const msg = error instanceof Error ? error.message : String(error)
  console.warn('[folio:plugin]', 'folio.handwriting', `${phase}:`, msg)
}

function createToolStore(ctx) {
  let state = {
    tool: 'pen',
    colorId: 'ink',
    sizeId: 'md',
    inputMode: 'pen-only', // User choice A3: strict pen-only palm rejection by default
  }
  const listeners = new Set()

  function emit() {
    for (const fn of [...listeners]) {
      try {
        fn(state)
      } catch (error) {
        logPluginWarn('toolStore.emit', error)
      }
    }
    void ctx.storage?.set(PREFS_KEY, state).catch(err => logPluginWarn('toolStore.savePrefs', err))
  }

  // Restore saved preferences (keep 'pen-only' unless user explicitly saved 'all')
  void ctx.storage?.get(PREFS_KEY).then(saved => {
    if (!saved || typeof saved !== 'object') return
    const next = { ...state }
    if (saved.tool === 'pen' || saved.tool === 'highlighter' || saved.tool === 'eraser') next.tool = saved.tool
    if (typeof saved.colorId === 'string' && saved.colorId !== '') next.colorId = saved.colorId
    if (saved.sizeId === 'sm' || saved.sizeId === 'md' || saved.sizeId === 'lg') next.sizeId = saved.sizeId
    if (saved.inputMode === 'pen-only' || saved.inputMode === 'all') next.inputMode = saved.inputMode
    state = next
    for (const fn of [...listeners]) {
      try {
        fn(state)
      } catch (error) {
        logPluginWarn('toolStore.restorePrefs', error)
      }
    }
  }).catch(err => logPluginWarn('toolStore.loadPrefs', err))

  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    setTool(tool) {
      if (state.tool === tool) return
      state = { ...state, tool }
      emit()
    },
    setColor(colorId) {
      if (state.colorId === colorId) return
      state = { ...state, colorId }
      emit()
    },
    setSize(sizeId) {
      if (state.sizeId === sizeId) return
      state = { ...state, sizeId }
      emit()
    },
    setInputMode(inputMode) {
      if (state.inputMode === inputMode) return
      state = { ...state, inputMode }
      emit()
    },
  }
}

function isMarkdownPath(path) {
  return typeof path === 'string' && /\.(?:md|markdown)$/i.test(path)
}

function createInkIo(ctx) {
  const queues = new Map() // path -> Promise tail

  function runQueued(relPath, fn) {
    const prev = queues.get(relPath) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(
      () => {
        if (queues.get(relPath) === cleanup) queues.delete(relPath)
      },
      () => {
        if (queues.get(relPath) === cleanup) queues.delete(relPath)
      },
    )
    queues.set(relPath, cleanup)
    return next
  }

  function matchesWorkspace(expectedWsKey) {
    if (expectedWsKey === undefined) return true
    return (ctx.workspaceKey?.() ?? null) === expectedWsKey
  }

  return {
    readText: (relPath, expectedWsKey, options = {}) =>
      runQueued(relPath, () => {
        if (!matchesWorkspace(expectedWsKey)) return { exists: false, content: null, mtimeMs: null, size: 0 }
        return ctx.runServerCommand('ink:readText', {
          path: relPath,
          ...(options.withMeta ? { withMeta: true } : {}),
        })
      }),
    writeText: (relPath, content, expectedWsKey, options = {}) =>
      runQueued(relPath, () => {
        if (!matchesWorkspace(expectedWsKey)) return { ok: false, path: relPath, skipped: true }
        return ctx.runServerCommand('ink:writeText', {
          path: relPath,
          content,
          ...(options.withMeta ? { withMeta: true } : {}),
          ...(typeof options.expectedMtimeMs === 'number' ? { expectedMtimeMs: options.expectedMtimeMs } : {}),
          ...(options.createExclusive === true ? { createExclusive: true } : {}),
        })
      }),
    deleteFile: (relPath, expectedWsKey, options = {}) =>
      runQueued(relPath, () => {
        if (!matchesWorkspace(expectedWsKey)) return { deleted: false, skipped: true }
        return ctx.runServerCommand('ink:deleteFile', {
          path: relPath,
          ...(typeof options.expectedMtimeMs === 'number' ? { expectedMtimeMs: options.expectedMtimeMs } : {}),
        })
      }),
  }
}

export function activate(ctx) {
  const inkIo = createInkIo(ctx)
  const toolStore = createToolStore(ctx)
  const overlayStore = new OverlayDocStore(ctx, inkIo)
  const inlineStore = new InlineDocStore(ctx, inkIo)
  const overlayHosts = new Map() // docPath -> Set<{ mode, syncDock, showPenOnlyHint }>
  const inlineBlocks = new Set() // active mounted inline block handles
  const inlineTargetsByDoc = new Map() // docPath -> targetHandle
  let pendingAutoFocusPath = null

  let statusItem = null
  let lastStatusSig = ''

  function resolveTargetDoc(args) {
    if (args && typeof args === 'object' && typeof args.docPath === 'string' && args.docPath !== '') {
      return args.docPath
    }
    return ctx.activeFile()
  }

  function syncStatusBar() {
    const activeDoc = ctx.activeFile()
    const writing = activeDoc !== null && isMarkdownPath(activeDoc) && overlayStore.isWriting(activeDoc)
    const inlineActive = activeDoc !== null && inlineTargetsByDoc.has(activeDoc)
    if (!writing && !inlineActive) {
      if (statusItem !== null) {
        statusItem.dispose()
        statusItem = null
        lastStatusSig = ''
      }
      return
    }
    const modeLabel = toolStore.getState().inputMode === 'pen-only' ? '仅笔' : '全输入'
    const text = writing ? `整页手写中 · ${modeLabel}` : `手写块 · ${modeLabel}`
    if (statusItem !== null && text === lastStatusSig) return
    lastStatusSig = text
    const payload = {
      text,
      title: '点击切换「仅手写笔防误触」与「笔+鼠标触屏」模式',
      onClick: () => {
        const next = toolStore.getState().inputMode === 'pen-only' ? 'all' : 'pen-only'
        toolStore.setInputMode(next)
      },
    }
    if (statusItem === null) {
      statusItem = ctx.registerStatusBar('mode', payload)
    } else {
      statusItem.update(payload)
    }
  }

  function syncActionState(targetDocPath) {
    const doc = targetDocPath ?? ctx.activeFile()
    if (doc !== null && isMarkdownPath(doc)) {
      const writing = overlayStore.isWriting(doc)
      ctx.setEditorActionState?.('toggle-overlay', {
        docPath: doc,
        active: writing,
        title: writing ? '退出手写' : '整页手写',
      })
    }
    syncStatusBar()
  }

  function syncDocHosts(docPath) {
    const set = overlayHosts.get(docPath)
    if (!set) return
    for (const host of [...set]) host.syncDock()
  }

  const controller = {
    inkIo,
    registerInlineBlock(handle) {
      inlineBlocks.add(handle)
      return () => {
        inlineBlocks.delete(handle)
      }
    },
    async flushInlineBlocksForDoc(docPath) {
      const res = await inlineStore.flushAll(docPath)
      return res.anyWritten
    },
    registerOverlayHost(docPath, host) {
      let set = overlayHosts.get(docPath)
      if (!set) {
        set = new Set()
        overlayHosts.set(docPath, set)
      }
      set.add(host)
      return () => {
        set.delete(host)
        if (set.size === 0) overlayHosts.delete(docPath)
      }
    },
    activateInlineTarget(target) {
      const prev = inlineTargetsByDoc.get(target.docPath)
      if (prev && prev !== target) prev.setActive?.(false)
      inlineTargetsByDoc.set(target.docPath, target)
      target.setActive?.(true)
      syncDocHosts(target.docPath)
      syncStatusBar()
    },
    clearInlineTarget(target) {
      const cur = inlineTargetsByDoc.get(target.docPath)
      if (cur !== target) return
      target.setActive?.(false)
      inlineTargetsByDoc.delete(target.docPath)
      syncDocHosts(target.docPath)
      syncStatusBar()
    },
    clearInlineTargetForDoc(docPath) {
      const cur = inlineTargetsByDoc.get(docPath)
      if (!cur) return
      cur.setActive?.(false)
      inlineTargetsByDoc.delete(docPath)
      syncDocHosts(docPath)
      syncStatusBar()
    },
    getInlineTargetForDoc(docPath) {
      return inlineTargetsByDoc.get(docPath) ?? null
    },
    syncDock() {
      for (const set of overlayHosts.values()) {
        for (const host of set) host.syncDock()
      }
    },
    showPenOnlyHint(docPath) {
      const set = overlayHosts.get(docPath)
      if (!set) return
      for (const host of set) host.showPenOnlyHint()
    },
    consumeAutoFocusPath(workspacePath) {
      if (pendingAutoFocusPath === workspacePath) {
        pendingAutoFocusPath = null
        return true
      }
      return false
    },
    syncActionState,
  }

  async function insertInlineBlock(args) {
    const docPath = resolveTargetDoc(args)
    if (!docPath || !isMarkdownPath(docPath)) {
      ctx.notify('请先打开一篇 Markdown 笔记再插入手写块', 'warning')
      return
    }
    const originWsKey = ctx.workspaceKey?.() ?? null
    // Freeze target scope, document instance, revision/editSeq, and cursor/selection BEFORE async file creation.
    const useFrozen = typeof ctx.editor?.captureInsertTarget === 'function' && typeof ctx.editor?.applyFrozenInsert === 'function'
    const frozenTarget = useFrozen ? ctx.editor.captureInsertTarget(docPath) : null
    if (useFrozen && frozenTarget === null) {
      ctx.notify('目标笔记尚未加载完成，请稍后重试插入手写块', 'warning')
      return
    }

    const { mdRel, workspacePath } = createInkBlockPaths(docPath)
    const initialSvg = encodeInkBlockSvg({
      width: DEFAULT_BLOCK_WIDTH,
      height: DEFAULT_BLOCK_HEIGHT,
      paper: 'dot',
      strokes: [],
    })
    let createdMtimeMs
    try {
      const writeRes = await inkIo.writeText(workspacePath, initialSvg, originWsKey, {
        createExclusive: true,
        withMeta: true,
      })
      if (writeRes?.skipped) return
      createdMtimeMs = typeof writeRes?.mtimeMs === 'number' ? writeRes.mtimeMs : undefined
    } catch (error) {
      ctx.notify(`创建手写块失败：${error instanceof Error ? error.message : String(error)}`, 'error')
      return
    }

    const cleanupFreshFile = () => {
      void inkIo
        .deleteFile(workspacePath, originWsKey, createdMtimeMs === undefined ? {} : { expectedMtimeMs: createdMtimeMs })
        .catch(err => logPluginWarn(`insertInlineBlock.cleanup(${workspacePath})`, err))
    }

    if ((ctx.workspaceKey?.() ?? null) !== originWsKey) {
      return
    }

    const hosts = overlayHosts.get(docPath)
    const previewOnly = hosts !== undefined && hosts.size > 0 && ![...hosts].some(h => h.mode === 'edit')
    pendingAutoFocusPath = previewOnly ? null : workspacePath

    const snippet = `\n![手写块](${mdRel})\n\n`
    let inserted = false
    let failReason = ''
    if (useFrozen && frozenTarget !== null) {
      const outcome = ctx.editor.applyFrozenInsert(frozenTarget, snippet, { allowQueue: false })
      inserted = outcome.ok && outcome.status === 'inserted'
      failReason = outcome.status
    } else {
      inserted = ctx.editor?.insertText(snippet, { targetPath: docPath }) ?? false
    }

    if (!inserted) {
      pendingAutoFocusPath = null
      cleanupFreshFile()
      if (failReason === 'version_changed') {
        ctx.notify('插入期间笔记正文已变化，已取消本次手写块插入以保护你的编辑', 'warning')
      } else if (failReason === 'closed') {
        ctx.notify('目标笔记已关闭，已取消本次手写块插入', 'info')
      } else if (failReason === 'stale_scope') {
        ctx.notify('工作区已切换，已取消本次手写块插入', 'info')
      } else {
        ctx.notify('未能插入手写块到当前笔记', 'warning')
      }
      return
    }

    if (previewOnly) {
      ctx.notify('已插入手写块，切换至「编辑」模式即可直接书写', 'info')
    }
    // Exit full-page overlay mode if active so user can immediately write into the new inline block
    if (overlayStore.isWriting(docPath)) {
      overlayStore.setWriting(docPath, false)
      syncActionState(docPath)
    }
  }

  function toggleOverlayWriting(args) {
    const docPath = resolveTargetDoc(args)
    if (!docPath || !isMarkdownPath(docPath)) {
      ctx.notify('请先打开一篇 Markdown 笔记再开启整页手写', 'warning')
      return
    }
    const nowWriting = overlayStore.toggleWriting(docPath)
    if (nowWriting) {
      controller.clearInlineTargetForDoc(docPath)
      void overlayStore.ensureLoaded(docPath)
    }
    syncActionState(docPath)
  }

  function toggleOverlayVisibility(args) {
    const docPath = resolveTargetDoc(args)
    if (!docPath || !isMarkdownPath(docPath)) return
    const visible = overlayStore.toggleVisibility(docPath)
    syncActionState(docPath)
    ctx.notify(visible ? '已显示整页手写墨迹' : '已隐藏整页手写墨迹', 'info')
  }

  function toggleInputMode() {
    const next = toolStore.getState().inputMode === 'pen-only' ? 'all' : 'pen-only'
    toolStore.setInputMode(next)
    ctx.notify(
      next === 'pen-only' ? '已切换为「仅手写笔（防误触）」模式' : '已切换为「手写笔 + 鼠标/触屏」模式',
      'info',
    )
  }

  const cleanups = [
    ctx.registerCommand('toggle-overlay', toggleOverlayWriting),
    ctx.registerCommand('insert-block', insertInlineBlock),
    ctx.registerCommand('toggle-overlay-visibility', toggleOverlayVisibility),
    ctx.registerCommand('toggle-input-mode', toggleInputMode),
    toolStore.subscribe(() => {
      syncStatusBar()
      controller.syncDock()
    }),
  ]

  if (ctx.onDocumentSaved) {
    cleanups.push(
      ctx.onDocumentSaved(event =>
        overlayStore.syncAnchorsOnDocumentSave(event.docPath, event.text, event.getBlocks, event.resolveAnchor),
      ),
    )
  }

  if (ctx.registerSaveParticipant) {
    cleanups.push(
      ctx.registerSaveParticipant({
        flush: async (reason, docPath) => {
          if (reason === 'doc-close' && docPath !== undefined) {
            overlayStore.clearUnsavedAnchorEdits(docPath)
          }
          const [overlayOk, inlineRes] = await Promise.all([
            overlayStore.flushAll(docPath),
            inlineStore.flushAll(docPath),
          ])
          return overlayOk && inlineRes.ok
        },
      }),
    )
  }

  if (ctx.onActiveFileChange) {
    cleanups.push(ctx.onActiveFileChange(() => syncActionState()))
  }

  if (ctx.onWorkspaceChange) {
    cleanups.push(
      ctx.onWorkspaceChange(() => {
        overlayStore.resetForWorkspace()
        inlineStore.resetForWorkspace()
        inlineTargetsByDoc.clear()
        pendingAutoFocusPath = null
        ctx.setEditorActionState?.('toggle-overlay', {
          resetDocs: true,
          active: false,
          title: '整页手写',
        })
        syncStatusBar()
      }),
    )
  }

  if (ctx.editor) {
    cleanups.push(
      ctx.editor.registerSlashCommand({
        id: 'ink-block',
        label: '手写画板块',
        hint: 'ink',
        keywords: ['ink', 'handwriting', 'draw', 'sketch', 'shouxie', '手写', '画板', '涂鸦'],
        run: insertInlineBlock,
      }),
    )

    if (ctx.editor.registerImageWidget) {
      cleanups.push(
        ctx.editor.registerImageWidget('ink-block', {
          match: info => isInkBlockImage(info.alt, info.rawUrl),
          mount: (container, info) => mountInlineInkBlock(container, info, { ctx, toolStore, controller, inlineStore }),
        }),
      )
    }

    if (ctx.editor.registerOverlay) {
      cleanups.push(
        ctx.editor.registerOverlay('page-ink', {
          modes: ['edit', 'preview'],
          mount: (container, overlayCtx) =>
            mountPageInkOverlay(container, overlayCtx, { ctx, overlayStore, toolStore, controller }),
        }),
      )
    }
  }

  syncActionState()

  ctx.onDispose(async () => {
    try {
      await inlineStore.flushAll()
    } catch (error) {
      logPluginWarn('dispose.flushInline', error)
    }
    try {
      await overlayStore.flushAll()
    } catch (error) {
      logPluginWarn('dispose.flushOverlay', error)
    }
    statusItem?.dispose()
    statusItem = null
    for (const fn of cleanups.reverse()) {
      try {
        fn?.()
      } catch (error) {
        logPluginWarn('dispose.cleanup', error)
      }
    }
  })
}
