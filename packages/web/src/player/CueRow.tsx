import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import type { ReactNode } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { isImeComposing } from '../lib/keyboard.ts'
import { Icon } from '../ui/Icon.tsx'
import type { Cue } from './transcript.ts'
import type { ChapterSection } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './CueRow.module.css'

function renderHighlighted(text: string, query: string): ReactNode {
  const q = query.trim()
  if (q === '') return text
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const parts = text.split(new RegExp(`(${escaped})`, 'gi'))
  return parts.map((part, i) => (part.toLowerCase() === q.toLowerCase() ? <mark key={i}>{part}</mark> : part))
}

/** What a row can ask for. Must be stable, or every tick re-renders every row. */
export interface CueRowActions {
  setRow(index: number, node: HTMLDivElement | null): void
  setChapter(chapterId: string, node: HTMLDivElement | null): void
  setJump(index: number, node: HTMLDivElement | null): void
  textareaRef: { current: HTMLTextAreaElement | null }
  toggleSelected(index: number): void
  /** The line was clicked. */
  jump(index: number, start: number): void
  seek(start: number): void
  startEdit(index: number, text: string): void
  changeDraft(index: number, draft: string): void
  save(index: number, draft: string): void
  cancelEdit(index: number): void
  insertTime(cue: Cue): void
  excerpt(cue: Cue, index: number): void
  sendToChat(cue: Cue): void
  pointerDown(): void
  pointerMove(): void
}

export interface CueRowProps {
  cue: Cue
  index: number
  chapterHead?: ChapterSection
  isActive: boolean
  isPlaying: boolean
  isHot: boolean
  batch: boolean
  isSelected: boolean
  isEditing: boolean
  editingDraft: string
  saving: boolean
  /** The selection cannot change while a correction or restore is running. */
  selectionLocked: boolean
  canEdit: boolean
  changedText: string | undefined
  highlightQuery: string
  noteLabel: string
  hasOpenNote: boolean
  virtualized: boolean
  actions: CueRowActions
}

