import { useEffect, useMemo, useRef, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { GatewayRequestError } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { useConfirm } from '../ui/Confirm.tsx'
import { correctionTargets, toggleAll, toggleOne } from './correction.ts'
import type { UpdatedLine } from './correction.ts'
import { useEvent } from './useEvent.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'

export interface BatchCorrection {
  /** Rows show checkboxes; tied to the version it was entered on. */
  readonly active: boolean
  readonly selected: ReadonlySet<number>
  readonly correcting: boolean
  readonly restoring: boolean
  /** Corrections the model proposed for lines that changed in the meantime. */
  readonly review: readonly UpdatedLine[]
  enter(): void
  exit(): void
  toggleRow(index: number): void
  toggleAllRows(): void
  /** Corrects the selected rows, or cancels the run in progress. */
  correctOrCancel(): void
  restoreOriginal(): void
  closeReview(): void
}

/** Selecting transcript rows, correcting them with the model, and restoring the original subtitles. */
export function useBatchCorrection({
  materialId,
  source,
  writable,
  onRewritten,
}: {
  materialId: string
  source: TranscriptSource
  writable: boolean
  /** The server stored a new version that has to be loaded. */
  onRewritten: () => void
}): BatchCorrection {
  const { client, media, toast } = useApp()
  const confirm = useConfirm()
  const { cues, list, revision } = source
  const [enteredRevision, setEnteredRevision] = useState<string>()
  const [selected, setSelected] = useState<ReadonlySet<number>>(() => new Set())
  const [correcting, setCorrecting] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [review, setReview] = useState<readonly UpdatedLine[]>([])
  const mounted = useRef(false)
  const active = revision !== undefined && enteredRevision === revision

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  // Every load starts by clearing the revision; the selection belongs to the version before it.
  useEffect(() => {
    if (revision !== undefined) return
    setEnteredRevision(undefined)
    setSelected(new Set())
  }, [revision])

  const enter = useEvent((): void => setEnteredRevision(revision))
  const exit = useEvent((): void => {
    setEnteredRevision(undefined)
    setSelected(new Set())
  })
  const toggleRow = useEvent((index: number): void => setSelected(current => toggleOne(current, index)))
  const toggleAllRows = useEvent((): void => setSelected(toggleAll(selected, list.length)))
  const closeReview = useEvent((): void => setReview([]))

  const correct = (): void => {
    if (!active || selected.size === 0 || !writable || revision === undefined) return
    const ns = correctionTargets(selected, -1).map(index => cues?.[index]?.n ?? index)
    setCorrecting(true)
    void client.request('materials/transcript/correct', { revision, id: materialId, ...(ns.length === cues?.length ? { all: true } : { ns }) }).then(
      result => {
        if (!media.isCurrent()) return
        setCorrecting(false)
        if (result.review) {
          setReview(result.updated)
          return
        }
        onRewritten()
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

  const correctOrCancel = useEvent((): void => {
    if (correcting) void client.request('materials/transcript/cancel', { id: materialId }).catch(error => toast(describeError(error), 'error'))
    else correct()
  })

  const restore = async (): Promise<void> => {
    if (restoring || !writable || revision === undefined) return
    const answer = await confirm({
      title: t('player2.restoreConfirmTitle'),
      message: t('player2.restoreConfirmMessage'),
      confirmLabel: t('player2.restoreConfirmLabel'),
      danger: true,
    })
    if (answer !== 'confirm' || !media.isCurrent() || !mounted.current) return
    setRestoring(true)
    try {
      await client.request('materials/transcript/restore', { revision, id: materialId })
      if (!media.isCurrent()) return
      onRewritten()
      toast(t('player.restored'), 'success')
    } catch (error) {
      if (media.isCurrent()) toast(describeError(error), 'error')
    } finally {
      if (media.isCurrent()) setRestoring(false)
    }
  }
  const restoreOriginal = useEvent((): void => void restore())

  return useMemo(
    () => ({ active, selected, correcting, restoring, review, enter, exit, toggleRow, toggleAllRows, correctOrCancel, restoreOriginal, closeReview }),
    [active, selected, correcting, restoring, review, enter, exit, toggleRow, toggleAllRows, correctOrCancel, restoreOriginal, closeReview],
  )
}
