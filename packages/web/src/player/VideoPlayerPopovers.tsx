import { formatTimestamp } from '@folio/shared'
import type { RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { PreprocessPreset, PreprocessStatus } from '../gateway/preprocess.ts'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { StaleNotice } from '../library/StaleNotice.tsx'
import { TaskCard } from '../library/TaskCard.tsx'
import type { MaterialRow } from '../state/materials.ts'
import { SUBTITLE_SIZE } from '../state/subtitlePrefs.ts'
import type { SubtitleBackdrop, SubtitlePrefs } from '../state/subtitlePrefs.ts'
import { Button } from '../ui/Button.tsx'
import { DialogFooter } from '../ui/DialogFooter.tsx'
import { Icon } from '../ui/Icon.tsx'
import type { ToastApi } from '../ui/Toast.tsx'
import { PlayerPopover } from './PlayerPopover.tsx'
import type { Cue } from './transcript.ts'
import { RATE_RANGE, SEEK_STEPS, SPEEDS_DESC, stripMediaExt } from './videoHelpers.ts'
import type { PopId, SeekStep } from './videoHelpers.ts'
import styles from './VideoPlayer.module.css'

function downloadBlob(filename: string, body: string, mimeType: string): void {
  const blob = new Blob([body], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

function formatSrtTime(sec: number): string {
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const ms = Math.max(0, Math.round(sec * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  const r = ms % 1000
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(r, 3)}`
}

export interface VideoPlayerPopoversProps {
  readonly pop: PopId
  readonly setPop: (pop: PopId) => void
  readonly rootRef: RefObject<HTMLDivElement | null>
  readonly abBtnRef: RefObject<HTMLButtonElement | null>
  readonly speedBtnRef: RefObject<HTMLButtonElement | null>
  readonly volBtnRef: RefObject<HTMLButtonElement | null>
  readonly ccBtnRef: RefObject<HTMLButtonElement | null>
  readonly moreBtnRef: RefObject<HTMLButtonElement | null>
  readonly currentVideoTime: () => number
  readonly time: number
  readonly loopA: number | null
  readonly loopB: number | null
  readonly setLoopA: (value: number | null) => void
  readonly setLoopB: (value: number | null) => void
  readonly rate: number
  readonly rateError: boolean
  readonly setRateError: (err: boolean) => void
  readonly customRateDraft: string
  readonly setCustomRateDraft: (draft: string) => void
  readonly commitCustomRate: () => void
  readonly applyPrefs: (patch: { rate?: number; volume?: number; muted?: boolean }) => void
  readonly volPct: number
  readonly effectiveVolume: number
  readonly muted: boolean
  readonly volume: number
  readonly subtitle: SubtitlePrefs
  readonly backdrop: SubtitleBackdrop
  readonly updateSubtitle: (patch: Partial<SubtitlePrefs>) => void
  readonly resetSubtitle: () => void
  readonly seekStep: SeekStep
  readonly updateSeekStep: (step: SeekStep) => void
  readonly isFullscreen: boolean
  readonly toggleFullscreen: () => void
  readonly siblings: { prev: string | null; next: string | null }
  readonly openFile: (path: string) => void
  readonly onOpenPicker: () => void
  readonly list: readonly Cue[]
  readonly path: string
  readonly material: MaterialRow
  readonly registered: boolean
  readonly onOpenPreprocess: () => void
  readonly revision: string | undefined
  readonly saving: boolean
  readonly isEditing: boolean
  readonly correcting: boolean
  readonly restoring: boolean
  readonly batch: boolean
  readonly hasCorrected: boolean
  readonly toggleBatchMode: () => void
  readonly restoreOriginal: () => void
  readonly toast: ToastApi
}

export function VideoPlayerPopovers(props: VideoPlayerPopoversProps) {
  const {
    pop,
    setPop,
    rootRef,
    abBtnRef,
    speedBtnRef,
    volBtnRef,
    ccBtnRef,
    moreBtnRef,
    currentVideoTime,
    time,
    loopA,
    loopB,
    setLoopA,
    setLoopB,
    rate,
    rateError,
    setRateError,
    customRateDraft,
    setCustomRateDraft,
    commitCustomRate,
    applyPrefs,
    volPct,
    effectiveVolume,
    muted,
    volume,
    subtitle,
    backdrop,
    updateSubtitle,
    resetSubtitle,
    seekStep,
    updateSeekStep,
    isFullscreen,
    toggleFullscreen,
    siblings,
    openFile,
    onOpenPicker,
    list,
    path,
    material,
    registered,
    onOpenPreprocess,
    revision,
    saving,
    isEditing,
    correcting,
    restoring,
    batch,
    hasCorrected,
    toggleBatchMode,
    restoreOriginal,
    toast,
  } = props

  return (
    <>
      <PlayerPopover
        open={pop === 'ab'}
        anchorRef={abBtnRef}
        boundaryRef={rootRef}
        placement="auto"
        width={196}
        align="end"
        ariaLabel={t('player2.abLoopAria')}
        onClose={() => setPop(null)}
      >
        <div className={styles['popTitle']}><span>{t('player2.abLoopTitle')}</span></div>
        <button
          type="button"
          className={styles['menuItem']}
          onClick={() => {
            const a = Math.round(currentVideoTime() * 10) / 10
            setLoopA(a)
            if (loopB !== null && loopB <= a + 0.1) setLoopB(null)
            toast(t('player2.abSetAToast', { time: formatTimestamp(a) }), 'info')
          }}
        >
          <span className={styles['menuLabel']}>{loopA !== null ? t('player2.abResetA', { time: formatTimestamp(loopA) }) : t('player2.abSetA')}</span>
          <span className={styles['menuKbd']}>{formatTimestamp(time)}</span>
        </button>
        <button
          type="button"
          className={styles['menuItem']}
          disabled={loopA === null}
          onClick={() => {
            if (loopA === null) return
            const b = Math.round(currentVideoTime() * 10) / 10
            if (b <= loopA + 0.1) {
              toast(t('player2.abBAfterA'), 'warning')
              return
            }
            setLoopB(b)
            setPop(null)
            toast(t('player2.abStartedToast', { a: formatTimestamp(loopA), b: formatTimestamp(b) }), 'success')
          }}
        >
          <span className={styles['menuLabel']}>{loopB !== null ? t('player2.abResetB', { time: formatTimestamp(loopB) }) : t('player2.abSetB')}</span>
          <span className={styles['menuKbd']}>{formatTimestamp(time)}</span>
        </button>
        {(loopA !== null || loopB !== null) && (
          <>
            <div className={styles['popDivider']} />
            <button
              type="button"
              className={styles['menuItem']}
              data-danger="true"
              onClick={() => {
                setLoopA(null)
                setLoopB(null)
                setPop(null)
              }}
            >
              <span className={styles['menuLabel']}>{t('player2.abClear')}</span>
            </button>
          </>
        )}
      </PlayerPopover>

      <PlayerPopover
        open={pop === 'speed'}
        anchorRef={speedBtnRef}
        boundaryRef={rootRef}
        placement="auto"
        width={136}
        align="center"
        ariaLabel={t('player.speed')}
        onClose={() => setPop(null)}
      >
        <div className={styles['popTitle']}><span>{t('player2.speedTitle')}</span></div>
        <div className={styles['speedList']} role="menu" aria-label={t('player.speed')}>
          {SPEEDS_DESC.map(s => {
            const isCurr = Math.abs(rate - s) < 0.001
            return (
              <button
                key={s}
                type="button"
                role="menuitemradio"
                aria-checked={isCurr}
                className={styles['speedItem']}
                data-active={isCurr}
                onClick={() => {
                  setRateError(false)
                  applyPrefs({ rate: s })
                  setPop(null)
                }}
              >
                <span>{s}×</span>
                {isCurr && <Icon name="check" size="xs" />}
              </button>
            )
          })}
        </div>
        <div className={styles['popDivider']} />
        <form
          className={styles['speedCustomRow']}
          onSubmit={event => {
            event.preventDefault()
            commitCustomRate()
          }}
        >
          <div className={styles['speedCustomWrap']}>
            <input
              type="number"
              inputMode="decimal"
              min={RATE_RANGE.min}
              max={RATE_RANGE.max}
              step={0.05}
              value={customRateDraft}
              placeholder={t('player2.speedCustomPlaceholder')}
              aria-label={t('player.speedCustomValue')}
              className={styles['speedCustomInput']}
              onChange={event => {
                setCustomRateDraft(event.target.value)
                if (rateError) setRateError(false)
              }}
              onKeyDown={event => {
                event.stopPropagation()
              }}
            />
            <span className={styles['speedCustomUnit']}>×</span>
          </div>
          <button type="submit" className={styles['speedApplyBtn']}>{t('player2.apply')}</button>
        </form>
        {rateError && <p className={styles['speedError']} role="alert">{t('player2.speedRangeError')}</p>}
      </PlayerPopover>

      <PlayerPopover
        open={pop === 'vol'}
        anchorRef={volBtnRef}
        boundaryRef={rootRef}
        placement="auto"
        width={52}
        align="center"
        ariaLabel={t('player.volume')}
        onClose={() => setPop(null)}
      >
        <div className={styles['volPopover']}>
          <span className={styles['volPct']}>{volPct}%</span>
          <div className={styles['volVerticalBox']}>
            <div className={styles['volVerticalTrack']} aria-hidden>
              <div className={styles['volVerticalFill']} style={{ height: `${volPct}%` }} />
              <div className={styles['volVerticalThumb']} style={{ bottom: `${volPct}%` }} />
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={effectiveVolume}
              aria-label={t('player.volume')}
              aria-orientation="vertical"
              className={styles['volVerticalInput']}
              onChange={event => applyPrefs({ volume: Number(event.target.value), muted: false })}
            />
          </div>
          <button
            type="button"
            className={styles['volMuteBtn']}
            aria-label={muted || volume === 0 ? t('player2.unmute') : t('player2.mute')}
            onClick={() => applyPrefs({ muted: !muted })}
          >
            {muted || volume === 0 ? <Icon name="volume-mute" size="xs" /> : <Icon name="volume" size="xs" />}
          </button>
        </div>
      </PlayerPopover>

      <PlayerPopover
        open={pop === 'cc'}
        anchorRef={ccBtnRef}
        boundaryRef={rootRef}
        placement="auto"
        width={256}
        align="end"
        testId="subtitle-bar"
        ariaLabel={t('player.ccTitle')}
        onClose={() => setPop(null)}
      >
        <label className={styles['ccToggle']}>
          <input
            type="checkbox"
            checked={subtitle.visible}
            aria-label={t('player.subtitleShow')}
            onChange={event => updateSubtitle({ visible: event.target.checked })}
          />
          <span>{t('player.subtitleShow')}</span>
        </label>
        <div className={styles['ccRow']} role="group" aria-label={t('player2.ccBackdropAria')}>
          <span>{t('player2.ccBackdrop')}</span>
          <div className={styles['ccSegGroup']}>
            {(['none', 'glass', 'solid', 'outline'] as const).map(opt => (
              <button
                key={opt}
                type="button"
                className={styles['ccSegBtn']}
                data-active={backdrop === opt}
                onClick={() => updateSubtitle({ backdrop: opt })}
              >
                {opt === 'none' ? t('player2.ccBackdropNone') : opt === 'glass' ? t('player2.ccBackdropGlass') : opt === 'solid' ? t('player2.ccBackdropSolid') : t('player2.ccBackdropOutline')}
              </button>
            ))}
          </div>
        </div>
        <div className={styles['ccRow']} role="group" aria-label={t('player2.ccColorAria')}>
          <span>{t('player2.ccColor')}</span>
          <div className={styles['ccSegGroup']}>
            {(['white', 'warm', 'muted'] as const).map(opt => (
              <button
                key={opt}
                type="button"
                className={styles['ccSegBtn']}
                data-active={(subtitle.color ?? 'white') === opt}
                onClick={() => updateSubtitle({ color: opt })}
              >
                {opt === 'white' ? t('player2.ccColorWhite') : opt === 'warm' ? t('player2.ccColorWarm') : t('player2.ccColorMuted')}
              </button>
            ))}
          </div>
        </div>
        <div className={styles['ccRow']} role="group" aria-label={t('player2.ccOpacityAria')}>
          <span>{t('player2.ccOpacity')}</span>
          <div className={styles['ccSegGroup']}>
            {([40, 70, 100] as const).map(pct => (
              <button
                key={pct}
                type="button"
                className={styles['ccSegBtn']}
                data-active={(subtitle.opacity ?? 100) === pct}
                onClick={() => updateSubtitle({ opacity: pct })}
              >
                {pct}%
              </button>
            ))}
          </div>
        </div>
        <div className={styles['ccRow']} role="group" aria-label={t('player2.ccPositionAria')}>
          <span>{t('player2.ccPosition')}</span>
          <div className={styles['ccSegGroup']}>
            {([
              ['player2.ccPosBottom', 0.9],
              ['player2.ccPosMid', 0.72],
              ['player2.ccPosTop', 0.14],
            ] as const).map(([key, yPos]) => (
              <button
                key={key}
                type="button"
                className={styles['ccSegBtn']}
                data-active={Math.abs(subtitle.y - yPos) < 0.08}
                onClick={() => updateSubtitle({ y: yPos, x: 0.5 })}
              >
                {t(key)}
              </button>
            ))}
          </div>
        </div>
        <div className={styles['ccRow']} role="group" aria-label={t('player.subtitleSize')}>
          <span>{t('player.subtitleSize')}</span>
          <span className={styles['subtitleSize']}>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('player.subtitleSmaller')}
              disabled={subtitle.size <= SUBTITLE_SIZE.min}
              onClick={() => updateSubtitle({ size: subtitle.size - SUBTITLE_SIZE.step })}
            >
              A-
            </Button>
            <span className={styles['subtitleSizeValue']} data-testid="subtitle-size">{subtitle.size}</span>
            <Button
              size="sm"
              variant="ghost"
              aria-label={t('player.subtitleLarger')}
              disabled={subtitle.size >= SUBTITLE_SIZE.max}
              onClick={() => updateSubtitle({ size: subtitle.size + SUBTITLE_SIZE.step })}
            >
              A+
            </Button>
          </span>
        </div>
        <div className={styles['ccActions']}>
          <Button size="sm" variant="ghost" onClick={resetSubtitle}>
            {t('player2.ccReset')}
          </Button>
        </div>
      </PlayerPopover>

      <PlayerPopover
        open={pop === 'more'}
        anchorRef={moreBtnRef}
        boundaryRef={rootRef}
        width={236}
        align="end"
        ariaLabel={t('player.more')}
        onClose={() => setPop(null)}
      >
        <div className={styles['ccRow']} style={{ padding: '4px 6px' }}>
          <span>{t('player2.seekStep')}</span>
          <div className={styles['ccSegGroup']}>
            {SEEK_STEPS.map(step => (
              <button
                key={step}
                type="button"
                className={styles['ccSegBtn']}
                data-active={seekStep === step}
                onClick={() => updateSeekStep(step)}
              >
                {step}s
              </button>
            ))}
          </div>
        </div>
        <div className={styles['popDivider']} />
        <button
          type="button"
          className={styles['menuItem']}
          onClick={() => {
            setPop(null)
            toggleFullscreen()
          }}
        >
          <span className={styles['menuLabel']}>{isFullscreen ? t('player2.exitFullscreen') : t('player2.enterFullscreen')}</span>
          <span className={styles['menuKbd']}>F</span>
        </button>
        <button
          type="button"
          className={styles['menuItem']}
          onClick={() => setPop('ab')}
        >
          <span className={styles['menuLabel']}>{t('player2.abLoopTitle')}</span>
          {loopA !== null && loopB !== null && (
            <span className={styles['menuKbd']}>{formatTimestamp(loopA)}–{formatTimestamp(loopB)}</span>
          )}
        </button>
        {(siblings.prev !== null || siblings.next !== null) && (
          <>
            <div className={styles['popDivider']} />
            {siblings.prev !== null && (
              <button
                type="button"
                className={styles['menuItem']}
                data-testid="player-prev-video"
                onClick={() => { setPop(null); openFile(siblings.prev!) }}
              >
                <span className={styles['menuLabel']}>{t('player2.prevEpisode', { name: basename(siblings.prev) })}</span>
              </button>
            )}
            {siblings.next !== null && (
              <button
                type="button"
                className={styles['menuItem']}
                data-testid="player-next-video"
                onClick={() => { setPop(null); openFile(siblings.next!) }}
              >
                <span className={styles['menuLabel']}>{t('player2.nextEpisode', { name: basename(siblings.next) })}</span>
              </button>
            )}
          </>
        )}
        <div className={styles['popDivider']} />
        <button type="button" className={styles['menuItem']} onClick={() => { setPop(null); onOpenPicker() }}>
          <span className={styles['menuLabel']}>{t('player2.noteBindingsMenu')}</span>
        </button>
        {list.length > 0 && (
          <>
            <button
              type="button"
              className={styles['menuItem']}
              onClick={() => {
                setPop(null)
                const body = list.map((cue, idx) => `${idx + 1}\n${formatSrtTime(cue.start)} --> ${formatSrtTime(cue.end)}\n${cue.text}\n`).join('\n')
                downloadBlob(`${stripMediaExt(basename(path))}.srt`, body, 'text/plain;charset=utf-8')
              }}
            >
              <span className={styles['menuLabel']}>{t('player2.exportSrt')}</span>
            </button>
            <button
              type="button"
              className={styles['menuItem']}
              onClick={() => {
                setPop(null)
                const body = list.map(cue => `- [${formatTimestamp(cue.start)}](folio://m/${material.id}?t=${Math.round(cue.start * 10) / 10}) ${cue.text}`).join('\n')
                downloadBlob(t('player2.exportMdFilename', { name: stripMediaExt(basename(path)) }), `# ${material.title}\n\n${body}\n`, 'text/markdown;charset=utf-8')
              }}
            >
              <span className={styles['menuLabel']}>{t('player2.exportMd')}</span>
            </button>
          </>
        )}
        {registered && (
          <button type="button" className={styles['menuItem']} onClick={() => { setPop(null); onOpenPreprocess() }}>
            <span className={styles['menuLabel']}>{t('player.preprocess')}…</span>
          </button>
        )}
        {revision && list.length > 0 && (
          <>
            <div className={styles['popDivider']} />
            <button
              type="button"
              className={styles['menuItem']}
              disabled={saving || isEditing || correcting || restoring}
              onClick={() => { setPop(null); toggleBatchMode() }}
            >
              <span className={styles['menuLabel']}>{batch ? t('player.batchExit') : t('player.batchEnter')}</span>
            </button>
            <button
              type="button"
              className={styles['menuItem']}
              data-danger="true"
              disabled={saving || correcting || isEditing || restoring || !hasCorrected}
              onClick={() => { setPop(null); restoreOriginal() }}
            >
              <span className={styles['menuLabel']}>{t('player.restore')}</span>
            </button>
          </>
        )}
      </PlayerPopover>
    </>
  )
}

