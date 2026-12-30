/**
 * Pure anchor-projection, target classification, margin-note grouping, transaction mapping,
 * and overflow detection helpers for Folio full-page anchored ink overlays (Phase 1 v2).
 *
 * Rendering, hit-testing, erasing, and margin overflow detection all share `computeGroupProjection`
 * so coordinates stay strictly consistent across Edit, Preview, narrow/wide viewports, and reloads.
 */

import { clamp, computeStrokeBBox, markStrokeSanitized, round2 } from './ink-engine.mjs'

export function makeGroupId() {
  return `g-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

export function cloneAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return anchor
  const next = { ...anchor }
  if (anchor.source) {
    next.source = {
      ...anchor.source,
      ...(Array.isArray(anchor.source.headingPath) ? { headingPath: [...anchor.source.headingPath] } : {}),
    }
  }
  if (anchor.orphanMeta) {
    next.orphanMeta = {
      ...anchor.orphanMeta,
      excludedRanges: Array.isArray(anchor.orphanMeta.excludedRanges)
        ? anchor.orphanMeta.excludedRanges.map(r => ({ from: r.from, to: r.to }))
        : [],
    }
  }
  return next
}

/** Shallow structural clone preserving immutable stroke references so `WeakMap` path caches stay warm. */
export function shallowCloneGroups(groups) {
  return groups.map(g => ({
    ...g,
    anchor: cloneAnchor(g.anchor),
    referenceBounds: g.referenceBounds ? { ...g.referenceBounds } : undefined,
    fallbackOrigin: g.fallbackOrigin ? { ...g.fallbackOrigin } : undefined,
    strokes: Array.isArray(g.strokes) ? g.strokes.slice() : [],
  }))
}

export function cloneGroups(groups) {
  return groups.map(g => ({
    ...g,
    anchor: cloneAnchor(g.anchor),
    referenceBounds: g.referenceBounds ? { ...g.referenceBounds } : undefined,
    fallbackOrigin: g.fallbackOrigin ? { ...g.fallbackOrigin } : undefined,
    strokes: g.strokes.map(s => ({
      ...s,
      points: s.points.map(pt => ({ ...pt })),
      bbox: s.bbox ? [...s.bbox] : computeStrokeBBox(s.points, s.size),
    })),
  }))
}

export function countGroupStrokes(groups) {
  let n = 0
  for (const g of groups) n += g.strokes.length
  return n
}

export function flattenGroupStrokes(groups) {
  const out = []
  for (const g of groups) {
    for (const s of g.strokes) out.push(s)
  }
  return out
}

/**
 * Snapshot-based undo/redo history for anchored ink groups (single-stroke granularity, cap 80 steps).
 * Preserves the `.strokes` convenience getter so existing callers & tests remain compatible.
 */
export class GroupHistory {
  constructor(initialGroups = []) {
    this.undoStack = []
    this.redoStack = []
    this.groups = shallowCloneGroups(initialGroups)
  }

  get strokes() {
    return flattenGroupStrokes(this.groups)
  }

  set strokes(nextStrokes) {
    // Compatibility fallback for direct v1-style writes in unit tests
    if (!Array.isArray(nextStrokes)) return
    if (nextStrokes.length === 0) {
      this.groups = []
      return
    }
    const existing = this.groups.length === 1 ? this.groups[0] : null
    if (existing) {
      this.groups = [{ ...existing, strokes: nextStrokes }]
    } else {
      this.groups = [
        {
          id: 'legacy-v1',
          anchor: { kind: 'legacy-page', refWidth: 720 },
          referenceBounds: { x: 0, y: 0, width: 720, height: 100 },
          transform: 'page',
          strokes: nextStrokes,
        },
      ]
    }
  }

  get canUndo() {
    return this.undoStack.length > 0
  }

  get canRedo() {
    return this.redoStack.length > 0
  }

  resetGroups(groups) {
    this.undoStack = []
    this.redoStack = []
    this.groups = shallowCloneGroups(groups)
  }

  reset(strokes) {
    if (Array.isArray(strokes) && strokes.length > 0 && strokes[0]?.anchor) {
      this.resetGroups(strokes)
      return
    }
    this.undoStack = []
    this.redoStack = []
    const list = Array.isArray(strokes) ? strokes : []
    this.groups = list.length > 0
      ? [
          {
            id: 'legacy-v1',
            anchor: { kind: 'legacy-page', refWidth: 720 },
            referenceBounds: { x: 0, y: 0, width: 720, height: 100 },
            transform: 'page',
            strokes: list.map(s => ({ ...s, points: [...s.points] })),
          },
        ]
      : []
  }

  commitGroups(nextGroups) {
    this.undoStack.push(this.groups)
    if (this.undoStack.length > 80) this.undoStack.shift()
    this.redoStack = []
    this.groups = nextGroups.filter(g => g.strokes.length > 0)
  }

  commit(nextStrokes) {
    if (Array.isArray(nextStrokes) && nextStrokes.length > 0 && nextStrokes[0]?.anchor) {
      this.commitGroups(nextStrokes)
      return
    }
    const list = Array.isArray(nextStrokes) ? nextStrokes : []
    const existing = this.groups.length === 1 ? this.groups[0] : null
    const nextGroups = list.length === 0
      ? []
      : existing
        ? [{ ...existing, strokes: list }]
        : [
            {
              id: 'legacy-v1',
              anchor: { kind: 'legacy-page', refWidth: 720 },
              referenceBounds: { x: 0, y: 0, width: 720, height: 100 },
              transform: 'page',
              strokes: list,
            },
          ]
    this.commitGroups(nextGroups)
  }

  undo() {
    if (this.undoStack.length === 0) return false
    this.redoStack.push(this.groups)
    this.groups = this.undoStack.pop()
    return true
  }

  redo() {
    if (this.redoStack.length === 0) return false
    this.undoStack.push(this.groups)
    this.groups = this.redoStack.pop()
    return true
  }
}

// ───────────────────────── Shared coordinate projection ─────────────────────────

/**
 * Computes the affine display projection from a group's local stroke coordinates
 * to canvas CSS coordinates `(canvasX, canvasY)` relative to `hostRect`.
 *
 * Forward: `canvasX = tx + localX * sx`, `canvasY = ty + localY * sy`
 * Inverse: `localX = (canvasX - tx) / sx`, `localY = (canvasY - ty) / sy`
 */
export function computeGroupProjection(group, resolved, contentBox, hostRect, panX = 0) {
  const anchor = group.anchor
  const originContentX = contentBox.left - hostRect.left
  const originContentY = contentBox.top - hostRect.top

  if (!anchor || anchor.kind === 'legacy-page') {
    const refW = Math.max(200, Number(anchor?.refWidth) || 720)
    const scale = clamp(contentBox.width / refW, 0.35, 3)
    return {
      visible: true,
      status: 'resolved',
      tx: originContentX + panX,
      ty: originContentY,
      sx: scale,
      sy: scale,
      alpha: 1,
      resolvedBlock: null,
      candidates: [],
      originViewportX: contentBox.left,
      originViewportY: contentBox.top,
    }
  }

  if (anchor.kind === 'page') {
    return {
      visible: true,
      status: 'resolved',
      tx: originContentX + panX,
      ty: originContentY,
      sx: 1,
      sy: 1,
      alpha: 1,
      resolvedBlock: null,
      candidates: [],
      originViewportX: contentBox.left,
      originViewportY: contentBox.top,
    }
  }

  // `block` or `margin` anchored group
  if (!resolved || resolved.status === 'not_rendered') {
    return {
      visible: false,
      status: 'not_rendered',
      tx: 0,
      ty: 0,
      sx: 1,
      sy: 1,
      alpha: 1,
      resolvedBlock: resolved?.block ?? null,
      candidates: [],
      originViewportX: null,
      originViewportY: null,
    }
  }

  if (resolved.status === 'deleted' || resolved.status === 'ambiguous') {
    const fb = group.fallbackOrigin ?? { x: group.referenceBounds?.x ?? 0, y: group.referenceBounds?.y ?? 0 }
    return {
      visible: true,
      status: resolved.status,
      tx: originContentX + fb.x + panX,
      ty: originContentY + fb.y,
      sx: 1,
      sy: 1,
      alpha: 0.5,
      resolvedBlock: null,
      candidates: resolved.status === 'ambiguous' ? (resolved.candidates ?? []) : [],
      originViewportX: contentBox.left + fb.x,
      originViewportY: contentBox.top + fb.y,
    }
  }

  // `resolved.status === 'resolved'`
  const ref = group.referenceBounds ?? { x: 0, y: 0, width: 100, height: 24 }
  const curContent = resolved.contentRect ?? resolved.rect
  const curOuter = resolved.rect ?? curContent

  if (anchor.kind === 'margin') {
    const useBlockEdge = anchor.edge === 'block'
    const edgeViewportX = useBlockEdge
      ? (anchor.side === 'right' ? curContent.x + curContent.width : curContent.x)
      : (anchor.side === 'right' ? contentBox.left + contentBox.width : contentBox.left)
    const midViewportY = curContent.y + curContent.height / 2
    return {
      visible: true,
      status: 'resolved',
      tx: (edgeViewportX - hostRect.left) + panX,
      ty: midViewportY - hostRect.top,
      sx: 1,
      sy: 1,
      alpha: 1,
      resolvedBlock: resolved.block,
      candidates: [],
      originViewportX: edgeViewportX,
      originViewportY: midViewportY,
    }
  }

  // `anchor.kind === 'block'`
  if (anchor.blockType === 'math-block') {
    const curCx = curContent.x + curContent.width / 2
    const curCy = curContent.y + curContent.height / 2
    let sx = 1
    let sy = 1
    if (resolved.sourceMode !== true && group.transform === 'content-scale') {
      const rw = curContent.width / Math.max(1, ref.width)
      const rh = curContent.height / Math.max(1, ref.height)
      // Translate-only within ±15% normal cross-view rendering variance; scale only if formula actually resized
      if (Math.abs(rw - 1) > 0.15 || Math.abs(rh - 1) > 0.15) {
        const uniform = clamp(Math.min(rw, rh), 0.5, 2.5)
        sx = uniform
        sy = uniform
      }
    }
    return {
      visible: true,
      status: 'resolved',
      tx: (curCx - hostRect.left) + panX,
      ty: curCy - hostRect.top,
      sx,
      sy,
      alpha: 1,
      resolvedBlock: resolved.block,
      candidates: [],
      originViewportX: curCx,
      originViewportY: curCy,
    }
  }

  if (anchor.blockType === 'image') {
    const sx = group.transform === 'content-scale' ? clamp(curContent.width / Math.max(1, ref.width), 0.25, 4) : 1
    const sy = group.transform === 'content-scale' ? clamp(curContent.height / Math.max(1, ref.height), 0.25, 4) : 1
    return {
      visible: true,
      status: 'resolved',
      tx: (curContent.x - hostRect.left) + panX,
      ty: curContent.y - hostRect.top,
      sx,
      sy,
      alpha: 1,
      resolvedBlock: resolved.block,
      candidates: [],
      originViewportX: curContent.x,
      originViewportY: curContent.y,
    }
  }

  // Prose blocks (`heading`, `paragraph`, `list-item`, `blockquote`, `code-block`, `table`, `hr`): pure translate
  return {
    visible: true,
    status: 'resolved',
    tx: (curOuter.x - hostRect.left) + panX,
    ty: curOuter.y - hostRect.top,
    sx: 1,
    sy: 1,
    alpha: 1,
    resolvedBlock: resolved.block,
    candidates: [],
    originViewportX: curOuter.x,
    originViewportY: curOuter.y,
  }
}

export function projectPoint(proj, pt) {
  return { x: proj.tx + pt.x * proj.sx, y: proj.ty + pt.y * proj.sy }
}

export function unprojectPoint(proj, canvasX, canvasY) {
  return {
    x: round2((canvasX - proj.tx) / (proj.sx || 1)),
    y: round2((canvasY - proj.ty) / (proj.sy || 1)),
  }
}

export function computeProjectedGroupCanvasBBox(group, proj) {
  if (!proj.visible || !group.strokes || group.strokes.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const s of group.strokes) {
    const b = s.bbox ?? computeStrokeBBox(s.points, s.size)
    const x0 = proj.tx + b[0] * proj.sx
    const y0 = proj.ty + b[1] * proj.sy
    const x1 = proj.tx + b[2] * proj.sx
    const y1 = proj.ty + b[3] * proj.sy
    if (Math.min(x0, x1) < minX) minX = Math.min(x0, x1)
    if (Math.min(y0, y1) < minY) minY = Math.min(y0, y1)
    if (Math.max(x0, x1) > maxX) maxX = Math.max(x0, x1)
    if (Math.max(y0, y1) > maxY) maxY = Math.max(y0, y1)
  }
  if (!Number.isFinite(minX)) return null
  return { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY }
}

// ───────────────────────── Post-stroke anchor selection & grouping ─────────────────────────

function rectIntersectArea(a, b) {
  const x0 = Math.max(a.left, b.left)
  const y0 = Math.max(a.top, b.top)
  const x1 = Math.min(a.right, b.right)
  const y1 = Math.min(a.bottom, b.bottom)
  if (x1 <= x0 || y1 <= y0) return 0
  return (x1 - x0) * (y1 - y0)
}

function docRectToBox(r) {
  return { left: r.x, top: r.y, right: r.x + r.width, bottom: r.y + r.height, width: r.width, height: r.height }
}

function boxGap(a, b) {
  const gx = a.right < b.left ? b.left - a.right : b.right < a.left ? a.left - b.right : 0
  const gy = a.bottom < b.top ? b.top - a.bottom : b.bottom < a.top ? a.top - b.bottom : 0
  return { gx, gy }
}

function pointsViewportBox(viewportPoints, size) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const pt of viewportPoints) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  const pad = Math.max(2, (size || 4) * 0.5)
  const left = minX - pad
  const top = minY - pad
  const right = maxX + pad
  const bottom = maxY + pad
  return {
    left,
    top,
    right,
    bottom,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
    cx: (left + right) / 2,
    cy: (top + bottom) / 2,
  }
}

/**
 * Classifies a completed stroke (in viewport coordinates) into either:
 * - An existing anchored group (preserving multi-stroke words/superscripts and multi-stroke block markup)
 * - A newly created `block` anchor (when enclosing/overlapping a formula, image, or prose block)
 * - A newly created `margin` anchor (handwriting beside content)
 * - A newly created `page` anchor (blank freeform space)
 *
 * Counterexamples guaranteed:
 * 1. Rapidly circling Formula 1 then Formula 2 creates TWO distinct `block` groups (never merged).
 * 2. Writing `E = mc` in the right margin, pausing, then adding superscript `²` merges into ONE `margin` group.
 */
export function selectTargetGroupForStroke({
  viewportPoints,
  strokeSize,
  visibleBlocks,
  existingGroups,
  getProjection,
  contentBox,
  hostRect,
  panX = 0,
}) {
  const sb = pointsViewportBox(viewportPoints, strokeSize)
  const sbArea = Math.max(1, sb.width * sb.height)
  const sbExpanded = {
    left: sb.left - 4,
    top: sb.top - 4,
    right: sb.right + 4,
    bottom: sb.bottom + 4,
  }

  // 1. Evaluate direct block enclosure / overlap (math & image take priority over surrounding prose)
  let bestMediaHit = null
  let bestMediaScore = 0
  let bestProseHit = null
  let bestProseScore = 0

  for (const hit of visibleBlocks) {
    const isMedia = hit.block.blockType === 'math-block' || hit.block.blockType === 'image'
    const targetBox = docRectToBox(isMedia ? hit.contentRect : hit.rect)
    const targetArea = Math.max(1, targetBox.width * targetBox.height)
    const inter = rectIntersectArea(sbExpanded, targetBox)
    const encloseRatio = inter / targetArea
    const strokeRatio = inter / sbArea
    const targetCx = (targetBox.left + targetBox.right) / 2
    const targetCy = (targetBox.top + targetBox.bottom) / 2
    const centerEnclosed =
      targetCx >= sb.left && targetCx <= sb.right && targetCy >= sb.top && targetCy <= sb.bottom
    const strokeCenterInside =
      sb.cx >= targetBox.left - 6 && sb.cx <= targetBox.right + 6 && sb.cy >= targetBox.top - 6 && sb.cy <= targetBox.bottom + 6

    if (isMedia) {
      if (encloseRatio >= 0.45 || centerEnclosed || strokeRatio >= 0.22 || strokeCenterInside) {
        const score = (centerEnclosed ? 4 : 0) + encloseRatio * 3 + strokeRatio * 2
        if (score > bestMediaScore) {
          bestMediaScore = score
          bestMediaHit = hit
        }
      }
    } else if (inter > 0) {
      if (encloseRatio >= 0.45 || strokeRatio >= 0.25 || strokeCenterInside) {
        const score = encloseRatio * 2 + strokeRatio * 2 + (strokeCenterInside ? 1 : 0)
        if (score > bestProseScore) {
          bestProseScore = score
          bestProseHit = hit
        }
      }
    }
  }

  const directHit = bestMediaHit ?? bestProseHit
  if (directHit !== null) {
    const blk = directHit.block
    // Reuse an existing block group ONLY if it targets the exact same block (never merges Formula 1 & Formula 2!)
    for (const g of existingGroups) {
      if (g.anchor?.kind !== 'block') continue
      const proj = getProjection(g)
      if (
        proj.status === 'resolved'
        && proj.resolvedBlock
        && proj.resolvedBlock.blockType === blk.blockType
        && proj.resolvedBlock.from === blk.from
        && proj.resolvedBlock.to === blk.to
      ) {
        return { kind: 'existing', group: g, proj }
      }
    }

    const isMedia = blk.blockType === 'math-block' || blk.blockType === 'image'
    const refRect = isMedia ? directHit.contentRect : directHit.rect
    const originViewportX = blk.blockType === 'math-block' ? refRect.x + refRect.width / 2 : refRect.x
    const originViewportY = blk.blockType === 'math-block' ? refRect.y + refRect.height / 2 : refRect.y
    const newGroup = {
      id: makeGroupId(),
      anchor: {
        kind: 'block',
        blockType: blk.blockType,
        source: {
          from: blk.from,
          to: blk.to,
          exact: blk.exact,
          prefix: blk.prefix,
          suffix: blk.suffix,
          ...(Array.isArray(blk.headingPath) && blk.headingPath.length > 0 ? { headingPath: [...blk.headingPath] } : {}),
        },
      },
      referenceBounds: {
        x: round2(refRect.x - contentBox.left),
        y: round2(refRect.y - contentBox.top),
        width: round2(refRect.width),
        height: round2(refRect.height),
      },
      fallbackOrigin: {
        x: round2(originViewportX - contentBox.left),
        y: round2(originViewportY - contentBox.top),
      },
      transform: isMedia ? 'content-scale' : 'translate',
      strokes: [],
    }
    const proj = {
      visible: true,
      status: 'resolved',
      tx: (originViewportX - hostRect.left) + panX,
      ty: originViewportY - hostRect.top,
      sx: 1,
      sy: 1,
      alpha: 1,
      resolvedBlock: blk,
      candidates: [],
      originViewportX,
      originViewportY,
    }
    return { kind: 'new', group: newGroup, proj }
  }

  // 2. Stroke is in margin or blank area: check spatial proximity to any existing margin/page group first
  // (Ensures multi-stroke words and delayed superscripts stay together in one group!)
  const sbCanvas = {
    left: sb.left - hostRect.left,
    top: sb.top - hostRect.top,
    right: sb.right - hostRect.left,
    bottom: sb.bottom - hostRect.top,
  }
  let bestExisting = null
  let bestDist = Infinity
  for (const g of existingGroups) {
    if (g.anchor?.kind !== 'margin' && g.anchor?.kind !== 'page') continue
    const proj = getProjection(g)
    if (!proj.visible || proj.status !== 'resolved') continue
    const gBox = computeProjectedGroupCanvasBBox(g, proj)
    if (!gBox) continue
    const { gx, gy } = boxGap(sbCanvas, gBox)
    if (gx <= 64 && gy <= 42) {
      const d = Math.hypot(gx, gy)
      if (d < bestDist) {
        bestDist = d
        bestExisting = { group: g, proj }
      }
    }
  }
  if (bestExisting !== null) {
    return { kind: 'existing', group: bestExisting.group, proj: bestExisting.proj }
  }

  // 3. Check if stroke lies horizontally beside a visible block -> create a `margin` anchor
  let bestNeighbor = null
  let bestVertDist = Infinity
  for (const hit of visibleBlocks) {
    const isMedia = hit.block.blockType === 'math-block' || hit.block.blockType === 'image'
    const refRect = isMedia ? hit.contentRect : hit.rect
    const top = refRect.y - 28
    const bottom = refRect.y + refRect.height + 28
    if (sb.bottom >= top && sb.top <= bottom) {
      const midY = refRect.y + refRect.height / 2
      const dy = Math.abs(sb.cy - midY)
      const mediaBias = isMedia ? -10 : 0
      if (dy + mediaBias < bestVertDist) {
        bestVertDist = dy + mediaBias
        bestNeighbor = hit
      }
    }
  }

  if (bestNeighbor !== null) {
    const blk = bestNeighbor.block
    const isMedia = blk.blockType === 'math-block' || blk.blockType === 'image'
    const refRect = isMedia ? bestNeighbor.contentRect : bestNeighbor.rect
    const contentRight = contentBox.left + contentBox.width
    const outsideRight = sb.left >= contentRight - 14
    const outsideLeft = sb.right <= contentBox.left + 14
    const side = outsideLeft
      ? 'left'
      : outsideRight
        ? 'right'
        : sb.cx >= refRect.x + refRect.width / 2
          ? 'right'
          : 'left'
    const edge = (outsideRight || outsideLeft || !isMedia) ? 'content' : 'block'
    const originViewportX =
      edge === 'block'
        ? (side === 'right' ? refRect.x + refRect.width : refRect.x)
        : (side === 'right' ? contentRight : contentBox.left)
    const originViewportY = refRect.y + refRect.height / 2

    const newGroup = {
      id: makeGroupId(),
      anchor: {
        kind: 'margin',
        side,
        edge,
        blockType: blk.blockType,
        source: {
          from: blk.from,
          to: blk.to,
          exact: blk.exact,
          prefix: blk.prefix,
          suffix: blk.suffix,
          ...(Array.isArray(blk.headingPath) && blk.headingPath.length > 0 ? { headingPath: [...blk.headingPath] } : {}),
        },
      },
      referenceBounds: {
        x: round2(refRect.x - contentBox.left),
        y: round2(refRect.y - contentBox.top),
        width: round2(refRect.width),
        height: round2(refRect.height),
      },
      fallbackOrigin: {
        x: round2(originViewportX - contentBox.left),
        y: round2(originViewportY - contentBox.top),
      },
      transform: 'translate',
      strokes: [],
    }
    const proj = {
      visible: true,
      status: 'resolved',
      tx: (originViewportX - hostRect.left) + panX,
      ty: originViewportY - hostRect.top,
      sx: 1,
      sy: 1,
      alpha: 1,
      resolvedBlock: blk,
      candidates: [],
      originViewportX,
      originViewportY,
    }
    return { kind: 'new', group: newGroup, proj }
  }

  // 4. Blank freeform page area far from any block
  const newGroup = {
    id: makeGroupId(),
    anchor: { kind: 'page' },
    referenceBounds: {
      x: 0,
      y: 0,
      width: round2(contentBox.width),
      height: round2(contentBox.height),
    },
    fallbackOrigin: { x: 0, y: 0 },
    transform: 'translate',
    strokes: [],
  }
  const proj = {
    visible: true,
    status: 'resolved',
    tx: (contentBox.left - hostRect.left) + panX,
    ty: contentBox.top - hostRect.top,
    sx: 1,
    sy: 1,
    alpha: 1,
    resolvedBlock: null,
    candidates: [],
    originViewportX: contentBox.left,
    originViewportY: contentBox.top,
  }
  return { kind: 'new', group: newGroup, proj }
}

/** Converts viewport stroke samples into local coordinates of a chosen group projection. */
export function convertViewportStrokeToGroupLocal(viewportStroke, proj, hostRect) {
  const localPoints = viewportStroke.points.map(pt => {
    const canvasX = pt.x - hostRect.left
    const canvasY = pt.y - hostRect.top
    const loc = unprojectPoint(proj, canvasX, canvasY)
    const clean = { x: loc.x, y: loc.y, p: pt.p }
    if (pt.tx !== undefined) clean.tx = pt.tx
    if (pt.ty !== undefined) clean.ty = pt.ty
    return clean
  })
  const avgScale = (Math.abs(proj.sx || 1) + Math.abs(proj.sy || 1)) / 2
  const localSize = round2(clamp(viewportStroke.size / Math.max(0.25, avgScale), 0.8, 64))
  return markStrokeSanitized({
    id: viewportStroke.id,
    tool: viewportStroke.tool,
    colorId: viewportStroke.colorId,
    size: localSize,
    points: localPoints,
    bbox: computeStrokeBBox(localPoints, localSize),
  })
}

// ───────────────────────── Live transaction mapping ─────────────────────────

export function normalizeMathExact(exact) {
  const trimmed = String(exact ?? '').trim()
  if (trimmed.startsWith('$$') && trimmed.endsWith('$$') && trimmed.length >= 4) {
    return trimmed.slice(2, -2).trim().replace(/\s+/g, ' ')
  }
  return trimmed.replace(/\s+/g, ' ')
}

export function blockMatchesAnchorExact(block, anchor) {
  if (!block || !anchor || !anchor.source) return false
  if (block.blockType !== anchor.blockType) return false
  if (block.exact === anchor.source.exact) return true
  if (anchor.blockType === 'math-block') {
    return normalizeMathExact(block.exact) === normalizeMathExact(anchor.source.exact)
  }
  return false
}

export function sameHeadingPath(a, b) {
  const la = Array.isArray(a) ? a : []
  const lb = Array.isArray(b) ? b : []
  if (la.length !== lb.length) return false
  for (let i = 0; i < la.length; i++) {
    if (la[i] !== lb[i]) return false
  }
  return true
}

function isRangeInList(range, list) {
  if (!Array.isArray(list) || list.length === 0) return false
  return list.some(item => item.from === range.from && item.to === range.to)
}

function buildInitialLiveState(g) {
  const orphaned = g.anchor.orphaned === true
  const meta = orphaned ? g.anchor.orphanMeta : null
  return {
    from: g.anchor.source.from,
    to: g.anchor.source.to,
    deletedInSession: orphaned,
    deletedRange: orphaned
      ? (meta ? { from: meta.deletedFrom, to: meta.deletedTo } : { from: g.anchor.source.from, to: g.anchor.source.from })
      : null,
    excludedSiblings:
      orphaned && meta && Array.isArray(meta.excludedRanges)
        ? meta.excludedRanges.map(r => ({ from: r.from, to: r.to }))
        : [],
    restoredRange: null,
    resolvedBlock: null,
  }
}

/**
 * Updates per-group runtime anchor tracking (`liveRange`, `deletedInSession`, `deletedRange`,
 * `excludedSiblings`, `restoredRange`) on a live editor transaction.
 *
 * - On deletion, records the deleted site `[deletedFrom, deletedTo]` and captures all pre-existing
 *   untouched matching siblings as `excludedSiblings` so another identical template section can NEVER be stolen.
 * - Continuously maps both `deletedRange` and `excludedSiblings` across subsequent edits via `change.mapPos`.
 * - Sets `restoredRange` ONLY when a transaction inserts matching content touching `deletedRange`
 *   (e.g. Ctrl+Z Undo or re-typing in place) that is NOT in `excludedSiblings`.
 */
export function applyDocumentChangeToLiveAnchors(groups, liveStateMap, change, currentBlocks = []) {
  if (change.isExternal) {
    liveStateMap.clear()
    return false
  }
  const blocks = Array.isArray(currentBlocks) ? currentBlocks : []
  const changes = Array.isArray(change.changes) ? change.changes : []
  let anyChanged = false

  for (const g of groups) {
    if (!g.anchor || (g.anchor.kind !== 'block' && g.anchor.kind !== 'margin')) continue
    let st = liveStateMap.get(g.id)
    if (!st) {
      st = buildInitialLiveState(g)
      liveStateMap.set(g.id, st)
    }

    if (st.deletedInSession) {
      // 1. Continuously map pre-existing excluded siblings through the transaction
      const prevSiblings = Array.isArray(st.excludedSiblings) ? st.excludedSiblings : []
      const nextSiblings = []
      for (const sib of prevSiblings) {
        const sf = change.mapPos(sib.from, 1)
        const stTo = change.mapPos(sib.to, -1)
        if (sf < stTo) nextSiblings.push({ from: sf, to: stTo })
      }
      st.excludedSiblings = nextSiblings

      // 2. If a prior transaction already set `restoredRange` before rAF/save consumed it, keep it mapped
      if (st.restoredRange) {
        const rf = change.mapPos(st.restoredRange.from, 1)
        const rt = change.mapPos(st.restoredRange.to, -1)
        const stillValid =
          rf < rt
          && blocks.some(
            b => b.from === rf && b.to === rt && blockMatchesAnchorExact(b, g.anchor) && !isRangeInList(b, nextSiblings),
          )
        st.restoredRange = stillValid ? { from: rf, to: rt } : null
      }

      // 3. Map the tracked deleted site `deletedRange` and detect transaction-proven restoration
      const oldD = st.deletedRange ?? { from: st.from, to: st.from }
      let dFrom
      let dTo
      if (oldD.from === oldD.to) {
        const p = change.mapPos(oldD.from, -1)
        dFrom = p
        dTo = p
      } else {
        const rawFrom = change.mapPos(oldD.from, 1)
        const rawTo = change.mapPos(oldD.to, -1)
        if (rawFrom > rawTo) {
          dFrom = rawTo
          dTo = rawTo
        } else {
          dFrom = rawFrom
          dTo = rawTo
        }
      }

      let touchedInsertion = false
      let insMin = dFrom
      let insMax = dTo
      for (const ch of changes) {
        if (ch.fromB < ch.toB && ch.fromA <= oldD.to && ch.toA >= oldD.from) {
          touchedInsertion = true
          if (ch.fromB < insMin) insMin = ch.fromB
          if (ch.toB > insMax) insMax = ch.toB
        }
      }

      if (touchedInsertion) {
        const maxNonUndoSpan = Math.max(160, g.anchor.source.exact.length * 4)
        const expandedLen = insMax - insMin
        if (change.isUndo || expandedLen <= maxNonUndoSpan) {
          dFrom = insMin
          dTo = insMax
        }
        const srcHp = g.anchor.source.headingPath
        const candidates = blocks.filter(b => {
          if (!blockMatchesAnchorExact(b, g.anchor)) return false
          if (isRangeInList(b, nextSiblings)) return false
          if (b.to <= insMin || b.from >= insMax) return false
          if (Array.isArray(srcHp) && srcHp.length > 0 && !sameHeadingPath(b.headingPath, srcHp)) return false
          return true
        })
        if (candidates.length === 1) {
          st.restoredRange = { from: candidates[0].from, to: candidates[0].to }
          anyChanged = true
        } else if (candidates.length > 1) {
          candidates.sort((a, b) => Math.abs(a.from - g.anchor.source.from) - Math.abs(b.from - g.anchor.source.from))
          st.restoredRange = { from: candidates[0].from, to: candidates[0].to }
          anyChanged = true
        }
      }

      if (dFrom !== oldD.from || dTo !== oldD.to) anyChanged = true
      st.deletedRange = { from: dFrom, to: dTo }
      st.from = dFrom
      st.to = dTo
      continue
    }

    const oldFrom = st.from
    const oldTo = st.to
    let touched = false
    let nearContextTouched = false
    for (const ch of changes) {
      // Strictly overlapping edit inside/spanning [oldFrom, oldTo]
      if (ch.fromA < oldTo && ch.toA > oldFrom) {
        touched = true
      }
      // Edit within surrounding 48-char prefix/suffix context window
      if (ch.toA >= Math.max(0, oldFrom - 48) && ch.fromA <= oldTo + 48) {
        nearContextTouched = true
      }
    }

    const nextFrom = change.mapPos(oldFrom, 1)
    const nextTo = change.mapPos(oldTo, -1)

    let destroyed = false
    if (touched) {
      if (nextFrom >= nextTo) {
        destroyed = true
      } else {
        const slice = change.getSlice(nextFrom, nextTo)
        if (g.anchor.blockType === 'math-block' || g.anchor.blockType === 'image') {
          const normOld =
            g.anchor.blockType === 'math-block'
              ? normalizeMathExact(g.anchor.source.exact)
              : g.anchor.source.exact.trim().replace(/\s+/g, ' ')
          const normNew =
            g.anchor.blockType === 'math-block'
              ? normalizeMathExact(slice)
              : slice.trim().replace(/\s+/g, ' ')
          if (normNew !== normOld) destroyed = true
        } else if (slice.trim() === '') {
          destroyed = true
        }
      }
    }

    if (destroyed) {
      const delFrom = Math.min(nextFrom, nextTo)
      const delTo = Math.max(nextFrom, nextTo)
      const excludedSiblings = blocks
        .filter(b => {
          if (!blockMatchesAnchorExact(b, g.anchor)) return false
          const insertedByThisTx = changes.some(ch => ch.fromB < ch.toB && ch.fromB <= b.from && ch.toB >= b.to)
          return !insertedByThisTx
        })
        .map(b => ({ from: b.from, to: b.to }))
      st.from = delFrom
      st.to = delTo
      st.deletedInSession = true
      st.deletedRange = { from: delFrom, to: delTo }
      st.excludedSiblings = excludedSiblings
      st.restoredRange = null
      st.resolvedBlock = null
      anyChanged = true
      continue
    }

    if (nextFrom !== oldFrom || nextTo !== oldTo || nearContextTouched) {
      anyChanged = true
    }
    st.from = nextFrom
    st.to = nextTo
  }
  return anyChanged
}

/** Detects whether any visible margin/page ink extends past the left/right edges of the overlay canvas. */
export function computeHorizontalOverflow(groups, getUnpannedProjection, hostWidth) {
  let maxRight = 0
  let minLeft = hostWidth
  let hasMarginOverflow = false
  for (const g of groups) {
    if (g.anchor?.kind !== 'margin' && g.anchor?.kind !== 'page') continue
    const proj = getUnpannedProjection(g)
    if (!proj.visible || proj.status !== 'resolved') continue
    const box = computeProjectedGroupCanvasBBox(g, proj)
    if (!box) continue
    if (box.right > maxRight) maxRight = box.right
    if (box.left < minLeft) minLeft = box.left
    if (box.right > hostWidth - 8 || box.left < 8) hasMarginOverflow = true
  }
  return {
    hasOverflow: hasMarginOverflow,
    rightOverflowPx: maxRight > hostWidth - 8 ? Math.ceil(maxRight - hostWidth + 28) : 0,
    leftOverflowPx: minLeft < 8 ? Math.ceil(28 - minLeft) : 0,
  }
}

/**
 * Computes the lowest stroke bottom Y coordinate relative to `contentBox.top` (document coordinates)
 * across all groups (`page`, `legacy-page`, `block`, `margin`), falling back cleanly to `fallbackOrigin`
 * for virtualized off-screen block groups so freeform ink below body text is never clipped on reopen.
 */
export function computeMaxInkBottomDocY(groups, getUnpannedProjection, contentBox, hostRect) {
  let maxBottom = 0
  const originContentY = contentBox.top - hostRect.top
  for (const g of groups) {
    if (!g || !Array.isArray(g.strokes) || g.strokes.length === 0) continue
    const proj = getUnpannedProjection ? getUnpannedProjection(g) : null
    if (proj && proj.visible) {
      const box = computeProjectedGroupCanvasBBox(g, proj)
      if (box) {
        const docBottom = box.bottom - originContentY
        if (docBottom > maxBottom) maxBottom = docBottom
      }
      continue
    }
    const baseY = g.anchor?.kind === 'page' || g.anchor?.kind === 'legacy-page'
      ? 0
      : (g.fallbackOrigin?.y ?? g.referenceBounds?.y ?? 0)
    const scaleY = g.anchor?.kind === 'legacy-page'
      ? clamp(contentBox.width / Math.max(200, Number(g.anchor.refWidth) || 720), 0.35, 3)
      : 1
    for (const s of g.strokes) {
      const b = s.bbox ?? computeStrokeBBox(s.points, s.size)
      const docBottom = baseY + b[3] * scaleY
      if (docBottom > maxBottom) maxBottom = docBottom
    }
  }
  return maxBottom > 0 ? Math.ceil(maxBottom) : 0
}

/**
 * Computes the extra bottom padding (in px) needed for on-demand OneNote-style vertical freeform handwriting.
 *
 * - Never pre-allocates blank tail space simply because writing mode was toggled on or the user scrolled
 *   normally to read the bottom of a note (keeps the scrollbar length and bottom faithful to body content).
 * - While writing (`writing === true`):
 *   - Keeps any already-extended runway (`currentExtraBottom`) stable during the active session.
 *   - Keeps enough space for saved/drawn strokes below body text (`inkTotal`).
 *   - Only grows further when triggered by explicit user intent:
 *     1. `expandRequested === true` (user overscrolled past the bottom via wheel or touch pull-up).
 *     2. `inkTriggered === true` (user finished a stroke near the bottom edge of the current canvas).
 * - When not writing (`writing === false`) and ink is visible (`visible === true`):
 *   - Collapses excess empty tail pages while keeping strokes below body text fully scrollable.
 * - When neither writing nor visible: returns 0 (restores untouched note height).
 */
export function computeFreeformExtraBottom({
  writing,
  visible,
  viewportHeight,
  docTopOffset,
  naturalContentBottom,
  baseBottomPadding,
  maxInkBottomDocY,
  desiredScrollTop,
  currentExtraBottom,
  expandRequested = false,
  inkTriggered = false,
}) {
  if (!writing && !visible) return 0
  const vh = Math.max(240, Math.round(viewportHeight || 0))
  const naturalTotal = Math.max(0, naturalContentBottom + baseBottomPadding)
  const inkBottomPad = 120
  const inkTotal = maxInkBottomDocY > 0 ? docTopOffset + maxInkBottomDocY + inkBottomPad : 0

  if (!writing) {
    if (inkTotal <= Math.max(vh, naturalTotal)) return 0
    return Math.ceil(inkTotal - naturalTotal)
  }

  const baseFloor = Math.max(vh, naturalTotal)
  const currentTotal = Math.max(baseFloor, naturalTotal + Math.max(0, currentExtraBottom))
  const expandChunk = Math.round(vh * 0.75)

  let targetTotal = Math.max(currentTotal, inkTotal)

  if (expandRequested) {
    const scrollBottom = Math.max(0, desiredScrollTop) + vh
    const minBelowScroll = Math.round(vh * 0.45)
    if (scrollBottom + minBelowScroll > targetTotal) {
      targetTotal = scrollBottom + expandChunk
    }
  }

  if (inkTriggered && maxInkBottomDocY > 0) {
    const inkBottom = docTopOffset + maxInkBottomDocY
    const nearBottomMargin = Math.max(120, Math.round(vh * 0.25))
    if (inkBottom + nearBottomMargin > targetTotal) {
      targetTotal = inkTotal + expandChunk
    }
  }

  if (targetTotal <= baseFloor) return 0
  return Math.max(0, Math.ceil(targetTotal - naturalTotal))
}
