import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { formatKeys, IS_MAC } from '../lib/keys.ts'

export type CommandCategory = '文件' | '视图' | '编辑' | '播放' | '笔记' | 'AI' | '插件' | '系统' | (string & {})

export interface CommandItem {
  readonly id: string
  readonly title: string
  readonly category: CommandCategory
  readonly description?: string
  readonly shortcut?: string
  readonly keywords?: readonly string[]
  readonly enabled?: () => boolean
  readonly disabledReason?: string
  readonly run: () => void | Promise<void>
}

export interface ShortcutEntry {
  readonly id: string
  readonly label: string
  readonly keys: string
  readonly scope: '全局' | '编辑器' | '播放器' | '开始页' | '资源管理器' | (string & {})
}

interface BuiltinShortcutSpec {
  readonly id: string
  readonly labelKey: MessageKey
  readonly keys: string | MessageKey
  readonly keysIsI18n?: true
  /** Where macOS uses another combination, not just other modifier symbols. */
  readonly macKeys?: string
  readonly scopeKey: MessageKey
}

const BUILTIN_SHORTCUT_SPECS: readonly BuiltinShortcutSpec[] = [
  { id: 'cmd.palette', labelKey: 'cmd2.shortcut.cmd.palette', keys: 'Ctrl+Shift+P', scopeKey: 'cmd2.scope.global' },
  { id: 'cmd.quickOpen', labelKey: 'cmd2.shortcut.cmd.quickOpen', keys: 'Ctrl+P', scopeKey: 'cmd2.scope.global' },
  { id: 'file.save', labelKey: 'cmd2.shortcut.file.save', keys: 'Ctrl+S', scopeKey: 'cmd2.scope.global' },
  { id: 'search.open', labelKey: 'cmd2.shortcut.search.open', keys: 'Ctrl+Shift+F', scopeKey: 'cmd2.scope.global' },
  { id: 'view.side', labelKey: 'cmd2.shortcut.view.side', keys: 'Ctrl+\\ / Ctrl+Shift+B', scopeKey: 'cmd2.scope.global' },
  { id: 'view.agent', labelKey: 'cmd2.shortcut.view.agent', keys: 'Ctrl+Alt+B', scopeKey: 'cmd2.scope.global' },
  { id: 'nav.history', labelKey: 'cmd2.shortcut.nav.history', keys: 'Alt+← / Alt+→', scopeKey: 'cmd2.scope.global' },
  { id: 'editor.bold', labelKey: 'cmd2.shortcut.editor.bold', keys: 'Ctrl+B', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.italic', labelKey: 'cmd2.shortcut.editor.italic', keys: 'Ctrl+I', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.link', labelKey: 'cmd2.shortcut.editor.link', keys: 'Ctrl+K', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.slash', labelKey: 'cmd2.shortcut.editor.slash', keys: '/', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.find', labelKey: 'cmd2.shortcut.editor.find', keys: 'Ctrl+F', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.anchor', labelKey: 'cmd2.shortcut.editor.anchor', keys: 'Ctrl+Enter', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.mark', labelKey: 'cmd2.shortcut.editor.mark', keys: 'Alt+H', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.undo', labelKey: 'cmd2.shortcut.editor.undo', keys: 'Ctrl+Z', scopeKey: 'cmd2.scope.editor' },
  { id: 'editor.redo', labelKey: 'cmd2.shortcut.editor.redo', keys: 'Ctrl+Y', macKeys: 'Ctrl+Shift+Z', scopeKey: 'cmd2.scope.editor' },
  { id: 'video.play', labelKey: 'cmd2.shortcut.video.play', keys: 'Space / K', scopeKey: 'cmd2.scope.player' },
  { id: 'video.seek', labelKey: 'cmd2.shortcut.video.seek', keys: 'cmd2.keys.videoSeek', keysIsI18n: true, scopeKey: 'cmd2.scope.player' },
  { id: 'video.mute', labelKey: 'cmd2.shortcut.video.mute', keys: 'M', scopeKey: 'cmd2.scope.player' },
  { id: 'video.fullscreen', labelKey: 'cmd2.shortcut.video.fullscreen', keys: 'cmd2.keys.videoFullscreen', keysIsI18n: true, scopeKey: 'cmd2.scope.player' },
  { id: 'video.timestamp', labelKey: 'cmd2.shortcut.video.timestamp', keys: 'Alt+T', scopeKey: 'cmd2.scope.player' },
  { id: 'video.subSearch', labelKey: 'cmd2.shortcut.video.subSearch', keys: 'Ctrl+F', scopeKey: 'cmd2.scope.player' },
  { id: 'start.filter', labelKey: 'cmd2.shortcut.start.filter', keys: '/', scopeKey: 'cmd2.scope.start' },
  { id: 'explorer.rename', labelKey: 'cmd2.shortcut.explorer.rename', keys: 'F2', scopeKey: 'cmd2.scope.explorer' },
  { id: 'explorer.delete', labelKey: 'cmd2.shortcut.explorer.delete', keys: 'Delete', scopeKey: 'cmd2.scope.explorer' },
]

export function getBuiltinShortcuts(): ShortcutEntry[] {
  return BUILTIN_SHORTCUT_SPECS.map(spec => ({
    id: spec.id,
    label: t(spec.labelKey),
    keys: spec.keysIsI18n ? t(spec.keys as MessageKey) : formatKeys(IS_MAC ? (spec.macKeys ?? spec.keys) : spec.keys),
    scope: t(spec.scopeKey),
  }))
}

const WORD_BOUNDARY_RE = /[\s/\\._-]/

/**
 * Scored fuzzy matcher:
 * exact > prefix > word boundary > contiguous substring > subsequence.
 * Returns -1 when there is no match.
 */
export function fuzzyScore(query: string, text: string): number {
  const q = query.trim().toLowerCase()
  if (q === '') return 0
  const hay = text.toLowerCase()
  if (hay === q) return 1000
  if (hay.startsWith(q)) return 800 - Math.min(100, hay.length - q.length)

  const substrIdx = hay.indexOf(q)
  if (substrIdx >= 0) {
    const atBoundary = substrIdx === 0 || WORD_BOUNDARY_RE.test(hay[substrIdx - 1] ?? '')
    return (atBoundary ? 600 : 400) - Math.min(150, substrIdx * 2) - Math.min(50, (hay.length - q.length) * 0.25)
  }

  let qi = 0
  let score = 200
  let consecutive = 0
  let lastMatch = -2
  for (let i = 0; i < hay.length && qi < q.length; i += 1) {
    if (hay[i] === q[qi]) {
      if (i === lastMatch + 1) {
        consecutive += 1
        score += 12 + consecutive * 4
      } else {
        consecutive = 0
        if (lastMatch >= 0) score -= Math.min(15, i - lastMatch - 1)
      }
      if (i === 0 || WORD_BOUNDARY_RE.test(hay[i - 1] ?? '')) score += 18
      lastMatch = i
      qi += 1
    }
  }
  return qi === q.length ? Math.max(1, score - Math.min(60, hay.length * 0.2)) : -1
}

const RECENT_KEY = 'folio:recent-commands'

export function readRecentCommands(): string[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(RECENT_KEY) ?? '[]') as unknown
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string').slice(0, 8) : []
  } catch {
    return []
  }
}

export function recordRecentCommand(id: string): void {
  try {
    const next = [id, ...readRecentCommands().filter(x => x !== id)].slice(0, 8)
    window.localStorage.setItem(RECENT_KEY, JSON.stringify(next))
  } catch {
    // ignore storage errors
  }
}
