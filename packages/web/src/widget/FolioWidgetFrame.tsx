import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type { Anchor } from '@folio/shared'
import { Icon } from '../ui/Icon.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { collectFolioThemeVars, getCachedWidgetHeight, setCachedWidgetHeight } from './widgetBlock.ts'
import styles from './FolioWidgetFrame.module.css'

export interface FolioWidgetFrameProps {
  html: string
  title?: string
  initialHeight?: number
  streaming?: boolean
  materialId?: string
  srcFrom?: string
  srcTo?: string
  onOpenAnchor?: (anchor: Anchor, label: string) => void
  onEditSource?: () => void
}

const MIN_HEIGHT = 96
const MAX_INLINE_HEIGHT = 680

export function FolioWidgetFrame({
  html,
  title,
  initialHeight,
  streaming = false,
  materialId,
  srcFrom,
  srcTo,
  onOpenAnchor,
  onEditSource,
}: FolioWidgetFrameProps) {
  useLocale()
  const widgetId = useId()
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const htmlRef = useRef(html)
  htmlRef.current = html
  const onOpenAnchorRef = useRef(onOpenAnchor)
  onOpenAnchorRef.current = onOpenAnchor
  const [ready, setReady] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [height, setHeight] = useState<number>(() => initialHeight ?? getCachedWidgetHeight(html) ?? 240)

  const postRender = useCallback(() => {
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const { theme, vars } = collectFolioThemeVars()
    win.postMessage(
      {
        channel: 'folio-widget',
        type: 'render',
        widgetId,
        html,
        theme,
        themeVars: vars,
      },
      '*',
    )
  }, [html, widgetId])

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const iframe = iframeRef.current
      const win = iframe?.contentWindow
      if (!win || event.source !== win) return
      const data = event.data as Record<string, unknown> | null
      if (!data || data['channel'] !== 'folio-widget') return
      if (data['type'] === 'ready') {
        setReady(true)
        return
      }
      if (data['widgetId'] !== widgetId) return
      if (data['type'] === 'resize' && typeof data['height'] === 'number' && Number.isFinite(data['height'])) {
        if (iframe.offsetWidth === 0) return
        const nextHeight = Math.max(MIN_HEIGHT, Math.min(MAX_INLINE_HEIGHT, Math.ceil(data['height'])))
        setCachedWidgetHeight(htmlRef.current, nextHeight)
        setHeight(nextHeight)
        return
      }
      const openAnchor = onOpenAnchorRef.current
      if (data['type'] === 'jump' && openAnchor !== undefined) {
        const target = data['target'] as Record<string, unknown> | undefined
        if (!target) return
        const mat = typeof target['materialId'] === 'string' && target['materialId'] !== '' ? target['materialId'] : materialId
        if (!mat) return
        if (typeof target['t'] === 'number' && Number.isFinite(target['t']) && target['t'] >= 0) {
          openAnchor({ kind: 'time', materialId: mat, t: target['t'] }, `${Math.floor(target['t'])}s`)
        } else if (typeof target['page'] === 'number' && Number.isFinite(target['page']) && target['page'] >= 1) {
          openAnchor({ kind: 'page', materialId: mat, page: Math.floor(target['page']) }, `p.${Math.floor(target['page'])}`)
        }
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [materialId, widgetId])

  useEffect(() => {
    if (ready && !showSource && !streaming) postRender()
  }, [ready, showSource, streaming, postRender, reloadNonce])

  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || !ready) return
    const observer = new MutationObserver(() => {
      const win = iframeRef.current?.contentWindow
      if (!win) return
      const { theme, vars } = collectFolioThemeVars()
      win.postMessage({ channel: 'folio-widget', type: 'theme', widgetId, theme, themeVars: vars }, '*')
    })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [ready, widgetId])

  if (streaming) {
    return (
      <div className={styles['pending']} role="status" data-testid="folio-widget-streaming">
        <Icon name="ai" size="xs" />
        <span>{t('widget.generating', { title: title ? ` · ${title}` : '' })}</span>
      </div>
    )
  }

  return (
    <div
      className={styles['card']}
      data-expanded={expanded || undefined}
      data-testid="folio-widget-frame"
      {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
      {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
    >
      <div className={styles['header']}>
        <div className={styles['titleGroup']}>
          <Icon name="ai" size="xs" />
          <span className={styles['title']}>{title ?? t('widget.defaultTitle')}</span>
        </div>
        <div className={styles['actions']}>
          <button
            type="button"
            className={styles['actionBtn']}
            title={t('widget.rerun')}
            aria-label={t('widget.rerun')}
            onClick={() => {
              setReady(false)
              setShowSource(false)
              setReloadNonce(n => n + 1)
            }}
          >
            <Icon name="refresh" size="xs" />
          </button>
          <button
            type="button"
            className={styles['actionBtn']}
            data-active={showSource || undefined}
            title={onEditSource ? t('widget.editInDoc') : showSource ? t('widget.backToView') : t('widget.viewSource')}
            aria-label={showSource ? t('widget.backToView') : t('widget.viewSource')}
            onClick={() => {
              if (onEditSource) onEditSource()
              else {
                setShowSource(prev => {
                  if (prev) setReady(false)
                  return !prev
                })
              }
            }}
          >
            <Icon name="code" size="xs" />
          </button>
          <button
            type="button"
            className={styles['actionBtn']}
            title={expanded ? t('widget.exitExpand') : t('widget.expand')}
            aria-label={expanded ? t('widget.exitExpand') : t('widget.expand')}
            onClick={() => setExpanded(prev => !prev)}
          >
            <Icon name={expanded ? 'minimize' : 'maximize'} size="xs" />
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className={styles['source']}>
          <code>{html}</code>
        </pre>
      ) : (
        <iframe
          key={reloadNonce}
          ref={iframeRef}
          title={title ?? 'Folio interactive widget'}
          src="/sandbox/widget"
          sandbox="allow-scripts"
          className={styles['frame']}
          style={expanded ? undefined : { height: `${height}px` }}
        />
      )}
    </div>
  )
}
