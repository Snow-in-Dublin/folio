import { Icon } from '../ui/Icon.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Anchor } from '@folio/shared'
import type { AssistantItem, ChatItem, NoticeItem, PermissionItem, ProposalItem, ThoughtItem, ToolItem, UserItem } from './reducer.ts'
import { imageDataUrl } from './imageAttachments.ts'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { cx } from '../ui/cx.ts'
import { DiffView } from './DiffView.tsx'
import { MarkdownText } from './MarkdownText.tsx'
import type { CitationMaterial } from './MarkdownText.tsx'
import { PermissionCard } from './PermissionCard.tsx'
import permissionStyles from './PermissionCard.module.css'
import { ToolGroup } from './ToolCards.tsx'
import styles from './MessageList.module.css'

type AgentItem = AssistantItem | ThoughtItem | ToolItem | PermissionItem | ProposalItem | NoticeItem
type Block = { type: 'user'; item: UserItem } | { type: 'agent'; key: string; items: AgentItem[] }

/** User messages stand alone; everything the agent does until the next question is one block. */
export function toBlocks(items: readonly ChatItem[]): Block[] {
  const blocks: Block[] = []
  for (const item of items) {
    if (item.type === 'user') {
      blocks.push({ type: 'user', item })
      continue
    }
    const last = blocks[blocks.length - 1]
    if (last?.type === 'agent') last.items.push(item)
    else blocks.push({ type: 'agent', key: item.key, items: [item] })
  }
  return blocks
}

const NOTICE_KEYS: Record<NoticeItem['code'], MessageKey> = {
  cancelled: 'notice.cancelled',
  refusal: 'notice.refusal',
  max_tokens: 'notice.max_tokens',
  max_turn_requests: 'notice.max_turn_requests',
  failed: 'notice.failed',
  session_lost: 'notice.session_lost',
  connection_lost: 'notice.connection_lost',
  incomplete_replay: 'notice.incomplete_replay',
  agent: 'notice.agent',
}

function ProposalCard({
  item,
  onDecide,
}: {
  item: ProposalItem
  onDecide?(proposalId: string, decision: 'approve' | 'reject'): void
}) {
  const [expanded, setExpanded] = useState(false)
  const { proposal, deciding } = item
  const title = t(proposal.kind === 'create' ? 'proposal.create' : 'proposal.edit', { file: basename(proposal.path) })
  const pending = proposal.status === 'pending'
  const statusText = t(`proposal.${proposal.status}` as MessageKey)
  const tone = proposal.status === 'approved' ? 'ok' : proposal.status === 'rejected' ? 'bad' : 'muted'

  if (!pending && !expanded) {
    return (
      <div className={permissionStyles['resolvedPill']} role="group" aria-label={title} data-testid="review-proposal-card" data-state={proposal.status}>
        <span className={permissionStyles['resolvedLeft']}>
          <span className={permissionStyles['resolvedDot']} data-tone={tone} aria-hidden />
          <span className={permissionStyles['resolvedTitle']}>
            {statusText} · <b>{title}</b>
          </span>
        </span>
        <button type="button" className={permissionStyles['link']} aria-expanded={false} onClick={() => setExpanded(true)}>
          {t('agent.expand')}
        </button>
      </div>
    )
  }

  return (
    <div
      className={permissionStyles['card']}
      role="group"
      aria-label={title}
      data-testid="review-proposal-card"
      data-state={proposal.status}
    >
      <div className={permissionStyles['head']}>
        <Icon name="file-note" size="xs" className={permissionStyles['icon']} />
        <span className={permissionStyles['title']} title={proposal.path}>{title}</span>
        <span className={cx(permissionStyles['status'], !pending && permissionStyles[tone])}>{statusText}</span>
      </div>
      <div className={permissionStyles['target']}>
        <DiffView path={proposal.path} oldText={proposal.oldText} newText={proposal.newText} {...(expanded ? {} : { maxLines: 8 })} />
      </div>
      <div className={permissionStyles['actions']}>
        {pending && onDecide !== undefined && (
          <>
            <button
              type="button"
              className={cx(permissionStyles['button'], permissionStyles['primary'])}
              disabled={deciding === true}
              onClick={() => onDecide(proposal.proposalId, 'approve')}
            >
              <Icon name="check" size="xs" />
              {t('proposal.allow')}
            </button>
            <button
              type="button"
              className={permissionStyles['button']}
              disabled={deciding === true}
              onClick={() => onDecide(proposal.proposalId, 'reject')}
            >
              {t('proposal.reject')}
            </button>
          </>
        )}
        <span className={permissionStyles['spacer']} />
        <button type="button" className={permissionStyles['link']} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
          {t(expanded ? 'permission.diffHide' : 'permission.diffShow')}
        </button>
      </div>
    </div>
  )
}

