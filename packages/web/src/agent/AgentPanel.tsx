import { Icon } from '../ui/Icon.tsx'
import type { ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import type { ConversationListRow } from '@folio/protocol'
import { formatTimestamp } from '@folio/shared'
import type { ConfigOption } from '../gateway/types.ts'
import { DEFAULT_CHAT_PRESET_ID } from '@folio/shared'
import { useApp } from '../app/AppContext.tsx'
import { describeError } from '../lib/errors.ts'
import { basename, fileKind } from '../lib/files.ts'
import { readJson, removeKey, writeJson } from '../lib/storage.ts'
import { t } from '../i18n/index.ts'
import { allTabs } from '../state/editorGroups.ts'
import { LAYOUT_LIMITS } from '../state/layout.ts'
import type { ChatTimeNode } from '../state/appStore.ts'

const EMPTY_TIME_NODES: readonly ChatTimeNode[] = []
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { IconButton } from '../ui/IconButton.tsx'
import { ResizeHandle } from '../ui/ResizeHandle.tsx'
import { AgentPopover } from './AgentPopover.tsx'
import { Composer } from './Composer.tsx'
import type { SlashCommandItem } from './Composer.tsx'
import { ConversationHistory } from './ConversationHistory.tsx'
import { MessageList } from './MessageList.tsx'
import { effortSelect, modelSelect, presetSelect } from './config.ts'
import { useChat, useReaderContext } from './useChat.ts'
import { readerContextFullText, readerContextSummary } from './readerSummary.ts'
import styles from './AgentPanel.module.css'

interface LearningPresetOption {
  id: string
  name: string
  description?: string
}

const ACTIVE_CONV_KEY_PREFIX = 'wb.activeConv.v1.'

function readSavedActiveConvId(workspaceId: string): string | null {
  const raw = readJson(`${ACTIVE_CONV_KEY_PREFIX}${workspaceId}`)
  return typeof raw === 'string' && raw.trim() !== '' ? raw : null
}

function writeSavedActiveConvId(workspaceId: string, conversationId: string): void {
  writeJson(`${ACTIVE_CONV_KEY_PREFIX}${workspaceId}`, conversationId)
}

function clearSavedActiveConvId(workspaceId: string): void {
  removeKey(`${ACTIVE_CONV_KEY_PREFIX}${workspaceId}`)
}

function isExpiredSessionError(message: string): boolean {
  return /unknown session|session not found|thread not found|requires (?:an idle, )?(?:a )?persisted session|had no messages yet/i.test(message)
}

export function AgentPanel() {
  const {
    app,
    runtime,
    openFile,
    workspaceId,
    workspacePath,
    layout,
    dispatchLayout,
    client,
    connection,
    backend,
    trust,
    workspaceStamp,
    activeFile,
    openAnchor,
    toast,
    openSettings,
    shellView,
    videoChatAutoSwitch,
    attachReader,
    setAttachReader,
    recoveredConversation,
    persistActiveConversationId,
    activeConversationId,
    setActiveConversationId,
    recentFiles,
    getEditor,
    pluginHost,
    pluginSnapshot,
  } = useApp()
  const restoreKey =
    workspaceStamp === null
      ? null
      : `${workspaceStamp.workspaceId}:${workspaceStamp.workspaceEpoch}:${workspaceStamp.backendInstanceId}`
  const [restoredKey, setRestoredKey] = useState<string | null>(null)
  const deferAutoCreate =
    restoreKey !== null
    && restoredKey !== restoreKey
    && connection === 'open'
    && trust === 'trusted'
    && shellView === 'workbench'
    && backend?.status === 'running'
  const { state, send, cancel, answerPermission, decideProposal, setPreset, setModel, setEffort, backendRunning } = useChat({ deferAutoCreate })
  const materials = useStore(app.store, s => s.media.index)
  const timeNodeKey = app.chatTimeNodeKey(workspaceId, activeConversationId)
  const timeNodes = useStore(app.store, s => s.chatTimeNodes[timeNodeKey] ?? EMPTY_TIME_NODES)
  const confirm = useConfirm()
  const panelRef = useRef<HTMLElement>(null)
  const [folioPresets, setFolioPresets] = useState<LearningPresetOption[]>([])
  const [activeFolioPreset, setActiveFolioPreset] = useState<string>(DEFAULT_CHAT_PRESET_ID)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [scopeOpen, setScopeOpen] = useState(false)
  const [scopedPaths, setScopedPaths] = useState<string[]>([])
  const [collections, setCollections] = useState<{ id: string; name: string; paths: string[] }[]>([])
  const [collectionDraft, setCollectionDraft] = useState('')
  const scopeBtnRef = useRef<HTMLButtonElement>(null)
  const materialMap = useStore(app.store, s => s.media.index.byId)
  const [convTitle, setConvTitle] = useState<string | null>(null)

  useEffect(() => {
    if (!scopeOpen || connection !== 'open') return
    void client.request('collections/list', {}).then(
      res => setCollections(res.collections),
      () => undefined,
    )
  }, [client, connection, scopeOpen])
  const [convError, setConvError] = useState<{ conversationId: string; title: string; message: string } | null>(null)
  const convErrorRef = useRef(convError)
  convErrorRef.current = convError
  const [convRetryTick, setConvRetryTick] = useState(0)
  const lastHandledRetryTickRef = useRef(0)
  const activationSeqRef = useRef(0)
  const currentConvIdRef = useRef<string | null>(activeConversationId)
  currentConvIdRef.current = activeConversationId
  const lastBoundVideoRef = useRef<string | null>(null)
  const activeConvSourceRef = useRef<'none' | 'video' | 'manual'>('none')

  const activateConversation = useCallback(async (conversationId: string, title: string, replay?: boolean, resetSession = false) => {
    const stamp = workspaceStamp
    if (stamp === null) return
    const prevId = currentConvIdRef.current
    const seq = ++activationSeqRef.current
    const wantReplay = resetSession ? false : (replay ?? !app.hasConversationItems(conversationId))
    if (prevId !== null && prevId !== conversationId) {
      void client.request('conversation/detach', {
        ...stamp,
        requestId: `det-${seq}`,
        conversationId: prevId,
        seq,
      }).catch(() => undefined)
    }
    setActiveConversationId(conversationId)
    setConvTitle(title)
    setConvError(null)
    const finishReplay = wantReplay ? app.beginConversationReplay() : undefined
    try {
      const res = await client.request('conversation/activate', {
        ...stamp,
        requestId: `act-${seq}`,
        conversationId,
        seq,
        visible: layout.agentOpen,
        replay: wantReplay,
        ...(resetSession ? { resetSession: true } : {}),
      })
      if (seq !== activationSeqRef.current) {
        finishReplay?.()
        return
      }
      if (res.state === 'ready') {
        const replayedUpdates = finishReplay?.(res.sessionId) ?? []
        writeSavedActiveConvId(stamp.workspaceId, conversationId)
        persistActiveConversationId(conversationId)
        app.activateConversationState(conversationId, res.sessionId, res.configOptions as ConfigOption[], {
          incompleteReplay: res.incompleteReplay,
          ...(replayedUpdates.length > 0 ? { replayedUpdates } : {}),
        })
      } else if (res.state === 'needs_attention') {
        finishReplay?.()
        app.activateConversationState(conversationId, null)
        setConvError({ conversationId, title, message: res.message ?? res.reason ?? t('agent.convErrorDefault') })
      } else {
        finishReplay?.()
        if (!layout.agentOpen) lastBoundVideoRef.current = null
        app.activateConversationState(conversationId, null)
      }
    } catch (cause) {
      finishReplay?.()
      if (seq !== activationSeqRef.current) return
      setConvError({ conversationId, title, message: describeError(cause) })
    }
  }, [app, client, layout.agentOpen, persistActiveConversationId, setActiveConversationId, workspaceStamp])

  // Restore the last active (or most recent prompted) conversation after a restart/reload
  // when not opening directly onto a video managed by `videoChatAutoSwitch`.
  useEffect(() => {
    if (
      restoreKey === null
      || restoredKey === restoreKey
      || recoveredConversation?.stampKey !== restoreKey
      || connection !== 'open'
      || trust !== 'trusted'
      || workspaceStamp === null
      || shellView !== 'workbench'
      || !backendRunning
    ) {
      return
    }
    if (
      currentConvIdRef.current !== null
      || (videoChatAutoSwitch && activeFile !== null && fileKind(activeFile) === 'video')
    ) {
      setRestoredKey(restoreKey)
      return
    }
    let cancelled = false
    const stamp = workspaceStamp
    const serverRecovered = recoveredConversation
    void client
      .request('conversation/list', {
        ...stamp,
        requestId: `restore-${Date.now()}`,
        q: '',
        limit: 20,
      })
      .then(res => {
        if (cancelled) return
        if (currentConvIdRef.current === null) {
          const savedId = serverRecovered.authoritative
            ? serverRecovered.conversationId
            : (serverRecovered.conversationId ?? readSavedActiveConvId(stamp.workspaceId))
          const savedMatch = savedId === null
            ? undefined
            : res.rows.find(r => r.conversation.id === savedId && r.conversation.state !== 'archived' && r.conversation.sessionId !== undefined)
          const recentPrompted = res.rows.find(
            r => r.conversation.state !== 'archived' && r.conversation.sessionId !== undefined && r.conversation.hasPrompted === true,
          )
          const target = savedMatch ?? recentPrompted
          if (target !== undefined) {
            if (target.video) {
              lastBoundVideoRef.current = `${stamp.workspaceId}:${target.video.materialId}`
              activeConvSourceRef.current = 'video'
            } else {
              activeConvSourceRef.current = 'manual'
            }
            void activateConversation(target.conversation.id, target.conversation.title)
          }
        }
        setRestoredKey(restoreKey)
      })
      .catch(() => {
        if (!cancelled) setRestoredKey(restoreKey)
      })
    return () => {
      cancelled = true
    }
  }, [
    activateConversation,
    activeFile,
    backendRunning,
    client,
    connection,
    recoveredConversation,
    restoreKey,
    restoredKey,
    shellView,
    trust,
    videoChatAutoSwitch,
    workspaceStamp,
  ])

  useEffect(() => {
    if (
      !videoChatAutoSwitch ||
      connection !== 'open' ||
      trust !== 'trusted' ||
      workspaceStamp === null ||
      shellView !== 'workbench' ||
      activeFile === null ||
      fileKind(activeFile) !== 'video'
    ) {
      return
    }
    const mat = materials.byPath.get(activeFile)
    if (mat === undefined) return
    const key = `${workspaceStamp.workspaceId}:${mat.id}`
    const retryTriggered = convRetryTick !== lastHandledRetryTickRef.current
    if (!retryTriggered) {
      if (lastBoundVideoRef.current === key) return
      const currentChat = app.store.getState().chat
      const hasPendingPermission = currentChat.items.some(item => item.type === 'permission' && item.state !== 'resolved')
      // Never hijack an in-flight turn, pending approval, manually chosen conversation, or
      // active reader conversation with messages merely because focus moved to a video pane.
      if (currentChat.running || hasPendingPermission) return
      if (activeConvSourceRef.current === 'manual') return
      if (currentConvIdRef.current === null && currentChat.items.length > 0) return
    }
    lastHandledRetryTickRef.current = convRetryTick
    lastBoundVideoRef.current = key
    const seq = ++activationSeqRef.current
    void client
      .request('conversation/resolveVideo', {
        ...workspaceStamp,
        requestId: `rv-${seq}`,
        materialId: mat.id,
        sourceVersion: mat.fingerprint,
        title: mat.title,
        path: mat.path,
      })
      .then(resolved => {
        if (seq !== activationSeqRef.current) return
        if (
          !retryTriggered
          && resolved.conversation.id === currentConvIdRef.current
          && app.store.getState().chat.phase === 'ready'
          && convErrorRef.current === null
        ) {
          activeConvSourceRef.current = 'video'
          return
        }
        activeConvSourceRef.current = 'video'
        void activateConversation(resolved.conversation.id, resolved.conversation.title)
      })
      .catch(cause => {
        if (seq !== activationSeqRef.current) return
        toast(describeError(cause), 'error')
      })
  }, [
    activateConversation,
    activeFile,
    app,
    client,
    connection,
    convRetryTick,
    materials,
    shellView,
    toast,
    trust,
    videoChatAutoSwitch,
    workspaceStamp,
  ])

  useEffect(() => {
    lastBoundVideoRef.current = null
    activeConvSourceRef.current = 'none'
    lastHandledRetryTickRef.current = 0
    setConvRetryTick(0)
    setConvTitle(null)
    setConvError(null)
  }, [workspaceId])

  const backendPreset = presetSelect(state.configOptions)

  const createOrdinaryConversation = useCallback(async () => {
    if (workspaceStamp === null) {
      app.newSession(app.chat, backendPreset === undefined && folioPresets.length > 0 ? activeFolioPreset : undefined)
      return
    }
    try {
      const created = await client.request('conversation/create', {
        ...workspaceStamp,
        requestId: `cc-${Date.now()}`,
        title: t('agent.newConversation'),
      })
      setHistoryOpen(false)
      activeConvSourceRef.current = 'manual'
      await activateConversation(created.conversation.id, created.conversation.title, false)
    } catch (cause) {
      toast(describeError(cause), 'error')
    }
  }, [activateConversation, activeFolioPreset, app, backendPreset, client, folioPresets.length, toast, workspaceStamp])

  const selectHistoryRow = useCallback((row: ConversationListRow) => {
    setHistoryOpen(false)
    if (row.video && workspaceId !== null) {
      lastBoundVideoRef.current = `${workspaceId}:${row.video.materialId}`
      activeConvSourceRef.current = 'video'
    } else {
      activeConvSourceRef.current = 'manual'
    }
    void activateConversation(row.conversation.id, row.conversation.title)
  }, [activateConversation, workspaceId])

  const suggestFiles = useCallback(async (query: string) => {
    if (workspaceStamp === null) return []
    const res = await client.request('files/suggest', {
      ...workspaceStamp,
      requestId: `fs-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      q: query,
      limit: 20,
      recentPaths: [...recentFiles],
      openPaths: allTabs(getEditor()),
    })
    return res.rows
  }, [client, getEditor, recentFiles, workspaceStamp])

  const activeReader = useReaderContext(activeFile, true)
  const { agent } = LAYOUT_LIMITS
  const models = modelSelect(state.configOptions)
  const efforts = effortSelect(state.configOptions)
  const ready = convError === null && state.phase === 'ready' && backendRunning && app.chat.isCurrent() && !app.chat.needsRecovery()
  const status = backend?.status ?? 'stopped'
  const needsSetup = backend?.authRequired === true || status === 'crashed'

  useEffect(() => {
    if (connection !== 'open' || backendPreset !== undefined) return
    let cancelled = false
    void client
      .request('learning/presets/list', { kind: 'chat' })
      .then(result => {
        if (cancelled) return
        const mapped: LearningPresetOption[] = result.presets.map(p => ({
          id: p.id,
          name: p.name,
          ...(p.description === undefined || p.description === '' ? {} : { description: p.description }),
        }))
        setFolioPresets(mapped)
        if (mapped.length > 0 && !mapped.some(p => p.id === activeFolioPreset)) {
          setActiveFolioPreset(mapped[0]!.id)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [activeFolioPreset, backendPreset, client, connection])

  const copy = useCallback((text: string) => {
    return navigator.clipboard.writeText(text).then(
      () => true,
      () => { toast(t('agent.copyFailed'), 'error'); return false },
    )
  }, [toast])

  const restartBackend = (): void => {
    client.request('backend/restart', {}).catch((error: unknown) => toast(describeError(error), 'error'))
  }

  const handleFolioPresetChange = async (nextId: string): Promise<void> => {
    if (nextId === activeFolioPreset || state.running) return
    const targetName = folioPresets.find(p => p.id === nextId)?.name ?? nextId
    if (state.items.length > 0) {
      const choice = await confirm({
        title: t('agent.preset.switchConfirmTitle'),
        message: t('agent.preset.switchConfirmMessage', { name: targetName }),
        confirmLabel: t('agent.preset.switchConfirmAction'),
      })
      if (choice !== 'confirm') return
    }
    setActiveFolioPreset(nextId)
    app.newSession(app.chat, nextId)
  }

  const resolvedPreset =
    backendPreset !== undefined
      ? {
          label: t('agent.presetLabel'),
          testId: 'preset-select',
          value: backendPreset.currentValue,
          choices: backendPreset.choices.map(c => ({
            value: c.value,
            name: c.name,
            ...(c.description === null ? {} : { title: c.description }),
          })),
          disabled: !ready || state.running,
          onChange: (value: string) => void setPreset(value),
        }
      : folioPresets.length > 0
        ? {
            label: t('agent.presetLabel'),
            testId: 'preset-select',
            value: activeFolioPreset,
            choices: folioPresets.map(p => ({
              value: p.id,
              name: p.name,
              ...(p.description === undefined ? {} : { title: p.description }),
            })),
            disabled: !ready || state.running,
            onChange: (value: string) => void handleFolioPresetChange(value),
          }
        : undefined

  let notice: ReactNode = null
  if (!backendRunning) {
    notice = (
      <div className={styles['notice']} role="status" data-testid="agent-unavailable">
        <p>
          {backend?.error !== undefined && backend.error !== ''
            ? backend.error
            : t(status === 'starting' ? 'agent.unavailable.starting' : status === 'crashed' ? 'agent.unavailable.crashed' : 'agent.unavailable.stopped')}
        </p>
        {status !== 'starting' && (
          <p className={styles['localHint']} data-testid="agent-local-mode-hint">
            {t('agent.localModeHint')}
          </p>
        )}
        {status !== 'starting' && (
          <div className={styles['noticeActions']}>
            <Button size="sm" icon={<Icon name="redo" size="xs" />} onClick={restartBackend}>
              {t('agent.restart')}
            </Button>
            {needsSetup && (
              <Button size="sm" variant="secondary" onClick={openSettings}>
                {t('agent.openSettingsLogin')}
              </Button>
            )}
          </div>
        )}
      </div>
    )
  } else if (convError !== null) {
    const expired = isExpiredSessionError(convError.message)
    notice = (
      <div className={styles['notice']} role="alert" data-testid="conversation-needs-attention">
        <p>
          {expired
            ? t('agent.convExpired', { title: convError.title })
            : t('agent.convResumeFailed', { title: convError.title, message: convError.message })}
        </p>
        <div className={styles['noticeActions']}>
          <Button size="sm" onClick={() => void activateConversation(convError.conversationId, convError.title, undefined, expired)}>
            {t('common.retry')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setHistoryOpen(true)}>
            {t('agent.viewHistory')}
          </Button>
        </div>
      </div>
    )
  } else if (state.phase === 'failed') {
    notice = (
      <div className={styles['notice']} role="alert">
        <p>{t('agent.sessionFailed', { message: state.sessionError ?? '' })}</p>
        <Button
          size="sm"
          onClick={() => {
            if (activeFile !== null && fileKind(activeFile) === 'video') setConvRetryTick(n => n + 1)
            else void createOrdinaryConversation()
          }}
        >
          {t('common.retry')}
        </Button>
      </div>
    )
  } else if (state.phase !== 'ready') {
    notice = (
      <div className={styles['notice']} role="status">
        <p>{t('agent.creating')}</p>
      </div>
    )
  }

  const slashCommands = useMemo<SlashCommandItem[]>(() => (
    pluginSnapshot.commands.map(cmd => ({
      id: `${cmd.pluginId}:${cmd.commandId}`,
      title: cmd.title,
      ...(cmd.description === undefined ? {} : { description: cmd.description }),
      ...(cmd.shortcut === undefined ? {} : { shortcut: cmd.shortcut }),
      run: () => void pluginHost.runCommand(cmd.pluginId, cmd.commandId).catch(err => toast(describeError(err), 'error')),
    }))
  ), [pluginHost, pluginSnapshot.commands, toast])

  const activeKind = activeFile !== null ? fileKind(activeFile) : null
  const activeIsVideo = activeKind === 'video'
  const activeIsBook = activeKind === 'pdf' || activeKind === 'epub'
  const activeVideoMaterialId = activeIsVideo ? activeReader?.materialId : undefined
  const activeVideoTime = activeIsVideo ? activeReader?.position?.t : undefined
  const currentVideoClock =
    activeVideoMaterialId !== undefined && activeVideoTime !== undefined
      ? formatTimestamp(activeVideoTime)
      : undefined
  const emptyPrompts = activeIsVideo
    ? [t('agent.chip.video1'), t('agent.chip.video2'), t('agent.chip.video3')]
    : activeIsBook
      ? [t('agent.chip.book1'), t('agent.chip.book2'), t('agent.chip.book3')]
      : activeFile !== null
        ? [t('agent.chip.note1'), t('agent.chip.note2'), t('agent.chip.note3')]
        : [t('agent.chip.default1'), t('agent.chip.default2'), t('agent.chip.default3')]

  const saveReplyToNote = useCallback(
    (markdown: string) => {
      const target =
        activeFile !== null && (fileKind(activeFile) === 'markdown' || fileKind(activeFile) === 'text')
          ? activeFile
          : app.store.getState().media.lastNote
      if (!target) {
        void copy(markdown)
        toast(t('agent.noOpenNoteCopied'), 'info')
        return
      }
      const block = `\n\n${markdown.trim()}\n`
      const view = runtime.editors.liveEditors.get(target)
      if (view) {
        view.dispatch({ changes: { from: view.state.doc.length, insert: block } })
        toast(t('agent.savedToNote', { name: basename(target) }), 'success')
        return
      }
      runtime.editors.pendingEditorInsert.queue(target, block)
      openFile(target)
      toast(t('agent.savedToNote', { name: basename(target) }), 'success')
    },
    [activeFile, app.store, copy, openFile, runtime.editors, toast],
  )

  const sendWithScope = useCallback(
    (text: string, options: Parameters<typeof send>[1] = {}) => {
      const prefix =
        scopedPaths.length > 0
          ? t('agent2.store.scopeNotice', { sources: scopedPaths.map(p => `@${p}`).join(', ') })
          : ''
      const nextText = prefix !== '' ? (text.trim() !== '' ? `${prefix}\n\n${text}` : prefix) : text
      return send(nextText, options)
    },
    [scopedPaths, send],
  )

  const imageSupported = backend?.status === 'running' ? backend.capabilities?.promptCapabilities?.image === true : true
  const imageUnsupportedReason = t('agent.composer.imageUnsupported')

  const displayTitle = convTitle ?? t('agent.title')
  const isBoundVideo = convTitle !== null && activeIsVideo

  return (
    <>
      {layout.agentOpen && (
        <ResizeHandle
          label={t('layout.resizeAgent')}
          value={layout.agentWidth}
          min={agent.min}
          max={agent.max}
          step={16}
          direction={-1}
          onChange={width => dispatchLayout({ type: 'agentWidth', width })}
          valueText={width => t('layout.pixels', { n: Math.round(width) })}
        />
      )}
      <aside ref={panelRef} className={styles['panel']} style={{ width: layout.agentWidth }} hidden={!layout.agentOpen} aria-label={t('agent.title')}>
        <div className={styles['header']}>
          {historyOpen ? (
            <>
              <div className={styles['headLeft']}>
                <IconButton label={t('agent.backToChat')} icon={<Icon name="arrow-left" size="sm" />} onClick={() => setHistoryOpen(false)} />
                <span>{t('agent.history')}</span>
              </div>
              <span />
            </>
          ) : (
            <>
              <button
                type="button"
                className={styles['convBtn']}
                data-testid="active-conversation-title"
                title={convTitle ?? t('agent.title')}
                onClick={() => setHistoryOpen(true)}
              >
                {isBoundVideo && <span className={styles['convDot']} aria-hidden />}
                <span className={styles['convName']}>{displayTitle}</span>
                <Icon name="chevron-down" size="xs" />
              </button>
              <div className={styles['headActs']}>
                <IconButton
                  ref={scopeBtnRef}
                  label={scopedPaths.length > 0 ? t('agent.scopeSelected', { count: scopedPaths.length }) : t('agent.scopeSet')}
                  data-testid="agent-source-scope-btn"
                  active={scopeOpen || scopedPaths.length > 0}
                  disabled={connection !== 'open'}
                  icon={<Icon name="library" size="sm" />}
                  onClick={() => setScopeOpen(open => !open)}
                />
                <IconButton
                  label={t('agent.history')}
                  data-testid="open-conversation-history"
                  disabled={connection !== 'open'}
                  icon={<Icon name="history" size="sm" />}
                  onClick={() => setHistoryOpen(true)}
                />
                <IconButton
                  label={t('agent.newSession')}
                  disabled={!backendRunning || state.phase === 'creating'}
                  icon={<Icon name="plus" size="sm" />}
                  onClick={() => void createOrdinaryConversation()}
                />
              </div>
            </>
          )}
        </div>

        {historyOpen && (
          <ConversationHistory
            activeId={activeConversationId}
            draftIds={workspaceId === null ? new Set() : app.conversationDraftIds(workspaceId)}
            onSelect={selectHistoryRow}
            onDeleted={id => {
              if (workspaceId !== null && readSavedActiveConvId(workspaceId) === id) {
                clearSavedActiveConvId(workspaceId)
              }
              if (id === activeConversationId || recoveredConversation?.conversationId === id) {
                persistActiveConversationId(null)
              }
              if (id === activeConversationId) {
                setActiveConversationId(null)
                setConvTitle(null)
                setConvError(null)
                lastBoundVideoRef.current = null
                activeConvSourceRef.current = 'none'
                app.activateConversationState(id, null)
              }
            }}
            onBack={() => setHistoryOpen(false)}
          />
        )}

        <div style={{ display: historyOpen ? 'none' : 'contents' }} aria-hidden={historyOpen || undefined}>
          {notice}

          {state.items.length === 0 && ready ? (
            <div className={styles['empty']}>
              <div className={styles['emptyOrb']}>
                <Icon name="ai" size="md" />
              </div>
              <div className={styles['emptyHead']}>
                <p className={styles['emptyTitle']}>{t('agent.empty.title')}</p>
                <p className={styles['emptySub']}>
                  {activeFile === null ? t('agent.empty.noFileHint') : t('agent.empty.hint')}
                </p>
              </div>
              <div className={styles['promptList']}>
                {emptyPrompts.map(prompt => (
                  <button
                    key={prompt}
                    type="button"
                    className={styles['promptChip']}
                    disabled={!ready || state.running}
                    onClick={() => void sendWithScope(prompt, { attachReader })}
                  >
                    <span>{prompt}</span>
                    <Icon name="chevron-right" size="xs" />
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <MessageList
              key={activeConversationId ?? '__none__'}
              items={state.items}
              running={state.running}
              onOpenAnchor={anchor => openAnchor(anchor)}
              onAnswer={answerPermission}
              onDecideProposal={(proposalId, decision) => void decideProposal(proposalId, decision)}
              workspacePath={workspacePath}
              onReview={path => void send(t('permission.reviewPrompt', { path }), { attachReader: false })}
              onCopy={copy}
              onSaveToNote={saveReplyToNote}
              onRegenerate={item => {
                if (item.snapshot !== undefined) {
                  void send(item.snapshot.text, {
                    ...(item.snapshot.images !== undefined ? { images: item.snapshot.images } : {}),
                    ...(item.snapshot.mentions !== undefined ? { mentions: item.snapshot.mentions } : {}),
                    ...(item.snapshot.timeNodes !== undefined ? { timeNodes: item.snapshot.timeNodes } : {}),
                    ...(item.snapshot.scopedPaths !== undefined ? { scopedPaths: item.snapshot.scopedPaths } : {}),
                    readerContextOverride: item.snapshot.readerContext ?? null,
                  })
                  return
                }
                void sendWithScope(item.text, {
                  attachReader,
                  ...(item.images !== undefined && item.images.length > 0 ? { images: item.images } : {}),
                })
              }}
              setupLink={needsSetup}
              onOpenSettings={openSettings}
            />
          )}

          <Composer
            ready={ready}
            canDraft={state.items.length > 0 || state.sessionId !== null || activeConversationId !== null}
            running={state.running}
            boundaryRef={panelRef}
            model={models === undefined ? undefined : {
              label: t('agent.modelLabel'),
              testId: 'model-select',
              value: models.currentValue,
              choices: models.choices.map(c => ({ value: c.value, name: c.name })),
              disabled: !ready || state.running,
              onChange: value => void setModel(value),
            }}
            effort={efforts === undefined ? undefined : {
              value: efforts.currentValue,
              choices: efforts.choices.map(choice => ({ value: choice.value, name: choice.name !== '' ? choice.name : choice.value })),
              disabled: !ready || state.running,
              onChange: value => void setEffort(value),
            }}
            preset={resolvedPreset}
            footerLabel={undefined}
            hasTarget={activeFile !== null && activeReader !== undefined}
            attachReader={attachReader}
            readerSummary={activeReader === undefined ? '' : readerContextSummary(activeReader)}
            readerDetail={activeReader === undefined ? '' : readerContextFullText(activeReader)}
            onToggleReader={() => setAttachReader(!attachReader)}
            timeNodes={timeNodes}
            onRemoveTimeNode={key => app.removeChatTimeNode(key, activeConversationId)}
            onOpenTimeNode={node => openAnchor({ kind: 'time', materialId: node.materialId, t: node.t, ...(node.endT === undefined ? {} : { end: node.endT }) }, formatTimestamp(node.t))}
            currentVideoClock={currentVideoClock}
            onPinCurrentTime={
              activeVideoMaterialId !== undefined && activeVideoTime !== undefined
                ? () => app.addChatTimeNode({
                    materialId: activeVideoMaterialId,
                    materialTitle: activeReader?.title ?? activeFile ?? '',
                    ...(activeFile === null ? {} : { path: activeFile }),
                    t: activeVideoTime,
                  }, activeConversationId)
                : undefined
            }
            slashCommands={slashCommands}
            imageSupported={imageSupported}
            imageUnsupportedReason={imageUnsupportedReason}
            onImageError={message => toast(message, 'warning')}
            onSend={(text, accepted, mentions, images) =>
              sendWithScope(text, {
                attachReader,
                accepted: () => {
                  accepted()
                  app.clearChatTimeNodes(activeConversationId)
                },
                mentions,
                timeNodes,
                ...(images !== undefined && images.length > 0 ? { images } : {}),
              })
            }
            onCancel={cancel}
            suggestFiles={suggestFiles}
            draftKey={workspaceId === null ? undefined : `${workspaceId}::${activeConversationId ?? '__default__'}`}
            initialDraft={workspaceId === null ? '' : app.composerDraft(workspaceId, activeConversationId)}
            onDraftChange={text => {
              if (workspaceId !== null) app.setComposerDraft(workspaceId, text, activeConversationId)
            }}
          />
        </div>
        <AgentPopover
          open={scopeOpen}
          anchorRef={scopeBtnRef}
          boundaryRef={panelRef}
          width={260}
          align="end"
          side="bottom"
          ariaLabel={t('agent.scopeLabel')}
          onClose={() => setScopeOpen(false)}
        >
          <div className={styles['scopeWrap']}>
            <div className={styles['scopeHead']}>
              <strong>{t('agent.scopeTitle', { count: scopedPaths.length })}</strong>
              {scopedPaths.length > 0 && (
                <button type="button" className={styles['convBtn']} onClick={() => setScopedPaths([])}>
                  {t('agent.scopeClear')}
                </button>
              )}
            </div>
            {[...materialMap.values()].length === 0 && (
              <p className={styles['scopeEmpty']}>{t('agent.scopeEmpty')}</p>
            )}
            {[...materialMap.values()].map(m => {
              const checked = scopedPaths.includes(m.path)
              return (
                <label key={m.id} className={styles['scopeRow']}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() =>
                      setScopedPaths(prev => (prev.includes(m.path) ? prev.filter(p => p !== m.path) : [...prev, m.path]))
                    }
                  />
                  <span className={styles['scopeName']}>{m.title}</span>
                </label>
              )
            })}
            {collections.length > 0 && (
              <div className={styles['scopeSection']}>
                <strong className={styles['scopeSubTitle']}>{t('agent.collectionsTitle')}</strong>
                {collections.map(col => (
                  <div key={col.id} className={styles['scopeHead']}>
                    <button
                      type="button"
                      className={styles['convBtn']}
                      onClick={() => setScopedPaths(col.paths)}
                    >
                      {col.name} ({col.paths.length})
                    </button>
                    <button
                      type="button"
                      className={styles['convBtn']}
                      aria-label={t('agent.deleteCollection', { name: col.name })}
                      onClick={() => {
                        if (workspaceStamp === null) return
                        void client.request('collections/delete', { ...workspaceStamp, id: col.id }).then(() => {
                          setCollections(prev => prev.filter(c => c.id !== col.id))
                        }).catch(cause => {
                          toast(describeError(cause), 'error')
                        })
                      }}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
            {scopedPaths.length > 0 && workspaceStamp !== null && (
              <div className={styles['scopeSaveRow']}>
                <input
                  type="text"
                  className={styles['scopeInput']}
                  placeholder={t('agent.saveCollectionPlaceholder')}
                  value={collectionDraft}
                  onChange={e => setCollectionDraft(e.target.value)}
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={collectionDraft.trim() === ''}
                  onClick={() => {
                    const name = collectionDraft.trim()
                    if (!name) return
                    void client.request('collections/save', { ...workspaceStamp, name, paths: scopedPaths }).then(
                      res => {
                        setCollections(prev => [res.collection, ...prev.filter(c => c.id !== res.collection.id)])
                        setCollectionDraft('')
                        toast(t('agent.savedCollection', { name }), 'success')
                      },
                      (error: unknown) => toast(describeError(error), 'error'),
                    )
                  }}
                >
                  {t('agent.save')}
                </Button>
              </div>
            )}
          </div>
        </AgentPopover>
      </aside>
    </>
  )
}
