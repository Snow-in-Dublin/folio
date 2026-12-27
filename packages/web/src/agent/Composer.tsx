import { Icon } from '../ui/Icon.tsx'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ClipboardEvent, DragEvent, FormEvent, KeyboardEvent, RefObject } from 'react'
import type { FileCandidate, MentionSpan } from '@folio/protocol'
import { formatTimestamp } from '@folio/shared'
import type { ChatTimeNode } from '../state/appStore.ts'
import { basename, dirname } from '../lib/files.ts'
import { t } from '../i18n/index.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { AgentPopover } from './AgentPopover.tsx'
import {
  IMAGE_FILE_ACCEPT,
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_MB,
  MAX_TOTAL_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_MB,
  extractClipboardImageFiles,
  hasDraggedFiles,
  imageDataUrl,
  readImageFile,
  resolveImageFileMimeType,
} from './imageAttachments.ts'
import type { PendingImage, UserImage } from './imageAttachments.ts'
import { detectMentionTrigger, detectSlashTrigger, insertMention, reconcileMentions } from './mentions.ts'
import type { MentionTrigger } from './mentions.ts'
import styles from './Composer.module.css'
import { formatKeys } from '../lib/keys.ts'

export interface SlashCommandItem {
  readonly id: string
  readonly title: string
  readonly description?: string
  readonly shortcut?: string
  readonly run: () => void | Promise<void>
}

export interface ComposerSelectControl {
  value: string
  choices: readonly { value: string; name: string; title?: string }[]
  disabled: boolean
  label: string
  testId?: string
  onChange(value: string): void
}

export interface ComposerProps {
  ready: boolean
  canDraft?: boolean
  running: boolean
  model?: ComposerSelectControl
  effort?: {
    value: string
    choices: readonly { value: string; name: string }[]
    disabled: boolean
    onChange(value: string): void
  }
  preset?: ComposerSelectControl
  footerLabel: string | undefined
  hasTarget?: boolean
  attachReader: boolean
  readerSummary: string
  readerDetail: string
  onToggleReader(): void
  timeNodes?: readonly ChatTimeNode[]
  onRemoveTimeNode?(key: string): void
  onOpenTimeNode?(node: ChatTimeNode): void
  currentVideoClock?: string
  onPinCurrentTime?(): void
  slashCommands?: readonly SlashCommandItem[]
  imageSupported?: boolean
  imageUnsupportedReason?: string
  onImageError?(message: string): void
  onSend(
    text: string,
    accepted: () => void,
    mentions?: readonly MentionSpan[],
    images?: readonly UserImage[],
  ): void | boolean | Promise<boolean>
  onCancel(): void
  draftKey?: string
  initialDraft?: string
  onDraftChange?(text: string): void
  suggestFiles?(query: string): Promise<readonly FileCandidate[]>
  boundaryRef?: RefObject<HTMLElement | null>
}

const MAX_HEIGHT = 152

interface InFlightImageBatch {
  readonly id: number
  readonly count: number
  readonly bytes: number
  readonly done: Promise<{ failed: boolean }>
}

