import { useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { t } from '../i18n/index.ts'
import { constrainCenter, subtitleBounds } from '../state/subtitlePrefs.ts'
import type { Playback } from './playback.ts'
import type { StageCanvas } from './playerLayout.ts'
import { activeCoveringCueIndex } from './transcript.ts'
import type { Cue } from './transcript.ts'
import { usePlaybackState } from './usePlayback.ts'
import type { SubtitleStyle } from './useSubtitleStyle.ts'
import styles from './VideoStage.module.css'

/** The cue being spoken, drawn over the picture. Drag it or use the arrow keys to move it. */
export function SubtitleOverlay({
  playback,
  cues,
  canvas,
  subtitle: { prefs, update },
  hidden,
}: {
  playback: Playback
  cues: readonly Cue[]
  canvas: StageCanvas
  subtitle: SubtitleStyle
  /** Faded out but still in place. */
  hidden: boolean
}) {
  const text = usePlaybackState(playback, state => cues[activeCoveringCueIndex(cues, state.time)]?.text ?? '')
  const ref = useRef<HTMLDivElement>(null)
  /** Distance from the pointer to the centre of the caption while dragging. */
  const grip = useRef<{ dx: number; dy: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [caption, setCaption] = useState({ width: 0, height: 0 })
  const shown = prefs.visible && text !== ''
  const bounds = subtitleBounds(canvas.width, canvas.height, canvas.aspect)

  useLayoutEffect(() => {
    const element = ref.current
    if (element === null) {
      grip.current = null
      setDragging(false)
      return
    }
    const measure = (): void => {
      const { width, height } = element.getBoundingClientRect()
      setCaption({ width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text, prefs.visible, prefs.size, prefs.backdrop, bounds.width, bounds.height])

  const clampX = (x: number): number => constrainCenter(x, bounds.left, bounds.width, caption.width)
  const clampY = (y: number): number => constrainCenter(y, bounds.top, bounds.height, caption.height)
  const left = clampX(prefs.x * canvas.width)
  const top = clampY(prefs.y * canvas.height)

  const move = (x: number, y: number): void => {
    if (canvas.width && canvas.height) update({ x: clampX(x) / canvas.width, y: clampY(y) / canvas.height })
  }
  const startDrag = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    grip.current = { dx: event.clientX - left, dy: event.clientY - top }
    setDragging(true)
  }
  const drag = (event: PointerEvent<HTMLDivElement>): void => {
    if (grip.current !== null) move(event.clientX - grip.current.dx, event.clientY - grip.current.dy)
  }
  const endDrag = (): void => {
    grip.current = null
    setDragging(false)
  }
  const moveByKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 10 : 2
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
    if (dx === 0 && dy === 0) return
    event.preventDefault()
    event.stopPropagation()
    move(left + dx, top + dy)
  }

  return (
    <>
      {dragging && <div className={styles['bounds']} style={bounds} aria-hidden />}
      {shown && (
        <div
          ref={ref}
          tabIndex={0}
          className={styles['subtitleOverlay']}
          data-testid="subtitle-overlay"
          data-backdrop={prefs.backdrop ?? 'glass'}
          data-color={prefs.color ?? 'white'}
          data-hidden={hidden || undefined}
          style={{
            left,
            top,
            maxWidth: Math.min(bounds.width, canvas.width > 0 ? canvas.width * 0.88 : bounds.width),
            ['--subtitle-size' as string]: `${prefs.size}px`,
            ['--subtitle-opacity' as string]: String((prefs.opacity ?? 100) / 100),
          }}
          onLostPointerCapture={endDrag}
          onKeyDown={moveByKey}
          onPointerDown={startDrag}
          onPointerMove={drag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          title={t('player.subtitleDrag')}
        >
          <span className={styles['subtitleText']}>{text}</span>
        </div>
      )}
    </>
  )
}
