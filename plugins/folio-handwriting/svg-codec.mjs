/**
 * Standard SVG + embedded JSON metadata codec for inline handwriting blocks,
 * and compact JSON sidecar codec + collision-free path utilities for full-page note overlays.
 *
 * Inline blocks: standard SVG 1.1 with embedded `<metadata data-folio-ink-json="1">...</metadata>`
 * (zero `<script>`, zero inline `style` attributes — 100% CSP-safe and portable across Markdown viewers).
 */

import {
  clamp,
  computeStrokeBBox,
  getCachedStrokeSvgPath,
  isStrokeSanitized,
  markStrokeSanitized,
  resolveStrokeColor,
  resolveStrokeOpacity,
  round2,
} from './ink-engine.mjs'

export const INK_FORMAT_VERSION = 1
export const OVERLAY_FORMAT_VERSION = 2
export const DEFAULT_BLOCK_WIDTH = 720
export const DEFAULT_BLOCK_HEIGHT = 260

function escapeXml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

function unescapeXml(text) {
  return String(text)
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&')
}

function validateAndSanitizeStrokes(raw) {
  if (!Array.isArray(raw)) return { ok: false, reason: 'invalid_strokes', strokes: [] }
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.points) || item.points.length === 0) {
      return { ok: false, reason: 'invalid_strokes', strokes: [] }
    }
    const tool = item.tool === 'highlighter' ? 'highlighter' : item.tool === 'pen' || item.tool === undefined ? 'pen' : null
    if (tool === null) return { ok: false, reason: 'invalid_strokes', strokes: [] }
    const colorId = typeof item.colorId === 'string' && item.colorId !== '' ? item.colorId : 'ink'
    const size = clamp(Number(item.size) || (tool === 'highlighter' ? 18 : 4), 0.8, 64)
    const points = []
    for (const pt of item.points) {
      if (!pt || typeof pt !== 'object') return { ok: false, reason: 'invalid_strokes', strokes: [] }
      const x = Number(pt.x)
      const y = Number(pt.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, reason: 'invalid_strokes', strokes: [] }
      const p = Number.isFinite(Number(pt.p)) ? clamp(Number(pt.p), 0.05, 1) : 0.5
      const clean = { x: round2(x), y: round2(y), p: round2(p) }
      if (Number.isFinite(Number(pt.tx)) && Number(pt.tx) !== 0) clean.tx = Math.round(Number(pt.tx))
      if (Number.isFinite(Number(pt.ty)) && Number(pt.ty) !== 0) clean.ty = Math.round(Number(pt.ty))
      points.push(clean)
    }
    if (points.length === 0) return { ok: false, reason: 'invalid_strokes', strokes: [] }
    const stroke = {
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `s-${out.length + 1}`,
      tool,
      colorId,
      size: round2(size),
      points,
      bbox: computeStrokeBBox(points, size),
    }
    if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) {
      stroke.opacity = round2(clamp(item.opacity, 0.05, 1))
    }
    out.push(markStrokeSanitized(stroke))
  }
  return { ok: true, strokes: out }
}

export function sanitizeStrokes(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || !Array.isArray(item.points) || item.points.length === 0) continue
    const tool = item.tool === 'highlighter' ? 'highlighter' : 'pen'
    const colorId = typeof item.colorId === 'string' && item.colorId !== '' ? item.colorId : 'ink'
    const size = clamp(Number(item.size) || (tool === 'highlighter' ? 18 : 4), 0.8, 64)
    const points = []
    for (const pt of item.points) {
      if (!pt || typeof pt !== 'object') continue
      const x = Number(pt.x)
      const y = Number(pt.y)
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue
      const p = Number.isFinite(Number(pt.p)) ? clamp(Number(pt.p), 0.05, 1) : 0.5
      const clean = { x: round2(x), y: round2(y), p: round2(p) }
      if (Number.isFinite(Number(pt.tx)) && Number(pt.tx) !== 0) clean.tx = Math.round(Number(pt.tx))
      if (Number.isFinite(Number(pt.ty)) && Number(pt.ty) !== 0) clean.ty = Math.round(Number(pt.ty))
      points.push(clean)
    }
    if (points.length === 0) continue
    const stroke = {
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `s-${out.length + 1}`,
      tool,
      colorId,
      size: round2(size),
      points,
      bbox: computeStrokeBBox(points, size),
    }
    if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) {
      stroke.opacity = round2(clamp(item.opacity, 0.05, 1))
    }
    out.push(markStrokeSanitized(stroke))
  }
  return out
}

