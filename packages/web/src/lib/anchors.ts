import { anchorLabel, formatTimestamp, parseAnchor } from '@folio/shared'
import type { Anchor, AnchorLabels } from '@folio/shared'
import { t } from '../i18n/index.ts'

const LOCALE_ANCHOR_LABELS: AnchorLabels = {
  time: (start, end) => (end === undefined ? formatTimestamp(start) : `${formatTimestamp(start)}-${formatTimestamp(end)}`),
  page: (page, end) => (end === undefined ? t('anchor.page', { page }) : t('anchor.pageRange', { page, end })),
  cfi: () => t('anchor.cfi'),
}

export type AnchorIconName = 'play' | 'book'

/** Where an anchor opens: time anchors in the player, page/CFI anchors in the reader. */
export type AnchorTarget = 'player' | 'reader'

/** File-path anchor (`folio://file?path=<path>#page=<n>` or `#section=<sec>`) for unregistered workspace files. */
export type FileAnchor =
  | { kind: 'page'; path: string; page: number }
  | { kind: 'section'; path: string; section: string }

/** `folio://m/<id>?...` -> anchor; anything else (other schemes, malformed anchors, non-strings) -> undefined. */
export function parseAnchorHref(href: unknown): Anchor | undefined {
  return typeof href === 'string' ? parseAnchor(href) : undefined
}

/** `folio://file?path=<path>#page=<n>|section=<sec>` -> FileAnchor; anything else -> undefined. */
export function parseFileAnchorHref(href: unknown): FileAnchor | undefined {
  if (typeof href !== 'string' || !href.startsWith('folio://file?')) return undefined
  let parsed: URL
  try {
    parsed = new URL(href)
  } catch {
    return undefined
  }
  const path = parsed.searchParams.get('path')?.trim() ?? ''
  if (path === '') return undefined
  const hash = parsed.hash.replace(/^#/, '')
  const pageMatch = /^page=([1-9]\d*)$/.exec(hash)
  if (pageMatch !== null) {
    return { kind: 'page', path, page: Number(pageMatch[1]) }
  }
  const sectionMatch = /^section=(.+)$/.exec(hash)
  if (sectionMatch !== null) {
    let section: string
    try {
      section = decodeURIComponent(sectionMatch[1]!)
    } catch {
      section = sectionMatch[1]!
    }
    if (section.trim() !== '') {
      return { kind: 'section', path, section }
    }
  }
  return undefined
}

/** Formats a `FileAnchor` back into a `folio://file?path=...#...` URI. */
export function formatFileAnchorHref(anchor: FileAnchor): string {
  const base = `folio://file?path=${encodeURIComponent(anchor.path)}`
  if (anchor.kind === 'page') {
    return `${base}#page=${Math.max(1, Math.round(anchor.page))}`
  }
  return `${base}#section=${encodeURIComponent(anchor.section)}`
}

export function anchorTarget(anchor: Anchor): AnchorTarget {
  return anchor.kind === 'time' ? 'player' : 'reader'
}

export function anchorIcon(anchor: Anchor): AnchorIconName {
  return anchor.kind === 'time' ? 'play' : 'book'
}

/**
 * The text on a chip. Time chips always show the formatted time (`1:58`); a raw `folio://`
 * label is not readable. Page chips keep the written label, falling back to the position.
 */
export function anchorChipLabel(anchor: Anchor, label: string): string {
  if (anchor.kind === 'time') return anchorLabel(anchor, LOCALE_ANCHOR_LABELS)
  const trimmed = label.trim()
  if (trimmed === '' || trimmed.startsWith('folio://')) return anchorLabel(anchor, LOCALE_ANCHOR_LABELS)
  return trimmed
}

/** Tooltip: readable position and interaction hint without exposing raw `folio://` URI syntax. */
export function anchorChipTitle(anchor: Anchor): string {
  const key = anchor.kind === 'time' ? 'anchor.titleTime' : 'anchor.openInReader'
  return t(key, { material: anchor.materialId, position: anchorLabel(anchor, LOCALE_ANCHOR_LABELS) })
}

/** Toast shown when a chip is clicked, until the player and reader exist (later milestones). */
export function anchorOpenMessage(anchor: Anchor): string {
  return t(anchor.kind === 'time' ? 'anchor.openInPlayer' : 'anchor.openInReader', {
    material: anchor.materialId,
    position: anchorLabel(anchor, LOCALE_ANCHOR_LABELS),
  })
}
