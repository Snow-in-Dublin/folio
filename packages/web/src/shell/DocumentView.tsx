import { evaluateM3CompletionGate } from '@folio/protocol'
import { Icon } from '../ui/Icon.tsx'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { DiffView } from '../agent/DiffView.tsx'
import { useApp } from '../app/AppContext.tsx'
import { MarkdownEditor, renderSimpleMarkdownHtml } from '../editor/MarkdownEditor.tsx'
import { MarkdownPreview } from '../editor/MarkdownPreview.tsx'
import type { CompletionExtensionOptions } from '../editor/completion.ts'
import { assembleCompletionContext, describeCompletionSources, maxTokensForLength } from '../editor/completionContext.ts'
import type { ActiveStudyContext, CompletionExtraFile } from '../editor/completionContext.ts'
import { CompletionStatusPill } from '../editor/CompletionStatusPill.tsx'
import { NoteGenerateModal } from '../notes/NoteGenerateModal.tsx'
import { NoteSourcesDrawer } from '../notes/NoteSourcesDrawer.tsx'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename, fileKind, isMediaKind } from '../lib/files.ts'
import type { FileKind } from '../lib/files.ts'
import { FileIcon } from '../lib/icons.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import { VideoDocument } from '../player/VideoPlayer.tsx'
import { defaultBookReaderRegistry } from '../reader/registry.ts'
import { useStore } from 'zustand'
import type { DocEntry } from '../state/documents.ts'
import { allTabs, presetIdOfTab } from '../state/editorGroups.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { StatusBadge } from '../ui/StatusBadge.tsx'
import type { StatusTone } from '../ui/StatusBadge.tsx'
import styles from './DocumentView.module.css'

const WIDE_MODE_STORAGE_KEY = 'folio:editor-width-wide'
const VIEW_MODE_STORAGE_KEY = 'folio:editor-view-mode'

