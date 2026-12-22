import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { formatTimestamp, textHash } from '@folio/shared'
import type { NoteBacklinkHit, NoteHistoryVersion, NoteJobSnapshot, NoteSourceHit } from '@folio/protocol'
import { DiffView } from '../agent/DiffView.tsx'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import { t, useLocale } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import styles from './NotesModal.module.css'

export interface NoteSourcesDrawerProps {
  notePath: string
  noteDirty?: boolean
  diskText?: string
  diskMtimeMs?: number
  overlayText?: string
  initialTab?: 'sources' | 'history' | 'drafts'
  windowId: string
  onJumpToSource(hit: NoteSourceHit): void
  onRestored(content: string): void
  onApplyDraft(text: string): void
  onClose(): void
}

const REASON_LABEL_KEYS: Record<NoteHistoryVersion['reason'], MessageKey> = {
  manual_save: 'notes2.history.reason.manual_save',
  autosave: 'notes2.history.reason.autosave',
  ai_approve: 'notes2.history.reason.ai_approve',
  restore_backup: 'notes2.history.reason.restore_backup',
  restore: 'notes2.history.reason.restore',
  draft_snapshot: 'notes2.history.reason.draft_snapshot',
}

function stripExt(name: string): string {
  return name.replace(/\.(?:mp4|webm|mkv|mov|md|markdown|txt|pdf|epub)$/i, '')
}

function formatRange(startSec?: number, endSec?: number): string {
  if (startSec === undefined) return ''
  const s = formatTimestamp(Math.max(0, Math.floor(startSec)))
  if (endSec !== undefined && endSec > startSec) {
    return `${s}–${formatTimestamp(Math.floor(endSec))}`
  }
  return s
}

/** Pulls the human-readable quoted line above/at the citation without exposing raw `folio://` syntax. */
function extractCitationPreview(docText: string | undefined, lineNumber: number): string | null {
  if (!docText) return null
  const lines = docText.split('\n')
  const idx = Math.max(0, Math.min(lines.length - 1, lineNumber - 1))
  const quoteLines: string[] = []
  const current = lines[idx]?.trim() ?? ''
  if (current.startsWith('>') && !/^>\s*[—–-]\s*/.test(current) && !/folio:\/\//.test(current)) {
    quoteLines.push(current.replace(/^>\s*/, ''))
  }
  for (let i = idx - 1; i >= Math.max(0, idx - 4); i -= 1) {
    const raw = lines[i]?.trim() ?? ''
    if (!raw.startsWith('>')) break
    if (/^>\s*[—–-]\s*/.test(raw) || /folio:\/\//.test(raw)) continue
    quoteLines.unshift(raw.replace(/^>\s*/, ''))
  }
  if (quoteLines.length > 0) return quoteLines.join(' ').slice(0, 140)
  const stripped = current
    .replace(/\[([^\]]*)\]\(folio:\/\/[^)]+\)/g, '')
    .replace(/^>\s*/, '')
    .replace(/^[—–-]\s*/, '')
    .trim()
  return stripped.length > 0 ? stripped.slice(0, 120) : null
}

/**
 * NotebookLM-style docked right-side source verification, version history, and draft recovery rail.
 * Never dims or blocks the note canvas, never exposes raw `folio://` syntax, and keeps the rail open
 * while jumping to the cited video moment beside the note.
 */
