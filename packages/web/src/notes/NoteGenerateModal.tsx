import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import type { NoteDepth, NoteOutputMode, NoteSearchRow, NoteSourceInput, NoteTemplateKind } from '@folio/protocol'
import { useApp } from '../app/AppContext.tsx'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { Button } from '../ui/Button.tsx'
import { Checkbox } from '../ui/Checkbox.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { Icon } from '../ui/Icon.tsx'
import { useModalFocusRestore } from '../ui/useModalFocus.ts'
import styles from './NotesModal.module.css'

export function buildNoteSources(selectedVideos: Iterable<string>, selectedNotes: Iterable<string>): NoteSourceInput[] {
  return [
    ...[...selectedVideos].map(materialId => ({
      kind: 'video' as const,
      materialId,
      role: 'primary' as const,
      includeTranscript: true,
      includeSummary: true,
    })),
    ...[...selectedNotes].map(path => ({
      kind: 'text' as const,
      path,
      role: 'reference' as const,
    })),
  ]
}

const TEMPLATES: readonly { id: NoteTemplateKind; labelKey: MessageKey }[] = [
  { id: 'lecture', labelKey: 'notes2.gen.tpl.lecture' },
  { id: 'outline', labelKey: 'notes2.gen.tpl.outline' },
  { id: 'knowledge', labelKey: 'notes2.gen.tpl.knowledge' },
  { id: 'qa', labelKey: 'notes2.gen.tpl.qa' },
  { id: 'review', labelKey: 'notes2.gen.tpl.review' },
  { id: 'transcript', labelKey: 'notes2.gen.tpl.transcript' },
]

export interface NoteGenerateModalProps {
  targetPath: string
  onClose(): void
}

/**
 * Streamlined 2-step AI note generation modal:
 * Step 1: Pick sources & template on one compact screen, click "开始生成" (auto-runs plan -> start).
 * Step 2: Background job runs; clicking the StatusBar pill proposes all slots straight into Diff review.
 */
