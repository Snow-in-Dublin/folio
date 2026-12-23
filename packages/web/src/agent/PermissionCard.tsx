import { Icon } from '../ui/Icon.tsx'
import { useMemo, useState } from 'react'
import type { PermissionItem } from './reducer.ts'
import type { PermissionOption } from '../gateway/types.ts'
import { t, useLocale } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import { cx } from '../ui/cx.ts'
import { UnifiedDiffView } from './DiffView.tsx'
import { fileDiffs } from './fileDiffs.ts'
import type { FileDiff } from './fileDiffs.ts'
import { displayToolName, displayToolTitle } from './ToolCards.tsx'
import styles from './PermissionCard.module.css'

const COLLAPSED_LINES = 8
const RAW_INPUT_PREVIEW_LIMIT = 300

/** Formats rawInput into a bounded, safe read-only preview string. */
export function formatPermissionInput(rawInput: unknown, maxChars = RAW_INPUT_PREVIEW_LIMIT): string {
  if (rawInput === undefined || rawInput === null) return ''
  let text: string
  if (typeof rawInput === 'string') {
    text = rawInput.trim()
  } else {
    try {
      text = JSON.stringify(rawInput, null, 2)
    } catch {
      text = String(rawInput)
    }
    if (text === '{}' || text === '[]') return ''
  }
  if (text === '') return ''
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}

function normalizeTarget(rawPath: string, root: string | undefined): string {
  const path = rawPath.replaceAll('\\', '/')
  return root && path.startsWith(root + '/') ? path.slice(root.length + 1) : path
}

