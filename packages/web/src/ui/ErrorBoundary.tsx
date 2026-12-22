import { Component } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { removeKey } from '../lib/storage.ts'
import { TABS_KEY } from '../state/layout.ts'
import { t } from '../i18n/index.ts'

interface Props {
  children: ReactNode
}

interface State {
  failed: boolean
}

/**
 * Last resort for a render crash (a restored tab can throw on every reload).
 * Drops the persisted tabs so the next load starts empty instead of crashing again.
 */
export class ErrorBoundary extends Component<Props, State> {
  override state: State = { failed: false }

  static getDerivedStateFromError(): State {
    return { failed: true }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('ui crashed', error, info.componentStack)
    removeKey(TABS_KEY)
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children
    return (
      <div role="alert" style={{ display: 'grid', placeItems: 'center', height: '100%', gap: 12 }}>
        <p>{t('shell.error')}</p>
        <button type="button" onClick={() => window.location.reload()}>
          {t('shell.error')}
        </button>
      </div>
    )
  }
}
