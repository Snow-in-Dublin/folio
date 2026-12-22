import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useApp } from '../app/AppContext.tsx'
import type { GatewayResult } from '../gateway/types.ts'
import { getLocale, t, useLocale } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import styles from '../notes/NotesModal.module.css'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { Icon } from '../ui/Icon.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'

type TrashRow = GatewayResult<'fs/trash/list'>['entries'][number]

export function formatDeletedAt(ts: number): string {
  if (!ts) return ''
  try {
    return new Date(ts).toLocaleString(getLocale(), { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
  } catch {
    return ''
  }
}

export function TrashModal({ onClose, onRestored }: { onClose(): void; onRestored(): void }) {
  useLocale()
  const { client, workspaceStamp, toast } = useApp()
  const confirm = useConfirm()
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [entries, setEntries] = useState<TrashRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useModalFocusRestore(true)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await client.request('fs/trash/list', {})
      setEntries(res.entries)
      setError(null)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setLoading(false)
    }
  }, [client])

  useEffect(() => {
    void load()
  }, [load])

  const restore = async (entry: TrashRow) => {
    if (workspaceStamp === null || busyId !== null) return
    setBusyId(entry.id)
    try {
      const res = await client.request('fs/trash/restore', { ...workspaceStamp, id: entry.id })
      toast(t('ws2.trash.restored', { path: res.path }), 'success')
      onRestored()
      await load()
    } catch (cause) {
      toast(describeError(cause), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const removeOne = async (entry: TrashRow) => {
    if (workspaceStamp === null || busyId !== null) return
    const choice = await confirm({
      title: t('ws2.trash.deleteOneTitle', { path: entry.originalPath }),
      message: t('ws2.trash.deleteOneMessage'),
      confirmLabel: t('ws2.trash.deleteForever'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setBusyId(entry.id)
    try {
      await client.request('fs/trash/empty', { ...workspaceStamp, id: entry.id })
      toast(t('ws2.trash.deletedOne', { path: entry.originalPath }), 'info')
      await load()
    } catch (cause) {
      toast(describeError(cause), 'error')
    } finally {
      setBusyId(null)
    }
  }

  const emptyAll = async () => {
    if (workspaceStamp === null || busyId !== null || entries.length === 0) return
    const choice = await confirm({
      title: t('ws2.trash.emptyAllTitle'),
      message: t('ws2.trash.emptyAllMessage', { count: entries.length }),
      confirmLabel: t('ws2.trash.emptyAll'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setBusyId('*')
    try {
      await client.request('fs/trash/empty', { ...workspaceStamp })
      toast(t('ws2.trash.emptied'), 'info')
      await load()
    } catch (cause) {
      toast(describeError(cause), 'error')
    } finally {
      setBusyId(null)
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['dialog']}
      aria-labelledby={titleId}
      data-testid="trash-modal"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
      onClick={event => {
        if (event.target === dialogRef.current) onClose()
      }}
    >
      <div className={styles['head']}>
        <h2 id={titleId} className={styles['title']}>
          <Icon name="trash" size="sm" />
          <span>{t('ws2.trash.title')}</span>
        </h2>
        <Button size="sm" variant="ghost" onClick={onClose} aria-label={t('common.close')}>
          <Icon name="close" size="xs" />
        </Button>
      </div>
      <div className={styles['body']}>
        {error !== null && <p className={styles['error']} role="alert">{error}</p>}
        {loading && <p className={styles['empty']}>{t('ws2.trash.loading')}</p>}
        {!loading && entries.length === 0 && <p className={styles['empty']}>{t('ws2.trash.empty')}</p>}
        {!loading && entries.length > 0 && (
          <div className={styles['list']}>
            {entries.map(entry => (
              <div key={entry.id} className={styles['row']}>
                <Icon name={entry.type === 'directory' ? 'folder-open' : 'file-note'} size="xs" />
                <div className={styles['rowMain']}>
                  <span className={styles['rowTitle']}>{entry.originalPath}</span>
                  <span className={styles['rowMeta']}>
                    {t('ws2.trash.meta', {
                      kind: t(entry.type === 'directory' ? 'ws2.trash.kindDir' : 'ws2.trash.kindFile'),
                      time: formatDeletedAt(entry.deletedAt),
                    })}
                  </span>
                </div>
                <div className={styles['rowActions']}>
                  <Button size="sm" variant="secondary" busy={busyId === entry.id} disabled={busyId !== null} onClick={() => void restore(entry)}>
                    {t('ws2.trash.restore')}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busyId !== null} onClick={() => void removeOne(entry)}>
                    {t('ws2.trash.deleteForever')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <DialogFooter>
        {entries.length > 0 && (
          <Button size="sm" variant="danger" busy={busyId === '*'} disabled={busyId !== null} onClick={() => void emptyAll()}>
            {t('ws2.trash.emptyAll')}
          </Button>
        )}
        <Button size="sm" variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </DialogFooter>
    </dialog>,
    document.body,
  )
}