function Notice({ item, setupLink, onOpenSettings, onReview }: { item: NoticeItem; setupLink: boolean; onOpenSettings?: () => void; onReview?: (path: string) => void }) {
  return (
    <p className={cx(styles['notice'], item.tone === 'error' && styles['noticeError'], item.tone === 'warning' && styles['noticeWarning'])} data-code={item.code}>
      <Icon name={item.tone === 'error' ? 'error' : 'info'} size="xs" />
      <span>{t(NOTICE_KEYS[item.code], { detail: item.detail ?? '' })}</span>
      {item.staleApproval && onReview && (
        <button type="button" className={styles['setupLink']} onClick={() => onReview(item.staleApproval!)}>
          {t('permission.reviewAgain')}
        </button>
      )}
      {setupLink && item.code === 'failed' && onOpenSettings !== undefined && (
        <button type="button" className={styles['setupLink']} onClick={onOpenSettings}>
          {t('agent.setupAi')}
        </button>
      )}
    </p>
  )
}

function stripSignaturePrefix(text: string, signature: { label: string; detail?: string } | undefined): string {
  if (!signature) return text
  const prefix = `[${signature.detail ?? signature.label}] `
  return text.startsWith(prefix) ? text.slice(prefix.length) : text
}

/** Splits display signature into visible label and optional routing/internal metadata. */
function blockSignature(items: readonly AgentItem[]): { label: string; detail?: string } | undefined {
  for (const item of items) {
    if (item.type === 'assistant' || item.type === 'thought' || item.type === 'tool' || item.type === 'permission') {
      if (item.presetName === undefined && item.modelName === undefined) continue
      const full = [item.presetName, item.modelName].filter(part => part !== undefined && part !== '').join(' · ')
      const cleanModel = item.modelName?.replace(/\s*[·(]\s*(?:routing\s+group|route:|provider:)[^)]*\)?/gi, '').trim()
      const label = [item.presetName, cleanModel].filter(part => part !== undefined && part !== '').join(' · ')
      if (label === '') continue
      return label !== full ? { label, detail: full } : { label }
    }
  }
  return undefined
}

export interface MessageListProps {
  workspacePath?: string | null
  onReview?(path: string): void
  items: readonly ChatItem[]
  running: boolean
  onOpenAnchor(anchor: Anchor, label: string): void
  onAnswer(requestId: string, optionId: string): void
  onDecideProposal?(proposalId: string, decision: 'approve' | 'reject'): void
  onCopy(text: string): void | Promise<boolean>
  onSaveToNote?(text: string): void
  onRegenerate?(item: UserItem): void
  citationMaterial?: CitationMaterial
  setupLink?: boolean
  onOpenSettings?(): void
}

