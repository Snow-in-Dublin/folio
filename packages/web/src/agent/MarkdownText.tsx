import { Children, createContext, isValidElement, useContext } from 'react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import type { Components, ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Anchor } from '@folio/shared'
import { formatTimestamp, parseTimestamp } from '@folio/shared'
import { parseAnchorHref } from '../lib/anchors.ts'
import { t } from '../i18n/index.ts'
import { remarkMath } from '../editor/math.ts'
import { MathView } from '../editor/MathView.tsx'
import { MermaidDiagram } from '../editor/MermaidDiagram.tsx'
import { parseMermaidFenceInfo } from '../editor/mermaid.ts'
import { FolioWidgetFrame } from '../widget/FolioWidgetFrame.tsx'
import { parseWidgetFenceInfo } from '../widget/widgetBlock.ts'
import { AnchorChip } from './AnchorChip.tsx'
import styles from './MarkdownText.module.css'

/** react-markdown drops unknown schemes; keep `folio://m/...` and legacy `folio://file?...` so anchors reach the link renderer. */
export function urlTransform(url: string): string {
  return url.startsWith('folio://m/') || url.startsWith('folio://file?') ? url : defaultUrlTransform(url)
}

// Models often write anchors as bare text (`→ folio://m/x?t=510`), which GFM does not autolink.
const BARE_ANCHOR = /folio:\/\/m\/[a-z0-9][a-z0-9_-]{0,63}\?[A-Za-z0-9=&.%_-]+/g

/** `[t=494]`, `[t=8:14]`, `(t=494)`, `(t=8:14)` — a time citation without a material id. */
const BARE_TIME = /[\[\(]t=(\d{1,2}:\d{2}(?::\d{2})?|\d{1,6}(?:\.\d{1,3})?)[\]\)]/g

/** The material a bare `[t=…]` citation belongs to. Undefined keeps the citation as text. */
export type CitationMaterial = string | undefined | (() => string | undefined)

function materialOf(source: CitationMaterial): string | undefined {
  const id = typeof source === 'function' ? source() : source
  return id === undefined || id === '' ? undefined : id
}

function secondsOfCitation(raw: string): number | undefined {
  if (raw.includes(':')) {
    const parsed = parseTimestamp(raw)
    return parsed === undefined || Number.isNaN(parsed) ? undefined : parsed
  }
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
}

/** The label a bare anchor gets: `8:30` for a time anchor, the raw text otherwise. */
function bareAnchorLabel(href: string): string {
  const anchor = parseAnchorHref(href)
  if (anchor?.kind !== 'time') return href
  const seconds = Math.floor(anchor.t)
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds / 60) % 60
  const s = String(seconds % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`
}

/** Remark plugin: turns bare `folio://m/...` text and `[t=…]` citations into links. */
export function remarkBareAnchors(material?: CitationMaterial) {
  const linkTime = (raw: string): MdNode | undefined => {
    const id = materialOf(material)
    const seconds = secondsOfCitation(raw)
    if (id === undefined || seconds === undefined) return undefined
    const href = `folio://m/${id}?t=${String(Math.round(seconds * 1000) / 1000)}`
    return { type: 'link', url: href, children: [{ type: 'text', value: formatTimestamp(seconds) }] }
  }

  const visit = (node: MdNode): void => {
    if (node.children === undefined || node.type === 'link' || node.type === 'inlineCode' || node.type === 'code') return
    const next: MdNode[] = []
    for (const child of node.children) {
      if (child.type !== 'text' || child.value === undefined) {
        visit(child)
        next.push(child)
        continue
      }
      const value = child.value
      if (!value.includes('folio://m/') && !value.includes('t=')) {
        next.push(child)
        continue
      }
      const hits: { at: number; length: number; node: MdNode }[] = []
      for (const match of value.matchAll(BARE_ANCHOR)) {
        hits.push({
          at: match.index ?? 0,
          length: match[0].length,
          node: { type: 'link', url: match[0], children: [{ type: 'text', value: bareAnchorLabel(match[0]) }] },
        })
      }
      for (const match of value.matchAll(BARE_TIME)) {
        const at = match.index ?? 0
        if (hits.some(hit => at >= hit.at && at < hit.at + hit.length)) continue
        const linked = linkTime(match[1] ?? '')
        if (linked !== undefined) hits.push({ at, length: match[0].length, node: linked })
      }
      hits.sort((a, b) => a.at - b.at)
      if (hits.length === 0) {
        next.push(child)
        continue
      }
      let last = 0
      for (const hit of hits) {
        if (hit.at < last) continue
        if (hit.at > last) next.push({ type: 'text', value: value.slice(last, hit.at) })
        next.push(hit.node)
        last = hit.at + hit.length
      }
      if (last < value.length) next.push({ type: 'text', value: value.slice(last) })
    }
    node.children = next
  }
  return (tree: MdNode): void => visit(tree)
}

/** The plain text inside a React node tree (a link's label). */
export function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(nodeText).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children)
  return Children.toArray(node).map(nodeText).join('')
}

