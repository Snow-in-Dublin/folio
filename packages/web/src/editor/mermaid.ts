import DOMPurify from 'dompurify'

export interface MermaidFenceMeta {
  readonly isMermaid: boolean
  readonly title?: string
}

export interface MermaidFenceBlock {
  readonly fromLine: number
  readonly toLine: number
  readonly openFrom: number
  readonly openTo: number
  readonly closeFrom: number
  readonly closeTo: number
  readonly title?: string
  readonly code: string
}

export interface MermaidLineSource {
  readonly lines: number
  line(n: number): { readonly from: number; readonly to: number; readonly text: string }
}

export interface MermaidRenderResult {
  readonly ok: true
  readonly svg: string
  readonly diagramType: string
}

export interface MermaidRenderError {
  readonly ok: false
  readonly error: string
}

export type MermaidRenderOutcome = MermaidRenderResult | MermaidRenderError

export interface MermaidThemeSpec {
  readonly theme: 'light' | 'dark'
  readonly key: string
  readonly fontFamily: string
  readonly themeVariables: Record<string, string>
}

export const MERMAID_TEMPLATE_ID = 'fmmd_tpl'

/** Parses a Markdown code-fence info string such as `mermaid` or `mermaid title="系统架构"`. */
export function parseMermaidFenceInfo(rawInfo: string): MermaidFenceMeta {
  const trimmed = rawInfo.trim()
  if (!/^mermaid(?:\s|$)/i.test(trimmed)) return { isMermaid: false }
  const rest = trimmed.slice('mermaid'.length).trim()
  let title: string | undefined
  const titleMatch = /title\s*=\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(rest)
  if (titleMatch !== null) {
    const val = (titleMatch[1] ?? titleMatch[2] ?? titleMatch[3] ?? '').trim()
    if (val !== '') title = val
  }
  return {
    isMermaid: true,
    ...(title === undefined ? {} : { title }),
  }
}

