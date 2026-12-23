import { Icon } from '../ui/Icon.tsx'
import { formatKeys } from '../lib/keys.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import { fuzzyScore, readRecentCommands, recordRecentCommand } from './registry.ts'
import type { CommandItem } from './registry.ts'
import styles from './CommandPalette.module.css'

export interface QuickFileItem {
  readonly path: string
  readonly name: string
}

export interface QuickHeadingItem {
  readonly level: number
  readonly text: string
  readonly line: number
  readonly from: number
}

interface PaletteRow {
  readonly id: string
  readonly group: 'files' | 'headings' | 'commands'
  readonly title: string
  readonly subtitle?: string | undefined
  readonly shortcut?: string | undefined
  readonly disabled: boolean
  readonly run: () => void
}

const GROUP_LABEL_KEY: Record<PaletteRow['group'], MessageKey> = {
  files: 'palette.group.files',
  headings: 'palette.group.headings',
  commands: 'palette.group.commands',
}

export function CommandPalette({
  mode,
  commands,
  files,
  headings = [],
  onOpenFile,
  onJumpHeading,
  onQueryChange,
  onClose,
}: {
  mode: 'commands' | 'files'
  commands: readonly CommandItem[]
  files: readonly QuickFileItem[]
  headings?: readonly QuickHeadingItem[]
  onOpenFile(path: string): void
  onJumpHeading?(heading: QuickHeadingItem): void
  onQueryChange?(query: string): void
  onClose(): void
}) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const [query, setQuery] = useState('')
  const [activeIdx, setActiveIdx] = useState(0)
  const recent = useMemo(() => readRecentCommands(), [])

  useModalFocusRestore(true)

  useEffect(() => {
    const el = dialogRef.current
    if (!el) return
    if (!el.open) el.showModal()
    inputRef.current?.focus()
    return () => {
      if (el.open) el.close()
    }
  }, [])

  const rows = useMemo<PaletteRow[]>(() => {
    const trimmed = query.trim()
    const commandOnly = mode === 'commands' && trimmed.startsWith('>')
    const headingOnly = mode === 'commands' && trimmed.startsWith('#')
    const effectiveQuery = commandOnly || headingOnly ? trimmed.slice(1).trim() : trimmed

    const fileRows = (): PaletteRow[] => {
      const scored: Array<{ file: QuickFileItem; score: number }> = []
      for (const f of files) {
        if (effectiveQuery === '') {
          scored.push({ file: f, score: 0 })
          continue
        }
        const nameScore = fuzzyScore(effectiveQuery, f.name)
        const pathScore = fuzzyScore(effectiveQuery, f.path)
        const combinedScore = fuzzyScore(effectiveQuery, `${f.name} ${f.path}`)
        const best = Math.max(nameScore >= 0 ? nameScore + 250 : -1, pathScore, combinedScore)
        if (best >= 0) scored.push({ file: f, score: best })
      }
      if (effectiveQuery !== '') scored.sort((a, b) => b.score - a.score)
      return scored
        .slice(0, mode === 'files' ? 60 : effectiveQuery === '' ? 6 : 12)
        .map(({ file: f }) => ({
          id: `file:${f.path}`,
          group: 'files',
          title: f.name,
          subtitle: f.path,
          disabled: false,
          run: () => onOpenFile(f.path),
        }))
    }

    const headingRows = (): PaletteRow[] => {
      if (onJumpHeading === undefined) return []
      const scored: Array<{ heading: QuickHeadingItem; score: number }> = []
      for (const h of headings) {
        const s = fuzzyScore(effectiveQuery, h.text)
        if (s >= 0) scored.push({ heading: h, score: s })
      }
      if (effectiveQuery !== '') scored.sort((a, b) => b.score - a.score)
      return scored
        .slice(0, headingOnly ? 40 : effectiveQuery === '' ? 0 : 6)
        .map(({ heading: h }) => ({
          id: `heading:${h.line}:${h.from}`,
          group: 'headings',
          title: `${'  '.repeat(Math.max(0, h.level - 1))}${h.text}`,
          subtitle: t('palette.headingSubtitle', { level: h.level, line: h.line }),
          disabled: false,
          run: () => onJumpHeading(h),
        }))
    }

    const commandRows = (): PaletteRow[] => {
      const scored: Array<{ cmd: CommandItem; score: number }> = []
      for (const c of commands) {
        if (effectiveQuery === '') {
          scored.push({ cmd: c, score: 0 })
          continue
        }
        const titleScore = fuzzyScore(effectiveQuery, c.title)
        const fullScore = fuzzyScore(
          effectiveQuery,
          `${c.category} ${c.title} ${c.description ?? ''} ${(c.keywords ?? []).join(' ')}`,
        )
        const best = Math.max(titleScore >= 0 ? titleScore + 200 : -1, fullScore)
        if (best >= 0) scored.push({ cmd: c, score: best })
      }
      scored.sort((a, b) => {
        if (effectiveQuery !== '' && b.score !== a.score) return b.score - a.score
        const ra = recent.indexOf(a.cmd.id)
        const rb = recent.indexOf(b.cmd.id)
        if (ra >= 0 && rb >= 0) return ra - rb
        if (ra >= 0) return -1
        if (rb >= 0) return 1
        return 0
      })
      return scored.slice(0, commandOnly ? 80 : effectiveQuery === '' ? 10 : 24).map(({ cmd: c }) => {
        const enabled = c.enabled ? c.enabled() : true
        return {
          id: c.id,
          group: 'commands',
          title: `${c.category}: ${c.title}`,
          subtitle: enabled ? c.description : (c.disabledReason ?? t('palette.unavailable')),
          shortcut: c.shortcut,
          disabled: !enabled,
          run: () => {
            if (!enabled) return
            recordRecentCommand(c.id)
            void c.run()
          },
        }
      })
    }

    if (mode === 'files') return fileRows()
    if (commandOnly) return commandRows()
    if (headingOnly) return headingRows()
    return [...fileRows(), ...headingRows(), ...commandRows()]
  }, [commands, files, headings, mode, onJumpHeading, onOpenFile, query, recent])

  useEffect(() => {
    const firstEnabled = rows.findIndex(r => !r.disabled)
    setActiveIdx(firstEnabled >= 0 ? firstEnabled : 0)
  }, [rows])

  useEffect(() => {
    const trimmed = query.trim()
    const clean = mode === 'commands' && (trimmed.startsWith('>') || trimmed.startsWith('#')) ? '' : trimmed
    onQueryChange?.(clean)
  }, [query, mode, onQueryChange])

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-palette-idx="${activeIdx}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeIdx, rows])

  const stepActive = (dir: 1 | -1) => {
    if (rows.length === 0) return
    setActiveIdx(cur => {
      for (let step = 1; step <= rows.length; step += 1) {
        const next = (cur + dir * step + rows.length) % rows.length
        if (!rows[next]?.disabled) return next
      }
      return cur
    })
  }

  const execute = (idx: number) => {
    const row = rows[idx]
    if (!row || row.disabled) return
    onClose()
    row.run()
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['dialog']}
      aria-label={mode === 'files' ? t('palette.ariaQuickOpen') : t('palette.ariaQuickFind')}
      data-testid="command-palette"
      onClick={e => {
        if (e.target === dialogRef.current) onClose()
      }}
      onCancel={e => {
        e.preventDefault()
        onClose()
      }}
    >
      <div className={styles['wrap']}>
        <div className={styles['searchBar']}>
          <Icon name="search" size="sm" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={rows[activeIdx] ? `command-palette-opt-${activeIdx}` : undefined}
            className={styles['input']}
            data-testid="command-palette-input"
            placeholder={
              mode === 'files'
                ? t('palette.placeholderFiles')
                : t('palette.placeholderAll')
            }
            value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (isImeComposing(e)) return
              if (e.key === 'ArrowDown') {
                e.preventDefault()
                stepActive(1)
              } else if (e.key === 'ArrowUp') {
                e.preventDefault()
                stepActive(-1)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                execute(activeIdx)
              } else if (e.key === 'Escape') {
                e.preventDefault()
                onClose()
              }
            }}
          />
          <span className={styles['modePill']}>{formatKeys(mode === 'files' ? 'Ctrl+P' : 'Ctrl+Shift+P')}</span>
        </div>
        <ul ref={listRef} id="command-palette-list" className={styles['list']} role="listbox">
          {rows.length === 0 ? (
            <li className={styles['empty']}>{t('palette.empty')}</li>
          ) : (
            rows.map((row, idx) => {
              const showGroup = mode === 'commands' && (idx === 0 || rows[idx - 1]?.group !== row.group)
              return (
                <li
                  key={row.id}
                  id={`command-palette-opt-${idx}`}
                  data-palette-idx={idx}
                  role="option"
                  aria-selected={idx === activeIdx}
                  aria-disabled={row.disabled || undefined}
                >
                  {showGroup && <div className={styles['groupHeader']}>{t(GROUP_LABEL_KEY[row.group])}</div>}
                  <button
                    type="button"
                    className={styles['item']}
                    data-active={idx === activeIdx}
                    disabled={row.disabled}
                    onMouseEnter={() => {
                      if (!row.disabled) setActiveIdx(idx)
                    }}
                    onClick={() => execute(idx)}
                  >
                    <span className={styles['itemMain']}>
                      <span className={styles['itemIcon']} aria-hidden>
                        {row.group === 'files' ? <Icon name="file-note" size="sm" /> : row.group === 'headings' ? <Icon name="hash" size="xs" /> : <Icon name="terminal" size="xs" />}
                      </span>
                      <span className={styles['itemLeft']}>
                        <span className={styles['itemTitle']}>{row.title}</span>
                        {row.subtitle && <span className={styles['itemSub']}>{row.subtitle}</span>}
                      </span>
                    </span>
                    {row.shortcut && <kbd className={styles['itemKbd']}>{formatKeys(row.shortcut)}</kbd>}
                  </button>
                </li>
              )
            })
          )}
        </ul>
      </div>
    </dialog>,
    document.body,
  )
}
