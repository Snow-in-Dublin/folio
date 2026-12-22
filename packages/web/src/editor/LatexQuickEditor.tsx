import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent } from 'react'
import { Icon } from '../ui/Icon.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { LATEX_SNIPPETS, LATEX_SNIPPET_CATEGORIES } from './latexQuickEdit.ts'
import type { LatexSnippet, LatexSnippetCategory } from './latexQuickEdit.ts'
import { renderMathResult } from './math.ts'
import styles from './LatexQuickEditor.module.css'

export interface LatexQuickEditorProps {
  initialLatex: string
  initialDisplay: boolean
  position: { left: number; top: number }
  onApply(latex: string, display: boolean): void
  onSourceEdit(): void
  onCancel(): void
}

function SnippetChip({ snippet, onInsert }: { snippet: LatexSnippet; onInsert(s: LatexSnippet): void }) {
  const preview = useMemo(() => renderMathResult(snippet.previewLatex, false).html, [snippet.previewLatex])
  return (
    <button
      type="button"
      className={styles['chip']}
      title={`${snippet.label} (${snippet.insert.replace(/\n/g, ' ')})`}
      aria-label={snippet.label}
      onMouseDown={event => event.preventDefault()}
      onClick={() => onInsert(snippet)}
    >
      <span className={styles['chipMath']} dangerouslySetInnerHTML={{ __html: preview }} />
    </button>
  )
}

export function LatexQuickEditor({
  initialLatex,
  initialDisplay,
  position,
  onApply,
  onSourceEdit,
  onCancel,
}: LatexQuickEditorProps) {
  useLocale()
  const [latex, setLatex] = useState(initialLatex)
  const [display, setDisplay] = useState(initialDisplay)
  const [category, setCategory] = useState<LatexSnippetCategory>('structure')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [])

  const preview = useMemo(() => renderMathResult(latex, display), [latex, display])
  const visibleSnippets = useMemo(
    () => LATEX_SNIPPETS.filter(item => item.category === category),
    [category],
  )

  const insertSnippet = (snippet: LatexSnippet) => {
    const el = textareaRef.current
    if (!el) {
      setLatex(prev => prev + snippet.insert)
      return
    }
    const start = el.selectionStart ?? latex.length
    const end = el.selectionEnd ?? start
    const next = latex.slice(0, start) + snippet.insert + latex.slice(end)
    const nextCaret = start + snippet.cursorOffset
    setLatex(next)
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      onCancel()
      return
    }
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      onApply(latex, display)
      return
    }
    if (!display && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      onApply(latex, display)
    }
  }

  return (
    <div
      role="dialog"
      aria-label={t('latex.dialogLabel')}
      data-testid="latex-quick-editor"
      className={styles['popover']}
      style={{ left: position.left, top: position.top }}
      onMouseDown={event => event.stopPropagation()}
    >
      <div className={styles['header']}>
        <div className={styles['modeSwitch']} role="group" aria-label={t('latex.modeGroup')}>
          <button
            type="button"
            className={styles['modeBtn']}
            data-active={!display}
            aria-pressed={!display}
            onClick={() => setDisplay(false)}
          >
            {t('latex.inline')}
          </button>
          <button
            type="button"
            className={styles['modeBtn']}
            data-active={display}
            aria-pressed={display}
            onClick={() => setDisplay(true)}
          >
            {t('latex.display')}
          </button>
        </div>
        <div className={styles['headerActions']}>
          <button
            type="button"
            className={styles['ghostBtn']}
            title={t('latex.sourceTitle')}
            onClick={onSourceEdit}
          >
            <Icon name="code" size="xs" />
            <span>{t('latex.source')}</span>
          </button>
          <button
            type="button"
            className={styles['iconBtn']}
            title={t('latex.closeTitle')}
            aria-label={t('common.close')}
            onClick={onCancel}
          >
            <Icon name="close" size="xs" />
          </button>
        </div>
      </div>

      <div className={styles['previewBox']} data-empty={latex.trim() === '' || undefined} data-error={preview.error !== null || undefined}>
        {latex.trim() === '' ? (
          <span className={styles['previewPlaceholder']}>{t('latex.previewPlaceholder')}</span>
        ) : (
          <div className={styles['previewMath']} dangerouslySetInnerHTML={{ __html: preview.html }} />
        )}
      </div>

      {preview.error !== null && (
        <div className={styles['errorBar']} role="status">
          <Icon name="warn" size="xs" />
          <span className={styles['errorText']}>{preview.error}</span>
        </div>
      )}

      <textarea
        ref={textareaRef}
        className={styles['input']}
        rows={display ? 3 : 2}
        spellCheck={false}
        placeholder={t('latex.inputPlaceholder')}
        aria-label={t('latex.inputLabel')}
        value={latex}
        onChange={event => setLatex(event.target.value)}
        onKeyDown={handleKeyDown}
      />

      <div className={styles['palette']}>
        <div className={styles['tabs']} role="tablist" aria-label={t('latex.categoriesLabel')}>
          {LATEX_SNIPPET_CATEGORIES.map(cat => (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={category === cat.id}
              data-active={category === cat.id}
              className={styles['tab']}
              onMouseDown={event => event.preventDefault()}
              onClick={() => setCategory(cat.id)}
            >
              {cat.label}
            </button>
          ))}
        </div>
        <div className={styles['chips']} data-matrix={category === 'matrix' || undefined}>
          {visibleSnippets.map(snippet => (
            <SnippetChip key={snippet.id} snippet={snippet} onInsert={insertSnippet} />
          ))}
        </div>
      </div>

      <div className={styles['footer']}>
        <span className={styles['hint']}>{display ? t('latex.hintDisplay') : t('latex.hintInline')}</span>
        <div className={styles['footerBtns']}>
          <button type="button" className={styles['cancelBtn']} onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className={styles['applyBtn']}
            onClick={() => onApply(latex, display)}
          >
            <Icon name="check" size="xs" />
            <span>{t('latex.apply')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