function metaString(meta: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (meta === undefined) return undefined
  for (const key of keys) {
    const value = meta[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return undefined
}

function toolLabelOf(item: Pick<PermissionItem, 'toolName' | 'meta'>): string | null {
  const server = metaString(item.meta, ['mcpServer', 'serverName', 'server'])
  const rawName = item.toolName?.trim() || metaString(item.meta, ['toolName', 'tool'])
  if (rawName !== undefined) {
    if (rawName.startsWith('mcp__')) {
      const parts = rawName.split('__')
      if (parts.length >= 3 && parts[1] !== '' && parts[2] !== '') {
        return `${parts[1]} / ${parts.slice(2).join('__')}`
      }
    }
    const short = displayToolName(rawName)
    return server !== undefined ? `${server} / ${short}` : short
  }
  return server ?? null
}

const KIND_ORDER: Record<PermissionOption['kind'], number> = { allow_once: 0, reject_once: 1, allow_always: 2, reject_always: 3 }

function optionLabel(option: PermissionOption, duplicateKind: boolean): string {
  if (duplicateKind && option.name.trim() !== '') return option.name
  switch (option.kind) {
    case 'allow_once':
      return t('permission.allow')
    case 'allow_always':
      return t('permission.allowAlways')
    case 'reject_once':
      return t('permission.reject')
    case 'reject_always':
      return t('permission.rejectAlways')
    default:
      return option.name
  }
}

/** Headline of the card: "修改 笔记.md", "新建 …", or the tool's own title. */
export function permissionTitle(
  item: Pick<PermissionItem, 'title' | 'kind' | 'content'>,
  target?: string,
  firstDiff?: FileDiff | null,
): string {
  const diff = firstDiff === undefined ? fileDiffs(item.content)[0] : (firstDiff ?? undefined)
  if (diff !== undefined) {
    const file = target ?? basename(diff.path.replaceAll('\\', '/'))
    return t(`permission.${item.kind === 'delete' ? 'delete' : diff.operation}`, { file })
  }
  return item.title === '' ? t('permission.untitled') : t('permission.generic', { title: displayToolTitle(item.title) })
}

function resolution(item: PermissionItem): { text: string; tone: 'ok' | 'bad' | 'muted' } {
  if (item.outcome === 'selected') {
    const option = item.options.find(o => o.optionId === item.optionId)
    const allowed = option?.kind === 'allow_once' || option?.kind === 'allow_always'
    return allowed ? { text: t('permission.accepted'), tone: 'ok' } : { text: t('permission.rejected'), tone: 'bad' }
  }
  return { text: t('permission.cancelled'), tone: 'muted' }
}

export interface PermissionCardProps {
  item: PermissionItem
  workspacePath?: string | null
  onAnswer(requestId: string, optionId: string): void
}

export function PermissionCard({ item, onAnswer, workspacePath }: PermissionCardProps) {
  useLocale()
  const [expanded, setExpanded] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const diffs = useMemo(() => fileDiffs(item.content), [item.content])
  const root = workspacePath?.replaceAll('\\', '/').replace(/\/$/, '')
  const targets = diffs.map(diff => normalizeTarget(diff.path, root))
  const locations = (item.locations ?? [])
    .map(loc => {
      const rel = normalizeTarget(loc.path, root)
      const hasLine = loc.line != null
      return {
        full: hasLine ? `${loc.path}:${loc.line}` : loc.path,
        display: hasLine ? `${rel}:${loc.line}` : rel,
        rel,
        hasLine,
      }
    })
    .filter(loc => loc.hasLine || !targets.includes(loc.rel))
  const toolLabel = toolLabelOf(item)
  const inputPreview = diffs.length === 0 ? formatPermissionInput(item.rawInput) : ''
  const hasDetails = toolLabel !== null || locations.length > 0 || inputPreview !== ''
  const attached = item.attachedFile?.replaceAll('\\', '/')
  const pending = item.state === 'pending'
  const answering = item.state === 'answering'
  const title = permissionTitle(item, targets[0], diffs[0] ?? null)
  const result = item.state === 'resolved' ? resolution(item) : null
  const options = [...item.options].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind])
  const kindCounts = new Map<PermissionOption['kind'], number>()
  for (const o of options) kindCounts.set(o.kind, (kindCounts.get(o.kind) ?? 0) + 1)

  const primaryOpts = options.filter(o => o.kind === 'allow_once' || o.kind === 'reject_once')
  const secondaryOpts = options.filter(o => o.kind === 'allow_always' || o.kind === 'reject_always')
  const shownPrimary = primaryOpts.length > 0 ? primaryOpts : options
  const shownSecondary = primaryOpts.length > 0 ? secondaryOpts : []

  // Resolved cards collapse into a calm single-line summary pill unless expanded
  if (result !== null && !expanded) {
    return (
      <div className={styles['resolvedPill']} role="group" aria-label={title} data-state={item.state}>
        <span className={styles['resolvedLeft']}>
          <span className={styles['resolvedDot']} data-tone={result.tone} aria-hidden />
          <span className={styles['resolvedTitle']}>
            {result.text} · <b>{title}</b>
          </span>
        </span>
        {(diffs.length > 0 || hasDetails) && (
          <button type="button" className={styles['link']} aria-expanded={false} onClick={() => setExpanded(true)}>
            {t('agent2.perm.expand')}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className={styles['card']} role="group" aria-label={title} data-state={item.state}>
      <div className={styles['head']}>
        <Icon name="file-note" size="xs" className={styles['icon']} />
        <span className={styles['title']} title={diffs[0]?.path ?? locations[0]?.full}>{title}</span>
        {result === null ? (
          <span className={styles['status']}>{answering ? t('permission.answering') : t('permission.pending')}</span>
        ) : (
          <span className={cx(styles['status'], styles[result.tone])}>{result.text}</span>
        )}
      </div>
      {hasDetails && (
        <div className={styles['metaBox']} data-testid="permission-details">
          {toolLabel !== null && (
            <div className={styles['metaRow']}>
              <span className={styles['metaKey']}>{t('agent2.perm.tool')}</span>
              <code className={styles['metaCode']}>{toolLabel}</code>
            </div>
          )}
          {locations.length > 0 && (
            <div className={styles['metaRow']}>
              <span className={styles['metaKey']}>{t('agent2.perm.target')}</span>
              <code className={styles['metaCode']} title={locations[0]?.full}>
                {locations.map(l => l.display).join(', ')}
              </code>
            </div>
          )}
          {inputPreview !== '' && <pre className={styles['metaPre']}>{inputPreview}</pre>}
        </div>
      )}
      {diffs.map((diff, index) => (
        <div key={index} className={styles['target']}>
          {diffs.length > 1 && <code title={diff.path}>{targets[index]}</code>}
          {diff.oldPath !== undefined && <span>{t('permission.movedFrom', { file: normalizeTarget(diff.oldPath, root) })}</span>}
          {attached && targets[index] !== attached && (
            <span className={styles['mismatch']}>{t('permission.differentFile', { file: attached })}</span>
          )}
          <UnifiedDiffView
            path={diff.path}
            diff={diff.diff}
            {...(diff.lineEndingsOnly === true ? { lineEndingsOnly: true } : {})}
            {...(expanded ? {} : { maxLines: COLLAPSED_LINES })}
          />
        </div>
      ))}
      {(pending || answering) ? (
        <>
          <div className={styles['actions']}>
            {shownPrimary.map(option => {
              const allow = option.kind === 'allow_once'
              return (
                <button
                  key={option.optionId}
                  type="button"
                  className={cx(styles['button'], allow && styles['primary'])}
                  disabled={answering}
                  onClick={() => onAnswer(item.requestId, option.optionId)}
                >
                  {allow && <Icon name="check" size="xs" />}
                  {optionLabel(option, (kindCounts.get(option.kind) ?? 0) > 1)}
                </button>
              )
            })}
            {shownSecondary.length > 0 && (
              <button
                type="button"
                className={styles['moreBtn']}
                aria-label={t('agent2.perm.moreOptionsAria')}
                aria-expanded={moreOpen}
                disabled={answering}
                onClick={() => setMoreOpen(v => !v)}
              >
                <Icon name="more" size="xs" />
              </button>
            )}
            <span className={styles['spacer']} />
            {diffs.length > 0 && (
              <button type="button" className={styles['link']} aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
                {t(expanded ? 'permission.diffHide' : 'permission.diffShow')}
              </button>
            )}
          </div>
          {moreOpen && shownSecondary.length > 0 && (
            <div className={styles['moreMenu']}>
              {shownSecondary.map(option => (
                <button
                  key={option.optionId}
                  type="button"
                  className={styles['moreItem']}
                  disabled={answering}
                  onClick={() => {
                    setMoreOpen(false)
                    onAnswer(item.requestId, option.optionId)
                  }}
                >
                  {optionLabel(option, (kindCounts.get(option.kind) ?? 0) > 1)}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <div className={styles['actions']}>
          <span className={styles['spacer']} />
          <button type="button" className={styles['link']} aria-expanded={expanded} onClick={() => setExpanded(false)}>
            {t('agent2.perm.collapse')}
          </button>
        </div>
      )}
    </div>
  )
}
