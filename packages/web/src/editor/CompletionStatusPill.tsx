import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FileCandidate } from '@folio/protocol'
import type { CompletionMode, CompletionScope, CompletionSettings } from '@folio/shared'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { basename, dirname, fileKind } from '../lib/files.ts'
import { Checkbox } from '../ui/Checkbox.tsx'
import { Icon, fileKindIcon } from '../ui/Icon.tsx'
import { SearchInput } from '../ui/SearchInput.tsx'
import { SegmentedControl } from '../ui/SegmentedControl.tsx'
import { Switch } from '../ui/Switch.tsx'
import type { CompletionExtraFile, CompletionSourceTag } from './completionContext.ts'
import styles from './CompletionStatusPill.module.css'

export interface CompletionStatusPillProps {
  settings: CompletionSettings
  ready: boolean
  unavailableReason?: string
  pausedForDoc: boolean
  currentDocPath?: string
  sources: readonly CompletionSourceTag[]
  excludedSourceIds: ReadonlySet<string>
  extraFiles?: readonly CompletionExtraFile[]
  onUpdateSettings(patch: Partial<CompletionSettings>): void
  onTogglePauseForDoc(): void
  onToggleExcludeSource(sourceId: string): void
  onToggleExtraFile?(file: CompletionExtraFile): void
  onSearchFiles?(query: string): Promise<readonly FileCandidate[]>
  onOpenSettings(): void
}

const SCOPE_OPTIONS: ReadonlyArray<{ value: CompletionScope; labelKey: MessageKey; descKey: MessageKey }> = [
  { value: 'note', labelKey: 'completion.scope.note', descKey: 'completion.scope.noteDesc' },
  { value: 'study', labelKey: 'completion.scope.study', descKey: 'completion.scope.studyDesc' },
  { value: 'linked', labelKey: 'completion.scope.linked', descKey: 'completion.scope.linkedDesc' },
  { value: 'workspace', labelKey: 'completion.scope.workspace', descKey: 'completion.scope.workspaceDesc' },
]

export function completionPillLabel(input: {
  enabled: boolean
  mode: CompletionMode
  ready: boolean
  pausedForDoc: boolean
}): string {
  if (!input.ready) return t('completion.pill.unavailable')
  if (!input.enabled || input.pausedForDoc) return t('completion.pill.off')
  return input.mode === 'auto' ? t('completion.pill.auto') : t('completion.pill.manual')
}

