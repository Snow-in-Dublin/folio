import { Icon } from '../ui/Icon.tsx'
import { useEffect, useId, useRef } from 'react'
import { getLocale, t } from '../i18n/index.ts'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import styles from './FolderDialog.module.css'

interface Props {
  path: string
  onTrust(): void
  onDecline(): void
}

/** Asks once whether a folder may run AI, clearly showing path and scope of impact. */
export function TrustDialog({ path, onTrust, onDecline }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  useModalFocusRestore(true)

  useEffect(() => {
    const element = dialog.current
    if (element !== null && !element.open) element.showModal()
    return () => {
      if (element !== null && element.open) element.close()
    }
  }, [])

  return (
    <dialog
      ref={dialog}
      className={styles['dialog']}
      aria-labelledby={titleId}
      onCancel={event => {
        event.preventDefault()
        onDecline()
      }}
    >
      <header className={styles['header']}>
        <h2 id={titleId} className={styles['title']}>
          {t('workspace.trust.title')}
        </h2>
        <button type="button" className={styles['close']} aria-label={t('common.close')} onClick={onDecline}>
          <Icon name="close" size="md" />
        </button>
      </header>
      <p className={styles['hint']}>{t('workspace.trust.body')}</p>
      <p className={styles['trustPathBox']} data-testid="trust-dialog-path">
        {t('workspace.trust.path')}{getLocale() === 'en-US' ? ': ' : '：'}{path}
      </p>
      <p className={styles['hint']}>{t('workspace.trust.impactTitle')}</p>
      <ul className={styles['impactList']}>
        <li>{t('workspace.trust.impactAi')}</li>
        <li>{t('workspace.trust.impactConfig')}</li>
        <li>{t('workspace.trust.impactScope')}</li>
      </ul>
      <footer className={styles['actions']}>
        <button type="button" onClick={onDecline}>
          {t('workspace.trust.decline')}
        </button>
        <button type="button" className={styles['primary']} onClick={onTrust}>
          {t('workspace.trust.accept')}
        </button>
      </footer>
    </dialog>
  )
}
