import { useEffect, useId, useRef, useState } from 'react'
import { t } from '../i18n/index.ts'
import { checkEntryName, fileKind, withDefaultExtension } from '../lib/files.ts'
import { Button } from '../ui/Button.tsx'
import { Icon } from '../ui/Icon.tsx'
import type { NoteInsert } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './NewNoteInlinePanel.module.css'

export function NewNoteInlinePanel({
  insert,
  defaultName,
  onSubmit,
  onClose,
}: {
  insert: NoteInsert
  defaultName: string
  onSubmit(name: string): Promise<boolean>
  onClose(): void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  /** Had focus when the panel appeared and gets it back afterwards. */
  const [trigger] = useState(() => document.activeElement)
  const titleId = useId()
  const [name, setName] = useState(defaultName)
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.focus()
    const dot = el.value.lastIndexOf('.')
    if (dot > 0) el.setSelectionRange(0, dot)
    else el.select()
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected) requestAnimationFrame(() => trigger.focus())
    }
  }, [trigger])

  const submit = async () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setError(t('player2.newNoteEmptyName'))
      return
    }
    const target = withDefaultExtension(trimmed)
    if (checkEntryName(target, []) || fileKind(target) !== 'markdown') {
      setError(t('player2.newNoteInvalidName'))
      return
    }
    setSubmitting(true)
    setError(null)
    const ok = await onSubmit(target)
    setSubmitting(false)
    if (ok) onClose()
  }

  return (
    <section
      className={styles['quickCreate']}
      role="region"
      aria-labelledby={titleId}
      data-testid="new-note-panel"
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape' && !submitting) {
          event.preventDefault()
          onClose()
        }
      }}
    >
      <div className={styles['quickCreateHead']}>
        <strong id={titleId} className={styles['quickCreateTitle']}>
          {insert.excerpt === undefined ? t('player2.newNoteTitleTime') : t('player2.newNoteTitleExcerpt')}
        </strong>
        <button type="button" className={shared['modalClose']} aria-label={t('common.cancel')} disabled={submitting} onClick={onClose}>
          <Icon name="close" size="sm" />
        </button>
      </div>
      {insert.excerpt !== undefined && <blockquote className={styles['quickCreateQuote']}>{insert.excerpt}</blockquote>}
      <form
        className={styles['quickCreateForm']}
        onSubmit={event => {
          event.preventDefault()
          void submit()
        }}
      >
        <input
          ref={inputRef}
          type="text"
          aria-label={t('player.createNoteName')}
          className={styles['quickCreateInput']}
          value={name}
          disabled={submitting}
          onChange={event => {
            setName(event.target.value)
            setError(null)
          }}
        />
        <Button size="sm" variant="secondary" disabled={submitting} onClick={onClose}>
          {t('common.cancel')}
        </Button>
        <Button size="sm" type="submit" variant="primary" busy={submitting}>
          {insert.excerpt === undefined ? t('player2.newNoteSubmitTime') : t('player2.newNoteSubmitExcerpt')}
        </Button>
      </form>
      {error !== null && (
        <p className={shared['modalError']} role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
