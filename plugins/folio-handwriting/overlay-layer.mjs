/**
 * Full-page transparent ink overlay for Folio notes (synced across Edit & Preview modes).
 *
 * Phase 1 Hybrid Ink Architecture:
 * - Canvas is pure renderer (`pointer-events: none`); capture-phase pointer routing on `scrollEl`
 *   lets stylus write/circle anywhere while mouse selects text, clicks links, and keyboard/IME types Markdown.
 * - Anchored `v: 2` stroke groups (`block`, `margin`, `page`, plus read-compatible `legacy-page` for `v: 1`):
 *   strokes track Markdown source ranges via live transaction mapping (`changes.mapPos`) and 3-tier
 *   re-anchoring with disambiguation (`resolved` | `not_rendered` | `ambiguous` | `deleted`).
 * - Preserves all P0/P1 data-safety invariants: 16 MiB parity, strict state machine, non-destructive
 *   `v: 1` backup before first upgrade, optimistic concurrency `.conflict-*` backups, and dirty retention.
 */

import {
  classifyPointerInput,
  computeSamplePressure,
  computeStrokeBBox,
  hitTestStroke,
  isDarkTheme,
  makeStrokeId,
  renderStroke,
  renderStrokes,
  round2,
  sizeForTool,
} from './ink-engine.mjs'
import {
  GroupHistory,
  applyDocumentChangeToLiveAnchors,
  blockMatchesAnchorExact,
  cloneAnchor,
  computeFreeformExtraBottom,
  computeGroupProjection,
  computeHorizontalOverflow,
  computeMaxInkBottomDocY,
  computeProjectedGroupCanvasBBox,
  convertViewportStrokeToGroupLocal,
  countGroupStrokes,
  sameHeadingPath,
  selectTargetGroupForStroke,
  unprojectPoint,
} from './overlay-anchors.mjs'
import {
  conflictCopyPath,
  decodeOverlayJsonResult,
  encodeOverlayJson,
  legacyOverlayPathForNote,
  overlayPathForNote,
  v1BackupPath,
} from './svg-codec.mjs'
import { createHandwritingDock } from './toolbar.mjs'

const SAVE_DEBOUNCE_MS = 600
const ERASE_SAMPLE_MIN_DIST_SQ = 6.25 // 2.5px squared to skip redundant coalesced eraser samples
const TOUCH_SCROLL_SLOP_PX = 4
const TOUCH_INERTIA_MIN_VEL = 0.18
const TOUCH_INERTIA_MAX_VEL = 2.4
const TOUCH_INERTIA_STOP_VEL = 0.04
const TOUCH_INERTIA_DECAY = 0.94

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

function describeDecodeError(reason, version) {
  if (reason === 'unsupported_version') {
    return `整页手写文件版本（${String(version ?? '未知')}）不受当前插件支持，已只读保护原文件`
  }
  if (reason === 'invalid_kind') return '整页手写文件类型标识无效，已保护原文件不被覆盖'
  if (reason === 'invalid_strokes') return '整页手写文件包含无效笔迹结构，已保护原文件不被覆盖'
  return '整页手写文件已损坏，无法解析，已保护原文件不被覆盖'
}

function describeReadError(err) {
  const code = errorCodeOf(err)
  if (code === 'too_large') return '整页手写文件超过读取大小限制，已保护原文件不被覆盖'
  if (code === 'read_only') return '没有读取整页手写文件的权限，已保护原文件不被覆盖'
  const msg = err instanceof Error ? err.message : String(err)
  return `读取整页手写文件失败（${msg}），已保护原文件不被覆盖`
}

function isElementHidden(el) {
  if (!el.isConnected) return true
  if (el.closest('[hidden]') !== null) return true
  let cur = el
  while (cur) {
    if (cur.style && cur.style.display === 'none') return true
    if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
      if (window.getComputedStyle(cur).display === 'none') return true
    }
    cur = cur.parentElement
  }
  return false
}

function getContentBox(contentEl) {
  const rect = contentEl.getBoundingClientRect()
  const cs = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function'
    ? window.getComputedStyle(contentEl)
    : null
  const padL = cs ? (parseFloat(cs.paddingLeft) || 0) : 0
  const padR = cs ? (parseFloat(cs.paddingRight) || 0) : 0
  const padT = cs ? (parseFloat(cs.paddingTop) || 0) : 0
  const padB = cs ? (parseFloat(cs.paddingBottom) || 0) : 0
  return {
    left: rect.left + padL,
    top: rect.top + padT,
    width: Math.max(1, rect.width - padL - padR),
    height: Math.max(1, rect.height - padT - padB),
  }
}

function isOnNativeScrollbar(scrollEl, clientX, clientY) {
  const r = scrollEl.getBoundingClientRect()
  const hasVScroll = scrollEl.offsetWidth > scrollEl.clientWidth
  const hasHScroll = scrollEl.offsetHeight > scrollEl.clientHeight
  if (hasVScroll && clientX >= r.left + scrollEl.clientLeft + scrollEl.clientWidth) return true
  if (hasHScroll && clientY >= r.top + scrollEl.clientTop + scrollEl.clientHeight) return true
  return false
}

function toElement(target) {
  if (target instanceof Element) return target
  if (target instanceof Node && target.parentElement instanceof Element) return target.parentElement
  return null
}

function isExcludedOverlayTarget(target, pointerType) {
  const el = toElement(target)
  if (el === null) return false
  // Plugin chrome, inline ink blocks, dialogs/menus/popovers ALWAYS own their own events
  if (
    el.closest(
      '.folio-hw-dock, .folio-hw-banner, .folio-hw-anchor-bar, .folio-hw-margin-peek, .folio-hw-block, [role="dialog"], [aria-modal="true"], [role="menu"], .cm-tooltip',
    ) !== null
  ) {
    return true
  }
  // In mouse-draw (`all`) mode, keep buttons/inputs/selects clickable inside widgets
  if (pointerType === 'mouse' && el.closest('button, input, textarea, select, .cm-lp-widget-btn') !== null) {
    return true
  }
  return false
}

function hasStylusTouchInEvent(e) {
  const lists = [e.touches, e.changedTouches]
  for (const list of lists) {
    if (!list) continue
    for (let i = 0; i < list.length; i++) {
      if (list[i]?.touchType === 'stylus') return true
    }
  }
  return false
}

function makeActiveLiveState(block) {
  return {
    from: block.from,
    to: block.to,
    deletedInSession: false,
    deletedRange: null,
    excludedSiblings: [],
    restoredRange: null,
    resolvedBlock: block,
  }
}

function buildAnchorResolveInput(anchor) {
  return {
    blockType: anchor.blockType,
    ...(anchor.orphaned === true ? { orphaned: true } : {}),
    ...(anchor.orphanMeta ? { orphanMeta: anchor.orphanMeta } : {}),
    source: anchor.source,
  }
}

function buildResolveOptionsFromLive(live) {
  if (!live) return undefined
  return {
    liveRange: { from: live.from, to: live.to },
    deletedInSession: live.deletedInSession === true,
    deletedRange: live.deletedRange ?? null,
    restoredRange: live.restoredRange ?? null,
    excludedRanges: Array.isArray(live.excludedSiblings) ? live.excludedSiblings : null,
  }
}

function sourceFromBlock(blk) {
  return {
    from: blk.from,
    to: blk.to,
    exact: blk.exact,
    prefix: blk.prefix,
    suffix: blk.suffix,
    ...(Array.isArray(blk.headingPath) && blk.headingPath.length > 0 ? { headingPath: [...blk.headingPath] } : {}),
  }
}

function sameOrphanMeta(a, b) {
  if (!a && !b) return true
  if (!a || !b) return false
  if (a.deletedFrom !== b.deletedFrom || a.deletedTo !== b.deletedTo || a.remainingCount !== b.remainingCount) {
    return false
  }
  const ra = Array.isArray(a.excludedRanges) ? a.excludedRanges : []
  const rb = Array.isArray(b.excludedRanges) ? b.excludedRanges : []
  if (ra.length !== rb.length) return false
  for (let i = 0; i < ra.length; i++) {
    if (ra[i].from !== rb[i].from || ra[i].to !== rb[i].to) return false
  }
  return true
}

function buildOrphanMeta(anchor, live, blocks) {
  const matchingBlocks = blocks.filter(b => blockMatchesAnchorExact(b, anchor))
  const excludedRanges = matchingBlocks.map(b => ({ from: b.from, to: b.to }))
  const deletedFrom = live?.deletedRange
    ? live.deletedRange.from
    : (anchor.orphanMeta ? anchor.orphanMeta.deletedFrom : anchor.source.from)
  const deletedTo = live?.deletedRange
    ? live.deletedRange.to
    : (anchor.orphanMeta ? anchor.orphanMeta.deletedTo : anchor.source.from)
  return {
    deletedFrom,
    deletedTo,
    excludedRanges,
    remainingCount: matchingBlocks.length,
  }
}

function fallbackResolveAnchorOnSave(anchor, blocks, opts) {
  const inSessionDeleted = opts?.deletedInSession === true
  const hasSessionState = opts?.deletedInSession !== undefined
  const persistedOrphan = !hasSessionState && anchor.orphaned === true
  if (inSessionDeleted || persistedOrphan) {
    const rr = opts?.restoredRange
    if (rr && rr.from < rr.to) {
      const restored = blocks.find(
        b => b.blockType === anchor.blockType && b.from === rr.from && b.to === rr.to && blockMatchesAnchorExact(b, anchor),
      )
      if (restored) return { status: 'matched', block: restored }
    }
    return { status: 'deleted' }
  }
  const live = opts?.liveRange
  if (live && live.from < live.to) {
    const exactLive = blocks.find(
      b => b.blockType === anchor.blockType && b.from === live.from && b.to === live.to,
    )
    if (exactLive) return { status: 'matched', block: exactLive }
  }
  const exactSaved = blocks.find(
    b => b.blockType === anchor.blockType && b.from === anchor.source.from && b.to === anchor.source.to,
  )
  if (exactSaved) return { status: 'matched', block: exactSaved }
  return { status: 'deleted' }
}

/**
 * Shared per-note overlay document state so Edit and Preview views share live anchored groups,
 * undo history, live transaction ranges, visibility toggle, version metadata, and safe persistence.
 */
export class OverlayDocStore {
  constructor(ctx, inkIo) {
    this.ctx = ctx
    this.inkIo = inkIo
    this.docs = new Map()
  }

  peek(docPath) {
    return this.docs.get(docPath) ?? null
  }

  isWriting(docPath) {
    return this.docs.get(docPath)?.writing === true
  }

  canEdit(docPath) {
    const rec = this.docs.get(docPath)
    return rec !== undefined && rec.status === 'ready'
  }

  getOrCreate(docPath) {
    let rec = this.docs.get(docPath)
    if (!rec) {
      const canonicalPath = overlayPathForNote(docPath)
      rec = {
        docPath,
        workspaceKey: this.ctx.workspaceKey?.() ?? null,
        overlayPath: canonicalPath,
        canonicalPath,
        legacyPath: legacyOverlayPathForNote(docPath),
        migratedFromLegacyPath: null,
        legacyMtimeMs: null,
        loadedVersion: null,
        rawV1Content: null,
        v1BackupWritten: false,
        history: new GroupHistory([]),
        liveAnchors: new Map(), // groupId -> { from, to, deletedInSession, resolvedBlock }
        lastEditDomain: 'ink', // 'ink' | 'text'
        refWidth: 720,
        refWidthLocked: false,
        sidecarExists: false,
        mtimeMs: null,
        status: 'idle', // 'idle' | 'loading' | 'ready' | 'error' | 'conflict'
        errorCode: null,
        errorMessage: null,
        saveError: null,
        conflictCopyPath: null,
        visible: true,
        writing: false,
        loaded: false,
        loading: null,
        dirty: false,
        anchorDirty: false,
        inFlightFlush: null,
        saveTimer: null,
        refCount: 0,
        evictTimer: null,
        listeners: new Set(),
      }
      this.docs.set(docPath, rec)
    }
    return rec
  }

  retain(docPath) {
    const rec = this.getOrCreate(docPath)
    if (rec.evictTimer !== null) {
      clearTimeout(rec.evictTimer)
      rec.evictTimer = null
    }
    rec.refCount += 1
    return rec
  }