/** Finds all closed ` ```mermaid ... ``` ` or ` ~~~mermaid ... ~~~ ` blocks in a line-addressable document. */
export function findMermaidBlocksInDoc(doc: MermaidLineSource): MermaidFenceBlock[] {
  const blocks: MermaidFenceBlock[] = []
  let open: {
    n: number
    from: number
    to: number
    fenceChar: string
    fenceLen: number
    meta: MermaidFenceMeta
  } | null = null

  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n)
    const trimmed = line.text.trimStart()
    if (open === null) {
      const m = /^(`{3,}|~{3,})\s*(.*)$/.exec(trimmed)
      if (m !== null) {
        const meta = parseMermaidFenceInfo(m[2] ?? '')
        if (meta.isMermaid) {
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
        code: inner.join('\n'),
      })
      open = null
    }
  }
  return blocks
}

// ───────────────────────── Theme sync (DS v2 tokens) ─────────────────────────

function readToken(cs: CSSStyleDeclaration, name: string): string | undefined {
  const val = cs.getPropertyValue(name).trim()
  return val === '' ? undefined : val
}

/** Derives Mermaid themeVariables strictly from active Folio Design System v2 CSS tokens. */
export function getMermaidThemeSpec(): MermaidThemeSpec {
  if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') {
    return { theme: 'light', key: 'light', fontFamily: 'system-ui, sans-serif', themeVariables: {} }
  }
  const root = document.documentElement
  const theme: 'light' | 'dark' = root.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
  const cs = getComputedStyle(root)
  const fontFamily = readToken(cs, '--font-ui') ?? 'system-ui, sans-serif'

  const bgApp = readToken(cs, '--bg-app')
  const bgSidebar = readToken(cs, '--bg-sidebar')
  const bgElevated = readToken(cs, '--bg-elevated')
  const bgSunken = readToken(cs, '--bg-surface-sunken')
  const bgHover = readToken(cs, '--bg-hover')
  const bgSelected = readToken(cs, '--bg-selected')
  const textPrimary = readToken(cs, '--text-primary')
  const textSecondary = readToken(cs, '--text-secondary')
  const textMuted = readToken(cs, '--text-muted')
  const accentDefault = readToken(cs, '--accent-default')
  const accentSoft = readToken(cs, '--accent-soft')
  const surfaceAttention = readToken(cs, '--surface-attention')
  const statusWarning = readToken(cs, '--status-warning')

  const vars: Record<string, string> = { fontFamily }
  const set = (k: string, v: string | undefined): void => {
    if (v !== undefined) vars[k] = v
  }

  // Keep node fills solid hex tokens in both themes so edges never bleed through boxes.
  set('background', bgElevated ?? bgApp)
  set('mainBkg', theme === 'dark' ? bgElevated : accentSoft)
  set('primaryColor', theme === 'dark' ? bgElevated : accentSoft)
  set('primaryTextColor', textPrimary)
  set('primaryBorderColor', accentDefault)
  set('secondaryColor', bgSidebar)
  set('secondaryTextColor', textPrimary)
  set('secondaryBorderColor', textMuted ?? bgSelected)
  set('tertiaryColor', bgSunken)
  set('tertiaryTextColor', textPrimary)
  set('tertiaryBorderColor', bgSelected)
  set('lineColor', textSecondary)
  set('defaultLinkColor', textSecondary)
  set('textColor', textPrimary)
  set('nodeBorder', accentDefault)
  set('clusterBkg', bgSidebar)
  set('clusterBorder', bgSelected)
  set('titleColor', textPrimary)
  set('edgeLabelBackground', bgApp)
  set('actorBkg', bgElevated)
  set('actorBorder', accentDefault)
  set('actorTextColor', textPrimary)
  set('actorLineColor', textMuted)
  set('signalColor', textPrimary)
  set('signalTextColor', textPrimary)
  set('labelBoxBkgColor', bgSidebar)
  set('labelBoxBorderColor', bgSelected)
  set('labelTextColor', textPrimary)
  set('noteBkgColor', theme === 'dark' ? bgHover : surfaceAttention)
  set('noteTextColor', textPrimary)
  set('noteBorderColor', statusWarning)

  const key = `${theme}:${bgApp ?? ''}:${accentDefault ?? ''}`
  return { theme, key, fontFamily, themeVariables: vars }
}

const themeListeners = new Set<() => void>()
let themeObserver: MutationObserver | null = null

/** Subscribes to Folio light/dark theme switches (`:root[data-theme]`). */
export function subscribeMermaidTheme(listener: () => void): () => void {
  themeListeners.add(listener)
  if (themeObserver === null && typeof document !== 'undefined' && typeof MutationObserver !== 'undefined') {
    themeObserver = new MutationObserver(() => {
      for (const fn of [...themeListeners]) {
        try {
          fn()
        } catch {
          // isolate listener errors
        }
      }
    })
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  }
  return () => {
    themeListeners.delete(listener)
    if (themeListeners.size === 0 && themeObserver !== null) {
      themeObserver.disconnect()
      themeObserver = null
    }
  }
}

// ───────────────────────── Bounded LRU SVG cache ─────────────────────────

const MAX_CACHE_ENTRIES = 128
const svgCache = new Map<string, MermaidRenderResult>()
const inFlight = new Map<string, Promise<MermaidRenderOutcome>>()

function cacheKey(themeKey: string, code: string): string {
  return `${themeKey}\0${code.trim()}`
}

/** Synchronous cache lookup for instant remounts (Edit <-> Preview, tab switches, HTML export). */
export function getCachedMermaidSvg(code: string, themeKey = getMermaidThemeSpec().key): string | undefined {
  const key = cacheKey(themeKey, code)
  const hit = svgCache.get(key)
  if (hit !== undefined) {
    svgCache.delete(key)
    svgCache.set(key, hit)
    return hit.svg
  }
  return undefined
}

function setCachedMermaidResult(key: string, value: MermaidRenderResult): void {
  if (svgCache.has(key)) svgCache.delete(key)
  svgCache.set(key, value)
  if (svgCache.size > MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
}

// ───────────────────────── Offscreen sandbox renderer ─────────────────────────

interface SandboxSession {
  readonly iframe: HTMLIFrameElement
  readonly ready: Promise<void>
  readonly pending: Map<string, { resolve: (outcome: MermaidRenderOutcome) => void; timer: number }>
  readonly onMessage: (ev: MessageEvent) => void
}

let activeSandbox: SandboxSession | null = null
let reqSeq = 0

function teardownSandbox(reason?: string): void {
  const session = activeSandbox
  if (session === null) return
  activeSandbox = null
  window.removeEventListener('message', session.onMessage)
  for (const [, entry] of session.pending) {
    window.clearTimeout(entry.timer)
    entry.resolve({ ok: false, error: reason ?? 'Mermaid renderer reset' })
  }
  session.pending.clear()
  session.iframe.remove()
}

function ensureSandbox(): SandboxSession {
  if (activeSandbox !== null && activeSandbox.iframe.isConnected) {
    return activeSandbox
  }
  if (activeSandbox !== null) teardownSandbox('Mermaid sandbox detached')

  const iframe = document.createElement('iframe')
  iframe.src = '/sandbox/mermaid'
  iframe.title = 'Folio Mermaid renderer'
  iframe.setAttribute('sandbox', 'allow-scripts')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.tabIndex = -1
  // Keep real layout dimensions off-screen so Mermaid computes accurate text/foreignObject bounding boxes.
  iframe.style.position = 'fixed'
  iframe.style.left = '-99999px'
  iframe.style.top = '0'
  iframe.style.width = '1280px'
  iframe.style.height = '960px'
  iframe.style.border = '0'
  iframe.style.visibility = 'hidden'
  iframe.style.pointerEvents = 'none'

  const pending = new Map<string, { resolve: (outcome: MermaidRenderOutcome) => void; timer: number }>()

  let resolveReady!: () => void
  let rejectReady!: (err: Error) => void
  let readySettled = false
  const ready = new Promise<void>((res, rej) => {
    resolveReady = () => {
      if (readySettled) return
      readySettled = true
      res()
    }
    rejectReady = (err: Error) => {
      if (readySettled) return
      readySettled = true
      rej(err)
    }
  })

  const readyTimer = window.setTimeout(() => {
    rejectReady(new Error('Mermaid renderer timed out while loading'))
    teardownSandbox('Mermaid renderer timed out while loading')
  }, 15_000)

  const onMessage = (ev: MessageEvent): void => {
    if (ev.source !== iframe.contentWindow) return
    const data = ev.data as Record<string, unknown> | null
    if (!data || data['channel'] !== 'folio-mermaid') return
    if (data['type'] === 'ready') {
      window.clearTimeout(readyTimer)
      resolveReady()
      return
    }
    if (data['type'] === 'load-error') {
      window.clearTimeout(readyTimer)
      const msg = typeof data['error'] === 'string' && data['error'] !== '' ? data['error'] : 'Mermaid failed to load'
      rejectReady(new Error(msg))
      teardownSandbox(msg)
      return
    }
    if (data['type'] === 'result' && typeof data['id'] === 'string') {
      const entry = pending.get(data['id'])
      if (entry === undefined) return
      pending.delete(data['id'])
      window.clearTimeout(entry.timer)
      if (data['ok'] === true && typeof data['svg'] === 'string' && data['svg'].trim() !== '') {
        entry.resolve({
          ok: true,
          svg: data['svg'],
          diagramType: typeof data['diagramType'] === 'string' ? data['diagramType'] : '',
        })
      } else {
        const errText = typeof data['error'] === 'string' && data['error'].trim() !== ''
          ? data['error'].trim()
          : 'Failed to render Mermaid diagram'
        entry.resolve({ ok: false, error: errText })
      }
    }
  }

  window.addEventListener('message', onMessage)
  document.body.appendChild(iframe)

  const session: SandboxSession = { iframe, ready, pending, onMessage }
  activeSandbox = session
  return session
}

/**
 * Renders Mermaid syntax offline inside Folio's isolated `/sandbox/mermaid` iframe and caches the result.
 * Never throws; syntax or engine failures resolve cleanly to `{ ok: false, error }`.
 */
export async function renderMermaid(code: string, spec: MermaidThemeSpec = getMermaidThemeSpec()): Promise<MermaidRenderOutcome> {
  const trimmed = code.trim()
  if (trimmed === '') return { ok: false, error: '' }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { ok: false, error: 'Mermaid requires a browser environment' }
  }

  const key = cacheKey(spec.key, trimmed)
  const cached = svgCache.get(key)
  if (cached !== undefined) {
    svgCache.delete(key)
    svgCache.set(key, cached)
    return cached
  }

  const existing = inFlight.get(key)
  if (existing !== undefined) return existing

  const promise = (async (): Promise<MermaidRenderOutcome> => {
    let session: SandboxSession
    try {
      session = ensureSandbox()
      await session.ready
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }

    const win = session.iframe.contentWindow
    if (!win) {
      teardownSandbox('Mermaid sandbox unavailable')
      return { ok: false, error: 'Mermaid sandbox unavailable' }
    }

    const reqId = `mmd_${++reqSeq}`
    const outcome = await new Promise<MermaidRenderOutcome>(resolve => {
      const timer = window.setTimeout(() => {
        session.pending.delete(reqId)
        resolve({ ok: false, error: 'Mermaid rendering timed out' })
      }, 15_000)
      session.pending.set(reqId, { resolve, timer })
      win.postMessage(
        {
          channel: 'folio-mermaid',
          type: 'render',
          id: reqId,
          renderId: MERMAID_TEMPLATE_ID,
          code: trimmed,
          theme: spec.theme,
          themeVariables: spec.themeVariables,
          fontFamily: spec.fontFamily,
        },
        '*',
      )
    })

    if (outcome.ok) {
      setCachedMermaidResult(key, outcome)
    }
    return outcome
  })().finally(() => {
    inFlight.delete(key)
  })

  inFlight.set(key, promise)
  return promise
}

// ───────────────────────── CSP-safe SVG sanitization & mounting ─────────────────────────

const DOMPURIFY_MERMAID_CONFIG = {
  RETURN_DOM: true as const,
  USE_PROFILES: { svg: true, svgFilters: true, html: true },
  ADD_TAGS: ['foreignObject', 'style'],
  ADD_ATTR: [
    'dominant-baseline',
    'text-anchor',
    'marker-end',
    'marker-start',
    'xmlns',
    'xmlns:xlink',
    'xlink:href',
    'viewBox',
    'preserveAspectRatio',
    'class',
    'id',
    'style',
  ],
  FORBID_TAGS: ['script', 'iframe', 'object', 'embed', 'form', 'img'],
  FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'onblur'],
  HTML_INTEGRATION_POINTS: { foreignobject: true },
}

let instanceSeq = 0

function readCspNonce(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const value = document.querySelector('meta[name="csp-nonce"]')?.getAttribute('content')
  return value === null || value === undefined || value === '' || value.startsWith('__') ? undefined : value
}

/**
 * Sanitizes a Mermaid SVG string via DOMPurify and mounts it into `container` without triggering
 * Folio's strict `style-src 'self' 'nonce-...'` CSP (adds page nonce to `<style>` elements and
 * lifts inline `style="..."` attributes onto CSSOM `el.style.cssText` after DOM adoption).
 */
export function mountMermaidSvg(
  container: HTMLElement,
  templateSvg: string,
  options?: { readonly fitWidth?: boolean },
): SVGSVGElement | null {
  if (typeof document === 'undefined') return null
  const instanceId = `fmmd_${++instanceSeq}`
  const scoped = templateSvg.replaceAll(MERMAID_TEMPLATE_ID, instanceId)
  const cleanRoot = DOMPurify.sanitize(scoped, DOMPURIFY_MERMAID_CONFIG)
  const svg = cleanRoot?.querySelector('svg') ?? null
  if (svg === null) return null

  const nonce = readCspNonce()
  const stylePairs: Array<[Element, string]> = []
  const walk = (node: Node): void => {
    if (node.nodeType === 1) {
      const el = node as Element
      if (el.tagName.toLowerCase() === 'style' && nonce !== undefined) {
        el.setAttribute('nonce', nonce)
      }
      const inlineStyle = el.getAttribute('style')
      if (inlineStyle !== null) {
        el.removeAttribute('style')
        stylePairs.push([el, inlineStyle])
      }
    }
    for (let child = node.firstChild; child !== null; child = child.nextSibling) {
      walk(child)
    }
  }
  walk(svg)

  const adopted = document.adoptNode(svg) as SVGSVGElement
  for (const [el, css] of stylePairs) {
    const styled = el as HTMLElement | SVGElement
    if ('style' in styled && styled.style !== undefined) {
      styled.style.cssText = css
    }
  }
  if (options?.fitWidth !== false) {
    adopted.style.maxWidth = '100%'
    adopted.style.height = 'auto'
  } else {
    const vbAttr = adopted.getAttribute('viewBox')
    const parts = vbAttr?.trim().split(/[\s,]+/).map(Number)
    const vbW = parts !== undefined && parts.length === 4 && Number.isFinite(parts[2]) && parts[2]! > 0 ? parts[2]! : null
    const vbH = parts !== undefined && parts.length === 4 && Number.isFinite(parts[3]) && parts[3]! > 0 ? parts[3]! : null
    if (vbW !== null && vbH !== null) {
      adopted.style.width = `${Math.ceil(vbW)}px`
      adopted.style.height = `${Math.ceil(vbH)}px`
      adopted.style.maxWidth = 'none'
    }
  }
  container.replaceChildren(adopted)
  return adopted
}

/** Produces a clean, sanitized, standalone SVG string suitable for `.svg` download or HTML export. */
export function buildStandaloneMermaidSvg(templateSvg: string, scopeId = 'folio_mermaid'): string | null {
  if (typeof document === 'undefined' || typeof XMLSerializer === 'undefined') return null
  const scoped = templateSvg.replaceAll(MERMAID_TEMPLATE_ID, scopeId)
  const cleanRoot = DOMPurify.sanitize(scoped, DOMPURIFY_MERMAID_CONFIG)
  const svg = cleanRoot?.querySelector('svg') ?? null
  if (svg === null) return null
  if (!svg.getAttribute('xmlns')) {
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
  }
  for (const styleEl of svg.querySelectorAll('style[nonce]')) {
    styleEl.removeAttribute('nonce')
  }
  return new XMLSerializer().serializeToString(svg)
}

/** Triggers a local browser download of a sanitized Mermaid diagram as `.svg`. */
export function downloadMermaidSvg(templateSvg: string, filename = 'diagram.svg'): boolean {
  const serialized = buildStandaloneMermaidSvg(templateSvg)
  if (serialized === null || typeof URL === 'undefined' || typeof Blob === 'undefined') return false
  const blob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename.endsWith('.svg') ? filename : `${filename}.svg`
  document.body.append(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return true
}

/** Builds a clean download filename from an optional diagram title. */
export function mermaidDownloadFilename(title?: string): string {
  const base = (title ?? 'mermaid-diagram')
    .trim()
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
  return `${base || 'mermaid-diagram'}.svg`
}
