import { Icon } from './Icon.tsx'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { t } from '../i18n/index.ts'
import { Button } from './Button.tsx'
import { DialogFooter } from './DialogFooter.tsx'
import { useModalFocusRestore } from './useModalFocus.ts'
import styles from './Confirm.module.css'

export type ConfirmResult = 'confirm' | 'secondary' | 'cancel'

export interface ConfirmOptions {
  title: string
  message: string
  confirmLabel: string
  /** Optional custom label for the cancel button (defaults to common.cancel). */
  cancelLabel?: string
  /** A third choice between confirm and cancel, e.g. "不保存". */
  secondaryLabel?: string
  /** Styles the confirm button as destructive and focuses "取消" first. */
  danger?: boolean
}

export type ConfirmApi = (options: ConfirmOptions) => Promise<ConfirmResult>

interface Pending extends ConfirmOptions {
  resolve(result: ConfirmResult): void
}

const ConfirmContext = createContext<ConfirmApi | null>(null)

export function useConfirm(): ConfirmApi {
  const api = useContext(ConfirmContext)
  if (api === null) throw new Error('useConfirm needs a ConfirmProvider')
  return api
}

/** Modal confirmation on a native `<dialog>`: focus is trapped, Esc cancels, the page behind is inert. */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<Pending | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const queue = useRef<Pending[]>([])

  useModalFocusRestore(pending !== null)

  const confirm = useCallback<ConfirmApi>(
    options =>
      new Promise<ConfirmResult>(resolve => {
        const entry: Pending = { ...options, resolve }
        setPending(current => {
          if (current !== null) {
            queue.current.push(entry)
            return current
          }
          return entry
        })
      }),
    [],
  )
  const api = useMemo<ConfirmApi>(() => confirm, [confirm])

  const finish = (result: ConfirmResult): void => {
    pending?.resolve(result)
    setPending(queue.current.shift() ?? null)
  }

  useEffect(() => {
    const element = dialog.current
    if (element === null || pending === null) return
    if (!element.open) element.showModal()
    const preferred = element.querySelector<HTMLElement>(pending.danger === true ? '[data-role="cancel"]' : '[data-role="confirm"]')
    preferred?.focus()
  }, [pending])

  return (
    <ConfirmContext.Provider value={api}>
      {children}
      {pending !== null && (
        <dialog
          ref={dialog}
          className={styles['dialog']}
          aria-label={pending.title}
          aria-labelledby="confirm-title"
          aria-describedby="confirm-message"
          onCancel={event => {
            event.preventDefault()
            finish('cancel')
          }}
        >
          <header className={styles['header']}>
            <h2 id="confirm-title" className={styles['title']}>
              {pending.title}
            </h2>
            <button
              type="button"
              className={styles['close']}
              aria-label={t('common.close')}
              onClick={() => finish('cancel')}
            >
              <Icon name="close" size="md" />
            </button>
          </header>
          <p id="confirm-message" className={styles['message']}>
            {pending.message}
          </p>
          <DialogFooter className={styles['footer']}>
            <Button data-role="cancel" variant="secondary" onClick={() => finish('cancel')}>
              {pending.cancelLabel ?? t('common.cancel')}
            </Button>
            {pending.secondaryLabel !== undefined && (
              <Button data-role="secondary" variant="secondary" onClick={() => finish('secondary')}>
                {pending.secondaryLabel}
              </Button>
            )}
            <Button
              data-role="confirm"
              variant={pending.danger === true ? 'danger' : 'primary'}
              onClick={() => finish('confirm')}
            >
              {pending.confirmLabel}
            </Button>
          </DialogFooter>
        </dialog>
      )}
    </ConfirmContext.Provider>
  )
}
