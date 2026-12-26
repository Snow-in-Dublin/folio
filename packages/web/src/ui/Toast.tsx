import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Icon } from './Icon.tsx'
import type { IconName } from './Icon.tsx'
import { t } from '../i18n/index.ts'
import styles from './Toast.module.css'

export type ToastTone = 'info' | 'success' | 'warning' | 'error'

export interface ToastAction {
  label: string
  run(): void
}

export interface ToastOptions {
  key?: string
  secondary?: ToastAction
  action?: ToastAction
}

export interface ToastApi {
  (text: string, tone?: ToastTone, options?: ToastOptions): void
  dismiss?: (keyPrefix: string) => void
}

interface ToastItem {
  id: number
  key?: string
  text: string
  tone: ToastTone
  secondary?: ToastAction
  action?: ToastAction
}

const MAX_TOASTS = 4
const DURATION_MS: Record<ToastTone, number> = { info: 4000, success: 3000, warning: 6000, error: 8000 }

const ToastContext = createContext<ToastApi | null>(null)

export function useToast(): ToastApi {
  const api = useContext(ToastContext)
  if (api === null) throw new Error('useToast needs a ToastProvider')
  return api
}

const ICONS: Record<ToastTone, IconName> = { info: 'info', success: 'check-circle', warning: 'warn', error: 'error' }

interface TimerEntry {
  timer: ReturnType<typeof setTimeout> | null
  remaining: number
  startedAt: number
}

/** Toasts appear bottom-right so they never cover top controls and are announced politely to screen readers. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const nextId = useRef(0)
  const timers = useRef(new Map<number, TimerEntry>())

  const dismiss = useCallback((id: number) => {
    const entry = timers.current.get(id)
    if (entry?.timer !== null && entry?.timer !== undefined) {
      clearTimeout(entry.timer)
    }
    timers.current.delete(id)
    setToasts(list => list.filter(item => item.id !== id))
  }, [])

  const scheduleTimer = useCallback((id: number, delayMs: number) => {
    const timer = setTimeout(() => dismiss(id), Math.max(250, delayMs))
    timers.current.set(id, { timer, remaining: delayMs, startedAt: Date.now() })
  }, [dismiss])

  const pauseTimer = useCallback((id: number) => {
    const entry = timers.current.get(id)
    if (!entry || entry.timer === null) return
    clearTimeout(entry.timer)
    const elapsed = Date.now() - entry.startedAt
    entry.remaining = Math.max(800, entry.remaining - elapsed)
    entry.timer = null
  }, [])

  const resumeTimer = useCallback((id: number) => {
    const entry = timers.current.get(id)
    if (!entry || entry.timer !== null) return
    scheduleTimer(id, entry.remaining)
  }, [scheduleTimer])

  const push = useCallback<ToastApi>(
    (text, tone = 'info', options) => {
      const id = ++nextId.current
      const key = options?.key
      const entry: ToastItem = { id, text, tone, secondary: options?.secondary, ...(key === undefined ? {} : { key }), ...(options?.action === undefined ? {} : { action: options.action }) }
      setToasts(list => {
        const filtered = key === undefined ? list : list.filter(item => item.key !== key)
        return [...filtered, entry].slice(-MAX_TOASTS)
      })
      const baseDuration = DURATION_MS[tone]
      const duration = options?.action !== undefined || options?.secondary !== undefined ? Math.max(baseDuration, 6000) : baseDuration
      scheduleTimer(id, duration)
    },
    [scheduleTimer],
  )
  const dismissByKeyPrefix = useCallback((keyPrefix: string) => {
    setToasts(list => {
      const next: ToastItem[] = []
      for (const item of list) {
        if (item.key !== undefined && item.key.startsWith(keyPrefix)) {
          const entry = timers.current.get(item.id)
          if (entry?.timer !== null && entry?.timer !== undefined) clearTimeout(entry.timer)
          timers.current.delete(item.id)
          continue
        }
        next.push(item)
      }
      return next.length === list.length ? list : next
    })
  }, [])

  const api = useMemo<ToastApi>(() => {
    const fn: ToastApi = (text, tone, options) => push(text, tone, options)
    fn.dismiss = dismissByKeyPrefix
    return fn
  }, [dismissByKeyPrefix, push])

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div className={styles['region']} role="status" aria-live="polite" aria-relevant="additions">
        {toasts.map(item => {
          const iconName = ICONS[item.tone]
          return (
            <div
              key={item.id}
              className={styles['toast']}
              data-tone={item.tone}
              onMouseEnter={() => pauseTimer(item.id)}
              onMouseLeave={() => resumeTimer(item.id)}
              onFocusCapture={() => pauseTimer(item.id)}
              onBlurCapture={e => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) resumeTimer(item.id)
              }}
            >
              <Icon name={iconName} size="sm" className={styles['icon']} />
              <span className={styles['text']}>{item.text}</span>
              {[item.action, item.secondary].map(action => action && (
                <button
                  type="button"
                  key={action.label}
                  className={styles['action']}
                  onClick={() => {
                    action.run()
                    dismiss(item.id)
                  }}
                >
                  {action.label}
                </button>
              ))}
              <button type="button" className={styles['close']} aria-label={t('common.close')} onClick={() => dismiss(item.id)}>
                <Icon name="close" size="xs" />
              </button>
            </div>
          )
        })}
      </div>
    </ToastContext.Provider>
  )
}