export function Composer({
  ready,
  canDraft,
  running,
  model,
  effort,
  preset,
  footerLabel,
  hasTarget,
  attachReader,
  readerSummary,
  readerDetail,
  onToggleReader,
  timeNodes = [],
  onRemoveTimeNode,
  onOpenTimeNode,
  currentVideoClock,
  onPinCurrentTime,
  slashCommands = [],
  imageSupported = true,
  imageUnsupportedReason,
  onImageError,
  onSend,
  onCancel,
  draftKey,
  onDraftChange,
  initialDraft,
  suggestFiles,
  boundaryRef,
}: ComposerProps) {
  const [text, setText] = useState(initialDraft ?? '')
  const [images, setImages] = useState<PendingImage[]>([])
  const [readingImages, setReadingImages] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [mentions, setMentions] = useState<MentionSpan[]>([])
  const [mentionTrigger, setMentionTrigger] = useState<MentionTrigger | null>(null)
  const [mentionItems, setMentionItems] = useState<readonly FileCandidate[]>([])
  const [mentionIdx, setMentionIdx] = useState(0)
  const [mentionLoading, setMentionLoading] = useState(false)
  const [slashTrigger, setSlashTrigger] = useState<MentionTrigger | null>(null)
  const [slashIdx, setSlashIdx] = useState(0)
  const [pop, setPop] = useState<null | 'model' | 'preset'>(null)
  const [saving, setSaving] = useState(false)
  const [stopping, setStopping] = useState(false)

  const formRef = useRef<HTMLFormElement>(null)
  const modelBtnRef = useRef<HTMLButtonElement>(null)
  const presetBtnRef = useRef<HTMLButtonElement>(null)
  const area = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const mentionSeqRef = useRef(0)
  const prevDraftKeyRef = useRef(draftKey)
  const textRef = useRef(text)
  textRef.current = text
  const mentionsRef = useRef(mentions)
  mentionsRef.current = mentions
  const readyRef = useRef(ready)
  readyRef.current = ready
  const runningRef = useRef(running)
  runningRef.current = running
  const onSendRef = useRef(onSend)
  onSendRef.current = onSend
  const onDraftChangeRef = useRef(onDraftChange)
  onDraftChangeRef.current = onDraftChange
  const imagesRef = useRef<PendingImage[]>(images)
  const inFlightBatchesRef = useRef<InFlightImageBatch[]>([])
  const batchSeqRef = useRef(0)
  const dragDepthRef = useRef(0)
  const generation = useRef(0)
  const busy = useRef(false)
  const effectiveBoundary = boundaryRef ?? formRef

  const updateImages = (updater: (prev: PendingImage[]) => PendingImage[]): PendingImage[] => {
    const next = updater(imagesRef.current)
    imagesRef.current = next
    setImages(next)
    return next
  }

  const syncReadingCount = (): void => {
    setReadingImages(inFlightBatchesRef.current.reduce((sum, batch) => sum + batch.count, 0))
  }

  const filteredSlash = useMemo(() => {
    if (slashTrigger === null) return []
    const q = slashTrigger.query.trim().toLowerCase()
    if (q === '') return slashCommands
    return slashCommands.filter(cmd =>
      cmd.title.toLowerCase().includes(q) ||
      cmd.id.toLowerCase().includes(q) ||
      (cmd.description?.toLowerCase().includes(q) ?? false),
    )
  }, [slashCommands, slashTrigger])

  useEffect(() => {
    if (draftKey !== undefined && draftKey !== prevDraftKeyRef.current) {
      prevDraftKeyRef.current = draftKey
      const nextDraft = initialDraft ?? ''
      textRef.current = nextDraft
      setText(nextDraft)
      imagesRef.current = []
      setImages([])
      inFlightBatchesRef.current = []
      setReadingImages(0)
      setDragging(false)
      dragDepthRef.current = 0
      mentionsRef.current = []
      setMentions([])
      setMentionTrigger(null)
      setMentionItems([])
    }
  }, [draftKey, initialDraft])

  const unsupportedMessage = imageUnsupportedReason ?? t('agent.composer.imageUnsupported')

  const attachFiles = (rawFiles: readonly File[]): void => {
    if (rawFiles.length === 0) return
    if (!imageSupported) {
      onImageError?.(unsupportedMessage)
      return
    }
    if (!ready && !canDraft) return

    const accepted: File[] = []
    let nextCount =
      imagesRef.current.length +
      inFlightBatchesRef.current.reduce((sum, batch) => sum + batch.count, 0)
    let nextBytes =
      imagesRef.current.reduce((sum, item) => sum + item.sizeBytes, 0) +
      inFlightBatchesRef.current.reduce((sum, batch) => sum + batch.bytes, 0)
    let firstError: string | null = null
    const recordError = (msg: string): void => {
      if (firstError === null) firstError = msg
    }

    for (const file of rawFiles) {
      if (resolveImageFileMimeType(file) === null) {
        recordError(t('agent.composer.imageTypeUnsupported'))
        continue
      }
      if (nextCount >= MAX_IMAGES_PER_MESSAGE) {
        recordError(t('agent.composer.imageLimitReached', { max: MAX_IMAGES_PER_MESSAGE }))
        continue
      }
      if (file.size > MAX_IMAGE_BYTES || nextBytes + file.size > MAX_TOTAL_IMAGE_BYTES) {
        recordError(t('agent.composer.imageTooLarge', { maxMb: MAX_IMAGE_MB, totalMb: MAX_TOTAL_IMAGE_MB }))
        continue
      }
      accepted.push(file)
      nextCount += 1
      nextBytes += file.size
    }

    if (firstError !== null) onImageError?.(firstError)
    if (accepted.length === 0) return

    const targetDraftKey = prevDraftKeyRef.current
    const batchId = ++batchSeqRef.current
    const batchBytes = accepted.reduce((sum, file) => sum + file.size, 0)
    generation.current++
    const done = Promise.allSettled(accepted.map(readImageFile)).then(results => {
      inFlightBatchesRef.current = inFlightBatchesRef.current.filter(entry => entry.id !== batchId)
      if (prevDraftKeyRef.current !== targetDraftKey) return { failed: false }
      syncReadingCount()
      const loaded: PendingImage[] = []
      let failed = false
      for (const result of results) {
        if (result.status === 'fulfilled') loaded.push(result.value)
        else failed = true
      }
      if (failed) onImageError?.(t('agent.composer.imageReadFailed'))
      if (loaded.length > 0) {
        generation.current++
        updateImages(prev => {
          const merged = [...prev]
          let totalBytes = prev.reduce((sum, item) => sum + item.sizeBytes, 0)
          for (const img of loaded) {
            if (merged.length >= MAX_IMAGES_PER_MESSAGE) break
            if (totalBytes + img.sizeBytes > MAX_TOTAL_IMAGE_BYTES) break
            merged.push(img)
            totalBytes += img.sizeBytes
          }
          return merged
        })
      }
      return { failed }
    })
    inFlightBatchesRef.current = [
      ...inFlightBatchesRef.current,
      { id: batchId, count: accepted.length, bytes: batchBytes, done },
    ]
    syncReadingCount()
  }

  const removeImage = (id: string): void => {
    generation.current++
    updateImages(prev => prev.filter(item => item.id !== id))
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>): void => {
    const pastedImages = extractClipboardImageFiles(event.clipboardData)
    if (pastedImages.length === 0) return
    if (event.clipboardData.getData('text/plain') === '') {
      event.preventDefault()
    }
    attachFiles(pastedImages)
  }

  const onDragEnter = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current += 1
    setDragging(true)
  }

  const onDragOver = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = imageSupported && (ready || canDraft) ? 'copy' : 'none'
  }

  const onDragLeave = (event: DragEvent<HTMLDivElement>): void => {
    if (!dragging) return
    event.preventDefault()
    dragDepthRef.current -= 1
    if (dragDepthRef.current <= 0) {
      dragDepthRef.current = 0
      setDragging(false)
    }
  }

  const onDrop = (event: DragEvent<HTMLDivElement>): void => {
    if (!hasDraggedFiles(event.dataTransfer)) return
    event.preventDefault()
    dragDepthRef.current = 0
    setDragging(false)
    const dropped = Array.from(event.dataTransfer.files)
    if (dropped.length === 0) return
    attachFiles(dropped)
  }

  const closeMentions = () => {
    mentionSeqRef.current += 1
    setMentionTrigger(null)
    setMentionItems([])
    setMentionIdx(0)
    setMentionLoading(false)
  }

  const closeSlash = () => {
    setSlashTrigger(null)
    setSlashIdx(0)
  }

  const runSlashCommand = (cmd: SlashCommandItem) => {
    if (slashTrigger === null) return
    const nextText = `${text.slice(0, slashTrigger.from)}${text.slice(slashTrigger.to)}`.trimStart()
    generation.current++
    textRef.current = nextText
    setText(nextText)
    onDraftChange?.(nextText)
    closeSlash()
    void cmd.run()
    requestAnimationFrame(() => area.current?.focus())
  }

  const refreshTriggers = (nextText: string, caret: number) => {
    const slash = detectSlashTrigger(nextText, caret)
    if (slash !== null) {
      closeMentions()
      setSlashTrigger(slash)
      setSlashIdx(0)
      return
    }
    closeSlash()
    if (suggestFiles === undefined) {
      closeMentions()
      return
    }
    const trigger = detectMentionTrigger(nextText, caret)
    if (trigger === null) {
      closeMentions()
      return
    }
    setMentionTrigger(trigger)
    setMentionLoading(true)
    const seq = ++mentionSeqRef.current
    void suggestFiles(trigger.query).then(
      rows => {
        if (seq !== mentionSeqRef.current) return
        setMentionItems(rows)
        setMentionIdx(0)
        setMentionLoading(false)
      },
      () => {
        if (seq !== mentionSeqRef.current) return
        setMentionItems([])
        setMentionLoading(false)
      },
    )
  }

  const applyMentionCandidate = (candidate: FileCandidate) => {
    if (mentionTrigger === null) return
    const next = insertMention(text, mentions, mentionTrigger, candidate)
    generation.current++
    textRef.current = next.text
    mentionsRef.current = next.mentions
    setText(next.text)
    setMentions(next.mentions)
    onDraftChange?.(next.text)
    closeMentions()
    requestAnimationFrame(() => {
      const el = area.current
      if (el !== null) {
        el.focus()
        el.setSelectionRange(next.caret, next.caret)
      }
    })
  }

  useEffect(() => {
    const element = area.current
    if (element === null) return
    element.style.height = 'auto'
    element.style.height = `${Math.min(element.scrollHeight, MAX_HEIGHT)}px`
  }, [text])

  useEffect(() => {
    if (!running) setStopping(false)
  }, [running])

  const stop = () => {
    if (stopping) return
    setStopping(true)
    onCancel()
  }

  const submit = (): void => {
    if (
      !readyRef.current
      || busy.current
      || runningRef.current
      || (textRef.current.trim() === '' && imagesRef.current.length === 0 && inFlightBatchesRef.current.length === 0)
    ) {
      return
    }
    busy.current = true
    setSaving(true)
    const targetDraftKey = prevDraftKeyRef.current
    void (async () => {
      try {
        let readFailed = false
        while (inFlightBatchesRef.current.length > 0) {
          const snapshot = [...inFlightBatchesRef.current]
          const outcomes = await Promise.all(snapshot.map(batch => batch.done))
          if (outcomes.some(outcome => outcome.failed)) readFailed = true
          if (prevDraftKeyRef.current !== targetDraftKey) return
        }
        if (readFailed) return
        if (!readyRef.current || runningRef.current || prevDraftKeyRef.current !== targetDraftKey) return

        const sent = textRef.current
        const sentMentions = mentionsRef.current
        const sentPendingImages = [...imagesRef.current]
        if (sent.trim() === '' && sentPendingImages.length === 0) return
        const sentImages: UserImage[] = sentPendingImages.map(({ data, mimeType, name }) => ({ data, mimeType, name }))
        const version = generation.current
        let cleared = false
        const ok = await Promise.resolve(
          onSendRef.current(
            sent,
            () => {
              setSaving(false)
              if (version !== generation.current) return
              cleared = true
              textRef.current = ''
              setText('')
              updateImages(() => [])
              mentionsRef.current = []
              setMentions([])
              closeMentions()
              closeSlash()
              onDraftChangeRef.current?.('')
            },
            sentMentions,
            sentImages.length > 0 ? sentImages : undefined,
          ),
        )
        if (ok === false && cleared && version === generation.current) {
          textRef.current = sent
          setText(sent)
          updateImages(() => sentPendingImages)
          mentionsRef.current = sentMentions
          setMentions(sentMentions)
          onDraftChangeRef.current?.(sent)
        }
      } finally {
        busy.current = false
        setSaving(false)
      }
    })()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (isImeComposing(event)) return
    if (slashTrigger !== null) {
      if (filteredSlash.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          setSlashIdx(i => (i + 1) % filteredSlash.length)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          setSlashIdx(i => (i - 1 + filteredSlash.length) % filteredSlash.length)
          return
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          event.preventDefault()
          const picked = filteredSlash[slashIdx]
          if (picked !== undefined) runSlashCommand(picked)
          return
        }
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        closeSlash()
        return
      }
    }
    if (mentionTrigger !== null && mentionItems.length > 0) {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        setMentionIdx(i => (i + 1) % mentionItems.length)
        return
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault()
        setMentionIdx(i => (i - 1 + mentionItems.length) % mentionItems.length)
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        const picked = mentionItems[mentionIdx]
        if (picked !== undefined) applyMentionCandidate(picked)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        closeMentions()
        return
      }
    } else if (mentionTrigger !== null && mentionLoading && event.key === 'Enter') {
      event.preventDefault()
      return
    } else if (mentionTrigger !== null && event.key === 'Escape') {
      event.preventDefault()
      closeMentions()
      return
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      event.preventDefault()
      submit()
    } else if (event.key === 'Escape' && running) {
      event.preventDefault()
      stop()
    }
  }

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (running) stop()
    else submit()
  }

  const canAttach = hasTarget ?? readerSummary !== ''
  const curModelName = model?.choices.find(c => c.value === model.value)?.name ?? model?.value ?? ''
  const curEffortName = effort?.choices.find(c => c.value === effort.value)?.name
  const curPresetName = preset?.choices.find(c => c.value === preset.value)?.name ?? preset?.value ?? ''
  const combinedLabel =
    model !== undefined && curEffortName !== undefined
      ? `${curModelName} · ${curEffortName}`
      : model !== undefined
        ? curModelName
        : curEffortName ?? ''

  return (
    <form ref={formRef} className={styles['composer']} onSubmit={onSubmit}>
      {mentionTrigger !== null && (
        <div className={styles['mentionPopover']} role="listbox" aria-label={t('agent.composer.workspaceFiles')} data-testid="mention-menu">
          <div className={styles['mentionHeader']}>
            <span>{t('agent.composer.workspaceFiles')}</span>
            <span className={styles['mentionHint']}>↑↓ · Enter · Esc</span>
          </div>
          <div className={styles['mentionList']}>
            {mentionItems.map((item, idx) => (
              <button
                key={item.fileId}
                type="button"
                role="option"
                aria-selected={idx === mentionIdx}
                data-active={idx === mentionIdx}
                className={styles['mentionItem']}
                onMouseDown={e => {
                  e.preventDefault()
                  applyMentionCandidate(item)
                }}
              >
                {item.kind === 'video' ? (
                  <Icon name="file-video" size="xs" className={styles['mentionIcon']} />
                ) : (
                  <Icon name="file-note" size="xs" className={styles['mentionIcon']} />
                )}
                <span className={styles['mentionText']}>
                  <span className={styles['mentionName']}>{basename(item.relativePath)}</span>
                  <span className={styles['mentionPath']}>{dirname(item.relativePath) || t('start.rootDir')}</span>
                </span>
              </button>
            ))}
            {mentionItems.length === 0 && (
              <div className={styles['mentionEmpty']}>
                {mentionLoading ? t('agent.composer.searchingFiles') : t('agent.composer.noMatchingFiles')}
              </div>
            )}
          </div>
        </div>
      )}

      {slashTrigger !== null && slashCommands.length > 0 && (
        <div className={styles['mentionPopover']} role="listbox" aria-label={t('agent.composer.pluginCommands')} data-testid="slash-menu">
          <div className={styles['mentionHeader']}>
            <span>{t('agent.composer.pluginCommands')}</span>
            <span className={styles['mentionHint']}>↑↓ · Enter · Esc</span>
          </div>
          <div className={styles['mentionList']}>
            {filteredSlash.map((cmd, idx) => (
              <button
                key={cmd.id}
                type="button"
                role="option"
                aria-selected={idx === slashIdx}
                data-active={idx === slashIdx}
                className={styles['mentionItem']}
                onMouseDown={e => {
                  e.preventDefault()
                  runSlashCommand(cmd)
                }}
              >
                <Icon name="terminal" size="xs" className={styles['mentionIcon']} />
                <span className={styles['mentionText']}>
                  <span className={styles['mentionName']}>{cmd.title}</span>
                  {cmd.description !== undefined && cmd.description !== '' && (
                    <span className={styles['mentionPath']}>{cmd.description}</span>
                  )}
                </span>
                {cmd.shortcut !== undefined && <span className={styles['mentionHint']}>{formatKeys(cmd.shortcut)}</span>}
              </button>
            ))}
            {filteredSlash.length === 0 && (
              <div className={styles['mentionEmpty']}>
                {slashCommands.length === 0
                  ? t('agent.composer.noPluginCommands')
                  : t('agent.composer.noMatchingCommands')}
              </div>
            )}
          </div>
        </div>
      )}

      <div
        className={styles['box']}
        data-dragging={dragging || undefined}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_FILE_ACCEPT}
          multiple
          tabIndex={-1}
          className={styles['fileInput']}
          data-testid="composer-image-input"
          onChange={event => {
            const picked = event.currentTarget.files ? Array.from(event.currentTarget.files) : []
            event.currentTarget.value = ''
            attachFiles(picked)
          }}
        />
        {dragging && (
          <div className={styles['dropHint']} data-unsupported={!imageSupported || undefined}>
            <Icon name="image" size="xs" />
            <span>{imageSupported ? t('agent.composer.imageDropHint') : unsupportedMessage}</span>
          </div>
        )}
        {(canAttach || timeNodes.length > 0) && (
          <div className={styles['contextRow']}>
            {timeNodes.map(node => {
              const label = formatTimestamp(node.t)
              return (
                <span key={node.key} className={styles['timeChip']} title={node.quote ? `${label} · ${node.quote}` : `${label} · ${node.materialTitle}`} data-testid="pinned-time-chip">
                  <button
                    type="button"
                    className={styles['timeChipJump']}
                    onClick={() => onOpenTimeNode?.(node)}
                  >
                    <Icon name="play" size="xs" fill="currentColor" />
                    <span>{label}</span>
                  </button>
                  <button
                    type="button"
                    className={styles['contextRemove']}
                    aria-label={t('agent.composer.removeTimeNode', { label })}
                    onClick={() => onRemoveTimeNode?.(node.key)}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </span>
              )
            })}
            {canAttach && !(currentVideoClock !== undefined && onPinCurrentTime !== undefined) && (attachReader ? (
              <span id="reader-summary" className={styles['contextChip']} title={readerDetail} data-testid="reader-summary">
                <Icon name={currentVideoClock !== undefined ? 'file-video' : 'file-note'} size="xs" className={styles['pinIcon']} />
                <span className={styles['contextText']}>{readerSummary}</span>
                <button
                  type="button"
                  className={styles['contextRemove']}
                  aria-label={t('agent.reader.off')}
                  title={t('agent.reader.off')}
                  disabled={!ready && !running}
                  onClick={onToggleReader}
                >
                  <Icon name="close" size="xs" />
                </button>
              </span>
            ) : (
              <button
                type="button"
                className={styles['contextReattach']}
                aria-pressed={false}
                aria-label={t('agent.reader.on')}
                title={readerDetail !== '' ? t('agent.composer.attachReaderDetail', { detail: readerDetail }) : t('agent.composer.attachCurrentContext')}
                disabled={!ready && !running}
                onClick={onToggleReader}
              >
                <Icon name="plus" size="xs" />
                <span className={styles['contextText']}>
                  {readerSummary !== '' ? t('agent.composer.attachSummary', { summary: readerSummary }) : t('agent.composer.attachCurrentDoc')}
                </span>
              </button>
            ))}
            {canAttach && currentVideoClock !== undefined && onPinCurrentTime !== undefined && (
              <button
                type="button"
                className={styles['contextReattach']}
                title={t('agent.composer.pinTimeTitle', { clock: currentVideoClock })}
                data-testid="pin-current-time"
                onClick={() => {
                  onPinCurrentTime()
                  if (!attachReader) onToggleReader()
                }}
              >
                <Icon name="plus" size="xs" />
                <span className={styles['contextText']}>{t('agent.composer.timePoint', { clock: currentVideoClock })}</span>
              </button>
            )}
          </div>
        )}

        {images.length > 0 && (
          <div className={styles['imageStrip']} role="list" aria-label={t('agent.composer.imageListLabel')} data-testid="composer-image-list">
            {images.map(img => {
              const src = imageDataUrl(img)
              if (src === null) return null
              return (
                <div key={img.id} className={styles['imageItem']} role="listitem" data-testid="composer-image-thumb">
                  <img src={src} alt={img.name} className={styles['imageThumb']} />
                  <button
                    type="button"
                    className={styles['imageRemove']}
                    aria-label={t('agent.composer.removeImage', { name: img.name })}
                    title={t('agent.composer.removeImage', { name: img.name })}
                    disabled={saving}
                    onClick={() => removeImage(img.id)}
                  >
                    <Icon name="close" size="xs" />
                  </button>
                </div>
              )
            })}
          </div>
        )}

        <textarea
          ref={area}
          className={styles['input']}
          rows={1}
          value={text}
          disabled={!ready && !canDraft}
          placeholder={t('agent.composer.placeholder')}
          aria-label={t('agent.composer.label')}
          onPaste={onPaste}
          onChange={event => {
            const nextText = event.target.value
            const caret = event.target.selectionStart ?? nextText.length
            generation.current++
            const nextMentions = reconcileMentions(textRef.current, nextText, mentionsRef.current)
            mentionsRef.current = nextMentions
            textRef.current = nextText
            setMentions(nextMentions)
            setText(nextText)
            onDraftChange?.(nextText)
            if (!(event.nativeEvent as InputEvent).isComposing) {
              refreshTriggers(nextText, caret)
            }
          }}
          onCompositionEnd={event => {
            const caret = event.currentTarget.selectionStart ?? event.currentTarget.value.length
            refreshTriggers(event.currentTarget.value, caret)
          }}
          onClick={event => {
            const caret = event.currentTarget.selectionStart ?? text.length
            if (mentionTrigger !== null || slashTrigger !== null) refreshTriggers(text, caret)
          }}
          onBlur={() => {
            setMentionTrigger(null)
            setSlashTrigger(null)
          }}
          onKeyUp={event => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || event.key === 'Home' || event.key === 'End') {
              const caret = event.currentTarget.selectionStart ?? text.length
              if (mentionTrigger !== null || slashTrigger !== null) refreshTriggers(text, caret)
            }
          }}
          onKeyDown={onKeyDown}
        />

        <div className={styles['toolbar']}>
          <div className={styles['leftTools']}>
            <button
              type="button"
              className={styles['toolBtn']}
              data-testid="composer-image-btn"
              aria-label={imageSupported ? t('agent.composer.addImage') : unsupportedMessage}
              title={imageSupported ? t('agent.composer.addImage') : unsupportedMessage}
              disabled={!imageSupported || (!ready && !canDraft) || saving}
              onClick={() => fileInputRef.current?.click()}
            >
              <Icon name="image" size="xs" />
            </button>
            {(model !== undefined || effort !== undefined) && (
              <button
                ref={modelBtnRef}
                type="button"
                className={styles['selPill']}
                data-open={pop === 'model' || undefined}
                data-testid={model?.testId ?? 'model-select'}
                aria-haspopup="dialog"
                aria-expanded={pop === 'model'}
                aria-label={model?.label ?? t('agent.effortLabel')}
                disabled={(model?.disabled ?? true) && (effort?.disabled ?? true)}
                onClick={() => setPop(p => (p === 'model' ? null : 'model'))}
              >
                <span className={styles['selLabel']}>{combinedLabel}</span>
                <Icon name="chevron-down" size="xs" />
              </button>
            )}
            {preset !== undefined && (
              <button
                ref={presetBtnRef}
                type="button"
                className={styles['selPill']}
                data-open={pop === 'preset' || undefined}
                data-testid={preset.testId ?? 'preset-select'}
                aria-haspopup="dialog"
                aria-expanded={pop === 'preset'}
                aria-label={preset.label}
                disabled={preset.disabled}
                onClick={() => setPop(p => (p === 'preset' ? null : 'preset'))}
              >
                <span className={styles['selLabel']}>{curPresetName}</span>
                <Icon name="chevron-down" size="xs" />
              </button>
            )}
            {footerLabel !== undefined && <span className={styles['footerLabel']}>{footerLabel}</span>}
          </div>

          <div className={styles['sendArea']}>
            {saving && (
              <span role="status" className={styles['inlineStatus']}>
                {t('agent.composer.saving')}
              </span>
            )}
            {stopping && (
              <span role="status" className={styles['inlineStatus']}>
                {t('agent.composer.stopping')}
              </span>
            )}
            {running ? (
              <button type="submit" className={styles['send']} data-stop="true" disabled={stopping} aria-label={t('agent.stop')} title={t('agent.stop')}>
                <Icon name="stop" size="xs" fill="currentColor" />
              </button>
            ) : (
              <button
                type="submit"
                className={styles['send']}
                aria-label={t('agent.send')}
                title={t('agent.send')}
                disabled={!ready || saving || (text.trim() === '' && images.length === 0 && readingImages === 0)}
              >
                <Icon name="arrow-up" size="xs" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Unified Model + actual backend-provided Thought Effort popover (ZERO hardcoded options!) */}
      <AgentPopover
        open={pop === 'model'}
        anchorRef={modelBtnRef}
        boundaryRef={effectiveBoundary}
        width={260}
        align="start"
        side="top"
        ariaLabel={model?.label ?? t('agent.effortLabel')}
        onClose={() => setPop(null)}
      >
        {effort !== undefined && effort.choices.length > 0 && (
          <>
            <div className={styles['popTitle']}>{t('agent.effortLabel')}</div>
            <div className={styles['seg']} role="group" aria-label={t('agent.effortLabel')}>
              {effort.choices.map(choice => (
                <button
                  key={choice.value}
                  type="button"
                  className={styles['segBtn']}
                  data-active={effort.value === choice.value}
                  disabled={effort.disabled}
                  onClick={() => effort.onChange(choice.value)}
                >
                  {choice.name}
                </button>
              ))}
            </div>
            {model !== undefined && <div className={styles['popDiv']} />}
          </>
        )}
        {model !== undefined && (
          <>
            <div className={styles['popTitle']}>{model.label}</div>
            <div className={styles['modelList']}>
              {model.choices.map(choice => (
                <button
                  key={choice.value}
                  type="button"
                  className={styles['popItem']}
                  data-active={model.value === choice.value}
                  disabled={model.disabled}
                  onClick={() => {
                    model.onChange(choice.value)
                    setPop(null)
                  }}
                >
                  <span className={styles['popItemText']}>
                    <span>{choice.name}</span>
                    {choice.title !== undefined && choice.title !== '' && (
                      <span className={styles['popItemDesc']}>{choice.title}</span>
                    )}
                  </span>
                  {model.value === choice.value && <Icon name="check" size="xs" />}
                </button>
              ))}
            </div>
          </>
        )}
      </AgentPopover>

      <AgentPopover
        open={pop === 'preset' && preset !== undefined}
        anchorRef={presetBtnRef}
        boundaryRef={effectiveBoundary}
        width={220}
        align="start"
        side="top"
        ariaLabel={preset?.label}
        onClose={() => setPop(null)}
      >
        {preset !== undefined && (
          <>
            <div className={styles['popTitle']}>{preset.label}</div>
            {preset.choices.map(choice => (
              <button
                key={choice.value}
                type="button"
                className={styles['popItem']}
                data-active={preset.value === choice.value}
                disabled={preset.disabled}
                onClick={() => {
                  preset.onChange(choice.value)
                  setPop(null)
                }}
              >
                <span className={styles['popItemText']}>
                  <span>{choice.name}</span>
                  {choice.title !== undefined && choice.title !== '' && (
                    <span className={styles['popItemDesc']}>{choice.title}</span>
                  )}
                </span>
                {preset.value === choice.value && <Icon name="check" size="xs" />}
              </button>
            ))}
          </>
        )}
      </AgentPopover>
    </form>
  )
}
