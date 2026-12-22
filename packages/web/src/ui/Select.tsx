import { Icon } from './Icon.tsx'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../i18n/index.ts'
import { cx } from './cx.ts'
import styles from './Select.module.css'

export interface SelectOptionItem {
  value: string
  label: string
  description?: string
  disabled?: boolean
  group?: string
  title?: string
}

export interface SelectProps {
  value: string
  options: readonly SelectOptionItem[]
  onChange(value: string): void
  variant?: 'field' | 'compact'
  id?: string
  ariaLabel?: string
  ariaLabelledBy?: string
  placeholder?: string
  disabled?: boolean
  loading?: boolean
  emptyText?: string
  loadingText?: string
  prefix?: ReactNode
  triggerLabel?: string
  menuMinWidth?: number
  align?: 'start' | 'end'
  className?: string
  triggerClassName?: string
  style?: CSSProperties
  testId?: string
  title?: string
}

const GAP = 4
const EDGE = 8
const MAX_MENU_HEIGHT = 280

function findNextEnabled(options: readonly SelectOptionItem[], start: number, step: 1 | -1): number {
  const len = options.length
  if (len === 0) return -1
  let index = start
  for (let i = 0; i < len; i += 1) {
    index = (index + step + len) % len
    if (!options[index]?.disabled) return index
  }
  return -1
}

/**
 * Shared accessible dropdown selector (`field` for forms, `compact` for toolbars & composer).
 * Renders its listbox into the enclosing top-layer `<dialog>` or `document.body` so it never clips.
 */