export function CompletionStatusPill({
  settings,
  ready,
  unavailableReason,
  pausedForDoc,
  currentDocPath,
  sources,
  excludedSourceIds,
  extraFiles = [],
  onUpdateSettings,
  onTogglePauseForDoc,
  onToggleExcludeSource,
  onToggleExtraFile,
  onSearchFiles,
  onOpenSettings,
}: CompletionStatusPillProps) {
  const locale = useLocale()
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [fileQuery, setFileQuery] = useState('')
  const [candidates, setCandidates] = useState<readonly FileCandidate[]>([])
  const rootRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)

  const modeOptions = useMemo(
    () => [
      { value: 'auto' as const, label: t('completion.triggerAuto') },
      { value: 'manual' as const, label: t('completion.triggerManual') },
    ],
    [locale],
  )

  const extraFilePaths = useMemo(() => new Set(extraFiles.map(f => f.path)), [extraFiles])

  const updatePos = useCallback(() => {
    const el = pillRef.current
    if (!el || typeof window === 'undefined') return
    const rect = el.getBoundingClientRect()
    const popoverWidth = popoverRef.current?.offsetWidth || 320
    const margin = 8
    const left = Math.max(margin, Math.min(window.innerWidth - popoverWidth - margin, rect.right - popoverWidth))
    const top = Math.max(margin, rect.bottom + 6)
    setPos({ top, left })
  }, [])

  useLayoutEffect(() => {
    if (!open) {
      setPos(null)
      setPickerOpen(false)
      setFileQuery('')
      return
    }
    updatePos()
    window.addEventListener('resize', updatePos)
    window.addEventListener('scroll', updatePos, true)
    return () => {
      window.removeEventListener('resize', updatePos)
      window.removeEventListener('scroll', updatePos, true)
    }
  }, [open, updatePos])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (!rootRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (pickerOpen) setPickerOpen(false)
        else setOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open, pickerOpen])

  useEffect(() => {
    if (!open || !pickerOpen || onSearchFiles === undefined) return
    let cancelled = false
    const timer = setTimeout(() => {
      void onSearchFiles(fileQuery.trim()).then(
        rows => {
          if (cancelled) return
          setCandidates(rows.filter(r => r.relativePath !== currentDocPath))
        },
        () => {
          if (!cancelled) setCandidates([])
        },
      )
    }, fileQuery.trim() === '' ? 0 : 120)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [currentDocPath, fileQuery, onSearchFiles, open, pickerOpen])

  const label = completionPillLabel({
    enabled: settings.enabled,
    mode: settings.mode,
    ready,
    pausedForDoc,
  })
  const active = ready && settings.enabled && !pausedForDoc
  const canPickFiles = onSearchFiles !== undefined && onToggleExtraFile !== undefined

  return (
    <div ref={rootRef} className={styles['wrap']}>
      <button
        ref={pillRef}
        type="button"
        className={styles['pill']}
        data-active={active || undefined}
        data-unavailable={!ready || undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="completion-status-pill"
        title={!ready ? (unavailableReason ?? t('completion.unavailableShort')) : t('completion.configureTitle')}
        onClick={() => setOpen(prev => !prev)}
      >
        <Icon name="ai" size="xs" />
        <span>{label}</span>
      </button>

      {open && pos !== null && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={t('completion.dialogLabel')}
          data-testid="completion-popover"
          className={styles['popover']}
          style={{ top: pos.top, left: pos.left }}
        >
          <div className={styles['head']}>
            <span className={styles['headTitle']}>{t('completion.title')}</span>
            <Switch
              checked={settings.enabled}
              disabled={!ready}
              ariaLabel={t('completion.title')}
              testId="completion-master-toggle"
              onCheckedChange={checked => onUpdateSettings({ enabled: checked })}
            />
          </div>

          {!ready && (
            <p className={styles['notice']}>
              {unavailableReason ?? t('completion.unavailableLong')}
            </p>
          )}

          {ready && settings.enabled && (
            <>
              <div className={styles['section']}>
                <div className={styles['sectionLabel']}>{t('completion.triggerMode')}</div>
                <SegmentedControl
                  className={styles['segFull']}
                  ariaLabel={t('completion.triggerMode')}
                  value={settings.mode}
                  options={modeOptions}
                  onChange={mode => onUpdateSettings({ mode })}
                />
              </div>

              <div className={styles['section']}>
                <div className={styles['sectionLabel']}>{t('completion.scope')}</div>
                <div className={styles['scopeList']} role="radiogroup" aria-label={t('completion.scopeAria')}>
                  {SCOPE_OPTIONS.map(opt => {
                    const selected = settings.scope === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        data-active={selected || undefined}
                        className={styles['scopeItem']}
                        onClick={() => onUpdateSettings({ scope: opt.value })}
                      >
                        <span className={styles['scopeName']}>{t(opt.labelKey)}</span>
                        <span className={styles['scopeDesc']}>{t(opt.descKey)}</span>
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className={styles['section']}>
                <div className={styles['sectionHead']}>
                  <span className={styles['sectionLabel']}>{t('completion.currentSources')}</span>
                  {canPickFiles && (
                    <button
                      type="button"
                      className={styles['addFilesBtn']}
                      data-active={pickerOpen || undefined}
                      data-testid="completion-add-files-btn"
                      onClick={() => setPickerOpen(prev => !prev)}
                    >
                      <Icon name={pickerOpen ? 'check' : 'plus'} size="xs" />
                      <span>{pickerOpen ? t('completion.doneAddingFiles') : t('completion.addFiles')}</span>
                    </button>
                  )}
                </div>

                {pickerOpen && canPickFiles && (
                  <div className={styles['filePicker']} data-testid="completion-file-picker">
                    <SearchInput
                      size="sm"
                      value={fileQuery}
                      onChange={setFileQuery}
                      placeholder={t('completion.searchFilesPlaceholder')}
                      ariaLabel={t('completion.searchFilesPlaceholder')}
                      autoFocus
                    />
                    <div className={styles['fileList']} role="listbox" aria-multiselectable="true">
                      {candidates.length === 0 ? (
                        <div className={styles['fileEmpty']}>{t('completion.noFilesFound')}</div>
                      ) : (
                        candidates.map(item => {
                          const checked = extraFilePaths.has(item.relativePath)
                          const folder = dirname(item.relativePath)
                          return (
                            <label key={item.relativePath} className={styles['fileRow']} title={item.relativePath}>
                              <Checkbox
                                checked={checked}
                                onCheckedChange={() =>
                                  onToggleExtraFile({
                                    path: item.relativePath,
                                    kind: item.kind,
                                    ...(item.materialId === undefined ? {} : { materialId: item.materialId }),
                                  })
                                }
                              />
                              <Icon name={fileKindIcon(fileKind(item.relativePath))} size="xs" className={styles['fileRowIcon']} />
                              <span className={styles['fileRowText']}>
                                <span className={styles['fileRowName']}>{basename(item.relativePath)}</span>
                                {folder !== '' && <span className={styles['fileRowDir']}>{folder}</span>}
                              </span>
                            </label>
                          )
                        })
                      )}
                    </div>
                  </div>
                )}

                <div className={styles['sources']}>
                  {sources.map(src => {
                    const excluded = excludedSourceIds.has(src.id)
                    return (
                      <button
                        key={src.id}
                        type="button"
                        className={styles['sourceChip']}
                        data-excluded={excluded || undefined}
                        title={`${src.label} · ${excluded ? t('completion.sourceRestore') : t('completion.sourceExclude')}`}
                        onClick={() => onToggleExcludeSource(src.id)}
                      >
                        <span className={styles['sourceChipLabel']}>{src.label}</span>
                        <Icon name={excluded ? 'plus' : 'close'} size="xs" className={styles['sourceChipIcon']} />
                      </button>
                    )
                  })}
                  {extraFiles.map(file => (
                    <button
                      key={`extra:${file.path}`}
                      type="button"
                      className={styles['sourceChip']}
                      data-pinned="true"
                      title={`${file.path} · ${t('completion.removeExtraFile')}`}
                      onClick={() => onToggleExtraFile?.(file)}
                    >
                      <Icon name={fileKindIcon(fileKind(file.path))} size="xs" className={styles['sourceChipIcon']} />
                      <span className={styles['sourceChipLabel']}>{basename(file.path)}</span>
                      <Icon name="close" size="xs" className={styles['sourceChipIcon']} />
                    </button>
                  ))}
                </div>
              </div>

              <label className={styles['pauseRow']}>
                <Checkbox checked={pausedForDoc} onCheckedChange={() => onTogglePauseForDoc()} />
                <span>{t('completion.pauseForDoc')}</span>
              </label>
            </>
          )}

          <div className={styles['foot']}>
            <button
              type="button"
              className={styles['linkBtn']}
              onClick={() => {
                setOpen(false)
                onOpenSettings()
              }}
            >
              {t('completion.moreSettings')}
            </button>
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
