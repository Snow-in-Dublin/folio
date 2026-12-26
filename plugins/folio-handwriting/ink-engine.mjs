/**
 * Pure pressure-sensitive ink engine for Folio Handwriting plugin.
 *
 * - Supports real stylus pressure, tilt shading, and coalesced high-frequency events.
 * - Strict palm rejection & pen-only default (`inputMode: 'pen-only'`), with one-click toggle to `'all'`.
 * - Unified vector outline path used for both real-time Canvas2D rendering and standard SVG export.
 */

export const INK_COLORS = Object.freeze([
  { id: 'ink', label: '墨色', light: '#1f1d1a', dark: '#eceae4', hlLight: '#d9c89e', hlDark: '#8a7a52' },
  { id: 'cobalt', label: '钴蓝', light: '#2858a8', dark: '#7aa6ee', hlLight: '#7eaaf5', hlDark: '#4f7ed1' },
  { id: 'crimson', label: '朱红', light: '#b83730', dark: '#f0716a', hlLight: '#f38c84', hlDark: '#c9564e' },
  { id: 'emerald', label: '松绿', light: '#1f7a4c', dark: '#6ac48b', hlLight: '#7ad4a0', hlDark: '#3f9664' },
  { id: 'amber', label: '琥珀', light: '#b56c0c', dark: '#f0b849', hlLight: '#f6d155', hlDark: '#d1a32c' },
])

export const INK_SIZES = Object.freeze([
  { id: 'sm', label: '细', pen: 2.2, highlighter: 12 },
  { id: 'md', label: '中', pen: 4.0, highlighter: 18 },
  { id: 'lg', label: '粗', pen: 7.2, highlighter: 26 },
])

export const PAPER_STYLES = Object.freeze([
  { id: 'dot', label: '点阵' },
  { id: 'grid', label: '网格' },
  { id: 'ruled', label: '横线' },
  { id: 'blank', label: '空白' },
])

const COLOR_BY_ID = new Map(INK_COLORS.map(c => [c.id, c]))

export function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val))
}

export function round2(val) {
  return Math.round(val * 100) / 100
}

export function isDarkTheme(doc = typeof document !== 'undefined' ? document : undefined) {
  return doc?.documentElement?.getAttribute('data-theme') === 'dark'
}

export function resolveStrokeColor(colorId, tool, dark = false) {
  const entry = COLOR_BY_ID.get(colorId) ?? INK_COLORS[0]
  if (tool === 'highlighter') return dark ? entry.hlDark : entry.hlLight
  return dark ? entry.dark : entry.light
}

export function resolveStrokeOpacity(stroke, dark = false) {
  if (typeof stroke.opacity === 'number' && Number.isFinite(stroke.opacity)) {
    return clamp(stroke.opacity, 0.05, 1)
  }
  return stroke.tool === 'highlighter' ? (dark ? 0.30 : 0.36) : 1
}

export function sizeForTool(sizeId, tool) {
  const preset = INK_SIZES.find(s => s.id === sizeId) ?? INK_SIZES[1]
  return tool === 'highlighter' ? preset.highlighter : preset.pen
}

/**
 * Classifies an incoming PointerEvent under palm rejection rules.
 *
 * - In `'pen-only'` mode (default):
 *   - `'pen'` -> `'draw'` (or `'erase'` when hardware eraser button is active)
 *   - `'touch'` -> `'ignore-palm'` when a stylus is down or contact area is palm-sized, else `'scroll'`
 *   - `'mouse'` -> `'reject-mouse'` (never draws until user toggles input mode)
 * - In `'all'` mode:
 *   - `'pen'` -> `'draw'` / `'erase'`
 *   - `'mouse'` -> `'draw'` (primary button only)
 *   - `'touch'` -> `'ignore-palm'` when stylus is down or palm-sized; `'scroll'` when >= 2 fingers; else `'draw'`
 */