function paperPatternMarkup(paper, width, height) {
  if (paper === 'dot') {
    return [
      '  <defs>',
      '    <pattern id="folio-ink-dot" width="22" height="22" patternUnits="userSpaceOnUse">',
      '      <circle cx="11" cy="11" r="1.1" fill="#767066" fill-opacity="0.28"/>',
      '    </pattern>',
      '  </defs>',
      `  <rect width="${width}" height="${height}" fill="url(#folio-ink-dot)"/>`,
    ].join('\n')
  }
  if (paper === 'grid') {
    return [
      '  <defs>',
      '    <pattern id="folio-ink-grid" width="22" height="22" patternUnits="userSpaceOnUse">',
      '      <path d="M 22 0 L 0 0 0 22" fill="none" stroke="#767066" stroke-opacity="0.18" stroke-width="1"/>',
      '    </pattern>',
      '  </defs>',
      `  <rect width="${width}" height="${height}" fill="url(#folio-ink-grid)"/>`,
    ].join('\n')
  }
  if (paper === 'ruled') {
    return [
      '  <defs>',
      '    <pattern id="folio-ink-ruled" width="28" height="28" patternUnits="userSpaceOnUse">',
      '      <path d="M 0 27.5 L 28 27.5" fill="none" stroke="#767066" stroke-opacity="0.18" stroke-width="1"/>',
      '    </pattern>',
      '  </defs>',
      `  <rect width="${width}" height="${height}" fill="url(#folio-ink-ruled)"/>`,
    ].join('\n')
  }
  return ''
}

/** Fast serializer for already-sanitized strokes (avoids allocating new point arrays on every auto-save). */
function toSerializableStroke(item) {
  if (!item || typeof item !== 'object' || !Array.isArray(item.points) || item.points.length === 0) return null
  if (isStrokeSanitized(item)) {
    const out = {
      id: item.id,
      tool: item.tool,
      colorId: item.colorId,
      size: item.size,
      points: item.points,
    }
    if (typeof item.opacity === 'number' && Number.isFinite(item.opacity)) out.opacity = item.opacity
    return out
  }
  const clean = sanitizeStrokes([item])[0]
  if (!clean) return null
  const { bbox: _bbox, ...rest } = clean
  return rest
}

/**
 * Encodes an inline handwriting block as standalone SVG 1.1 with embedded pressure JSON metadata.
 */
