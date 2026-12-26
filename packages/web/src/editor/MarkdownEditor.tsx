import { isolateHistory } from '@codemirror/commands'
import { EditorState } from '@codemirror/state'
import type { StateEffect } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { formatTimestamp } from '@folio/shared'
import { getCachedVideoFrame, requestVideoFrame } from '../player/videoFramePreview.ts'
import { Icon } from '../ui/Icon.tsx'
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent as ReactClipboardEvent, DragEvent as ReactDragEvent, KeyboardEvent as ReactKeyboardEvent } from 'react'
import type { UploadPrepareItem } from '@folio/protocol'
import type { PluginDocumentChange } from '@folio/plugin-sdk/web'
import { AppContext } from '../app/AppContext.tsx'
import type { OpenOptions } from '../app/AppContext.tsx'
import type { AppRuntime } from '../app/appRuntime.ts'
import { getEditorPhrases, t, useLocale } from '../i18n/index.ts'
import { basename, dirname } from '../lib/files.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { PluginEditorOverlaySlot } from '../plugins/PluginSlots.tsx'
import type { DocEntry, DocumentStore } from '../state/documents.ts'
import { ContextMenu } from '../ui/ContextMenu.tsx'
import type { MenuItem } from '../ui/ContextMenu.tsx'
import { streamUploadChunks, toFileSpecs } from '../uploads/uploadClient.ts'
import type { LocalUploadEntry } from '../uploads/uploadClient.ts'
import { createCodeMirrorAnchorService, viewUpdateToDocumentChange } from './anchorService.ts'
import { createCompletionExtension } from './completion.ts'
import type { CompletionExtensionOptions } from './completion.ts'
import { completionSlot, createEditorState, cursorPosition, phrasesSlot, pluginExtensionsSlot, pluginImageWidgetsSlot } from './extensions.ts'
import type { CursorPosition, EditorHandlers } from './extensions.ts'
import { pluginImageWidgetsFacet, relativePathFromNote } from './livePreview.ts'
import { LatexQuickEditor } from './LatexQuickEditor.tsx'
import { detectLatexCommandTrigger, filterLatexCommands, formatMathMarkdown } from './latexQuickEdit.ts'
import type { LatexCommandItem, LatexCommandTrigger } from './latexQuickEdit.ts'
import { findMathAtPosition } from './math.ts'
import { extractHeadings, renderSimpleMarkdownHtml } from './markdownExport.ts'
import type { HeadingItem } from './markdownExport.ts'
import { detectSlashTrigger, filterSlashCommands } from './slash.ts'
import type { SlashCommandItem, SlashTrigger } from './slash.ts'
import styles from './MarkdownEditor.module.css'

export { extractHeadings, renderSimpleMarkdownHtml }
export type { HeadingItem }

export interface MarkdownEditorProps {
  path: string
  /** A loaded document (`status === 'ready'`). */
  entry: DocEntry
  docs: DocumentStore
  editors: AppRuntime['editors']
  /** Markdown source with live preview; otherwise plain text. */
  markdown: boolean
  consumeFocus(path: string, entryId: number): OpenOptions | null
  navigationSeq: number
  /** Optional M3 Tab ghost-text completion options (inactive unless backend advertises `complete`). */
  completion?: CompletionExtensionOptions | undefined
  onSave(): void
  onCursor(position: CursorPosition | null): void
  onOpenAnchor: EditorHandlers['onOpenAnchor']
  onAskAgent?(quote: string): void
  onRunAiPrompt?(prompt: string): void
  onMarkCorrection?(): void
  /** Optional externally controlled formatting toolbar state (default collapsed Notion-style). */
  toolbarOpen?: boolean
  onToggleToolbar?(): void
  /** Optional externally controlled heading outline state. */
  outlineOpen?: boolean
  onToggleOutline?(): void
  /** Optional wide reading mode (Notion Full Width toggle). */
  wideMode?: boolean
  /** Whether the editor is currently visible (false while hidden behind Preview or compact split). */
  visible?: boolean
}

const TOOLBAR_STORAGE_KEY = 'folio:editor-toolbar-open'
const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
}
const SUPPORTED_IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i

export function sanitizeImageFileName(file: Pick<File, 'name' | 'type'>, now = Date.now()): string {
  const mimeExt = IMAGE_MIME_EXT[file.type.toLowerCase()]
  const rawName = (file.name || '').trim()
  const dot = rawName.lastIndexOf('.')
  const rawBase = dot > 0 ? rawName.slice(0, dot) : rawName || 'image'
  const rawExt = dot > 0 ? rawName.slice(dot).toLowerCase() : ''
  const ext = SUPPORTED_IMAGE_EXT_RE.test(`x${rawExt}`) ? rawExt : mimeExt ?? '.png'
  const safeBase = rawBase
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64) || 'image'
  return `${now}-${safeBase}${ext}`
}

function collectImageFiles(list: FileList | null | undefined): File[] {
  if (!list || list.length === 0) return []
  const files: File[] = []
  for (let i = 0; i < list.length; i += 1) {
    const file = list[i]!
    const isMimeImg = file.type.toLowerCase() in IMAGE_MIME_EXT
    const isExtImg = SUPPORTED_IMAGE_EXT_RE.test(file.name)
    if (isMimeImg || isExtImg) files.push(file)
  }
  return files
}

