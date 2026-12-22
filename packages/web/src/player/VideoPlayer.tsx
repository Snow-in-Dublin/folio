import { formatAnchorLink, formatTimestamp } from '@folio/shared'
import { isolateHistory } from '@codemirror/commands'
import type { NoteBacklinkHit, NoteBindingView } from '@folio/protocol'
import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import { MarkdownText } from '../agent/MarkdownText.tsx'
import { useApp } from '../app/AppContext.tsx'
import { selectionInside } from '../editor/cache.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename, dirname, fileKind } from '../lib/files.ts'
import { usePresets } from '../library/usePresets.ts'
import { NoteTargetPicker } from '../notes/NoteTargetPicker.tsx'
import { applyFrozenInsert, captureInsertTarget, formatCueExcerpts } from '../notes/record.ts'
import type { FrozenInsertTarget } from '../notes/record.ts'
import { activeTabOf, allTabs } from '../state/editorGroups.ts'
import type { MaterialRow } from '../state/materials.ts'
import { overallPercent } from '../state/preprocess.ts'
import { constrainCenter, subtitleBounds } from '../state/subtitlePrefs.ts'
import type { SubtitleBackdrop, SubtitlePrefs } from '../state/subtitlePrefs.ts'
import { Button } from '../ui/Button.tsx'
import { useConfirm } from '../ui/Confirm.tsx'
import { applyEdits, correctionTargets, toggleAll, toggleOne } from './correction.ts'
import type { UpdatedLine } from './correction.ts'
import { CueRow } from './CueRow.tsx'
import { NewNoteInlinePanel } from './NewNoteInlinePanel.tsx'
import { SubtitleScrollbar } from './SubtitleScrollbar.tsx'
import type { ScrollLandmark } from './SubtitleScrollbar.tsx'
import { VideoBacklinksTab, VideoBookmarksTab } from './VideoSideTabs.tsx'
import { PluginPlayerSideTabView } from '../plugins/PluginSlots.tsx'
import { VideoPlayerPopovers, VideoPreprocessDialog } from './VideoPlayerPopovers.tsx'
import { activeCoveringCueIndex, cueIndexAt, cuesSorted, readPages } from './transcript.ts'
import { getCachedVideoFrame, requestVideoFrame } from './videoFramePreview.ts'
import type { Cue } from './transcript.ts'
import {
  FALLBACK_ROW_HEIGHT,
  OVERSCAN_ROWS,
  RATE_RANGE,
  SEEK_STEPS,
  SEEK_STEP_STORAGE_KEY,
  SPEEDS_DESC,
  STALL_MS,
  VIDEO_SPLIT_STORAGE_KEY,
  VIRTUAL_THRESHOLD,
  WIDE_SPLIT_STORAGE_KEY,
  computeTranscriptOffsets,
  computeVirtualRange,
  findRowAtOffset,
  keyTargetIgnored,
  pickSiblingVideos,
  readBookmarks,
  readSeekStep,
  readVideoSplit,
  readWideSplit,
  shouldLoopAB,
  sidecar,
  stripMediaExt,
  stripNoteExt,
  toggleBookmarkAt,
  writeBookmarks,
} from './videoHelpers.ts'
import type {
  ChapterSection,
  NoteInsert,
  OutlineItem,
  PopId,
  SeekStep,
  TabId,
  TranscriptResult,
  VideoBookmark,
  VirtualRange,
} from './videoHelpers.ts'
import styles from './VideoPlayer.module.css'

export {
  FALLBACK_ROW_HEIGHT,
  SEEK_STEPS,
  SEEK_STEP_STORAGE_KEY,
  VIRTUAL_THRESHOLD,
  computeTranscriptOffsets,
  computeVirtualRange,
  findRowAtOffset,
  pickSiblingVideos,
  readBookmarks,
  readSeekStep,
  shouldLoopAB,
  toggleBookmarkAt,
  writeBookmarks,
}
export type { SeekStep, VideoBookmark, VirtualRange }

