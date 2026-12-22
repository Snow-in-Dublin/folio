import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MAX_COMPANION_DOCS } from '@folio/protocol'
import type { NoteBindingView, NoteSearchRow } from '@folio/protocol'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { checkEntryName, fileKind, withDefaultExtension } from '../lib/files.ts'
import { Button } from '../ui/Button.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import styles from './NotesModal.module.css'

export interface NoteTargetPickerProps {
  materialId: string
  materialTitle: string
  defaultNewName: string
  onBound(binding: NoteBindingView, selectedPath?: string): void
  onClose(): void
}

/**
 * Full-workspace note target picker & 1–5 companion reference manager (N1 / T02).
 * Shows path disambiguation for same-name notes, bound marker, and safe new-note creation.
 */
export function NoteTargetPicker({
  materialId,
  materialTitle,
  defaultNewName,
  onBound,
  onClose,
}: NoteTargetPickerProps) {
  const { client, workspaceStamp, openFile, toast } = useApp()
  useLocale()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  const [tab, setTab] = useState<'target' | 'companions'>('target')
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<NoteSearchRow[]>([])
  const [total, setTotal] = useState(0)
  const [truncated, setTruncated] = useState(false)
  const searchSeqRef = useRef(0)
  const [binding, setBinding] = useState<NoteBindingView | null>(null)
  const [newName, setNewName] = useState(defaultNewName)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useModalFocusRestore(true)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const reload = useCallback(async (q: string, offset = 0, append = false) => {
    const seq = ++searchSeqRef.current
    try {
      const [searchRes, bindRes] = await Promise.all([
        client.request('notes/search', { q: q.trim() || undefined, limit: 80, offset }),
        append ? Promise.resolve(null) : client.request('notes/bindings/get', { materialId }),
      ])
      if (seq !== searchSeqRef.current) return
      setRows(prev => {
        if (!append) return searchRes.rows
        const seen = new Set(prev.map(r => r.docId))
        return [...prev, ...searchRes.rows.filter(r => !seen.has(r.docId))]
      })
      setTotal(searchRes.total)
      setTruncated(searchRes.truncated || offset + searchRes.rows.length < searchRes.total)
      if (bindRes !== null) setBinding(bindRes)
      setError(null)
    } catch (cause) {
      if (seq === searchSeqRef.current) setError(describeError(cause))
    }
  }, [client, materialId])

  useEffect(() => {
    const timer = setTimeout(() => void reload(query), query === '' ? 0 : 120)
    return () => clearTimeout(timer)
  }, [query, reload])

  const setDefaultTarget = async (path: string | null) => {
    if (workspaceStamp === null || busy) return
    setBusy(true)
    setError(null)
    try {
      const next = await client.request('notes/bindings/set', {
        ...workspaceStamp,
        materialId,
        defaultNotePath: path,
        expectedVersion: binding?.version,
      })
      setBinding(next)
      onBound(next, path ?? undefined)
      toast(path === null ? t('notes2.picker.unboundToast') : t('notes2.picker.boundToast', { path }), 'success')
      if (path !== null) onClose()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const createAndBind = async () => {
    if (workspaceStamp === null || busy) return
    const trimmed = newName.trim()
    if (!trimmed) {
      setError(t('notes2.picker.emptyName'))
      return
    }
    const normalized = trimmed.replaceAll('\\', '/')
    const slash = normalized.lastIndexOf('/')
    const dirPart = slash >= 0 ? normalized.slice(0, slash + 1) : ''
    const rawBase = slash >= 0 ? normalized.slice(slash + 1) : normalized
    const base = withDefaultExtension(rawBase)
    const rel = `${dirPart}${base}`
    if (checkEntryName(base, []) || fileKind(rel) !== 'markdown') {
      setError(t('notes2.picker.invalidName'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await client.request('fs/create', { ...workspaceStamp, path: rel, content: `# ${materialTitle}\n\n`, createDirs: true })
      openFile(rel)
      const next = await client.request('notes/bindings/set', {
        ...workspaceStamp,
        materialId,
        defaultNotePath: rel,
        expectedVersion: binding?.version,
      })
      setBinding(next)
      onBound(next, rel)
      toast(t('notes2.picker.createdToast', { path: rel }), 'success')
      onClose()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const toggleCompanion = async (docPath: string) => {
    if (workspaceStamp === null || binding === null || busy) return
    const currentPaths = binding.companions.map(c => c.path)
    const exists = currentPaths.includes(docPath)
    if (!exists && currentPaths.length >= MAX_COMPANION_DOCS) {
      setError(t('notes2.picker.maxCompanions', { max: MAX_COMPANION_DOCS }))
      return
    }
    const nextPaths = exists ? currentPaths.filter(p => p !== docPath) : [...currentPaths, docPath]
    setBusy(true)
    setError(null)
    try {
      const next = await client.request('notes/bindings/set', {
        ...workspaceStamp,
        materialId,
        companionPaths: nextPaths,
        expectedVersion: binding.version,
      })
      setBinding(next)
      onBound(next)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const clearCompanions = async () => {
    if (workspaceStamp === null || binding === null || busy) return
    setBusy(true)
    setError(null)
    try {
      const next = await client.request('notes/bindings/set', {
        ...workspaceStamp,
        materialId,
        companionPaths: [],
        expectedVersion: binding.version,
      })
      setBinding(next)
      onBound(next)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['dialog']}
      aria-labelledby={titleId}
      data-testid="note-target-picker"
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          <Icon name="library" size="sm" /> {t('notes2.picker.title', { title: materialTitle })}
        </h2>
        <button type="button" className={styles['close']} aria-label={t('notes2.common.close')} disabled={busy} onClick={() => { if (!busy) onClose() }}>
          <Icon name="close" size="md" />
        </button>
      </header>

      <div className={styles['tabs']} role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'target'}
          className={tab === 'target' ? styles['tabActive'] : styles['tab']}
          onClick={() => setTab('target')}
        >
          {t('notes2.picker.tabTarget')}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'companions'}
          className={tab === 'companions' ? styles['tabActive'] : styles['tab']}
          onClick={() => setTab('companions')}
        >
          {t('notes2.picker.tabCompanions', { count: binding?.companions.length ?? 0, max: MAX_COMPANION_DOCS })}
        </button>
      </div>

      <div className={styles['searchRow']}>
        <Icon name="search" size="sm" />
        <input
          type="search"
          className={styles['input']}
          value={query}
          placeholder={t('notes2.picker.searchPlaceholder')}
          aria-label={t('notes2.picker.searchAria')}
          data-testid="note-picker-search"
          onChange={event => setQuery(event.target.value)}
        />
      </div>

      {error !== null && (
        <p className={styles['error']} role="alert" data-testid="note-picker-error">
          {error}
        </p>
      )}

      {tab === 'target' ? (
        <>
          {binding?.defaultNotePath !== null && binding?.defaultNotePath !== undefined && (
            <div className={styles['currentBox']}>
              <span>
                {t('notes2.picker.currentDefault')}<strong>{binding.defaultNotePath}</strong>
                {binding.defaultNoteStatus !== 'ok' && t('notes2.picker.statusParen', { status: binding.defaultNoteStatus })}
              </span>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void setDefaultTarget(null)}>
                {t('notes2.picker.unbind')}
              </Button>
            </div>
          )}

          <div className={styles['list']} data-testid="note-picker-list">
            {rows.map(row => {
              const isBound = binding?.defaultNotePath === row.path
              return (
                <button
                  key={row.docId}
                  type="button"
                  className={styles['listItem']}
                  data-selected={isBound || undefined}
                  disabled={busy}
                  onClick={() => void setDefaultTarget(row.path)}
                >
                  <span className={styles['itemText']}>
                    <b>{row.title}</b>
                    <small>{row.path}</small>
                  </span>
                  {isBound && <Icon name="check" size="sm" className={styles['accent']} aria-label={t('notes2.picker.currentBoundAria')} />}
                </button>
              )
            })}
            {rows.length === 0 && <p className={styles['empty']}>{t('notes2.picker.emptyNotes')}</p>}
            {truncated && rows.length < total && (
              <Button size="sm" variant="ghost" onClick={() => void reload(query, rows.length, true)}>
                {t('notes2.picker.loadMore', { loaded: rows.length, total })}
              </Button>
            )}
          </div>

          <form
            className={styles['createRow']}
            onSubmit={event => {
              event.preventDefault()
              void createAndBind()
            }}
          >
            <input
              type="text"
              className={styles['input']}
              value={newName}
              placeholder={t('notes2.picker.newPathPlaceholder')}
              aria-label={t('notes2.picker.newPathAria')}
              onChange={event => setNewName(event.target.value)}
            />
            <Button type="submit" size="sm" variant="primary" busy={busy} icon={<Icon name="plus" size="xs" />}>
              {t('notes2.picker.createAndBind')}
            </Button>
          </form>
        </>
      ) : (
        <>
          <div className={styles['currentBox']}>
            <span className={styles['hint']}>
              {t('notes2.picker.companionsHint', { max: MAX_COMPANION_DOCS })}
            </span>
            {(binding?.companions.length ?? 0) > 0 && (
              <Button size="sm" variant="ghost" disabled={busy} icon={<Icon name="trash" size="xs" />} onClick={() => void clearCompanions()}>
                {t('notes2.common.clear')}
              </Button>
            )}
          </div>
          <div className={styles['list']}>
            {rows.map(row => {
              const checked = binding?.companions.some(c => c.path === row.path) === true
              return (
                <button
                  key={row.docId}
                  type="button"
                  className={styles['listItem']}
                  data-selected={checked || undefined}
                  disabled={busy}
                  onClick={() => void toggleCompanion(row.path)}
                >
                  <span className={styles['itemText']}>
                    <b>{row.title}</b>
                    <small>{row.path}</small>
                  </span>
                  {checked ? <Icon name="check" size="sm" className={styles['accent']} aria-label={t('notes2.picker.boundAria')} /> : <Icon name="link" size="xs" />}
                </button>
              )
            })}
          </div>
        </>
      )}

      <DialogFooter>
        <Button variant="secondary" disabled={busy} onClick={() => { if (!busy) onClose() }}>
          {t('notes2.common.close')}
        </Button>
      </DialogFooter>
    </dialog>,
    document.body,
  )
}