function readToolbarOpen(): boolean {
  try {
    return window.localStorage.getItem(TOOLBAR_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function cspNonce(): string | undefined {
  const value = document.querySelector('meta[name="csp-nonce"]')?.getAttribute('content')
  return value === null || value === undefined || value === '' || value.startsWith('__') ? undefined : value
}

/**
 * One CodeMirror view for the visible tab of an editor group. Mount it with `key={path}`:
 * switching tabs unmounts the view, parks its state in `editorCache` and leaves a text
 * getter in the store, so unsaved edits of hidden tabs can still be saved.
 */
export function MarkdownEditor(props: MarkdownEditorProps) {
  const { path, entry, docs, markdown } = props
  const visible = props.visible ?? true
  const { editorCache, liveEditors, pendingEditorInsert } = props.editors
  const appCtx = useContext(AppContext)
  const locale = useLocale()
  const host = useRef<HTMLDivElement>(null)
  const selBarRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const revisionRef = useRef(entry.revision)
  const pendingReloadRef = useRef<DocEntry | null>(null)
  const latest = useRef(props)
  latest.current = props
  const [selBar, setSelBar] = useState<{ left: number; top: number; text: string } | null>(null)
  const [slashTrigger, setSlashTrigger] = useState<SlashTrigger | null>(null)
  const [slashPos, setSlashPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 })
  const [slashIdx, setSlashIdx] = useState(0)
  const [latexCmdTrigger, setLatexCmdTrigger] = useState<LatexCommandTrigger | null>(null)
  const [latexCmdPos, setLatexCmdPos] = useState<{ left: number; top: number }>({ left: 8, top: 8 })
  const [latexCmdIdx, setLatexCmdIdx] = useState(0)
  const [latexEditor, setLatexEditor] = useState<{
    from: number
    to: number
    sourcePos: number
    latex: string
    display: boolean
    left: number
    top: number
  } | null>(null)
  const [anchorPreview, setAnchorPreview] = useState<{
    left: number
    top: number
    kind: string
    title: string
    meta: string
    hint: string
    frameUrl?: string | null
    subtitleText?: string
    materialId?: string
    tSec?: number
  } | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)
  const [localToolbarOpen, setLocalToolbarOpen] = useState(readToolbarOpen)
  const [localOutlineOpen, setLocalOutlineOpen] = useState(false)
  const [outlineHover, setOutlineHover] = useState(false)
  const outlineHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [cursorLine, setCursorLine] = useState(1)
  const toolbarOpen = props.toolbarOpen ?? localToolbarOpen
  const outlineOpen = props.outlineOpen ?? localOutlineOpen
  const outlineVisible = outlineOpen || outlineHover
  const userPlacedCursorRef = useRef(false)
  const [outlineTick, setOutlineTick] = useState(0)
  const [uploadingCount, setUploadingCount] = useState(0)
  const [overlayEls, setOverlayEls] = useState<{ scrollEl: HTMLElement; contentEl: HTMLElement } | null>(null)
  const docChangeListenersRef = useRef<Set<(change: PluginDocumentChange) => void>>(new Set())
  const anchorLayoutListenersRef = useRef<Set<() => void>>(new Set())

  const anchorService = useMemo(
    () =>
      createCodeMirrorAnchorService({
        getView: () => viewRef.current,
        subscribeLayoutChange: listener => {
          anchorLayoutListenersRef.current.add(listener)
          return () => {
            anchorLayoutListenersRef.current.delete(listener)
          }
        },
        subscribeDocumentChange: listener => {
          docChangeListenersRef.current.add(listener)
          return () => {
            docChangeListenersRef.current.delete(listener)
          }
        },
      }),
    [],
  )

  const slashItems = ((): SlashCommandItem[] => {
    if (slashTrigger === null) return []
    const base = filterSlashCommands(slashTrigger.query)
    const q = slashTrigger.query.trim().toLowerCase()
    const pluginItems: SlashCommandItem[] = (appCtx?.pluginSnapshot.slashCommands ?? [])
      .filter(({ spec }) => {
        if (q === '') return true
        if (spec.label.toLowerCase().includes(q) || spec.id.toLowerCase().includes(q) || spec.hint.toLowerCase().includes(q)) return true
        return (spec.keywords ?? []).some(k => k.toLowerCase().includes(q))
      })
      .map(({ pluginId, spec }) => ({
        id: `plugin:${pluginId}:${spec.id}`,
        group: t('ed2.slash.group.study'),
        label: spec.label,
        hint: spec.hint,
        keywords: spec.keywords ?? [],
        insert: spec.insert ?? '',
        caretOffset: spec.caretOffset ?? (spec.insert?.length ?? 0),
        pluginRun: spec.run,
      }))
    return [...base, ...pluginItems]
  })()
  const latexCmdItems = latexCmdTrigger === null ? [] : filterLatexCommands(latexCmdTrigger.query)

  useEffect(() => {
    setSlashIdx(0)
  }, [slashTrigger?.query])

  useEffect(() => {
    setLatexCmdIdx(0)
  }, [latexCmdTrigger?.query])

  useEffect(() => () => {
    if (outlineHoverTimerRef.current !== null) clearTimeout(outlineHoverTimerRef.current)
  }, [])

  const openOutlineHover = () => {
    if (outlineHoverTimerRef.current !== null) {
      clearTimeout(outlineHoverTimerRef.current)
      outlineHoverTimerRef.current = null
    }
    setOutlineHover(true)
  }

  const scheduleCloseOutlineHover = () => {
    if (outlineHoverTimerRef.current !== null) clearTimeout(outlineHoverTimerRef.current)
    outlineHoverTimerRef.current = setTimeout(() => {
      setOutlineHover(false)
      outlineHoverTimerRef.current = null
    }, 150)
  }

  const toggleToolbar = () => {
    if (props.onToggleToolbar !== undefined) {
      props.onToggleToolbar()
      return
    }
    setLocalToolbarOpen(prev => {
      const next = !prev
      try { window.localStorage.setItem(TOOLBAR_STORAGE_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const toggleOutline = () => {
    if (props.onToggleOutline !== undefined) {
      props.onToggleOutline()
      return
    }
    setLocalOutlineOpen(prev => !prev)
  }

  const syncSlash = (view: EditorView | null) => {
    if (!view || !latest.current.markdown || view.composing || !view.hasFocus) {
      setSlashTrigger(null)
      return
    }
    const trigger = detectSlashTrigger(view.state)
    if (trigger === null) {
      setSlashTrigger(null)
      return
    }
    const parent = host.current
    const coords = view.coordsAtPos(trigger.from)
    if (!parent || !coords) {
      setSlashTrigger(null)
      return
    }
    const rect = parent.getBoundingClientRect()
    const left = Math.max(8, Math.min(Math.max(8, rect.width - 256), coords.left - rect.left))
    const below = coords.bottom - rect.top + 6
    const estH = Math.min(260, Math.max(1, filterSlashCommands(trigger.query).length) * 34 + 12)
    const top = below + estH > rect.height && coords.top - rect.top - estH > 8
      ? coords.top - rect.top - estH - 6
      : Math.max(8, Math.min(rect.height - estH - 8, below))
    setSlashPos({ left, top })
    setSlashTrigger(trigger)
  }

  const computePopoverPos = (view: EditorView, pos: number, width: number, height: number): { left: number; top: number } => {
    const parent = host.current
    const coords = view.coordsAtPos(Math.min(pos, view.state.doc.length))
    if (!parent || !coords) return { left: 16, top: 24 }
    const rect = parent.getBoundingClientRect()
    const left = Math.max(8, Math.min(Math.max(8, rect.width - width - 8), coords.left - rect.left))
    const below = coords.bottom - rect.top + 8
    const top =
      below + height > rect.height && coords.top - rect.top - height > 8
        ? coords.top - rect.top - height - 8
        : Math.max(8, Math.min(Math.max(8, rect.height - height - 8), below))
    return { left, top }
  }

  const openLatexQuickEditor = (view: EditorView | null, targetPos?: number, preferredDisplay?: boolean) => {
    if (!view || !latest.current.markdown) return
    setSlashTrigger(null)
    setLatexCmdTrigger(null)
    setSelBar(null)
    const sel = view.state.selection.main
    const pos = targetPos ?? sel.head
    const existing = findMathAtPosition(view.state.doc, pos)
    if (existing !== null) {
      const box = computePopoverPos(view, existing.from, 420, 320)
      setLatexEditor({
        from: existing.from,
        to: existing.to,
        sourcePos: existing.contentFrom,
        latex: existing.latex,
        display: existing.display,
        left: box.left,
        top: box.top,
      })
      return
    }
    const hasSelection = targetPos === undefined && !sel.empty
    const from = hasSelection ? sel.from : pos
    const to = hasSelection ? sel.to : pos
    const selectedText = hasSelection ? view.state.sliceDoc(from, to) : ''
    const display = preferredDisplay ?? selectedText.includes('\n')
    const box = computePopoverPos(view, from, 420, 320)
    setLatexEditor({
      from,
      to,
      sourcePos: from,
      latex: selectedText,
      display,
      left: box.left,
      top: box.top,
    })
  }

  const syncLatexCmd = (view: EditorView | null) => {
    if (!view || !latest.current.markdown || view.composing || !view.hasFocus) {
      setLatexCmdTrigger(null)
      return
    }
    const trigger = detectLatexCommandTrigger(view.state)
    if (trigger === null) {
      setLatexCmdTrigger(null)
      return
    }
    const estH = Math.min(240, Math.max(1, filterLatexCommands(trigger.query).length) * 32 + 12)
    setLatexCmdPos(computePopoverPos(view, trigger.from, 248, estH))
    setLatexCmdTrigger(trigger)
  }

  const applyLatexCommand = (item: LatexCommandItem) => {
    const view = viewRef.current
    const trigger = latexCmdTrigger
    if (!view || trigger === null) return
    setLatexCmdTrigger(null)
    view.dispatch({
      changes: { from: trigger.from, to: trigger.to, insert: item.insert },
      selection: { anchor: trigger.from + item.cursorOffset },
      annotations: isolateHistory.of('full'),
    })
    view.focus()
  }

  const applySlashCommand = (item: SlashCommandItem) => {
    const view = viewRef.current
    const trigger = slashTrigger
    if (!view || trigger === null) return
    setSlashTrigger(null)
    if (item.id === 'math' || item.id === 'math-inline') {
      view.dispatch({
        changes: { from: trigger.from, to: trigger.to, insert: '' },
        selection: { anchor: trigger.from },
        annotations: isolateHistory.of('full'),
      })
      openLatexQuickEditor(view, trigger.from, item.id === 'math')
      return
    }
    if (item.pluginRun !== undefined) {
      view.dispatch({
        changes: { from: trigger.from, to: trigger.to, insert: '' },
        selection: { anchor: trigger.from },
        annotations: isolateHistory.of('full'),
      })
      void item.pluginRun()
      return
    }
    if (item.aiPrompt !== undefined && latest.current.onAskAgent !== undefined) {
      view.dispatch({
        changes: { from: trigger.from, to: trigger.to, insert: '' },
        selection: { anchor: trigger.from },
        annotations: isolateHistory.of('full'),
      })
      latest.current.onAskAgent(item.aiPrompt)
      return
    }
    view.dispatch({
      changes: { from: trigger.from, to: trigger.to, insert: item.insert },
      selection: { anchor: trigger.from + item.caretOffset },
      annotations: isolateHistory.of('full'),
    })
    view.focus()
  }

  const syncSelBar = (view: EditorView | null) => {
    if (!view || !latest.current.markdown || view.composing) {
      setSelBar(null)
      return
    }
    const { from, to } = view.state.selection.main
    if (from === to) {
      setSelBar(null)
      return
    }
    const text = view.state.sliceDoc(from, to)
    if (text.trim() === '') {
      setSelBar(null)
      return
    }
    const parent = host.current
    const coords = view.coordsAtPos(from)
    if (!parent || !coords) {
      setSelBar(null)
      return
    }
    const rect = parent.getBoundingClientRect()
    const barW = selBarRef.current?.offsetWidth || 320
    const barH = selBarRef.current?.offsetHeight || 34
    const rawLeft = coords.left - rect.left
    const left = Math.max(8, Math.min(Math.max(8, rect.width - barW - 8), rawLeft))
    const above = coords.top - rect.top - barH - 6
    const top = above < 4
      ? Math.min(Math.max(8, rect.height - barH - 8), coords.bottom - rect.top + 8)
      : above
    setSelBar({ left, top, text })
  }

  const wrapSelection = (before: string, after: string, placeholder = '') => {
    const view = viewRef.current
    if (!view) return
    const { from, to } = view.state.selection.main
    const inner = from === to ? placeholder : view.state.sliceDoc(from, to)
    view.dispatch({
      changes: { from, to, insert: `${before}${inner}${after}` },
      selection: { anchor: from + before.length, head: from + before.length + inner.length },
      annotations: isolateHistory.of('full'),
    })
    view.focus()
    syncSelBar(view)
  }

  const prefixCurrentLine = (prefix: string) => {
    const view = viewRef.current
    if (!view) return
    const { head } = view.state.selection.main
    const line = view.state.doc.lineAt(head)
    if (line.text.startsWith(prefix)) {
      view.dispatch({
        changes: { from: line.from, to: line.from + prefix.length, insert: '' },
        selection: { anchor: Math.max(line.from, head - prefix.length) },
        annotations: isolateHistory.of('full'),
      })
    } else {
      view.dispatch({
        changes: { from: line.from, to: line.from, insert: prefix },
        selection: { anchor: head + prefix.length },
        annotations: isolateHistory.of('full'),
      })
    }
    view.focus()
  }

  const insertLink = () => {
    const view = viewRef.current
    if (!view) return
    const { from, to } = view.state.selection.main
    const label = from === to ? t('ed2.linkText') : view.state.sliceDoc(from, to)
    const insert = `[${label}](https://)`
    const urlStart = from + label.length + 3
    view.dispatch({
      changes: { from, to, insert },
      selection: { anchor: urlStart, head: urlStart + 'https://'.length },
      annotations: isolateHistory.of('full'),
    })
    view.focus()
  }

  const uploadAndInsertImages = async (files: File[], insertAt?: number): Promise<void> => {
    const view = viewRef.current
    if (!view || files.length === 0) return
    const client = appCtx?.client
    const stamp = appCtx?.workspaceStamp
    const toast = appCtx?.toast
    if (!client || !stamp) {
      toast?.(t('ed2.upload.noWorkspace'), 'warning')
      return
    }
    setUploadingCount(prev => prev + files.length)
    try {
      const now = Date.now()
      const entries: LocalUploadEntry[] = files.map((file, idx) => {
        const renamed = new File([file], sanitizeImageFileName(file, now + idx), {
          type: file.type || 'image/png',
          lastModified: file.lastModified || now,
        })
        return {
          clientId: `ed-img-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
          file: renamed,
        }
      })
      const noteDir = dirname(path)
      const targetDir = noteDir === '' ? 'assets' : `${noteDir}/assets`
      const prepared = await client.request('uploads/prepare', {
        ...stamp,
        requestId: `ed-prep-${now}-${Math.random().toString(36).slice(2, 6)}`,
        targetDir,
        files: toFileSpecs(entries),
        choices: Object.fromEntries(entries.map(e => [e.clientId, 'keepBoth' as const])),
      })
      const byId = new Map(entries.map(e => [e.clientId, e]))
      const inserted: string[] = []
      const abort = new AbortController()
      for (const item of prepared.items) {
        if (item.state !== 'ready') continue
        const ready: Extract<UploadPrepareItem, { state: 'ready' }> = item
        const local = byId.get(ready.clientId)
        if (!local) continue
        await streamUploadChunks(ready.uploadId, local.file, ready.chunkBytes, 0, abort.signal, () => undefined)
        const finished = await client.request('uploads/finish', {
          ...stamp,
          requestId: `ed-fin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          uploadId: ready.uploadId,
        })
        if (finished.state === 'published') {
          const rel = relativePathFromNote(path, finished.relativePath)
          const alt = basename(local.file.name).replace(/^\d+-/, '').replace(/\.[^.]+$/, '') || 'image'
          inserted.push(`![${alt}](${rel})`)
        }
      }
      if (inserted.length > 0 && viewRef.current === view) {
        const pos = insertAt !== undefined ? Math.max(0, Math.min(view.state.doc.length, insertAt)) : view.state.selection.main.from
        const to = insertAt !== undefined ? pos : view.state.selection.main.to
        const block = `${inserted.join('\n')}\n`
        view.dispatch({
          changes: { from: pos, to, insert: block },
          selection: { anchor: pos + block.length },
          annotations: isolateHistory.of('full'),
        })
        view.focus()
        appCtx?.refreshWorkspace?.()
        toast?.(t('ed2.upload.success', { count: inserted.length, dir: targetDir }), 'success')
      } else if (inserted.length === 0) {
        toast?.(t('ed2.upload.failed'), 'error')
      }
    } catch (error) {
      toast?.(t('ed2.upload.failedReason', { reason: error instanceof Error ? error.message : String(error) }), 'error')
    } finally {
      setUploadingCount(prev => Math.max(0, prev - files.length))
    }
  }

  /** Extensions read the component's current callbacks through `latest`, so a cached state never goes stale. */
  const handlers = useRef(
    (): EditorHandlers => ({
      onUserEdit: () => {
        userPlacedCursorRef.current = true
        if (docs.get(path)?.entryId === entry.entryId) docs.bumpEdit(path)
        setOutlineTick(tick => tick + 1)
      },
      onSave: () => latest.current.onSave(),
      onCursor: position => {
        setCursorLine(position.line)
        latest.current.onCursor(position)
      },
      onSelection: (from, to) => {
        // Losing focus collapses the selection; only record cursor/range the user explicitly placed.
        if (docs.get(path)?.entryId === entry.entryId && (from !== to || viewRef.current?.hasFocus === true)) {
          userPlacedCursorRef.current = true
          pendingEditorInsert.rememberRange(path, from, to)
        }
        syncSelBar(viewRef.current)
        syncSlash(viewRef.current)
        syncLatexCmd(viewRef.current)
      },
      onDocUpdate: update => {
        if (update.docChanged) {
          const change = viewUpdateToDocumentChange(path, update)
          for (const fn of [...docChangeListenersRef.current]) {
            try {
              fn(change)
            } catch (error) {
              console.warn('[folio:plugin]', 'editor.onDocumentChange failed:', error instanceof Error ? error.message : String(error))
            }
          }
        }
        for (const fn of [...anchorLayoutListenersRef.current]) {
          try {
            fn()
          } catch (error) {
            console.warn('[folio:plugin]', 'editor.onLayoutChange failed:', error instanceof Error ? error.message : String(error))
          }
        }
      },
      onOpenAnchor: (anchor, label) => latest.current.onOpenAnchor(anchor, label),
      onOpenMath: pos => openLatexQuickEditor(viewRef.current, pos),
      onQuickMathShortcut: () => openLatexQuickEditor(viewRef.current),
    }),
  ).current

  const buildState = (doc: string, caret?: number) =>
    createEditorState(doc, {
      handlers,
      markdown,
      docPath: path,
      label: t('editor.ariaLabel', { file: basename(path) }),
      nonce: cspNonce(),
      ...(caret === undefined ? {} : { caret }),
    })

  const savedScrollRef = useRef<{
    scrollTop: number
    scrollSnapshot?: StateEffect<unknown> | undefined
    scrollSnapshotDocLength?: number | undefined
  }>({ scrollTop: 0 })
  const restoringScrollRef = useRef(false)
  const cancelScrollRestoreRef = useRef<(() => void) | null>(null)

  const captureLiveScroll = (view: EditorView | null): void => {
    if (view === null || restoringScrollRef.current) return
    const scroller = view.scrollDOM
    // Detached DOM (React useEffect unmount) or hidden DOM (display: none in Preview / compact split) reports scrollTop=0 & clientHeight=0.
    if (!scroller.isConnected || scroller.clientHeight <= 0) return
    savedScrollRef.current = {
      scrollTop: scroller.scrollTop,
      scrollSnapshot: view.scrollSnapshot(),
      scrollSnapshotDocLength: view.state.doc.length,
    }
  }

  const cancelPendingScrollRestore = (): void => {
    cancelScrollRestoreRef.current?.()
    cancelScrollRestoreRef.current = null
    restoringScrollRef.current = false
  }

  const restoreSavedScroll = (view: EditorView): void => {
    cancelPendingScrollRestore()
    const saved = savedScrollRef.current
    if (saved.scrollTop <= 0 && saved.scrollSnapshot === undefined) return
    const scroller = view.scrollDOM
    if (!scroller.isConnected || scroller.clientHeight <= 0) return

    const canUseSnapshot =
      saved.scrollSnapshot !== undefined
      && (saved.scrollSnapshotDocLength === undefined || saved.scrollSnapshotDocLength === view.state.doc.length)

    restoringScrollRef.current = true
    let done = false
    let rafId: number | null = null
    let timerId: number | null = null
    let ro: ResizeObserver | null = null

    const finish = (preserveSaved: boolean): void => {
      if (done) return
      done = true
      if (rafId !== null) window.cancelAnimationFrame(rafId)
      if (timerId !== null) window.clearTimeout(timerId)
      ro?.disconnect()
      scroller.removeEventListener('wheel', onUserInteract, true)
      scroller.removeEventListener('pointerdown', onUserInteract, true)
      scroller.removeEventListener('touchstart', onUserInteract, true)
      view.contentDOM.removeEventListener('keydown', onUserInteract, true)
      restoringScrollRef.current = false
      cancelScrollRestoreRef.current = null
      if (!preserveSaved) captureLiveScroll(view)
    }

    const onUserInteract = (): void => {
      finish(false)
    }

    const applyTarget = (allowPixelFallback: boolean): boolean => {
      if (done || !scroller.isConnected || scroller.clientHeight <= 0) return false
      if (canUseSnapshot && saved.scrollSnapshot !== undefined) {
        view.dispatch({ effects: saved.scrollSnapshot })
        if (allowPixelFallback && saved.scrollTop > 0 && scroller.scrollTop === 0) {
          scroller.scrollTop = saved.scrollTop
        }
      } else if (saved.scrollTop > 0 && Math.abs(scroller.scrollTop - saved.scrollTop) > 1) {
        scroller.scrollTop = saved.scrollTop
      }
      return saved.scrollTop <= 0 || scroller.scrollTop >= saved.scrollTop - 2
    }

    scroller.addEventListener('wheel', onUserInteract, { capture: true, passive: true })
    scroller.addEventListener('pointerdown', onUserInteract, { capture: true, passive: true })
    scroller.addEventListener('touchstart', onUserInteract, { capture: true, passive: true })
    view.contentDOM.addEventListener('keydown', onUserInteract, { capture: true, passive: true })
    cancelScrollRestoreRef.current = () => finish(true)

    const reachedImmediately = applyTarget(true)
    if (reachedImmediately) {
      // Wait one frame for CodeMirror's scrollSnapshot measure & programmatic scroll event to settle.
      rafId = window.requestAnimationFrame(() => {
        rafId = null
        if (!done && saved.scrollTop > 0 && scroller.scrollTop < saved.scrollTop - 2) {
          applyTarget(false)
        }
        finish(true)
      })
      return
    }

    // Content (wrapped lines, images, KaTeX, widgets) has not expanded to full height yet: re-apply until settled or user interacts.
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (applyTarget(false)) {
          rafId = window.requestAnimationFrame(() => {
            rafId = null
            finish(true)
          })
        }
      })
      ro.observe(view.contentDOM)
    }
    rafId = window.requestAnimationFrame(() => {
      rafId = null
      if (applyTarget(false)) {
        finish(true)
      }
    })
    timerId = window.setTimeout(() => {
      timerId = null
      finish(true)
    }, 1200)
  }

  // Snapshot live scroll synchronously BEFORE React detaches the DOM on tab switch or unmount
  // (React 18/19 runs `useEffect` cleanups after DOM removal, when `scrollDOM.scrollTop` is already 0).
  useLayoutEffect(() => {
    return () => {
      captureLiveScroll(viewRef.current)
      cancelPendingScrollRestore()
    }
  }, [path, markdown, docs])

  // Restore scroll position when becoming visible again (e.g., Preview -> Edit or compact split pane switch;
  // `display: none` resets `.cm-scroller.scrollTop` to 0 while hidden).
  useLayoutEffect(() => {
    if (!visible) {
      cancelPendingScrollRestore()
      return
    }
    const view = viewRef.current
    if (view !== null) {
      restoreSavedScroll(view)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible])

  useEffect(() => {
    const parent = host.current
    if (parent === null) return undefined
    const mountGen = editorCache.currentGen()
    const current = latest.current.entry
    const mountEntryId = current.entryId
    const cached = current.draftOverride === undefined ? editorCache.get(path, mountGen) : undefined
    const reuse = cached !== undefined && cached.entryId === mountEntryId && cached.revision === current.revision
    userPlacedCursorRef.current = reuse && (pendingEditorInsert.peekCursor?.(path) !== undefined || pendingEditorInsert.peekRange(path) !== undefined)
    revisionRef.current = current.revision
    savedScrollRef.current = reuse
      ? {
          scrollTop: cached.scrollTop,
          scrollSnapshot: cached.scrollSnapshot,
          scrollSnapshotDocLength: cached.scrollSnapshotDocLength,
        }
      : { scrollTop: 0 }
    const view = new EditorView({ state: reuse ? cached.state : buildState(current.draftOverride ?? current.text), parent })
    viewRef.current = view
    setOverlayEls({ scrollEl: view.scrollDOM, contentEl: view.contentDOM })
    liveEditors.set(path, view)
    docs.registerBuffer(path, () => view.state.doc.toString(), mountEntryId)
    if (current.draftOverride !== undefined) docs.consumeDraftOverride(path, mountEntryId)
    if (reuse) restoreSavedScroll(view)
    latest.current.onCursor(cursorPosition(view.state))
    setOutlineTick(tick => tick + 1)
    const queued = pendingEditorInsert.take(path)
    if (queued !== null) {
      cancelPendingScrollRestore()
      const hasRange = queued.from !== undefined && queued.to !== undefined && queued.to <= view.state.doc.length
      const from = hasRange ? queued.from! : view.state.doc.length
      const to = hasRange ? queued.to! : view.state.doc.length
      const before = view.state.sliceDoc(from, to)
      view.dispatch({
        changes: { from, to, insert: queued.text },
        selection: { anchor: from + queued.text.length },
        annotations: isolateHistory.of('full'),
      })
      queued.receipt?.(view, from, before, queued.text.length)
    }

    const onScroll = () => {
      captureLiveScroll(view)
      setSelBar(null)
      setSlashTrigger(null)
      setLatexCmdTrigger(null)
      setAnchorPreview(null)
    }
    const onBlur = () => {
      setSlashTrigger(null)
      setLatexCmdTrigger(null)
      setAnchorPreview(null)
    }
    const applyPendingReload = () => {
      const next = pendingReloadRef.current
      if (next === null || view.composing) return
      pendingReloadRef.current = null
      if (next.revision === revisionRef.current) return
      revisionRef.current = next.revision
      view.setState(buildState(next.draftOverride ?? next.text, view.state.selection.main.head))
      docs.registerBuffer(path, () => view.state.doc.toString(), next.entryId)
      if (next.draftOverride !== undefined) docs.consumeDraftOverride(path, next.entryId)
      latest.current.onCursor(cursorPosition(view.state))
      setOutlineTick(tick => tick + 1)
    }
    view.scrollDOM.addEventListener('scroll', onScroll, { passive: true })
    view.contentDOM.addEventListener('blur', onBlur)
    view.contentDOM.addEventListener('compositionend', applyPendingReload)

    return () => {
      captureLiveScroll(view)
      cancelPendingScrollRestore()
      view.scrollDOM.removeEventListener('scroll', onScroll)
      view.contentDOM.removeEventListener('blur', onBlur)
      view.contentDOM.removeEventListener('compositionend', applyPendingReload)
      pendingReloadRef.current = null
      const finalState = view.state
      const latestEntry = docs.get(path)
      if (latestEntry?.entryId === mountEntryId && latestEntry.revision === revisionRef.current) {
        editorCache.set(
          path,
          {
            state: finalState,
            revision: revisionRef.current,
            entryId: mountEntryId,
            scrollTop: savedScrollRef.current.scrollTop,
            scrollSnapshot: savedScrollRef.current.scrollSnapshot,
            scrollSnapshotDocLength: savedScrollRef.current.scrollSnapshotDocLength,
          },
          mountGen,
        )
        docs.registerBuffer(path, () => finalState.doc.toString(), mountEntryId)
        if (userPlacedCursorRef.current) {
          pendingEditorInsert.rememberRange(path, view.state.selection.main.from, view.state.selection.main.to, mountGen)
        }
      }
      liveEditors.remove(path, view)
      setOverlayEls(null)
      viewRef.current = null
      view.destroy()
    }
    // One view per path and mode; everything else is read through `latest`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, markdown, docs])

  // The file was reloaded from disk: start a fresh state (and undo history), keeping the caret.
  // Defer while Chinese IME composition is active so uncommitted text isn't aborted.
  useEffect(() => {
    const view = viewRef.current
    if (view === null || entry.revision === revisionRef.current) return
    if (view.composing) {
      pendingReloadRef.current = entry
      return
    }
    pendingReloadRef.current = null
    revisionRef.current = entry.revision
    view.setState(buildState(entry.draftOverride ?? entry.text, view.state.selection.main.head))
    docs.registerBuffer(path, () => view.state.doc.toString(), entry.entryId)
    if (entry.draftOverride !== undefined) docs.consumeDraftOverride(path, entry.entryId)
    latest.current.onCursor(cursorPosition(view.state))
    setOutlineTick(tick => tick + 1)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.revision])

  const { consumeFocus, navigationSeq } = props
  // A second search hit can target the same mounted view. Wait for the document
  // (including any restored draft) before consuming the navigation request.
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const destination = consumeFocus(path, entry.entryId)
    if (!destination) return
    if (destination.line === undefined) {
      if (destination.focus) view.contentDOM.focus({ preventScroll: true })
      return
    }
    cancelPendingScrollRestore()
    userPlacedCursorRef.current = true
    if (destination.focus) view.focus()
    const doc = view.state.doc
    const line = doc.line(Math.max(1, Math.min(doc.lines, destination.line)))
    const anchor = Math.min(line.to, line.from + Math.max(0, (destination.column ?? 1) - 1))
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }) })
  }, [path, entry.entryId, navigationSeq, consumeFocus])

  const completion = props.completion
  const completionFeatures = completion?.features
  const completionReady =
    completionFeatures?.aiAvailable === true
    && completionFeatures.workbenchExtension
    && completionFeatures.tabCompletion
    && completion?.singleTurnNoToolsVerified !== false

  // M3 completion slot: reconfigures dynamically and stays empty (`[]`) unless backend `complete` capability is active.
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const ext =
      completionReady && latest.current.completion !== undefined
        ? createCompletionExtension(latest.current.completion)
        : []
    view.dispatch({ effects: completionSlot.reconfigure(ext) })
  }, [
    completionReady,
    completion?.enabled,
    completion?.learningPortReady,
    completion?.singleTurnNoToolsVerified,
    completion?.mode,
    completion?.debounceMs,
    completion?.inMathAndCode,
    completion?.cacheKey,
    completion?.maxPrefixChars,
    completion?.maxSuffixChars,
    path,
    entry.revision,
  ])

  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    view.dispatch({ effects: phrasesSlot.reconfigure(EditorState.phrases.of(getEditorPhrases())) })
  }, [locale, path, entry.revision])

  useEffect(() => {
    const view = viewRef.current
    if (view === null || !markdown) return
    const exts = appCtx?.pluginSnapshot.editorExtensions ?? []
    view.dispatch({ effects: pluginExtensionsSlot.reconfigure([...exts]) })
  }, [appCtx?.pluginSnapshot.editorExtensions, markdown, path, entry.revision])

  useEffect(() => {
    const view = viewRef.current
    if (view === null || !markdown) return
    const widgets = (appCtx?.pluginSnapshot.editorImageWidgets ?? []).map(item => ({
      key: `${item.pluginId}:${item.widgetId}`,
      spec: item.spec,
    }))
    view.dispatch({ effects: pluginImageWidgetsSlot.reconfigure(pluginImageWidgetsFacet.of(widgets)) })
  }, [appCtx?.pluginSnapshot.editorImageWidgets, markdown, path, entry.revision])

  const headings = useMemo(() => {
    if (!markdown) return [] as HeadingItem[]
    const doc = viewRef.current?.state.doc.toString() ?? entry.draftOverride ?? entry.text
    return extractHeadings(doc)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markdown, outlineTick, entry.text, entry.draftOverride])

  const activeHeadingIndex = useMemo(() => {
    let idx = -1
    for (let i = 0; i < headings.length; i += 1) {
      if (headings[i]!.line <= cursorLine) idx = i
      else break
    }
    return idx === -1 && headings.length > 0 ? 0 : idx
  }, [cursorLine, headings])

  const menuItems: MenuItem[] = [
    {
      label: t('ed2.ctx.cut'),
      disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
      onSelect: () => {
        const view = viewRef.current
        if (!view) return
        const { from, to } = view.state.selection.main
        if (from === to) return
        const text = view.state.sliceDoc(from, to)
        void navigator.clipboard.writeText(text).then(
          () => {
            view.dispatch({ changes: { from, to, insert: '' }, annotations: isolateHistory.of('full') })
            view.focus()
          },
          () => undefined,
        )
      },
    },
    {
      label: t('ed2.ctx.copy'),
      disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
      onSelect: () => {
        const view = viewRef.current
        if (!view) return
        const { from, to } = view.state.selection.main
        if (from !== to) void navigator.clipboard.writeText(view.state.sliceDoc(from, to)).catch(() => undefined)
      },
    },
    {
      label: t('ed2.ctx.paste'),
      onSelect: () => {
        const view = viewRef.current
        if (!view) return
        void navigator.clipboard.readText().then(
          text => {
            if (!text) return
            const { from, to } = view.state.selection.main
            view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length }, annotations: isolateHistory.of('full') })
            view.focus()
          },
          () => undefined,
        )
      },
    },
    {
      label: t('ed2.ctx.selectAll'),
      onSelect: () => {
        const view = viewRef.current
        if (!view) return
        view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
        view.focus()
      },
    },
    ...(markdown
      ? [
          {
            label: t('ed2.ctx.bold'),
            separator: true,
            disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
            onSelect: () => wrapSelection('**', '**'),
          },
          {
            label: t('ed2.ctx.highlight'),
            disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
            onSelect: () => wrapSelection('==', '=='),
          },
          ...(latest.current.onMarkCorrection !== undefined
            ? [{
                label: t('ed2.ctx.markCorrection'),
                separator: true,
                disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
                onSelect: () => latest.current.onMarkCorrection?.(),
              }]
            : []),
          ...(latest.current.onAskAgent !== undefined
            ? [{
                label: t('ed2.ctx.askAgent'),
                disabled: !viewRef.current || viewRef.current.state.selection.main.empty,
                onSelect: () => {
                  const view = viewRef.current
                  if (!view) return
                  const { from, to } = view.state.selection.main
                  if (from !== to) latest.current.onAskAgent?.(view.state.sliceDoc(from, to))
                },
              }]
            : []),
        ]
      : []),
  ]

  const onPasteCapture = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (!markdown) return
    const images = collectImageFiles(event.clipboardData?.files)
    if (images.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    void uploadAndInsertImages(images)
  }

  const onDropCapture = (event: ReactDragEvent<HTMLDivElement>) => {
    if (!markdown) return
    const images = collectImageFiles(event.dataTransfer?.files)
    if (images.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const dropPos = viewRef.current?.posAtCoords({ x: event.clientX, y: event.clientY }) ?? undefined
    void uploadAndInsertImages(images, dropPos ?? undefined)
  }

  const showAnchorPreview = (chip: HTMLElement) => {
    const parent = host.current
    if (!parent) return
    const matId = chip.dataset['materialId'] ?? ''
    const kind = chip.dataset['anchorKind'] ?? 'time'
    const startRaw = chip.dataset['anchorStart']
    const endRaw = chip.dataset['anchorEnd']
    const pageRaw = chip.dataset['anchorPage']
    const mat = appCtx?.app.store.getState().media.index.byId.get(matId)
    const title = mat?.title ?? (matId !== '' ? matId : t('ed2.anchor.source'))
    const meta = kind === 'time' && startRaw !== undefined
      ? endRaw !== undefined
        ? `${formatTimestamp(Number(startRaw))}–${formatTimestamp(Number(endRaw))}`
        : formatTimestamp(Number(startRaw))
      : pageRaw !== undefined
        ? t('ed2.anchor.page', { page: pageRaw })
        : (chip.dataset['anchorLabel'] ?? '')
    const tSec = kind === 'time' && startRaw !== undefined && Number.isFinite(Number(startRaw)) ? Number(startRaw) : undefined
    // An unregistered material has no frame or subtitles to ask for.
    const videoUrl = kind === 'time' && mat !== undefined ? `/media/${encodeURIComponent(matId)}` : undefined
    const cachedFrame = videoUrl !== undefined && tSec !== undefined ? (getCachedVideoFrame(videoUrl, tSec) ?? null) : null
    const hint = kind === 'time' ? t('ed2.anchor.hintTime') : t('ed2.anchor.hintEdit')
    const pr = parent.getBoundingClientRect()
    const cr = chip.getBoundingClientRect()
    const cardH = videoUrl !== undefined ? 210 : 84
    const left = Math.max(8, Math.min(Math.max(8, pr.width - 288), cr.left - pr.left))
    const below = cr.bottom - pr.top + 6
    const top = below + cardH > pr.height && cr.top - pr.top - cardH > 8 ? cr.top - pr.top - cardH - 4 : below
    setAnchorPreview({ left, top, kind, title, meta, hint, frameUrl: cachedFrame, materialId: matId, tSec })
    if (videoUrl !== undefined && tSec !== undefined) {
      if (cachedFrame === null) {
        void requestVideoFrame(videoUrl, tSec, 224).then(frameUrl => {
          if (frameUrl === null) return
          setAnchorPreview(prev =>
            prev && prev.materialId === matId && prev.tSec === tSec ? { ...prev, frameUrl } : prev,
          )
        })
      }
      void fetch(`${videoUrl}/subtitles.json`)
        .then(r => (r.ok ? r.json() : null))
        .then((data: { cues?: Array<{ start: number; end: number; text: string }> } | null) => {
          const cues = data?.cues
          if (!Array.isArray(cues) || cues.length === 0) return
          const hit =
            cues.find(c => tSec >= c.start && tSec <= c.end) ??
            cues.reduce((best, cur) => (Math.abs(cur.start - tSec) < Math.abs(best.start - tSec) ? cur : best), cues[0]!)
          if (!hit?.text) return
          setAnchorPreview(prev =>
            prev && prev.materialId === matId && prev.tSec === tSec ? { ...prev, subtitleText: hit.text } : prev,
          )
        })
        .catch(() => undefined)
    }
  }

  const onHostKeyDownCapture = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event)) return
    if (latexCmdTrigger !== null && latexCmdItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        setLatexCmdIdx(i => (i + 1) % latexCmdItems.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        setLatexCmdIdx(i => (i - 1 + latexCmdItems.length) % latexCmdItems.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const chosen = latexCmdItems[latexCmdIdx] ?? latexCmdItems[0]
        if (chosen !== undefined) {
          event.preventDefault()
          event.stopPropagation()
          applyLatexCommand(chosen)
          return
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setLatexCmdTrigger(null)
        return
      }
    }
    if (slashTrigger !== null && slashItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        event.stopPropagation()
        setSlashIdx(i => (i + 1) % slashItems.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        setSlashIdx(i => (i - 1 + slashItems.length) % slashItems.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        const chosen = slashItems[slashIdx] ?? slashItems[0]
        if (chosen !== undefined) {
          event.preventDefault()
          event.stopPropagation()
          applySlashCommand(chosen)
          return
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setSlashTrigger(null)
        return
      }
    } else if (slashTrigger !== null && event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setSlashTrigger(null)
      return
    }
    if (event.key === 'Escape' && (selBar !== null || anchorPreview !== null)) {
      event.preventDefault()
      event.stopPropagation()
      setSelBar(null)
      setAnchorPreview(null)
    }
  }

  const jumpToHeading = (heading: HeadingItem, closeAfter = false) => {
    const view = viewRef.current
    if (!view) return
    cancelPendingScrollRestore()
    const target = Math.min(heading.from, view.state.doc.length)
    view.dispatch({ selection: { anchor: target }, effects: EditorView.scrollIntoView(target, { y: 'center' }) })
    if (closeAfter) {
      setOutlineHover(false)
      if (outlineOpen) toggleOutline()
    }
    view.focus()
  }

  return (
    <div className={styles['shell']}>
      {markdown && toolbarOpen && (
          <div className={styles['toolbar']} role="toolbar" aria-label={t('ed2.toolbar.aria')} data-testid="editor-toolbar" onMouseDown={e => e.preventDefault()}>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.h2')} aria-label={t('ed2.toolbar.h2')} onClick={() => prefixCurrentLine('## ')}>
              <Icon name="heading" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.bold')} aria-label={t('ed2.toolbar.bold')} onClick={() => wrapSelection('**', '**', t('ed2.toolbar.bold'))}>
              <Icon name="bold" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.italic')} aria-label={t('ed2.toolbar.italic')} onClick={() => wrapSelection('*', '*', t('ed2.toolbar.italic'))}>
              <Icon name="italic" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.highlightTitle')} aria-label={t('ed2.toolbar.highlight')} onClick={() => wrapSelection('==', '==', t('ed2.toolbar.highlight'))}>
              <Icon name="highlight" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.inlineCode')} aria-label={t('ed2.toolbar.inlineCode')} onClick={() => wrapSelection('`', '`', 'code')}>
              <Icon name="code" size="xs" />
            </button>
            <span className={styles['toolSep']} aria-hidden />
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.bulletList')} aria-label={t('ed2.toolbar.bulletList')} onClick={() => prefixCurrentLine('- ')}>
              <Icon name="list" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.taskList')} aria-label={t('ed2.toolbar.taskList')} onClick={() => prefixCurrentLine('- [ ] ')}>
              <Icon name="checklist" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.quote')} aria-label={t('ed2.toolbar.quote')} onClick={() => prefixCurrentLine('> ')}>
              <Icon name="quote" size="xs" />
            </button>
            <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.insertLink')} aria-label={t('ed2.toolbar.insertLink')} onClick={insertLink}>
              <Icon name="link" size="xs" />
            </button>
            <div className={styles['toolbarRight']}>
              <button type="button" className={styles['toolBtn']} title={t('ed2.toolbar.collapse')} aria-label={t('ed2.toolbar.collapse')} onClick={toggleToolbar}>
                <Icon name="chevron-up" size="xs" />
              </button>
            </div>
          </div>
      )}

      <div className={styles['body']}>
        <div
          ref={host}
          className={styles['host']}
          data-width={props.wideMode ? 'wide' : 'standard'}
          onPasteCapture={onPasteCapture}
          onDropCapture={onDropCapture}
          onKeyDownCapture={onHostKeyDownCapture}
          onMouseDown={event => {
            const target = event.target as HTMLElement | null
            if (slashTrigger !== null && !target?.closest('[data-testid="slash-command-menu"]')) {
              setSlashTrigger(null)
            }
            if (latexCmdTrigger !== null && !target?.closest('[data-testid="latex-command-menu"]')) {
              setLatexCmdTrigger(null)
            }
            if (latexEditor !== null && !target?.closest('[data-testid="latex-quick-editor"]')) {
              setLatexEditor(null)
            }
          }}
          onPointerOver={event => {
            const chip = (event.target as HTMLElement | null)?.closest('.cm-anchor-chip') as HTMLElement | null
            if (chip !== null) showAnchorPreview(chip)
          }}
          onPointerOut={event => {
            const fromChip = (event.target as HTMLElement | null)?.closest('.cm-anchor-chip')
            const toChip = (event.relatedTarget as HTMLElement | null)?.closest('.cm-anchor-chip')
            if (fromChip !== null && fromChip !== toChip) setAnchorPreview(null)
          }}
          onFocusCapture={event => {
            const chip = (event.target as HTMLElement | null)?.closest('.cm-anchor-chip') as HTMLElement | null
            if (chip !== null) showAnchorPreview(chip)
          }}
          onBlurCapture={event => {
            const chip = (event.target as HTMLElement | null)?.closest('.cm-anchor-chip')
            if (chip !== null) setAnchorPreview(null)
          }}
          onContextMenu={event => {
            if (!markdown) return
            event.preventDefault()
            setCtxMenu({ x: event.clientX, y: event.clientY })
          }}
        >
          {selBar !== null && markdown && (
            <div
              ref={selBarRef}
              role="toolbar"
              aria-label={t('ed2.selBar.aria')}
              data-testid="editor-selection-toolbar"
              className={styles['selBar']}
              style={{ left: selBar.left, top: selBar.top }}
              onMouseDown={event => event.preventDefault()}
            >
              <button type="button" title={t('ed2.selBar.boldTitle')} aria-label={t('ed2.toolbar.bold')} className={styles['selBtn']} onClick={() => wrapSelection('**', '**')}>
                <Icon name="bold" size="xs" />
              </button>
              <button type="button" title={t('ed2.selBar.italicTitle')} aria-label={t('ed2.toolbar.italic')} className={styles['selBtn']} onClick={() => wrapSelection('*', '*')}>
                <Icon name="italic" size="xs" />
              </button>
              <button type="button" title={t('ed2.selBar.strike')} aria-label={t('ed2.selBar.strike')} className={styles['selBtn']} onClick={() => wrapSelection('~~', '~~')}>
                <Icon name="strike" size="xs" />
              </button>
              <button type="button" title={t('ed2.toolbar.highlightTitle')} aria-label={t('ed2.toolbar.highlight')} className={styles['selBtn']} onClick={() => wrapSelection('==', '==')}>
                <Icon name="highlight" size="xs" />
              </button>
              <button type="button" title={t('ed2.toolbar.inlineCode')} aria-label={t('ed2.toolbar.inlineCode')} className={styles['selBtn']} onClick={() => wrapSelection('`', '`')}>
                <Icon name="code" size="xs" />
              </button>
              <button type="button" title={t('ed2.toolbar.insertLink')} aria-label={t('ed2.toolbar.insertLink')} className={styles['selBtn']} onClick={insertLink}>
                <Icon name="link" size="xs" />
              </button>
              {(latest.current.onMarkCorrection !== undefined || latest.current.onAskAgent !== undefined) && (
                <span className={styles['selSep']} aria-hidden />
              )}
              {latest.current.onMarkCorrection !== undefined && (
                <button type="button" title={t('ed2.selBar.markCorrection')} aria-label={t('ed2.selBar.markCorrection')} className={styles['selBtn']} onClick={() => latest.current.onMarkCorrection?.()}>
                  <Icon name="ai" size="xs" /> {t('ed2.selBar.correction')}
                </button>
              )}
              {(latest.current.onAskAgent !== undefined || latest.current.onRunAiPrompt !== undefined) && (
                <>
                  <button
                    type="button"
                    title={t('ed2.selBar.polishTitle')}
                    className={styles['selBtn']}
                    onClick={() => (latest.current.onRunAiPrompt ?? latest.current.onAskAgent)?.(t('ed2.selBar.polishPrompt', { text: selBar.text }))}
                  >
                    {t('ed2.selBar.polish')}
                  </button>
                  <button
                    type="button"
                    title={t('ed2.selBar.conciseTitle')}
                    className={styles['selBtn']}
                    onClick={() => (latest.current.onRunAiPrompt ?? latest.current.onAskAgent)?.(t('ed2.selBar.concisePrompt', { text: selBar.text }))}
                  >
                    {t('ed2.selBar.concise')}
                  </button>
                  <button
                    type="button"
                    title={t('ed2.selBar.translateTitle')}
                    className={styles['selBtn']}
                    onClick={() => (latest.current.onRunAiPrompt ?? latest.current.onAskAgent)?.(t('ed2.selBar.translatePrompt', { text: selBar.text }))}
                  >
                    {t('ed2.selBar.translate')}
                  </button>
                  {latest.current.onAskAgent !== undefined && (
                    <button type="button" title={t('ed2.ctx.askAgent')} aria-label={t('ed2.ctx.askAgent')} className={`${styles['selBtn']} ${styles['selBtnAccent']}`} onClick={() => latest.current.onAskAgent?.(selBar.text)}>
                      <Icon name="ai" size="xs" /> {t('ed2.ctx.askAgent')}
                    </button>
                  )}
                </>
              )}
              {(appCtx?.pluginSnapshot.selectionActions ?? []).map(act => (
                <button
                  key={`${act.pluginId}:${act.spec.id}`}
                  type="button"
                  className={styles['selBtn']}
                  onClick={() => void act.spec.run(selBar.text)}
                >
                  {act.spec.label}
                </button>
              ))}
            </div>
          )}
          {slashTrigger !== null && markdown && slashItems.length > 0 && (
            <div
              role="listbox"
              aria-label={t('ed2.slash.menuAria')}
              data-testid="slash-command-menu"
              className={styles['slashMenu']}
              style={{ left: slashPos.left, top: slashPos.top }}
              onMouseDown={event => event.preventDefault()}
            >
              {slashItems.map((item, idx) => {
                const prevGroup = idx > 0 ? slashItems[idx - 1]?.group : undefined
                const showGroup = item.group !== undefined && item.group !== prevGroup
                return (
                  <div key={item.id}>
                    {showGroup && idx > 0 && <div className={styles['slashDiv']} />}
                    {showGroup && <div className={styles['slashGroup']}>{item.group}</div>}
                    <button
                      type="button"
                      role="option"
                      aria-selected={idx === slashIdx}
                      data-active={idx === slashIdx}
                      className={styles['slashItem']}
                      onMouseEnter={() => setSlashIdx(idx)}
                      onClick={() => applySlashCommand(item)}
                    >
                      <span>{item.label}</span>
                      <span className={styles['slashHint']}>{item.hint}</span>
                    </button>
                  </div>
                )
              })}
            </div>
          )}
          {latexCmdTrigger !== null && markdown && latexCmdItems.length > 0 && (
            <div
              role="listbox"
              aria-label={t('ed2.latex.menuAria')}
              data-testid="latex-command-menu"
              className={styles['slashMenu']}
              style={{ left: latexCmdPos.left, top: latexCmdPos.top }}
              onMouseDown={event => event.preventDefault()}
            >
              <div className={styles['slashGroup']}>{t('ed2.latex.menuGroup')}</div>
              {latexCmdItems.map((item, idx) => (
                <button
                  key={item.cmd}
                  type="button"
                  role="option"
                  aria-selected={idx === latexCmdIdx}
                  data-active={idx === latexCmdIdx}
                  className={styles['slashItem']}
                  onMouseEnter={() => setLatexCmdIdx(idx)}
                  onClick={() => applyLatexCommand(item)}
                >
                  <span className={styles['slashHint']}>\{item.cmd}</span>
                  <span>{item.detail}</span>
                </button>
              ))}
            </div>
          )}
          {latexEditor !== null && markdown && (
            <LatexQuickEditor
              key={`${latexEditor.from}:${latexEditor.to}`}
              initialLatex={latexEditor.latex}
              initialDisplay={latexEditor.display}
              position={{ left: latexEditor.left, top: latexEditor.top }}
              onApply={(nextLatex, nextDisplay) => {
                const view = viewRef.current
                const current = latexEditor
                setLatexEditor(null)
                if (!view) return
                const formatted = formatMathMarkdown(nextLatex, nextDisplay)
                const safeFrom = Math.min(current.from, view.state.doc.length)
                const safeTo = Math.min(current.to, view.state.doc.length)
                view.dispatch({
                  changes: { from: safeFrom, to: safeTo, insert: formatted },
                  selection: { anchor: safeFrom + formatted.length },
                  annotations: isolateHistory.of('full'),
                })
                view.focus()
              }}
              onSourceEdit={() => {
                const view = viewRef.current
                const pos = latexEditor.sourcePos
                setLatexEditor(null)
                if (!view) return
                const safePos = Math.min(pos, view.state.doc.length)
                view.dispatch({ selection: { anchor: safePos } })
                view.focus()
              }}
              onCancel={() => {
                setLatexEditor(null)
                viewRef.current?.focus()
              }}
            />
          )}
          {anchorPreview !== null && (
            <div
              role="tooltip"
              data-testid="anchor-preview-popover"
              className={styles['anchorPreview']}
              style={{ left: anchorPreview.left, top: anchorPreview.top }}
            >
              {anchorPreview.frameUrl && (
                <img src={anchorPreview.frameUrl} alt="" className={styles['anchorPreviewFrame']} />
              )}
              <div className={styles['anchorPreviewTop']}>
                {anchorPreview.kind === 'time' ? <Icon name="play" size="xs" /> : <Icon name="file-book" size="xs" />}
                <span>{anchorPreview.title}</span>
              </div>
              <div className={styles['anchorPreviewMeta']}>{anchorPreview.meta}</div>
              {anchorPreview.subtitleText && (
                <div className={styles['anchorPreviewSub']}>{anchorPreview.subtitleText}</div>
              )}
              <div className={styles['anchorPreviewHint']}>{anchorPreview.hint}</div>
            </div>
          )}
          {uploadingCount > 0 && (
            <div className={styles['uploadBanner']} role="status">
              {t('ed2.upload.uploading', { count: uploadingCount })}
            </div>
          )}
          {ctxMenu !== null && (
            <ContextMenu x={ctxMenu.x} y={ctxMenu.y} label={t('ed2.ctx.menuAria')} items={menuItems} onClose={() => setCtxMenu(null)} />
          )}

          {markdown && headings.length > 0 && !outlineVisible && (
            <div
              className={styles['miniOutline']}
              aria-label={t('ed2.outline.hoverAria')}
              data-testid="editor-mini-outline"
              onMouseEnter={openOutlineHover}
              onMouseLeave={scheduleCloseOutlineHover}
              onClick={openOutlineHover}
            >
              {headings.slice(0, 18).map((heading, idx) => (
                <span
                  key={`${heading.line}:${heading.from}`}
                  className={styles['miniOutlineTick']}
                  data-level={heading.level}
                  data-active={idx === activeHeadingIndex || undefined}
                />
              ))}
            </div>
          )}

          {markdown && outlineVisible && (
            <aside
              className={styles['outlinePopover']}
              aria-label={t('ed2.outline.aria')}
              data-testid="editor-outline"
              onMouseEnter={openOutlineHover}
              onMouseLeave={outlineOpen ? undefined : scheduleCloseOutlineHover}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.stopPropagation()
                  setOutlineHover(false)
                  if (outlineOpen) toggleOutline()
                  viewRef.current?.focus()
                }
              }}
            >
              <div className={styles['outlineHeader']}>
                <span>{t('ed2.outline.title')}</span>
                <button
                  type="button"
                  className={styles['outlineClose']}
                  aria-label={t('ed2.outline.closeAria')}
                  onClick={() => {
                    setOutlineHover(false)
                    if (outlineOpen) toggleOutline()
                  }}
                >
                  <Icon name="close" size="xs" />
                </button>
              </div>
              <div className={styles['outlineList']}>
                {headings.length === 0 ? (
                  <p className={styles['outlineEmpty']}>{t('ed2.outline.empty')}</p>
                ) : (
                  headings.map((heading, idx) => (
                    <button
                      key={`${heading.line}:${heading.from}`}
                      type="button"
                      className={styles['outlineItem']}
                      data-active={idx === activeHeadingIndex || undefined}
                      style={{ paddingLeft: `${8 + (heading.level - 1) * 12}px` }}
                      title={t('ed2.outline.jumpTitle', { line: heading.line, text: heading.text })}
                      onClick={() => jumpToHeading(heading, true)}
                    >
                      {heading.text}
                    </button>
                  ))
                )}
              </div>
            </aside>
          )}

          {markdown && (
            <PluginEditorOverlaySlot
              overlays={appCtx?.pluginSnapshot.editorOverlays ?? []}
              docPath={path}
              mode="edit"
              scrollEl={overlayEls?.scrollEl ?? null}
              contentEl={overlayEls?.contentEl ?? null}
              wideMode={props.wideMode === true}
              visible={props.visible !== false}
              layoutSignal={outlineTick}
              anchors={anchorService}
            />
          )}
        </div>
      </div>
    </div>
  )
}