export function MessageList({
  items,
  running,
  onOpenAnchor,
  onAnswer,
  onDecideProposal,
  onCopy,
  onSaveToNote,
  onRegenerate,
  citationMaterial,
  setupLink = false,
  onOpenSettings,
  workspacePath,
  onReview,
}: MessageListProps) {
  const [copied, setCopied] = useState<string>()
  const [openProcesses, setOpenProcesses] = useState<ReadonlySet<string>>(() => new Set())
  const [fade, setFade] = useState<'none' | 'top' | 'bottom' | 'both'>('none')
  const [away, setAway] = useState(false)
  const [previewImage, setPreviewImage] = useState<{ src: string; alt: string } | null>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const lightboxCloseRef = useRef<HTMLButtonElement>(null)
  const stickToBottom = useRef(true)

  useEffect(() => {
    if (previewImage === null) return
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    lightboxCloseRef.current?.focus()
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setPreviewImage(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      previousFocus?.focus()
    }
  }, [previewImage])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(undefined), 1800)
    return () => clearTimeout(timer)
  }, [copied])

  const measure = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const max = el.scrollHeight - el.clientHeight
    const hasTop = el.scrollTop > 4
    const hasBot = max - el.scrollTop > 6
    setFade(hasTop && hasBot ? 'both' : hasTop ? 'top' : hasBot ? 'bottom' : 'none')
    setAway(max - el.scrollTop > 140)
  }, [])

  const blocks = toBlocks(items)

  useEffect(() => {
    const element = scroller.current
    if (element !== null && stickToBottom.current) {
      element.scrollTop = element.scrollHeight
    }
    measure()
  }, [items, running, openProcesses, measure])

  return (
    <div className={styles['wrap']}>
      <div
        ref={scroller}
        className={styles['list']}
        data-fade={fade}
        role="log"
        aria-label={t('agent.log')}
        aria-live="polite"
        aria-relevant="additions"
        onScroll={event => {
          const el = event.currentTarget
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          measure()
        }}
      >
        {blocks.map((block, blockIndex) => {
          if (block.type === 'user') {
            const { item } = block
            const hasNodes = item.timeNodes !== undefined && item.timeNodes.length > 0
            const renderImages = (item.images ?? [])
              .map((img, idx) => {
                const src = imageDataUrl(img)
                if (src === null) return null
                const alt = img.name?.trim() || `${t('agent.image.lightboxLabel')} ${idx + 1}`
                return { src, alt, key: `${item.key}-img-${idx}` }
              })
              .filter((entry): entry is { src: string; alt: string; key: string } => entry !== null)
            return (
              <div key={item.key} className={styles['user']} data-role="user">
                {renderImages.length > 0 && (
                  <div
                    className={styles['userImages']}
                    data-multi={renderImages.length > 1 || undefined}
                    data-testid="user-message-images"
                  >
                    {renderImages.map(img => (
                      <button
                        key={img.key}
                        type="button"
                        className={styles['userImageBtn']}
                        data-testid="user-message-image"
                        aria-label={t('agent.image.preview')}
                        title={t('agent.image.preview')}
                        onClick={() => setPreviewImage({ src: img.src, alt: img.alt })}
                      >
                        <img src={img.src} alt={img.alt} className={styles['userImageThumb']} />
                      </button>
                    ))}
                  </div>
                )}
                {item.text.trim() !== '' && <p className={styles['userText']}>{item.text}</p>}
                {(hasNodes || item.context !== null) && (
                  <div className={styles['userChips']}>
                    {item.timeNodes?.map(node => (
                      <button
                        key={`${node.materialId}:${node.t}`}
                        type="button"
                        className={styles['timeNodeChip']}
                        onClick={() => onOpenAnchor({ kind: 'time', materialId: node.materialId, t: node.t, ...(node.endT === undefined ? {} : { end: node.endT }) }, node.label)}
                      >
                        <Icon name="play" size="xs" fill="currentColor" />
                        <span>{node.label}</span>
                      </button>
                    ))}
                    {item.context !== null && (
                      <span className={styles['contextChip']} title={item.file ?? item.context}>
                        <Icon name="file-note" size="xs" className={styles['chipIcon']} />
                        <span className={styles['chipText']}>{basename(item.context)}</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            )
          }

          const isLastBlock = blockIndex === blocks.length - 1
          const isTurnRunning = running && isLastBlock
          const signature = blockSignature(block.items)

          // Identify the final assistant segment (after any tools/thoughts) so intermediate chatter + tools + thoughts tuck cleanly inside one collapsed `过程` toggle!
          const lastToolOrThoughtIdx = block.items.reduce(
            (acc, it, idx) => (it.type === 'tool' || it.type === 'thought' ? idx : acc),
            -1,
          )
          const processItems: AgentItem[] = []
          const visibleItems: AgentItem[] = []

          block.items.forEach((it, idx) => {
            if (it.type === 'thought' || it.type === 'tool') {
              processItems.push(it)
            } else if (it.type === 'assistant' && idx < lastToolOrThoughtIdx) {
              processItems.push(it)
            } else {
              visibleItems.push(it)
            }
          })

          const finalText = visibleItems
            .filter((i): i is AssistantItem => i.type === 'assistant')
            .map(i => stripSignaturePrefix(i.text, signature))
            .join('\n\n')
          const procOpen = openProcesses.has(block.key)

          return (
            <div key={block.key} className={styles['agent']} data-role="agent">
              {signature !== undefined && (
                <div className={styles['signature']} title={signature.detail}>
                  <Icon name="ai" size="xs" className={styles['chipIcon']} />
                  <span className={styles['signatureText']}>{signature.label}</span>
                </div>
              )}

              {/* Quiet collapsed process drawer (thoughts + intermediate text + tool calls — zero step counts!) */}
              {processItems.length > 0 && (
                <>
                  <button
                    type="button"
                    className={styles['processToggle']}
                    aria-expanded={procOpen}
                    onClick={() =>
                      setOpenProcesses(prev => {
                        const next = new Set(prev)
                        if (next.has(block.key)) next.delete(block.key)
                        else next.add(block.key)
                        return next
                      })
                    }
                  >
                    {isTurnRunning && finalText === '' ? (
                      <Icon name="loader" size="xs" className="wb-spin" />
                    ) : procOpen ? (
                      <Icon name="chevron-down" size="xs" />
                    ) : (
                      <Icon name="chevron-right" size="xs" />
                    )}
                    <span>{isTurnRunning && finalText === '' ? t('agent.thinking') : t('agent.process')}</span>
                  </button>
                  {procOpen && (
                    <div className={styles['processDrawer']}>
                      {(() => {
                        const parts: ({ kind: 'tools'; key: string; tools: ToolItem[] } | { kind: 'item'; item: AgentItem })[] = []
                        for (const p of processItems) {
                          const tail = parts[parts.length - 1]
                          if (p.type === 'tool' && tail?.kind === 'tools') tail.tools.push(p)
                          else if (p.type === 'tool') parts.push({ kind: 'tools', key: p.key, tools: [p] })
                          else parts.push({ kind: 'item', item: p })
                        }
                        return parts.map(part => {
                          if (part.kind === 'tools') return <ToolGroup key={part.key} tools={part.tools} workspaceRoot={workspacePath ?? undefined} />
                          const { item } = part
                          if (item.type === 'thought') {
                            return (
                              <MarkdownText
                                key={item.key}
                                text={item.text}
                                onOpenAnchor={onOpenAnchor}
                                citationMaterial={item.materialId ?? citationMaterial}
                              />
                            )
                          }
                          if (item.type === 'assistant') {
                            return (
                              <MarkdownText
                                key={item.key}
                                text={stripSignaturePrefix(item.text, signature)}
                                onOpenAnchor={onOpenAnchor}
                                citationMaterial={item.materialId ?? citationMaterial}
                              />
                            )
                          }
                          return null
                        })
                      })()}
                    </div>
                  )}
                </>
              )}

              {visibleItems.map(item => {
                switch (item.type) {
                  case 'assistant': {
                    const body = stripSignaturePrefix(item.text, signature)
                    return (
                      <MarkdownText
                        key={item.key}
                        text={body}
                        onOpenAnchor={onOpenAnchor}
                        citationMaterial={item.materialId ?? citationMaterial}
                        streaming={isTurnRunning}
                      />
                    )
                  }
                  case 'permission':
                    return <PermissionCard key={item.key} item={item} onAnswer={onAnswer} workspacePath={workspacePath} />
                  case 'proposal':
                    return <ProposalCard key={item.key} item={item} onDecide={onDecideProposal} />
                  case 'notice':
                    return (
                      <Notice
                        key={item.key}
                        item={item}
                        setupLink={setupLink}
                        onOpenSettings={onOpenSettings}
                        onReview={isLastBlock && !running ? onReview : undefined}
                      />
                    )
                  default:
                    return null
                }
              })}

              {finalText !== '' && !isTurnRunning && (
                <div className={styles['actions']}>
                  <button
                    type="button"
                    className={styles['action']}
                    onClick={async () => {
                      if (await onCopy(finalText)) setCopied(block.key)
                    }}
                  >
                    <Icon name="copy" size="xs" />
                    {copied === block.key ? t('agent.copied') : t('agent.copy')}
                  </button>
                  {onSaveToNote !== undefined && (
                    <button
                      type="button"
                      className={styles['action']}
                      data-testid="agent-save-to-note"
                      onClick={() => onSaveToNote(finalText)}
                    >
                      <Icon name="file-note" size="xs" />
                      {t('agent.saveToNote')}
                    </button>
                  )}
                  {onRegenerate !== undefined && blockIndex === blocks.length - 1 && (() => {
                    let prevUserItem: UserItem | undefined
                    for (let j = blockIndex - 1; j >= 0; j -= 1) {
                      const prev = blocks[j]
                      if (prev?.type === 'user') {
                        prevUserItem = prev.item
                        break
                      }
                    }
                    if (
                      prevUserItem === undefined
                      || (prevUserItem.text.trim() === '' && (prevUserItem.images?.length ?? 0) === 0)
                    ) {
                      return null
                    }
                    const targetItem = prevUserItem
                    return (
                      <button
                        type="button"
                        className={styles['action']}
                        data-testid="agent-regenerate"
                        onClick={() => onRegenerate(targetItem)}
                      >
                        <Icon name="redo" size="xs" />
                        {t('agent.regenerate')}
                      </button>
                    )
                  })()}
                </div>
              )}
            </div>
          )
        })}

        {running &&
          !items.some(item => item.type === 'permission' && item.state !== 'resolved') && (
            <p className={styles['working']} role="status">
              <Icon name="loader" size="xs" className="wb-spin" />
              <span>{t('agent.working')}</span>
            </p>
          )}
      </div>

      {away && (
        <button
          type="button"
          className={styles['jumpBot']}
          onClick={() => scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' })}
        >
          <Icon name="arrow-down" size="xs" />
          <span>{t('agent.scrollToLatest')}</span>
        </button>
      )}

      {previewImage !== null && typeof document !== 'undefined' && createPortal(
        <div
          className={styles['lightboxBackdrop']}
          role="dialog"
          aria-modal="true"
          aria-label={t('agent.image.lightboxLabel')}
          data-testid="image-lightbox"
          onClick={() => setPreviewImage(null)}
        >
          <button
            ref={lightboxCloseRef}
            type="button"
            className={styles['lightboxClose']}
            aria-label={t('agent.image.closePreview')}
            title={t('agent.image.closePreview')}
            data-testid="image-lightbox-close"
            onClick={event => {
              event.stopPropagation()
              setPreviewImage(null)
            }}
          >
            <Icon name="close" size="md" />
          </button>
          <img
            src={previewImage.src}
            alt={previewImage.alt}
            className={styles['lightboxImage']}
            onClick={event => event.stopPropagation()}
          />
        </div>,
        document.body,
      )}
    </div>
  )
}
