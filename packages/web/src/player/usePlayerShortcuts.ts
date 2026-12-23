import { useEffect, useState } from 'react'
import type { RefObject } from 'react'
import type { Playback } from './playback.ts'
import { shortcutAllowed, shortcutFor } from './shortcuts.ts'
import type { PlayerShortcut } from './shortcuts.ts'
import { useEvent } from './useEvent.ts'
import { SEEK_STEP_STORAGE_KEY, readSeekStep, stepRate, writeSetting } from './videoHelpers.ts'
import type { SeekStep } from './videoHelpers.ts'

export interface ShortcutCommands {
  insertTime(seconds: number): void
  toggleSubtitle(): void
  toggleFullscreen(): void
  toggleBookmark(): void
  /** Absent when there is no transcript to search; the browser's own find then opens. */
  openSearch: (() => void) | undefined
}

/** Seconds moved by J and L, chosen in the menu. */
export function useSeekStep(): readonly [SeekStep, (step: SeekStep) => void] {
  const [step, setStep] = useState(() => readSeekStep())
  const choose = useEvent((next: SeekStep): void => {
    setStep(next)
    writeSetting(SEEK_STEP_STORAGE_KEY, String(next))
  })
  return [step, choose]
}

/** Keyboard control of the player while its tab is the active one. */
export function usePlayerShortcuts({
  active,
  rootRef,
  playback,
  seekStep,
  commands,
}: {
  active: boolean
  rootRef: RefObject<HTMLElement | null>
  playback: Playback
  seekStep: SeekStep
  commands: ShortcutCommands
}): void {
  const run = (shortcut: PlayerShortcut, video: HTMLVideoElement): void => {
    switch (shortcut.type) {
      case 'insertTime': return commands.insertTime(playback.currentTime())
      case 'togglePlay': return playback.togglePlay()
      case 'seekBy': return playback.seekBy(shortcut.seconds)
      case 'step': return playback.seekBy(shortcut.direction * seekStep)
      case 'changeRate': return playback.applyPrefs({ rate: stepRate(playback.store.getState().rate, shortcut.direction) })
      case 'changeVolume': {
        const volume = Math.round((video.volume + shortcut.by) * 100) / 100
        return playback.applyPrefs({ volume: Math.max(0, Math.min(1, volume)), muted: false })
      }
      case 'toggleMute': return playback.applyPrefs({ muted: !video.muted })
      case 'toggleSubtitle': return commands.toggleSubtitle()
      case 'toggleFullscreen': return commands.toggleFullscreen()
      case 'toggleBookmark': return commands.toggleBookmark()
      case 'openSearch': return commands.openSearch?.()
    }
  }

  const onKeyDown = useEvent((event: KeyboardEvent): void => {
    const video = playback.videoRef.current
    const shortcut = shortcutFor(event)
    if (video === null || shortcut === undefined || !shortcutAllowed(shortcut, event.target, rootRef.current)) return
    if (shortcut.type === 'openSearch' && commands.openSearch === undefined) return
    event.preventDefault()
    if (shortcut.type === 'insertTime') event.stopPropagation()
    run(shortcut, video)
  })

  useEffect(() => {
    if (!active) return
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [active, onKeyDown])
}