interface MarkdownTextRenderCtx {
  readonly onOpenAnchor: (anchor: Anchor, label: string) => void
  readonly streaming: boolean
  readonly materialId: string | undefined
}

const MarkdownTextRenderContext = createContext<MarkdownTextRenderCtx>({
  onOpenAnchor: () => undefined,
  streaming: false,
  materialId: undefined,
})

function MarkdownTextSpan({ children, node: _node, ...rest }: ComponentPropsWithoutRef<'span'> & ExtraProps) {
  const latex = (rest as Record<string, unknown>)['data-math']
  if (typeof latex === 'string') {
    const display = (rest as Record<string, unknown>)['data-display'] === '1'
    return <MathView latex={latex} display={display} />
  }
  return <span {...rest}>{children}</span>
}

function MarkdownTextLink({ href, children }: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const { onOpenAnchor } = useContext(MarkdownTextRenderContext)
  if (href === undefined || href === '') return <span>{children}</span>
  if (href.startsWith('folio://')) {
    const anchor = parseAnchorHref(href)
    return anchor === undefined ? <span>{children}</span> : <AnchorChip anchor={anchor} label={nodeText(children)} onOpen={onOpenAnchor} />
  }
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

function extractFenceMeta(preNode: ExtraProps['node'], fallbackNode?: { data?: { meta?: string } }): string {
  const firstChild = preNode?.children?.[0] as { data?: { meta?: unknown } } | undefined
  if (typeof firstChild?.data?.meta === 'string') return firstChild.data.meta
  return typeof fallbackNode?.data?.meta === 'string' ? fallbackNode.data.meta : ''
}

function MarkdownTextPre({ children, node }: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const { onOpenAnchor, streaming, materialId } = useContext(MarkdownTextRenderContext)
  if (isValidElement<{ className?: string; children?: ReactNode; node?: { data?: { meta?: string } } }>(children)) {
    const cls = children.props.className ?? ''
    const langMatch = /language-([^\s]+)/.exec(cls)
    const lang = langMatch?.[1] ?? ''
    if (lang === 'folio-widget') {
      const raw = nodeText(children.props.children)
      const meta = extractFenceMeta(node, children.props.node)
      const parsed = parseWidgetFenceInfo(`folio-widget ${meta}`)
      return (
        <FolioWidgetFrame
          html={raw}
          {...(parsed.title === undefined ? {} : { title: parsed.title })}
          {...(parsed.height === undefined ? {} : { initialHeight: parsed.height })}
          streaming={streaming}
          materialId={materialId}
          onOpenAnchor={onOpenAnchor}
        />
      )
    }
    if (lang.toLowerCase() === 'mermaid') {
      const raw = nodeText(children.props.children).replace(/\n$/, '')
      const meta = extractFenceMeta(node, children.props.node)
      const parsed = parseMermaidFenceInfo(`mermaid ${meta}`)
      return (
        <MermaidDiagram
          code={raw}
          {...(parsed.title === undefined ? {} : { title: parsed.title })}
          streaming={streaming}
        />
      )
    }
  }
  return <pre>{children}</pre>
}

function MarkdownTextImg({ alt }: ComponentPropsWithoutRef<'img'> & ExtraProps) {
  return <span className={styles['image']}>{t('agent.image', { alt: alt ?? '' })}</span>
}

const MARKDOWN_TEXT_COMPONENTS: Components = {
  span: MarkdownTextSpan,
  a: MarkdownTextLink,
  pre: MarkdownTextPre,
  img: MarkdownTextImg,
}

export interface MarkdownTextProps {
  text: string
  onOpenAnchor(anchor: Anchor, label: string): void
  /** Material id for `[t=…]` citations, or a lookup read while rendering. */
  citationMaterial?: CitationMaterial
  /** True while this message is still streaming, so incomplete `folio-widget` blocks stay calm. */
  streaming?: boolean
}

/**
 * Chat Markdown. Raw HTML is not rendered (react-markdown's default), images are not
 * fetched, `folio://` links become anchor chips, ` ```folio-widget ` fenced blocks
 * render inside an isolated offline sandbox iframe, and web links open in a new tab.
 */
export function MarkdownText({ text, onOpenAnchor, citationMaterial, streaming = false }: MarkdownTextProps) {
  const matId = materialOf(citationMaterial)
  return (
    <div className={styles['markdown']}>
      <MarkdownTextRenderContext.Provider value={{ onOpenAnchor, streaming, materialId: matId }}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm, remarkMath, () => remarkBareAnchors(citationMaterial)]}
          urlTransform={urlTransform}
          components={MARKDOWN_TEXT_COMPONENTS}
        >
          {text}
        </ReactMarkdown>
      </MarkdownTextRenderContext.Provider>
    </div>
  )
}
