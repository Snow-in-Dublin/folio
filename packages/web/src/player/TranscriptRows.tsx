import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import type { RefObject } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import type { MaterialRow } from '../state/materials.ts'
import { CueRow } from './CueRow.tsx'
import type { OutlineChunk } from './outline.ts'
import type { Playback } from './playback.ts'
import { useCueRowActions } from './useCueRowActions.ts'
import type { NoteCapture } from './useNoteCapture.ts'
import { usePlaybackState } from './usePlayback.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import type { TranscriptView } from './useTranscriptView.ts'
import shared from './playerShared.module.css'
import styles from './TranscriptTab.module.css'

/** Terms shown per key-point card. */
const MAX_TERMS = 6

export interface TranscriptRowsProps {
  readonly path: string
  readonly material: MaterialRow
  readonly playback: Playback
  readonly source: TranscriptSource
  readonly editing: TranscriptEditing
  readonly notes: NoteCapture
  readonly view: TranscriptView
  readonly scrollerRef: RefObject<HTMLDivElement>
}

/** The cues, with key-point cards above the row they belong to. Only rows near the viewport exist in long lists. */
export function TranscriptRows(props: TranscriptRowsProps) {
  const { playback, source, editing, notes, view } = props
  const { line, batch, canEdit } = editing
  const { rows: { range, virtualized, containerRef }, follow, search, chapterRows, chunkRows } = view
  const actions = useCueRowActions(props)
  const playing = usePlaybackState(playback, state => state.playing)

  return (
    <div ref={containerRef}>
      {range.topSpacer > 0 && <div style={{ height: range.topSpacer }} aria-hidden="true" />}
      {source.list.slice(range.start, range.end).map((cue, offset) => {
        const index = range.start + offset
        const active = index === follow.activeRow
        const draft = line.editing?.index === index ? line.editing.draft : null
        return (
          <div key={index}>
            {chunkRows.get(index)?.map(chunk => (
              <KeyPointCard key={`kp-${chunk.n}`} chunk={chunk} onSeek={actions.seek} onExcerpt={notes.excerptKeyPoint} />
            ))}
            <CueRow
              cue={cue}
              index={index}
              chapterHead={chapterRows.get(index)}
              isActive={active}
              isPlaying={active && playing}
              isHot={active && follow.flash}
              batch={batch.active}
              isSelected={batch.selected.has(index)}
              isEditing={draft !== null}
              editingDraft={draft ?? ''}
              saving={line.saving}
              selectionLocked={batch.correcting || batch.restoring}
              canEdit={canEdit}
              changedText={line.changed.get(index)}
              highlightQuery={search.open ? search.query : ''}
              noteLabel={notes.noteLabel}
              hasOpenNote={notes.noteVisible}
              virtualized={virtualized}
              actions={actions}
            />
          </div>
        )
      })}
      {range.bottomSpacer > 0 && <div style={{ height: range.bottomSpacer }} aria-hidden="true" />}
    </div>
  )
}

const KeyPointCard = memo(function KeyPointCard({
  chunk,
  onSeek,
  onExcerpt,
}: {
  chunk: OutlineChunk
  onSeek: (time: number) => void
  onExcerpt: (point: { t: number; text: string }) => void
}) {
  useLocale()
  const compactChip = `${shared['chip']} ${shared['chipCompact']}`
  return (
    <section className={styles['kpCard']} data-testid={`inline-keypoints-${chunk.n}`}>
      <div className={styles['kpHead']}>
        <span className={styles['kpTitle']}>
          {t('player2.chunkKeypointsTitle', { start: formatTimestamp(chunk.start), end: formatTimestamp(chunk.end) })}
        </span>
        {chunk.terms.length > 0 && (
          <span className={styles['kpTerms']}>
            {chunk.terms.slice(0, MAX_TERMS).map(term => (
              <span key={term} className={styles['kpTerm']}>{term}</span>
            ))}
          </span>
        )}
      </div>
      {chunk.keyPoints.length > 0 && (
        <div className={styles['kpList']}>
          {chunk.keyPoints.map((point, i) => (
            <div key={i} className={styles['kpRow']}>
              <button type="button" className={compactChip} onClick={() => onSeek(point.t)}>
                {formatTimestamp(point.t)}
              </button>
              <span className={styles['kpText']}>{point.text}</span>
              <button type="button" className={compactChip} title={t('player2.excerptKeypointTitle')} onClick={() => onExcerpt(point)}>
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
  )
})
