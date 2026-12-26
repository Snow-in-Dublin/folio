export interface WidgetFenceMeta {
  readonly isWidget: boolean
  readonly title?: string
  readonly height?: number
}

export interface WidgetFenceBlock {
  readonly fromLine: number
  readonly toLine: number
  readonly openFrom: number
  readonly openTo: number
  readonly closeFrom: number
  readonly closeTo: number
  readonly title?: string
  readonly height?: number
  readonly html: string
}

export interface WidgetLineSource {
  readonly lines: number
  line(n: number): { readonly from: number; readonly to: number; readonly text: string }
}

const THEME_VAR_NAMES = [
  '--bg-app',
  '--bg-sidebar',
  '--bg-elevated',
  '--bg-surface-sunken',
  '--bg-input',
  '--bg-hover',
  '--bg-hover-soft',
  '--border-subtle',
  '--border-default',
  '--border-strong',
  '--text-primary',
  '--text-secondary',
  '--text-muted',
  '--accent-default',
  '--accent-soft',
  '--accent-link',
  '--button-primary-bg',
  '--text-on-accent',
  '--status-success',
  '--status-warning',
  '--status-danger',
  '--surface-success-soft',
  '--surface-attention',
  '--surface-danger-soft',
  '--font-ui',
  '--font-serif',
  '--font-mono',
  '--radius-xs',
  '--radius-sm',
  '--radius',
] as const

/** Parses a Markdown code-fence info string such as `folio-widget title="傅里叶级数" height="320"`. */
export function parseWidgetFenceInfo(rawInfo: string): WidgetFenceMeta {
  const trimmed = rawInfo.trim()
  if (!/^folio-widget(?:\s|$)/i.test(trimmed)) return { isWidget: false }
  const rest = trimmed.slice('folio-widget'.length).trim()
  let title: string | undefined
  let height: number | undefined
  const titleMatch = /title\s*=\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(rest)
  if (titleMatch !== null) {
    const val = (titleMatch[1] ?? titleMatch[2] ?? titleMatch[3] ?? '').trim()
    if (val !== '') title = val
  }
  const heightMatch = /height\s*=\s*"?(\d{2,4})"?/i.exec(rest)
  if (heightMatch !== null) {
    const parsed = Number(heightMatch[1])
    if (Number.isFinite(parsed) && parsed >= 80 && parsed <= 1200) height = parsed
  }
  return {
    isWidget: true,
    ...(title === undefined ? {} : { title }),
    ...(height === undefined ? {} : { height }),
  }
}

/** Finds all closed ` ```folio-widget ... ``` ` blocks in a line-addressable document. */
export function findWidgetBlocksInDoc(doc: WidgetLineSource): WidgetFenceBlock[] {
  const blocks: WidgetFenceBlock[] = []
  let open: {
    n: number
    from: number
    to: number
    fenceChar: string
    fenceLen: number
    meta: WidgetFenceMeta
  } | null = null

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const trimmed = line.text.trimStart()
    if (open === null) {
      const m = /^(`{3,}|~{3,})\s*(.*)$/.exec(trimmed)
      if (m !== null) {
        const meta = parseWidgetFenceInfo(m[2] ?? '')
        if (meta.isWidget) {
          open = {
            n,
            from: line.from,
            to: line.to,
            fenceChar: m[1]![0]!,
            fenceLen: m[1]!.length,
            meta,
          }
        }
      }
      continue
    }
    const closeRe = new RegExp(`^${open.fenceChar === '`' ? '`' : '~'}{${open.fenceLen},}\\s*$`)
    if (closeRe.test(trimmed)) {
      const inner: string[] = []
      for (let i = open.n + 1; i < n; i++) inner.push(doc.line(i).text)
      blocks.push({
        fromLine: open.n,
        toLine: n,
        openFrom: open.from,
        openTo: open.to,
        closeFrom: line.from,
        closeTo: line.to,
        ...(open.meta.title === undefined ? {} : { title: open.meta.title }),
        ...(open.meta.height === undefined ? {} : { height: open.meta.height }),
        html: inner.join('\n'),
      })
      open = null
    }
  }
  return blocks
}

/** Reads active Folio Design System CSS custom properties to sync into the sandbox iframe. */
export function collectFolioThemeVars(): { theme: string; vars: Record<string, string> } {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { theme: 'light', vars: {} }
  }
  const root = document.documentElement
  const theme = root.getAttribute('data-theme') ?? 'light'
  const cs = getComputedStyle(root)
  const vars: Record<string, string> = {}
  for (const name of THEME_VAR_NAMES) {
    const val = cs.getPropertyValue(name).trim()
    if (val !== '') vars[name] = val
  }
  return { theme, vars }
}

const MAX_CACHED_WIDGET_HEIGHTS = 64
const widgetHeightCache = new Map<string, number>()

/** Returns the last measured rendered height for identical widget HTML, avoiding 240px flashes on remount. */
export function getCachedWidgetHeight(html: string): number | undefined {
  return widgetHeightCache.get(html)
}

/** Records a measured rendered height for identical widget HTML in a bounded LRU map. */
export function setCachedWidgetHeight(html: string, height: number): void {
  if (!Number.isFinite(height) || height <= 0) return
  if (widgetHeightCache.has(html)) widgetHeightCache.delete(html)
  widgetHeightCache.set(html, height)
  if (widgetHeightCache.size > MAX_CACHED_WIDGET_HEIGHTS) {
    const oldest = widgetHeightCache.keys().next().value
    if (oldest !== undefined) widgetHeightCache.delete(oldest)
  }
}
