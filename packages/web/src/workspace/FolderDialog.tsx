import { Icon } from '../ui/Icon.tsx'
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import styles from './FolderDialog.module.css'

interface Entry {
  name: string
  path: string
}

export interface BrowseResult {
  path: string
  parent: string | null
  entries: Entry[]
  truncated?: boolean
}

interface Props {
  browse(path?: string): Promise<BrowseResult>
  createFolder?(parent: string, name: string): Promise<{ path: string }>
  nativeUnavailable?: boolean
  onSelect(path: string): void
  onClose(): void
}

/** Picks a folder the server can see. Distinguishes path draft, highlighted child, and verified dir. */
export function FolderDialog({ browse, createFolder, nativeUnavailable = false, onSelect, onClose }: Props) {
  useLocale()
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const pathInputId = useId()
  const [current, setCurrent] = useState<BrowseResult | null>(null)
  const [draft, setDraft] = useState('')
  const [filterText, setFilterText] = useState('')
  const [creating, setCreating] = useState(false)
  const [newFolderName, setNewFolderName] = useState('')
  const [index, setIndex] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const loadSeq = useRef(0)
  const userEdited = useRef(false)
  const pathInput = useRef<HTMLInputElement>(null)
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([])

  useModalFocusRestore(true)

  const load = async (path?: string): Promise<void> => {
    const seq = ++loadSeq.current
    setLoading(true)
    setError(null)
    try {
      const result = await browse(path)
      if (seq !== loadSeq.current) return
      setCurrent(result)
      setDraft(result.path)
      setFilterText('')
      setIndex(0)
      optionRefs.current = []
      setLoading(false)
    } catch (caught) {
      if (seq !== loadSeq.current) return
      setLoading(false)
      setError(describeError(caught))
    }
  }

  useEffect(() => {
    const element = dialog.current
    if (element !== null && !element.open) element.showModal()
    void load()
    return () => {
      if (element !== null && element.open) element.close()
    }
    // The first listing is the home/drive root directory.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // The first listing fills the path field, which the user may already be in. Typing then replaces that path.
  const listed = current !== null
  useLayoutEffect(() => {
    if (listed && !userEdited.current && document.activeElement === pathInput.current) pathInput.current?.select()
  }, [listed])

  const rawEntries = current?.entries
  const entries = useMemo(() => {
    const needle = filterText.trim().toLowerCase()
    return (rawEntries ?? []).filter(entry => entry.name.toLowerCase().includes(needle))
  }, [rawEntries, filterText])
  const draftDirty = current !== null && draft.trim() !== current.path
  const verified = current !== null && current.path !== '' && !draftDirty && !loading && error === null
  const openIndex = (next: number): void => {
    const entry = entries[next]
    if (entry !== undefined) void load(entry.path)
  }

  const submitCreateFolder = async (): Promise<void> => {
    if (!createFolder || !current || current.path === '' || newFolderName.trim() === '') return
    setLoading(true)
    setError(null)
    try {
      const created = await createFolder(current.path, newFolderName.trim())
      setCreating(false)
      setNewFolderName('')
      await load(created.path)
    } catch (caught) {
      setLoading(false)
      setError(describeError(caught))
    }
  }

  const moveSelection = (nextIndex: number): void => {
    if (entries.length === 0) return
    const clamped = Math.max(0, Math.min(entries.length - 1, nextIndex))
    setIndex(clamped)
    optionRefs.current[clamped]?.focus()
  }

  return (
    <dialog
      ref={dialog}
      className={styles['dialog']}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onClick={event => {
        if (event.target === dialog.current) onClose()
      }}
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          {t('workspace.browse.title')}
        </h2>
        <button type="button" className={styles['close']} aria-label={t('common.close')} onClick={onClose}>
          <Icon name="close" size="md" />
        </button>
      </header>
      {nativeUnavailable && <p className={styles['hint']}>{t('workspace.browse.nativeUnavailable')}</p>}
      <form
        className={styles['pathRow']}
        onSubmit={event => {
          event.preventDefault()
          void load(draft)
        }}
      >
        <label className={styles['pathLabel']} htmlFor={pathInputId}>
          {t('workspace.browse.path')}
        </label>
        <div className={styles['pathControls']}>
          <input
            ref={pathInput}
            id={pathInputId}
            className={styles['pathInput']}
            value={draft}
            spellCheck={false}
            onChange={event => {
              userEdited.current = true
              loadSeq.current += 1
              setLoading(false)
              setError(null)
              setDraft(event.target.value)
            }}
          />
          <button type="submit" className={styles['button']} disabled={loading}>
            {t('workspace.browse.go')}
          </button>
        </div>
      </form>
      <div className={styles['tools']}>
        <button type="button" disabled={loading || current?.parent == null} onClick={() => current?.parent != null && void load(current.parent)}>
          {t('workspace.browse.up')}
        </button>
        <button type="button" disabled={loading} onClick={() => void load()}>
          {t('workspace.browse.home')}
        </button>
        {createFolder !== undefined && (
          <button
            type="button"
            disabled={loading || !current || current.path === ''}
            onClick={() => {
              setCreating(prev => !prev)
              setNewFolderName('')
            }}
          >
            {t('ws2.folder.newFolder')}
          </button>
        )}
        <input
          type="search"
          className={styles['pathInput']}
          style={{ flex: 1, minWidth: 120 }}
          placeholder={t('ws2.folder.filterPlaceholder')}
          aria-label={t('ws2.folder.filterLabel')}
          value={filterText}
          onChange={e => {
            setFilterText(e.target.value)
            setIndex(0)
          }}
        />
      </div>
      {creating && (
        <form
          className={styles['pathControls']}
          style={{ marginTop: 4 }}
          onSubmit={event => {
            event.preventDefault()
            void submitCreateFolder()
          }}
        >
          <input
            type="text"
            className={styles['pathInput']}
            placeholder={t('ws2.folder.newNamePlaceholder')}
            autoFocus
            value={newFolderName}
            onChange={e => setNewFolderName(e.target.value)}
          />
          <button type="submit" className={styles['button']} disabled={loading || newFolderName.trim() === ''}>
            {t('ws2.folder.createAndEnter')}
          </button>
          <button type="button" className={styles['button']} onClick={() => setCreating(false)}>
            {t('common.cancel')}
          </button>
        </form>
      )}
      {draftDirty && <p className={styles['hint']} role="status">{t('workspace.browse.draftDirty')}</p>}
      {verified && current !== null && (
        <p className={styles['verified']} data-testid="folder-verified-path">
          {t('workspace.browse.verifiedLabel', { path: current.path })}
        </p>
      )}
      {error !== null && <p className={styles['error']} role="alert">{error}</p>}
      <ul
        className={styles['list']}
        role="listbox"
        aria-label={t('workspace.browse.title')}
        tabIndex={entries.length === 0 ? 0 : -1}
        onKeyDown={event => {
          const target = event.target as HTMLElement
          if (target.tagName === 'INPUT') return
          if (event.key === 'ArrowDown') {
            event.preventDefault()
            moveSelection(index + 1)
          } else if (event.key === 'ArrowUp') {
            event.preventDefault()
            moveSelection(index - 1)
          } else if (event.key === 'Home') {
            event.preventDefault()
            moveSelection(0)
          } else if (event.key === 'End') {
            event.preventDefault()
            moveSelection(entries.length - 1)
          } else if (event.key === 'Enter' && target.dataset['role'] === 'folder-option') {
            event.preventDefault()
            openIndex(index)
          }
        }}
      >
        {entries.length === 0 && <li className={styles['empty']}>{t(loading ? 'workspace.browse.verifying' : 'workspace.browse.empty')}</li>}
        {entries.map((entry, position) => (
          <li key={entry.path} className={styles['entryRow']}>
            <button
              ref={el => {
                optionRefs.current[position] = el
              }}
              type="button"
              role="option"
              data-role="folder-option"
              tabIndex={position === index ? 0 : -1}
              aria-selected={position === index}
              className={styles['entry']}
              onFocus={() => setIndex(position)}
              onClick={() => setIndex(position)}
              onDoubleClick={() => void load(entry.path)}
            >
              {entry.name}
            </button>
            <button
              type="button"
              className={styles['enter']}
              disabled={loading}
              aria-label={t('workspace.browse.enterDir', { name: entry.name })}
              onClick={() => void load(entry.path)}
            >
              {t('workspace.browse.enter')}
            </button>
          </li>
        ))}
      </ul>
      {current?.truncated === true && <p className={styles['hint']}>{t('workspace.browse.truncated')}</p>}
      <footer className={styles['actions']}>
        <button type="button" onClick={onClose}>
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className={styles['primary']}
          disabled={loading || draft.trim() === ''}
          onClick={() => {
            if (verified && current !== null) {
              onSelect(current.path)
              return
            }
            if (draft.trim() === '') return
            const seq = ++loadSeq.current
            setLoading(true)
            setError(null)
            void browse(draft.trim())
              .then(result => {
                if (seq !== loadSeq.current) return
                setCurrent(result)
                setDraft(result.path)
                setLoading(false)
                onSelect(result.path)
              })
              .catch(caught => {
                if (seq !== loadSeq.current) return
                setLoading(false)
                setError(describeError(caught))
              })
          }}
        >
          {loading
            ? t('workspace.browse.verifying')
            : draftDirty
              ? t('workspace.browse.selectPath', { name: basename(draft.trim()) || draft.trim() })
              : current !== null && current.path !== ''
                ? t('workspace.browse.selectPath', { name: basename(current.path) || current.path })
                : t('workspace.browse.select')}
        </button>
      </footer>
    </dialog>
  )
}
