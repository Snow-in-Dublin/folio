import { Icon } from '../ui/Icon.tsx'
import type { IconName } from '../ui/Icon.tsx'
import { useState } from 'react'
import type { ToolItem } from './reducer.ts'
import type { ToolContent, ToolKind, ToolStatus } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import type { MessageKey } from '../i18n/index.ts'
import { buildUnifiedDiff } from '../lib/diff.ts'
import { cx } from '../ui/cx.ts'
import styles from './ToolCards.module.css'

const KIND_ICONS: Record<ToolKind, IconName> = {
  read: 'file-note',
  edit: 'edit',
  delete: 'trash',
  move: 'move',
  search: 'search',
  execute: 'terminal',
  think: 'ai',
  fetch: 'globe',
  switch_mode: 'tool',
  other: 'tool',
}

const STATUS_KEYS: Record<ToolStatus, MessageKey> = {
  pending: 'tool.status.pending',
  in_progress: 'tool.status.in_progress',
  completed: 'tool.status.completed',
  failed: 'tool.status.failed',
}

function StatusIcon({ status }: { status: ToolStatus }) {
  const label = t(STATUS_KEYS[status])
  if (status === 'completed') return <Icon name="check" size="xs" className={styles['ok']} role="img" aria-label={label} />
  if (status === 'failed') return <Icon name="error" size="xs" className={styles['bad']} role="img" aria-label={label} />
  return <Icon name="loader" size="xs" className={cx('wb-spin', styles['busy'])} role="img" aria-label={label} />
}

/** `mcp__folio__folio_reader_state` resolves to the Folio tool `folio_reader_state`. Names with fewer than three segments are left alone. */
export function displayToolName(name: string): string {
  const parts = name.split('__')
  if (!name.startsWith('mcp__') || parts.length < 3 || parts[2] === '') return name
  return parts.slice(2).join('__')
}

/** Backends often send tool titles as `<raw name> <target>`; show the short tool name. */
export function displayToolTitle(title: string): string {
  const space = title.indexOf(' ')
  const head = space < 0 ? title : title.slice(0, space)
  const short = displayToolName(head)
  if (short === head) return title
  return `${short}${space < 0 ? '' : title.slice(space)}`
}

const TOOL_VERBS: Record<string, MessageKey> = {
  glob: 'tool.verb.glob',
  read: 'tool.verb.read',
  grep: 'tool.verb.grep',
  folio_material_search: 'tool.verb.materialSearch',
  folio_material_read: 'tool.verb.materialRead',
  folio_material_list: 'tool.verb.materialList',
  folio_reader_state: 'tool.verb.readerState',
  folio_capture_frame: 'tool.verb.captureFrame',
  write: 'tool.verb.write',
  edit: 'tool.verb.write',
}

/** Chinese one-liner for a known tool. Unknown names stay as sent. */
export function toolVerb(name: string): string | undefined {
  const key = TOOL_VERBS[displayToolName(name)]
  return key === undefined ? undefined : t(key)
}

/** `/tmp/ws/笔记/a.md` becomes `笔记/a.md` when it sits under the workspace root. */
export function workspaceRelative(value: string, workspaceRoot: string | undefined): string {
  const normalized = value.replace(/\\/g, '/')
  const root = workspaceRoot?.replace(/\\/g, '/').replace(/\/$/, '')
  if (root === undefined || root === '') return normalized
  if (normalized === root) return '.'
  if (normalized.startsWith(`${root}/`)) return normalized.slice(root.length + 1)
  return normalized
}

function shorten(value: string, workspaceRoot: string | undefined): string {
  if (!value.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(value)) return value
  const relative = workspaceRelative(value, workspaceRoot)
  // Still absolute: the file name is the useful summary; the full path stays in the detail.
  return relative.startsWith('/') || /^[A-Za-z]:[\\/]/.test(relative) ? basename(relative) : relative
}

/** One line of what the tool was asked: a search query, a workspace-relative path, a command. */
export function inputSummary(input: unknown, workspaceRoot?: string): string {
  if (typeof input === 'string') return shorten(input, workspaceRoot)
  if (typeof input !== 'object' || input === null) return ''
  const record = input as Record<string, unknown>
  for (const key of ['query', 'pattern', 'command', 'url']) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return shorten(value, workspaceRoot)
  }
  for (const key of ['file_path', 'path', 'glob']) {
    const value = record[key]
    if (typeof value === 'string' && value !== '') return shorten(value, workspaceRoot)
  }
  return ''
}

function contentText(content: readonly ToolContent[]): string {
  return content
    .map(item => {
      if (item.type === 'content' && item.content.type === 'text') return item.content.text
      return ''
    })
    .filter(text => text !== '')
    .join('\n')
}

function ToolRow({ tool, workspaceRoot }: { tool: ToolItem; workspaceRoot: string | undefined }) {
  const [open, setOpen] = useState(false)
  const kindIcon = KIND_ICONS[tool.kind ?? 'other']
  const summary = inputSummary(tool.rawInput, workspaceRoot)
  const text = contentText(tool.content)
  const diffs = tool.content.filter((c): c is Extract<ToolContent, { type: 'diff' }> => c.type === 'diff')
  const rawTitle = tool.title === '' ? t('tool.untitled') : displayToolTitle(tool.title)
  const verb = toolVerb(rawTitle.split(' ')[0] ?? '')
  const title = verb ?? rawTitle
  const detailText = verb === undefined ? text : [rawTitle, text].filter(part => part !== '').join('\n')
  const hasDetail = detailText !== '' || diffs.length > 0
  return (
    <li className={styles['row']} data-status={tool.status}>
      <button
        type="button"
        className={styles['head']}
        aria-expanded={hasDetail ? open : undefined}
        aria-disabled={hasDetail ? undefined : 'true'}
        onClick={() => hasDetail && setOpen(value => !value)}
      >
        <StatusIcon status={tool.status} />
        <Icon name={kindIcon} size="xs" className={styles['kind']} />
        <span className={styles['title']}>{title}</span>
        {summary !== '' && <span className={styles['summary']}>{summary}</span>}
        {hasDetail && (open ? <Icon name="chevron-down" size="xs" /> : <Icon name="chevron-right" size="xs" />)}
      </button>
      {open && hasDetail && (
        <div className={styles['detail']}>
          {diffs.map((diff, index) => {
            const stats = buildUnifiedDiff(diff.oldText, diff.newText)
            return (
              <p key={index} className={styles['diffLine']}>
                {basename(diff.path)} <span className={styles['plus']}>+{stats.added}</span> <span className={styles['minus']}>-{stats.removed}</span>
              </p>
            )
          })}
          {detailText !== '' && <pre className={styles['output']}>{detailText}</pre>}
        </div>
      )}
    </li>
  )
}

/** Consecutive tool calls in one clean inset list (shown inside the collapsed `过程` drawer). */
export function ToolGroup({ tools, workspaceRoot }: { tools: ToolItem[]; workspaceRoot?: string }) {
  return (
    <ul className={styles['group']} aria-label={t('tool.groupLabel')}>
      {tools.map(tool => (
        <ToolRow key={tool.key} tool={tool} workspaceRoot={workspaceRoot} />
      ))}
    </ul>
  )
}