export function NoteSourcesDrawer({
  notePath,
  noteDirty = false,
  diskText,
  diskMtimeMs,
  overlayText,
  initialTab = 'sources',
  windowId,
  onJumpToSource,
  onRestored,
  onApplyDraft,
  onClose,
}: NoteSourcesDrawerProps) {
  const { client, workspaceStamp, openFile, toast } = useApp()
  useLocale()
  const confirm = useConfirm()
  const loadSeqRef = useRef(0)
  const titleId = useId()

  const [tab, setTab] = useState<'sources' | 'history' | 'drafts'>(initialTab)
  const [sources, setSources] = useState<NoteSourceHit[]>([])
  const [incomingBacklinks, setIncomingBacklinks] = useState<NoteBacklinkHit[]>([])
  const [sourcesLoaded, setSourcesLoaded] = useState(false)
  const [appliedPatches, setAppliedPatches] = useState<Array<{ jobId: string; slotId: string; title: string; updatedAt: string }>>([])
  const [revertedSlotIds, setRevertedSlotIds] = useState<Set<string>>(() => new Set())
  const [versions, setVersions] = useState<NoteHistoryVersion[]>([])
  const [selectedVersion, setSelectedVersion] = useState<{ meta: NoteHistoryVersion; content: string } | null>(null)
  const [drafts, setDrafts] = useState<Array<{ windowId: string; noteId: string; path: string; baseDigest: string | null; text: string; savedAt: number }>>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    setTab(initialTab)
  }, [initialTab])

  const liveNoteText = overlayText ?? diskText
  const noteName = useMemo(() => stripExt(basename(notePath)), [notePath])

  const loadTab = useCallback(async () => {
    const seq = ++loadSeqRef.current
    setError(null)
    try {
      if (tab === 'sources') {
        const [res, backlinksRes, statusRes] = await Promise.all([
          client.request('notes/sources', {
            path: notePath,
            ...(overlayText === undefined ? {} : { overlayText }),
          }),
          client.request('notes/backlinks', { docPath: notePath }).catch(() => ({ hits: [] as NoteBacklinkHit[] })),
          client.request('notes/status', {}).catch(() => ({ jobs: [] as NoteJobSnapshot[] })),
        ])
        if (seq !== loadSeqRef.current) return
        setSources(res.hits)
        setIncomingBacklinks(backlinksRes.hits)
        setSourcesLoaded(true)
        const patches: Array<{ jobId: string; slotId: string; title: string; updatedAt: string }> = []
        const seenSlots = new Set<string>()
        for (const job of statusRes.jobs) {
          if (job.targetPath !== notePath || job.phase !== 'applied') continue
          for (const slot of job.slots) {
            const revertible =
              slot.status === 'accepted' &&
              (job.outputMode === 'selection' || (job.outputMode === 'incremental' && slot.from !== undefined && slot.to !== undefined))
            if (!revertible || seenSlots.has(slot.slotId)) continue
            seenSlots.add(slot.slotId)
            patches.push({ jobId: job.jobId, slotId: slot.slotId, title: slot.title, updatedAt: job.updatedAt })
          }
        }
        setAppliedPatches(patches)
      } else if (tab === 'history') {
        const res = await client.request('notes/history/list', { path: notePath })
        if (seq !== loadSeqRef.current) return
        setVersions(res.versions)
      } else {
        const [res, histRes] = await Promise.all([
          client.request('notes/draft/list', {}),
          client.request('notes/history/list', { path: notePath }).catch(() => ({ noteId: undefined, versions: [] as NoteHistoryVersion[] })),
        ])
        if (seq !== loadSeqRef.current) return
        const resolvedNoteId = (histRes as { noteId?: string }).noteId
        setDrafts(
          res.drafts
            .filter(d => (resolvedNoteId !== undefined ? d.noteId === resolvedNoteId || d.path === notePath : d.path === notePath))
            .sort((a, b) => b.savedAt - a.savedAt),
        )
      }
    } catch (cause) {
      if (seq !== loadSeqRef.current) return
      setError(describeError(cause))
    }
  }, [client, notePath, overlayText, tab])

  useEffect(() => {
    void loadTab()
  }, [loadTab])

  const previewVersion = async (versionId: string) => {
    setBusy(true)
    setError(null)
    try {
      const res = await client.request('notes/history/read', { path: notePath, versionId })
      setSelectedVersion(res)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const restoreVersion = async (versionId: string) => {
    if (workspaceStamp === null || busy) return
    const choice = await confirm({
      title: t('notes2.sources.restoreConfirmTitle'),
      message: noteDirty
        ? t('notes2.sources.restoreConfirmDirty')
        : t('notes2.sources.restoreConfirmClean'),
      confirmLabel: noteDirty ? t('notes2.sources.restoreAnyway') : t('notes2.sources.restoreConfirm'),
      ...(noteDirty ? { danger: true } : {}),
    })
    if (choice !== 'confirm') return
    setBusy(true)
    setError(null)
    try {
      await client.request('notes/history/restore', {
        ...workspaceStamp,
        path: notePath,
        versionId,
        ...(diskMtimeMs !== undefined && diskMtimeMs > 0 ? { expectedMtimeMs: diskMtimeMs } : {}),
      })
      toast(t('notes2.sources.restoredToast'), 'success')
      onRestored(selectedVersion?.meta.versionId === versionId ? selectedVersion.content : '')
      setSelectedVersion(null)
      await loadTab()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const clearAllHistory = async () => {
    if (workspaceStamp === null || busy) return
    const choice = await confirm({
      title: t('notes2.sources.clearHistoryTitle'),
      message: t('notes2.sources.clearHistoryMsg'),
      confirmLabel: t('notes2.sources.clearHistoryConfirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setBusy(true)
    try {
      await client.request('notes/history/clear', { ...workspaceStamp, path: notePath })
      setSelectedVersion(null)
      toast(t('notes2.sources.clearHistoryToast'), 'success')
      await loadTab()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const discardDraft = async (targetWindowId: string) => {
    if (workspaceStamp === null || busy) return
    const choice = await confirm({
      title: t('notes2.sources.discardDraftTitle'),
      message: t('notes2.sources.discardDraftMsg'),
      confirmLabel: t('notes2.sources.discardDraftConfirm'),
      danger: true,
    })
    if (choice !== 'confirm') return
    setBusy(true)
    setError(null)
    try {
      await client.request('notes/draft/clear', { ...workspaceStamp, windowId: targetWindowId, path: notePath })
      await loadTab()
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setBusy(false)
    }
  }

  const revertAppliedSlot = async (slotId: string, title: string) => {
    if (workspaceStamp === null || busy) return
    const choice = await confirm({
      title: t('notes2.sources.revertSlotTitle', { title }),
      message: noteDirty
        ? t('notes2.sources.revertSlotDirty')
        : t('notes2.sources.revertSlotClean'),
      confirmLabel: t('notes2.sources.revertConfirm'),
      ...(noteDirty ? { danger: true } : {}),
    })
    if (choice !== 'confirm') return
    setBusy(true)
    setError(null)
    try {
      const { proposal } = await client.request('notes/revertSlot', {
        ...workspaceStamp,
        path: notePath,
        slotId,
      })
      const decided = await client.request('review/decide', {
        ...workspaceStamp,
        proposalId: proposal.proposalId,
        decision: 'approve',
      })
      if (decided.status !== 'approved') {
        setError(decided.reason ?? t('notes2.sources.revertProposalStatus', { status: decided.status }))
        return
      }
      setRevertedSlotIds(prev => {
        const next = new Set(prev)
        next.add(slotId)
        return next
      })
      toast(t('notes2.sources.revertSlotToast', { title }), 'success')
      onRestored(decided.proposal.newText)
      await loadTab()
    } catch (cause) {
      if (cause instanceof GatewayRequestError && cause.code === 'not_found') {
        setRevertedSlotIds(prev => {
          const next = new Set(prev)
          next.add(slotId)
          return next
        })
        setError(t('notes2.sources.revertNotFound'))
      } else {
        setError(describeError(cause))
      }
    } finally {
      setBusy(false)
    }
  }

  const applyDraft = async (draft: { baseDigest: string | null; text: string }) => {
    const liveDigest = diskText !== undefined ? textHash(diskText) : null
    const stale = draft.baseDigest !== null && liveDigest !== null && draft.baseDigest !== liveDigest
    if (stale || noteDirty) {
      const choice = await confirm({
        title: stale ? t('notes2.sources.applyDraftStaleTitle') : t('notes2.sources.applyDraftDirtyTitle'),
        message: stale
          ? t('notes2.sources.applyDraftStaleMsg')
          : t('notes2.sources.applyDraftDirtyMsg'),
        confirmLabel: t('notes2.sources.restoreAnyway'),
        danger: true,
      })
      if (choice !== 'confirm') return
    }
    onApplyDraft(draft.text)
    onClose()
  }

  return (
    <aside
      className={styles['rail']}
      aria-labelledby={titleId}
      data-testid="note-sources-drawer"
      onKeyDown={event => {
        if (event.key === 'Escape' && !busy) {
          event.stopPropagation()
          onClose()
        }
      }}
    >
      <header className={styles['railHeader']}>
        <h2 id={titleId} className={styles['railTitle']} title={notePath}>
          {tab === 'sources' ? <Icon name="link" size="sm" /> : <Icon name="history" size="sm" />}
          <span>{noteName}</span>
        </h2>
        <button type="button" className={styles['close']} aria-label={t('notes2.common.close')} disabled={busy} onClick={() => { if (!busy) onClose() }}>
          <Icon name="close" size="sm" />
        </button>
      </header>

      <div className={styles['railTabs']} role="tablist" aria-label={t('notes2.sources.tabsAria')}>
        <button type="button" role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? styles['tabActive'] : styles['tab']} onClick={() => setTab('sources')}>
          {sourcesLoaded ? t('notes2.sources.tabSourcesCount', { count: sources.length }) : t('notes2.sources.tabSources')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? styles['tabActive'] : styles['tab']} onClick={() => setTab('history')}>
          {t('notes2.sources.tabHistory')}
        </button>
        <button type="button" role="tab" aria-selected={tab === 'drafts'} className={tab === 'drafts' ? styles['tabActive'] : styles['tab']} onClick={() => setTab('drafts')}>
          {t('notes2.sources.tabDrafts')}
        </button>
      </div>

      {error !== null && <p className={styles['error']} role="alert">{error}</p>}

      <div className={styles['railBody']}>
        {tab === 'sources' && (
          <div className={styles['railList']} data-testid="note-sources-list">
            {appliedPatches.filter(p => !revertedSlotIds.has(p.slotId)).length > 0 && (
              <div className={styles['draftCard']}>
                <span className={styles['hint']}>{t('notes2.sources.appliedAiEdits')}</span>
                {appliedPatches
                  .filter(p => !revertedSlotIds.has(p.slotId))
                  .map(patch => (
                    <div key={`${patch.jobId}:${patch.slotId}`} className={styles['listItemStatic']}>
                      <span className={styles['itemText']}>
                        <b>{patch.title}</b>
                        <small>{new Date(patch.updatedAt).toLocaleString()}</small>
                      </span>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy || workspaceStamp === null}
                        icon={<Icon name="undo" size="xs" />}
                        onClick={() => void revertAppliedSlot(patch.slotId, patch.title)}
                      >
                        {t('notes2.sources.undo')}
                      </Button>
                    </div>
                  ))}
              </div>
            )}
            {sources.map((hit, idx) => {
              const rangeLabel = formatRange(hit.startSec, hit.endSec)
              const quotePreview = extractCitationPreview(liveNoteText, hit.line)
              const sourceTitle = stripExt(hit.title)
              return (
                <article key={`${hit.targetId}:${hit.from}:${idx}`} className={styles['sourceCard']}>
                  <div className={styles['sourceCardHead']}>
                    <strong className={styles['sourceCardTitle']} title={hit.title}>
                      {sourceTitle}
                      {hit.status !== 'ok' && t('notes2.sources.statusParen', { status: hit.status === 'missing' ? t('notes2.sources.statusMissing') : t('notes2.sources.statusUpdated') })}
                    </strong>
                  </div>
                  {(hit.excerpt ?? quotePreview) !== null && (hit.excerpt ?? quotePreview) !== undefined && (
                    <p className={styles['sourceCardQuote']}>{hit.excerpt ?? quotePreview}</p>
                  )}
                  <div className={styles['sourceCardFoot']}>
                    <button
                      type="button"
                      className={styles['sourceJumpPill']}
                      data-testid={`source-jump-${idx}`}
                      aria-label={t('notes2.sources.jumpAria', { title: sourceTitle, range: rangeLabel ? ` ${rangeLabel}` : '' })}
                      onClick={() => onJumpToSource(hit)}
                    >
                      <Icon name="play" size="xs" />
                      <span>{rangeLabel || t('notes2.sources.viewSource')}</span>
                    </button>
                    <span className={styles['sourceCardMeta']}>
                      {hit.heading ? `#${hit.heading}` : t('notes2.sources.lineNum', { line: hit.line })}
                    </span>
                  </div>
                </article>
              )
            })}
            {incomingBacklinks.length > 0 && (
              <div className={styles['railList']} data-testid="note-incoming-backlinks">
                <div className={styles['currentBox']}>
                  <span className={styles['hint']}>{t('notes2.sources.backlinksHeader', { count: incomingBacklinks.length })}</span>
                </div>
                {incomingBacklinks.map((bl, idx) => (
                  <button
                    key={`${bl.path}:${bl.line}:${idx}`}
                    type="button"
                    className={styles['listItem']}
                    onClick={() => openFile(bl.path, { focus: true, line: bl.line, column: 1 })}
                  >
                    <span className={styles['itemText']}>
                      <b>{t('notes2.sources.backlinkItem', { title: bl.title, line: bl.line })}</b>
                      <small>{bl.snippet}</small>
                    </span>
                  </button>
                ))}
              </div>
            )}
            {sourcesLoaded && sources.length === 0 && incomingBacklinks.length === 0 && (
              <p className={styles['empty']}>{t('notes2.sources.empty')}</p>
            )}
          </div>
        )}

        {tab === 'history' && (
          <div className={styles['railStack']}>
            {versions.length > 0 && (
              <div className={styles['currentBox']}>
                <span className={styles['hint']}>{t('notes2.sources.historyCount', { count: versions.length })}</span>
                <Button size="sm" variant="ghost" icon={<Icon name="trash" size="xs" />} onClick={() => void clearAllHistory()}>
                  {t('notes2.common.clear')}
                </Button>
              </div>
            )}
            <div className={styles['railList']}>
              {versions.map(v => (
                <button
                  key={v.versionId}
                  type="button"
                  className={styles['listItem']}
                  data-selected={selectedVersion?.meta.versionId === v.versionId || undefined}
                  onClick={() => void previewVersion(v.versionId)}
                >
                  <span className={styles['itemText']}>
                    <b>{t(REASON_LABEL_KEYS[v.reason])}{v.label ? ` · ${v.label}` : ''}</b>
                    <small>{new Date(v.createdAt).toLocaleString()} · {t('notes2.sources.bytes', { size: v.size })}</small>
                  </span>
                </button>
              ))}
              {versions.length === 0 && <p className={styles['empty']}>{t('notes2.sources.historyEmpty')}</p>}
            </div>
            {selectedVersion !== null && (
              <div className={styles['previewPane']}>
                <div className={styles['currentBox']}>
                  <span className={styles['hint']}>{t('notes2.sources.versionPreview', { digest: selectedVersion.meta.digest.slice(0, 10) })}</span>
                  <Button
                    size="sm"
                    variant="primary"
                    busy={busy}
                    icon={<Icon name="undo" size="xs" />}
                    onClick={() => void restoreVersion(selectedVersion.meta.versionId)}
                  >
                    {t('notes2.sources.restoreVersion')}
                  </Button>
                </div>
                <DiffView path={notePath} oldText={liveNoteText} newText={selectedVersion.content} maxLines={300} />
              </div>
            )}
          </div>
        )}

        {tab === 'drafts' && (
          <div className={styles['railList']} data-testid="note-drafts-list">
            {drafts.map(d => (
              <div key={`${d.windowId}:${d.noteId}`} className={styles['draftCard']}>
                <div className={styles['currentBox']}>
                  <span>
                    {d.windowId === windowId ? t('notes2.sources.thisWindow') : t('notes2.sources.otherWindow')}
                    {new Date(d.savedAt).toLocaleString()} · {t('notes2.sources.chars', { count: d.text.length })}
                  </span>
                  <div className={styles['btnGroup']}>
                    <Button size="sm" variant="primary" disabled={busy} onClick={() => void applyDraft(d)}>
                      {t('notes2.sources.restore')}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => void discardDraft(d.windowId)}>
                      {t('notes2.sources.discard')}
                    </Button>
                  </div>
                </div>
                <pre className={styles['codePreview']}>{d.text.slice(0, 1200)}</pre>
              </div>
            ))}
            {drafts.length === 0 && <p className={styles['empty']}>{t('notes2.sources.draftsEmpty')}</p>}
          </div>
        )}
      </div>
    </aside>
  )
}
