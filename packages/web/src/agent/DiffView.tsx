import { useMemo } from 'react'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { buildUnifiedDiff } from '../lib/diff.ts'
import type { DiffLine, UnifiedDiff } from '../lib/diff.ts'
import styles from './DiffView.module.css'

export interface DiffViewProps {
  path: string
  /** `null` or missing: the file is being created. */
  oldText: string | null | undefined
  newText: string
  /** Show at most this many lines (the rest is summarised); default: all. */
  maxLines?: number
}

const GUTTER = { context: ' ', added: '+', removed: '-' } as const

function DiffNote({ message }: { message: MessageKey }) {
  return <div className={styles['diff']}><p className={styles['note']}>{t(message)}</p></div>
}

/** Diff between two texts of one file. */
export function DiffView({ path, oldText, newText, maxLines }: DiffViewProps) {
  const diff = useMemo(() => buildUnifiedDiff(oldText, newText), [oldText, newText])
  if (diff.identical && !diff.isNewFile && oldText !== newText) return <DiffNote message="diff.lineEndings" />
  return <UnifiedDiffView path={path} diff={diff} {...(maxLines === undefined ? {} : { maxLines })} />
}

export interface UnifiedDiffViewProps {
  path: string
  /** `null`: the changed text is not known. */
  diff: UnifiedDiff | null
  maxLines?: number
  lineEndingsOnly?: boolean
}

/** Unified diff of one file: unchanged lines dimmed, added and removed lines tinted. */
export function UnifiedDiffView({ path, diff, maxLines, lineEndingsOnly = false }: UnifiedDiffViewProps) {
  if (diff === null) return <DiffNote message="diff.unavailable" />
  if (diff.identical) {
    if (lineEndingsOnly) return <DiffNote message="diff.lineEndings" />
    return <DiffNote message={diff.isNewFile ? 'diff.emptyFile' : 'diff.identical'} />
  }

  let budget = maxLines ?? Number.POSITIVE_INFINITY
  let hidden = 0
  const hunks = diff.hunks.map(hunk => {
    const lines: DiffLine[] = hunk.lines.slice(0, Math.max(0, budget))
    budget -= lines.length
    hidden += hunk.lines.length - lines.length
    return { hunk, lines }
  })

  return (
    <div className={styles['diff']} role="group" aria-label={t('diff.label', { file: path })} data-testid="diff">
      <p className={styles['summary']}>
        {diff.isNewFile && <span className={styles['badge']}>{t('diff.newFile')}</span>}
        <span className={styles['added']}>+{diff.added}</span> <span className={styles['removed']}>-{diff.removed}</span>
      </p>
      {hunks.map(({ hunk, lines }) =>
        lines.length === 0 ? null : (
          <div key={`${hunk.oldStart}:${hunk.newStart}`} className={styles['hunk']}>
            {diff.hunks.length > 1 && (
              <div className={styles['hunkHeader']}>{`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@`}</div>
            )}
            {lines.map((line, index) => (
              <div key={index} className={`${styles['line']} ${styles[line.kind] ?? ''}`} data-kind={line.kind}>
                <span className={styles['gutter']} aria-hidden="true">
                  {GUTTER[line.kind]}
                </span>
                <span className={styles['text']}>
                  <span className="sr-only">{t(`diff.${line.kind}` as 'diff.added')}</span>
                  {line.text === '' ? ' ' : line.text}
                </span>
              </div>
            ))}
          </div>
        ),
      )}
      {hidden > 0 && <p className={styles['note']}>{t('diff.hidden', { n: hidden })}</p>}
    </div>
  )
}