export interface VideoPreprocessDialogProps {
  readonly dialogRef: RefObject<HTMLDialogElement>
  readonly titleId: string
  readonly material: MaterialRow
  readonly presets: readonly PreprocessPreset[]
  readonly job: PreprocessStatus | undefined
  readonly onClose: () => void
}

export function VideoPreprocessDialog(props: VideoPreprocessDialogProps) {
  const { dialogRef, titleId, material, presets, job, onClose } = props
  return createPortal(
    <dialog
      ref={dialogRef}
      className={styles['preprocessDialog']}
      aria-labelledby={titleId}
      data-testid="preprocess-dialog"
      onCancel={event => {
        event.preventDefault()
        onClose()
      }}
    >
      <header className={styles['modalHeader']}>
        <h2 id={titleId} className={styles['modalTitle']}>
          {t('player.preprocess')} · {material.title}
        </h2>
        <button
          type="button"
          className={styles['modalClose']}
          aria-label={t('player.preprocessClose')}
          onClick={onClose}
        >
          <Icon name="close" size="md" />
        </button>
      </header>
      <div className={styles['preprocessBody']}>
        {material.stale && <StaleNotice materialId={material.id} title={material.title} presets={presets} />}
        <TaskCard materialId={material.id} title={material.title} status={job} presets={presets} />
      </div>
      <DialogFooter className={styles['modalFooter']}>
        <Button variant="secondary" onClick={onClose}>
          {t('common.close')}
        </Button>
      </DialogFooter>
    </dialog>,
    document.body,
  )
}