  release(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return
    rec.refCount = Math.max(0, rec.refCount - 1)
    if (rec.refCount === 0 && rec.evictTimer === null) {
      // Defer eviction briefly so multi-commit Edit <-> Preview swaps preserve writing mode and undo history.
      rec.evictTimer = setTimeout(() => {
        rec.evictTimer = null
        if (this.docs.get(docPath) !== rec || rec.refCount > 0) return
        const sameWorkspace = (this.ctx.workspaceKey?.() ?? null) === rec.workspaceKey
        const cleanup = () => {
          if (this.docs.get(docPath) !== rec || rec.refCount > 0) return
          // Never discard records with unsaved edits, pending unsaved doc-anchor mappings, failed saves, or conflicts.
          if (sameWorkspace && (rec.dirty || rec.anchorDirty || rec.saveError !== null || rec.status === 'conflict')) return
          this.docs.delete(docPath)
        }
        if (rec.saveTimer !== null) {
          clearTimeout(rec.saveTimer)
          rec.saveTimer = null
        }
        if (sameWorkspace && (rec.dirty || rec.inFlightFlush !== null)) {
          void this.flush(docPath).finally(cleanup)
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
      rec.anchorDirty = false
    }
    this.docs.clear()
  }

  clearUnsavedAnchorEdits(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return
    rec.anchorDirty = false
    rec.liveAnchors.clear()
  }

  subscribe(docPath, fn) {
    const rec = this.getOrCreate(docPath)
    rec.listeners.add(fn)
    return () => {
      rec.listeners.delete(fn)
    }
  }

  notify(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return
    for (const fn of [...rec.listeners]) {
      try {
        fn(rec)
      } catch (error) {
        logPluginWarn('overlayStore.notify', error)
      }
    }
  }

  #hydrateDecoded(rec, decoded, rawContent) {
    rec.loadedVersion = decoded.doc.v
    rec.rawV1Content = decoded.doc.v === 1 ? rawContent : null
    rec.v1BackupWritten = false
    rec.refWidth = decoded.doc.refWidth
    rec.refWidthLocked = countGroupStrokes(decoded.doc.groups) > 0
    rec.liveAnchors.clear()
    rec.anchorDirty = false
    rec.history.resetGroups(decoded.doc.groups)
    rec.status = 'ready'
    rec.loaded = true
  }

  async ensureLoaded(docPath, options = {}) {
    const rec = this.getOrCreate(docPath)
    if (options.force !== true) {
      if (rec.status === 'ready' || rec.status === 'error' || rec.status === 'conflict') return rec
      if (rec.loading) return rec.loading
    }
    const originWsKey = rec.workspaceKey
    rec.status = 'loading'
    rec.loaded = false
    rec.errorCode = null
    rec.errorMessage = null
    this.notify(docPath)

    const loadTask = (async () => {
      try {
        // 1. Try canonical collision-free path first
        const res = await this.inkIo.readText(rec.canonicalPath, originWsKey, { withMeta: true })
        if (this.docs.get(docPath) !== rec || (this.ctx.workspaceKey?.() ?? null) !== originWsKey) return rec
        if (res?.exists === true) {
          const decoded = decodeOverlayJsonResult(res.content)
          if (!decoded.ok) {
            rec.status = 'error'
            rec.errorCode = decoded.reason
            rec.errorMessage = describeDecodeError(decoded.reason, decoded.version)
            return rec
          }
          if (decoded.doc.docPath !== '' && decoded.doc.docPath !== docPath) {
            rec.status = 'error'
            rec.errorCode = 'ownership_mismatch'
            rec.errorMessage = `手写文件归属于「${decoded.doc.docPath}」，与当前笔记不一致，已保护原文件`
            return rec
          }
          rec.overlayPath = rec.canonicalPath
          rec.sidecarExists = true
          rec.mtimeMs = typeof res.mtimeMs === 'number' ? res.mtimeMs : null
          rec.migratedFromLegacyPath = null
          rec.legacyMtimeMs = null
          this.#hydrateDecoded(rec, decoded, res.content)
          return rec
        }

        // 2. Canonical path genuinely does not exist -> check legacy `<stem>.overlay.ink.json` safely
        if (rec.legacyPath !== rec.canonicalPath) {
          const legacyRes = await this.inkIo.readText(rec.legacyPath, originWsKey, { withMeta: true })
          if (this.docs.get(docPath) !== rec || (this.ctx.workspaceKey?.() ?? null) !== originWsKey) return rec
          if (legacyRes?.exists === true) {
            const decoded = decodeOverlayJsonResult(legacyRes.content)
            if (!decoded.ok) {
              rec.status = 'error'
              rec.errorCode = decoded.reason
              rec.errorMessage = describeDecodeError(decoded.reason, decoded.version)
              return rec
            }
            if (decoded.doc.docPath === '') {
              rec.status = 'error'
              rec.errorCode = 'ownership_ambiguous'
              rec.errorMessage = `检测到未标记归属的旧版手写文件（${rec.legacyPath}），已保护原件以防误覆盖`
              return rec
            }
            if (decoded.doc.docPath === docPath) {
              rec.overlayPath = rec.canonicalPath
              rec.migratedFromLegacyPath = rec.legacyPath
              rec.legacyMtimeMs = typeof legacyRes.mtimeMs === 'number' ? legacyRes.mtimeMs : null
              rec.sidecarExists = false
              rec.mtimeMs = null
              this.#hydrateDecoded(rec, decoded, legacyRes.content)
              return rec
            }
            // Legacy file belongs to a different sibling note — leave untouched.
          }
        }

        // 3. Confirmed genuinely missing — safe to initialize empty overlay
        rec.overlayPath = rec.canonicalPath
        rec.sidecarExists = false
        rec.mtimeMs = null
        rec.migratedFromLegacyPath = null
        rec.legacyMtimeMs = null
        rec.loadedVersion = null
        rec.rawV1Content = null
        rec.v1BackupWritten = false
        rec.liveAnchors.clear()
        rec.anchorDirty = false
        rec.history.resetGroups([])
        rec.refWidthLocked = false
        rec.status = 'ready'
        rec.loaded = true
        return rec
      } catch (error) {
        if (this.docs.get(docPath) !== rec || (this.ctx.workspaceKey?.() ?? null) !== originWsKey) return rec
        logPluginWarn(`overlayStore.ensureLoaded(${docPath})`, error)
        rec.status = 'error'
        rec.errorCode = errorCodeOf(error) || 'read_error'
        rec.errorMessage = describeReadError(error)
        return rec
      } finally {
        if (rec.loading === loadTask) rec.loading = null
        this.notify(docPath)
      }
    })()

    rec.loading = loadTask
    return loadTask
  }

  async retryLoad(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return null
    rec.loaded = false
    rec.loading = null
    return this.ensureLoaded(docPath, { force: true })
  }

  async reloadFromDisk(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return null
    if (rec.saveTimer !== null) {
      clearTimeout(rec.saveTimer)
      rec.saveTimer = null
    }
    rec.dirty = false
    rec.anchorDirty = false
    rec.saveError = null
    rec.conflictCopyPath = null
    rec.loaded = false
    rec.loading = null
    return this.ensureLoaded(docPath, { force: true })
  }

  markDirty(docPath, refWidth) {
    const rec = this.docs.get(docPath)
    if (!rec || rec.status !== 'ready') return false
    if (!rec.refWidthLocked && countGroupStrokes(rec.history.groups) > 0 && typeof refWidth === 'number' && refWidth > 200) {
      rec.refWidth = Math.round(refWidth)
      rec.refWidthLocked = true
    }
    rec.dirty = true
    rec.saveError = null
    this.notify(docPath)
    if (rec.saveTimer !== null) clearTimeout(rec.saveTimer)
    rec.saveTimer = setTimeout(() => {
      void this.flush(docPath)
    }, SAVE_DEBOUNCE_MS)
    return true
  }

  #prepareGroupsForSave(rec) {
    return rec.history.groups.map(g => {
      if (!g.anchor || (g.anchor.kind !== 'block' && g.anchor.kind !== 'margin')) return g
      const live = rec.liveAnchors.get(g.id)
      if (!live) return g
      if (live.deletedInSession) {
        const excludedRanges = Array.isArray(live.excludedSiblings)
          ? live.excludedSiblings.map(r => ({ from: r.from, to: r.to }))
          : (g.anchor.orphanMeta?.excludedRanges ?? [])
        const orphanMeta = {
          deletedFrom: live.deletedRange?.from ?? g.anchor.orphanMeta?.deletedFrom ?? g.anchor.source.from,
          deletedTo: live.deletedRange?.to ?? g.anchor.orphanMeta?.deletedTo ?? g.anchor.source.from,
          excludedRanges,
          remainingCount: excludedRanges.length,
        }
        return {
          ...g,
          anchor: {
            ...g.anchor,
            orphaned: true,
            orphanMeta,
          },
        }
      }
      if (!live.resolvedBlock) return g
      const blk = live.resolvedBlock
      const { orphaned: _cleared, orphanMeta: _clearedMeta, ...baseAnchor } = g.anchor
      return {
        ...g,
        anchor: {
          ...baseAnchor,
          source: sourceFromBlock(blk),
        },
      }
    })
  }

  /**
   * Synchronizes affected `block` / `margin` anchors onto disk strictly after the Markdown
   * document itself has been successfully saved (never called on pure scroll/resize/preview reflow).
   * Uses the host's unified `resolveAnchor` (same `resolveAnchorInBlocks` used by runtime and reopen)
   * so runtime, save, and reopen decisions can never diverge.
   */
  async syncAnchorsOnDocumentSave(docPath, _savedText, getBlocks, resolveAnchor) {
    const rec = this.docs.get(docPath)
    if (!rec || rec.status !== 'ready') return true
    const hasAnchoredGroups = rec.history.groups.some(
      g => g.anchor && (g.anchor.kind === 'block' || g.anchor.kind === 'margin'),
    )
    if (!hasAnchoredGroups) {
      rec.anchorDirty = false
      return true
    }

    const blocks = typeof getBlocks === 'function' ? getBlocks() : []
    const resolveFn =
      typeof resolveAnchor === 'function'
        ? resolveAnchor
        : (anchor, opts) => fallbackResolveAnchorOnSave(anchor, blocks, opts)
    const updatedAnchorsById = new Map()
    let anyDiskChange = false

    for (const g of rec.history.groups) {
      if (!g.anchor || (g.anchor.kind !== 'block' && g.anchor.kind !== 'margin')) continue
      const live = rec.liveAnchors.get(g.id) ?? null
      const prevSrc = g.anchor.source
      const wasOrphaned = g.anchor.orphaned === true
      const match = resolveFn(buildAnchorResolveInput(g.anchor), buildResolveOptionsFromLive(live))

      if (match.status === 'matched') {
        const matchedBlock = match.block
        const srcChanged =
          matchedBlock.from !== prevSrc.from
          || matchedBlock.to !== prevSrc.to
          || matchedBlock.exact !== prevSrc.exact
          || matchedBlock.prefix !== prevSrc.prefix
          || matchedBlock.suffix !== prevSrc.suffix
          || !sameHeadingPath(matchedBlock.headingPath, prevSrc.headingPath)
        if (srcChanged || wasOrphaned || g.anchor.orphanMeta !== undefined) {
          const { orphaned: _cleared, orphanMeta: _clearedMeta, ...baseAnchor } = g.anchor
          const nextAnchor = {
            ...baseAnchor,
            source: sourceFromBlock(matchedBlock),
          }
          g.anchor = nextAnchor
          updatedAnchorsById.set(g.id, nextAnchor)
          anyDiskChange = true
        }
        rec.liveAnchors.set(g.id, makeActiveLiveState(matchedBlock))
        continue
      }

      if (match.status === 'deleted') {
        const nextMeta = buildOrphanMeta(g.anchor, live, blocks)
        rec.liveAnchors.set(g.id, {
          from: nextMeta.deletedFrom,
          to: nextMeta.deletedTo,
          deletedInSession: true,
          deletedRange: { from: nextMeta.deletedFrom, to: nextMeta.deletedTo },
          excludedSiblings: nextMeta.excludedRanges.map(r => ({ from: r.from, to: r.to })),
          restoredRange: null,
          resolvedBlock: null,
        })
        if (!wasOrphaned || !sameOrphanMeta(g.anchor.orphanMeta, nextMeta)) {
          const nextAnchor = {
            ...g.anchor,
            orphaned: true,
            orphanMeta: nextMeta,
          }
          g.anchor = nextAnchor
          updatedAnchorsById.set(g.id, nextAnchor)
          anyDiskChange = true
        }
      }
    }

    // Keep ink undo/redo snapshots aligned with saved Markdown anchors so ink Undo never reverts saved doc offsets
    if (updatedAnchorsById.size > 0) {
      const syncStack = stack => {
        for (const snap of stack) {
          for (const g of snap) {
            const nextAnchor = updatedAnchorsById.get(g.id)
            if (nextAnchor) g.anchor = cloneAnchor(nextAnchor)
          }
        }
      }
      syncStack(rec.history.undoStack)
      syncStack(rec.history.redoStack)
    }

    rec.anchorDirty = false
    if (!anyDiskChange) return true

    rec.dirty = true
    rec.saveError = null
    this.notify(docPath)
    return this.flush(docPath)
  }

  #encodeCurrentOverlay(rec) {
    const groups = this.#prepareGroupsForSave(rec)
    const hasAnchoredV2 = groups.some(g => g.anchor?.kind !== 'legacy-page')
    // Keep pure legacy-only v1 edits compact v1 unless upgraded to v2 groups
    if (!hasAnchoredV2 && rec.loadedVersion === 1) {
      return {
        version: 1,
        json: encodeOverlayJson({
          docPath: rec.docPath,
          refWidth: rec.refWidth,
          strokes: groups.flatMap(g => g.strokes),
        }),
      }
    }
    return {
      version: 2,
      json: encodeOverlayJson({
        docPath: rec.docPath,
        refWidth: rec.refWidth,
        groups,
      }),
    }
  }