export function classifyPointerInput(event, inputMode, options = {}) {
  const pointerType = event.pointerType || 'mouse'
  const activePenCount = options.activePenCount ?? 0
  const activeTouchCount = options.activeTouchCount ?? 0
  const width = typeof event.width === 'number' ? event.width : 0
  const height = typeof event.height === 'number' ? event.height : 0
  const isHardwareEraser = event.button === 5 || (typeof event.buttons === 'number' && (event.buttons & 32) !== 0)

  if (pointerType === 'pen') {
    if (event.button === 2) return 'ignore'
    return isHardwareEraser ? 'erase' : 'draw'
  }

  if (pointerType === 'touch') {
    // Real touchscreens (Windows Precision Touch / iPad / Android) routinely report normal fingertips
    // and thumbs at 38–64 CSS px; only reject when a stylus is active or contact is genuinely palm-sized.
    const isPalm = activePenCount > 0 || width > 80 || height > 80
    if (isPalm) return 'ignore-palm'
    if (inputMode === 'pen-only') return 'scroll'
    if (activeTouchCount >= 2) return 'scroll'
    return 'draw'
  }

  // mouse or unknown pointer
  if (event.button !== undefined && event.button !== 0) return 'ignore'
  if (inputMode === 'pen-only') return 'reject-mouse'
  return 'draw'
}

/**
 * Extracts normalized pressure for a pointer sample.
 * Uses real hardware pressure for stylus; falls back to smooth velocity-based pressure for mouse / non-pressure touch.
 */
export function computeSamplePressure(event, prevPoint) {
  const pointerType = event.pointerType || 'mouse'
  const raw = typeof event.pressure === 'number' && Number.isFinite(event.pressure) ? event.pressure : 0.5
  if (pointerType === 'pen') {
    if (raw > 0) {
      // Hardware stylus pressure; smooth gently with previous sample to suppress digitizer noise
      const p = clamp(raw, 0.05, 1)
      return prevPoint ? round2(prevPoint.p * 0.35 + p * 0.65) : round2(p)
    }
    return prevPoint ? prevPoint.p : 0.5
  }
  // Velocity-simulated pressure for mouse / non-pressure touch
  if (!prevPoint) return 0.52
  const dt = Math.max(4, (event.timeStamp ?? Date.now()) - prevPoint.t)
  const dist = Math.hypot((event._localX ?? 0) - prevPoint.x, (event._localY ?? 0) - prevPoint.y)
  const velocity = dist / dt // px/ms
  const target = clamp(0.72 - velocity * 0.28, 0.24, 0.78)
  return round2(prevPoint.p * 0.65 + target * 0.35)
}

export function computeStrokeBBox(points, size = 4) {
  if (!points || points.length === 0) return [0, 0, 0, 0]
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const pt of points) {
    if (pt.x < minX) minX = pt.x
    if (pt.y < minY) minY = pt.y
    if (pt.x > maxX) maxX = pt.x
    if (pt.y > maxY) maxY = pt.y
  }
  const pad = Math.max(2, size * 1.4)
  return [round2(minX - pad), round2(minY - pad), round2(maxX + pad), round2(maxY + pad)]
}

function thinPoints(points, minDist) {
  if (points.length <= 2) return points
  const out = [points[0]]
  let last = points[0]
  const minDistSq = minDist * minDist
  for (let i = 1; i < points.length - 1; i++) {
    const pt = points[i]
    const dx = pt.x - last.x
    const dy = pt.y - last.y
    if (dx * dx + dy * dy >= minDistSq) {
      out.push(pt)
      last = pt
    }
  }
  out.push(points[points.length - 1])
  return out
}

function buildCapPoints(cx, cy, startAngle, endAngle, radius, steps = 4) {
  const pts = []
  for (let i = 1; i < steps; i++) {
    const a = startAngle + ((endAngle - startAngle) * i) / steps
    pts.push([cx + Math.cos(a) * radius, cy + Math.sin(a) * radius])
  }
  return pts
}

function circlePath(cx, cy, r) {
  const rx = round2(r)
  const x0 = round2(cx - r)
  const x1 = round2(cx + r)
  const y = round2(cy)
  return `M${x0} ${y}A${rx} ${rx} 0 1 0 ${x1} ${y}A${rx} ${rx} 0 1 0 ${x0} ${y}Z`
}