export function NoteGenerateModal({ targetPath, onClose }: NoteGenerateModalProps) {
  const { app, client, workspaceStamp, toast } = useApp()
  useLocale()
  const materialMap = useStore(app.store, state => state.media.index.byId)
  const lastVideo = useStore(app.store, state => state.media.lastVideo)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  const videos = useMemo(() => [...materialMap.values()].filter(m => m.kind === 'video'), [materialMap])
  const [notes, setNotes] = useState<NoteSearchRow[]>([])
  const [selectedVideos, setSelectedVideos] = useState<Set<string>>(() => {
    const initial = new Set<string>()
    if (lastVideo?.materialId && materialMap.has(lastVideo.materialId)) initial.add(lastVideo.materialId)
    else if (videos[0]) initial.add(videos[0].id)
    return initial
  })
  const [selectedNotes, setSelectedNotes] = useState<Set<string>>(() => new Set())
  const [sourceQuery, setSourceQuery] = useState('')
  const [template, setTemplate] = useState<NoteTemplateKind>('lecture')
  const [instruction, setInstruction] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [depth, setDepth] = useState<NoteDepth>('balanced')
  const [outputMode, setOutputMode] = useState<NoteOutputMode>('append')
  const [busy, setBusy] = useState(false)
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

  useEffect(() => {
    let cancelled = false
    void client.request('notes/search', { limit: 40 }).then(
      res => {
        if (!cancelled) setNotes(res.rows.filter(r => r.path !== targetPath))
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [client, targetPath])

  const toggleVideo = (id: string) => {
    setSelectedVideos(prev => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleNote = (path: string) => {
    setSelectedNotes(prev => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const startGenerate = async () => {
    if (workspaceStamp === null || busy) return
    const sources = buildNoteSources(selectedVideos, selectedNotes)
    if (sources.length === 0) {
      setError(t('notes2.gen.noSources'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      const plan = await client.request('notes/plan', {
        targetPath,
        outputMode,
        template,
        depth,
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources,
        ...(instruction.trim() === '' ? {} : { instruction: instruction.trim() }),
      })
      if (!plan.canStart) {
        setError(plan.blockedReason ?? (plan.overBudget ? t('notes2.gen.overBudget') : t('notes2.gen.cannotStart')))
        setBusy(false)
        return
      }
      await client.request('notes/start', {
        ...workspaceStamp,
        planId: plan.planId,
        planDigest: plan.planDigest,
        requestId: `ng-${Date.now()}`,
      })
      toast(t('notes2.gen.startedToast', { file: basename(targetPath) }), 'success')
      onClose()
    } catch (cause) {
      setError(describeError(cause))
      setBusy(false)
    }
  }

  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['dialog']}
      aria-labelledby={titleId}
      data-testid="note-generate-modal"
      onCancel={event => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClick={event => {
        if (event.target === dialogRef.current && !busy) onClose()
      }}
    >
      <div className={styles['head']}>
        <h2 id={titleId} className={styles['title']}>
          <Icon name="ai" size="sm" />
          <span>{t('notes2.gen.title', { file: basename(targetPath) })}</span>
        </h2>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onClose} aria-label={t('notes2.common.close')}>
          <Icon name="close" size="xs" />
        </Button>
      </div>

      <div className={styles['body']}>
        <div className={styles['tabs']} role="radiogroup" aria-label={t('notes2.gen.templateAria')}>
          {TEMPLATES.map(item => (
            <button
              key={item.id}
              type="button"
              role="radio"
              aria-checked={template === item.id}
              className={styles['tab']}
              data-active={template === item.id || undefined}
              disabled={busy}
              onClick={() => setTemplate(item.id)}
            >
              {t(item.labelKey)}
            </button>
          ))}
        </div>

        <input
          type="text"
          className={styles['search']}
          placeholder={t('notes2.gen.instructionPlaceholder')}
          value={instruction}
          disabled={busy}
          onChange={e => setInstruction(e.target.value)}
        />

        {(videos.length + notes.length > 5) && (
          <input
            type="search"
            className={styles['search']}
            placeholder={t('notes2.gen.filterPlaceholder')}
            value={sourceQuery}
            disabled={busy}
            onChange={e => setSourceQuery(e.target.value)}
          />
        )}

        <div className={styles['list']}>
          {(() => {
            const q = sourceQuery.trim().toLowerCase()
            const filteredVideos = q === '' ? videos : videos.filter(v => v.title.toLowerCase().includes(q) || v.path.toLowerCase().includes(q))
            const filteredNotes = q === '' ? notes : notes.filter(n => (n.title || basename(n.path)).toLowerCase().includes(q) || n.path.toLowerCase().includes(q))
            if (filteredVideos.length === 0 && filteredNotes.length === 0) {
              return (
                <p className={styles['empty']}>
                  {q === '' ? t('notes2.gen.emptyWorkspace') : t('notes2.gen.emptySearch')}
                </p>
              )
            }
            return (
              <>
                {filteredVideos.length > 0 && <p className={styles['groupLabel']}>{t('notes2.gen.videoGroup', { count: filteredVideos.length })}</p>}
                {filteredVideos.map(video => {
                  const checked = selectedVideos.has(video.id)
                  return (
                    <label key={`v:${video.id}`} className={styles['row']}>
                      <Checkbox checked={checked} disabled={busy} onCheckedChange={() => toggleVideo(video.id)} />
                      <Icon name="file-video" size="xs" />
                      <div className={styles['rowMain']}>
                        <span className={styles['rowTitle']}>{video.title}</span>
                        <span className={styles['rowMeta']}>{video.path}</span>
                      </div>
                    </label>
                  )
                })}
                {filteredNotes.length > 0 && <p className={styles['groupLabel']}>{t('notes2.gen.noteGroup', { count: filteredNotes.length })}</p>}
                {filteredNotes.map(note => {
                  const checked = selectedNotes.has(note.path)
                  return (
                    <label key={`n:${note.docId}`} className={styles['row']}>
                      <Checkbox checked={checked} disabled={busy} onCheckedChange={() => toggleNote(note.path)} />
                      <Icon name="file-note" size="xs" />
                      <div className={styles['rowMain']}>
                        <span className={styles['rowTitle']}>{note.title || basename(note.path)}</span>
                        <span className={styles['rowMeta']}>{note.path}</span>
                      </div>
                    </label>
                  )
                })}
              </>
            )
          })()}
        </div>

        <div>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setAdvancedOpen(open => !open)}>
            {advancedOpen ? t('notes2.gen.hideMore') : t('notes2.gen.showMore')}
          </Button>
          {advancedOpen && (
            <>
              <div className={styles['optionGroup']}>
                <span className={styles['groupLabel']}>{t('notes2.gen.depthLabel')}</span>
                <div className={styles['tabs']} role="radiogroup" aria-label={t('notes2.gen.depthLabel')}>
                  {(['concise', 'balanced', 'detailed'] as const).map(d => (
                    <button
                      key={d}
                      type="button"
                      role="radio"
                      aria-checked={depth === d}
                      className={styles['tab']}
                      data-active={depth === d || undefined}
                      disabled={busy}
                      onClick={() => setDepth(d)}
                    >
                      {d === 'concise' ? t('notes2.gen.depth.concise') : d === 'balanced' ? t('notes2.gen.depth.balanced') : t('notes2.gen.depth.detailed')}
                    </button>
                  ))}
                </div>
              </div>
              <div className={styles['optionGroup']}>
                <span className={styles['groupLabel']}>{t('notes2.gen.outputModeLabel')}</span>
                <div className={styles['tabs']} role="radiogroup" aria-label={t('notes2.gen.outputModeLabel')}>
                  {(['append', 'incremental', 'rewrite'] as const).map(m => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={outputMode === m}
                      className={m === 'rewrite' ? `${styles['tab']} ${styles['tabDanger']}` : styles['tab']}
                      data-active={outputMode === m || undefined}
                      disabled={busy}
                      onClick={() => setOutputMode(m)}
                    >
                      {m === 'append' ? t('notes2.gen.mode.append') : m === 'incremental' ? t('notes2.gen.mode.incremental') : t('notes2.gen.mode.rewrite')}
                    </button>
                  ))}
                </div>
                {outputMode === 'rewrite' && (
                  <p className={styles['warnText']}>{t('notes2.gen.rewriteWarning')}</p>
                )}
              </div>
            </>
          )}
        </div>

        {error !== null && <p className={styles['error']} role="alert">{error}</p>}
      </div>

      <DialogFooter>
        <Button size="sm" variant="secondary" disabled={busy} onClick={onClose}>
          {t('notes2.common.cancel')}
        </Button>
        <Button size="sm" variant="primary" busy={busy} disabled={selectedVideos.size + selectedNotes.size === 0} onClick={() => void startGenerate()}>
          {t('notes2.gen.startBtn', { count: selectedVideos.size + selectedNotes.size })}
        </Button>
      </DialogFooter>
    </dialog>,
    document.body,
  )
}