function readWideMode(): boolean {
  try {
    return window.localStorage.getItem(WIDE_MODE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function readViewMode(): 'edit' | 'preview' {
  try {
    return window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'preview' ? 'preview' : 'edit'
  } catch {
    return 'edit'
  }
}

function downloadNoteFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const MEDIA_LABELS: Record<Exclude<FileKind, 'markdown' | 'text'>, MessageKey> = {
  video: 'media.video',
  pdf: 'media.pdf',
  epub: 'media.epub',
  image: 'media.binary',
  audio: 'media.binary',
  binary: 'media.binary',
}

/** Video, PDF and EPUB open as this placeholder until the players and readers arrive. */
function MediaPlaceholder({ path, kind }: { path: string; kind: Exclude<FileKind, 'markdown' | 'text'> }) {
  const { app, dispatchEditor, revealFile } = useApp()
  const editor = useStore(app.store, state => state.editor.groups)
  const documents = useStore(app.store, state => state.documents)
  const lastNote = useStore(app.store, state => state.media.lastNote)

  const openTabs = allTabs(editor)
  const isNoteTab = (tab: string): boolean => {
    if (tab === path || presetIdOfTab(tab) !== undefined) return false
    const docKind = documents.get(tab)?.kind ?? fileKind(tab)
    return docKind === 'markdown' || docKind === 'text'
  }
  const backNoteTarget =
    lastNote !== undefined && isNoteTab(lastNote) && openTabs.includes(lastNote)
      ? lastNote
      : openTabs.find(isNoteTab)

  const isBook = kind === 'pdf' || kind === 'epub'
  const m5 = isBook ? defaultBookReaderRegistry.readiness() : null

  return (
    <div className={styles['placeholder']} data-testid="media-placeholder">
      <div className={styles['card']}>
        <span className={styles['bigIcon']}>
          <FileIcon kind={kind} size={32} />
        </span>
        <p className={styles['fileName']}>{basename(path)}</p>
        <p className={styles['kind']}>{t(MEDIA_LABELS[kind])}</p>
        {isBook && <StatusBadge tone="unavailable">{t('common.unavailable')}</StatusBadge>}
        <p>{kind === 'binary' ? t('media.binaryHint') : t('media.preview')}</p>
        {isBook && (
          <p className={styles['kind']} data-testid="m5-readiness-hint">
            {t('media.bookGateHint', { engine: kind === 'pdf' ? 'pdf.js' : 'foliate-js' })}
            {m5 !== null && m5.missing.length > 0 ? ` (${m5.missing.join(' / ')})` : ''}
          </p>
        )}
        <div className={styles['placeholderActions']}>
          {backNoteTarget !== undefined && (
            <Button size="sm" variant="primary" onClick={() => dispatchEditor({ type: 'activate', tab: backNoteTarget })}>
              {t('media.backToNote', { name: basename(backNoteTarget) })}
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => revealFile(path)}>
            {t('media.revealInExplorer')}
          </Button>
        </div>
      </div>
    </div>
  )
}

function Breadcrumb({ path, onReveal }: { path: string; onReveal(target: string): void }) {
  const parts = path.split('/')
  if (parts.length <= 1) return null
  const dirs = parts.slice(0, -1)
  return (
    <nav className={styles['breadcrumb']} aria-label={t('editor.breadcrumb')}>
      {dirs.map((part, index) => {
        const dirPath = dirs.slice(0, index + 1).join('/')
        return (
          <Fragment key={`${index}:${part}`}>
            {index > 0 && <Icon name="chevron-right" size="xs" className={styles['crumbSep']} />}
            <button
              type="button"
              className={index === dirs.length - 1 ? `${styles['crumbBtn']} ${styles['crumbLast']}` : styles['crumbBtn']}
              title={t('doc.revealDir', { dir: dirPath })}
              onClick={() => onReveal(dirPath)}
            >
              {part}
            </button>
          </Fragment>
        )
      })}
    </nav>
  )
}

/** Shown above the editor when the file on disk and the buffer have drifted apart. */
function ExternalBanner({ path, entry }: { path: string; entry: DocEntry }) {
  const { docs, saveTab, closeTab, toast } = useApp()
  const confirm = useConfirm()
  const [previewOpen, setPreviewOpen] = useState(false)
  if (entry.external === 'none') return null
  const deleted = entry.external === 'deleted'
  const diskSnapshot = entry.conflictLatest?.state === 'file' ? entry.conflictLatest : null
  const onOverwrite = async (): Promise<void> => {
    const choice = await confirm({
      title: t('editor.conflict.overwriteConfirmTitle'),
      message: t('editor.conflict.overwriteConfirmMessage', { name: basename(path) }),
      confirmLabel: t('editor.conflict.overwriteConfirmAction'),
      danger: true,
    })
    if (choice !== 'confirm') return
    const outcome = await docs.save(path, true)
    if (outcome.result === 'error') toast(t('editor.saveFailed', { message: describeError(outcome.error) }), 'error')
  }
  return (
    <div className={styles['banner']} role="alert">
      <span className={styles['bannerText']}>{t(deleted ? 'editor.conflict.deletedMessage' : 'editor.conflict.message')}</span>
      {deleted ? (
        <>
          <button type="button" className={styles['bannerButton']} onClick={() => void saveTab(path)}>
            {t('editor.conflict.recreate')}
          </button>
          <button type="button" className={styles['bannerButton']} onClick={() => void closeTab(path)}>
            {t('common.close')}
          </button>
        </>
      ) : (
        <>
          {diskSnapshot !== null && (
            <button type="button" className={styles['bannerButton']} onClick={() => setPreviewOpen(open => !open)}>
              {t(previewOpen ? 'editor.conflict.hideDisk' : 'editor.conflict.viewDisk')}
            </button>
          )}
          <button
            type="button"
            className={styles['bannerButton']}
            onClick={() => {
              const doReload = () =>
                void docs.reload(path).then(ok => {
                  if (ok) {
                    setPreviewOpen(false)
                    toast(t('editor.reloaded', { name: basename(path) }), 'info')
                  } else {
                    toast(t('editor.conflict.reloadFailed', { name: basename(path) }), 'error')
                  }
                })
              if (!entry.dirty) {
                doReload()
                return
              }
              void confirm({
                title: t('doc.reloadTitle', { name: basename(path) }),
                message: t('doc.reloadMessage'),
                confirmLabel: t('doc.reloadConfirm'),
                danger: true,
              }).then(choice => {
                if (choice === 'confirm') doReload()
              })
            }}
          >
            {t('editor.conflict.reload')}
          </button>
          <button
            type="button"
            className={styles['bannerButton']}
            onClick={() => void onOverwrite()}
          >
            {t('editor.conflict.overwrite')}
          </button>
          <button type="button" className={styles['bannerButton']} onClick={() => docs.dismissExternal(path)}>
            {t('doc.later')}
          </button>
          {previewOpen && diskSnapshot !== null && (
            <div className={styles['diskPreview']} data-testid="conflict-disk-preview">
              {typeof diskSnapshot.content === 'string'
                ? <DiffView path={path} oldText={docs.getText(path) ?? entry.text} newText={diskSnapshot.content} maxLines={300} />
                : t('editor.conflict.diskMetadataOnly', { size: diskSnapshot.size })}
            </div>
          )}
        </>
      )}
    </div>
  )
}

function docSaveStatus(entry: DocEntry): { status: 'saved' | 'dirty' | 'saving' | 'conflict'; key: MessageKey; tone: StatusTone } {
  if (entry.external !== 'none') return { status: 'conflict', key: 'editor.status.conflict', tone: 'warning' }
  if (entry.saving) return { status: 'saving', key: 'editor.status.saving', tone: 'accent' }
  if (entry.dirty) return { status: 'dirty', key: 'editor.status.dirty', tone: 'neutral' }
  return { status: 'saved', key: 'editor.status.saved', tone: 'neutral' }
}



const WINDOW_ID_KEY = 'folio:window-id'
function getWindowId(): string {
  try {
    const existing = window.sessionStorage.getItem(WINDOW_ID_KEY)
    if (existing) return existing
    const created = `win-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    window.sessionStorage.setItem(WINDOW_ID_KEY, created)
    return created
  } catch {
    return `win-${Math.random().toString(36).slice(2, 8)}`
  }
}

export function DocumentView({ path, visible = true }: { path: string; visible?: boolean }) {
  const { app, runtime, docs, client, backend, workspaceId, workspaceStamp, layout, dispatchLayout, saveTab, openAnchor, openFile, revealFile, openSettings, consumeFocus, navigationSeq, activeTab, toast, pluginHost, pluginSnapshot, completionSettings, updateCompletionSettings, recentFiles, getEditor } = useApp()
  const entry = useStore(app.store, state => state.documents.get(path))
  const bookMaterial = useStore(app.store, state => state.media.index.byPath.get(path))
  const bookJump = useStore(app.store, state => state.media.bookJumps.get(path))
  const lastVideo = useStore(app.store, state => state.media.lastVideo)
  const materialsById = useStore(app.store, state => state.media.index.byId)
  const bookPositions = useStore(app.store, state => state.media.bookPositions)
  const [drawerTab, setDrawerTab] = useState<'sources' | 'history' | 'drafts' | null>(null)
  const [generateOpen, setGenerateOpen] = useState(false)
  const [pausedCompletionForDoc, setPausedCompletionForDoc] = useState(false)
  const [excludedSourceIds, setExcludedSourceIds] = useState<ReadonlySet<string>>(() => new Set())
  const [extraCompletionFiles, setExtraCompletionFiles] = useState<readonly CompletionExtraFile[]>([])

  const searchCompletionFiles = useCallback(async (query: string) => {
    if (workspaceStamp === null) return []
    const res = await client.request('files/suggest', {
      ...workspaceStamp,
      requestId: `cmp-fs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      q: query,
      limit: 30,
      recentPaths: [...recentFiles],
      openPaths: allTabs(getEditor()),
    })
    return res.rows
  }, [client, getEditor, recentFiles, workspaceStamp])

  const toggleExtraCompletionFile = useCallback((file: CompletionExtraFile) => {
    setExtraCompletionFiles(prev =>
      prev.some(item => item.path === file.path)
        ? prev.filter(item => item.path !== file.path)
        : [...prev, file],
    )
  }, [])

  // Silently register opened PDF/EPUB as a workspace material so folio://m/<id>?page|cfi works seamlessly.
  useEffect(() => {
    if ((entry?.kind !== 'pdf' && entry?.kind !== 'epub') || bookMaterial !== undefined) return
    void client.request('materials/register', { path }).then(
      () => app.media.reloadMaterials(),
      () => undefined,
    )
  }, [app.media, bookMaterial, client, entry?.kind, path])
  const [toolbarOpen, setToolbarOpen] = useState(false)
  const [outlineOpen, setOutlineOpen] = useState(false)
  const [wideMode, setWideMode] = useState(readWideMode)
  const [viewMode, setViewMode] = useState<'edit' | 'preview'>(readViewMode)
  const [moreMenuAt, setMoreMenuAt] = useState<{ x: number; y: number } | null>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const toggleWideMode = () => {
    setWideMode(prev => {
      const next = !prev
      try { window.localStorage.setItem(WIDE_MODE_STORAGE_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }
  const changeViewMode = (mode: 'edit' | 'preview') => {
    setViewMode(mode)
    try { window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode) } catch { /* ignore */ }
  }
  const windowIdRef = useRef(getWindowId())

  const askAgentAboutQuote = (quote: string) => {
    if (workspaceId === null) return
    const nextDraft = t('doc.askAgentQuote', { path, quote: quote.trim().slice(0, 600) })
    app.setComposerDraft(workspaceId, nextDraft)
    if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
  }

  // Periodic dirty draft snapshots are owned centrally by AppProvider so hidden/unmounted tabs are covered too (R0 P0).

  const activeStudy = useMemo<ActiveStudyContext>(() => {
    const vid = lastVideo
    const videoRow = vid !== undefined ? materialsById.get(vid.materialId) : undefined
    const video =
      vid !== undefined
        ? {
            materialId: vid.materialId,
            title: videoRow?.title ?? vid.title ?? vid.materialId,
            timeSec: vid.t,
          }
        : undefined
    const firstBookEntry = [...bookPositions.entries()][0]
    const book =
      firstBookEntry !== undefined
        ? {
            path: firstBookEntry[0],
            title: basename(firstBookEntry[0]),
            ...(firstBookEntry[1].page === undefined ? {} : { page: firstBookEntry[1].page }),
            ...(firstBookEntry[1].cfi === undefined ? {} : { section: firstBookEntry[1].cfi }),
          }
        : undefined
    return {
      ...(video === undefined ? {} : { video }),
      ...(book === undefined ? {} : { book }),
    }
  }, [bookPositions, lastVideo, materialsById])

  const completionGate = useMemo(
    () =>
      evaluateM3CompletionGate(backend?.features, {
        learningPortReady: true,
        singleTurnNoToolsVerified: backend?.singleTurnNoToolsVerified,
      }),
    [backend?.features, backend?.singleTurnNoToolsVerified],
  )

  const completionSources = useMemo(
    () =>
      describeCompletionSources({
        scope: completionSettings.scope,
        docName: basename(path),
        docText: entry?.text ?? '',
        study: activeStudy,
      }),
    [activeStudy, completionSettings.scope, entry?.text, path],
  )

  const completion = useMemo<CompletionExtensionOptions | undefined>(() => {
    if (backend === null) return undefined
    const cacheKey = `${completionSettings.scope}|${completionSettings.length}|${completionSettings.customMaxTokens ?? ''}|${activeStudy.video?.materialId ?? ''}|${activeStudy.book?.path ?? ''}|${[...excludedSourceIds].sort().join(',')}|${extraCompletionFiles.map(f => f.path).sort().join(',')}`
    return {
      enabled: completionSettings.enabled && !pausedCompletionForDoc,
      features: backend.features,
      learningPortReady: true,
      singleTurnNoToolsVerified: backend.singleTurnNoToolsVerified,
      mode: completionSettings.mode,
      debounceMs: completionSettings.debounceMs,
      inMathAndCode: completionSettings.inMathAndCode,
      cacheKey,
      fetchSuggestion: async ({ prefix, suffix, signal, onDelta }) => {
        const requestId = `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
        const onAbort = (): void => {
          client.send({ type: 'ai/cancel', requestId })
        }
        signal.addEventListener('abort', onAbort, { once: true })
        let accumulated = ''
        const unsubDelta = client.subscribe(event => {
          if (event.type === 'complete/delta' && event.requestId === requestId && !signal.aborted) {
            accumulated += event.text
            onDelta?.(accumulated)
          }
        })
        try {
          const docText = runtime.editors.liveEditors.get(path)?.state.doc.toString() ?? docs.getText(path) ?? entry?.text ?? ''
          const ctx = await assembleCompletionContext({
            scope: completionSettings.scope,
            docPath: path,
            docText,
            prefix,
            study: activeStudy,
            excludedSourceIds,
            extraFiles: extraCompletionFiles,
            getOpenDocText: targetPath =>
              runtime.editors.liveEditors.get(targetPath)?.state.doc.toString() ?? docs.getText(targetPath),
            client,
            stamp: workspaceStamp,
          })
          if (signal.aborted) return null
          const result = await client.request('ai/complete', {
            requestId,
            prefix,
            suffix,
            ...(ctx.pack === undefined ? {} : { pack: ctx.pack }),
            ...(ctx.candidates === undefined ? {} : { candidates: ctx.candidates }),
            maxTokens: maxTokensForLength(completionSettings.length, completionSettings.customMaxTokens),
          })
          return signal.aborted ? null : result.text
        } catch {
          return null
        } finally {
          unsubDelta()
          signal.removeEventListener('abort', onAbort)
        }
      },
    }
  }, [activeStudy, backend, client, completionSettings, docs, entry?.text, excludedSourceIds, extraCompletionFiles, path, pausedCompletionForDoc, runtime.editors.liveEditors, workspaceStamp])

  if (entry === undefined || entry.status === 'loading') {
    return <div className={styles['center']}>{t('editor.loading')}</div>
  }
  if (entry.status === 'error') {
    const tooLarge = entry.errorCode === 'too_large'
    return (
      <div className={styles['center']}>
        <Icon name="file-unknown" size="lg" />
        <p>{t('editor.loadFailed', { name: basename(path), message: describeError(new GatewayRequestError((entry.errorCode ?? 'internal') as never, entry.errorMessage ?? '')) })}</p>
        {!tooLarge && (
          <button type="button" className={styles['bannerButton']} onClick={() => docs.open(path)}>
            {t('common.retry')}
          </button>
        )}
      </div>
    )
  }
  if (entry.kind === 'video') return <VideoDocument key={entry.entryId} path={path} visible={visible} />
  if (entry.kind === 'pdf' || entry.kind === 'epub') {
    const readerAdapter = defaultBookReaderRegistry.resolve(entry.kind)
    if (readerAdapter !== undefined) {
      const ReaderComponent = readerAdapter.Component
      return (
        <ReaderComponent
          path={path}
          kind={entry.kind}
          workspaceId={workspaceId ?? undefined}
          materialId={bookMaterial?.id}
          initialPage={bookJump?.page}
          initialSection={bookJump?.section}
          onPositionChange={pos => app.media.setBookPosition(path, pos)}
          onOpenAnchor={anchor => openAnchor(anchor)}
          onAskAgent={askAgentAboutQuote}
          onExcerpt={markdown => {
            const target = app.store.getState().media.lastNote
            const targetView = target ? runtime.editors.liveEditors.get(target) : undefined
            if (target && targetView) {
              targetView.dispatch({ changes: { from: targetView.state.doc.length, insert: `\n${markdown}\n` } })
              toast(t('doc.excerptSaved', { name: basename(target) }), 'success')
              return true
            }
            if (target) {
              runtime.editors.pendingEditorInsert.queue(target, `\n${markdown}\n`)
              openFile(target)
              toast(t('doc.excerptSaved', { name: basename(target) }), 'success')
              return true
            }
            void navigator.clipboard?.writeText(markdown).then(
              () => toast(t('doc.excerptCopied'), 'info'),
              () => toast(t('doc.excerptOpenNoteFirst'), 'warning'),
            )
            return false
          }}
        />
      )
    }
    return <MediaPlaceholder path={path} kind={entry.kind} />
  }
  if (entry.kind === 'image') {
    const src = `/api/workspace-file?path=${encodeURIComponent(path)}`
    return (
      <div className={styles['center']} data-testid="image-viewer">
        <img src={src} alt={basename(path)} className={styles['mediaImage']} />
      </div>
    )
  }
  if (entry.kind === 'audio') {
    const src = `/api/workspace-file?path=${encodeURIComponent(path)}`
    return (
      <div className={styles['center']} data-testid="audio-viewer">
        <Icon name="file-video" size="lg" />
        <p>{basename(path)}</p>
        <audio controls src={src} className={styles['mediaAudio']} />
      </div>
    )
  }
  if (isMediaKind(entry.kind)) return <MediaPlaceholder path={path} kind={entry.kind as Exclude<FileKind, 'markdown' | 'text'>} />

  const saveState = docSaveStatus(entry)
  const showSourceCount = entry.kind === 'markdown'
  const isPreview = showSourceCount && viewMode === 'preview'
  const exportStem = basename(path).replace(/\.(?:md|markdown|txt)$/i, '') || 'note'
  const previewText = isPreview
    ? (runtime.editors.liveEditors.get(path)?.state.doc.toString() ?? docs.getText(path) ?? entry.text)
    : ''
  const moreMenuItems: MenuItem[] = [
    ...(showSourceCount
      ? [
          {
            label: isPreview ? t('doc.menu.toLive') : t('doc.menu.toPreview'),
            onSelect: () => changeViewMode(isPreview ? 'edit' : 'preview'),
          },
        ]
      : []),
    {
      label: t('doc.menu.aiGenerate'),
      onSelect: () => setGenerateOpen(true),
    },
    {
      label: drawerTab === 'history' ? t('doc.menu.hideHistory') : t('doc.menu.showHistory'),
      onSelect: () => setDrawerTab(prev => (prev === 'history' ? null : 'history')),
    },
    {
      label: toolbarOpen ? t('doc.menu.hideToolbar') : t('doc.menu.showToolbar'),
      onSelect: () => setToolbarOpen(open => !open),
    },
    {
      label: wideMode ? t('doc.menu.standardWidth') : t('doc.menu.wideWidth'),
      onSelect: toggleWideMode,
    },
    {
      label: t('doc.menu.exportMd'),
      separator: true,
      onSelect: () => {
        const text = runtime.editors.liveEditors.get(path)?.state.doc.toString() ?? entry.text
        downloadNoteFile(`${exportStem}.md`, text, 'text/markdown;charset=utf-8')
      },
    },
    {
      label: t('doc.menu.exportHtml'),
      onSelect: () => {
        const text = runtime.editors.liveEditors.get(path)?.state.doc.toString() ?? entry.text
        const html = renderSimpleMarkdownHtml(exportStem, text, path)
        downloadNoteFile(`${exportStem}.html`, html, 'text/html;charset=utf-8')
      },
    },
  ]

  const autoSaveText =
    saveState.status === 'conflict'
      ? t('doc.status.conflict')
      : saveState.status === 'saving'
        ? t('doc.status.saving')
        : saveState.status === 'dirty'
          ? t('doc.status.dirty')
          : t('doc.status.saved')

  return (
    <div className={styles['document']}>
      <ExternalBanner path={path} entry={entry} />
      <div className={styles['headerBar']}>
        <Breadcrumb path={path} onReveal={revealFile} />
        <div className={styles['headerActions']}>
          {/* Progressive disclosure: silent when saved; show status pill only when dirty/saving/conflict */}
          {saveState.status !== 'saved' && (
            <StatusBadge
              tone={saveState.tone}
              dot
              className={styles['saveStatus']}
              data-status={saveState.status}
              data-testid="doc-save-status"
            >
              <span className={styles['headerLabel']}>{autoSaveText}</span>
            </StatusBadge>
          )}
          {showSourceCount && (
            <>
              {!isPreview && (
                <CompletionStatusPill
                  settings={completionSettings}
                  ready={completionGate.ready}
                  unavailableReason={completionGate.reason}
                  pausedForDoc={pausedCompletionForDoc}
                  currentDocPath={path}
                  sources={completionSources}
                  excludedSourceIds={excludedSourceIds}
                  extraFiles={extraCompletionFiles}
                  onUpdateSettings={updateCompletionSettings}
                  onTogglePauseForDoc={() => setPausedCompletionForDoc(prev => !prev)}
                  onToggleExcludeSource={sourceId =>
                    setExcludedSourceIds(prev => {
                      const next = new Set(prev)
                      if (next.has(sourceId)) next.delete(sourceId)
                      else next.add(sourceId)
                      return next
                    })
                  }
                  onToggleExtraFile={toggleExtraCompletionFile}
                  onSearchFiles={workspaceStamp !== null ? searchCompletionFiles : undefined}
                  onOpenSettings={() => {
                    app.setSettingsSection('workspace')
                    openSettings()
                  }}
                />
              )}
              <IconButton
                label={t('doc.backlinks')}
                data-testid="doc-sources-btn"
                aria-pressed={drawerTab === 'sources'}
                active={drawerTab === 'sources'}
                icon={<Icon name="link" size="sm" />}
                onClick={() => setDrawerTab(prev => (prev === 'sources' ? null : 'sources'))}
              />
              {!isPreview && (
                <IconButton
                  label={t('doc.outline')}
                  data-testid="editor-outline-toggle"
                  aria-pressed={outlineOpen}
                  active={outlineOpen}
                  icon={<Icon name="outline" size="sm" />}
                  onClick={() => setOutlineOpen(open => !open)}
                />
              )}
              <IconButton
                ref={moreBtnRef}
                label={t('doc.pageOptionsTitle')}
                data-testid="doc-more-btn"
                aria-haspopup="menu"
                aria-expanded={moreMenuAt !== null}
                icon={<Icon name="more" size="sm" />}
                onClick={event => {
                  const rect = event.currentTarget.getBoundingClientRect()
                  setMoreMenuAt({ x: Math.max(8, rect.right - 196), y: rect.bottom + 4 })
                }}
              />
            </>
          )}
          {pluginSnapshot.editorActions
            .filter(act => act.kinds.includes(entry.kind === 'markdown' ? 'markdown' : 'text'))
            .map(act => (
              <Button
                key={`${act.pluginId}:${act.actionId}`}
                size="sm"
                variant="ghost"
                data-testid={`plugin-action-${act.pluginId}-${act.actionId}`}
                onClick={() => void pluginHost.runCommand(act.pluginId, act.commandId).catch(err => toast(describeError(err), 'error'))}
              >
                {act.title}
              </Button>
            ))}
        </div>
      </div>
      {moreMenuAt !== null && (
        <ContextMenu
          x={moreMenuAt.x}
          y={moreMenuAt.y}
          label={t('doc.pageOptions')}
          items={moreMenuItems}
          onClose={() => {
            setMoreMenuAt(null)
            moreBtnRef.current?.focus()
          }}
        />
      )}
      <div className={styles['documentBody']}>
        {isPreview && (
          <MarkdownPreview
            text={previewText}
            docPath={path}
            wideMode={wideMode}
            onOpenAnchor={anchor => openAnchor(anchor)}
          />
        )}
        <div style={{ display: isPreview ? 'none' : 'contents' }} aria-hidden={isPreview || undefined}>
          <MarkdownEditor
            key={`${entry.entryId}:${path}`}
            path={path}
            entry={entry}
            docs={docs}
            editors={runtime.editors}
            markdown={entry.kind === 'markdown'}
            consumeFocus={consumeFocus}
            navigationSeq={navigationSeq}
            completion={completion}
            toolbarOpen={toolbarOpen}
            onToggleToolbar={() => setToolbarOpen(open => !open)}
            outlineOpen={outlineOpen}
            onToggleOutline={() => setOutlineOpen(open => !open)}
            wideMode={wideMode}
            onSave={() => void saveTab(path, 'manual')}
            onCursor={position => {
              // Only the focused group's editor drives the status bar.
              if (activeTab === path && docs.get(path)?.entryId === entry.entryId) app.setCursor(position)
            }}
            onOpenAnchor={anchor => openAnchor(anchor)}
            onAskAgent={askAgentAboutQuote}
            onRunAiPrompt={prompt => {
              if (workspaceId === null) return
              app.setComposerDraft(workspaceId, `@${path}\n${prompt}`)
              if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
            }}
          />
        </div>
        {generateOpen && (
          <NoteGenerateModal targetPath={path} onClose={() => setGenerateOpen(false)} />
        )}
        {drawerTab !== null && (
          <NoteSourcesDrawer
            notePath={path}
            noteDirty={entry.dirty}
            diskText={entry.text}
            diskMtimeMs={entry.mtimeMs}
            overlayText={entry.dirty ? docs.getText(path) : undefined}
            initialTab={drawerTab}
            windowId={windowIdRef.current}
            onJumpToSource={hit => {
              if (hit.kind === 'video') {
                openAnchor({ kind: 'time', materialId: hit.targetId, t: hit.startSec ?? 0, ...(hit.endSec === undefined ? {} : { end: hit.endSec }) })
              } else if (hit.path !== undefined) {
                openFile(hit.path)
              }
            }}
            onRestored={() => void docs.reload(path)}
            onApplyDraft={text => {
              const view = runtime.editors.liveEditors.get(path)
              if (view) {
                view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } })
                docs.setDirty(path, true)
              }
            }}
            onClose={() => setDrawerTab(null)}
          />
        )}
      </div>
    </div>
  )
}
