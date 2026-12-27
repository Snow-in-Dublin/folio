import type { MentionSpan, ReaderContext } from '@folio/protocol'
import type { ChatTimeNode } from '../state/appStore.ts'
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { useStore } from 'zustand'
import type { AppRuntime } from '../app/appRuntime.ts'
import { useApp } from '../app/AppContext.tsx'
import { selectionInside } from '../editor/cache.ts'
import { basename, fileKind } from '../lib/files.ts'
import { readJson, writeJson } from '../lib/storage.ts'
import type { MediaState } from '../state/media.ts'
import type { UserImage } from './reducer.ts'
import { EFFORT_CONFIG_ID, MODEL_CONFIG_ID, effortSelect, modelSelect, presetSelect } from './config.ts'

export { finishedWrite } from './store.ts'

const READER_KEY = 'wb.agent.attachReader'

/** Whether the next prompt carries the open file. Defaults to on; a denied store stays on. */
export function readAttachReader(): boolean {
  return readJson(READER_KEY) !== false
}

export function writeAttachReader(on: boolean): void {
  writeJson(READER_KEY, on)
}

/** What the agent is told the user is looking at: the active file, the selection, and the last video left behind. */
export function readerContextFor(
  path: string | null,
  selection: string,
  extra: {
    videoTime?: number
    materialId?: string
    bookPosition?: { page?: number; cfi?: string }
    lastVideo?: { materialId: string; title?: string; t: number }
  } = {},
): ReaderContext | undefined {
  if (path === null || path === '') return undefined
  const kind = fileKind(path)
  const reader: ReaderContext = { file: path, title: basename(path) }
  if (kind === 'markdown' || kind === 'text') reader.kind = 'note'
  else if (kind === 'pdf' || kind === 'epub') {
    reader.kind = kind
    if (extra.materialId !== undefined) reader.materialId = extra.materialId
    if (extra.bookPosition?.page !== undefined) reader.position = { page: extra.bookPosition.page }
    else if (extra.bookPosition?.cfi !== undefined) reader.position = { cfi: extra.bookPosition.cfi }
  } else if (kind === 'video') {
    reader.kind = 'video'
    if (extra.materialId !== undefined) reader.materialId = extra.materialId
    if (extra.videoTime !== undefined && Number.isFinite(extra.videoTime)) reader.position = { t: Math.round(extra.videoTime * 10) / 10 }
    if (selection !== '') reader.selection = selection
    return reader
  }
  if (selection !== '') reader.selection = selection
  if (extra.lastVideo !== undefined && Number.isFinite(extra.lastVideo.t)) {
    reader.lastVideo = { materialId: extra.lastVideo.materialId, t: Math.round(extra.lastVideo.t * 10) / 10, ...(extra.lastVideo.title === undefined ? {} : { title: extra.lastVideo.title }) }
  }
  return reader
}

function readBookSelection(): string {
  if (typeof window === 'undefined') return ''
  return window.getSelection()?.toString().trim() ?? ''
}

/** The open file plus the live selection and playback time. One function feeds the summary and the prompt. */
export function currentReaderContext(activeFile: string | null, media: MediaState, editors?: AppRuntime['editors'], videos?: AppRuntime['videos']): ReaderContext | undefined {
  const kind = activeFile === null ? undefined : fileKind(activeFile)
  const material = activeFile === null ? undefined : media.index.byPath.get(activeFile)
  const videoTime = activeFile === null ? undefined : media.times.get(activeFile)
  const bookPosition = activeFile === null ? undefined : media.bookPositions.get(activeFile)
  const recent = media.lastVideo
  const selection = activeFile === null
    ? ''
    : kind === 'video' && material !== undefined
      ? selectionInside(videos?.transcript(activeFile, material.id) ?? null)
      : kind === 'pdf' || kind === 'epub'
        ? readBookSelection()
        : editors?.selectedText(activeFile) ?? ''
  return readerContextFor(activeFile, selection, {
    ...(material === undefined ? {} : { materialId: material.id }),
    ...(videoTime === undefined ? {} : { videoTime }),
    ...(bookPosition === undefined ? {} : { bookPosition }),
    ...(kind === 'video' || recent === undefined ? {} : { lastVideo: { materialId: recent.materialId, t: recent.t, ...(recent.title === undefined ? {} : { title: recent.title }) } }),
  })
}

/**
 * Subscribes to playback, the material index and the text selection.
 * The snapshot is the selected text itself, so a same-length replacement still updates.
 * Playback time is floored to a second so a playing video does not redraw on every tick.
 */