  async #handleConflict(rec, localJson) {
    const backupPath = conflictCopyPath(rec.canonicalPath)
    let savedBackup = null
    try {
      const res = await this.inkIo.writeText(backupPath, localJson, rec.workspaceKey, {
        createExclusive: true,
        withMeta: true,
      })
      if (res?.ok && !res?.skipped) savedBackup = backupPath
    } catch (backupErr) {
      logPluginWarn(`overlayStore.conflictBackup(${rec.docPath})`, backupErr)
    }
    rec.status = 'conflict'
    rec.dirty = false
    rec.conflictCopyPath = savedBackup
    rec.saveError = null
    rec.errorCode = 'conflict'
    rec.errorMessage = savedBackup
      ? `整页手写文件已在外部修改，原文件已保留，本次笔迹已另存为 ${savedBackup}`
      : '整页手写文件已在外部修改，已停止覆盖以保护原文件（本地笔迹暂留在内存中）'
    this.ctx.notify(rec.errorMessage, 'warning')
    this.notify(rec.docPath)
  }

  async flush(docPath) {
    const rec = this.docs.get(docPath)
    if (!rec) return true
    if (rec.saveTimer !== null) {
      clearTimeout(rec.saveTimer)
      rec.saveTimer = null
    }
    if (rec.status !== 'ready') {
      return rec.status !== 'conflict' && !rec.dirty && rec.saveError === null
    }
    if (rec.inFlightFlush !== null) {
      const prevOk = await rec.inFlightFlush
      if (this.docs.get(docPath) !== rec) return true
      if (!rec.dirty) return prevOk && rec.saveError === null && rec.status === 'ready'
    }
    if (!rec.dirty) return rec.saveError === null

    let ok = true
    const run = (async () => {
      while (rec.dirty) {
        if (rec.status !== 'ready') {
          ok = false
          return false
        }
        if ((this.ctx.workspaceKey?.() ?? null) !== rec.workspaceKey) {
          rec.dirty = false
          return true
        }
        rec.dirty = false
        try {
          if (countGroupStrokes(rec.history.groups) === 0) {
            if (rec.sidecarExists) {
              const res = await this.inkIo.deleteFile(
                rec.canonicalPath,
                rec.workspaceKey,
                rec.mtimeMs === null ? {} : { expectedMtimeMs: rec.mtimeMs },
              )
              if (!res?.skipped) {
                rec.sidecarExists = false
                rec.mtimeMs = null
              }
            }
            if (rec.migratedFromLegacyPath !== null) {
              await this.inkIo.deleteFile(
                rec.migratedFromLegacyPath,
                rec.workspaceKey,
                rec.legacyMtimeMs === null ? {} : { expectedMtimeMs: rec.legacyMtimeMs },
              )
              rec.migratedFromLegacyPath = null
              rec.legacyMtimeMs = null
            }
            rec.saveError = null
          } else {
            const encoded = this.#encodeCurrentOverlay(rec)

            // Before first upgrade from on-disk v1 -> v2, create a recoverable v1 backup copy first
            if (
              encoded.version === 2
              && rec.loadedVersion === 1
              && rec.rawV1Content !== null
              && !rec.v1BackupWritten
            ) {
              const bakPath = v1BackupPath(rec.canonicalPath)
              try {
                await this.inkIo.writeText(bakPath, rec.rawV1Content, rec.workspaceKey, {
                  createExclusive: true,
                  withMeta: true,
                })
                rec.v1BackupWritten = true
              } catch (bakErr) {
                if (errorCodeOf(bakErr) === 'exists') {
                  rec.v1BackupWritten = true
                } else {
                  throw bakErr
                }
              }
            }

            const writeOpts = {
              withMeta: true,
              ...(rec.mtimeMs !== null
                ? { expectedMtimeMs: rec.mtimeMs }
                : rec.sidecarExists
                  ? {}
                  : { createExclusive: true }),
            }
            let res
            try {
              res = await this.inkIo.writeText(rec.canonicalPath, encoded.json, rec.workspaceKey, writeOpts)
            } catch (writeErr) {
              if (isConflictError(writeErr)) {
                await this.#handleConflict(rec, encoded.json)
                ok = false
                return false
              }
              throw writeErr
            }
            if (!res?.skipped) {
              rec.sidecarExists = true
              rec.loadedVersion = encoded.version
              rec.mtimeMs = typeof res?.mtimeMs === 'number' ? res.mtimeMs : rec.mtimeMs
              rec.saveError = null
              if (rec.migratedFromLegacyPath !== null) {
                const legacyToClean = rec.migratedFromLegacyPath
                const legacyMtime = rec.legacyMtimeMs
                rec.migratedFromLegacyPath = null
                rec.legacyMtimeMs = null
                void this.inkIo
                  .deleteFile(legacyToClean, rec.workspaceKey, legacyMtime === null ? {} : { expectedMtimeMs: legacyMtime })
                  .catch(err => logPluginWarn(`overlayStore.cleanupLegacy(${legacyToClean})`, err))
              }
            }
          }
        } catch (error) {
          if (isConflictError(error)) {
            const encoded = this.#encodeCurrentOverlay(rec)
            await this.#handleConflict(rec, encoded.json)
            ok = false
            return false
          }
          rec.dirty = true
          const msg = error instanceof Error ? error.message : String(error)
          rec.saveError = `保存整页手写失败：${msg}`
          logPluginWarn(`overlayStore.flush(${docPath})`, error)
          this.ctx.notify(rec.saveError, 'error')
          this.notify(docPath)
          ok = false
          return false
        }
      }
      this.notify(docPath)
      return true
    })()

    rec.inFlightFlush = run
    try {
      ok = await run
    } finally {
      if (rec.inFlightFlush === run) rec.inFlightFlush = null
    }
    return ok
  }

  async flushAll(targetDocPath) {
    let allOk = true
    const paths = targetDocPath !== undefined ? [targetDocPath] : [...this.docs.keys()]
    for (const docPath of paths) {
      const ok = await this.flush(docPath)
      if (!ok) allOk = false
    }
    return allOk
  }

  setWriting(docPath, writing) {
    const rec = this.getOrCreate(docPath)
    if (rec.writing === writing) return
    rec.writing = writing
    if (writing) rec.visible = true
    if (!writing && rec.dirty && rec.status === 'ready') void this.flush(docPath)
    this.notify(docPath)
  }

  toggleWriting(docPath) {
    const rec = this.getOrCreate(docPath)
    this.setWriting(docPath, !rec.writing)
    return rec.writing
  }

  toggleVisibility(docPath) {
    const rec = this.getOrCreate(docPath)
    rec.visible = !rec.visible
    if (!rec.visible && rec.writing) rec.writing = false
    this.notify(docPath)
    return rec.visible
  }
}

