import { Icon } from '../ui/Icon.tsx'
import { Children, isValidElement, useContext, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Anchor } from '@folio/shared'
import { AppContext } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { parseAnchorHref } from '../lib/anchors.ts'
import { AnchorChip } from '../agent/AnchorChip.tsx'
import { nodeText, remarkBareAnchors, urlTransform } from '../agent/MarkdownText.tsx'
import { resolveSafeImageUrl } from './livePreview.ts'
import { remarkMath, renderMathToHtml } from './math.ts'
import { FolioWidgetFrame } from '../widget/FolioWidgetFrame.tsx'
import styles from './MarkdownPreview.module.css'

function MathInline({ latex, display = false }: { latex: string; display?: boolean }) {
  const html = useMemo(() => renderMathToHtml(latex, display), [latex, display])
  return <span dangerouslySetInnerHTML={{ __html: html }} />
}

interface FrontmatterProp {
  key: string
  values: string[]
}

function splitFrontmatter(raw: string): { props: FrontmatterProp[]; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!match) return { props: [], body: raw }
  const block = match[1] ?? ''
  const props: FrontmatterProp[] = []
  let activeKey: FrontmatterProp | null = null
  for (const line of block.split(/\r?\n/)) {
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
  return { props: props.filter(p => p.values.length > 0), body: raw.slice(match[0].length) }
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

function CodeCard({ lang, code, children }: { lang: string; code: string; children: ReactNode }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className={styles['codeCard']}>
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

export interface MarkdownPreviewProps {
  text: string
  docPath?: string
  wideMode?: boolean
  onOpenAnchor(anchor: Anchor, label: string): void
}

/** Calm read-only Notion × Obsidian preview view (zero raw HTML, safe images & folio:// links). */
export function MarkdownPreview({ text, docPath, wideMode = false, onOpenAnchor }: MarkdownPreviewProps) {
  const appCtx = useContext(AppContext)
  const [propsOpen, setPropsOpen] = useState(true)
  const { props, body } = useMemo(() => splitFrontmatter(text), [text])

  return (
    <div className={styles['wrap']} data-testid="markdown-preview">
      <article className={styles['paper']} data-width={wideMode ? 'wide' : 'standard'}>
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
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkBareAnchors, remarkHighlight, remarkMath]}
            urlTransform={urlTransform}
            components={{
              span: ({ children, ...rest }) => {
                const latex = (rest as Record<string, unknown>)['data-math']
                if (typeof latex === 'string') {
                  return <MathInline latex={latex} display={(rest as Record<string, unknown>)['data-display'] === '1'} />
                }
                return <span {...rest}>{children}</span>
              },
              a: ({ href, children }) => {
                if (!href) return <span>{children}</span>
                if (href.startsWith('folio://file?')) {
                  try {
                    const parsed = new URL(href)
                    const targetPath = parsed.searchParams.get('path')
                    const hash = parsed.hash.replace(/^#/, '')
                    const pageMatch = /^page=(\d+)$/.exec(hash)
                    const sectionMatch = /^section=(.+)$/.exec(hash)
                    if (targetPath && appCtx !== null) {
                      return (
                        <button
                          type="button"
                          className={styles['bookChip']}
                          onClick={() => {
                            if (pageMatch) appCtx.app.media.jumpBook(targetPath, { page: Number(pageMatch[1]) })
                            else if (sectionMatch) appCtx.app.media.jumpBook(targetPath, { section: decodeURIComponent(sectionMatch[1]!) })
                            appCtx.openFile(targetPath, { focus: true })
                          }}
                        >
                          {children}
                        </button>
                      )
                    }
                  } catch {
                    // fall through
                  }
                }
                if (href.startsWith('folio://')) {
                  const anchor = parseAnchorHref(href)
                  return anchor === undefined ? <span>{children}</span> : <AnchorChip anchor={anchor} label={nodeText(children)} onOpen={onOpenAnchor} />
                }
                if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href) && !href.startsWith('#') && /\.(?:md|markdown)(?:#.*)?$/i.test(href) && appCtx !== null) {
                  const [rawTarget] = href.split('#')
                  if (rawTarget) {
                    let decodedTarget: string
                    try {
                      decodedTarget = decodeURIComponent(rawTarget)
                    } catch {
                      decodedTarget = rawTarget
                    }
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
                            appCtx.openFile(targetPath, { focus: true })
                          }}
                        >
                          {children}
                        </a>
                      )
                    }
                  }
                }
                return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
              },
              img: ({ src, alt }) => {
                const safe = typeof src === 'string' ? resolveSafeImageUrl(src, docPath) : null
                return safe ? <img src={safe} alt={alt ?? ''} loading="lazy" /> : <span>{alt ? t('preview.imageAlt', { alt }) : t('preview.image')}</span>
              },
              pre: ({ children }) => {
                if (isValidElement<{ className?: string; children?: ReactNode; node?: { data?: { meta?: string } } }>(children)) {
                  const match = /language-([^\s]+)/.exec(children.props.className ?? '')
                  const lang = match?.[1] ?? 'text'
                  const raw = nodeText(children.props.children).replace(/\n$/, '')
                  if (lang === 'folio-widget') {
                    const meta = typeof children.props.node?.data?.meta === 'string' ? children.props.node.data.meta : ''
                    const titleMatch = /title\s*=\s*(?:"([^"]+)"|'([^']+)'|(\S+))/i.exec(meta)
                    const title = (titleMatch?.[1] ?? titleMatch?.[2] ?? titleMatch?.[3] ?? '').trim() || undefined
                    return (
                      <FolioWidgetFrame
                        html={raw}
                        {...(title === undefined ? {} : { title })}
                        onOpenAnchor={onOpenAnchor}
                      />
                    )
                  }
                  return <CodeCard lang={lang} code={raw}>{children}</CodeCard>
                }
                return <pre>{children}</pre>
              },
              table: ({ children }) => (
                <div className={styles['tableWrap']}>
                  <table>{children}</table>
                </div>
              ),
              blockquote: ({ children }) => {
                const items = Children.toArray(children).filter(n => !(typeof n === 'string' && n.trim() === ''))
                const firstText = nodeText(items[0] ?? children).trim()
                const marker = parseCalloutMarker(firstText)
                if (!marker) return <blockquote>{children}</blockquote>
                const firstLines = firstText.split('\n')
                const restOfFirst = firstLines.slice(1).join('\n').trim()
                const tailItems = items.slice(1)
                return (
                  <div className={styles['callout']} data-kind={marker.kind}>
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
              },
            }}
          >
            {body}
          </ReactMarkdown>
        )}
      </article>
    </div>
  )
}
