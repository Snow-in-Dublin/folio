import { Icon } from '../ui/Icon.tsx'
import type { Anchor } from '@folio/shared'
import { anchorChipLabel, anchorChipTitle, anchorIcon } from '../lib/anchors.ts'
import styles from './AnchorChip.module.css'

export interface AnchorChipProps {
  anchor: Anchor
  /** The link text as written in the Markdown. */
  label: string
  onOpen(anchor: Anchor, label: string): void
}

/** A `folio://` link as a chip (Figma "AnchorChip"): click to jump to that position. */
export function AnchorChip({ anchor, label, onOpen }: AnchorChipProps) {
  const isPlay = anchorIcon(anchor) === 'play'
  return (
    <button
      type="button"
      className={styles['chip']}
      data-anchor-kind={anchor.kind}
      title={anchorChipTitle(anchor)}
      onClick={() => onOpen(anchor, label)}
    >
      <Icon name={isPlay ? 'play' : 'file-book'} size="xs" fill={isPlay ? 'currentColor' : 'none'} />
      <span>{anchorChipLabel(anchor, label)}</span>
    </button>
  )
}
