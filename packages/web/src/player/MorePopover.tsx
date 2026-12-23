import { formatTimestamp } from '@folio/shared'
import { memo } from 'react'
import type { ReactNode } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import type { MaterialRow } from '../state/materials.ts'
import { OptionRow } from './OptionRow.tsx'
import type { Playback } from './playback.ts'
import { PlayerPopover } from './PlayerPopover.tsx'
import { downloadText, toMarkdownTranscript, toSrt } from './subtitleExport.ts'
import { usePlaybackState } from './usePlayback.ts'
import type { PlayerLayout } from './usePlayerLayout.ts'
import type { Popovers } from './usePopovers.ts'
import { useSiblingVideos } from './useSiblingVideos.ts'
import type { TranscriptEditing } from './useTranscriptEditing.ts'
import type { TranscriptSource } from './useTranscriptSource.ts'
import { SEEK_STEPS, stripMediaExt } from './videoHelpers.ts'
import type { SeekStep } from './videoHelpers.ts'
import shared from './playerShared.module.css'
import styles from './PlayerPopover.module.css'

export interface MorePopoverProps {
  readonly playback: Playback
  readonly popovers: Popovers
  readonly layout: Pick<PlayerLayout, 'fullscreen' | 'toggleFullscreen'>
  readonly path: string
  readonly material: MaterialRow
  readonly registered: boolean
  readonly source: TranscriptSource
  readonly editing: TranscriptEditing
  readonly seekStep: SeekStep
  readonly onSeekStep: (step: SeekStep) => void
  readonly onOpenPicker: () => void
  readonly onOpenPreprocess: () => void
  readonly onToggleBatch: () => void
}

export const MorePopover = memo(function MorePopover(props: MorePopoverProps) {
  const { playback, popovers, layout, path, material, registered, source, editing, seekStep, onSeekStep, onOpenPicker, onOpenPreprocess, onToggleBatch } = props
  const { openFile } = useApp()
  const { prev, next } = useSiblingVideos(path)
  const loopA = usePlaybackState(playback, state => state.loopA)
  const loopB = usePlaybackState(playback, state => state.loopB)
  const { list, revision, corrected } = source
  const name = stripMediaExt(basename(path))

  /** Closes the menu, then runs the command. */
  const command = (run: () => void) => (): void => {
    popovers.close()
    run()
  }

  return (
    <PlayerPopover popovers={popovers} id="more" width={236} align="end" ariaLabel={t('player.more')}>
      <OptionRow
        label={t('player2.seekStep')}
        style={{ padding: '4px 6px' }}
        options={SEEK_STEPS.map(step => [step, `${step}s`] as const)}
        isActive={step => seekStep === step}
        onChoose={onSeekStep}
      />
      <Divider />
      <MenuItem hint="F" onClick={command(layout.toggleFullscreen)}>
        {layout.fullscreen ? t('player2.exitFullscreen') : t('player2.enterFullscreen')}
      </MenuItem>
      <MenuItem
        hint={loopA !== null && loopB !== null ? `${formatTimestamp(loopA)}–${formatTimestamp(loopB)}` : undefined}
        onClick={() => popovers.show('ab')}
      >
        {t('player2.abLoopTitle')}
      </MenuItem>
      {(prev !== null || next !== null) && <Divider />}
      {prev !== null && (
        <MenuItem testId="player-prev-video" onClick={command(() => openFile(prev))}>
          {t('player2.prevEpisode', { name: basename(prev) })}
        </MenuItem>
      )}
      {next !== null && (
        <MenuItem testId="player-next-video" onClick={command(() => openFile(next))}>
          {t('player2.nextEpisode', { name: basename(next) })}
        </MenuItem>
      )}
      <Divider />
      <MenuItem onClick={command(onOpenPicker)}>{t('player2.noteBindingsMenu')}</MenuItem>
      {list.length > 0 && (
        <>
          <MenuItem onClick={command(() => downloadText(`${name}.srt`, toSrt(list), 'text/plain;charset=utf-8'))}>
            {t('player2.exportSrt')}
          </MenuItem>
          <MenuItem
            onClick={command(() =>
              downloadText(t('player2.exportMdFilename', { name }), toMarkdownTranscript(list, material.title, material.id), 'text/markdown;charset=utf-8'))}
          >
            {t('player2.exportMd')}
          </MenuItem>
        </>
      )}
      {registered && <MenuItem onClick={command(onOpenPreprocess)}>{t('player.preprocess')}…</MenuItem>}
      {revision !== undefined && list.length > 0 && (
        <>
          <Divider />
          <MenuItem disabled={editing.busy} onClick={command(onToggleBatch)}>
            {editing.batch.active ? t('player.batchExit') : t('player.batchEnter')}
          </MenuItem>
          <MenuItem danger disabled={editing.busy || corrected === undefined} onClick={command(editing.batch.restoreOriginal)}>
            {t('player.restore')}
          </MenuItem>
        </>
      )}
    </PlayerPopover>
  )
})

const Divider = () => <div className={shared['popDivider']} />

function MenuItem({
  children,
  hint,
  danger,
  disabled,
  testId,
  onClick,
}: {
  children: ReactNode
  /** Right-aligned note, such as a key. */
  hint?: string | undefined
  danger?: boolean
  disabled?: boolean
  testId?: string
  onClick: () => void
}) {
  return (
    <button type="button" className={styles['menuItem']} data-danger={danger} data-testid={testId} disabled={disabled} onClick={onClick}>
      <span className={styles['menuLabel']}>{children}</span>
      {hint !== undefined && <span className={styles['menuKbd']}>{hint}</span>}
    </button>
  )
}
