import { memo } from 'react'
import { t, useLocale } from '../i18n/index.ts'
import { SUBTITLE_SIZE } from '../state/subtitlePrefs.ts'
import { Button } from '../ui/Button.tsx'
import { OptionRow } from './OptionRow.tsx'
import { PlayerPopover } from './PlayerPopover.tsx'
import type { Popovers } from './usePopovers.ts'
import type { SubtitleStyle } from './useSubtitleStyle.ts'
import styles from './PlayerPopover.module.css'

export const SubtitlePopover = memo(function SubtitlePopover({ popovers, subtitle }: { popovers: Popovers; subtitle: SubtitleStyle }) {
  useLocale()
  return (
    <PlayerPopover popovers={popovers} id="cc" width={256} align="end" testId="subtitle-bar" ariaLabel={t('player.ccTitle')}>
      <SubtitleMenu subtitle={subtitle} />
    </PlayerPopover>
  )
})

function SubtitleMenu({ subtitle: { prefs, update, reset } }: { subtitle: SubtitleStyle }) {
  return (
    <>
      <label className={styles['ccToggle']}>
        <input
          type="checkbox"
          checked={prefs.visible}
          aria-label={t('player.subtitleShow')}
          onChange={event => update({ visible: event.target.checked })}
        />
        <span>{t('player.subtitleShow')}</span>
      </label>
      <OptionRow
        label={t('player2.ccBackdrop')}
        ariaLabel={t('player2.ccBackdropAria')}
        options={[
          ['none', t('player2.ccBackdropNone')],
          ['glass', t('player2.ccBackdropGlass')],
          ['solid', t('player2.ccBackdropSolid')],
          ['outline', t('player2.ccBackdropOutline')],
        ]}
        isActive={backdrop => (prefs.backdrop ?? 'glass') === backdrop}
        onChoose={backdrop => update({ backdrop })}
      />
      <OptionRow
        label={t('player2.ccColor')}
        ariaLabel={t('player2.ccColorAria')}
        options={[
          ['white', t('player2.ccColorWhite')],
          ['warm', t('player2.ccColorWarm')],
          ['muted', t('player2.ccColorMuted')],
        ]}
        isActive={color => (prefs.color ?? 'white') === color}
        onChoose={color => update({ color })}
      />
      <OptionRow
        label={t('player2.ccOpacity')}
        ariaLabel={t('player2.ccOpacityAria')}
        options={[[40, '40%'], [70, '70%'], [100, '100%']]}
        isActive={opacity => (prefs.opacity ?? 100) === opacity}
        onChoose={opacity => update({ opacity })}
      />
      <OptionRow
        label={t('player2.ccPosition')}
        ariaLabel={t('player2.ccPositionAria')}
        options={[
          [0.9, t('player2.ccPosBottom')],
          [0.72, t('player2.ccPosMid')],
          [0.14, t('player2.ccPosTop')],
        ]}
        isActive={y => Math.abs(prefs.y - y) < 0.08}
        onChoose={y => update({ y, x: 0.5 })}
      />
      <div className={styles['ccRow']} role="group" aria-label={t('player.subtitleSize')}>
        <span>{t('player.subtitleSize')}</span>
        <span className={styles['subtitleSize']}>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('player.subtitleSmaller')}
            disabled={prefs.size <= SUBTITLE_SIZE.min}
            onClick={() => update({ size: prefs.size - SUBTITLE_SIZE.step })}
          >
            A-
          </Button>
          <span className={styles['subtitleSizeValue']} data-testid="subtitle-size">{prefs.size}</span>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('player.subtitleLarger')}
            disabled={prefs.size >= SUBTITLE_SIZE.max}
            onClick={() => update({ size: prefs.size + SUBTITLE_SIZE.step })}
          >
            A+
          </Button>
        </span>
      </div>
      <div className={styles['ccActions']}>
        <Button size="sm" variant="ghost" onClick={reset}>
          {t('player2.ccReset')}
        </Button>
      </div>
    </>
  )
}
