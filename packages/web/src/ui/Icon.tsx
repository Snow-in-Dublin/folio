import type { LucideIcon } from 'lucide-react'
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bold,
  BookMarked,
  BookOpen,
  CalendarClock,
  Camera,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsDownUp,
  CircleAlert,
  Code,
  Columns2,
  Copy,
  Download,
  Ellipsis,
  ExternalLink,
  Eye,
  EyeOff,
  File,
  FilePlus,
  FileQuestion,
  FileText,
  FileWarning,
  Folder,
  FolderOpen,
  FolderPlus,
  Globe,
  Hash,
  Heading2,
  HelpCircle,
  Highlighter,
  History,
  Home,
  Image as ImageIcon,
  Info,
  Italic,
  Lightbulb,
  Link2,
  List,
  ListChecks,
  ListTree,
  LoaderCircle,
  MapPin,
  Maximize2,
  MessageSquare,
  MessageSquarePlus,
  Minimize2,
  Moon,
  Move,
  MoveHorizontal,
  PanelLeftClose,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  Puzzle,
  Quote,
  RefreshCw,
  Repeat,
  RotateCcw,
  RotateCw,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  SlidersVertical,
  Sparkles,
  Square,
  Strikethrough,
  Sun,
  Terminal,
  Trash2,
  TriangleAlert,
  Unplug,
  Upload,
  Video,
  Volume2,
  VolumeX,
  Workflow,
  Wrench,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { cx } from './cx.ts'

/**
 * Folio Design System v2 — Canonical Icon Registry
 *
 * Governance:
 * - Every UI icon in Folio MUST render via `<Icon name="..." />`.
 * - Direct imports from `lucide-react` outside this file are blocked by audit tests.
 * - Duplicates (`MoreHorizontal` vs `Ellipsis`, `AlertCircle` vs `CircleAlert`,
 *   `PencilLine`/`SquarePen` vs `Pencil`, `Wand2`/`Bot`/`Brain` vs `Sparkles`) are
 *   collapsed to one canonical glyph per semantic role.
 */
const ICON_MAP = {
  // Navigation & Shell
  home: Home,
  files: Folder,
  'folder-open': FolderOpen,
  'folder-plus': FolderPlus,
  file: File,
  'file-note': FileText,
  'file-plus': FilePlus,
  'file-video': Video,
  'file-book': BookOpen,
  'file-unknown': FileQuestion,
  'file-warn': FileWarning,
  library: BookMarked,
  search: Search,
  settings: Settings,
  sidebar: PanelLeftClose,
  split: Columns2,
  'theme-light': Sun,
  'theme-dark': Moon,
  plugin: Puzzle,

  // Actions & Editing
  plus: Plus,
  close: X,
  more: Ellipsis,
  edit: Pencil,
  trash: Trash2,
  archive: Archive,
  copy: Copy,
  download: Download,
  check: Check,
  refresh: RefreshCw,
  undo: RotateCcw,
  redo: RotateCw,
  pin: Pin,
  'map-pin': MapPin,
  link: Link2,
  external: ExternalLink,
  upload: Upload,
  eye: Eye,
  'eye-off': EyeOff,
  'collapse-all': ChevronsDownUp,
  move: Move,
  width: MoveHorizontal,

  // Directional
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  'chevron-left': ChevronLeft,
  'chevron-right': ChevronRight,
  'arrow-left': ArrowLeft,
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,

  // Status & Security
  'check-circle': CheckCircle2,
  info: Info,
  warn: TriangleAlert,
  error: CircleAlert,
  loader: LoaderCircle,
  'shield-ok': ShieldCheck,
  'shield-warn': ShieldAlert,
  unplug: Unplug,
  help: HelpCircle,
  tip: Lightbulb,

  // AI & Conversation
  ai: Sparkles,
  chat: MessageSquare,
  'chat-new': MessageSquarePlus,
  history: History,
  calendar: CalendarClock,
  tool: Wrench,
  sliders: SlidersVertical,
  terminal: Terminal,
  globe: Globe,

  // Markdown & Reading
  bold: Bold,
  italic: Italic,
  strike: Strikethrough,
  code: Code,
  heading: Heading2,
  hash: Hash,
  list: List,
  checklist: ListChecks,
  outline: ListTree,
  quote: Quote,
  highlight: Highlighter,
  diagram: Workflow,

  // Media Player & Readers
  play: Play,
  pause: Pause,
  stop: Square,
  repeat: Repeat,
  volume: Volume2,
  'volume-mute': VolumeX,
  camera: Camera,
  image: ImageIcon,
  maximize: Maximize2,
  minimize: Minimize2,
  'zoom-in': ZoomIn,
  'zoom-out': ZoomOut,
} as const satisfies Record<string, LucideIcon>

export type IconName = keyof typeof ICON_MAP

export const ICON_NAMES = Object.keys(ICON_MAP) as IconName[]

export type IconSize = 'xs' | 'sm' | 'md' | 'lg'

const SIZE_PX: Record<IconSize, number> = {
  xs: 12,
  sm: 14,
  md: 16,
  lg: 20,
}

export interface IconProps {
  name: IconName
  size?: IconSize
  spin?: boolean
  fill?: 'currentColor' | 'none'
  className?: string
  role?: string
  'aria-label'?: string
  'aria-hidden'?: boolean
}

export function Icon({
  name,
  size = 'sm',
  spin = false,
  fill,
  className,
  role,
  'aria-label': ariaLabel,
  'aria-hidden': ariaHidden = ariaLabel === undefined,
}: IconProps) {
  const Glyph = ICON_MAP[name]
  return (
    <Glyph
      size={SIZE_PX[size]}
      strokeWidth={1.75}
      {...(fill === undefined ? {} : { fill })}
      {...(role === undefined ? {} : { role })}
      {...(ariaLabel === undefined ? {} : { 'aria-label': ariaLabel })}
      aria-hidden={ariaHidden}
      className={cx(spin && 'wb-spin', className)}
    />
  )
}

/** Semantic file-kind → canonical IconName mapping used consistently across Tree, Tabs, Start, Search, and Palette. */
export function fileKindIcon(kind: string): IconName {
  switch (kind) {
    case 'markdown':
    case 'text':
      return 'file-note'
    case 'video':
      return 'file-video'
    case 'pdf':
    case 'epub':
      return 'file-book'
    case 'folder':
      return 'files'
    case 'settings':
      return 'settings'
    default:
      return 'file'
  }
}