function buildStrokeGeometry(stroke) {
  const rawPoints = stroke?.points
  if (!Array.isArray(rawPoints) || rawPoints.length === 0) return null
  const baseSize = clamp(Number(stroke.size) || 4, 0.8, 64)
  const isHighlighter = stroke.tool === 'highlighter'

  const pts = thinPoints(rawPoints, Math.max(0.75, baseSize * 0.18))
  if (pts.length === 1) {
    const p0 = pts[0]
    const r = isHighlighter
      ? baseSize * 0.5
      : Math.max(0.6, baseSize * 0.5 * (0.35 + 0.9 * clamp(p0.p ?? 0.5, 0.05, 1)))
    return { kind: 'circle', cx: p0.x, cy: p0.y, r }
  }

  // Compute cumulative arc length for clean start/end tapering
  const dists = new Array(pts.length).fill(0)
  for (let i = 1; i < pts.length; i++) {
    dists[i] = dists[i - 1] + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  }
  const totalLen = dists[pts.length - 1]
  if (totalLen < 0.35) {
    const p0 = pts[0]
    const r = Math.max(0.6, baseSize * 0.5 * (isHighlighter ? 1 : 0.35 + 0.9 * clamp(p0.p ?? 0.5, 0.05, 1)))
    return { kind: 'circle', cx: p0.x, cy: p0.y, r }
  }

  const taperLen = isHighlighter ? 0 : Math.min(baseSize * 2.4, totalLen * 0.25)
  const left = []
  const right = []
  let prevNx = 0
  let prevNy = -1

  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i]
    const prev = pts[Math.max(0, i - 1)]
    const next = pts[Math.min(pts.length - 1, i + 1)]
    let tx = next.x - prev.x
    let ty = next.y - prev.y
    const len = Math.hypot(tx, ty)
    let nx = prevNx
    let ny = prevNy
    if (len > 1e-4) {
      tx /= len
      ty /= len
      nx = -ty
      ny = tx
      prevNx = nx
      prevNy = ny
    }

    let r
    if (isHighlighter) {
      r = baseSize * 0.5
    } else {
      const p = clamp(typeof pt.p === 'number' ? pt.p : 0.5, 0.05, 1)
      const pressureScale = 0.25 + 1.15 * Math.pow(p, 0.85)
      const tiltMag = Math.hypot(pt.tx ?? 0, pt.ty ?? 0)
      const tiltScale = 1 + Math.min(0.45, tiltMag / 110)
      let taper = 1
      if (taperLen > 0) {
        const dStart = dists[i]
        const dEnd = totalLen - dStart
        if (dStart < taperLen) taper = Math.min(taper, 0.45 + 0.55 * (dStart / taperLen))
        if (dEnd < taperLen) taper = Math.min(taper, 0.45 + 0.55 * (dEnd / taperLen))
      }
      r = Math.max(0.45, baseSize * 0.5 * pressureScale * tiltScale * taper)
    }

    left.push([pt.x + nx * r, pt.y + ny * r])
    right.push([pt.x - nx * r, pt.y - ny * r])
  }

  // Round caps at start and end
  const first = pts[0]
  const last = pts[pts.length - 1]
  const startR = right[0]
  const endL = left[left.length - 1]

  const endRadius = Math.hypot(endL[0] - last.x, endL[1] - last.y)
  const endAngleL = Math.atan2(endL[1] - last.y, endL[0] - last.x)
  const endCap = buildCapPoints(last.x, last.y, endAngleL, endAngleL - Math.PI, endRadius, 4)

  const startRadius = Math.hypot(startR[0] - first.x, startR[1] - first.y)
  const startAngleR = Math.atan2(startR[1] - first.y, startR[0] - first.x)
  const startCap = buildCapPoints(first.x, first.y, startAngleR, startAngleR - Math.PI, startRadius, 4)

  const outline = [...left, ...endCap, ...right.reverse(), ...startCap]
  if (outline.length < 3) return null
  return { kind: 'outline', outline }
}

/**
 * Generates a closed, smooth SVG path string representing a variable-width pressure stroke
 * (or constant-width ribbon for highlighters).
 */
