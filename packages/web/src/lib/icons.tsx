import type { FileKind } from './files.ts'
import { Icon, fileKindIcon } from '../ui/Icon.tsx'
import type { IconSize } from '../ui/Icon.tsx'

function toIconSize(px: number): IconSize {
  if (px <= 13) return 'xs'
  if (px <= 15) return 'sm'
  if (px <= 18) return 'md'
  return 'lg'
}

interface FileIconProps {
  kind: FileKind | 'settings'
  size?: number
}

/** Canonical file/tab icon routed through the Design System v2 Icon registry. */
export function FileIcon({ kind, size = 16 }: FileIconProps) {
  return <Icon name={fileKindIcon(kind)} size={toIconSize(size)} />
}

export function FolderIcon({ open, size = 16 }: { open: boolean; size?: number }) {
  return <Icon name={open ? 'folder-open' : 'files'} size={toIconSize(size)} />
}

export function SymlinkIcon({ size = 16 }: { size?: number }) {
  return <Icon name="link" size={toIconSize(size)} />
}
