import { Icon } from '../ui/Icon.tsx'
import { Children, createContext, isValidElement, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ComponentPropsWithoutRef, ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components, ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Anchor } from '@folio/shared'
import { AppContext } from '../app/AppContext.tsx'
import { PluginEditorOverlaySlot } from '../plugins/PluginSlots.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { parseAnchorHref, parseFileAnchorHref } from '../lib/anchors.ts'
import { AnchorChip } from '../agent/AnchorChip.tsx'
import { nodeText, remarkBareAnchors, urlTransform } from '../agent/MarkdownText.tsx'
import { resolveSafeImageUrl } from './livePreview.ts'
import { createPreviewAnchorService } from './anchorService.ts'
import { normalizeDocText } from './documentBlocks.ts'
import { remarkMath } from './math.ts'
import { MathView } from './MathView.tsx'
import { MermaidDiagram } from './MermaidDiagram.tsx'
import { parseMermaidFenceInfo } from './mermaid.ts'
import { FolioWidgetFrame } from '../widget/FolioWidgetFrame.tsx'
import { parseWidgetFenceInfo } from '../widget/widgetBlock.ts'
import styles from './MarkdownPreview.module.css'

interface FrontmatterProp {
  key: string
  values: string[]
}

function splitFrontmatter(rawInput: string): { props: FrontmatterProp[]; body: string; bodyOffset: number; normalized: string } {
  const raw = normalizeDocText(rawInput)
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(raw)
  if (!match) return { props: [], body: raw, bodyOffset: 0, normalized: raw }
  const block = match[1] ?? ''
  const props: FrontmatterProp[] = []
  let activeKey: FrontmatterProp | null = null
  for (const line of block.split('\n')) {
    const listItem = /^\s*-\s+(.+)$/.exec(line)
    if (listItem && activeKey) {
      activeKey.values.push(listItem[1]!.trim())
      continue
    }
    const kv = /^([A-Za-z0-9_\u4e00-\u9fa5-]+)\s*:\s*(.*)$/.exec(line)
    if (!kv) {
      activeKey = null
      continue
    }
    const key = kv[1]!
    const val = kv[2]!.trim()
    if (val === '') {
      activeKey = { key, values: [] }
      props.push(activeKey)
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const items = val.slice(1, -1).split(',').map(s => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
      activeKey = null
      props.push({ key, values: items })
    } else {
      activeKey = null
      props.push({ key, values: [val.replace(/^["']|["']$/g, '')] })
    }
  }
  return {
    props: props.filter(p => p.values.length > 0),
    body: raw.slice(match[0].length),
    bodyOffset: match[0].length,
    normalized: raw,
  }
}

const ANCHORABLE_MDAST_TYPES = new Set([
  'heading',
  'paragraph',
  'blockquote',
  'listItem',
  'code',
  'table',
  'thematicBreak',
  'image',
])

/** Attaches canonical document UTF-16 `[from, to]` source offsets onto rendered Preview elements. */
function createRemarkSourceAnchors(bodyOffset: number) {
  interface MdastNode {
    type: string
    children?: MdastNode[]
    data?: {
      hName?: string
      hProperties?: Record<string, unknown>
    }
    position?: {
      start?: { offset?: number }
      end?: { offset?: number }
    }
  }
  return () => {
    const visit = (node: MdastNode): void => {
      const startOff = node.position?.start?.offset
      const endOff = node.position?.end?.offset
      const isMathNode = node.data?.hName === 'span' && typeof node.data.hProperties?.['data-math'] === 'string'
      if (
        typeof startOff === 'number'
        && typeof endOff === 'number'
        && (ANCHORABLE_MDAST_TYPES.has(node.type) || isMathNode)
      ) {
        if (!node.data) node.data = {}
        if (!node.data.hProperties) node.data.hProperties = {}
        node.data.hProperties['data-folio-src-from'] = String(bodyOffset + startOff)
        node.data.hProperties['data-folio-src-to'] = String(bodyOffset + endOff)
      }
      if (node.children) {
        for (const child of node.children) visit(child)
      }
    }
    return (tree: MdastNode) => visit(tree)
  }
}

type CalloutKind = 'note' | 'tip' | 'warn' | 'help'

function parseCalloutMarker(text: string): { kind: CalloutKind; title: string } | null {
  const m = /^\[!(note|info|tip|hint|warning|warn|caution|question|help|faq)\](?:\s+([^\n]*))?/i.exec(text.trim())
  if (!m) return null
  const raw = m[1]!.toLowerCase()
  const kind: CalloutKind =
    raw === 'tip' || raw === 'hint'
      ? 'tip'
      : raw === 'warning' || raw === 'warn' || raw === 'caution'
        ? 'warn'
        : raw === 'question' || raw === 'help' || raw === 'faq'
          ? 'help'
          : 'note'
  const fallback = kind === 'tip' ? 'TIP' : kind === 'warn' ? 'WARNING' : kind === 'help' ? 'QUESTION' : 'NOTE'
  const title = m[2]?.trim() ? m[2]!.trim() : fallback
  return { kind, title }
}

function CalloutIcon({ kind }: { kind: CalloutKind }) {
  if (kind === 'tip') return <Icon name="tip" size="xs" />
  if (kind === 'warn') return <Icon name="warn" size="xs" />
  if (kind === 'help') return <Icon name="help" size="xs" />
  return <Icon name="info" size="xs" />
}

/** Tiny remark plugin for Obsidian-style `==highlight==` marks in Preview mode. */
function remarkHighlight() {
  interface Node { type: string; value?: string; children?: Node[]; data?: Record<string, unknown> }
  const visit = (node: Node) => {
    if (!node.children || node.type === 'code' || node.type === 'inlineCode') return
    const next: Node[] = []
    for (const child of node.children) {
      if (child.type !== 'text' || !child.value || !child.value.includes('==')) {
        visit(child)
        next.push(child)
        continue
      }
      const re = /==([^=\n]+)==/g
      let last = 0
      let match: RegExpExecArray | null
      while ((match = re.exec(child.value)) !== null) {
        if (match.index > last) next.push({ type: 'text', value: child.value.slice(last, match.index) })
        next.push({
          type: 'emphasis',
          data: { hName: 'mark' },
          children: [{ type: 'text', value: match[1]! }],
        })
        last = match.index + match[0].length
      }
      if (last < child.value.length) next.push({ type: 'text', value: child.value.slice(last) })
    }
    node.children = next
  }
  return (tree: Node) => visit(tree)
}

function CodeCard({
  lang,
  code,
  children,
  srcFrom,
  srcTo,
}: {
  lang: string
  code: string
  children: ReactNode
  srcFrom?: string | undefined
  srcTo?: string | undefined
}) {
  const [copied, setCopied] = useState(false)
  return (
    <div
      className={styles['codeCard']}
      {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
      {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
    >
      <div className={styles['codeHead']}>
        <span>{lang || 'text'}</span>
        <button
          type="button"
          className={styles['copyBtn']}
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true)
              setTimeout(() => setCopied(false), 1400)
            }).catch(() => undefined)
          }}
        >
          {copied ? <Icon name="check" size="xs" /> : <Icon name="copy" size="xs" />}
          <span>{copied ? t('preview.copied') : t('preview.copy')}</span>
        </button>
      </div>
      <pre>{children}</pre>
    </div>
  )
}

interface PreviewRenderCtx {
  readonly getDocPath: () => string | undefined
  readonly onOpenAnchor: (anchor: Anchor, label: string) => void
  readonly openFile: (path: string, opts?: { focus?: boolean }) => void
  readonly jumpBook: (path: string, target: { page?: number; section?: string }) => void
  readonly hasApp: () => boolean
}

const PreviewRenderContext = createContext<PreviewRenderCtx | null>(null)

function PreviewSpan({ children, node: _node, ...rest }: ComponentPropsWithoutRef<'span'> & ExtraProps) {
  const record = rest as Record<string, unknown>
  const latex = record['data-math']
  if (typeof latex === 'string') {
    const srcFrom = typeof record['data-folio-src-from'] === 'string' ? record['data-folio-src-from'] : undefined
    const srcTo = typeof record['data-folio-src-to'] === 'string' ? record['data-folio-src-to'] : undefined
    return <MathView latex={latex} display={record['data-display'] === '1'} srcFrom={srcFrom} srcTo={srcTo} />
  }
  return <span {...rest}>{children}</span>
}

function PreviewLink({ href, children }: ComponentPropsWithoutRef<'a'> & ExtraProps) {
  const ctx = useContext(PreviewRenderContext)
  if (!href) return <span>{children}</span>
  const fileAnchor = parseFileAnchorHref(href)
  if (fileAnchor !== undefined && ctx !== null && ctx.hasApp()) {
    return (
      <button
        type="button"
        className={styles['bookChip']}
        onClick={() => {
          ctx.jumpBook(fileAnchor.path, fileAnchor.kind === 'page' ? { page: fileAnchor.page } : { section: fileAnchor.section })
          ctx.openFile(fileAnchor.path, { focus: true })
        }}
      >
        {children}
      </button>
    )
  }
  if (href.startsWith('folio://')) {
    const anchor = parseAnchorHref(href)
    return anchor === undefined || ctx === null
      ? <span>{children}</span>
      : <AnchorChip anchor={anchor} label={nodeText(children)} onOpen={ctx.onOpenAnchor} />
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) && !href.startsWith('#') && /\.(?:md|markdown)(?:#.*)?$/i.test(href) && ctx !== null && ctx.hasApp()) {
    const [rawTarget] = href.split('#')
    if (rawTarget) {
      let decodedTarget: string
      try {
        decodedTarget = decodeURIComponent(rawTarget)
      } catch {
        decodedTarget = rawTarget
      }
      const docPath = ctx.getDocPath()
      const baseDir = docPath ? docPath.split('/').slice(0, -1) : []
      const resolvedParts = [...baseDir]
      for (const seg of decodedTarget.split('/')) {
        if (seg === '' || seg === '.') continue
        if (seg === '..') resolvedParts.pop()
        else resolvedParts.push(seg)
      }
      const targetPath = resolvedParts.join('/')
      if (targetPath !== '') {
        return (
          <a
            href={href}
            onClick={event => {
              event.preventDefault()
              ctx.openFile(targetPath, { focus: true })
            }}
          >
            {children}
          </a>
        )
      }
    }
  }
  return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
}

function PreviewImg({ src, alt, node: _node, ...rest }: ComponentPropsWithoutRef<'img'> & ExtraProps) {
  const ctx = useContext(PreviewRenderContext)
  const record = rest as Record<string, unknown>
  const srcFrom = typeof record['data-folio-src-from'] === 'string' ? record['data-folio-src-from'] : undefined
  const srcTo = typeof record['data-folio-src-to'] === 'string' ? record['data-folio-src-to'] : undefined
  const safe = typeof src === 'string' ? resolveSafeImageUrl(src, ctx?.getDocPath()) : null
  return safe
    ? (
        <img
          src={safe}
          alt={alt ?? ''}
          loading="lazy"
          {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
          {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
        />
      )
    : <span>{alt ? t('preview.imageAlt', { alt }) : t('preview.image')}</span>
}

function extractFenceMeta(preNode: ExtraProps['node'], fallbackNode?: { data?: { meta?: string } }): string {
  const firstChild = preNode?.children?.[0] as { data?: { meta?: unknown } } | undefined
  if (typeof firstChild?.data?.meta === 'string') return firstChild.data.meta
  return typeof fallbackNode?.data?.meta === 'string' ? fallbackNode.data.meta : ''
}

function PreviewPre({ children, node }: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const ctx = useContext(PreviewRenderContext)
  if (isValidElement<{ className?: string; children?: ReactNode; node?: { data?: { meta?: string } }; 'data-folio-src-from'?: string; 'data-folio-src-to'?: string }>(children)) {
    const match = /language-([^\s]+)/.exec(children.props.className ?? '')
    const lang = match?.[1] ?? 'text'
    const raw = nodeText(children.props.children).replace(/\n$/, '')
    const srcFrom = typeof children.props['data-folio-src-from'] === 'string' ? children.props['data-folio-src-from'] : undefined
    const srcTo = typeof children.props['data-folio-src-to'] === 'string' ? children.props['data-folio-src-to'] : undefined
    if (lang === 'folio-widget') {
      const meta = extractFenceMeta(node, children.props.node)
      const parsed = parseWidgetFenceInfo(`folio-widget ${meta}`)
      return (
        <FolioWidgetFrame
          html={raw}
          {...(parsed.title === undefined ? {} : { title: parsed.title })}
          {...(parsed.height === undefined ? {} : { initialHeight: parsed.height })}
          {...(srcFrom === undefined ? {} : { srcFrom })}
          {...(srcTo === undefined ? {} : { srcTo })}
          {...(ctx === null ? {} : { onOpenAnchor: ctx.onOpenAnchor })}
        />
      )
    }
    if (lang.toLowerCase() === 'mermaid') {
      const meta = extractFenceMeta(node, children.props.node)
      const parsed = parseMermaidFenceInfo(`mermaid ${meta}`)
      return (
        <MermaidDiagram
          code={raw}
          {...(parsed.title === undefined ? {} : { title: parsed.title })}
          {...(srcFrom === undefined ? {} : { srcFrom })}
          {...(srcTo === undefined ? {} : { srcTo })}
        />
      )
    }
    return <CodeCard lang={lang} code={raw} srcFrom={srcFrom} srcTo={srcTo}>{children}</CodeCard>
  }
  return <pre>{children}</pre>
}

function PreviewTable({ children, node: _node, ...rest }: ComponentPropsWithoutRef<'table'> & ExtraProps) {
  const record = rest as Record<string, unknown>
  const srcFrom = typeof record['data-folio-src-from'] === 'string' ? record['data-folio-src-from'] : undefined
  const srcTo = typeof record['data-folio-src-to'] === 'string' ? record['data-folio-src-to'] : undefined
  return (
    <div
      className={styles['tableWrap']}
      {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
      {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
    >
      <table>{children}</table>
    </div>
  )
}

function PreviewBlockquote({ children, node: _node, ...rest }: ComponentPropsWithoutRef<'blockquote'> & ExtraProps) {
  const record = rest as Record<string, unknown>
  const srcFrom = typeof record['data-folio-src-from'] === 'string' ? record['data-folio-src-from'] : undefined
  const srcTo = typeof record['data-folio-src-to'] === 'string' ? record['data-folio-src-to'] : undefined
  const srcProps = {
    ...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom }),
    ...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo }),
  }
  const items = Children.toArray(children).filter(n => !(typeof n === 'string' && n.trim() === ''))
  const firstText = nodeText(items[0] ?? children).trim()
  const marker = parseCalloutMarker(firstText)
  if (!marker) return <blockquote {...srcProps}>{children}</blockquote>
  const firstLines = firstText.split('\n')
  const restOfFirst = firstLines.slice(1).join('\n').trim()
  const tailItems = items.slice(1)
  return (
    <div className={styles['callout']} data-kind={marker.kind} {...srcProps}>
      <div className={styles['calloutHead']}>
        <CalloutIcon kind={marker.kind} />
        <span>{marker.title}</span>
      </div>
      {(restOfFirst !== '' || tailItems.length > 0) && (
        <div className={styles['calloutBody']}>
          {restOfFirst !== '' && <p>{restOfFirst}</p>}
          {tailItems}
        </div>
      )}
    </div>
  )
}

const PREVIEW_COMPONENTS: Components = {
  span: PreviewSpan,
  a: PreviewLink,
  img: PreviewImg,
  pre: PreviewPre,
  table: PreviewTable,
  blockquote: PreviewBlockquote,
}

const MarkdownPreviewBody = memo(function MarkdownPreviewBody({
  body,
  bodyOffset,
  docPath: _docPath,
  locale: _locale,
}: {
  body: string
  bodyOffset: number
  docPath: string | undefined
  locale: string
}) {
  const remarkPlugins = useMemo(
    () => [remarkGfm, remarkBareAnchors, remarkHighlight, remarkMath, createRemarkSourceAnchors(bodyOffset)],
    [bodyOffset],
  )
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      urlTransform={urlTransform}
      components={PREVIEW_COMPONENTS}
    >
      {body}
    </ReactMarkdown>
  )
})

export interface MarkdownPreviewProps {
  text: string
  docPath?: string
  wideMode?: boolean
  visible?: boolean
  onOpenAnchor(anchor: Anchor, label: string): void
}

/** Calm read-only Notion × Obsidian preview view (zero raw HTML, safe images & folio:// links). */
export function MarkdownPreview({ text, docPath, wideMode = false, visible = true, onOpenAnchor }: MarkdownPreviewProps) {
  const locale = useLocale()
  const appCtx = useContext(AppContext)
  const [propsOpen, setPropsOpen] = useState(true)
  const wrapRef = useRef<HTMLDivElement>(null)
  const paperRef = useRef<HTMLElement>(null)
  const [overlayEls, setOverlayEls] = useState<{ scrollEl: HTMLElement; contentEl: HTMLElement } | null>(null)
  const [layoutSignal, setLayoutSignal] = useState(0)
  const { props, body, bodyOffset, normalized } = useMemo(() => splitFrontmatter(text), [text])
  const normalizedRef = useRef(normalized)
  normalizedRef.current = normalized
  const previewLayoutListenersRef = useRef<Set<() => void>>(new Set())
  const latestRenderRef = useRef({ docPath, onOpenAnchor, appCtx })
  latestRenderRef.current = { docPath, onOpenAnchor, appCtx }
  const renderCtx = useMemo<PreviewRenderCtx>(
    () => ({
      getDocPath: () => latestRenderRef.current.docPath,
      onOpenAnchor: (anchor, label) => latestRenderRef.current.onOpenAnchor(anchor, label),
      openFile: (path, opts) => latestRenderRef.current.appCtx?.openFile(path, opts),
      jumpBook: (path, target) => latestRenderRef.current.appCtx?.app.media.jumpBook(path, target),
      hasApp: () => latestRenderRef.current.appCtx !== null,
    }),
    [],
  )
  const anchorService = useMemo(
    () =>
      createPreviewAnchorService({
        getText: () => normalizedRef.current,
        getPaperEl: () => paperRef.current,
        subscribeLayoutChange: listener => {
          previewLayoutListenersRef.current.add(listener)
          return () => {
            previewLayoutListenersRef.current.delete(listener)
          }
        },
      }),
    [],
  )

  useLayoutEffect(() => {
    const scrollEl = wrapRef.current
    const contentEl = paperRef.current
    if (scrollEl !== null && contentEl !== null) {
      setOverlayEls(prev => (prev !== null && prev.scrollEl === scrollEl && prev.contentEl === contentEl ? prev : { scrollEl, contentEl }))
    }
    return () => setOverlayEls(null)
  }, [docPath])

  // Persist and restore Markdown Preview scroll position across tab switches, Edit<->Preview switches,
  // and compact split visibility toggles (where `hidden` resets DOM `scrollTop` to 0).
  useLayoutEffect(() => {
    const scrollEl = wrapRef.current
    const previewScroll = appCtx?.runtime.editors.previewScroll
    if (scrollEl === null || docPath === undefined || previewScroll === undefined) return undefined

    const mountGen = previewScroll.currentGen()
    let targetTop = previewScroll.get(docPath, mountGen) ?? 0
    let restoring = false
    let rafId: number | null = null
    let timerId: number | null = null
    let ro: ResizeObserver | null = null

    const stopRestoring = (): void => {
      if (!restoring) return
      restoring = false
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId)
        rafId = null
      }
      if (timerId !== null) {
        window.clearTimeout(timerId)
        timerId = null
      }
      ro?.disconnect()
      ro = null
    }

    const saveLive = (): void => {
      if (restoring || !scrollEl.isConnected || scrollEl.clientHeight <= 0) return
      targetTop = scrollEl.scrollTop
      previewScroll.set(docPath, targetTop, mountGen)
    }

    const onScroll = (): void => {
      saveLive()
    }

    const onUserInteract = (): void => {
      stopRestoring()
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    scrollEl.addEventListener('wheel', onUserInteract, { capture: true, passive: true })
    scrollEl.addEventListener('pointerdown', onUserInteract, { capture: true, passive: true })
    scrollEl.addEventListener('touchstart', onUserInteract, { capture: true, passive: true })
    scrollEl.addEventListener('keydown', onUserInteract, { capture: true, passive: true })

    if (visible && targetTop > 0 && scrollEl.clientHeight > 0) {
      restoring = true
      scrollEl.scrollTop = targetTop
      if (scrollEl.scrollTop >= targetTop - 2) {
        rafId = window.requestAnimationFrame(() => {
          rafId = null
          stopRestoring()
        })
      } else {
        const paper = paperRef.current
        if (typeof ResizeObserver !== 'undefined' && paper !== null) {
          ro = new ResizeObserver(() => {
            if (!restoring || !scrollEl.isConnected || scrollEl.clientHeight <= 0) return
            scrollEl.scrollTop = targetTop
            if (scrollEl.scrollTop >= targetTop - 2) {
              rafId = window.requestAnimationFrame(() => {
                rafId = null
                stopRestoring()
              })
            }
          })
          ro.observe(paper)
        }
        timerId = window.setTimeout(() => {
          timerId = null
          stopRestoring()
        }, 1500)
      }
    }

    return () => {
      const wasRestoring = restoring
      stopRestoring()
      scrollEl.removeEventListener('scroll', onScroll)
      scrollEl.removeEventListener('wheel', onUserInteract, true)
      scrollEl.removeEventListener('pointerdown', onUserInteract, true)
      scrollEl.removeEventListener('touchstart', onUserInteract, true)
      scrollEl.removeEventListener('keydown', onUserInteract, true)
      if (!wasRestoring && scrollEl.isConnected && scrollEl.clientHeight > 0) {
        previewScroll.set(docPath, scrollEl.scrollTop, mountGen)
      } else if (targetTop > 0) {
        previewScroll.set(docPath, targetTop, mountGen)
      }
    }
  }, [appCtx?.runtime.editors.previewScroll, docPath, visible])

  useEffect(() => {
    setLayoutSignal(n => n + 1)
    for (const fn of [...previewLayoutListenersRef.current]) {
      try {
        fn()
      } catch {
        // isolated plugin listener
      }
    }
  }, [text, wideMode, propsOpen])

  return (
    <div className={styles['previewShell']}>
      <div ref={wrapRef} className={styles['wrap']} data-testid="markdown-preview">
        <article ref={paperRef} className={styles['paper']} data-width={wideMode ? 'wide' : 'standard'}>
        {props.length > 0 && (
          <div className={styles['props']}>
            <button type="button" className={styles['propToggle']} onClick={() => setPropsOpen(o => !o)}>
              <span className={styles['propToggleLeft']}>
                {propsOpen ? <Icon name="chevron-down" size="xs" /> : <Icon name="chevron-right" size="xs" />}
                <span>{t('preview.props')}</span>
              </span>
              <span className={styles['propCount']}>{t('preview.propsCount', { count: props.length })}</span>
            </button>
            {propsOpen && props.map(p => (
              <div key={p.key} className={styles['propRow']}>
                <span className={styles['propKey']}>{p.key}</span>
                <span className={styles['propVal']}>
                  {p.values.map((v, i) =>
                    p.key.toLowerCase() === 'tags' || p.key === '标签' || v.startsWith('#')
                      ? <span key={i} className={styles['tag']}>{v}</span>
                      : <span key={i}>{v}</span>,
                  )}
                </span>
              </div>
            ))}
          </div>
        )}

        {body.trim() === '' ? (
          <p className={styles['empty']}>{t('preview.empty')}</p>
        ) : (
          <PreviewRenderContext.Provider value={renderCtx}>
            <MarkdownPreviewBody body={body} bodyOffset={bodyOffset} docPath={docPath} locale={locale} />
          </PreviewRenderContext.Provider>
        )}
        </article>
      </div>
      {docPath !== undefined && (
        <PluginEditorOverlaySlot
          overlays={appCtx?.pluginSnapshot.editorOverlays ?? []}
          docPath={docPath}
          mode="preview"
          scrollEl={overlayEls?.scrollEl ?? null}
          contentEl={overlayEls?.contentEl ?? null}
          wideMode={wideMode}
          visible={visible}
          layoutSignal={layoutSignal}
          anchors={anchorService}
        />
      )}
    </div>
  )
}