export function strokeToSvgPath(stroke) {
  const geom = buildStrokeGeometry(stroke)
  if (!geom) return ''
  if (geom.kind === 'circle') return circlePath(geom.cx, geom.cy, geom.r)

  const { outline } = geom
  // Smooth closed quadratic bezier contour through midpoints
  const parts = []
  const lastPt = outline[outline.length - 1]
  const firstPt = outline[0]
  const startMidX = round2((lastPt[0] + firstPt[0]) * 0.5)
  const startMidY = round2((lastPt[1] + firstPt[1]) * 0.5)
  parts.push(`M${startMidX} ${startMidY}`)

  for (let i = 0; i < outline.length; i++) {
    const cur = outline[i]
    const nxt = outline[(i + 1) % outline.length]
    const mx = round2((cur[0] + nxt[0]) * 0.5)
    const my = round2((cur[1] + nxt[1]) * 0.5)
    parts.push(`Q${round2(cur[0])} ${round2(cur[1])} ${mx} ${my}`)
  }
  parts.push('Z')
  return parts.join('')
}

/** Fast point-to-segment distance squared for stroke-level eraser hit testing. */
function distToSegmentSq(px, py, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const lenSq = dx * dx + dy * dy
  if (lenSq === 0) return (px - ax) * (px - ax) + (py - ay) * (py - ay)
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1)
  const projX = ax + t * dx
  const projY = ay + t * dy
  return (px - projX) * (px - projX) + (py - projY) * (py - projY)
}

export function hitTestStroke(stroke, x, y, radius = 10) {
  if (!stroke || !Array.isArray(stroke.points) || stroke.points.length === 0) return false
  const bbox = stroke.bbox ?? computeStrokeBBox(stroke.points, stroke.size)
  if (x < bbox[0] - radius || x > bbox[2] + radius || y < bbox[1] - radius || y > bbox[3] + radius) {
    return false
  }
  const thresh = radius + (stroke.size || 4) * 0.65
  const threshSq = thresh * thresh
  const pts = stroke.points
  if (pts.length === 1) {
    const dx = x - pts[0].x
    const dy = y - pts[0].y
    return dx * dx + dy * dy <= threshSq
  }
  for (let i = 1; i < pts.length; i++) {
    if (distToSegmentSq(x, y, pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y) <= threshSq) {
      return true
    }
  }
  return false
}

export function drawPaperBackground(ctx, width, height, paperStyle, dark) {
  if (!paperStyle || paperStyle === 'blank') return
  const step = 22
  ctx.save()
  ctx.strokeStyle = dark ? 'rgba(245, 243, 238, 0.09)' : 'rgba(31, 29, 26, 0.085)'
  ctx.fillStyle = dark ? 'rgba(245, 243, 238, 0.16)' : 'rgba(31, 29, 26, 0.15)'
  ctx.lineWidth = 1

  if (paperStyle === 'dot') {
    ctx.beginPath()
    for (let y = step; y < height; y += step) {
      for (let x = step; x < width; x += step) {
        ctx.moveTo(x + 1.05, y)
        ctx.arc(x, y, 1.05, 0, Math.PI * 2)
      }
    }
    ctx.fill()
  } else if (paperStyle === 'grid') {
    ctx.beginPath()
    for (let x = step; x < width; x += step) {
      ctx.moveTo(x + 0.5, 0)
      ctx.lineTo(x + 0.5, height)
    }
    for (let y = step; y < height; y += step) {
      ctx.moveTo(0, y + 0.5)
      ctx.lineTo(width, y + 0.5)
    }
    ctx.stroke()
  } else if (paperStyle === 'ruled') {
    const lineGap = 28
    ctx.beginPath()
    for (let y = lineGap; y < height; y += lineGap) {
      ctx.moveTo(0, y + 0.5)
      ctx.lineTo(width, y + 0.5)
    }
    ctx.stroke()
  }
  ctx.restore()
}

const svgPathCache = new WeakMap()
const pathCache = new WeakMap()
const sanitizedStrokeSet = new WeakSet()

export function markStrokeSanitized(stroke) {
  if (stroke && typeof stroke === 'object') sanitizedStrokeSet.add(stroke)
  return stroke
}

export function isStrokeSanitized(stroke) {
  return Boolean(stroke && typeof stroke === 'object' && sanitizedStrokeSet.has(stroke))
}