export function Select({
  value,
  options,
  onChange,
  variant = 'field',
  id,
  ariaLabel,
  ariaLabelledBy,
  placeholder = t('ui.selectPlaceholder'),
  disabled = false,
  loading = false,
  emptyText = t('ui.selectEmpty'),
  loadingText = t('ui.selectLoading'),
  prefix,
  triggerLabel,
  menuMinWidth,
  align = 'start',
  className,
  triggerClassName,
  style,
  testId,
  title,
}: SelectProps) {
  const listId = useId()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(-1)
  const [menuStyle, setMenuStyle] = useState<CSSProperties>({})
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null)

  const selectedIndex = useMemo(() => options.findIndex(opt => opt.value === value), [options, value])
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined

  const openMenu = useCallback(
    (prefer?: 'first' | 'last') => {
      if (disabled) return
      const target = triggerRef.current?.closest('dialog') ?? document.body
      setPortalTarget(target)
      let nextActive = -1
      if (prefer === 'first') nextActive = findNextEnabled(options, -1, 1)
      else if (prefer === 'last') nextActive = findNextEnabled(options, 0, -1)
      else if (selectedIndex >= 0 && !options[selectedIndex]?.disabled) nextActive = selectedIndex
      else nextActive = findNextEnabled(options, -1, 1)
      setActiveIndex(nextActive)
      setOpen(true)
    },
    [disabled, options, selectedIndex],
  )

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false)
    if (returnFocus) triggerRef.current?.focus()
  }, [])

  const selectIndex = useCallback(
    (index: number) => {
      const item = options[index]
      if (!item || item.disabled) return
      closeMenu(true)
      if (item.value !== value) onChange(item.value)
    },
    [closeMenu, onChange, options, value],
  )

  useLayoutEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    if (!trigger) return
    const place = () => {
      const rect = trigger.getBoundingClientRect()
      const vw = window.innerWidth
      const vh = window.innerHeight
      const below = vh - rect.bottom - EDGE - GAP
      const above = rect.top - EDGE - GAP
      const minW = Math.max(rect.width, menuMinWidth ?? (variant === 'compact' ? 180 : 200))
      const maxW = Math.max(140, vw - EDGE * 2)
      const width = Math.min(maxW, minW)
      const openUp = below < 160 && above > below
      const maxHeight = Math.max(88, Math.min(MAX_MENU_HEIGHT, openUp ? above : below))
      let left = align === 'end' ? rect.right - width : rect.left
      left = Math.max(EDGE, Math.min(left, vw - width - EDGE))
      setMenuStyle(
        openUp
          ? { position: 'fixed', left, bottom: vh - rect.top + GAP, width: undefined, minWidth: Math.min(maxW, Math.max(rect.width, menuMinWidth ?? 160)), maxWidth: maxW, maxHeight }
          : { position: 'fixed', left, top: rect.bottom + GAP, width: undefined, minWidth: Math.min(maxW, Math.max(rect.width, menuMinWidth ?? 160)), maxWidth: maxW, maxHeight },
      )
      // Re-clamp after natural menu width renders (allows menu wider than trigger without overflowing right edge).
      const menu = menuRef.current
      if (menu) {
        const mRect = menu.getBoundingClientRect()
        const naturalW = Math.min(maxW, mRect.width)
        const clampedLeft = Math.max(EDGE, Math.min(align === 'end' ? rect.right - naturalW : rect.left, vw - naturalW - EDGE))
        if (Math.abs(clampedLeft - left) > 1) {
          setMenuStyle(prev => ({ ...prev, left: clampedLeft }))
        }
      }
    }
    place()
    const raf = window.requestAnimationFrame(place)
    const onResize = () => place()
    const onScroll = (event: Event) => {
      if (menuRef.current?.contains(event.target as Node)) return
      place()
    }
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.cancelAnimationFrame(raf)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [align, menuMinWidth, open, options.length, variant])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return
      closeMenu(false)
    }
    const onBlur = () => closeMenu(false)
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [closeMenu, open])

  useEffect(() => {
    if (!open || activeIndex < 0) return
    const el = menuRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, open])

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  const onTriggerKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        openMenu(event.key === 'ArrowDown' ? undefined : undefined)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        openMenu('last')
      }
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      closeMenu(true)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      setActiveIndex(cur => findNextEnabled(options, cur, 1))
    } else if (event.key === 'ArrowUp') {
      event.preventDefault()
      setActiveIndex(cur => findNextEnabled(options, cur < 0 ? 0 : cur, -1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      setActiveIndex(findNextEnabled(options, -1, 1))
    } else if (event.key === 'End') {
      event.preventDefault()
      setActiveIndex(findNextEnabled(options, 0, -1))
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (activeIndex >= 0) selectIndex(activeIndex)
      else closeMenu(true)
    } else if (event.key === 'Tab') {
      closeMenu(false)
    }
  }

  const displayText = triggerLabel ?? selected?.label
  const activeOptionId = open && activeIndex >= 0 ? `${listId}-opt-${activeIndex}` : undefined

  const renderRows = () => {
    if (loading) {
      return (
        <div className={styles['stateRow']} role="status">
          <Icon name="loader" size="xs" className="wb-spin" />
          <span>{loadingText}</span>
        </div>
      )
    }
    if (options.length === 0) {
      return <div className={styles['stateRow']}>{emptyText}</div>
    }
    const rows: ReactNode[] = []
    let prevGroup: string | undefined
    options.forEach((opt, index) => {
      if (opt.group !== undefined && opt.group !== prevGroup) {
        prevGroup = opt.group
        rows.push(
          <div key={`g:${opt.group}:${index}`} className={styles['groupLabel']} role="presentation">
            {opt.group}
          </div>,
        )
      }
      const isSelected = opt.value === value
      const isActive = index === activeIndex
      rows.push(
        <div
          key={opt.value}
          id={`${listId}-opt-${index}`}
          role="option"
          aria-selected={isSelected}
          aria-disabled={opt.disabled === true ? 'true' : undefined}
          data-option-index={index}
          data-active={isActive || undefined}
          title={opt.title}
          className={styles['option']}
          onPointerEnter={() => {
            if (!opt.disabled) setActiveIndex(index)
          }}
          onMouseDown={event => {
            // Keep focus on the trigger button so aria-activedescendant stays seamless.
            event.preventDefault()
          }}
          onClick={() => selectIndex(index)}
        >
          <span className={styles['checkSlot']} aria-hidden>
            {isSelected && <Icon name="check" size="xs" />}
          </span>
          <span className={styles['optionBody']}>
            <span className={styles['optionLabel']}>{opt.label}</span>
            {opt.description !== undefined && opt.description !== '' && (
              <span className={styles['optionDesc']}>{opt.description}</span>
            )}
          </span>
        </div>,
      )
    })
    return rows
  }

  return (
    <span className={cx(styles['root'], className)} style={style}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeOptionId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        disabled={disabled}
        data-open={open || undefined}
        data-variant={variant}
        data-testid={testId}
        title={title ?? selected?.title ?? selected?.label}
        className={cx(styles['trigger'], styles[variant], triggerClassName)}
        onClick={() => {
          if (open) closeMenu(false)
          else openMenu()
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {prefix !== undefined && <span className={styles['prefix']}>{prefix}</span>}
        <span className={cx(styles['valueText'], displayText === undefined && styles['placeholder'])}>
          {displayText ?? placeholder}
        </span>
        {loading ? (
          <Icon name="loader" size="xs" className={cx(styles['chevron'], 'wb-spin')} />
        ) : (
          <Icon name="chevron-down" size="xs" className={styles['chevron']} />
        )}
      </button>
      {open &&
        portalTarget !== null &&
        createPortal(
          <div
            ref={menuRef}
            id={listId}
            role="listbox"
            aria-label={ariaLabel}
            className={styles['menu']}
            style={menuStyle}
          >
            {renderRows()}
          </div>,
          portalTarget,
        )}
    </span>
  )
}
