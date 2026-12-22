import { useEffect, useState } from 'react'
import { t } from '../i18n/index.ts'
import { SettingsNav, SettingsNavHostContext } from './SettingsNav.tsx'
import { Icon } from '../ui/Icon.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import { SettingsView } from './SettingsView.tsx'
import styles from './SettingsModal.module.css'

export function SettingsModal({ open, onClose }: { open: boolean; onClose(): void }) {
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 760 : false))

  useModalFocusRestore(open)

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 760px)')
    const sync = () => setNarrow(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('dialog[open]') !== null) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, open])

  if (!open) return null

  return (
    <div
      className={styles['backdrop']}
      role="dialog"
      aria-modal="true"
      aria-label={t('settings.title')}
      data-testid="settings-modal"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <SettingsNavHostContext.Provider value={true}>
        <div className={styles['dialog']}>
          <div className={styles['closeBtn']}>
            <IconButton label={t('common.close')} icon={<Icon name="close" size="sm" />} onClick={onClose} />
          </div>
          <aside className={styles['sidebar']}>
            <SettingsNav layout={narrow ? 'bar' : 'side'} />
          </aside>
          <div className={styles['content']}>
            <SettingsView />
          </div>
        </div>
      </SettingsNavHostContext.Provider>
    </div>
  )
}