export function getCachedStrokeSvgPath(stroke) {
  if (!stroke || typeof stroke !== 'object') return ''
  if (stroke._live) return strokeToSvgPath(stroke)
  let cached = svgPathCache.get(stroke)
  if (cached === undefined) {
    cached = strokeToSvgPath(stroke)
    svgPathCache.set(stroke, cached)
  }
  return cached
}

function getCachedPath2D(stroke) {
  if (typeof Path2D === 'undefined') return null
  if (stroke._live) return null
  let cached = pathCache.get(stroke)
  if (!cached) {
    const d = getCachedStrokeSvgPath(stroke)
    cached = d ? new Path2D(d) : null
    if (cached) pathCache.set(stroke, cached)
  }
  return cached
}

/** Direct Canvas2D path fill for live strokes (zero SVG string build / C++ Path2D parse per frame). */
function fillLiveStrokeDirect(ctx, stroke, dark) {
  const geom = buildStrokeGeometry(stroke)
  if (!geom) return
  ctx.save()
  ctx.globalAlpha = resolveStrokeOpacity(stroke, dark)
  ctx.fillStyle = resolveStrokeColor(stroke.colorId, stroke.tool, dark)
  ctx.beginPath()
  if (geom.kind === 'circle') {
    ctx.arc(geom.cx, geom.cy, geom.r, 0, Math.PI * 2)
  } else {
    const { outline } = geom
    const lastPt = outline[outline.length - 1]
    const firstPt = outline[0]
    ctx.moveTo((lastPt[0] + firstPt[0]) * 0.5, (lastPt[1] + firstPt[1]) * 0.5)
    for (let i = 0; i < outline.length; i++) {
      const cur = outline[i]
      const nxt = outline[(i + 1) % outline.length]
      ctx.quadraticCurveTo(cur[0], cur[1], (cur[0] + nxt[0]) * 0.5, (cur[1] + nxt[1]) * 0.5)
    }
    ctx.closePath()
  }
  ctx.fill()
  ctx.restore()
}

export function renderStroke(ctx, stroke, dark) {
  if (stroke?._live) {
    fillLiveStrokeDirect(ctx, stroke, dark)
    return
  }
  const path = getCachedPath2D(stroke)
  if (!path) {
    fillLiveStrokeDirect(ctx, stroke, dark)
    return
  }
  ctx.save()
  ctx.globalAlpha = resolveStrokeOpacity(stroke, dark)
  ctx.fillStyle = resolveStrokeColor(stroke.colorId, stroke.tool, dark)
  ctx.fill(path)
  ctx.restore()
}

export function renderStrokes(ctx, strokes, options = {}) {
  const dark = Boolean(options.dark)
  const cullBounds = options.cullBounds ?? null // [minX, minY, maxX, maxY] in stroke space
  for (const stroke of strokes) {
    if (cullBounds) {
      const b = stroke.bbox ?? computeStrokeBBox(stroke.points, stroke.size)
      if (b[2] < cullBounds[0] || b[0] > cullBounds[2] || b[3] < cullBounds[1] || b[1] > cullBounds[3]) {
        continue
      }
    }
    renderStroke(ctx, stroke, dark)
  }
}

export function makeStrokeId() {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/** Simple undo/redo snapshot manager for stroke arrays (cap 80 steps). */
export class StrokeHistory {
  constructor(initialStrokes = []) {
    this.undoStack = []
    this.redoStack = []
    this.strokes = initialStrokes.map(s => ({ ...s, points: [...s.points] }))
  }

  get canUndo() {
    return this.undoStack.length > 0
  }

  get canRedo() {
    return this.redoStack.length > 0
  }

  reset(strokes) {
    this.undoStack = []
    this.redoStack = []
    this.strokes = strokes.map(s => ({ ...s, points: [...s.points] }))
  }

  commit(nextStrokes) {
    this.undoStack.push(this.strokes)
    if (this.undoStack.length > 80) this.undoStack.shift()
    this.redoStack = []
    this.strokes = nextStrokes
  }

  undo() {
    if (this.undoStack.length === 0) return false
    this.redoStack.push(this.strokes)
    this.strokes = this.undoStack.pop()
    return true
  }

  redo() {
    if (this.redoStack.length === 0) return false
    this.undoStack.push(this.strokes)
    this.strokes = this.redoStack.pop()
    return true
  }
}