export const CueRow = memo(function CueRow({
  cue,
  index,
  chapterHead,
  isActive,
  isPlaying,
  isHot,
  batch,
  isSelected,
  isEditing,
  editingDraft,
  saving,
  selectionLocked,
  canEdit,
  changedText,
  highlightQuery,
  noteLabel,
  hasOpenNote,
  virtualized,
  actions,
}: CueRowProps) {
  useLocale()
  const cueStamp = formatTimestamp(cue.start)
  return (
    <div ref={node => actions.setRow(index, node)}>
      {chapterHead !== undefined && (
        <div ref={node => actions.setChapter(chapterHead.id, node)} className={styles['chHeader']}>
          <button
            type="button"
            className={styles['chJump']}
            title={t('player2.jumpToChapter', { title: chapterHead.title })}
            onClick={() => actions.seek(chapterHead.start)}
          >
            <span className={shared['chIdx']}>{chapterHead.index}</span>
            <span className={styles['chTitle']}>{chapterHead.title}</span>
          </button>
          <span className={shared['chRange']}>
            {formatTimestamp(chapterHead.start)}
            {chapterHead.end !== undefined ? `–${formatTimestamp(chapterHead.end)}` : ''}
          </span>
        </div>
      )}
      <div
        className={styles['row']}
        data-active={isActive}
        data-batch={batch || undefined}
        data-flash={isHot}
        data-editing={isEditing || undefined}
        data-virtualized={virtualized || undefined}
      >
        {batch && (
          <input
            disabled={selectionLocked}
            type="checkbox"
            className={styles['rowCheck']}
            checked={isSelected}
            aria-label={t('player.selectLine', { n: index + 1 })}
            onChange={() => actions.toggleSelected(index)}
          />
        )}
        <div className={styles['rowBody']}>
          <div className={styles['rowHead']}>
            <span className={styles['rowStamp']}>
              {isActive && (
                <span className={styles['eqBars']} data-playing={isPlaying} aria-label={t('player2.nowPlaying')}>
                  <i />
                  <i />
                  <i />
                </span>
              )}
              <span>{cueStamp}</span>
            </span>
            {!isEditing && (
              <div className={styles['rowActs']}>
                {canEdit && (
                  <button
                    type="button"
                    className={styles['rowAct']}
                    aria-label={t('player2.editLineLabel', { n: index + 1 })}
                    title={t('player2.editLineLabel', { n: index + 1 })}
                    onClick={event => {
                      event.stopPropagation()
                      actions.startEdit(index, cue.text)
                    }}
                  >
                    <Icon name="edit" size="xs" />
                  </button>
                )}
                {hasOpenNote ? (
                  <>
                    <button
                      type="button"
                      className={styles['rowAct']}
                      data-testid={`cue-insert-${index}`}
                      aria-label={t('player.insertCueTimeAria', { n: index + 1, time: cueStamp })}
                      title={t('player2.insertCueTimeTitle', { action: t('player.insertCueTimeAria', { n: index + 1, time: cueStamp }), note: noteLabel })}
                      onClick={event => {
                        event.stopPropagation()
                        if (event.shiftKey) actions.excerpt(cue, index)
                        else actions.insertTime(cue)
                      }}
                    >
                      <Icon name="play" size="xs" />
                      <span>{t('player.insertCueTime')}</span>
                    </button>
                    <button
                      type="button"
                      className={styles['rowAct']}
                      data-testid={`cue-excerpt-${index}`}
                      aria-label={t('player.excerptCueAria', { n: index + 1, time: cueStamp })}
                      title={t('player2.excerptCueTitle', { note: noteLabel })}
                      onClick={event => {
                        event.stopPropagation()
                        actions.excerpt(cue, index)
                      }}
                    >
                      <Icon name="quote" size="xs" />
                      <span>{t('player.excerptCue')}</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className={styles['rowAct']}
                    data-testid={`cue-excerpt-${index}`}
                    aria-label={t('player2.excerptLineToNote', { n: index + 1 })}
                    title={t('player2.excerptLineToNoteTitle')}
                    onClick={event => {
                      event.stopPropagation()
                      actions.excerpt(cue, index)
                    }}
                  >
                    <Icon name="quote" size="xs" />
                    <span>{t('player2.takeNote')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={styles['rowAct']}
                  data-testid={`cue-chat-${index}`}
                  aria-label={t('player2.sendCueToChatAria', { time: cueStamp })}
                  title={t('player2.sendCueToChatTitle', { time: cueStamp })}
                  onClick={event => {
                    event.stopPropagation()
                    actions.sendToChat(cue)
                  }}
                >
                  <Icon name="chat-new" size="xs" />
                  <span>{t('player2.chat')}</span>
                </button>
              </div>
            )}
          </div>
          {isEditing ? (
            <div className={styles['cueEditBox']}>
              <textarea
                ref={actions.textareaRef}
                className={styles['cueEdit']}
                value={editingDraft}
                disabled={saving}
                autoFocus
                rows={2}
                aria-label={t('player.editLine', { n: index + 1 })}
                onChange={event => actions.changeDraft(index, event.target.value)}
                onBlur={event => {
                  const nextFocus = event.relatedTarget as Node | null
                  if (nextFocus !== null && event.currentTarget.parentElement?.contains(nextFocus)) return
                  if (editingDraft.trim() === cue.text.trim()) {
                    actions.cancelEdit(index)
                  } else {
                    actions.save(index, editingDraft)
                  }
                }}
                onKeyDown={event => {
                  event.stopPropagation()
                  if (isImeComposing(event)) return
                  if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
                    event.preventDefault()
                    actions.save(index, editingDraft)
                  } else if (event.key === 'Escape') {
                    event.preventDefault()
                    actions.cancelEdit(index)
                  }
                }}
              />
              <div className={styles['cueEditActions']}>
                <button
                  type="button"
                  className={styles['rowAct']}
                  disabled={saving}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => actions.save(index, editingDraft)}
                >
                  {t('player2.saveEnter')}
                </button>
                <button
                  type="button"
                  className={styles['rowAct']}
                  disabled={saving}
                  onMouseDown={e => e.preventDefault()}
                  onClick={() => actions.cancelEdit(index)}
                >
                  {t('player2.cancelEsc')}
                </button>
              </div>
            </div>
          ) : (
            <div
              ref={node => actions.setJump(index, node)}
              role="button"
              tabIndex={0}
              className={styles['cueJump']}
              onPointerDown={actions.pointerDown}
              onPointerMove={actions.pointerMove}
              onClick={() => actions.jump(index, cue.start)}
              onDoubleClick={() => {
                if (canEdit) actions.startEdit(index, cue.text)
              }}
              onKeyDown={event => {
                if (event.key === 'Enter' && event.target === event.currentTarget) event.currentTarget.click()
              }}
            >
              <span className={styles['rowText']} data-changed={changedText !== undefined} title={changedText}>
                {renderHighlighted(cue.text, highlightQuery)}
              </span>
            </div>
          )}
        </div>
      </div>
    </div>
  )
})