export function useReaderContext(activeFile: string | null, enabled: boolean): ReaderContext | undefined {
  const { runtime, app } = useApp()
  const clock = useStore(app.store, ({ media }) => {
    const here = activeFile === null ? undefined : media.times.get(activeFile)
    const recent = media.lastVideo?.t
    const book = activeFile === null ? undefined : media.bookPositions.get(activeFile)
    return `${media.lastVideo?.materialId ?? ''}|${here === undefined ? '' : Math.floor(here)}|${recent === undefined ? '' : Math.floor(recent)}|${book?.page ?? ''}|${book?.cfi ?? ''}`
  })
  const materials = useStore(app.store, state => state.media.index)
  const selection = useSyncExternalStore(
    onStoreChange => {
      if (typeof document === 'undefined') return () => undefined
      const onSelection = (): void => onStoreChange()
      document.addEventListener('selectionchange', onSelection)
      return () => document.removeEventListener('selectionchange', onSelection)
    },
    () => {
      if (typeof document === 'undefined' || activeFile === null) return ''
      const kind = fileKind(activeFile)
      const material = materials.byPath.get(activeFile)
      if (kind === 'video' && material !== undefined) return selectionInside(runtime.videos.transcript(activeFile, material.id))
      if (kind === 'pdf' || kind === 'epub') return readBookSelection()
      return runtime.editors.selectedText(activeFile)
    },
  )
  if (!enabled || activeFile === null) return undefined
  void clock
  void materials
  void selection
  return currentReaderContext(activeFile, app.store.getState().media, runtime.editors, runtime.videos)
}

export interface SendOptions {
  accepted?: () => void
  attachReader?: boolean
  mentions?: readonly MentionSpan[]
  timeNodes?: readonly ChatTimeNode[]
  scopedPaths?: readonly string[]
  readerContextOverride?: ReaderContext | null
  images?: readonly UserImage[]
}

export function useChat(options: { deferAutoCreate?: boolean } = {}) {
  const { app, media, runtime, backend, workspaceStamp, connectionId, trust, activeFile, videoChatAutoSwitch, activeConversationId, shellView, toast } = useApp()
  const state = useStore(app.store, snapshot => snapshot.chat)
  const materials = useStore(app.store, snapshot => snapshot.media.index)
  const chat = app.chat
  const backendRunning = backend?.status === 'running'
  const isRegisteredVideo = activeFile !== null && fileKind(activeFile) === 'video' && materials.byPath.has(activeFile)
  const managedByVideoController = videoChatAutoSwitch && shellView === 'workbench' && isRegisteredVideo
  useEffect(() => {
    if (chat.needsRecovery()) void chat.recoverSession(backend?.capabilities?.loadSession === true)
    else if (state.phase === 'none' && !managedByVideoController && options.deferAutoCreate !== true && activeConversationId === null) {
      void chat.createSession()
    }
  }, [chat, state.phase, state.resumeId, backend?.capabilities?.loadSession, backendRunning, workspaceStamp, connectionId, trust, managedByVideoController, options.deferAutoCreate, activeConversationId])

  const newSession = useCallback(() => app.newSession(chat), [app, chat])
  const send = (text: string, options: SendOptions = {}) => chat.send(
    text,
    () => {
      if (options.readerContextOverride !== undefined) return options.readerContextOverride ?? undefined
      return options.attachReader === false ? undefined : currentReaderContext(activeFile, media.read(), runtime.editors, runtime.videos)
    },
    toast,
    options.accepted,
    options.mentions,
    options.timeNodes,
    {
      ...(options.scopedPaths === undefined ? {} : { scopedPaths: options.scopedPaths }),
      ...(options.images === undefined ? {} : { images: options.images }),
    },
  )
  const setPreset = async (value: string) => {
    const preset = presetSelect(state.configOptions)
    if (preset) await chat.setConfig(preset.id, value, toast)
  }
  return {
    state, send, newSession, backendRunning, cancel: chat.cancel, setPreset,
    answerPermission: (requestId: string, optionId: string) => chat.answerPermission(requestId, optionId, toast),
    decideProposal: (proposalId: string, decision: 'approve' | 'reject') => chat.decideProposal(proposalId, decision, toast),
    setModel: (value: string) => {
      const m = modelSelect(state.configOptions)
      return chat.setConfig(m?.id ?? MODEL_CONFIG_ID, value, toast)
    },
    setEffort: (value: string) => {
      const e = effortSelect(state.configOptions)
      return chat.setConfig(e?.id ?? EFFORT_CONFIG_ID, value, toast)
    },
    retry: () => void chat.createSession(),
  }
}