export function mountPageInkOverlay(container, overlayCtx, deps) {
  const { ctx, overlayStore, toolStore, controller } = deps
  const { docPath, scrollEl, contentEl, anchors } = overlayCtx
  const rec = overlayStore.retain(docPath)

  let disposed = false
  let rafId = null
  let activeStroke = null // live stroke in fixed content-box coordinates during pointer capture
  let activeStrokeOrigin = null // { left, top } of contentBox at pointerdown
  let activeStrokeHostRect = null // hostRect at pointerdown (avoids per-frame DOM reads while drawing)
  let activeStrokeId = null
  let erasingPointerId = null
  let erasedAny = false
  let preEraseGroups = null
  let eraseSession = null // cached visible group projections & canvas bboxes during active erase drag
  let staticDirty = true
  let staticCanvasSynced = false
  let lastUnpannedMap = new Map() // groupId -> unpanned projection from last static render
  let lastHostRect = null
  let lastContentBox = null
  let lastRenderDpr = 1
  let appliedExtraBottom = 0
  let nativeScrollbarDragging = false
  let lastNonBottomScrollTs = 0
  let touchStartedAtBottom = false
  let touchBottomOverscroll = 0
  let pendingInkExpandCheck = false
  let suppressClickUntil = 0
  let panX = 0
  let lastOverflow = { hasOverflow: false, rightOverflowPx: 0, leftOverflowPx: 0 }
  let lastAnchorAlertSig = ''
  let penShieldActive = false
  let seenPenHover = false
  let captureTarget = null
  let touchScrolling = false
  let touchScrollMoved = false
  let touchScrollStart = null
  let lastTouchCenter = null
  let lastTouchMoveTs = 0
  let touchVelX = 0
  let touchVelY = 0
  let inertiaRafId = null
  const activePenIds = new Set()
  const activeTouchMap = new Map()

  // Flush any pending inline SVG edits when entering Preview mode so rendered `<img>` sees latest strokes.
  if (overlayCtx.mode === 'preview') {
    void controller.flushInlineBlocksForDoc(docPath).then(flushed => {
      if (!flushed || disposed) return
      const imgs = contentEl.querySelectorAll('img[src*="/api/workspace-file"]')
      for (const img of imgs) {
        const src = img.getAttribute('src')
        if (!src) continue
        try {
          const parsed = new URL(src, window.location.origin)
          const targetPath = parsed.searchParams.get('path') ?? ''
          if (!/\.svg$/i.test(targetPath)) continue
          parsed.searchParams.set('_inkrev', String(Date.now()))
          img.setAttribute('src', `${parsed.pathname}${parsed.search}`)
        } catch (error) {
          logPluginWarn('preview.refreshSvg', error)
        }
      }
    })
  }

  const canvas = document.createElement('canvas')
  canvas.className = 'folio-hw-overlay-canvas'
  canvas.dataset['testid'] = `folio-hw-overlay-canvas-${overlayCtx.mode}`
  canvas.dataset['writing'] = String(rec.writing)
  container.append(canvas)

  // Offscreen static backing canvas: caches all committed strokes so live 60/120Hz pen drawing
  // only blits one bitmap + renders the single active stroke (zero anchor resolves / zero full redraw).
  const staticCanvas = document.createElement('canvas')

  function invalidateStatic() {
    staticDirty = true
    staticCanvasSynced = false
    eraseSession = null
  }

  // Non-blocking status / error / conflict banner inside the overlay layer
  const banner = document.createElement('div')
  banner.className = 'folio-hw-banner'
  banner.setAttribute('role', 'status')
  banner.dataset['testid'] = 'folio-hw-overlay-banner'
  banner.hidden = true
  const bannerText = document.createElement('span')
  bannerText.className = 'folio-hw-banner-text'
  const bannerActions = document.createElement('div')
  bannerActions.className = 'folio-hw-banner-actions'
  banner.append(bannerText, bannerActions)
  container.append(banner)

  // Discoverable orphaned / ambiguous anchor recovery bar
  const anchorAlert = document.createElement('div')
  anchorAlert.className = 'folio-hw-anchor-bar'
  anchorAlert.setAttribute('role', 'status')
  anchorAlert.dataset['testid'] = 'folio-hw-anchor-alert'
  anchorAlert.hidden = true
  const anchorAlertText = document.createElement('span')
  anchorAlertText.className = 'folio-hw-banner-text'
  const anchorAlertActions = document.createElement('div')
  anchorAlertActions.className = 'folio-hw-banner-actions'
  anchorAlert.append(anchorAlertText, anchorAlertActions)
  container.append(anchorAlert)

  // Narrow-screen margin ink horizontal peek button
  const marginPeekBtn = document.createElement('button')
  marginPeekBtn.type = 'button'
  marginPeekBtn.className = 'folio-hw-margin-peek'
  marginPeekBtn.dataset['testid'] = 'folio-hw-margin-peek'
  marginPeekBtn.hidden = true
  marginPeekBtn.addEventListener('pointerdown', e => e.stopPropagation())
  marginPeekBtn.addEventListener('mousedown', e => {
    e.preventDefault()
    e.stopPropagation()
  })
  marginPeekBtn.addEventListener('click', e => {
    e.stopPropagation()
    if (panX !== 0) {
      panX = 0
    } else if (lastOverflow.rightOverflowPx > 0) {
      panX = -lastOverflow.rightOverflowPx
    } else if (lastOverflow.leftOverflowPx > 0) {
      panX = lastOverflow.leftOverflowPx
    }
    syncMarginPeekUi()
    invalidateStatic()
    scheduleRender()
  })
  container.append(marginPeekBtn)

  function makeBannerBtn(label, onClick, testId) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'folio-hw-banner-btn'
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

  function syncBanner() {
    if (rec.status === 'loading' && rec.writing) {
      banner.hidden = false
      banner.dataset['tone'] = 'info'
      bannerText.textContent = '正在加载整页手写墨迹，加载完成后可书写…'
      bannerActions.replaceChildren()
      return
    }
    if (rec.status === 'error' && (rec.writing || rec.errorMessage)) {
      banner.hidden = false
      banner.dataset['tone'] = 'error'
      bannerText.textContent = rec.errorMessage ?? '读取整页手写失败，已保护原文件'
      bannerActions.replaceChildren(
        makeBannerBtn('重试读取', () => void overlayStore.retryLoad(docPath), 'folio-hw-overlay-retry-load'),
      )
      return
    }
    if (rec.status === 'conflict') {
      banner.hidden = false
      banner.dataset['tone'] = 'warning'
      bannerText.textContent = rec.errorMessage ?? '检测到外部修改冲突，已保留双方数据'
      bannerActions.replaceChildren(
        makeBannerBtn('加载磁盘版本', () => void overlayStore.reloadFromDisk(docPath), 'folio-hw-overlay-reload'),
      )
      return
    }
    if (rec.saveError !== null) {
      banner.hidden = false
      banner.dataset['tone'] = 'error'
      bannerText.textContent = rec.saveError
      bannerActions.replaceChildren(
        makeBannerBtn('重试保存', () => void overlayStore.flush(docPath), 'folio-hw-overlay-retry-save'),
      )
      return
    }
    banner.hidden = true
  }

  function syncMarginPeekUi() {
    if (!rec.visible && !rec.writing) {
      marginPeekBtn.hidden = true
      return
    }
    if (panX !== 0) {
      marginPeekBtn.hidden = false
      marginPeekBtn.dataset['panned'] = 'true'
      marginPeekBtn.textContent = '复位页边视图'
      return
    }
    if (!lastOverflow.hasOverflow) {
      marginPeekBtn.hidden = true
      return
    }
    marginPeekBtn.hidden = false
    marginPeekBtn.dataset['panned'] = 'false'
    marginPeekBtn.textContent = lastOverflow.rightOverflowPx > 0 ? '查看右侧页边墨迹 →' : '← 查看左侧页边墨迹'
  }

  function resolveGroupInFrame(group, contentBox, hostRect, customPanX) {
    const anchor = group.anchor
    if (!anchor || anchor.kind === 'legacy-page' || anchor.kind === 'page') {
      return computeGroupProjection(group, null, contentBox, hostRect, customPanX)
    }
    if (!anchors) {
      return computeGroupProjection(group, { status: 'deleted' }, contentBox, hostRect, customPanX)
    }
    const live = rec.liveAnchors.get(group.id) ?? null
    const wasDeletedOrOrphaned = live ? live.deletedInSession === true : anchor.orphaned === true
    const resolved = anchors.resolve(
      buildAnchorResolveInput(anchor),
      buildResolveOptionsFromLive(live),
    )
    if (resolved.status === 'resolved') {
      // If previously marked deleted/orphaned and now restored (e.g. Undo or external restore), re-attach!
      if (wasDeletedOrOrphaned) rec.anchorDirty = true
      rec.liveAnchors.set(group.id, makeActiveLiveState(resolved.block))
    } else if (resolved.status === 'not_rendered' && resolved.block && wasDeletedOrOrphaned) {
      rec.anchorDirty = true
      rec.liveAnchors.set(group.id, makeActiveLiveState(resolved.block))
    }
    const proj = computeGroupProjection(group, resolved, contentBox, hostRect, customPanX)
    if (
      proj.status === 'resolved'
      && resolved.sourceMode !== true
      && proj.originViewportX !== null
      && proj.originViewportY !== null
    ) {
      group.fallbackOrigin = {
        x: round2(proj.originViewportX - contentBox.left),
        y: round2(proj.originViewportY - contentBox.top),
      }
    }
    return proj
  }

  function convertGroupToFreePage(groupId) {
    if (!overlayStore.canEdit(docPath)) return
    const idx = rec.history.groups.findIndex(g => g.id === groupId)
    if (idx < 0) return
    const prev = rec.history.groups[idx]
    const fb = prev.fallbackOrigin ?? { x: prev.referenceBounds?.x ?? 0, y: prev.referenceBounds?.y ?? 0 }
    const converted = {
      ...prev,
      anchor: { kind: 'page' },
      transform: 'translate',
      strokes: prev.strokes.map(st => {
        const pts = st.points.map(pt => ({ ...pt, x: round2(pt.x + fb.x), y: round2(pt.y + fb.y) }))
        return { ...st, points: pts, bbox: computeStrokeBBox(pts, st.size) }
      }),
      fallbackOrigin: { x: 0, y: 0 },
    }
    const next = rec.history.groups.slice()
    next[idx] = converted
    rec.liveAnchors.delete(groupId)
    rec.history.commitGroups(next)
    rec.lastEditDomain = 'ink'
    overlayStore.markDirty(docPath, getContentBox(contentEl).width)
    syncDock()
    invalidateStatic()
    scheduleRender()
  }

  function reattachAmbiguousGroup(groupId, candidateBlock) {
    if (!overlayStore.canEdit(docPath) || !anchors) return
    const idx = rec.history.groups.findIndex(item => item.id === groupId)
    if (idx < 0) return
    const prev = rec.history.groups[idx]
    if (!prev || !prev.anchor || (prev.anchor.kind !== 'block' && prev.anchor.kind !== 'margin')) return
    const { orphaned: _cleared, orphanMeta: _clearedMeta, ...baseAnchor } = prev.anchor
    const updated = {
      ...prev,
      anchor: {
        ...baseAnchor,
        blockType: candidateBlock.blockType,
        source: sourceFromBlock(candidateBlock),
      },
    }
    const next = rec.history.groups.slice()
    next[idx] = updated
    rec.liveAnchors.set(groupId, makeActiveLiveState(candidateBlock))
    rec.history.commitGroups(next)
    rec.lastEditDomain = 'ink'
    overlayStore.markDirty(docPath, getContentBox(contentEl).width)
    syncDock()
    invalidateStatic()
    scheduleRender()
  }

  function syncAnchorAlert(ambiguousList, deletedList) {
    if (!rec.visible && !rec.writing) {
      if (lastAnchorAlertSig !== 'hidden') {
        lastAnchorAlertSig = 'hidden'
        anchorAlert.hidden = true
      }
      return
    }
    if (ambiguousList.length === 0 && deletedList.length === 0) {
      if (lastAnchorAlertSig !== 'none') {
        lastAnchorAlertSig = 'none'
        anchorAlert.hidden = true
      }
      return
    }
    const sig = `${ambiguousList.map(x => `${x.group.id}:${x.candidates.length}`).join(',')}|${deletedList.map(g => g.id).join(',')}`
    if (sig === lastAnchorAlertSig) return
    lastAnchorAlertSig = sig
    anchorAlert.hidden = false
    anchorAlertActions.replaceChildren()

    if (ambiguousList.length > 0) {
      const first = ambiguousList[0]
      anchorAlert.dataset['tone'] = 'warning'
      anchorAlertText.textContent = `${ambiguousList.length} 组批注存在多个候选目标，已保留原笔迹`
      first.candidates.slice(0, 3).forEach((cand, idx) => {
        anchorAlertActions.append(
          makeBannerBtn(
            `关联第 ${idx + 1} 处`,
            () => reattachAmbiguousGroup(first.group.id, cand),
            `folio-hw-reattach-candidate-${idx + 1}`,
          ),
        )
      })
      anchorAlertActions.append(
        makeBannerBtn('改为自由笔迹', () => convertGroupToFreePage(first.group.id), 'folio-hw-keep-free'),
      )
      return
    }

    const firstDeleted = deletedList[0]
    anchorAlert.dataset['tone'] = 'info'
    anchorAlertText.textContent = `${deletedList.length} 组批注原目标已删除（笔迹已保留，撤销正文可恢复关联）`
    anchorAlertActions.append(
      makeBannerBtn('改为自由笔迹', () => convertGroupToFreePage(firstDeleted.id), 'folio-hw-keep-free'),
    )
  }

  const dock = createHandwritingDock(container, toolStore)

  const overlayTargetHandle = {
    kind: 'overlay',
    docPath,
    undo() {
      if (!overlayStore.canEdit(docPath)) return
      if (!rec.history.undo()) return
      rec.lastEditDomain = 'ink'
      overlayStore.markDirty(docPath, getContentBox(contentEl).width)
      invalidateStatic()
      scheduleRender()
      syncDock()
    },
    redo() {
      if (!overlayStore.canEdit(docPath)) return
      if (!rec.history.redo()) return
      rec.lastEditDomain = 'ink'
      overlayStore.markDirty(docPath, getContentBox(contentEl).width)
      invalidateStatic()
      scheduleRender()
      syncDock()
    },
    clear() {
      if (!overlayStore.canEdit(docPath)) return
      if (countGroupStrokes(rec.history.groups) === 0) return
      rec.history.commitGroups([])
      rec.liveAnchors.clear()
      rec.lastEditDomain = 'ink'
      panX = 0
      overlayStore.markDirty(docPath, getContentBox(contentEl).width)
      invalidateStatic()
      scheduleRender()
      syncDock()
    },
    toggleVisibility() {
      overlayStore.toggleVisibility(docPath)
      controller.syncActionState(docPath)
    },
    isVisible: () => rec.visible,
    exit() {
      overlayStore.setWriting(docPath, false)
      controller.syncActionState(docPath)
    },
    canUndo: () => overlayStore.canEdit(docPath) && rec.history.canUndo,
    canRedo: () => overlayStore.canEdit(docPath) && rec.history.canRedo,
    hasStrokes: () => overlayStore.canEdit(docPath) && countGroupStrokes(rec.history.groups) > 0,
  }

  function setPenShield(next) {
    const allowed = Boolean(next) && rec.writing && rec.status === 'ready' && !disposed
    if (penShieldActive === allowed) return
    penShieldActive = allowed
    if (allowed) {
      canvas.dataset['shield'] = 'true'
      scrollEl.dataset['folioHwPenActive'] = 'true'
    } else {
      delete canvas.dataset['shield']
      delete scrollEl.dataset['folioHwPenActive']
    }
  }

  function isPointOverCanvasPassThrough(clientX, clientY) {
    if (isOnNativeScrollbar(scrollEl, clientX, clientY)) return true
    const inlineBlocks = contentEl.querySelectorAll('.folio-hw-block')
    for (const blk of inlineBlocks) {
      const r = blk.getBoundingClientRect()
      if (r.width > 0 && r.height > 0 && clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
        return true
      }
    }
    return false
  }

  function computeTouchCentroid() {
    if (activeTouchMap.size === 0) return null
    let sx = 0
    let sy = 0
    for (const pt of activeTouchMap.values()) {
      sx += pt.x
      sy += pt.y
    }
    return { x: sx / activeTouchMap.size, y: sy / activeTouchMap.size }
  }

  function stopTouchInertia() {
    if (inertiaRafId !== null) {
      window.cancelAnimationFrame(inertiaRafId)
      inertiaRafId = null
    }
  }

  function resetTouchScrollState() {
    touchScrolling = false
    touchScrollMoved = false
    touchScrollStart = null
    lastTouchCenter = null
    lastTouchMoveTs = 0
    touchVelX = 0
    touchVelY = 0
    touchStartedAtBottom = false
    touchBottomOverscroll = 0
  }

  function startTouchInertia(vx, vy) {
    stopTouchInertia()
    const speed = Math.hypot(vx, vy)
    if (speed < TOUCH_INERTIA_MIN_VEL || disposed) return
    const scale = speed > TOUCH_INERTIA_MAX_VEL ? TOUCH_INERTIA_MAX_VEL / speed : 1
    let curVx = vx * scale
    let curVy = vy * scale
    let accX = 0
    let accY = 0
    let lastTs = performance.now()
    let expectedTop = scrollEl.scrollTop
    let expectedLeft = scrollEl.scrollLeft

    const step = now => {
      inertiaRafId = null
      if (disposed || touchScrolling || activePenIds.size > 0 || activeTouchMap.size > 0) return
      if (Math.abs(scrollEl.scrollTop - expectedTop) > 2 || Math.abs(scrollEl.scrollLeft - expectedLeft) > 2) {
        return
      }
      const dt = Math.min(48, Math.max(1, now - lastTs))
      lastTs = now
      const prevTop = scrollEl.scrollTop
      const prevLeft = scrollEl.scrollLeft
      accX += curVx * dt
      accY += curVy * dt
      const stepX = Math.trunc(accX)
      const stepY = Math.trunc(accY)
      accX -= stepX
      accY -= stepY
      if (stepY !== 0) {
        scrollEl.scrollTop -= stepY
        if (scrollEl.scrollTop === prevTop) curVy = 0
      }
      if (stepX !== 0) {
        scrollEl.scrollLeft -= stepX
        if (scrollEl.scrollLeft === prevLeft) curVx = 0
      }
      expectedTop = scrollEl.scrollTop
      expectedLeft = scrollEl.scrollLeft
      const decay = Math.pow(TOUCH_INERTIA_DECAY, dt / 16.67)
      curVx *= decay
      curVy *= decay
      if (Math.hypot(curVx, curVy) < TOUCH_INERTIA_STOP_VEL) return
      inertiaRafId = window.requestAnimationFrame(step)
    }

    inertiaRafId = window.requestAnimationFrame(step)
  }

  function endTouchPointer(pointerId, allowInertia) {
    if (!activeTouchMap.delete(pointerId)) return
    if (activeTouchMap.size === 0) {
      const shouldCoast =
        allowInertia
        && touchScrolling
        && touchScrollMoved
        && activePenIds.size === 0
        && performance.now() - lastTouchMoveTs < 65
      const vx = touchVelX
      const vy = touchVelY
      resetTouchScrollState()
      if (shouldCoast) startTouchInertia(vx, vy)
      else stopTouchInertia()
    } else if (touchScrolling) {
      lastTouchCenter = computeTouchCentroid()
      touchScrollStart = lastTouchCenter
      touchVelX = 0
      touchVelY = 0
    }
  }

  function measureNaturalVerticalMetrics(hostRect, box) {
    const rawClientH = scrollEl.clientHeight
    const hostH = hostRect.height > 0 ? Math.round(hostRect.height) : rawClientH
    const viewportHeight = Math.min(rawClientH, hostH)
    const docTopOffset = Math.max(0, Math.round((box.top - hostRect.top) + scrollEl.scrollTop))
    if (overlayCtx.mode === 'preview') {
      const paperRect = contentEl.getBoundingClientRect()
      const paperCs = window.getComputedStyle(contentEl)
      const paperPadB = parseFloat(paperCs.paddingBottom) || 0
      const scrollCs = window.getComputedStyle(scrollEl)
      const scrollPadB = parseFloat(scrollCs.paddingBottom) || 84
      return {
        viewportHeight,
        docTopOffset,
        naturalContentBottom: docTopOffset + Math.max(0, paperRect.height - paperPadB),
        baseBottomPadding: scrollPadB,
      }
    }
    const contentRect = contentEl.getBoundingClientRect()
    const cs = window.getComputedStyle(contentEl)
    const padB = parseFloat(cs.paddingBottom) || 0
    const padT = parseFloat(cs.paddingTop) || 0
    let naturalContentBottom
    if (contentRect.height > viewportHeight + 1) {
      naturalContentBottom = Math.max(padT, contentRect.height - padB)
    } else {
      const lastChild = contentEl.lastElementChild
      naturalContentBottom = lastChild
        ? Math.max(padT, lastChild.getBoundingClientRect().bottom - contentRect.top)
        : padT
    }
    return {
      viewportHeight,
      docTopOffset,
      naturalContentBottom,
      baseBottomPadding: 96,
    }
  }

  function applyFreeformExtraBottom(nextExtra) {
    const clamped = Math.max(0, Math.round(nextExtra))
    if (Math.abs(clamped - appliedExtraBottom) < 2) return
    const shrinking = clamped < appliedExtraBottom
    appliedExtraBottom = clamped
    if (clamped > 0) {
      scrollEl.dataset['folioHwExtend'] = 'true'
      scrollEl.style.setProperty('--folio-hw-extra-bottom', `${clamped}px`)
    } else {
      delete scrollEl.dataset['folioHwExtend']
      scrollEl.style.removeProperty('--folio-hw-extra-bottom')
    }
    if (shrinking && overlayCtx.mode === 'edit') {
      // CodeMirror caches stale `min-height` on `.cm-gutters` when `.cm-content` grows; clear it on shrink so `.cm-scroller` contracts cleanly.
      const gutters = scrollEl.querySelectorAll('.cm-gutters')
      for (const g of gutters) {
        if (g instanceof HTMLElement) g.style.minHeight = ''
      }
    }
  }

  function syncFreeformHeight(
    desiredScrollTop = scrollEl.scrollTop,
    preHostRect = null,
    preBox = null,
    preUnpannedMap = null,
    opts = null,
  ) {
    if (disposed || scrollEl.clientHeight <= 0 || nativeScrollbarDragging) return false
    const editableWriting = rec.writing && rec.status === 'ready'
    const inkVisible = rec.visible && rec.status === 'ready'
    if (!editableWriting && (!inkVisible || rec.history.groups.length === 0)) {
      applyFreeformExtraBottom(0)
      return false
    }
    const hostRect = preHostRect ?? container.getBoundingClientRect()
    if (hostRect.height <= 0) return false
    const box = preBox ?? getContentBox(contentEl)
    const metrics = measureNaturalVerticalMetrics(hostRect, box)
    const mapToUse = preUnpannedMap ?? lastUnpannedMap
    const maxInkBottomDocY = computeMaxInkBottomDocY(
      rec.history.groups,
      grp => mapToUse.get(grp.id) ?? null,
      box,
      hostRect,
    )
    const prevExtra = appliedExtraBottom
    const nextExtra = computeFreeformExtraBottom({
      writing: editableWriting,
      visible: inkVisible,
      viewportHeight: metrics.viewportHeight,
      docTopOffset: metrics.docTopOffset,
      naturalContentBottom: metrics.naturalContentBottom,
      baseBottomPadding: metrics.baseBottomPadding,
      maxInkBottomDocY,
      desiredScrollTop,
      currentExtraBottom: editableWriting ? appliedExtraBottom : 0,
      expandRequested: opts?.expandRequested === true,
      inkTriggered: opts?.inkTriggered === true,
    })
    applyFreeformExtraBottom(nextExtra)
    return appliedExtraBottom > prevExtra
  }

  function beginNativeScrollbarDrag() {
    nativeScrollbarDragging = true
  }

  function endNativeScrollbarDrag() {
    nativeScrollbarDragging = false
  }

  function syncDock() {
    const editableWriting = rec.writing && rec.status === 'ready'
    const mouseDraw = editableWriting && toolStore.getState().inputMode === 'all'
    canvas.dataset['writing'] = String(editableWriting)
    canvas.dataset['status'] = rec.status
    canvas.hidden = !rec.visible && !rec.writing
    if (editableWriting) scrollEl.dataset['folioHwWriting'] = 'true'
    else delete scrollEl.dataset['folioHwWriting']
    if (mouseDraw) scrollEl.dataset['folioHwMouseDraw'] = 'true'
    else delete scrollEl.dataset['folioHwMouseDraw']
    if (!editableWriting) {
      nativeScrollbarDragging = false
      pendingInkExpandCheck = false
      lastNonBottomScrollTs = 0
      seenPenHover = false
      resetTouchScrollState()
      stopTouchInertia()
      setPenShield(false)
    }
    syncFreeformHeight()
    syncBanner()
    syncMarginPeekUi()
    if (rec.writing) {
      dock.setTarget(overlayTargetHandle)
    } else {
      const inlineTarget = controller.getInlineTargetForDoc(docPath)
      dock.setTarget(inlineTarget)
    }
  }

  const unregisterHost = controller.registerOverlayHost(docPath, {
    mode: overlayCtx.mode,
    syncDock,
    showPenOnlyHint: () => dock.showPenOnlyHint(),
  })

  function renderNow() {
    rafId = null
    if (disposed) return
    const g = canvas.getContext('2d')
    if (!g) return

    // Ultra-fast live-stroke composite path: blit cached static bitmap + draw ONLY the single active stroke!
    if (
      !staticDirty
      && activeStroke
      && activeStrokeOrigin
      && activeStrokeHostRect
      && canvas.width > 0
      && canvas.height > 0
    ) {
      if (!staticCanvasSynced) {
        if (staticCanvas.width !== canvas.width || staticCanvas.height !== canvas.height) {
          staticCanvas.width = canvas.width
          staticCanvas.height = canvas.height
        }
        const sg = staticCanvas.getContext('2d')
        if (sg) {
          sg.setTransform(1, 0, 0, 1, 0, 0)
          sg.clearRect(0, 0, staticCanvas.width, staticCanvas.height)
          sg.drawImage(canvas, 0, 0)
          staticCanvasSynced = true
        }
      }
      if (staticCanvasSynced && staticCanvas.width === canvas.width && staticCanvas.height === canvas.height) {
        const dark = isDarkTheme()
        const dpr = lastRenderDpr
        g.setTransform(1, 0, 0, 1, 0, 0)
        g.clearRect(0, 0, canvas.width, canvas.height)
        g.drawImage(staticCanvas, 0, 0)
        const originX = (activeStrokeOrigin.left - activeStrokeHostRect.left) + panX
        const originY = activeStrokeOrigin.top - activeStrokeHostRect.top
        g.save()
        g.setTransform(dpr, 0, 0, dpr, originX * dpr, originY * dpr)
        renderStroke(g, activeStroke, dark)
        g.restore()
        return
      }
    }

    const hostRect = container.getBoundingClientRect()
    if (hostRect.width <= 0 || hostRect.height <= 0) return
    const box = getContentBox(contentEl)
    const dpr = Math.min(window.devicePixelRatio || 1, 3)
    const targetW = Math.round(hostRect.width * dpr)
    const targetH = Math.round(hostRect.height * dpr)
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW
      canvas.height = targetH
      staticDirty = true
      staticCanvasSynced = false
    }

    lastHostRect = hostRect
    lastContentBox = box
    lastRenderDpr = dpr

    const dark = isDarkTheme()
    if (!rec.visible && !rec.writing) {
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, targetW, targetH)
      staticDirty = false
      staticCanvasSynced = false
      lastUnpannedMap = new Map()
      syncAnchorAlert([], [])
      return
    }

    const renderCommittedTo = targetCtx => {
      targetCtx.setTransform(1, 0, 0, 1, 0, 0)
      targetCtx.clearRect(0, 0, targetW, targetH)

      const ambiguousList = []
      const deletedList = []
      const unpannedMap = new Map()

      for (const group of rec.history.groups) {
        const unpanned = resolveGroupInFrame(group, box, hostRect, 0)
        unpannedMap.set(group.id, unpanned)
        if (unpanned.status === 'ambiguous') {
          ambiguousList.push({ group, candidates: unpanned.candidates })
        } else if (unpanned.status === 'deleted') {
          deletedList.push(group)
        }
        if (!unpanned.visible) continue

        const tx = unpanned.tx + panX
        const ty = unpanned.ty
        const sx = unpanned.sx
        const sy = unpanned.sy
        const cullBounds = [
          (-tx - 48) / sx,
          (-ty - 48) / sy,
          (hostRect.width - tx + 48) / sx,
          (hostRect.height - ty + 48) / sy,
        ]
        targetCtx.save()
        if (unpanned.alpha < 0.999) targetCtx.globalAlpha = unpanned.alpha
        targetCtx.setTransform(dpr * sx, 0, 0, dpr * sy, tx * dpr, ty * dpr)
        renderStrokes(targetCtx, group.strokes, { dark, cullBounds })
        targetCtx.restore()
      }

      lastUnpannedMap = unpannedMap
      staticDirty = false

      // Check narrow-screen horizontal margin overflow (without altering stored points!)
      const nextOverflow = computeHorizontalOverflow(
        rec.history.groups,
        grp => unpannedMap.get(grp.id) ?? { visible: false, status: 'not_rendered' },
        hostRect.width,
      )
      if (!nextOverflow.hasOverflow && panX !== 0) {
        panX = 0
        staticDirty = true
        staticCanvasSynced = false
        scheduleRender()
      }
      if (
        nextOverflow.hasOverflow !== lastOverflow.hasOverflow
        || nextOverflow.rightOverflowPx !== lastOverflow.rightOverflowPx
        || nextOverflow.leftOverflowPx !== lastOverflow.leftOverflowPx
      ) {
        lastOverflow = nextOverflow
        syncMarginPeekUi()
      }
      syncAnchorAlert(ambiguousList, deletedList)
      const inkTriggered = pendingInkExpandCheck
      pendingInkExpandCheck = false
      syncFreeformHeight(scrollEl.scrollTop, hostRect, box, unpannedMap, { inkTriggered })
    }

    // When idle / scrolling / erasing (no activeStroke), draw straight to the visible canvas with ZERO offscreen copy!
    if (!activeStroke || !activeStrokeOrigin) {
      if (staticDirty) {
        renderCommittedTo(g)
        staticCanvasSynced = false
      } else if (staticCanvasSynced && staticCanvas.width === targetW && staticCanvas.height === targetH) {
        g.setTransform(1, 0, 0, 1, 0, 0)
        g.clearRect(0, 0, targetW, targetH)
        g.drawImage(staticCanvas, 0, 0)
      }
      return
    }

    // Active stroke starting while static layer is dirty: render committed strokes to staticCanvas once, then blit + overlay.
    if (staticCanvas.width !== targetW || staticCanvas.height !== targetH) {
      staticCanvas.width = targetW
      staticCanvas.height = targetH
      staticDirty = true
    }
    const sg = staticCanvas.getContext('2d')
    if (sg) {
      renderCommittedTo(sg)
      staticCanvasSynced = true
      g.setTransform(1, 0, 0, 1, 0, 0)
      g.clearRect(0, 0, targetW, targetH)
      g.drawImage(staticCanvas, 0, 0)
    } else {
      renderCommittedTo(g)
      staticCanvasSynced = false
    }

    const originX = (box.left - hostRect.left) + panX
    const originY = box.top - hostRect.top
    g.save()
    g.setTransform(dpr, 0, 0, dpr, originX * dpr, originY * dpr)
    renderStroke(g, activeStroke, dark)
    g.restore()
  }

  function scheduleRender() {
    if (rafId !== null || disposed) return
    rafId = window.requestAnimationFrame(renderNow)
  }

  function appendEventPoints(ev) {
    if (!activeStroke || !activeStrokeOrigin) return
    const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : []
    const list = events && events.length > 0 ? events : [ev]
    for (const sample of list) {
      const lx = round2(sample.clientX - activeStrokeOrigin.left - panX)
      const ly = round2(sample.clientY - activeStrokeOrigin.top)
      const prev = activeStroke.points[activeStroke.points.length - 1] ?? null
      const p = computeSamplePressure(
        {
          pointerType: sample.pointerType || ev.pointerType,
          pressure: sample.pressure,
          timeStamp: sample.timeStamp,
          _localX: lx,
          _localY: ly,
        },
        prev,
      )
      const pt = { x: lx, y: ly, p, t: sample.timeStamp ?? Date.now() }
      if (typeof sample.tiltX === 'number' && sample.tiltX !== 0) pt.tx = Math.round(sample.tiltX)
      if (typeof sample.tiltY === 'number' && sample.tiltY !== 0) pt.ty = Math.round(sample.tiltY)
      activeStroke.points.push(pt)
    }
  }

  function buildEraseSession(preHostRect, preBox) {
    const canReuse = !staticDirty && lastHostRect !== null && lastContentBox !== null
    const hostRect = preHostRect ?? (canReuse ? lastHostRect : container.getBoundingClientRect())
    const box = preBox ?? (canReuse ? lastContentBox : getContentBox(contentEl))
    const entries = []
    for (let i = 0; i < rec.history.groups.length; i++) {
      const group = rec.history.groups[i]
      let proj = null
      if (canReuse) {
        const unpanned = lastUnpannedMap.get(group.id)
        if (unpanned) {
          proj = panX === 0 ? unpanned : { ...unpanned, tx: unpanned.tx + panX }
        }
      }
      if (!proj) proj = resolveGroupInFrame(group, box, hostRect, panX)
      if (!proj.visible) continue
      const gBox = computeProjectedGroupCanvasBBox(group, proj)
      if (!gBox) continue
      const scale = Math.max(0.35, Math.min(Math.abs(proj.sx || 1), Math.abs(proj.sy || 1)))
      const radius = 14 / scale
      const pad = 16
      entries.push({
        groupId: group.id,
        group,
        proj,
        radius,
        minX: gBox.left - pad,
        minY: gBox.top - pad,
        maxX: gBox.right + pad,
        maxY: gBox.bottom + pad,
      })
    }
    return { hostRect, entries, lastX: null, lastY: null }
  }

  function eraseAtEvent(ev, preHostRect = null, preBox = null) {
    const events = typeof ev.getCoalescedEvents === 'function' ? ev.getCoalescedEvents() : []
    const list = events && events.length > 0 ? events : [ev]
    if (!eraseSession) {
      eraseSession = buildEraseSession(preHostRect, preBox)
    }
    const session = eraseSession
    const { hostRect, entries } = session
    if (entries.length === 0) return

    let removed = false
    const updatedById = new Map()

    for (const sample of list) {
      const canvasX = sample.clientX - hostRect.left
      const canvasY = sample.clientY - hostRect.top
      if (session.lastX !== null) {
        const dx = canvasX - session.lastX
        const dy = canvasY - session.lastY
        if (dx * dx + dy * dy < ERASE_SAMPLE_MIN_DIST_SQ) continue
      }
      session.lastX = canvasX
      session.lastY = canvasY

      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i]
        if (canvasX < entry.minX || canvasX > entry.maxX || canvasY < entry.minY || canvasY > entry.maxY) {
          continue
        }
        const loc = unprojectPoint(entry.proj, canvasX, canvasY)
        const prevStrokes = entry.group.strokes
        let kept = null
        for (let j = 0; j < prevStrokes.length; j++) {
          const st = prevStrokes[j]
          if (hitTestStroke(st, loc.x, loc.y, entry.radius)) {
            if (kept === null) kept = prevStrokes.slice(0, j)
          } else if (kept !== null) {
            kept.push(st)
          }
        }
        if (kept !== null) {
          removed = true
          erasedAny = true
          if (kept.length > 0) {
            const nextGroup = { ...entry.group, strokes: kept }
            entry.group = nextGroup
            updatedById.set(entry.groupId, nextGroup)
            const gBox = computeProjectedGroupCanvasBBox(nextGroup, entry.proj)
            if (gBox) {
              entry.minX = gBox.left - 16
              entry.minY = gBox.top - 16
              entry.maxX = gBox.right + 16
              entry.maxY = gBox.bottom + 16
            }
          } else {
            updatedById.set(entry.groupId, null)
            entries.splice(i, 1)
          }
        }
      }
    }

    if (removed) {
      const nextGroups = []
      for (const grp of rec.history.groups) {
        if (!updatedById.has(grp.id)) {
          nextGroups.push(grp)
        } else {
          const replacement = updatedById.get(grp.id)
          if (replacement !== null) nextGroups.push(replacement)
        }
      }
      rec.history.groups = nextGroups
      staticDirty = true
      staticCanvasSynced = false
      scheduleRender()
    }
  }

  // ─────────── Hybrid capture-phase pointer routing + pen-proximity canvas shield ───────────
  // Mouse & keyboard interact natively with CodeMirror/Preview (`canvas` stays `pointer-events: none`).
  // The instant a stylus hovers or touches down over body text, `<canvas data-shield="true">` steps in
  // as a non-editable `touch-action: none; cursor: crosshair` surface so Windows Ink / Chromium Stylus
  // Handwriting / iPadOS Scribble never show a text-selection I-beam cursor or swallow strokes.
  const onScrollPenHoverCapture = e => {
    if (disposed || isElementHidden(container) || !rec.writing || !overlayStore.canEdit(docPath)) return
    if (e.pointerType !== 'pen') return
    if (e.buttons === 0) activePenIds.delete(e.pointerId)
    if (isExcludedOverlayTarget(e.target, 'pen') || isPointOverCanvasPassThrough(e.clientX, e.clientY)) {
      if (activePenIds.size === 0 && activeStroke === null && erasingPointerId === null) {
        seenPenHover = false
        setPenShield(false)
      }
      return
    }
    seenPenHover = true
    setPenShield(true)
  }

  const onCanvasPointerMove = e => {
    if (disposed || !rec.writing || !overlayStore.canEdit(docPath)) return
    if (e.pointerType === 'pen' && e.buttons === 0) activePenIds.delete(e.pointerId)
    if (activeStroke !== null || erasingPointerId !== null || activePenIds.size > 0) return
    if (e.pointerType === 'pen') {
      if (isPointOverCanvasPassThrough(e.clientX, e.clientY)) {
        seenPenHover = false
        setPenShield(false)
      } else {
        seenPenHover = true
        setPenShield(true)
      }
      return
    }
    // User moved mouse/touch over shielded canvas -> immediately release shield so mouse works natively
    seenPenHover = false
    setPenShield(false)
  }

  const onCanvasPointerLeave = e => {
    if (e.pointerType === 'pen' && activePenIds.size === 0 && activeStroke === null && erasingPointerId === null) {
      seenPenHover = false
      setPenShield(false)
    }
  }

  function maybeExpandOnWheelOverscroll(dy) {
    if (!rec.writing || !overlayStore.canEdit(docPath) || dy <= 0) return false
    const remaining = scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight)
    if (remaining > 6) return false
    if (performance.now() - lastNonBottomScrollTs < 240) return false
    return syncFreeformHeight(scrollEl.scrollTop + dy, null, null, null, { expandRequested: true })
  }

  const onCanvasWheel = e => {
    if (!penShieldActive || e.ctrlKey) return
    endNativeScrollbarDrag()
    stopTouchInertia()
    const factor = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? Math.max(120, scrollEl.clientHeight) : 1
    if (e.deltaY !== 0) {
      const dy = e.deltaY * factor
      if (dy > 0) maybeExpandOnWheelOverscroll(dy)
      scrollEl.scrollTop += dy
    }
    if (e.deltaX !== 0) scrollEl.scrollLeft += e.deltaX * factor
    e.preventDefault()
  }

  const onScrollWheel = e => {
    if (disposed || e.ctrlKey) return
    endNativeScrollbarDrag()
    if (!rec.writing || !overlayStore.canEdit(docPath) || e.deltaY <= 0) return
    const factor = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? Math.max(120, scrollEl.clientHeight) : 1
    const dy = e.deltaY * factor
    const wasAtExactBottom = scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight) <= 2
    if (maybeExpandOnWheelOverscroll(dy) && wasAtExactBottom) {
      scrollEl.scrollTop = Math.min(Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight), scrollEl.scrollTop + dy)
    }
  }

  const onScrollMouseDownCapture = e => {
    if (disposed || !rec.writing || !overlayStore.canEdit(docPath)) return
    if (e.button === 0 && isOnNativeScrollbar(scrollEl, e.clientX, e.clientY)) {
      beginNativeScrollbarDrag()
    }
  }

  const onPointerDownCapture = e => {
    if (disposed || isElementHidden(container)) return
    const targetEl = toElement(e.target)
    if (targetEl !== null && targetEl !== canvas && !targetEl.closest('.folio-hw-block') && !targetEl.closest('.folio-hw-dock')) {
      controller.clearInlineTargetForDoc(docPath)
    }

    if (!rec.writing || !overlayStore.canEdit(docPath)) return
    if (isOnNativeScrollbar(scrollEl, e.clientX, e.clientY)) {
      if (e.button === 0) beginNativeScrollbarDrag()
      if (e.currentTarget === canvas && activePenIds.size === 0 && activeStroke === null && erasingPointerId === null) {
        seenPenHover = false
        setPenShield(false)
      }
      return
    }
    endNativeScrollbarDrag()
    if (e.currentTarget !== canvas && isExcludedOverlayTarget(e.target, e.pointerType)) return
    if (e.currentTarget === canvas && isPointOverCanvasPassThrough(e.clientX, e.clientY)) {
      if (activePenIds.size === 0 && activeStroke === null && erasingPointerId === null) {
        seenPenHover = false
        setPenShield(false)
      }
      return
    }

    stopTouchInertia()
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

    // Palm rejection during active pen or oversized touch contact
    if (action === 'ignore-palm') {
      resetTouchScrollState()
      stopTouchInertia()
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      return
    }

    // Mouse in default `pen-only` mode: pass straight through to CodeMirror / Preview!
    if (action === 'reject-mouse') {
      seenPenHover = false
      setPenShield(false)
      suppressClickUntil = 0
      if (overlayCtx.mode === 'edit' && targetEl !== null && targetEl.closest('.cm-content') !== null) {
        rec.lastEditDomain = 'text'
      }
      return
    }

    // Finger touch scrolling (smooth JS pan because `touch-action: none` protects stylus on text)
    if (action === 'scroll') {
      if (activeStroke !== null && activeTouchMap.has(activeStrokeId)) {
        releaseCaptureSafe(activeStrokeId)
        activeStroke = null
        activeStrokeOrigin = null
        activeStrokeHostRect = null
        activeStrokeId = null
        scheduleRender()
      }
      if (erasingPointerId !== null && activeTouchMap.has(erasingPointerId)) {
        releaseCaptureSafe(erasingPointerId)
        erasingPointerId = null
        eraseSession = null
        if (preEraseGroups) {
          rec.history.groups = preEraseGroups
          invalidateStatic()
          scheduleRender()
        }
        preEraseGroups = null
        erasedAny = false
      }
      if (activePenIds.size === 0) {
        seenPenHover = false
        setPenShield(false)
        const center = computeTouchCentroid()
        touchScrolling = true
        touchScrollMoved = activeTouchMap.size >= 2
        touchScrollStart = center
        lastTouchCenter = center
        lastTouchMoveTs = performance.now()
        touchVelX = 0
        touchVelY = 0
        touchStartedAtBottom = scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight) <= 6
        touchBottomOverscroll = 0
      }
      return
    }

    if (action === 'ignore') return

    // Intercept pen (always) or mouse/single-touch (when explicit `all` mode enabled)
    resetTouchScrollState()
    stopTouchInertia()
    // Read layout rects BEFORE mutating `data-shield`/`data-folio-hw-pen-active` to avoid forced sync style recalc
    const downHostRect = !staticDirty && lastHostRect !== null ? lastHostRect : container.getBoundingClientRect()
    const downBox = !staticDirty && lastContentBox !== null ? lastContentBox : getContentBox(contentEl)
    setPenShield(true)
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    suppressClickUntil = Date.now() + 450
    const capEl = e.currentTarget === canvas ? canvas : scrollEl
    captureTarget = capEl
    try {
      capEl.setPointerCapture(e.pointerId)
    } catch {
      // synthetic events in tests may not support capture
    }

    const toolState = toolStore.getState()
    if (action === 'erase' || toolState.tool === 'eraser') {
      erasingPointerId = e.pointerId
      erasedAny = false
      // Structural sharing: `eraseAtEvent` never mutates strokes/groups in place, so O(1) ref preserves undo + WeakMap caches!
      preEraseGroups = rec.history.groups
      eraseSession = buildEraseSession(downHostRect, downBox)
      eraseAtEvent(e, downHostRect, downBox)
      return
    }

    if (!rec.refWidthLocked && countGroupStrokes(rec.history.groups) === 0 && downBox.width > 200) {
      rec.refWidth = Math.round(downBox.width)
    }

    const tool = toolState.tool === 'highlighter' ? 'highlighter' : 'pen'
    activeStrokeId = e.pointerId
    activeStrokeOrigin = { left: downBox.left, top: downBox.top }
    activeStrokeHostRect = downHostRect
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
  }

  const onPointerMoveCapture = e => {
    if (erasingPointerId === e.pointerId) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      eraseAtEvent(e)
      return
    }
    if (activeStroke && activeStrokeId === e.pointerId) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      appendEventPoints(e)
      scheduleRender()
      return
    }
    if (e.pointerType === 'touch' && activeTouchMap.has(e.pointerId)) {
      activeTouchMap.set(e.pointerId, { x: e.clientX, y: e.clientY })
      if (touchScrolling && activePenIds.size === 0) {
        const nextCenter = computeTouchCentroid()
        if (nextCenter && lastTouchCenter) {
          if (!touchScrollMoved && touchScrollStart) {
            const dist = Math.hypot(nextCenter.x - touchScrollStart.x, nextCenter.y - touchScrollStart.y)
            if (dist < TOUCH_SCROLL_SLOP_PX) return
            touchScrollMoved = true
          }
          e.preventDefault()
          suppressClickUntil = Date.now() + 260
          const dx = nextCenter.x - lastTouchCenter.x
          const dy = nextCenter.y - lastTouchCenter.y
          if (dy !== 0) {
            if (dy < 0 && rec.writing && overlayStore.canEdit(docPath)) {
              const maxTop = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight)
              const nextTop = scrollEl.scrollTop - dy
              if (nextTop > maxTop) {
                touchBottomOverscroll += nextTop - maxTop
                if (touchStartedAtBottom || touchBottomOverscroll >= 24) {
                  syncFreeformHeight(nextTop, null, null, null, { expandRequested: true })
                }
              } else {
                touchBottomOverscroll = 0
              }
            }
            scrollEl.scrollTop -= dy
          }
          if (dx !== 0) scrollEl.scrollLeft -= dx
          const now = performance.now()
          const rawDt = now - lastTouchMoveTs
          if (rawDt > 120) {
            touchVelX = 0
            touchVelY = 0
          } else {
            const dt = Math.max(4, rawDt)
            touchVelX = touchVelX * 0.6 + (dx / dt) * 0.4
            touchVelY = touchVelY * 0.6 + (dy / dt) * 0.4
          }
          lastTouchMoveTs = now
        }
        lastTouchCenter = nextCenter
      }
      return
    }
    if (nativeScrollbarDragging && e.buttons === 0) {
      endNativeScrollbarDrag()
    }
    if (e.pointerType === 'mouse' && penShieldActive && activePenIds.size === 0 && activeStroke === null && erasingPointerId === null) {
      seenPenHover = false
      setPenShield(false)
    }
  }

  function releaseCaptureSafe(pointerId) {
    const el = captureTarget ?? scrollEl
    captureTarget = null
    try {
      if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
    } catch {
      // ignore
    }
    try {
      if (el !== scrollEl && scrollEl.hasPointerCapture?.(pointerId)) scrollEl.releasePointerCapture(pointerId)
    } catch {
      // ignore
    }
  }

  function maybeDropShieldAfterStroke(pointerType) {
    if (activePenIds.size > 0 || activeStroke !== null || erasingPointerId !== null) return
    if (pointerType !== 'pen' || !seenPenHover) {
      setPenShield(false)
    }
  }

  function finishPointer(e) {
    activePenIds.delete(e.pointerId)
    endTouchPointer(e.pointerId, true)

    if (erasingPointerId === e.pointerId) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      suppressClickUntil = Date.now() + 260
      releaseCaptureSafe(e.pointerId)
      erasingPointerId = null
      eraseSession = null
      if (erasedAny && preEraseGroups && overlayStore.canEdit(docPath)) {
        const after = rec.history.groups
        rec.history.groups = preEraseGroups
        rec.history.commitGroups(after)
        rec.lastEditDomain = 'ink'
        overlayStore.markDirty(docPath, (lastContentBox ?? getContentBox(contentEl)).width)
        syncDock()
      } else if (preEraseGroups && !overlayStore.canEdit(docPath)) {
        rec.history.groups = preEraseGroups
        invalidateStatic()
      }
      preEraseGroups = null
      erasedAny = false
      maybeDropShieldAfterStroke(e.pointerType)
      scheduleRender()
      return
    }

    if (activeStroke && activeStrokeId === e.pointerId) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      suppressClickUntil = Date.now() + 260
      releaseCaptureSafe(e.pointerId)

      const finishedRaw = activeStroke
      const origin = activeStrokeOrigin
      const downHostRect = activeStrokeHostRect
      activeStroke = null
      activeStrokeOrigin = null
      activeStrokeHostRect = null
      activeStrokeId = null

      if (finishedRaw.points.length > 0 && origin && overlayStore.canEdit(docPath)) {
        const canReuseLayout = !staticDirty && lastHostRect !== null && lastContentBox !== null
        const hostRect = canReuseLayout ? lastHostRect : (downHostRect ?? container.getBoundingClientRect())
        const box = canReuseLayout ? lastContentBox : getContentBox(contentEl)
        const viewportStroke = {
          id: finishedRaw.id,
          tool: finishedRaw.tool,
          colorId: finishedRaw.colorId,
          size: finishedRaw.size,
          points: finishedRaw.points.map(({ t: _t, ...pt }) => ({
            ...pt,
            x: origin.left + panX + pt.x,
            y: origin.top + pt.y,
          })),
        }

        const visibleBlocks = anchors ? anchors.getVisibleBlocks() : []
        const selected = selectTargetGroupForStroke({
          viewportPoints: viewportStroke.points,
          strokeSize: viewportStroke.size,
          visibleBlocks,
          existingGroups: rec.history.groups,
          getProjection: grp => {
            if (canReuseLayout) {
              const unpanned = lastUnpannedMap.get(grp.id)
              if (unpanned) return panX === 0 ? unpanned : { ...unpanned, tx: unpanned.tx + panX }
            }
            return resolveGroupInFrame(grp, box, hostRect, panX)
          },
          contentBox: box,
          hostRect,
          panX,
        })

        const localStroke = convertViewportStrokeToGroupLocal(viewportStroke, selected.proj, hostRect)
        // Structural sharing: copy only the modified group so every existing stroke keeps its WeakMap Path2D cache!
        const nextGroups = rec.history.groups.slice()
        if (selected.kind === 'existing') {
          const idx = nextGroups.findIndex(g => g.id === selected.group.id)
          if (idx >= 0) {
            const target = nextGroups[idx]
            nextGroups[idx] = { ...target, strokes: [...target.strokes, localStroke] }
          } else {
            nextGroups.push({ ...selected.group, strokes: [...selected.group.strokes, localStroke] })
          }
        } else {
          selected.group.strokes.push(localStroke)
          if (selected.proj.resolvedBlock) {
            rec.liveAnchors.set(selected.group.id, makeActiveLiveState(selected.proj.resolvedBlock))
          }
          nextGroups.push(selected.group)
        }

        rec.history.commitGroups(nextGroups)
        rec.lastEditDomain = 'ink'
        pendingInkExpandCheck = true
        invalidateStatic()
        overlayStore.markDirty(docPath, box.width)
        syncDock()
      }
      maybeDropShieldAfterStroke(e.pointerType)
      scheduleRender()
    }
  }

  function cancelPointer(e) {
    // If an OS gesture interrupted an active stylus stroke after real movement, commit collected ink instead of swallowing it!
    if (
      activeStroke
      && activeStrokeId === e.pointerId
      && e.pointerType === 'pen'
      && activeStroke.points.length >= 2
    ) {
      finishPointer(e)
      return
    }
    activePenIds.delete(e.pointerId)
    endTouchPointer(e.pointerId, false)
    if (erasingPointerId === e.pointerId) {
      releaseCaptureSafe(e.pointerId)
      erasingPointerId = null
      eraseSession = null
      if (preEraseGroups) {
        rec.history.groups = preEraseGroups
        invalidateStatic()
        scheduleRender()
      }
      preEraseGroups = null
      erasedAny = false
      maybeDropShieldAfterStroke(e.pointerType)
      return
    }
    if (activeStroke && activeStrokeId === e.pointerId) {
      releaseCaptureSafe(e.pointerId)
      activeStroke = null
      activeStrokeOrigin = null
      activeStrokeHostRect = null
      activeStrokeId = null
      maybeDropShieldAfterStroke(e.pointerType)
      scheduleRender()
    }
  }

  // Suppress stray compatibility mouse/click/selection/drag events during pen/draw gestures
  const onCompatMouseOrClickCapture = e => {
    if (disposed || !rec.writing) return
    if (isExcludedOverlayTarget(e.target, 'pen')) return
    if (
      activeStroke !== null
      || erasingPointerId !== null
      || activePenIds.size > 0
      || Date.now() < suppressClickUntil
    ) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
  }

  const onSelectOrDragStartCapture = e => {
    if (disposed || !rec.writing) return
    if (isExcludedOverlayTarget(e.target, 'pen')) return
    if (
      activeStroke !== null
      || erasingPointerId !== null
      || activePenIds.size > 0
      || penShieldActive
      || (touchScrolling && touchScrollMoved)
      || toolStore.getState().inputMode === 'all'
      || Date.now() < suppressClickUntil
    ) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
  }

  // Block iPadOS Scribble / native touch selection when stylus (`touchType === 'stylus'`) or palm or single-touch draw touches editor
  const onTouchStartCapture = e => {
    if (disposed || !rec.writing || !overlayStore.canEdit(docPath)) return
    if (isExcludedOverlayTarget(e.target, 'touch')) return
    if (hasStylusTouchInEvent(e) || activePenIds.size > 0) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      return
    }
    if (toolStore.getState().inputMode === 'all' && e.touches.length === 1) {
      e.preventDefault()
    }
  }

  const onTouchMoveCapture = e => {
    if (disposed || !rec.writing || !overlayStore.canEdit(docPath)) return
    if (isExcludedOverlayTarget(e.target, 'touch')) return
    if (
      hasStylusTouchInEvent(e)
      || activePenIds.size > 0
      || activeStroke !== null
      || erasingPointerId !== null
      || (touchScrolling && touchScrollMoved)
    ) {
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
    }
  }

  const onWindowPointerEnd = e => {
    endNativeScrollbarDrag()
    if (activeStrokeId === e.pointerId || erasingPointerId === e.pointerId) {
      finishPointer(e)
      return
    }
    activePenIds.delete(e.pointerId)
    endTouchPointer(e.pointerId, true)
  }

  const onWindowMouseUp = () => {
    endNativeScrollbarDrag()
  }

  const onWindowPointerCancel = e => {
    endNativeScrollbarDrag()
    if (activeStrokeId === e.pointerId || erasingPointerId === e.pointerId) {
      cancelPointer(e)
      return
    }
    activePenIds.delete(e.pointerId)
    endTouchPointer(e.pointerId, false)
  }

  const onWindowBlur = () => {
    endNativeScrollbarDrag()
    activePenIds.clear()
    activeTouchMap.clear()
    resetTouchScrollState()
    stopTouchInertia()
    if (activeStroke === null && erasingPointerId === null) {
      seenPenHover = false
      setPenShield(false)
    }
  }

  canvas.addEventListener('pointerdown', onPointerDownCapture)
  canvas.addEventListener('pointermove', onCanvasPointerMove)
  canvas.addEventListener('pointerleave', onCanvasPointerLeave)
  canvas.addEventListener('wheel', onCanvasWheel, { passive: false })
  canvas.addEventListener('selectstart', onSelectOrDragStartCapture)
  canvas.addEventListener('dragstart', onSelectOrDragStartCapture)
  canvas.addEventListener('touchstart', onTouchStartCapture, { passive: false })
  canvas.addEventListener('touchmove', onTouchMoveCapture, { passive: false })
  scrollEl.addEventListener('pointerover', onScrollPenHoverCapture, true)
  scrollEl.addEventListener('pointermove', onScrollPenHoverCapture, true)
  scrollEl.addEventListener('pointerdown', onPointerDownCapture, true)
  scrollEl.addEventListener('mousedown', onScrollMouseDownCapture, true)
  scrollEl.addEventListener('mousedown', onCompatMouseOrClickCapture, true)
  scrollEl.addEventListener('mousemove', onCompatMouseOrClickCapture, true)
  scrollEl.addEventListener('mouseup', onCompatMouseOrClickCapture, true)
  scrollEl.addEventListener('click', onCompatMouseOrClickCapture, true)
  scrollEl.addEventListener('selectstart', onSelectOrDragStartCapture, true)
  scrollEl.addEventListener('dragstart', onSelectOrDragStartCapture, true)
  scrollEl.addEventListener('touchstart', onTouchStartCapture, { capture: true, passive: false })
  scrollEl.addEventListener('touchmove', onTouchMoveCapture, { capture: true, passive: false })
  window.addEventListener('pointermove', onPointerMoveCapture, true)
  window.addEventListener('pointerup', onWindowPointerEnd, true)
  window.addEventListener('mouseup', onWindowMouseUp, true)
  window.addEventListener('pointercancel', onWindowPointerCancel, true)
  window.addEventListener('blur', onWindowBlur)

  // Keyboard undo/redo routing:
  // - Just edited text -> CodeMirror handles Ctrl+Z / Ctrl+Y natively (never stolen by overlay)
  // - Just finished ink stroke/erase -> overlay consumes Ctrl+Z / Ctrl+Y once (falls through when ink stack empty)
  // - Preview mode -> overlay handles Ctrl+Z / Ctrl+Y while writing
  const onKeyDown = e => {
    if (disposed || isElementHidden(container) || e.isComposing) return
    if (ctx && ctx.activeFile() !== docPath) return
    const activeInline = !rec.writing ? controller.getInlineTargetForDoc(docPath) : null
    const target = rec.writing ? overlayTargetHandle : activeInline
    if (!target) return
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (activeEl) {
      if (activeEl.closest('[role="dialog"], [aria-modal="true"], input, textarea, select')) return
      const cm = activeEl.closest('.cm-content')
      if (cm && (!rec.writing || !scrollEl.contains(cm))) return
    }
    const mod = e.ctrlKey || e.metaKey
    if (e.key === 'Escape') {
      if (document.querySelector('.cm-tooltip') !== null) return
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      target.exit()
      return
    }
    if (!mod || e.altKey) return
    const lower = e.key.toLowerCase()
    const isUndo = lower === 'z' && !e.shiftKey
    const isRedo = (lower === 'z' && e.shiftKey) || lower === 'y'
    if (!isUndo && !isRedo) return

    if (target === overlayTargetHandle && overlayCtx.mode === 'edit') {
      if (rec.lastEditDomain === 'text') return
      if (isUndo && !target.canUndo()) return
      if (isRedo && !target.canRedo()) return
    }

    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation()
    if (isUndo) target.undo()
    else target.redo()
  }
  window.addEventListener('keydown', onKeyDown, true)

  // Live CodeMirror document transaction mapping (keeps anchors locked through typing, deletes, and Undo!)
  const unsubDocChange = anchors?.onDocumentChange(change => {
    if (disposed || change.docPath !== docPath) return
    if (change.isExternal) {
      rec.liveAnchors.clear()
      rec.anchorDirty = false
      invalidateStatic()
      scheduleRender()
      return
    }
    const currentBlocks = anchors ? anchors.getBlocks() : []
    const anchorChanged = applyDocumentChangeToLiveAnchors(
      rec.history.groups,
      rec.liveAnchors,
      change,
      currentBlocks,
    )
    if (anchorChanged) rec.anchorDirty = true
    if (!change.isUndo && !change.isRedo) {
      rec.lastEditDomain = 'text'
    }
    invalidateStatic()
    scheduleRender()
  })

  const onScroll = () => {
    if (scrollEl.scrollHeight - (scrollEl.scrollTop + scrollEl.clientHeight) > 6) {
      lastNonBottomScrollTs = performance.now()
    }
    invalidateStatic()
    scheduleRender()
  }
  scrollEl.addEventListener('scroll', onScroll, { passive: true })
  scrollEl.addEventListener('wheel', onScrollWheel, { passive: true })
  const unsubLayout = overlayCtx.onLayoutChange(() => {
    invalidateStatic()
    scheduleRender()
  })
  const unsubDoc = overlayStore.subscribe(docPath, () => {
    syncDock()
    invalidateStatic()
    scheduleRender()
  })

  let mo
  if (typeof MutationObserver !== 'undefined') {
    mo = new MutationObserver(() => {
      invalidateStatic()
      scheduleRender()
    })
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }

  if (typeof document !== 'undefined' && document.fonts?.ready) {
    void document.fonts.ready.then(() => {
      if (!disposed) {
        invalidateStatic()
        scheduleRender()
      }
    })
  }

  void overlayStore.ensureLoaded(docPath).then(() => {
    if (!disposed) {
      syncDock()
      invalidateStatic()
      scheduleRender()
    }
  })

  syncDock()
  invalidateStatic()
  scheduleRender()

  return () => {
    disposed = true
    nativeScrollbarDragging = false
    eraseSession = null
    staticCanvas.width = 0
    staticCanvas.height = 0
    delete scrollEl.dataset['folioHwWriting']
    delete scrollEl.dataset['folioHwPenActive']
    delete scrollEl.dataset['folioHwMouseDraw']
    delete scrollEl.dataset['folioHwExtend']
    scrollEl.style.removeProperty('--folio-hw-extra-bottom')
    if (appliedExtraBottom > 0 && overlayCtx.mode === 'edit') {
      for (const g of scrollEl.querySelectorAll('.cm-gutters')) {
        if (g instanceof HTMLElement) g.style.minHeight = ''
      }
    }
    delete canvas.dataset['shield']
    if (rafId !== null) window.cancelAnimationFrame(rafId)
    stopTouchInertia()
    canvas.removeEventListener('pointerdown', onPointerDownCapture)
    canvas.removeEventListener('pointermove', onCanvasPointerMove)
    canvas.removeEventListener('pointerleave', onCanvasPointerLeave)
    canvas.removeEventListener('wheel', onCanvasWheel)
    canvas.removeEventListener('selectstart', onSelectOrDragStartCapture)
    canvas.removeEventListener('dragstart', onSelectOrDragStartCapture)
    canvas.removeEventListener('touchstart', onTouchStartCapture)
    canvas.removeEventListener('touchmove', onTouchMoveCapture)
    scrollEl.removeEventListener('pointerover', onScrollPenHoverCapture, true)
    scrollEl.removeEventListener('pointermove', onScrollPenHoverCapture, true)
    scrollEl.removeEventListener('pointerdown', onPointerDownCapture, true)
    scrollEl.removeEventListener('mousedown', onScrollMouseDownCapture, true)
    scrollEl.removeEventListener('mousedown', onCompatMouseOrClickCapture, true)
    scrollEl.removeEventListener('mousemove', onCompatMouseOrClickCapture, true)
    scrollEl.removeEventListener('mouseup', onCompatMouseOrClickCapture, true)
    scrollEl.removeEventListener('click', onCompatMouseOrClickCapture, true)
    scrollEl.removeEventListener('selectstart', onSelectOrDragStartCapture, true)
    scrollEl.removeEventListener('dragstart', onSelectOrDragStartCapture, true)
    scrollEl.removeEventListener('touchstart', onTouchStartCapture, true)
    scrollEl.removeEventListener('touchmove', onTouchMoveCapture, true)
    window.removeEventListener('pointermove', onPointerMoveCapture, true)
    window.removeEventListener('pointerup', onWindowPointerEnd, true)
    window.removeEventListener('mouseup', onWindowMouseUp, true)
    window.removeEventListener('pointercancel', onWindowPointerCancel, true)
    window.removeEventListener('blur', onWindowBlur)
    window.removeEventListener('keydown', onKeyDown, true)
    scrollEl.removeEventListener('scroll', onScroll)
    scrollEl.removeEventListener('wheel', onScrollWheel)
    unsubDocChange?.()
    unsubLayout()
    unsubDoc()
    unregisterHost()
    mo?.disconnect()
    dock.dispose()
    marginPeekBtn.remove()
    anchorAlert.remove()
    banner.remove()
    canvas.remove()
    overlayStore.release(docPath)
  }
}