export function VideoPlayer({
  path,
  material,
  active,
  visible = active,
  registered = true,
}: {
  path: string
  material: MaterialRow
  active: boolean
  visible?: boolean
  registered?: boolean
}) {
  const { client, connection, toast, editor, dispatchEditor, layout, dispatchLayout, runtime, media, app, openAnchor, workspaceStamp, docs, openFile, flushWorkspaceState, pluginSnapshot } = useApp()
  const [pluginSideTabKey, setPluginSideTabKey] = useState<string | null>(null)
  const activePluginSideTab = useMemo(
    () => (pluginSideTabKey === null ? undefined : pluginSnapshot.playerSideTabs.find(t => `${t.pluginId}:${t.tabId}` === pluginSideTabKey)),
    [pluginSideTabKey, pluginSnapshot.playerSideTabs],
  )
  const { subtitlePrefs, videos } = runtime
  const { liveEditors, editorCache, pendingEditorInsert } = runtime.editors
  const jobs = useStore(app.store, state => state.media.jobs)
  const presets = usePresets(client, connection)
  const job = jobs.get(material.id)
  const lastNote = useStore(app.store, state => state.media.lastNote)
  const notes = allTabs(editor).filter(tab => fileKind(tab) === 'markdown' || fileKind(tab) === 'text')
  const [binding, setBinding] = useState<NoteBindingView | null>(null)
  // Co-visible split note: ONLY show 时间/摘录 when a Markdown/text editor is simultaneously visible side-by-side in another split pane!
  const coVisibleNote =
    editor.groups.length > 1
      ? editor.groups
          .filter(g => g.active !== path && g.active !== null)
          .map(g => g.active as string)
          .find(tab => fileKind(tab) === 'markdown' || fileKind(tab) === 'text')
      : undefined
  const note = coVisibleNote ?? binding?.defaultNotePath ?? (lastNote && notes.includes(lastNote) ? lastNote : notes[0])
  const hasOpenNote = coVisibleNote !== undefined

  const root = useRef<HTMLDivElement>(null)
  const mediaColRef = useRef<HTMLElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const controlsRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const bmScrollerRef = useRef<HTMLDivElement>(null)
  const blScrollerRef = useRef<HTMLDivElement>(null)
  const virtualContainerRef = useRef<HTMLDivElement>(null)
  const scrubWrapRef = useRef<HTMLDivElement>(null)
  const preprocessDialogRef = useRef<HTMLDialogElement>(null)
  const preprocessTitleId = useId()

  const abBtnRef = useRef<HTMLButtonElement>(null)
  const speedBtnRef = useRef<HTMLButtonElement>(null)
  const volBtnRef = useRef<HTMLButtonElement>(null)
  const ccBtnRef = useRef<HTMLButtonElement>(null)
  const moreBtnRef = useRef<HTMLButtonElement>(null)
  const subSearchInputRef = useRef<HTMLInputElement>(null)

  const userInteractedRef = useRef(false)
  const restoredSavedRef = useRef(false)
  const lastRememberRef = useRef(0)
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const receiptTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const videoClickTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const stallTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const stopAt = useRef<number | undefined>(undefined)
  const expectedScroll = useRef<number | undefined>(undefined)
  const drag = useRef(false)
  const dragState = useRef<{ dx: number; dy: number } | undefined>(undefined)
  const splitDragRef = useRef<{ startY: number; startRatio: number; avail: number } | null>(null)
  const measureRafRef = useRef<number | undefined>(undefined)
  const measuredHeightsRef = useRef(new Map<number, number>())
  const pendingScrollRef = useRef<{ index: number; offset: number } | null>(null)
  const rowRefs = useRef(new Map<number, HTMLDivElement>())
  const chRefs = useRef(new Map<string, HTMLDivElement>())
  const jumpRefs = useRef(new Map<number, HTMLDivElement>())
  const cueEditRef = useRef<HTMLTextAreaElement | null>(null)
  const tabScrollRef = useRef<Record<TabId, number>>({ subtitles: 0, bookmarks: 0, backlinks: 0 })

  const [cues, setCues] = useState<Cue[] | null>(null)
  const [fallback, setFallback] = useState<TranscriptResult['fallback']>('none')
  const [sidecarError, setSidecarError] = useState<'too_large' | 'corrupt' | undefined>(undefined)
  const [outlineItems, setOutlineItems] = useState<OutlineItem[]>([])
  const [outlineSummary, setOutlineSummary] = useState<string | undefined>(undefined)
  const [showKeypoints, setShowKeypoints] = useState(false)
  const [chunkItems, setChunkItems] = useState<{ n: number; start: number; end: number; keyPoints: { t: number; text: string }[]; terms: string[]; onScreenText: string[] }[]>([])
  const [summaryOpen, setSummaryOpen] = useState(false)

  const [playing, setPlaying] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [bufferedEnd, setBufferedEnd] = useState(0)
  const [rate, setRate] = useState(() => media.rateFor(material.id))
  const [customRateDraft, setCustomRateDraft] = useState(() => String(media.rateFor(material.id)))
  const [rateError, setRateError] = useState(false)
  const [volume, setVolume] = useState(() => media.read().prefs.volume)
  const [muted, setMuted] = useState(() => media.read().prefs.muted)
  const [subtitle, setSubtitle] = useState<SubtitlePrefs>(() => subtitlePrefs.get(material.id))
  const [dragging, setDragging] = useState(false)
  const [canvas, setCanvas] = useState({ width: 0, height: 0, ratio: 0 })
  const [caption, setCaption] = useState({ width: 0, height: 0 })
  const [controlsHeight, setControlsHeight] = useState(64)
  const [playerBox, setPlayerBox] = useState({ width: 0, height: 0 })
  const [splitRatio, setSplitRatio] = useState(readVideoSplit)
  const [wideSplit, setWideSplit] = useState(readWideSplit)
  const [seekStep, setSeekStep] = useState<SeekStep>(() => readSeekStep())
  const [bookmarks, setBookmarks] = useState<VideoBookmark[]>(() => readBookmarks(material.id))
  const [loopA, setLoopA] = useState<number | null>(null)
  const [loopB, setLoopB] = useState<number | null>(null)
  const [scrubHover, setScrubHover] = useState<{ time: number; pct: number } | null>(null)
  const [scrubFrame, setScrubFrame] = useState<string | null>(null)
  const [siblings, setSiblings] = useState<{ siblings: string[]; prev: string | null; next: string | null }>({ siblings: [], prev: null, next: null })
  const [isFullscreen, setIsFullscreen] = useState(false)

  const [pop, setPop] = useState<PopId>(null)
  const [tab, setTab] = useState<TabId>('subtitles')
  const [transcriptFolded, setTranscriptFolded] = useState(() => {
    try { return window.localStorage.getItem(`folio:sub-fold:${material.id}`) === '1' } catch { return false }
  })
  const [preprocessOpen, setPreprocessOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const [pendingNote, setPendingNote] = useState<NoteInsert | null>(null)
  const [receipt, setReceipt] = useState<{ target: string; label: string; undo?: () => { ok: boolean; reason?: string } } | null>(null)

  const [subSearchOpen, setSubSearchOpen] = useState(false)
  const [subSearchQuery, setSubSearchQuery] = useState('')
  const [subSearchIdx, setSubSearchIdx] = useState(0)

  const [virtualScrollTop, setVirtualScrollTop] = useState(0)
  const [scrollerHeight, setScrollerHeight] = useState(500)
  const [heightsVersion, setHeightsVersion] = useState(0)

  const [activeCue, setActiveCue] = useState(0)
  const [highlightUntil, setHighlightUntil] = useState(0)
  const [follow, setFollow] = useState(true)
  const [offCue, setOffCue] = useState(false)
  const [mediaError, setMediaError] = useState<string | null>(null)
  const [buffering, setBuffering] = useState(false)
  const [srcVersion, setSrcVersion] = useState(0)
  const [adding, setAdding] = useState(false)
  const [pendingVersion, setPendingVersion] = useState<string>()
  const [savedDraft, setSavedDraft] = useState<string>()
  const [reload, setReload] = useState(0)
  const [total, setTotal] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [revision, setRevision] = useState<string>()
  const [review, setReview] = useState<UpdatedLine[]>([])
  const [corrected, setCorrected] = useState<TranscriptResult['corrected']>()
  const confirm = useConfirm()
  const [batchVersion, setBatchVersion] = useState<string>()
  const batch = Boolean(revision && batchVersion === revision)
  const returnTop = useRef(0)
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set())
  const [editing, setEditing] = useState<{ index: number; draft: string } | null>(null)
  const [changed, setChanged] = useState<ReadonlyMap<number, string>>(() => new Map())
  const [saving, setSaving] = useState(false)
  const [correcting, setCorrecting] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [focusCueTarget, setFocusCueTarget] = useState<{ materialId: string; index: number } | null>(null)
  const [refocusEdit, setRefocusEdit] = useState(false)

  // Inline Backlinks tab state
  const [blScope, setBlScope] = useState<'all' | 'time' | 'window'>('all')
  const [blAnchorTime, setBlAnchorTime] = useState(0)
  const [blHits, setBlHits] = useState<NoteBacklinkHit[]>([])
  const [blPossible, setBlPossible] = useState<NoteBacklinkHit[]>([])
  const [blStatus, setBlStatus] = useState<{ scanned: number; pending: number; skipped: number; broken: number; truncated: boolean } | null>(null)
  const [blQuery, setBlQuery] = useState('')
  const [blLoading, setBlLoading] = useState(false)
  const [blError, setBlError] = useState<string | null>(null)

  const toggleWideSplit = () => {
    setWideSplit(prev => {
      const next = !prev
      try { window.localStorage.setItem(WIDE_SPLIT_STORAGE_KEY, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const toggleTranscriptFold = () => {
    setTranscriptFolded(prev => {
      const next = !prev
      try { window.localStorage.setItem(`folio:sub-fold:${material.id}`, next ? '1' : '0') } catch { /* ignore */ }
      return next
    })
  }

  const switchTab = (next: TabId) => {
    if (next === tab) {
      if (transcriptFolded) toggleTranscriptFold()
      return
    }
    const curEl = tab === 'subtitles' ? scroller.current : tab === 'bookmarks' ? bmScrollerRef.current : blScrollerRef.current
    if (curEl) tabScrollRef.current[tab] = curEl.scrollTop
    setTab(next)
    if (next === 'backlinks') setBlAnchorTime(Math.floor(videoRef.current?.currentTime ?? time))
    if (transcriptFolded) toggleTranscriptFold()
    requestAnimationFrame(() => {
      const destEl = next === 'subtitles' ? scroller.current : next === 'bookmarks' ? bmScrollerRef.current : blScrollerRef.current
      if (destEl) {
        if (next === 'subtitles') expectedScroll.current = tabScrollRef.current.subtitles
        destEl.scrollTop = tabScrollRef.current[next]
      }
    })
  }

  useEffect(() => {
    if (connection !== 'open') return
    void media.reloadMaterials().catch(() => undefined)
  }, [media, connection, path])

  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void client.request('fs/list', { path: dirname(path) }).then(
      result => {
        if (!cancelled) setSiblings(pickSiblingVideos(result.entries, path))
      },
      () => {
        if (!cancelled) setSiblings({ siblings: [], prev: null, next: null })
      },
    )
    return () => { cancelled = true }
  }, [client, connection, path])

  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void client.request('notes/bindings/get', { materialId: material.id }).then(
      view => { if (!cancelled) setBinding(view) },
      () => undefined,
    )
    return () => { cancelled = true }
  }, [client, connection, material.id])

  // Auto-load outline/chapters when preprocess job is done to merge into unified 字幕 stream
  useEffect(() => {
    setOutlineItems([])
    setOutlineSummary(undefined)
    if (connection !== 'open' || !registered || job?.phase !== 'done') return
    let cancelled = false
    void client.request('materials/outline', { id: material.id }).then(
      result => {
        if (cancelled) return
        setOutlineItems(result.outline)
        setOutlineSummary(result.summary)
      },
      (error: unknown) => {
        if (cancelled) return
        if (error instanceof GatewayRequestError && ['not_ready', 'not_found'].includes(error.code)) return
        setOutlineItems([])
      },
    )
    return () => { cancelled = true }
  }, [client, connection, material.id, registered, job?.phase])

  // Silently preload chunk keypoints/terms/onScreenText when indexed so toggling 要点 is instant (zero loading flash).
  useEffect(() => {
    setChunkItems([])
    if (connection !== 'open' || !registered || job?.phase !== 'done') return
    let cancelled = false
    const parsePointTime = (raw: unknown, fallback: number): number => {
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'string') {
        const match = /[?&]t=(\d+(?:\.\d+)?)/.exec(raw)
        if (match) return Number(match[1])
      }
      return fallback
    }
    void client.request('materials/get', { id: material.id }).then(
      async res => {
        if (cancelled) return
        const doneChunks = (res.manifest?.chunks ?? []).filter(c => c.status === 'done')
        if (doneChunks.length === 0) return
        const loaded = await Promise.all(
          doneChunks.slice(0, 60).map(row =>
            client.request('materials/chunk', { id: material.id, n: row.n }).then(
              body => {
                const start = typeof body.start === 'number' ? body.start : 0
                const end = typeof body.end === 'number' ? body.end : start
                const keyPoints = Array.isArray(body.keyPoints)
                  ? body.keyPoints
                      .filter(kp => typeof kp?.text === 'string' && kp.text.trim() !== '')
                      .map(kp => ({
                        t: parsePointTime(kp.anchor, start),
                        text: kp.text.trim(),
                      }))
                  : []
                return {
                  n: typeof body.n === 'number' ? body.n : row.n,
                  start,
                  end,
                  keyPoints,
                  terms: Array.isArray(body.terms) ? body.terms.filter((x): x is string => typeof x === 'string') : [],
                  onScreenText: Array.isArray(body.onScreenText) ? body.onScreenText.filter((x): x is string => typeof x === 'string') : [],
                }
              },
              () => null,
            ),
          ),
        )
        if (cancelled) return
        setChunkItems(loaded.filter((item): item is NonNullable<typeof item> => item !== null))
      },
      () => undefined,
    )
    return () => { cancelled = true }
  }, [client, connection, job?.phase, job?.runId, material.id, registered])

  const loadBacklinks = useCallback(async () => {
    if (connection !== 'open') return
    setBlLoading(true)
    setBlError(null)
    try {
      const res = await client.request('notes/backlinks', {
        materialId: material.id,
        ...(blScope === 'time' ? { tSec: blAnchorTime } : {}),
        ...(blScope === 'window' ? { fromSec: Math.max(0, blAnchorTime - 15), toSec: blAnchorTime + 15 } : {}),
      })
      setBlHits(res.hits)
      setBlStatus(res.status)
    } catch (cause) {
      setBlError(describeError(cause))
    } finally {
      setBlLoading(false)
    }
  }, [client, connection, material.id, blScope, blAnchorTime])

  useEffect(() => {
    if (tab !== 'backlinks') return
    void loadBacklinks()
  }, [tab, loadBacklinks])

  const rebuildBacklinks = async () => {
    setBlLoading(true)
    try {
      await client.request('notes/refs/rebuild', {})
      toast(t('player2.backlinksRebuilt'), 'success')
      await loadBacklinks()
    } catch (cause) {
      setBlError(describeError(cause))
    } finally {
      setBlLoading(false)
    }
  }

  const searchPossible = async () => {
    const q = blQuery.trim()
    if (q === '') return
    try {
      const res = await client.request('notes/possibleSources', { queryText: q, materialId: material.id, limit: 10 })
      setBlPossible(res.hits)
    } catch (cause) {
      setBlError(describeError(cause))
    }
  }

  useEffect(() => {
    setBookmarks(readBookmarks(material.id))
    setLoopA(null)
    setLoopB(null)
    measuredHeightsRef.current.clear()
    setHeightsVersion(v => v + 1)
    setVirtualScrollTop(0)
    setBlHits([])
    setBlPossible([])
    setBlStatus(null)
    setPop(null)
  }, [material.id])

  useEffect(() => {
    const node = scroller.current
    if (!node) return
    const measure = () => {
      if (node.clientHeight > 0) setScrollerHeight(node.clientHeight)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [transcriptFolded, tab])

  useEffect(() => () => {
    if (videoClickTimerRef.current !== undefined) clearTimeout(videoClickTimerRef.current)
    if (measureRafRef.current !== undefined) cancelAnimationFrame(measureRafRef.current)
    if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current)
    if (receiptTimerRef.current !== undefined) clearTimeout(receiptTimerRef.current)
  }, [])

  useEffect(() => {
    const element = controlsRef.current
    if (element === null) return
    const measure = (): void => {
      if (element.offsetHeight > 0) setControlsHeight(element.offsetHeight)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const measure = (): void => {
      setPlayerBox({ width: el.clientWidth, height: el.clientHeight })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [active])

  useEffect(() => {
    const onFs = () => setIsFullscreen(document.fullscreenElement === mediaColRef.current || document.fullscreenElement === stageRef.current)
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  const toggleFullscreen = (): void => {
    const target = mediaColRef.current ?? stageRef.current
    if (target === null) return
    if (document.fullscreenElement === target || document.fullscreenElement === stageRef.current) {
      void document.exitFullscreen().catch(() => undefined)
    } else if (typeof target.requestFullscreen === 'function') {
      void target.requestFullscreen().catch(() => undefined)
    }
  }

  const updateSplit = (next: number): void => {
    const clamped = Math.max(0.3, Math.min(0.76, Math.round(next * 1000) / 1000))
    setSplitRatio(clamped)
    try { window.localStorage.setItem(VIDEO_SPLIT_STORAGE_KEY, String(clamped)) } catch { /* ignore */ }
  }

  useEffect(() => {
    const el = preprocessDialogRef.current
    if (!el) return
    if (preprocessOpen) {
      if (!el.open) el.showModal()
    } else if (el.open) {
      el.close()
    }
  }, [preprocessOpen])

  useEffect(() => client.subscribe(message => {
    if (message.type === 'materials/transcriptChanged' && message.id === material.id) {
      setPendingVersion(message.revision)
    } else if (message.type === 'hello') {
      setPendingVersion('reconnect')
    }
  }), [client, material.id])

  useEffect(() => {
    if (!pendingVersion || saving || correcting || restoring) return
    if (pendingVersion !== revision) {
      if (editing !== null) return
      setReload(value => value + 1)
    }
    setPendingVersion(undefined)
  }, [pendingVersion, revision, editing, saving, correcting, restoring])

  useEffect(() => {
    let cancelled = false
    setRevision(undefined)
    setLoadFailed(false)
    setBatchVersion(undefined)
    setSelected(new Set())
    setChanged(new Map())
    const load = async () => {
      try {
        await readPages(
          (offset, version) => client.request('materials/transcript', { id: material.id, offset, limit: 2000, revision: version }),
          (rows, page) => {
            if (rows.length === 0 && page.total === 0) {
              void sidecar(material.id).then(sc => {
                if (cancelled) return
                if (sc.segments.length > 0) {
                  if (!cuesSorted(sc.segments)) sc.segments.sort((a, b) => a.start - b.start)
                  setCues(sc.segments)
                  setTotal(sc.segments.length)
                  setFallback('not_ready')
                  setSidecarError(sc.error)
                  setCorrected(undefined)
                } else {
                  setCues(rows)
                  setTotal(0)
                  setFallback('none')
                  setSidecarError(sc.error)
                  setCorrected(page.corrected)
                }
              })
              return
            }
            setCues(rows)
            setTotal(page.total)
            setFallback('none')
            setSidecarError(undefined)
            setCorrected(page.corrected)
            if (rows.length === page.total) setRevision(page.revision)
          },
          () => !cancelled,
        )
      } catch (error) {
        if (cancelled) return
        if (!(error instanceof GatewayRequestError) ||
          (error.code !== 'not_ready' && error.code !== 'corrupt' && error.code !== 'not_found')) throw error
        const sc = await sidecar(material.id)
        if (cancelled) return
        const rows = sc.segments
        if (!cuesSorted(rows)) rows.sort((a, b) => a.start - b.start)
        setCues(rows)
        setTotal(rows.length)
        setFallback(error.code)
        setSidecarError(sc.error)
        setCorrected(undefined)
      }
    }
    void load().catch(() => {
      if (!cancelled) setLoadFailed(true)
    })
    return () => { cancelled = true }
  }, [client, material.id, path, reload])

  useEffect(() => {
    if (visible) return
    const video = videoRef.current
    if (video !== null && !video.paused) video.pause()
  }, [visible])

  useEffect(() => {
    if (registered) return
    clearStall()
    const video = videoRef.current
    if (video === null) return
    video.pause()
    video.removeAttribute('src')
    video.load()
  }, [registered])

  const reregister = (): void => {
    if (adding) return
    setAdding(true)
    void client.request('materials/register', { path }).then(
      () => { if (media.isCurrent()) setAdding(false) },
      () => {
        if (!media.isCurrent()) return
        setAdding(false)
        toast(t('player.mediaGeneric'), 'error')
      },
    )
  }

  useEffect(() => {
    const video = videoRef.current
    if (video === null) return
    video.playbackRate = rate
    video.volume = volume
    video.muted = muted
  }, [rate, volume, muted, srcVersion])

  const applyPrefs = (patch: { rate?: number; volume?: number; muted?: boolean }): void => {
    if (!media.isCurrent()) return
    if (patch.rate === undefined) media.setPrefs(patch)
    if (patch.rate !== undefined) {
      media.setRate(material.id, patch.rate)
      setRate(patch.rate)
      setCustomRateDraft(String(patch.rate))
    }
    if (patch.volume !== undefined) setVolume(patch.volume)
    if (patch.muted !== undefined) setMuted(patch.muted)
  }

  const commitCustomRate = (): void => {
    const value = Number(customRateDraft.trim())
    if (!Number.isFinite(value) || value < RATE_RANGE.min || value > RATE_RANGE.max) {
      setRateError(true)
      return
    }
    setRateError(false)
    applyPrefs({ rate: Math.round(value * 100) / 100 })
    setPop(null)
  }

  const updateSeekStep = (next: SeekStep): void => {
    setSeekStep(next)
    try { window.localStorage.setItem(SEEK_STEP_STORAGE_KEY, String(next)) } catch { /* ignore */ }
  }

  const toggleBookmark = (): void => {
    const now = videoRef.current?.currentTime ?? time
    if (!Number.isFinite(now)) return
    const covering = cues !== null && cues.length > 0 ? activeCoveringCueIndex(cues, now) : -1
    const snippet = covering >= 0 ? cues?.[covering]?.text : undefined
    setBookmarks(prev => {
      const { next, action } = toggleBookmarkAt(prev, now, snippet)
      writeBookmarks(material.id, next)
      toast(action === 'added' ? t('player2.bookmarkAdded', { time: formatTimestamp(now) }) : t('player2.bookmarkRemoved', { time: formatTimestamp(now) }), 'info')
      return next
    })
  }

  const removeBookmarkAt = (targetTime: number): void => {
    setBookmarks(prev => {
      const next = prev.filter(b => b.time !== targetTime)
      writeBookmarks(material.id, next)
      return next
    })
  }

  const list = cues ?? []
  const virtualized = list.length > VIRTUAL_THRESHOLD

  const chapters = useMemo<ChapterSection[]>(() => {
    const valid = outlineItems
      .filter((item): item is OutlineItem & { start: number } => typeof item.start === 'number' && Number.isFinite(item.start) && item.start >= 0)
      .sort((a, b) => a.start - b.start)
    return valid.map((item, idx) => ({
      id: `ch-${idx}`,
      index: String(idx + 1).padStart(2, '0'),
      title: item.title,
      start: item.start,
      end: item.end ?? valid[idx + 1]?.start ?? (duration > item.start ? duration : undefined),
    }))
  }, [outlineItems, duration])

  // Map each chapter to the first cue starting inside/after it so sticky headers stay strictly in sync.
  const chapterHeaderByCue = useMemo(() => {
    const map = new Map<number, ChapterSection>()
    if (chapters.length === 0 || list.length === 0) return map
    for (const ch of chapters) {
      let idx = list.findIndex(c => c.start >= ch.start)
      if (idx < 0) idx = list.length - 1
      if (!map.has(idx)) map.set(idx, ch)
    }
    return map
  }, [chapters, list])

  // Map each processed chunk's keypoints/terms/OCR to the first cue starting inside/after it for inline display.
  const chunksByCue = useMemo(() => {
    const map = new Map<number, typeof chunkItems>()
    if (!showKeypoints || chunkItems.length === 0 || list.length === 0) return map
    for (const chunk of chunkItems) {
      if (chunk.keyPoints.length === 0 && chunk.terms.length === 0 && chunk.onScreenText.length === 0) continue
      let idx = list.findIndex(c => c.start >= chunk.start)
      if (idx < 0) idx = list.length - 1
      const bucket = map.get(idx) ?? []
      bucket.push(chunk)
      map.set(idx, bucket)
    }
    return map
  }, [chunkItems, list, showKeypoints])

  const currentChapter = useMemo(() => {
    if (chapters.length === 0) return undefined
    let activeCh = chapters[0]
    for (const ch of chapters) {
      if (time >= ch.start) activeCh = ch
    }
    return activeCh
  }, [chapters, time])

  const transcriptOffsets = useMemo(
    () => (virtualized ? computeTranscriptOffsets(list.length, measuredHeightsRef.current, FALLBACK_ROW_HEIGHT) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [virtualized, list.length, heightsVersion],
  )
  const virtualRange = useMemo<VirtualRange>(
    () => (transcriptOffsets !== null
      ? computeVirtualRange(transcriptOffsets, virtualScrollTop, scrollerHeight, OVERSCAN_ROWS)
      : { start: 0, end: list.length, topSpacer: 0, bottomSpacer: 0, totalHeight: 0 }),
    [transcriptOffsets, virtualScrollTop, scrollerHeight, list.length],
  )

  const isRowVisible = (index: number): boolean => {
    const node = scroller.current
    if (!node) return false
    const row = rowRefs.current.get(index)
    if (row) {
      const top = row.offsetTop
      const bottom = top + row.offsetHeight
      return top >= node.scrollTop && bottom <= node.scrollTop + node.clientHeight
    }
    if (transcriptOffsets !== null && index >= 0 && index < transcriptOffsets.length - 1) {
      const baseOffset = virtualContainerRef.current?.offsetTop ?? 0
      const top = baseOffset + transcriptOffsets[index]!
      const bottom = baseOffset + transcriptOffsets[index + 1]!
      return top >= node.scrollTop && bottom <= node.scrollTop + node.clientHeight
    }
    return false
  }

  const scrollToIndex = (index: number, offset = 46): void => {
    const node = scroller.current
    if (!node || index < 0 || index >= list.length) return
    const row = rowRefs.current.get(index)
    if (row) {
      const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight)
      const top = Math.min(maxScroll, Math.max(0, row.offsetTop - offset))
      expectedScroll.current = top
      node.scrollTop = top
      if (virtualized) setVirtualScrollTop(top)
      pendingScrollRef.current = null
      return
    }
    if (transcriptOffsets !== null && index < transcriptOffsets.length - 1) {
      const baseOffset = virtualContainerRef.current?.offsetTop ?? 0
      const totalH = baseOffset + transcriptOffsets[transcriptOffsets.length - 1]!
      const maxScroll = Math.max(0, totalH - node.clientHeight)
      const top = Math.min(maxScroll, Math.max(0, baseOffset + transcriptOffsets[index]! - offset))
      expectedScroll.current = top
      node.scrollTop = top
      setVirtualScrollTop(top)
      pendingScrollRef.current = { index, offset }
    }
  }

  useLayoutEffect(() => {
    const pending = pendingScrollRef.current
    const node = scroller.current
    if (!pending || !node) return
    const row = rowRefs.current.get(pending.index)
    if (!row) return
    pendingScrollRef.current = null
    const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight)
    const top = Math.min(maxScroll, Math.max(0, row.offsetTop - pending.offset))
    if (Math.abs(node.scrollTop - top) > 2) {
      expectedScroll.current = top
      node.scrollTop = top
      setVirtualScrollTop(top)
    }
  }, [virtualRange.start, virtualRange.end, heightsVersion])

  const insertCtx = () => ({
    docs,
    liveEditors: liveEditors as unknown as Map<string, import('@codemirror/view').EditorView>,
    editorCache: editorCache as unknown as Map<string, { entryId: number; revision: number; state: import('@codemirror/state').EditorState }>,
    pendingEditorInsert,
    openTabs: () => allTabs(app.store.getState().editor.groups),
    currentStamp: () => docs.workspaceStamp,
    activateTab: (nextTab: string) => dispatchEditor({ type: 'activate', tab: nextTab }),
  })

  const insertMarkdown = (target: string, markdown: string, frozenArg?: FrozenInsertTarget | null): void => {
    const ctx = insertCtx()
    const frozen = frozenArg !== undefined ? frozenArg : captureInsertTarget(ctx, target)
    const showReceipt = (undo?: () => { ok: boolean; reason?: string }) => {
      if (receiptTimerRef.current !== undefined) clearTimeout(receiptTimerRef.current)
      setReceipt({
        target,
        label: t('player2.receiptSavedTo', { name: stripNoteExt(basename(target)) }),
        ...(undo === undefined ? {} : { undo }),
      })
      receiptTimerRef.current = setTimeout(() => setReceipt(null), 6500)
    }
    const onQueuedReceipt = (v: import('@codemirror/view').EditorView, from: number, before: string, insertedLength = markdown.length) => {
      const insertedDoc = v.state.doc
      const entryId = docs.get(target)?.entryId
      showReceipt(() => {
        const live = liveEditors.get(target)
        if (!media.isCurrent() || docs.get(target)?.entryId !== entryId || !live || live.state.doc !== insertedDoc) {
          return { ok: false, reason: t('player2.undoConflict') }
        }
        live.dispatch({
          changes: { from, to: from + insertedLength, insert: before },
          annotations: isolateHistory.of('full'),
        })
        return { ok: true }
      })
    }
    if (frozen === null) {
      const openList = allTabs(app.store.getState().editor.groups)
      if (!openList.includes(target)) {
        pendingEditorInsert.queue(target, markdown, onQueuedReceipt)
        const groupsNow = app.store.getState().editor.groups.groups
        const otherGroup = groupsNow.find(g => g.active !== path)
        openFile(target, otherGroup ? { group: otherGroup.id, focus: false } : { focus: false })
      } else {
        toast(t('player2.noteLoading'), 'warning')
      }
      return
    }
    const outcome = applyFrozenInsert(ctx, frozen, markdown, onQueuedReceipt)
    if (!outcome.ok) {
      const msg =
        outcome.reason === 'stale_scope'
          ? t('player2.insertStaleScope')
          : outcome.reason === 'version_changed'
            ? t('player2.insertVersionChanged')
            : t('player2.insertNoteClosed')
      toast(msg, 'warning')
      return
    }
    if (outcome.reason === 'queued') return
    showReceipt(outcome.undo)
  }

  const recordNote = (insert: NoteInsert): void => {
    if (note) insertMarkdown(note, insert.markdown)
    else setPendingNote(insert)
  }

  const noteAt = (seconds: number): void => {
    const link = formatAnchorLink({ kind: 'time', materialId: material.id, t: Math.round(seconds * 10) / 10 })
    recordNote({ markdown: `${link}\n`, seconds })
  }

  const excerptCue = (cue: Cue, index: number): void => {
    const defaultMarkdown = formatCueExcerpts(material.id, material.title, [{ ...cue, index }])
    let markdown = defaultMarkdown
    for (const formatter of pluginSnapshot.excerptFormatters) {
      try {
        const custom = formatter({ text: cue.text, start: cue.start, end: cue.end, materialId: material.id, defaultMarkdown })
        if (typeof custom === 'string' && custom.trim() !== '') {
          markdown = custom
          break
        }
      } catch {
        // ignore faulty plugin formatter
      }
    }
    recordNote({ markdown, seconds: cue.start, excerpt: cue.text })
  }

  const captureCurrentFrame = async (targetOverride?: string, frozenOverride?: FrozenInsertTarget | null): Promise<void> => {
    const target = targetOverride ?? note
    if (!target) {
      setPickerOpen(true)
      return
    }
    const seconds = videoRef.current?.currentTime ?? time
    const frozen = frozenOverride !== undefined ? frozenOverride : captureInsertTarget(insertCtx(), target)
    try {
      const res = await client.request('notes/capture', {
        materialId: material.id,
        timeSec: seconds,
        expectedFingerprint: material.fingerprint,
        notePath: target,
      })
      const link = formatAnchorLink({ kind: 'time', materialId: material.id, t: Math.round(res.timeSec * 10) / 10 })
      const imgSrc = res.relativePath ?? res.url
      insertMarkdown(target, `\n![${t('player2.frameAlt', { time: formatTimestamp(res.timeSec) })}](${imgSrc})\n${link}\n`, frozen)
    } catch (error) {
      toast(describeError(error), 'error')
    }
  }

  const insertSelectedCues = (): void => {
    const target = note
    if (!target) {
      setPickerOpen(true)
      return
    }
    const chosen = [...selected]
      .sort((a, b) => a - b)
      .map(idx => {
        const c = list[idx]
        return c === undefined ? undefined : { index: idx, start: c.start, end: c.end, text: c.text }
      })
      .filter((c): c is { index: number; start: number; end: number; text: string } => c !== undefined)
    if (chosen.length === 0) return
    insertMarkdown(target, formatCueExcerpts(material.id, material.title, chosen))
  }

  const submitNewNote = async (target: string, insert: NoteInsert): Promise<boolean> => {
    if (!workspaceStamp || !media.isCurrent()) return false
    try {
      await client.request('fs/create', { ...workspaceStamp, path: target, content: '' })
      if (!media.isCurrent()) return false
      docs.open(target)
      const curState = app.store.getState().editor.groups
      if (typeof window !== 'undefined' && window.innerWidth >= 900 && curState.groups.length === 1) {
        const firstGroup = curState.groups[0]!
        const noteGroupId = curState.nextId
        const leftTabs = firstGroup.tabs.filter(item => item !== target)
        dispatchEditor({
          type: 'replace',
          state: {
            groups: [
              { id: firstGroup.id, tabs: leftTabs, active: path },
              { id: noteGroupId, tabs: [target], active: target },
            ],
            activeGroup: firstGroup.id,
            nextId: noteGroupId + 1,
          },
        })
      } else {
        openFile(target)
      }
      insertMarkdown(target, insert.markdown)
      return true
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
      return false
    }
  }

  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  keyHandlerRef.current = (event: KeyboardEvent): void => {
    if (event.repeat) return
    const video = videoRef.current
    if (video === null) return
    const tag = event.target instanceof HTMLElement ? event.target.tagName : ''
    const isTextInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (event.target instanceof HTMLElement && event.target.isContentEditable)
    if (event.altKey && !event.ctrlKey && !event.metaKey && event.key.toLowerCase() === 't') {
      if (isTextInput || (event.target instanceof HTMLElement && event.target.closest('dialog') !== null)) return
      const host = root.current
      if (host === null || !(event.target instanceof Node) || !host.contains(event.target)) return
      event.preventDefault()
      event.stopPropagation()
      noteAt(video.currentTime)
      return
    }
    if (keyTargetIgnored(event.target)) return
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
    if (event.key === ' ' && plain) {
      event.preventDefault()
      if (video.paused) void video.play()
      else video.pause()
    } else if (event.key === 'ArrowLeft' && plain) {
      event.preventDefault()
      seek(Math.max(0, video.currentTime - 5))
    } else if (event.key === 'ArrowRight' && plain) {
      event.preventDefault()
      seek(Math.min(Number.isFinite(video.duration) ? video.duration : video.currentTime + 5, video.currentTime + 5))
    } else if (event.key === 'ArrowUp' && plain) {
      event.preventDefault()
      applyPrefs({ volume: Math.min(1, Math.round((video.volume + 0.05) * 100) / 100), muted: false })
    } else if (event.key === 'ArrowDown' && plain) {
      event.preventDefault()
      applyPrefs({ volume: Math.max(0, Math.round((video.volume - 0.05) * 100) / 100), muted: false })
    } else if ((event.key === '[' || event.key === ']') && plain) {
      event.preventDefault()
      const ordered = [...SPEEDS_DESC].reverse()
      const idx = ordered.findIndex(s => s >= rate - 0.001)
      const currentIdx = idx < 0 ? ordered.length - 1 : idx
      const nextIdx = event.key === ']' ? Math.min(ordered.length - 1, currentIdx + 1) : Math.max(0, currentIdx - 1)
      const nextRate = ordered[nextIdx]
      if (nextRate !== undefined) applyPrefs({ rate: nextRate })
    } else if (event.key.toLowerCase() === 'c' && plain) {
      event.preventDefault()
      updateSubtitle({ visible: !subtitle.visible })
    } else if (event.key.toLowerCase() === 'j' && plain) {
      event.preventDefault()
      seek(Math.max(0, video.currentTime - seekStep))
    } else if (event.key.toLowerCase() === 'l' && plain) {
      event.preventDefault()
      seek(Math.min(Number.isFinite(video.duration) ? video.duration : video.currentTime + seekStep, video.currentTime + seekStep))
    } else if (event.key.toLowerCase() === 'k' && plain) {
      event.preventDefault()
      if (video.paused) void video.play()
      else video.pause()
    } else if (event.key.toLowerCase() === 'f' && plain) {
      event.preventDefault()
      toggleFullscreen()
    } else if (event.key.toLowerCase() === 'b' && plain) {
      event.preventDefault()
      toggleBookmark()
    } else if (event.key.toLowerCase() === 'm' && plain) {
      event.preventDefault()
      applyPrefs({ muted: !video.muted })
    } else if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      const host = root.current
      if (host !== null && event.target instanceof Node && host.contains(event.target) && cues !== null && cues.length > 0) {
        event.preventDefault()
        setTranscriptFolded(false)
        setTab('subtitles')
        setSubSearchOpen(true)
        requestAnimationFrame(() => subSearchInputRef.current?.focus())
      }
    }
  }

  useEffect(() => {
    if (!active) return undefined
    const listener = (event: KeyboardEvent) => keyHandlerRef.current(event)
    window.addEventListener('keydown', listener)
    return () => window.removeEventListener('keydown', listener)
  }, [active])

  const onTime = (): void => {
    const video = videoRef.current
    if (video === null) return
    const now = video.currentTime
    if (!Number.isFinite(now)) return
    const nowMs = Date.now()
    if (nowMs - lastRememberRef.current >= 1000) {
      lastRememberRef.current = nowMs
      media.remember({ materialId: material.id, title: material.title, path, t: Math.round(now * 10) / 10, sourceVersion: material.fingerprint })
    }
    setTime(now)
    if (video.buffered.length > 0) {
      setBufferedEnd(video.buffered.end(video.buffered.length - 1))
    }
    if (stopAt.current !== undefined && now >= stopAt.current) {
      const end = stopAt.current
      stopAt.current = undefined
      video.pause()
      video.currentTime = end
      return
    }
    if (stopAt.current === undefined) {
      const loopTarget = shouldLoopAB(now, loopA, loopB)
      if (loopTarget !== null) {
        video.currentTime = loopTarget
        setTime(loopTarget)
        return
      }
    }
    if (cues !== null && cues.length > 0) {
      const index = activeCoveringCueIndex(cues, now)
      const scrollIdx = index >= 0 ? index : cueIndexAt(cues, now)
      setActiveCue(index)
      const node = scroller.current
      if (tab === 'subtitles' && follow && !batch && !editing && !video.paused && node !== null && scrollIdx >= 0) {
        if (!isRowVisible(scrollIdx)) scrollToIndex(scrollIdx, Math.max(46, node.clientHeight / 3))
        setOffCue(false)
      } else if (node !== null && scrollIdx >= 0) {
        setOffCue(!isRowVisible(scrollIdx))
      }
    }
  }

  const seek = (seconds: number, end?: number): void => {
    const video = videoRef.current
    if (video === null || !Number.isFinite(seconds)) return
    userInteractedRef.current = true
    videos.cancel(path)
    if (video.readyState >= 1) video.currentTime = seconds
    stopAt.current = end !== undefined && Number.isFinite(end) ? end : undefined
    lastRememberRef.current = Date.now()
    media.remember({ materialId: material.id, title: material.title, path, t: Math.round(seconds * 10) / 10, sourceVersion: material.fingerprint })
    setTime(seconds)
    if (cues !== null) {
      const index = cueIndexAt(cues, seconds)
      const covering = activeCoveringCueIndex(cues, seconds)
      setActiveCue(covering)
      setHighlightUntil(Date.now() + 1400)
      if (highlightTimerRef.current !== undefined) clearTimeout(highlightTimerRef.current)
      highlightTimerRef.current = setTimeout(() => setHighlightUntil(0), 1450)
      setFollow(true)
      if (tab === 'subtitles' && index >= 0 && !isRowVisible(index)) scrollToIndex(index, 46)
      setOffCue(false)
    }
  }

  useEffect(() => {
    userInteractedRef.current = false
    restoredSavedRef.current = false
    lastRememberRef.current = 0
  }, [path, material.id, srcVersion])

  const seekRef = useRef(seek)
  seekRef.current = seek
  useEffect(() => {
    const element = videoRef.current
    if (!element || !media.isCurrent()) return
    const detach = videos.attach(path, { element, transcript: scroller.current, materialId: material.id, seek: (sec, end) => seekRef.current(sec, end) })
    return () => {
      clearTimeout(stallTimer.current)
      detach()
    }
  }, [videos, media, path, material.id, srcVersion])

  const armStall = (): void => {
    if (stallTimer.current !== undefined) clearTimeout(stallTimer.current)
    stallTimer.current = setTimeout(() => setBuffering(true), STALL_MS)
  }
  const clearStall = (): void => {
    if (stallTimer.current !== undefined) clearTimeout(stallTimer.current)
    stallTimer.current = undefined
    setBuffering(false)
  }

  const currentCue = cues !== null && cues.length > 0 ? activeCoveringCueIndex(cues, time) : -1
  const currentText = currentCue >= 0 && cues !== null ? (cues[currentCue]?.text ?? '') : ''

  const updateSubtitle = (patch: Partial<SubtitlePrefs>): void => {
    setSubtitle(subtitlePrefs.set(material.id, patch))
  }

  useLayoutEffect(() => {
    const stage = stageRef.current
    const video = videoRef.current
    if (!stage || !video) return
    const measure = () => {
      const { width, height } = stage.getBoundingClientRect()
      setCanvas({ width, height, ratio: video.videoHeight ? video.videoWidth / video.videoHeight : 0 })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(stage)
    video.addEventListener('resize', measure)
    measure()
    return () => {
      observer.disconnect()
      video.removeEventListener('resize', measure)
    }
  }, [srcVersion])

  const bounds = subtitleBounds(canvas.width, canvas.height, canvas.ratio)
  useLayoutEffect(() => {
    const el = overlayRef.current
    if (!el) {
      dragState.current = undefined
      setDragging(false)
      return
    }
    const measure = () => {
      const { width, height } = el.getBoundingClientRect()
      setCaption({ width, height })
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    measure()
    return () => observer.disconnect()
  }, [currentText, subtitle.visible, subtitle.size, subtitle.backdrop, bounds.width, bounds.height])

  const clampX = (x: number) => constrainCenter(x, bounds.left, bounds.width, caption.width)
  const clampY = (y: number) => constrainCenter(y, bounds.top, bounds.height, caption.height)
  const left = clampX(subtitle.x * canvas.width)
  const top = clampY(subtitle.y * canvas.height)
  const moveCaption = (x: number, y: number) => {
    if (canvas.width && canvas.height) updateSubtitle({ x: clampX(x) / canvas.width, y: clampY(y) / canvas.height })
  }
  const startDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    dragState.current = { dx: event.clientX - left, dy: event.clientY - top }
    setDragging(true)
  }
  const onDrag = (event: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragState.current
    if (d) moveCaption(event.clientX - d.dx, event.clientY - d.dy)
  }
  const endDrag = (): void => {
    dragState.current = undefined
    setDragging(false)
  }

  useEffect(() => {
    if (!saving && refocusEdit) {
      cueEditRef.current?.focus()
      setRefocusEdit(false)
    }
  }, [saving, refocusEdit])

  useEffect(() => {
    if (focusCueTarget === null || focusCueTarget.materialId !== material.id) return
    const targetRow = jumpRefs.current.get(focusCueTarget.index)
    if (targetRow !== undefined) {
      targetRow.focus()
      setFocusCueTarget(null)
    } else if (cues !== null && focusCueTarget.index >= 0 && focusCueTarget.index < cues.length) {
      scrollToIndex(focusCueTarget.index, 46)
    } else {
      setFocusCueTarget(null)
    }
  }, [focusCueTarget, material.id, cues])

  const saveLine = (index: number, text: string): void => {
    if (saving || !revision || pendingVersion) return
    const trimmed = text.trim()
    if (trimmed === '') {
      setEditing(null)
      setFocusCueTarget({ materialId: material.id, index })
      return
    }
    const n = cues?.[index]?.n ?? index
    setSaving(true)
    void client.request('materials/transcript/edit', { revision, id: material.id, edits: [{ n, text: trimmed }] }).then(
      result => {
        if (!media.isCurrent()) return
        setSaving(false)
        setEditing(cur => (cur?.index === index ? null : cur))
        const line = result.segments.find(segment => segment.n === n)
        if (line !== undefined) {
          setCues(current => (current === null ? current : applyEdits(current, [{ n: index, text: line.text }])))
          setChanged(current => new Map(current).set(index, line.text))
        }
        setRevision(result.revision)
        setCorrected(result.corrected)
        setFocusCueTarget({ materialId: material.id, index })
      },
      (error: unknown) => {
        if (!media.isCurrent()) return
        setSaving(false)
        if (error instanceof GatewayRequestError && error.code === 'conflict') setPendingVersion('conflict')
        setRefocusEdit(true)
        toast(describeError(error), 'error')
      },
    )
  }

  const correctSelected = (): void => {
    const targets = correctionTargets(selected, activeCue)
    if (!batch || selected.size === 0 || targets.length === 0 || correcting || !revision || pendingVersion) return
    const ns = targets.map(index => cues?.[index]?.n ?? index)
    setCorrecting(true)
    void client.request('materials/transcript/correct', { revision, id: material.id, ...(ns.length === cues?.length ? { all: true } : { ns }) }).then(
      result => {
        if (!media.isCurrent()) return
        setCorrecting(false)
        if (result.review) {
          setReview(result.updated)
          return
        }
        setPendingVersion(previous => previous ?? 'refresh')
        toast(t('player.corrected', { n: result.updated.length }), 'success')
      },
      (error: unknown) => {
        if (!media.isCurrent()) return
        setCorrecting(false)
        if (error instanceof GatewayRequestError && error.code === 'cancelled') return
        toast(describeError(error), 'error')
      },
    )
  }

  const restoreOriginal = async (): Promise<void> => {
    if (restoring || !revision || pendingVersion) return
    const result = await confirm({
      title: t('player2.restoreConfirmTitle'),
      message: t('player2.restoreConfirmMessage'),
      confirmLabel: t('player2.restoreConfirmLabel'),
      danger: true,
    })
    if (result !== 'confirm' || !media.isCurrent() || !root.current) return
    setRestoring(true)
    void client.request('materials/transcript/restore', { revision, id: material.id }).then(
      () => {
        if (!media.isCurrent()) return
        setRestoring(false)
        setPendingVersion(previous => previous ?? 'refresh')
        toast(t('player.restored'), 'success')
      },
      (error: unknown) => {
        if (!media.isCurrent()) return
        setRestoring(false)
        toast(describeError(error), 'error')
      },
    )
  }

  const toggleBatchMode = (): void => {
    if (!revision) return
    if (batch) {
      setBatchVersion(undefined)
      setSelected(new Set())
      if (scroller.current) scroller.current.scrollTop = returnTop.current
    } else {
      returnTop.current = scroller.current?.scrollTop ?? 0
      setFollow(false)
      setTab('subtitles')
      setBatchVersion(revision)
    }
  }

  const subMatches = useMemo(() => {
    const q = subSearchQuery.trim().toLowerCase()
    if (q === '' || list.length === 0) return [] as number[]
    const matched: number[] = []
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]!.text.toLowerCase().includes(q)) matched.push(i)
    }
    return matched
  }, [list, subSearchQuery])

  // Custom scrollbar landmarks: chapter ticks + amber search-match marks
  const landmarks = useMemo<ScrollLandmark[]>(() => {
    const count = Math.max(1, list.length)
    const items: ScrollLandmark[] = []
    for (const [cueIdx, ch] of chapterHeaderByCue.entries()) {
      items.push({
        id: `ch:${ch.id}`,
        label: ch.title,
        meta: formatTimestamp(ch.start),
        ratio: (cueIdx + 0.3) / count,
        active: currentChapter?.id === ch.id,
        kind: 'chapter',
      })
    }
    if (subSearchOpen && subMatches.length > 0) {
      subMatches.forEach((cueIdx, mIdx) => {
        const cue = list[cueIdx]
        if (!cue) return
        items.push({
          id: `sm:${cueIdx}`,
          label: cue.text.slice(0, 22),
          meta: formatTimestamp(cue.start),
          ratio: (cueIdx + 0.5) / count,
          active: mIdx === (subSearchIdx % subMatches.length),
          kind: 'search',
        })
      })
    }
    return items
  }, [list, chapterHeaderByCue, currentChapter?.id, subSearchOpen, subMatches, subSearchIdx])

  const jumpToLandmark = (id: string) => {
    if (id.startsWith('ch:')) {
      const chId = id.slice(3)
      const chNode = chRefs.current.get(chId)
      if (chNode && scroller.current) {
        expectedScroll.current = Math.max(0, chNode.offsetTop - 2)
        scroller.current.scrollTo({ top: expectedScroll.current, behavior: 'smooth' })
        return
      }
      for (const [idx, ch] of chapterHeaderByCue.entries()) {
        if (ch.id === chId) {
          scrollToIndex(idx, 6)
          return
        }
      }
    } else if (id.startsWith('sm:')) {
      const cueIdx = Number(id.slice(3))
      const mPos = subMatches.indexOf(cueIdx)
      if (mPos >= 0) setSubSearchIdx(mPos)
      setFollow(false)
      scrollToIndex(cueIdx, 56)
    }
  }

  const noSubtitles = cues !== null && list.length === 0 && chapters.length === 0
  const noSubTitle = loadFailed
    ? t('player2.noSubLoadFailedTitle')
    : sidecarError === 'too_large'
      ? t('player2.noSubTooLargeTitle')
      : sidecarError === 'corrupt' || fallback === 'corrupt'
        ? t('player2.noSubCorruptTitle')
        : fallback === 'none'
          ? t('player2.noSubNoneTitle')
          : t('player2.noSubUnavailableTitle')
  const noSubDesc = loadFailed
    ? t('player2.noSubLoadFailedDesc')
    : sidecarError === 'too_large'
      ? t('player2.noSubTooLargeDesc')
      : sidecarError === 'corrupt'
        ? t('player2.noSubSidecarCorruptDesc')
        : fallback === 'corrupt'
          ? t('player2.noSubFallbackCorruptDesc')
          : fallback === 'none'
            ? t('player2.noSubNoneDesc')
            : t('player2.noSubUnavailableDesc')

  const showWideSplit = playerBox.width >= 860 && wideSplit && !transcriptFolded
  const videoAspect = canvas.ratio > 0 ? canvas.ratio : 16 / 9
  const splitAvail = Math.max(220, playerBox.height - controlsHeight - 5)
  const stageHeight =
    showWideSplit || isFullscreen || playerBox.height <= 0 || transcriptFolded
      ? undefined
      : noSubtitles
        ? Math.max(140, Math.min(playerBox.height - controlsHeight - 130, playerBox.width > 0 ? Math.round(playerBox.width / videoAspect) : playerBox.height))
        : Math.max(140, Math.min(splitAvail - 160, Math.round(splitAvail * splitRatio)))

  const jobRunning = job?.phase === 'running' || job?.phase === 'queued'
  const jobFailed = job?.phase === 'failed' || job?.phase === 'interrupted'
  const jobPercent = job !== undefined ? overallPercent(job) : 0
  const statusTone = jobFailed ? 'danger' : jobRunning ? 'accent' : material.stale ? 'warning' : job?.phase === 'done' ? 'success' : undefined
  const statusLabel = jobFailed ? t('player2.statusFailed') : jobRunning ? `${jobPercent}%` : material.stale ? t('player2.statusStale') : job?.phase === 'done' ? t('player2.statusDone') : t('player2.statusPreprocess')

  const sendCueToChat = useCallback((cue: Cue) => {
    app.addChatTimeNode({
      materialId: material.id,
      materialTitle: material.title,
      path,
      t: cue.start,
      endT: cue.end,
      quote: cue.text,
    })
    if (!layout.agentOpen) dispatchLayout({ type: 'toggleAgent' })
    toast(t('player2.insertedToChatToast', { time: formatTimestamp(cue.start) }), 'info')
  }, [app, dispatchLayout, layout.agentOpen, material.id, material.title, path, toast])

  const rowActionRef = useRef({ batch, editing, correcting, restoring, saving, revision, materialId: material.id, saveLine, noteAt, excerptCue, seek, sendCueToChat })
  rowActionRef.current = { batch, editing, correcting, restoring, saving, revision, materialId: material.id, saveLine, noteAt, excerptCue, seek, sendCueToChat }

  const handleRowRef = useCallback((index: number, node: HTMLDivElement | null) => {
    if (node === null) {
      rowRefs.current.delete(index)
      return
    }
    rowRefs.current.set(index, node)
    if (rowActionRef.current.editing?.index === index) return
    const h = node.getBoundingClientRect().height
    if (!Number.isFinite(h) || h <= 0) return
    const prev = measuredHeightsRef.current.get(index)
    if (prev === undefined || Math.abs(prev - h) > 1) {
      measuredHeightsRef.current.set(index, h)
      if (measureRafRef.current === undefined) {
        measureRafRef.current = requestAnimationFrame(() => {
          measureRafRef.current = undefined
          setHeightsVersion(v => v + 1)
        })
      }
    }
  }, [])

  const handleChapterRef = useCallback((chapterId: string, node: HTMLDivElement | null) => {
    if (node === null) chRefs.current.delete(chapterId)
    else chRefs.current.set(chapterId, node)
  }, [])

  const handleJumpRef = useCallback((index: number, node: HTMLDivElement | null) => {
    if (node === null) jumpRefs.current.delete(index)
    else jumpRefs.current.set(index, node)
  }, [])

  const handleCueEditRef = useCallback((node: HTMLTextAreaElement | null) => {
    cueEditRef.current = node
  }, [])

  const handleToggleSelect = useCallback((index: number) => {
    setSelected(cur => toggleOne(cur, index))
  }, [])

  const handleDragStart = useCallback(() => { drag.current = false }, [])
  const handleDragMove = useCallback(() => { drag.current = true }, [])

  const handleJumpClick = useCallback((index: number, start: number) => {
    if (drag.current && selectionInside(scroller.current) !== '') return
    const r = rowActionRef.current
    if (r.editing !== null) return
    if (r.batch) {
      if (!r.correcting && !r.restoring) setSelected(cur => toggleOne(cur, index))
      return
    }
    r.seek(start)
  }, [])

  const handleSeekChapter = useCallback((start: number) => {
    rowActionRef.current.seek(start)
  }, [])

  const handleStartEdit = useCallback((index: number, text: string) => {
    const r = rowActionRef.current
    if (r.revision && !r.batch && !r.editing && !r.saving && !r.restoring && !r.correcting) {
      setEditing({ index, draft: text })
    }
  }, [])

  const handleEditDraftChange = useCallback((index: number, draft: string) => {
    setEditing({ index, draft })
  }, [])

  const handleSaveLine = useCallback((index: number, draft: string) => {
    rowActionRef.current.saveLine(index, draft)
  }, [])

  const handleCancelEdit = useCallback((index: number) => {
    setEditing(null)
    setFocusCueTarget({ materialId: rowActionRef.current.materialId, index })
  }, [])

  const handleInsertCue = useCallback((cue: Cue, index: number, shiftKey: boolean) => {
    if (shiftKey) rowActionRef.current.excerptCue(cue, index)
    else rowActionRef.current.noteAt(cue.start)
  }, [])

  const handleExcerptCue = useCallback((cue: Cue, index: number) => {
    rowActionRef.current.excerptCue(cue, index)
  }, [])

  const handleSendCueToChat = useCallback((cue: Cue) => {
    rowActionRef.current.sendCueToChat(cue)
  }, [])

  const pct = duration > 0 ? Math.max(0, Math.min(100, (time / duration) * 100)) : 0
  const bufPct = duration > 0 ? Math.max(pct, Math.min(100, (bufferedEnd / duration) * 100)) : 0
  const timelineSegments = useMemo(() => {
    if (chapters.length === 0 || !(duration > 0)) {
      return [{ id: 'full', start: 0, end: Math.max(1, duration) }]
    }
    const segs: { id: string; start: number; end: number }[] = []
    if (chapters[0]!.start > 1) segs.push({ id: 'lead', start: 0, end: chapters[0]!.start })
    chapters.forEach((ch, idx) => {
      const end = ch.end ?? chapters[idx + 1]?.start ?? duration
      if (end > ch.start) segs.push({ id: ch.id, start: ch.start, end })
    })
    return segs.length > 0 ? segs : [{ id: 'full', start: 0, end: duration }]
  }, [chapters, duration])

  const mediaSrc = registered ? `/media/${encodeURIComponent(material.id)}` : undefined
  const scrubHoverSec = scrubHover === null ? null : Math.floor(scrubHover.time)
  useEffect(() => {
    if (scrubHoverSec === null || !mediaSrc) {
      setScrubFrame(null)
      return
    }
    const cached = getCachedVideoFrame(mediaSrc, scrubHoverSec)
    if (cached !== undefined) {
      setScrubFrame(cached)
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      void requestVideoFrame(mediaSrc, scrubHoverSec, 320).then(url => {
        if (!cancelled) setScrubFrame(url)
      })
    }, 90)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [mediaSrc, scrubHoverSec])

  const scrubTooltipCue = scrubHover !== null && list.length > 0
    ? (() => {
        const idx = activeCoveringCueIndex(list, scrubHover.time)
        return idx >= 0 ? list[idx]?.text : undefined
      })()
    : undefined
  const scrubTooltipCh = scrubHover !== null && chapters.length > 0
    ? [...chapters].reverse().find(ch => scrubHover.time >= ch.start)
    : undefined

  const noteLabel = note ? stripNoteExt(basename(note)) : t('player2.noteUnbound')
  const effectiveVolume = muted ? 0 : volume
  const volPct = Math.round(effectiveVolume * 100)
  const backdrop: SubtitleBackdrop = subtitle.backdrop ?? 'glass'

  return (
    <div
      ref={root}
      className={styles['player']}
      data-testid="video-player"
      data-active={active}
      data-folded={transcriptFolded || undefined}
      data-wide-split={showWideSplit || undefined}
      data-no-sub={noSubtitles || undefined}
    >
      <div className={styles['body']}>
        {/* Media Column */}
        <section ref={mediaColRef} className={styles['mediaCol']} data-fullscreen={isFullscreen || undefined}>
          <div
            ref={stageRef}
            className={styles['stage']}
            data-testid="video-stage"
            style={stageHeight === undefined ? undefined : { height: `${stageHeight}px`, aspectRatio: 'auto' }}
          >
            <video
              ref={videoRef}
              key={srcVersion}
              className={styles['video']}
              src={registered ? `/media/${encodeURIComponent(material.id)}` : undefined}
              preload="metadata"
              onClick={event => {
                if (event.target !== event.currentTarget) return
                if (videoClickTimerRef.current !== undefined) clearTimeout(videoClickTimerRef.current)
                videoClickTimerRef.current = setTimeout(() => {
                  videoClickTimerRef.current = undefined
                  const video = videoRef.current
                  if (!video) return
                  if (video.paused) void video.play()
                  else video.pause()
                }, 180)
              }}
              onDoubleClick={event => {
                if (event.target !== event.currentTarget) return
                if (videoClickTimerRef.current !== undefined) {
                  clearTimeout(videoClickTimerRef.current)
                  videoClickTimerRef.current = undefined
                }
                toggleFullscreen()
              }}
              onPlay={() => {
                userInteractedRef.current = true
                setPlaying(true)
                clearStall()
              }}
              onPause={() => {
                setPlaying(false)
                const video = videoRef.current
                if (video !== null && Number.isFinite(video.currentTime)) {
                  lastRememberRef.current = Date.now()
                  media.remember({ materialId: material.id, title: material.title, path, t: Math.round(video.currentTime * 10) / 10, sourceVersion: material.fingerprint })
                }
                flushWorkspaceState()
              }}
              onEnded={() => {
                setPlaying(false)
                lastRememberRef.current = Date.now()
                media.remember({ materialId: material.id, title: material.title, path, t: 0, sourceVersion: material.fingerprint })
                flushWorkspaceState()
              }}
              onLoadStart={() => {
                if (registered && (videoRef.current?.readyState ?? 0) === 0) armStall()
              }}
              onProgress={() => {
                const v = videoRef.current
                if (v && v.buffered.length > 0) setBufferedEnd(v.buffered.end(v.buffered.length - 1))
              }}
              onTimeUpdate={onTime}
              onLoadedMetadata={() => {
                clearStall()
                const video = videoRef.current
                setDuration(video?.duration ?? 0)
                if (video && videos.consume(path, video)) {
                  userInteractedRef.current = true
                  return
                }
                if (userInteractedRef.current || restoredSavedRef.current) return
                const currentSaved = media.read().savedPlayback.get(path)
                const savedTime =
                  currentSaved !== undefined && currentSaved.sourceVersion === material.fingerprint && currentSaved.time > 0
                    ? currentSaved.time
                    : undefined
                const resume = media.read().times.get(path) ?? savedTime
                if (video !== null && resume !== undefined && resume > 0 && video.currentTime === 0) {
                  const safeResume = Number.isFinite(video.duration) && video.duration > 1 && resume >= video.duration - 0.5 ? 0 : resume
                  if (safeResume > 0) {
                    video.currentTime = safeResume
                    setTime(safeResume)
                  }
                  restoredSavedRef.current = true
                }
              }}
              onRateChange={() => {
                const next = videoRef.current?.playbackRate
                if (next !== undefined && Number.isFinite(next)) applyPrefs({ rate: next })
              }}
              onVolumeChange={() => {
                const video = videoRef.current
                if (video === null) return
                applyPrefs({ volume: video.volume, muted: video.muted })
              }}
              onLoadedData={clearStall}
              onWaiting={armStall}
              onStalled={armStall}
              onPlaying={clearStall}
              onCanPlay={clearStall}
              onError={() => {
                clearStall()
                const code = videoRef.current?.error?.code
                if (code === 4) setMediaError(t('player.mediaUnsupported'))
                else if (code === 2) setMediaError(t('player.mediaNetwork'))
                else if (code === 3) setMediaError(t('player.mediaDecode'))
                else setMediaError(t('player.mediaGeneric'))
              }}
            />

            {currentChapter !== undefined && (
              <div className={styles['stageBadge']}>
                <span className={styles['stageBadgeDot']} aria-hidden />
                <span>
                  {currentChapter.index} / {String(chapters.length).padStart(2, '0')}
                </span>
              </div>
            )}

            {mediaError !== null && (
              <div className={styles['overlay']} role="alert" data-testid="video-media-error">
                <p>{mediaError}</p>
                <Button size="sm" onClick={() => { setMediaError(null); setSrcVersion(v => v + 1) }}>
                  {t('player.mediaRetry')}
                </Button>
              </div>
            )}
            {buffering && mediaError === null && (
              <p className={styles['buffer']} role="status" data-testid="video-buffering">
                {t('player.buffering')}
              </p>
            )}
            {dragging && <div className={styles['bounds']} style={bounds} aria-hidden />}
            {mediaError === null && subtitle.visible && currentText !== '' && (
              <div
                ref={overlayRef}
                tabIndex={0}
                className={styles['subtitleOverlay']}
                data-testid="subtitle-overlay"
                data-backdrop={backdrop}
                data-color={subtitle.color ?? 'white'}
                data-hidden={scrubHover !== null || undefined}
                style={{
                  left,
                  top,
                  maxWidth: Math.min(bounds.width, canvas.width > 0 ? canvas.width * 0.88 : bounds.width),
                  ['--subtitle-size' as string]: `${subtitle.size}px`,
                  ['--subtitle-opacity' as string]: String((subtitle.opacity ?? 100) / 100),
                }}
                onLostPointerCapture={endDrag}
                onKeyDown={event => {
                  const step = event.shiftKey ? 10 : 2
                  const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
                  const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
                  if (dx || dy) {
                    event.preventDefault()
                    event.stopPropagation()
                    moveCaption(left + dx, top + dy)
                  }
                }}
                onPointerDown={startDrag}
                onPointerMove={onDrag}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                title={t('player.subtitleDrag')}
              >
                <span className={styles['subtitleText']}>{currentText}</span>
              </div>
            )}
          </div>

          {/* Controls Deck */}
          <div
            ref={controlsRef}
            className={styles['controls']}
            onClick={event => {
              if (event.detail > 0 && event.target instanceof HTMLElement) {
                const btn = event.target.closest('button')
                if (btn !== null && btn.getAttribute('aria-haspopup') === null) btn.blur()
              }
            }}
          >
            <div
              ref={scrubWrapRef}
              className={styles['scrubWrap']}
              onPointerMove={event => {
                if (!(duration > 0)) return
                const rect = event.currentTarget.getBoundingClientRect()
                if (rect.width <= 0) return
                const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width))
                setScrubHover({ time: ratio * duration, pct: ratio * 100 })
              }}
              onPointerLeave={() => setScrubHover(null)}
            >
              <div className={styles['track']} aria-hidden>
                {timelineSegments.map(seg => {
                  const sp = duration > 0 ? (seg.start / duration) * 100 : 0
                  const ep = duration > 0 ? (seg.end / duration) * 100 : 100
                  const fill = pct <= sp ? 0 : pct >= ep ? 100 : ((pct - sp) / Math.max(0.01, ep - sp)) * 100
                  const buf = bufPct <= sp ? 0 : bufPct >= ep ? 100 : ((bufPct - sp) / Math.max(0.01, ep - sp)) * 100
                  return (
                    <div key={seg.id} className={styles['seg']} style={{ flex: Math.max(1, seg.end - seg.start) }}>
                      <div className={styles['segBuf']} style={{ width: `${buf}%` }} />
                      <div className={styles['segFill']} style={{ width: `${fill}%` }} />
                    </div>
                  )
                })}
              </div>

              {duration > 0 && loopA !== null && loopB !== null && loopB > loopA && (
                <>
                  <div
                    className={styles['loopSpan']}
                    style={{ left: `${(loopA / duration) * 100}%`, width: `${((loopB - loopA) / duration) * 100}%` }}
                    aria-hidden
                  />
                  <div className={styles['loopCap']} style={{ left: `${(loopA / duration) * 100}%` }} aria-hidden>A</div>
                  <div className={styles['loopCap']} style={{ left: `${(loopB / duration) * 100}%` }} aria-hidden>B</div>
                </>
              )}
              {duration > 0 && loopA !== null && loopB === null && (
                <>
                  <div className={styles['loopMarkA']} style={{ left: `${(loopA / duration) * 100}%` }} aria-hidden />
                  <div className={styles['loopCap']} style={{ left: `${(loopA / duration) * 100}%` }} aria-hidden>A</div>
                </>
              )}

              <input
                className={styles['scrub']}
                type="range"
                min={0}
                max={duration || 0}
                step={0.1}
                value={Math.min(time, duration || time)}
                aria-label={t('player.scrub')}
                onChange={event => {
                  if (videoRef.current !== null) seek(Number(event.target.value))
                }}
              />
              <div className={styles['thumb']} style={{ left: `${pct}%` }} aria-hidden />

              {duration > 0 && bookmarks.map(bm => {
                const desc = bm.label ? `${formatTimestamp(bm.time)} · ${bm.label}` : formatTimestamp(bm.time)
                return (
                  <button
                    key={bm.time}
                    type="button"
                    className={styles['bmPin']}
                    style={{ left: `${Math.max(0, Math.min(100, (bm.time / duration) * 100))}%` }}
                    title={t('player2.bookmarkPinTitle', { desc })}
                    aria-label={t('player2.bookmarkPinAria', { desc })}
                    data-testid="scrub-bookmark-dot"
                    onClick={event => {
                      event.stopPropagation()
                      seek(bm.time)
                    }}
                  />
                )
              })}

              {scrubHover !== null && (
                <div
                  className={styles['scrubTooltip']}
                  style={{
                    left: (() => {
                      const containerW = playerBox.width || 480
                      const half = Math.min(108, containerW * 0.45)
                      const rawPx = (scrubHover.pct / 100) * containerW
                      const clampedPx = Math.max(half + 8, Math.min(containerW - half - 8, rawPx))
                      return `${(clampedPx / containerW) * 100}%`
                    })(),
                  }}
                  data-testid="scrub-hover-tooltip"
                >
                  {scrubFrame !== null && <img src={scrubFrame} alt="" className={styles['scrubTooltipFrame']} />}
                  <div className={styles['scrubTooltipHead']}>
                    <span className={styles['scrubTooltipTime']}>{formatTimestamp(scrubHover.time)}</span>
                    {scrubTooltipCh !== undefined && (
                      <span className={styles['scrubTooltipCh']}>{scrubTooltipCh.index} · {scrubTooltipCh.title}</span>
                    )}
                  </div>
                  {scrubTooltipCue !== undefined && <span className={styles['scrubTooltipText']}>{scrubTooltipCue}</span>}
                </div>
              )}
            </div>

            <div className={styles['ctrlRow']}>
              <div className={styles['ctrlLeft']}>
                <button
                  type="button"
                  className={styles['playBtn']}
                  data-playing={playing}
                  aria-label={playing ? t('player.pause') : t('player.play')}
                  onClick={() => {
                    const video = videoRef.current
                    if (video === null) return
                    if (video.paused) void video.play()
                    else video.pause()
                  }}
                >
                  {playing ? <Icon name="pause" size="xs" fill="currentColor" /> : <Icon name="play" size="xs" fill="currentColor" />}
                </button>
                <span className={styles['time']} data-testid="player-time">
                  <b className={styles['timeNow']}>{formatTimestamp(time)}</b>
                  <span className={`${styles['timeDur']} ${styles['qHideXs']}`}> / {formatTimestamp(duration || 0)}</span>
                </span>
              </div>

              <div className={styles['ctrlRight']}>
                <button
                  ref={abBtnRef}
                  type="button"
                  className={`${styles['chip']} ${styles['qHideXs']}`}
                  data-pill="true"
                  data-active={loopA !== null || pop === 'ab' || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={pop === 'ab'}
                  title={t('player2.abLoopTitle')}
                  onClick={() => setPop(p => (p === 'ab' ? null : 'ab'))}
                >
                  <Icon name="repeat" size="xs" />
                  <span>{loopA !== null && loopB !== null ? `${formatTimestamp(loopA)}–${formatTimestamp(loopB)}` : 'A–B'}</span>
                </button>

                <button
                  ref={speedBtnRef}
                  type="button"
                  className={`${styles['chip']} ${styles['chipMono']}`}
                  data-pill="true"
                  data-active={pop === 'speed' || rate !== 1 || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={pop === 'speed'}
                  aria-label={t('player.speed')}
                  title={t('player2.speedButtonTitle')}
                  data-testid="player-speed"
                  onClick={() => {
                    setRateError(false)
                    setCustomRateDraft(String(rate))
                    setPop(p => (p === 'speed' ? null : 'speed'))
                  }}
                >
                  {rate}×
                </button>

                <button
                  ref={volBtnRef}
                  type="button"
                  className={styles['chip']}
                  data-icon-only="true"
                  data-active={pop === 'vol' || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={pop === 'vol'}
                  aria-label={muted || volume === 0 ? t('player2.unmuteShortcut') : t('player2.volumeShortcut')}
                  title={t('player2.volumeMuteTitle')}
                  onClick={() => setPop(p => (p === 'vol' ? null : 'vol'))}
                >
                  {muted || volume === 0 ? <Icon name="volume-mute" size="sm" /> : <Icon name="volume" size="sm" />}
                </button>

                <button
                  ref={ccBtnRef}
                  type="button"
                  className={styles['chip']}
                  data-active={pop === 'cc' || subtitle.visible || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={pop === 'cc'}
                  aria-label={t('player.ccTitle')}
                  title={t('player.ccTitle')}
                  data-testid="cc-trigger"
                  onClick={() => setPop(p => (p === 'cc' ? null : 'cc'))}
                >
                  <b>{t('player.cc')}</b>
                </button>

                {hasOpenNote && (
                  <button
                    type="button"
                    className={styles['chip']}
                    data-icon-only="true"
                    aria-label={t('player2.captureFrame')}
                    title={t('player2.captureFrame')}
                    onClick={() => void captureCurrentFrame()}
                  >
                    <Icon name="camera" size="xs" />
                  </button>
                )}

                <button
                  type="button"
                  className={`${styles['chip']} ${styles['qShowWide']}`}
                  data-icon-only="true"
                  data-active={wideSplit || undefined}
                  aria-label={t('player2.toggleWideSplit')}
                  title={t('player2.toggleWideSplit')}
                  onClick={toggleWideSplit}
                >
                  <Icon name="split" size="xs" />
                </button>

                <button
                  type="button"
                  className={`${styles['chip']} ${styles['qHideSm']}`}
                  data-icon-only="true"
                  data-testid="player-fullscreen"
                  aria-label={isFullscreen ? t('player2.exitFullscreen') : t('player2.fullscreen')}
                  title={isFullscreen ? t('player2.exitFullscreenShortcut') : t('player2.fullscreenShortcut')}
                  onClick={toggleFullscreen}
                >
                  {isFullscreen ? <Icon name="minimize" size="xs" /> : <Icon name="maximize" size="xs" />}
                </button>

                <button
                  ref={moreBtnRef}
                  type="button"
                  className={styles['chip']}
                  data-icon-only="true"
                  data-active={pop === 'more' || undefined}
                  aria-haspopup="menu"
                  aria-expanded={pop === 'more'}
                  aria-label={t('player.more')}
                  title={t('player.more')}
                  onClick={() => setPop(p => (p === 'more' ? null : 'more'))}
                >
                  <Icon name="more" size="sm" />
                </button>
              </div>
            </div>
          </div>

          {/* Wide-mode subtle summary card underneath video controls */}
          <div className={styles['wideMeta']}>
            <div className={styles['wideMetaHead']}>
              <span className={styles['wideMetaTitle']} title={material.title}>{material.title}</span>
              <span className={styles['chRange']}>{formatTimestamp(duration || 0)}</span>
            </div>
            <div className={styles['wideMetaSub']}>
              {currentChapter !== undefined ? t('player2.currentChapterMeta', { index: currentChapter.index, title: currentChapter.title }) : t('player2.totalCuesMeta', { n: list.length })}
            </div>
          </div>
        </section>

        {/* Horizontal splitter (stacked mode only) */}
        {!noSubtitles && !transcriptFolded && !showWideSplit && (
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-label={t('player2.splitHandleAria')}
            aria-valuemin={30}
            aria-valuemax={76}
            aria-valuenow={Math.round(splitRatio * 100)}
            className={styles['splitHandle']}
            data-testid="video-split-handle"
            onPointerDown={event => {
              if (event.button !== 0) return
              event.currentTarget.setPointerCapture(event.pointerId)
              splitDragRef.current = { startY: event.clientY, startRatio: splitRatio, avail: splitAvail }
            }}
            onPointerMove={event => {
              const d = splitDragRef.current
              if (!d || d.avail <= 0) return
              updateSplit(d.startRatio + (event.clientY - d.startY) / d.avail)
            }}
            onPointerUp={() => { splitDragRef.current = null }}
            onPointerCancel={() => { splitDragRef.current = null }}
            onKeyDown={event => {
              if (event.key === 'ArrowUp') { event.preventDefault(); updateSplit(splitRatio - 0.04) }
              else if (event.key === 'ArrowDown') { event.preventDefault(); updateSplit(splitRatio + 0.04) }
            }}
          />
        )}

        {/* Unified 3-Tab Reading Pane: 字幕 | 书签 | 引用 */}
        <section className={styles['pane']}>
          <div className={styles['tabsBar']}>
            <nav className={styles['tabs']} role="tablist" aria-label={t('player2.tabsAria')}>
              <button
                type="button"
                role="tab"
                aria-selected={activePluginSideTab === undefined && tab === 'subtitles'}
                data-active={activePluginSideTab === undefined && tab === 'subtitles'}
                className={styles['tab']}
                onClick={() => {
                  setPluginSideTabKey(null)
                  switchTab('subtitles')
                }}
              >
                <span className={styles['tabLabel']} data-text={t('player2.tabSubtitles')}>{t('player2.tabSubtitles')}</span>
                {chapters.length > 0 && <span className={styles['tabCount']}>{t('player2.chapterCount', { n: chapters.length })}</span>}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activePluginSideTab === undefined && tab === 'bookmarks'}
                data-active={activePluginSideTab === undefined && tab === 'bookmarks'}
                className={styles['tab']}
                onClick={() => {
                  setPluginSideTabKey(null)
                  switchTab('bookmarks')
                }}
              >
                <span className={styles['tabLabel']} data-text={t('player2.tabBookmarks')}>{t('player2.tabBookmarks')}</span>
                <span className={styles['tabCount']}>{bookmarks.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activePluginSideTab === undefined && tab === 'backlinks'}
                data-active={activePluginSideTab === undefined && tab === 'backlinks'}
                className={styles['tab']}
                onClick={() => {
                  setPluginSideTabKey(null)
                  switchTab('backlinks')
                }}
              >
                <span className={styles['tabLabel']} data-text={t('player2.tabBacklinks')}>{t('player2.tabBacklinks')}</span>
                {blStatus !== null && <span className={styles['tabCount']}>{blHits.length}</span>}
              </button>
              {pluginSnapshot.playerSideTabs.map(pt => {
                const key = `${pt.pluginId}:${pt.tabId}`
                const active = activePluginSideTab !== undefined && pluginSideTabKey === key
                return (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    data-active={active}
                    className={styles['tab']}
                    onClick={() => setPluginSideTabKey(key)}
                  >
                    <span className={styles['tabLabel']} data-text={pt.title}>{pt.title}</span>
                  </button>
                )
              })}
            </nav>

            <div className={styles['tabTools']}>
              {tab === 'subtitles' && list.length > 0 && (
                <>
                  <button
                    type="button"
                    className={styles['chip']}
                    data-icon-only="true"
                    data-active={subSearchOpen || undefined}
                    aria-label={t('player2.searchSubtitlesShortcut')}
                    title={t('player2.searchSubtitlesShortcut')}
                    data-testid="transcript-search-toggle"
                    onClick={() => {
                      setTranscriptFolded(false)
                      setSubSearchOpen(prev => {
                        const next = !prev
                        if (next) requestAnimationFrame(() => subSearchInputRef.current?.focus())
                        else setSubSearchQuery('')
                        return next
                      })
                    }}
                  >
                    <Icon name="search" size="xs" />
                  </button>
                  {revision && (
                    <button
                      type="button"
                      className={styles['chip']}
                      data-icon-only="true"
                      data-active={batch || undefined}
                      aria-label={batch ? t('player.batchExit') : t('player.batchEnter')}
                      title={t('player2.batchCorrectTitle')}
                      disabled={saving || editing !== null || correcting || restoring}
                      onClick={toggleBatchMode}
                    >
                      <Icon name="checklist" size="xs" />
                    </button>
                  )}
                </>
              )}
              <button
                type="button"
                className={styles['chip']}
                data-icon-only="true"
                data-testid="transcript-collapse"
                aria-expanded={!transcriptFolded}
                aria-label={transcriptFolded ? t('player2.expandTranscript') : t('player2.collapseTranscript')}
                title={transcriptFolded ? t('player2.expandTranscript') : t('player2.collapseTranscript')}
                onClick={toggleTranscriptFold}
              >
                {transcriptFolded ? <Icon name="chevron-up" size="xs" /> : <Icon name="chevron-down" size="xs" />}
              </button>
            </div>
          </div>

          {!registered && (
            <p className={styles['notice']} data-testid="player-removed">
              {t('player.removed')}
              <Button size="sm" busy={adding} onClick={reregister} className={styles['inlineBtn']}>
                {t('player.reregister')}
              </Button>
            </p>
          )}

          {!transcriptFolded && (
            <>
              {/* Quiet status strip (no manual 记到 picker; excerpts target the active open document) */}
              {registered && (
                <div className={styles['tether']}>
                  <button
                    type="button"
                    className={`${styles['chip']} ${styles['chipCompact']}`}
                    data-testid="keypoints-trigger"
                    data-active={showKeypoints || undefined}
                    aria-pressed={showKeypoints}
                    title={showKeypoints ? t('player2.hideKeypointsTitle') : t('player2.showKeypointsTitle')}
                    onClick={() => {
                      setShowKeypoints(v => !v)
                      if (tab !== 'subtitles') setTab('subtitles')
                    }}
                  >
                    <Icon name="outline" size="xs" />
                    <span>{t('player2.keypoints')}</span>
                  </button>
                  <button
                    type="button"
                    className={`${styles['chip']} ${styles['chipCompact']}`}
                    data-testid="preprocess-trigger"
                    aria-haspopup="dialog"
                    aria-expanded={preprocessOpen}
                    title={jobFailed ? t('player.preprocessErrorBadge') : t('player.preprocess')}
                    onClick={() => setPreprocessOpen(true)}
                  >
                    {jobRunning ? (
                      <Icon name="loader" size="xs" className="wb-spin" />
                    ) : statusTone !== undefined ? (
                      <span className={styles['statusDot']} data-tone={statusTone} aria-hidden />
                    ) : null}
                    <span>{statusLabel}</span>
                  </button>
                </div>
              )}

              {pendingNote !== null && (
                <NewNoteInlinePanel
                  insert={pendingNote}
                  defaultName={t('player2.defaultNoteName', { name: stripMediaExt(basename(path)) })}
                  onSubmit={target => submitNewNote(target, pendingNote)}
                  onClose={() => setPendingNote(null)}
                />
              )}

              {/* TAB 1: Unified 字幕 (Transcript + Sticky Chapters + Optional AI Summary) */}
              <div
                className={styles['scrollWrap']}
                data-testid="script-page"
                hidden={activePluginSideTab !== undefined || tab !== 'subtitles'}
              >
                {subSearchOpen && list.length > 0 && (
                  <div className={styles['subbar']}>
                    <input
                      ref={subSearchInputRef}
                      type="text"
                      aria-label={t('player2.searchSubtitlesAria')}
                      data-testid="transcript-search-input"
                      placeholder={t('player2.searchSubtitlesPlaceholder')}
                      className={styles['searchInput']}
                      value={subSearchQuery}
                      onChange={event => {
                        setSubSearchQuery(event.target.value)
                        setSubSearchIdx(0)
                      }}
                      onKeyDown={event => {
                        if (event.key === 'Escape') {
                          event.stopPropagation()
                          setSubSearchQuery('')
                          setSubSearchOpen(false)
                        } else if ((event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp') && subMatches.length > 0) {
                          event.preventDefault()
                          const step = event.key === 'ArrowUp' || (event.key === 'Enter' && event.shiftKey) ? -1 : 1
                          const next = (subSearchIdx + step + subMatches.length) % subMatches.length
                          setSubSearchIdx(next)
                          setFollow(false)
                          scrollToIndex(subMatches[next]!, 56)
                        }
                      }}
                    />
                    {subSearchQuery.trim() !== '' && (
                      <>
                        <span className={styles['chRange']}>
                          {subMatches.length === 0 ? '0/0' : `${subSearchIdx + 1}/${subMatches.length}`}
                        </span>
                        <button
                          type="button"
                          className={styles['chip']}
                          data-icon-only="true"
                          disabled={subMatches.length === 0}
                          aria-label={t('player2.prevMatchAria')}
                          title={t('player2.prevMatchTitle')}
                          data-testid="transcript-search-prev"
                          onClick={() => {
                            if (subMatches.length === 0) return
                            const next = (subSearchIdx - 1 + subMatches.length) % subMatches.length
                            setSubSearchIdx(next)
                            setFollow(false)
                            scrollToIndex(subMatches[next]!, 56)
                          }}
                        >
                          <Icon name="chevron-up" size="xs" />
                        </button>
                        <button
                          type="button"
                          className={styles['chip']}
                          data-icon-only="true"
                          disabled={subMatches.length === 0}
                          aria-label={t('player2.nextMatchAria')}
                          title={t('player2.nextMatchTitle')}
                          data-testid="transcript-search-next"
                          onClick={() => {
                            if (subMatches.length === 0) return
                            const next = (subSearchIdx + 1) % subMatches.length
                            setSubSearchIdx(next)
                            setFollow(false)
                            scrollToIndex(subMatches[next]!, 56)
                          }}
                        >
                          <Icon name="chevron-down" size="xs" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={styles['chip']}
                      data-icon-only="true"
                      aria-label={t('player2.closeSearchAria')}
                      onClick={() => {
                        setSubSearchQuery('')
                        setSubSearchOpen(false)
                      }}
                    >
                      <Icon name="close" size="xs" />
                    </button>
                  </div>
                )}

                {batch && revision && list.length > 0 && (
                  <div className={styles['subbar']} data-testid="transcript-bar">
                    <label className={styles['selectAll']}>
                      <input
                        type="checkbox"
                        disabled={correcting || restoring}
                        checked={selected.size > 0 && selected.size === list.length}
                        aria-label={t('player.selectAll')}
                        onChange={() => setSelected(toggleAll(selected, list.length))}
                      />
                      <span>
                        {t('player2.selectAllLines', { total })}{selected.size > 0 && ` · ${t('player.selected', { n: selected.size })}`}
                      </span>
                    </label>
                    {selected.size > 0 && (
                      <Button size="sm" variant="secondary" data-testid="insert-selected-cues" onClick={insertSelectedCues}>
                        {t('player2.excerpt')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={saving || restoring || editing !== null || (!correcting && !selected.size)}
                      icon={<Icon name="ai" size="xs" />}
                      data-testid="correct-selected"
                      onClick={
                        correcting
                          ? () => { void client.request('materials/transcript/cancel', { id: material.id }).catch(error => toast(describeError(error), 'error')) }
                          : correctSelected
                      }
                    >
                      {correcting ? t('common.cancel') : t('player.correct')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={saving || correcting || editing !== null || restoring || corrected === undefined}
                      icon={<Icon name="undo" size="xs" />}
                      onClick={() => void restoreOriginal()}
                    >
                      {t('player2.restoreShort')}
                    </Button>
                    {corrected !== undefined && (
                      <span className={styles['correctedNote']} data-testid="corrected-note">
                        <Icon name="check" size="xs" /> {t(`player.correctedBy.${corrected.by}`)}
                      </span>
                    )}
                    {saving && <span className={styles['correctedNote']}>{t('player.saving')}</span>}
                  </div>
                )}

                {pendingVersion && editing && !saving && (
                  <div className={styles['notice']} role="alert">
                    {t('player2.draftConflictNotice')}
                    <Button size="sm" className={styles['inlineBtn']} onClick={() => { setSavedDraft(editing.draft); setEditing(null) }}>
                      {t('player2.keepDraftAndReload')}
                    </Button>
                  </div>
                )}
                {savedDraft !== undefined && (
                  <div className={styles['notice']}>
                    <textarea aria-label={t('player2.draftReviewAria')} className={styles['draftBox']} readOnly value={savedDraft} />
                    <Button size="sm" onClick={() => setSavedDraft(undefined)}>{t('player2.closeDraft')}</Button>
                  </div>
                )}
                {loadFailed && !noSubtitles && (
                  <div className={styles['notice']}>
                    <Button size="sm" onClick={() => setReload(value => value + 1)}>{t('player2.transcriptLoadFailedRetry')}</Button>
                  </div>
                )}
                {list.length < total && (
                  <p className={styles['notice']} role="status">{t('player2.transcriptLoadingProgress', { loaded: list.length, total })}</p>
                )}
                {review.length > 0 && (
                  <details className={styles['notice']} open>
                    <summary>{t('player2.reviewConflictSummary')}</summary>
                    {review.map(line => (
                      <p key={line.n}>{t('player2.reviewLinePrefix', { n: line.n + 1 })}<del>{line.before}</del> → <ins>{line.text}</ins></p>
                    ))}
                    <Button size="sm" onClick={() => setReview([])}>{t('player2.closeDiff')}</Button>
                  </details>
                )}

                <div
                  ref={scroller}
                  className={styles['scroller']}
                  data-testid="transcript"
                  data-total-cues={list.length}
                  data-no-chapters={chapters.length === 0 || undefined}
                  onScroll={event => {
                    const topScroll = event.currentTarget.scrollTop
                    if (virtualized) setVirtualScrollTop(topScroll)
                    if (expectedScroll.current !== undefined && Math.abs(topScroll - expectedScroll.current) < 2) {
                      expectedScroll.current = undefined
                      return
                    }
                    expectedScroll.current = undefined
                    setFollow(false)
                    if (cues !== null && cues.length > 0) {
                      const idx = cueIndexAt(cues, videoRef.current?.currentTime ?? time)
                      setOffCue(idx >= 0 && !isRowVisible(idx))
                    }
                  }}
                >
                  {outlineSummary !== undefined && outlineSummary !== '' && (
                    <div style={{ paddingTop: 8 }}>
                      <button
                        type="button"
                        className={styles['chSumBtn']}
                        style={{ marginBottom: summaryOpen ? 4 : 6 }}
                        onClick={() => setSummaryOpen(o => !o)}
                      >
                        <Icon name="ai" size="xs" />
                        <span>{summaryOpen ? t('player2.collapseOverview') : t('player2.expandOverview')}</span>
                        {summaryOpen ? <Icon name="chevron-up" size="xs" /> : <Icon name="chevron-down" size="xs" />}
                      </button>
                      {summaryOpen && (
                        <div className={styles['summaryCard']}>
                          <div className={styles['summaryCardHead']}>
                            <span>{t('player2.overviewTitle')}</span>
                          </div>
                          <MarkdownText text={outlineSummary} onOpenAnchor={anchor => openAnchor(anchor)} />
                        </div>
                      )}
                    </div>
                  )}

                  {cues === null && <p className={styles['empty']}>{t('player.transcriptLoading')}</p>}

                  {cues !== null && list.length === 0 && chapters.length === 0 && (
                    <div className={styles['noSubBar']} data-testid="transcript-empty" data-fallback={loadFailed ? 'load_failed' : fallback}>
                      <div className={styles['noSubText']}>
                        <strong className={styles['noSubTitle']}>{noSubTitle}</strong>
                        <p className={styles['noSubDesc']}>{noSubDesc}</p>
                      </div>
                      <Button size="sm" data-testid="transcript-reload" onClick={() => setReload(v => v + 1)}>
                        {t('player2.reloadTranscript')}
                      </Button>
                    </div>
                  )}

                  {cues !== null && list.length === 0 && chapters.length > 0 && (
                    <div style={{ paddingTop: 6 }}>
                      {chapters.map(ch => (
                        <div key={ch.id} className={styles['listItem']}>
                          <button type="button" className={styles['listJump']} onClick={() => seek(ch.start)}>
                            <div className={styles['listHead']}>
                              <span className={styles['chIdx']}>{ch.index}</span>
                              <span className={styles['listTitle']}>{ch.title}</span>
                              <span className={styles['listTime']}>{formatTimestamp(ch.start)}</span>
                            </div>
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  {fallback === 'corrupt' && list.length > 0 && (
                    <p className={styles['notice']} data-testid="transcript-fallback">
                      {t('player2.fallbackCorruptNotice')}
                    </p>
                  )}

                  {list.length > 0 && (
                    <div ref={virtualContainerRef}>
                      {virtualized && virtualRange.topSpacer > 0 && (
                        <div style={{ height: virtualRange.topSpacer }} aria-hidden="true" />
                      )}
                      {list.slice(virtualRange.start, virtualRange.end).map((cue, offsetIdx) => {
                        const index = virtualRange.start + offsetIdx
                        const isHot = index === activeCue && Date.now() < highlightUntil
                        const isEditing = editing?.index === index
                        const inlineChunks = chunksByCue.get(index)
                        return (
                          <div key={index}>
                            {showKeypoints && inlineChunks !== undefined && inlineChunks.map(chunk => (
                              <section key={`kp-${chunk.n}`} className={styles['kpCard']} data-testid={`inline-keypoints-${chunk.n}`}>
                                <div className={styles['kpHead']}>
                                  <span className={styles['kpTitle']}>
                                    {t('player2.chunkKeypointsTitle', { start: formatTimestamp(chunk.start), end: formatTimestamp(chunk.end) })}
                                  </span>
                                  {chunk.terms.length > 0 && (
                                    <span className={styles['kpTerms']}>
                                      {chunk.terms.slice(0, 6).map(term => (
                                        <span key={term} className={styles['kpTerm']}>{term}</span>
                                      ))}
                                    </span>
                                  )}
                                </div>
                                {chunk.keyPoints.length > 0 && (
                                  <div className={styles['kpList']}>
                                    {chunk.keyPoints.map((kp, i) => (
                                      <div key={i} className={styles['kpRow']}>
                                        <button
                                          type="button"
                                          className={`${styles['chip']} ${styles['chipCompact']}`}
                                          onClick={() => seek(kp.t)}
                                        >
                                          {formatTimestamp(kp.t)}
                                        </button>
                                        <span className={styles['kpText']}>{kp.text}</span>
                                        <button
                                          type="button"
                                          className={`${styles['chip']} ${styles['chipCompact']}`}
                                          title={t('player2.excerptKeypointTitle')}
                                          onClick={() => {
                                            const link = formatAnchorLink({ kind: 'time', materialId: material.id, t: Math.round(kp.t * 10) / 10 })
                                            recordNote({ markdown: `- ${kp.text} ${link}\n`, seconds: kp.t, excerpt: kp.text })
                                          }}
                                        >
                                          {t('player2.excerpt')}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                )}
                                {chunk.onScreenText.length > 0 && (
                                  <p className={styles['kpOcr']}>{t('player2.onScreenText', { text: chunk.onScreenText.join(t('player2.listSeparator')) })}</p>
                                )}
                              </section>
                            ))}
                            <CueRow
                              cue={cue}
                              index={index}
                              chapterHead={chapterHeaderByCue.get(index)}
                              isActive={index === activeCue}
                              isPlaying={playing}
                              isHot={isHot}
                              batch={batch}
                              isSelected={selected.has(index)}
                              isEditing={isEditing}
                              editingDraft={isEditing ? editing.draft : ''}
                              saving={saving}
                              correcting={correcting}
                              restoring={restoring}
                              canEdit={Boolean(revision && !batch && !editing && !saving && !restoring && !correcting)}
                              changedText={changed.get(index)}
                              highlightQuery={subSearchOpen ? subSearchQuery : ''}
                              noteLabel={noteLabel}
                              hasOpenNote={hasOpenNote}
                              virtualized={virtualized}
                              onRowRef={handleRowRef}
                              onChapterRef={handleChapterRef}
                              onJumpRef={handleJumpRef}
                              onCueEditRef={handleCueEditRef}
                              onToggleSelect={handleToggleSelect}
                              onJumpClick={handleJumpClick}
                              onSeekChapter={handleSeekChapter}
                              onStartEdit={handleStartEdit}
                              onEditDraftChange={handleEditDraftChange}
                              onSaveLine={handleSaveLine}
                              onCancelEdit={handleCancelEdit}
                              onInsertCue={handleInsertCue}
                              onExcerptCue={handleExcerptCue}
                              onSendCueToChat={handleSendCueToChat}
                              onDragStart={handleDragStart}
                              onDragMove={handleDragMove}
                            />
                          </div>
                        )
                      })}
                      {virtualized && virtualRange.bottomSpacer > 0 && (
                        <div style={{ height: virtualRange.bottomSpacer }} aria-hidden="true" />
                      )}
                    </div>
                  )}
                </div>

                <SubtitleScrollbar
                  scrollerRef={scroller}
                  landmarks={landmarks}
                  onJumpLandmark={jumpToLandmark}
                  contentKey={`${list.length}:${chapters.length}:${subSearchQuery}:${summaryOpen ? 1 : 0}:${showKeypoints ? chunkItems.length : 0}`}
                />

                {!batch && !follow && offCue && receipt === null && (
                  <button
                    type="button"
                    className={styles['follow']}
                    data-testid="transcript-follow"
                    onClick={() => {
                      setFollow(true)
                      if (cues !== null) scrollToIndex(cueIndexAt(cues, videoRef.current?.currentTime ?? time), 56)
                      setOffCue(false)
                    }}
                  >
                    <Icon name="arrow-down" size="xs" />
                    <span>{t('player.follow')}</span>
                  </button>
                )}
              </div>

              <VideoBookmarksTab
                hidden={activePluginSideTab !== undefined || tab !== 'bookmarks'}
                scrollerRef={bmScrollerRef}
                time={time}
                bookmarks={bookmarks}
                onToggleBookmark={toggleBookmark}
                onClearBookmarks={() => {
                  setBookmarks([])
                  writeBookmarks(material.id, [])
                }}
                onSeek={seek}
                onRemoveBookmark={removeBookmarkAt}
              />

              <VideoBacklinksTab
                hidden={activePluginSideTab !== undefined || tab !== 'backlinks'}
                scrollerRef={blScrollerRef}
                time={time}
                currentVideoTime={() => videoRef.current?.currentTime ?? time}
                scope={blScope}
                anchorTime={blAnchorTime}
                loading={blLoading}
                status={blStatus}
                error={blError}
                hits={blHits}
                query={blQuery}
                possible={blPossible}
                onScopeChange={(nextScope, nextAnchor) => {
                  if (nextAnchor !== undefined) setBlAnchorTime(nextAnchor)
                  setBlScope(nextScope)
                }}
                onRebuild={() => void rebuildBacklinks()}
                onOpenFile={(targetPath, line) => openFile(targetPath, { focus: true, line })}
                onQueryChange={setBlQuery}
                onSearchPossible={() => void searchPossible()}
              />

              {activePluginSideTab !== undefined && (
                <div className={styles['scroller']} data-testid={`plugin-player-tab-${activePluginSideTab.pluginId}-${activePluginSideTab.tabId}`}>
                  <PluginPlayerSideTabView
                    tab={activePluginSideTab}
                    mountContext={{
                      materialId: material.id,
                      currentTime: () => videoRef.current?.currentTime ?? time,
                      seek,
                    }}
                  />
                </div>
              )}

              {receipt !== null && (
                <div className={styles['receipt']} role="status" data-testid="excerpt-receipt">
                  <span className={styles['receiptLabel']}>{receipt.label}</span>
                  <button
                    type="button"
                    className={styles['receiptAction']}
                    onClick={() => {
                      if (allTabs(app.store.getState().editor.groups).includes(receipt.target)) {
                        dispatchEditor({ type: 'activate', tab: receipt.target })
                      }
                    }}
                  >
                    {t('player2.receiptView')}
                  </button>
                  {receipt.undo !== undefined && (
                    <button
                      type="button"
                      className={styles['receiptAction']}
                      onClick={() => {
                        const undone = receipt.undo?.()
                        if (undone && !undone.ok && undone.reason) toast(undone.reason, 'info')
                        setReceipt(null)
                      }}
                    >
                      {t('player2.receiptUndo')}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles['receiptClose']}
                    aria-label={t('player2.closeReceiptAria')}
                    onClick={() => setReceipt(null)}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <VideoPlayerPopovers
        pop={pop}
        setPop={setPop}
        rootRef={root}
        abBtnRef={abBtnRef}
        speedBtnRef={speedBtnRef}
        volBtnRef={volBtnRef}
        ccBtnRef={ccBtnRef}
        moreBtnRef={moreBtnRef}
        currentVideoTime={() => videoRef.current?.currentTime ?? time}
        time={time}
        loopA={loopA}
        loopB={loopB}
        setLoopA={setLoopA}
        setLoopB={setLoopB}
        rate={rate}
        rateError={rateError}
        setRateError={setRateError}
        customRateDraft={customRateDraft}
        setCustomRateDraft={setCustomRateDraft}
        commitCustomRate={commitCustomRate}
        applyPrefs={applyPrefs}
        volPct={volPct}
        effectiveVolume={effectiveVolume}
        muted={muted}
        volume={volume}
        subtitle={subtitle}
        backdrop={backdrop}
        updateSubtitle={updateSubtitle}
        resetSubtitle={() => {
          const { x, y, size, backdrop: defBg, color: defColor, opacity: defOpacity } = subtitlePrefs.defaults()
          updateSubtitle({ x, y, size, backdrop: defBg, color: defColor, opacity: defOpacity })
        }}
        seekStep={seekStep}
        updateSeekStep={updateSeekStep}
        isFullscreen={isFullscreen}
        toggleFullscreen={toggleFullscreen}
        siblings={siblings}
        openFile={openFile}
        onOpenPicker={() => setPickerOpen(true)}
        list={list}
        path={path}
        material={material}
        registered={registered}
        onOpenPreprocess={() => setPreprocessOpen(true)}
        revision={revision}
        saving={saving}
        isEditing={editing !== null}
        correcting={correcting}
        restoring={restoring}
        batch={batch}
        hasCorrected={corrected !== undefined}
        toggleBatchMode={toggleBatchMode}
        restoreOriginal={() => void restoreOriginal()}
        toast={toast}
      />

      <VideoPreprocessDialog
        dialogRef={preprocessDialogRef}
        titleId={preprocessTitleId}
        material={material}
        presets={presets}
        job={job}
        onClose={() => setPreprocessOpen(false)}
      />

      {pickerOpen && (
        <NoteTargetPicker
          materialId={material.id}
          materialTitle={material.title}
          defaultNewName={`${basename(path)}.md`}
          onBound={next => setBinding(next)}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  )
}

/** Opens a video file as a material, then renders the player. Registration errors stay on screen. */
export function VideoDocument({ path, visible }: { path: string; visible?: boolean }) {
  const { client, editor, app, media } = useApp()
  const registered = useStore(app.store, state => state.media.index.byPath.get(path))
  const [row, setRow] = useState<MaterialRow | undefined>(registered)
  const [detached, setDetached] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const wasRegistered = useRef(registered !== undefined)
  const active = activeTabOf(editor) === path
  const isVisible = visible ?? active

  useEffect(() => {
    if (registered) {
      setRow(registered)
      setDetached(false)
    } else if (row && wasRegistered.current) {
      setDetached(true)
    }
    wasRegistered.current = registered !== undefined
  }, [registered, row])

  useEffect(() => {
    if (registered || detached || row || !media.isCurrent()) {
      setError(null)
      setErrorCode(null)
      return
    }
    let cancelled = false
    void client.request('materials/register', { path }).then(
      result => {
        if (!cancelled) {
          setRow(result.material)
          setError(null)
        }
      },
      (caught: unknown) => {
        if (cancelled) return
        const code = caught instanceof GatewayRequestError ? caught.code : null
        setErrorCode(code)
        setError(code === 'not_found' || code === 'outside_workspace' || code === 'invalid_path' ? t('player.outside') : t('player.mediaGeneric'))
      },
    )
    return () => {
      cancelled = true
    }
  }, [client, detached, path, registered, row, media])

  if (error !== null && row === undefined) {
    return (
      <div className={styles['error']} data-testid="video-error" data-code={errorCode ?? ''}>
        {error}
      </div>
    )
  }
  if (row === undefined) return <div className={styles['error']}>{t('player.opening')}</div>
  return <VideoPlayer key={row.id} path={path} material={row} active={active} visible={isVisible} registered={!detached} />
}