export function encodeInkBlockSvg(doc) {
  const width = Math.max(240, Math.round(Number(doc?.width) || DEFAULT_BLOCK_WIDTH))
  const height = Math.max(120, Math.round(Number(doc?.height) || DEFAULT_BLOCK_HEIGHT))
  const paper = ['dot', 'grid', 'ruled', 'blank'].includes(doc?.paper) ? doc.paper : 'dot'
  const rawStrokes = Array.isArray(doc?.strokes) ? doc.strokes : []
  const serializedStrokes = []
  const paths = []

  for (const raw of rawStrokes) {
    const clean = isStrokeSanitized(raw) ? raw : sanitizeStrokes([raw])[0]
    if (!clean) continue
    const serialized = toSerializableStroke(clean)
    if (!serialized) continue
    serializedStrokes.push(serialized)
    const d = getCachedStrokeSvgPath(clean)
    if (!d) continue
    const fill = resolveStrokeColor(clean.colorId, clean.tool, false)
    const opacity = resolveStrokeOpacity(clean, false)
    const opAttr = opacity < 0.999 ? ` fill-opacity="${round2(opacity)}"` : ''
    paths.push(`    <path d="${d}" fill="${fill}"${opAttr}/>`)
  }

  const payload = {
    v: INK_FORMAT_VERSION,
    kind: 'inline-block',
    width,
    height,
    paper,
    strokes: serializedStrokes,
  }

  const bg = paperPatternMarkup(paper, width, height)
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-folio-ink="1">`,
    `  <metadata data-folio-ink-json="1">${escapeXml(JSON.stringify(payload))}</metadata>`,
    `  <rect width="${width}" height="${height}" rx="8" fill="#fbfaf7"/>`,
    ...(bg ? [bg] : []),
    '  <g data-folio-ink-layer="strokes">',
    ...paths,
    '  </g>',
    '</svg>',
    '',
  ]
  return lines.join('\n')
}

/**
 * Strictly decodes an inline handwriting SVG file, distinguishing plain non-handwriting SVGs
 * from corrupt or unsupported-version Folio ink files.
 */
export function decodeInkBlockSvgResult(svgText) {
  if (typeof svgText !== 'string' || svgText.trim() === '') {
    return { ok: false, reason: 'not_folio_ink' }
  }
  const metaMatch = /<metadata\b[^>]*\bdata-folio-ink-json=["']([^"']+)["'][^>]*>([\s\S]*?)<\/metadata>/i.exec(svgText)
  if (!metaMatch) {
    const hasMarker = /\bdata-folio-ink\s*=/i.test(svgText)
    return { ok: false, reason: hasMarker ? 'corrupt_json' : 'not_folio_ink' }
  }
  if (metaMatch[1] !== String(INK_FORMAT_VERSION)) {
    return { ok: false, reason: 'unsupported_version', version: metaMatch[1] }
  }
  let parsed
  try {
    parsed = JSON.parse(unescapeXml((metaMatch[2] ?? '').trim()))
  } catch {
    return { ok: false, reason: 'corrupt_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'corrupt_json' }
  }
  if (parsed.v !== INK_FORMAT_VERSION) {
    return { ok: false, reason: 'unsupported_version', version: parsed.v }
  }
  if (parsed.kind !== undefined && parsed.kind !== 'inline-block') {
    return { ok: false, reason: 'invalid_kind', kind: parsed.kind }
  }
  const validated = validateAndSanitizeStrokes(parsed.strokes)
  if (!validated.ok) {
    return { ok: false, reason: validated.reason }
  }
  return {
    ok: true,
    doc: {
      v: INK_FORMAT_VERSION,
      width: Math.max(240, Math.round(Number(parsed.width) || DEFAULT_BLOCK_WIDTH)),
      height: Math.max(120, Math.round(Number(parsed.height) || DEFAULT_BLOCK_HEIGHT)),
      paper: ['dot', 'grid', 'ruled', 'blank'].includes(parsed.paper) ? parsed.paper : 'dot',
      strokes: validated.strokes,
    },
  }
}

/**
 * Decodes an inline handwriting SVG file back into structured editable stroke data.
 * Returns null if the SVG does not contain valid supported Folio ink metadata.
 */
export function decodeInkBlockSvg(svgText) {
  const res = decodeInkBlockSvgResult(svgText)
  return res.ok ? res.doc : null
}

function sanitizeSourceAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const from = Number(raw.from)
  const to = Number(raw.to)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) return null
  if (typeof raw.exact !== 'string') return null
  const headingPath = Array.isArray(raw.headingPath)
    ? raw.headingPath.filter(item => typeof item === 'string' && item.trim() !== '')
    : []
  return {
    from: Math.round(from),
    to: Math.round(to),
    exact: raw.exact,
    prefix: typeof raw.prefix === 'string' ? raw.prefix : '',
    suffix: typeof raw.suffix === 'string' ? raw.suffix : '',
    ...(headingPath.length > 0 ? { headingPath } : {}),
  }
}

function sanitizeOrphanMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const deletedFrom = Number(raw.deletedFrom)
  const deletedTo = Number(raw.deletedTo)
  const remainingCount = Number(raw.remainingCount)
  if (
    !Number.isFinite(deletedFrom)
    || !Number.isFinite(deletedTo)
    || !Number.isFinite(remainingCount)
    || deletedFrom < 0
    || deletedTo < deletedFrom
    || remainingCount < 0
  ) {
    return null
  }
  const excludedRanges = []
  if (Array.isArray(raw.excludedRanges)) {
    for (const item of raw.excludedRanges) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const from = Number(item.from)
      const to = Number(item.to)
      if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to < from) continue
      excludedRanges.push({ from: Math.round(from), to: Math.round(to) })
    }
  }
  return {
    deletedFrom: Math.round(deletedFrom),
    deletedTo: Math.round(deletedTo),
    excludedRanges,
    remainingCount: Math.round(remainingCount),
  }
}

function sanitizeRect(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const x = Number(raw.x)
  const y = Number(raw.y)
  const width = Number(raw.width)
  const height = Number(raw.height)
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) return null
  return {
    x: round2(x),
    y: round2(y),
    width: Math.max(1, round2(width)),
    height: Math.max(1, round2(height)),
  }
}

function validateAndSanitizeAnchor(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  if (raw.kind === 'legacy-page') {
    const refWidth = Math.max(200, Math.round(Number(raw.refWidth) || DEFAULT_BLOCK_WIDTH))
    return { kind: 'legacy-page', refWidth }
  }
  if (raw.kind === 'page') {
    return { kind: 'page' }
  }
  if (raw.kind === 'block') {
    if (typeof raw.blockType !== 'string' || raw.blockType === '') return null
    const source = sanitizeSourceAnchor(raw.source)
    if (!source) return null
    const orphanMeta = raw.orphaned === true ? sanitizeOrphanMeta(raw.orphanMeta) : null
    return {
      kind: 'block',
      blockType: raw.blockType,
      ...(raw.orphaned === true ? { orphaned: true } : {}),
      ...(orphanMeta ? { orphanMeta } : {}),
      source,
    }
  }
  if (raw.kind === 'margin') {
    if (typeof raw.blockType !== 'string' || raw.blockType === '') return null
    const side = raw.side === 'left' ? 'left' : raw.side === 'right' ? 'right' : null
    if (side === null) return null
    const edge = raw.edge === 'block' ? 'block' : 'content'
    const source = sanitizeSourceAnchor(raw.source)
    if (!source) return null
    const orphanMeta = raw.orphaned === true ? sanitizeOrphanMeta(raw.orphanMeta) : null
    return {
      kind: 'margin',
      side,
      edge,
      blockType: raw.blockType,
      ...(raw.orphaned === true ? { orphaned: true } : {}),
      ...(orphanMeta ? { orphanMeta } : {}),
      source,
    }
  }
  return null
}

function validateAndSanitizeGroups(rawGroups, fallbackRefWidth) {
  if (!Array.isArray(rawGroups)) return { ok: false, reason: 'invalid_strokes', groups: [] }
  const out = []
  for (let i = 0; i < rawGroups.length; i++) {
    const item = rawGroups[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, reason: 'invalid_strokes', groups: [] }
    }
    const anchor = validateAndSanitizeAnchor(item.anchor)
    if (!anchor) return { ok: false, reason: 'invalid_strokes', groups: [] }
    const validatedStrokes = validateAndSanitizeStrokes(item.strokes)
    if (!validatedStrokes.ok) return { ok: false, reason: validatedStrokes.reason, groups: [] }
    const transform =
      item.transform === 'translate' || item.transform === 'content-scale' || item.transform === 'page'
        ? item.transform
        : anchor.kind === 'legacy-page'
          ? 'page'
          : 'translate'
    const refBounds = sanitizeRect(item.referenceBounds) ?? {
      x: 0,
      y: 0,
      width: anchor.kind === 'legacy-page' ? anchor.refWidth : fallbackRefWidth,
      height: 100,
    }
    const group = {
      id: typeof item.id === 'string' && item.id !== '' ? item.id : `g-${i + 1}`,
      anchor,
      referenceBounds: refBounds,
      transform,
      strokes: validatedStrokes.strokes,
    }
    if (item.fallbackOrigin && typeof item.fallbackOrigin === 'object') {
      const fx = Number(item.fallbackOrigin.x)
      const fy = Number(item.fallbackOrigin.y)
      if (Number.isFinite(fx) && Number.isFinite(fy)) {
        group.fallbackOrigin = { x: round2(fx), y: round2(fy) }
      }
    }
    out.push(group)
  }
  return { ok: true, groups: out }
}

/** Encodes a full-page overlay ink document as compact single-line JSON (v2 anchored groups, or v1 legacy strokes). */
export function encodeOverlayJson(doc) {
  const refWidth = Math.max(200, Math.round(Number(doc?.refWidth) || DEFAULT_BLOCK_WIDTH))
  const docPath = typeof doc?.docPath === 'string' ? doc.docPath : ''

  if (Array.isArray(doc?.groups)) {
    const cleanGroups = []
    for (let i = 0; i < doc.groups.length; i++) {
      const g = doc.groups[i]
      if (!g || !Array.isArray(g.strokes) || g.strokes.length === 0) continue
      const anchor = validateAndSanitizeAnchor(g.anchor)
      if (!anchor) continue
      const strokes = []
      for (const st of g.strokes) {
        const ser = toSerializableStroke(st)
        if (ser) strokes.push(ser)
      }
      if (strokes.length === 0) continue
      const refBounds = sanitizeRect(g.referenceBounds) ?? { x: 0, y: 0, width: refWidth, height: 100 }
      const entry = {
        id: typeof g.id === 'string' && g.id !== '' ? g.id : `g-${i + 1}`,
        anchor,
        referenceBounds: refBounds,
        transform:
          g.transform === 'translate' || g.transform === 'content-scale' || g.transform === 'page'
            ? g.transform
            : anchor.kind === 'legacy-page'
              ? 'page'
              : 'translate',
        strokes,
      }
      if (g.fallbackOrigin && Number.isFinite(Number(g.fallbackOrigin.x)) && Number.isFinite(Number(g.fallbackOrigin.y))) {
        entry.fallbackOrigin = { x: round2(Number(g.fallbackOrigin.x)), y: round2(Number(g.fallbackOrigin.y)) }
      }
      cleanGroups.push(entry)
    }
    const payload = {
      v: OVERLAY_FORMAT_VERSION,
      kind: 'page-overlay',
      docPath,
      refWidth,
      groups: cleanGroups,
    }
    return `${JSON.stringify(payload)}\n`
  }

  const strokes = sanitizeStrokes(doc?.strokes ?? [])
  const payload = {
    v: INK_FORMAT_VERSION,
    kind: 'page-overlay',
    docPath,
    refWidth,
    strokes: strokes.map(({ bbox: _bbox, ...rest }) => rest),
  }
  return `${JSON.stringify(payload)}\n`
}

/**
 * Strictly decodes a full-page overlay JSON sidecar (supporting both v1 legacy page-space
 * and v2 anchor-grouped documents), rejecting unsupported versions, wrong kinds, malformed JSON,
 * and corrupted stroke/group arrays without silently dropping data.
 */
export function decodeOverlayJsonResult(rawText) {
  if (typeof rawText !== 'string' || rawText.trim() === '') {
    return { ok: false, reason: 'corrupt_json' }
  }
  let parsed
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, reason: 'corrupt_json' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'corrupt_json' }
  }
  if (parsed.v !== INK_FORMAT_VERSION && parsed.v !== OVERLAY_FORMAT_VERSION) {
    return { ok: false, reason: 'unsupported_version', version: parsed.v }
  }
  if (parsed.kind !== undefined && parsed.kind !== 'page-overlay') {
    return { ok: false, reason: 'invalid_kind', kind: parsed.kind }
  }
  const refWidth = Math.max(200, Math.round(Number(parsed.refWidth) || DEFAULT_BLOCK_WIDTH))
  const docPath = typeof parsed.docPath === 'string' ? parsed.docPath : ''

  if (parsed.v === INK_FORMAT_VERSION) {
    const validated = validateAndSanitizeStrokes(parsed.strokes)
    if (!validated.ok) {
      return { ok: false, reason: validated.reason }
    }
    const groups = validated.strokes.length > 0
      ? [
          {
            id: 'legacy-v1',
            anchor: { kind: 'legacy-page', refWidth },
            referenceBounds: { x: 0, y: 0, width: refWidth, height: 100 },
            transform: 'page',
            strokes: validated.strokes,
          },
        ]
      : []
    return {
      ok: true,
      doc: {
        v: INK_FORMAT_VERSION,
        docPath,
        refWidth,
        strokes: validated.strokes,
        groups,
      },
    }
  }

  const validatedGroups = validateAndSanitizeGroups(parsed.groups, refWidth)
  if (!validatedGroups.ok) {
    return { ok: false, reason: validatedGroups.reason }
  }
  const allStrokes = validatedGroups.groups.flatMap(g => g.strokes)
  return {
    ok: true,
    doc: {
      v: OVERLAY_FORMAT_VERSION,
      docPath,
      refWidth,
      strokes: allStrokes,
      groups: validatedGroups.groups,
    },
  }
}

export function decodeOverlayJson(rawText) {
  const res = decodeOverlayJsonResult(rawText)
  return res.ok ? res.doc : null
}

// ───────────────────────── path helpers ─────────────────────────

export function posixDirname(relPath) {
  const i = relPath.lastIndexOf('/')
  return i < 0 ? '' : relPath.slice(0, i)
}

export function posixBasename(relPath) {
  const i = relPath.lastIndexOf('/')
  return i < 0 ? relPath : relPath.slice(i + 1)
}

function fnv1aHex(str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function utf8ByteLength(str) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str).length
  let bytes = 0
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4
      i += 1
    } else bytes += 3
  }
  return bytes
}

function encodeNoteFilenameInjective(baseName) {
  const raw = typeof baseName === 'string' && baseName !== '' ? baseName : 'note'
  let encoded = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    const code = ch.charCodeAt(0)
    const isBoundaryDot = ch === '.' && (i === 0 || i === raw.length - 1)
    if (
      isBoundaryDot
      || ch === '%'
      || code <= 0x20
      || code === 0x7f
      || /[\\/:*?"<>|]/.test(ch)
    ) {
      encoded += `%${code.toString(16).toUpperCase().padStart(2, '0')}`
    } else {
      encoded += ch
    }
  }
  const suffixBytes = 17 // '.overlay.ink.json'
  const maxBodyBytes = 230 - suffixBytes
  if (utf8ByteLength(encoded) <= maxBodyBytes) return encoded
  const hash = fnv1aHex(raw)
  let truncated = ''
  let bytes = 0
  const budget = maxBodyBytes - hash.length - 1
  for (const cp of encoded) {
    const b = utf8ByteLength(cp)
    if (bytes + b > budget) break
    truncated += cp
    bytes += b
  }
  // Avoid cutting inside a `%XX` escape sequence
  truncated = truncated.replace(/%[0-9A-F]?$/i, '')
  return `${truncated}-${hash}`
}

/**
 * Computes collision-free canonical sidecar overlay JSON path for a Markdown note:
 * `<dir>/assets/<encoded-full-filename>.overlay.ink.json`.
 * Preserves extension (`.md` vs `.markdown`) and distinguishes whitespace/punctuation losslessly.
 */
export function overlayPathForNote(docPath) {
  const dir = posixDirname(docPath)
  const base = posixBasename(docPath)
  const safeName = encodeNoteFilenameInjective(base)
  const rel = `assets/${safeName}.overlay.ink.json`
  return dir === '' ? rel : `${dir}/${rel}`
}

/** Legacy v0.1 sidecar path (`<dir>/assets/<stem>.overlay.ink.json`) for backward-compatible reads. */
export function legacyOverlayPathForNote(docPath) {
  const dir = posixDirname(docPath)
  const base = posixBasename(docPath)
  const stem = base.replace(/\.(?:md|markdown)$/i, '') || 'note'
  const safeStem = stem.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-').trim() || 'note'
  const rel = `assets/${safeStem}.overlay.ink.json`
  return dir === '' ? rel : `${dir}/${rel}`
}

/** Builds a non-destructive conflict backup path preserving the original ink extension. */
export function conflictCopyPath(relPath, now = Date.now()) {
  const rand = Math.random().toString(36).slice(2, 6)
  if (/\.overlay\.ink\.json$/i.test(relPath)) {
    return relPath.replace(/\.overlay\.ink\.json$/i, `.conflict-${now}-${rand}.overlay.ink.json`)
  }
  if (/\.svg$/i.test(relPath)) {
    return relPath.replace(/\.svg$/i, `.conflict-${now}-${rand}.svg`)
  }
  return `${relPath}.conflict-${now}-${rand}.svg`
}

/** Builds a one-time v1 backup path before first upgrade from v1 to v2 overlay format. */
export function v1BackupPath(relPath) {
  if (/\.overlay\.ink\.json$/i.test(relPath)) {
    return relPath.replace(/\.overlay\.ink\.json$/i, '.v1-backup.overlay.ink.json')
  }
  return `${relPath}.v1-backup.json`
}

/** Generates a new inline SVG path relative to both the note (`mdRel`) and workspace (`workspacePath`). */
export function createInkBlockPaths(docPath, now = Date.now()) {
  const dir = posixDirname(docPath)
  const rand = Math.random().toString(36).slice(2, 6)
  const fileName = `ink-${now}-${rand}.svg`
  const mdRel = `assets/${fileName}`
  const workspacePath = dir === '' ? mdRel : `${dir}/${mdRel}`
  return { fileName, mdRel, workspacePath }
}

/** Resolves a Markdown relative image URL against `docPath` into a workspace-relative path. */
export function resolveNoteRelativePath(docPath, rawUrl) {
  if (typeof rawUrl !== 'string') return null
  let trimmed = rawUrl.trim()
  if (trimmed.startsWith('<') && trimmed.endsWith('>')) trimmed = trimmed.slice(1, -1).trim()
  if (trimmed === '' || trimmed.startsWith('/') || trimmed.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    return null
  }
  const qIdx = trimmed.search(/[?#]/)
  const clean = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed
  let decoded
  try {
    decoded = decodeURIComponent(clean)
  } catch {
    return null
  }
  if (decoded === '' || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('/')) return null
  const base = docPath ? posixDirname(docPath).split('/').filter(Boolean) : []
  const resolved = [...base]
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (resolved.length === 0) return null
      resolved.pop()
      continue
    }
    resolved.push(seg)
  }
  if (resolved.length === 0 || resolved.some(seg => seg.toLowerCase() === '.folio')) return null
  return resolved.join('/')
}

/** Returns true if a Markdown image reference looks like a Folio inline handwriting SVG block. */
export function isInkBlockImage(alt, rawUrl) {
  if (typeof rawUrl !== 'string') return false
  const clean = rawUrl.trim().replace(/^<|>$/g, '').split(/[?#]/)[0] ?? ''
  if (!/\.svg$/i.test(clean)) return false
  if (/(?:^|\/)ink-[a-z0-9_-]+\.svg$/i.test(clean)) return true
  const trimmedAlt = (alt ?? '').trim().toLowerCase()
  return trimmedAlt.startsWith('handwriting') || trimmedAlt.startsWith('手写')
}
