import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t, useLocale } from '../i18n/index.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import styles from './WorkspaceMenu.module.css'

export interface RecentFolder {
  path: string
  name: string
  lastOpened: number
  trusted: boolean
}

interface Props {
  recent: RecentFolder[]
  error?: string
  onOpen(path: string): void
  onForget(path: string): void
  onRevokeTrust(path: string): void
  onBrowse(): void
  onClose(): void
}

/** Recent folders plus the entry that opens the folder picker. Syncs DOM focus with arrow keys. */
export function WorkspaceMenu({ recent, error, onOpen, onForget, onRevokeTrust, onBrowse, onClose }: Props) {
  useLocale()
  const confirm = useConfirm()
  const [index, setIndex] = useState(0)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const anchorRef = useRef<HTMLSpanElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [coords, setCoords] = useState<{ left: number; top: number }>({ left: 8, top: 44 })

  useLayoutEffect(() => {
    const anchor = anchorRef.current?.parentElement
    if (!anchor) return
    const rect = anchor.getBoundingClientRect()
    const width = Math.min(340, Math.max(280, window.innerWidth - 16))
    const left = Math.max(8, Math.min(rect.left + 8, window.innerWidth - width - 8))
    const top = Math.max(8, Math.min(rect.top + 40, window.innerHeight - 160))
    setCoords({ left, top })
  }, [])

  useEffect(() => {
    itemRefs.current[0]?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (document.querySelector('dialog[open]') !== null) return
      if (event.key === 'Escape') onClose()
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (document.querySelector('dialog[open]') !== null) return
      const target = event.target as Node | null
      if (target !== null && menuRef.current?.contains(target)) return
      onClose()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [onClose])

  const maxIndex = recent.length
  const moveFocus = (next: number): void => {
    const clamped = Math.max(0, Math.min(maxIndex, next))
    setIndex(clamped)
    itemRefs.current[clamped]?.focus()
  }

  const handleRevokeTrust = async (folder: RecentFolder): Promise<void> => {
    const choice = await confirm({
      title: t('ws2.menu.revokeTrustTitle', { name: folder.name }),
      message: t('ws2.menu.revokeTrustMessage'),
      confirmLabel: t('ws2.menu.revokeTrustConfirm'),
      danger: true,
    })
    if (choice === 'confirm') onRevokeTrust(folder.path)
  }

  return (
    <>
      <span ref={anchorRef} style={{ display: 'none' }} aria-hidden="true" />
      {createPortal(
        <div
          ref={menuRef}
          className={styles['menu']}
          style={{ left: `${coords.left}px`, top: `${coords.top}px` }}
          role="menu"
          aria-label={t('workspace.switch')}
          onKeyDown={event => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              moveFocus(index + 1)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              moveFocus(index - 1)
            } else if (event.key === 'Home') {
              event.preventDefault()
              moveFocus(0)
            } else if (event.key === 'End') {
              event.preventDefault()
              moveFocus(maxIndex)
            }
          }}
        >
          <p className={styles['label']}>{t('workspace.recent')}</p>
          {error !== undefined && <p className={styles['error']}>{error}</p>}
          {recent.length === 0 && <p className={styles['empty']}>{t('workspace.recentEmpty')}</p>}
          <ul className={styles['list']}>
            {recent.map((folder, position) => (
              <li key={folder.path} className={styles['row']} data-active={position === index}>
                <button
                  ref={el => {
                    itemRefs.current[position] = el
                  }}
                  type="button"
                  className={styles['open']}
                  role="menuitem"
                  tabIndex={position === index ? 0 : -1}
                  onFocus={() => setIndex(position)}
                  onClick={() => onOpen(folder.path)}
                >
                  <span className={styles['name']}>{folder.name}</span>
                  <span className={styles['path']}>{folder.path}</span>
                </button>
                <div className={styles['metaActions']}>
                  {folder.trusted && (
                    <button
                      type="button"
                      className={styles['action']}
                      title={t('workspace.revokeTrustTitle')}
                      onClick={() => void handleRevokeTrust(folder)}
                    >
                      {t('workspace.revokeTrust')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles['forget']}
                    title={t('workspace.forgetTitle')}
                    onClick={() => onForget(folder.path)}
                  >
                    {t('workspace.forget')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          <button
            ref={el => {
              itemRefs.current[recent.length] = el
            }}
            type="button"
            className={styles['browse']}
            role="menuitem"
            tabIndex={index === recent.length ? 0 : -1}
            onFocus={() => setIndex(recent.length)}
            onClick={onBrowse}
          >
            {t('workspace.open')}
          </button>
        </div>,
        document.body,
      )}
    </>
  )
}
