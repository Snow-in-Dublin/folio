import { useEffect, useLayoutEffect, useRef, useState } from 'react'

const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect
import { Icon } from '../ui/Icon.tsx'
import { t, useLocale } from '../i18n/index.ts'
import {
  downloadMermaidSvg,
  getCachedMermaidSvg,
  getMermaidThemeSpec,
  mermaidDownloadFilename,
  mountMermaidSvg,
  renderMermaid,
  subscribeMermaidTheme,
} from './mermaid.ts'
import { openMermaidLightbox } from './mermaidLightbox.ts'
import styles from './MermaidDiagram.module.css'

export interface MermaidDiagramProps {
  code: string
  title?: string
  streaming?: boolean
  srcFrom?: string
  srcTo?: string
  onEditSource?: () => void
}

type RenderState =
  | { readonly status: 'empty' }
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly svg: string }
  | { readonly status: 'error'; readonly error: string }

function initialRenderState(code: string, streaming: boolean): RenderState {
  if (streaming) return { status: 'loading' }
  const trimmed = code.trim()
  if (trimmed === '') return { status: 'empty' }
  const cached = getCachedMermaidSvg(trimmed)
  if (cached !== undefined) return { status: 'ready', svg: cached }
  return { status: 'loading' }
}

export function MermaidDiagram({
  code,
  title,
  streaming = false,
  srcFrom,
  srcTo,
  onEditSource,
}: MermaidDiagramProps) {
  useLocale()
  const [themeTick, setThemeTick] = useState(0)
  const [showSource, setShowSource] = useState(false)
  const [copied, setCopied] = useState(false)
  const [state, setState] = useState<RenderState>(() => initialRenderState(code, streaming))
  const svgHostRef = useRef<HTMLDivElement>(null)
  const copyTimerRef = useRef<number | null>(null)

  useEffect(() => subscribeMermaidTheme(() => setThemeTick(n => n + 1)), [])

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
  }, [])

  useEffect(() => {
    if (streaming) return
    const trimmed = code.trim()
    if (trimmed === '') {
      setState({ status: 'empty' })
      return
    }
    const spec = getMermaidThemeSpec()
    const cached = getCachedMermaidSvg(trimmed, spec.key)
    if (cached !== undefined) {
      setState({ status: 'ready', svg: cached })
      return
    }
    let cancelled = false
    setState(prev => (prev.status === 'ready' ? prev : { status: 'loading' }))
    void renderMermaid(trimmed, spec).then(outcome => {
      if (cancelled) return
      if (outcome.ok) setState({ status: 'ready', svg: outcome.svg })
      else setState({ status: 'error', error: outcome.error })
    })
    return () => {
      cancelled = true
    }
  }, [code, streaming, themeTick])

  useIsomorphicLayoutEffect(() => {
    const host = svgHostRef.current
    if (host === null || showSource || state.status !== 'ready') return
    mountMermaidSvg(host, state.svg, { fitWidth: true })
  }, [showSource, state])

  if (streaming) {
    return (
      <div className={styles['pending']} role="status" data-testid="mermaid-streaming">
        <Icon name="diagram" size="xs" />
        <span>{t('mermaid.generating', { title: title ? ` · ${title}` : '' })}</span>
      </div>
    )
  }

  const hasSvg = state.status === 'ready'
  const displayTitle = title ?? t('mermaid.defaultTitle')

  const onCopySource = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true)
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null
        setCopied(false)
      }, 1400)
    }).catch(() => undefined)
  }

  const onDownloadSvg = () => {
    if (state.status !== 'ready') return
    downloadMermaidSvg(state.svg, mermaidDownloadFilename(title))
  }

  const onExpand = () => {
    if (state.status !== 'ready') return
    openMermaidLightbox({ code, title })
  }

  return (
    <div
      className={styles['card']}
      data-testid="mermaid-block"
      data-state={state.status}
      {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
      {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
    >
      <div className={styles['header']}>
        <div className={styles['titleGroup']}>
          <Icon name="diagram" size="xs" />
          <span className={styles['title']}>{displayTitle}</span>
        </div>
        <div className={styles['actions']}>
          <button
            type="button"
            className={styles['actionBtn']}
            title={copied ? t('mermaid.copied') : t('mermaid.copySource')}
            aria-label={copied ? t('mermaid.copied') : t('mermaid.copySource')}
            onClick={onCopySource}
          >
            <Icon name={copied ? 'check' : 'copy'} size="xs" />
          </button>
          <button
            type="button"
            className={styles['actionBtn']}
            title={t('mermaid.downloadSvg')}
            aria-label={t('mermaid.downloadSvg')}
            disabled={!hasSvg}
            onClick={onDownloadSvg}
          >
            <Icon name="download" size="xs" />
          </button>
          <button
            type="button"
            className={styles['actionBtn']}
            data-active={showSource || undefined}
            title={onEditSource ? t('mermaid.editInDoc') : showSource ? t('mermaid.backToDiagram') : t('mermaid.viewSource')}
            aria-label={onEditSource ? t('mermaid.editInDoc') : showSource ? t('mermaid.backToDiagram') : t('mermaid.viewSource')}
            onClick={() => {
              if (onEditSource) onEditSource()
              else setShowSource(prev => !prev)
            }}
          >
            <Icon name="code" size="xs" />
          </button>
          <button
            type="button"
            className={styles['actionBtn']}
            title={t('mermaid.expand')}
            aria-label={t('mermaid.expand')}
            disabled={!hasSvg}
            onClick={onExpand}
          >
            <Icon name="maximize" size="xs" />
          </button>
        </div>
      </div>

      {showSource ? (
        <pre className={styles['source']}>
          <code>{code}</code>
        </pre>
      ) : state.status === 'error' ? (
        <div className={styles['errorBox']} role="alert" data-testid="mermaid-error">
          <div className={styles['errorBanner']}>
            <Icon name="warn" size="xs" />
            <div className={styles['errorText']}>
              <span className={styles['errorTitle']}>{t('mermaid.errorTitle')}</span>
              {state.error !== '' && <span className={styles['errorDetail']}>{state.error}</span>}
            </div>
          </div>
          <pre className={styles['source']}>
            <code>{code}</code>
          </pre>
        </div>
      ) : (
        <div className={styles['body']}>
          {state.status === 'empty' && <span className={styles['empty']}>{t('mermaid.empty')}</span>}
          {state.status === 'loading' && (
            <span className={styles['loading']} role="status">
              <Icon name="loader" size="xs" spin />
              <span>{t('mermaid.rendering')}</span>
            </span>
          )}
          {state.status === 'ready' && (
            <div
              ref={svgHostRef}
              className={styles['svgStage']}
              data-testid="mermaid-svg"
              onDoubleClick={onExpand}
            />
          )}
        </div>
      )}
    </div>
  )
}
