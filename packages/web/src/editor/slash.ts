import { syntaxTree } from '@codemirror/language'
import type { EditorState } from '@codemirror/state'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'

export interface SlashCommandItem {
  readonly id: string
  readonly group?: string
  readonly label: string
  readonly hint: string
  readonly keywords: readonly string[]
  readonly insert: string
  /** Caret offset relative to the start of the inserted text. */
  readonly caretOffset: number
  /** Optional AI prompt routed to the Agent panel instead of static insertion. */
  readonly aiPrompt?: string
  /** Optional callback for plugin-contributed slash commands. */
  readonly pluginRun?: () => void | Promise<void>
}

interface SlashSpec {
  readonly id: string
  readonly groupKey: MessageKey
  readonly labelKey: MessageKey
  readonly hint: string
  readonly keywords: readonly string[]
  readonly insert?: string
  readonly insertKey?: MessageKey
  readonly caretOffset?: number
  readonly aiPromptKey?: MessageKey
}

function makeSlashItem(spec: SlashSpec): SlashCommandItem {
  return {
    id: spec.id,
    get group() {
      return t(spec.groupKey)
    },
    get label() {
      return t(spec.labelKey)
    },
    hint: spec.hint,
    keywords: spec.keywords,
    get insert() {
      return spec.insertKey !== undefined ? t(spec.insertKey) : (spec.insert ?? '')
    },
    get caretOffset() {
      if (spec.caretOffset !== undefined) return spec.caretOffset
      return spec.insertKey !== undefined ? t(spec.insertKey).length : (spec.insert?.length ?? 0)
    },
    ...(spec.aiPromptKey !== undefined
      ? {
          get aiPrompt() {
            return t(spec.aiPromptKey!)
          },
        }
      : {}),
  }
}

export const SLASH_COMMANDS: readonly SlashCommandItem[] = [
  makeSlashItem({ id: 'h1', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.h1', hint: '#', keywords: ['h1', 'heading', 'title', 'biaoti', '标题'], insert: '# ', caretOffset: 2 }),
  makeSlashItem({ id: 'h2', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.h2', hint: '##', keywords: ['h2', 'heading', 'subtitle', 'biaoti', '标题'], insert: '## ', caretOffset: 3 }),
  makeSlashItem({ id: 'h3', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.h3', hint: '###', keywords: ['h3', 'heading', 'biaoti', '标题'], insert: '### ', caretOffset: 4 }),
  makeSlashItem({ id: 'bullet', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.bullet', hint: '-', keywords: ['ul', 'list', 'bullet', 'liebiao', '列表'], insert: '- ', caretOffset: 2 }),
  makeSlashItem({ id: 'ordered', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.ordered', hint: '1.', keywords: ['ol', 'number', 'list', 'liebiao', '编号'], insert: '1. ', caretOffset: 3 }),
  makeSlashItem({ id: 'task', groupKey: 'ed2.slash.group.basic', labelKey: 'ed2.slash.task', hint: '- [ ]', keywords: ['todo', 'task', 'checkbox', 'daiban', '任务'], insert: '- [ ] ', caretOffset: 6 }),
  makeSlashItem({
    id: 'table',
    groupKey: 'ed2.slash.group.basic',
    labelKey: 'ed2.slash.table',
    hint: '| | |',
    keywords: ['table', 'grid', 'biaoge', '表格'],
    insertKey: 'ed2.slash.tableInsert',
    caretOffset: 2,
  }),
  makeSlashItem({ id: 'callout-note', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.calloutNote', hint: '[!note]', keywords: ['callout', 'note', 'info', 'tishi', '提示'], insertKey: 'ed2.slash.calloutNoteInsert' }),
  makeSlashItem({ id: 'callout-tip', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.calloutTip', hint: '[!tip]', keywords: ['callout', 'tip', 'jiqiao', '技巧'], insertKey: 'ed2.slash.calloutTipInsert' }),
  makeSlashItem({ id: 'callout-warn', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.calloutWarn', hint: '[!warning]', keywords: ['callout', 'warn', 'warning', 'jinggao', '注意'], insertKey: 'ed2.slash.calloutWarnInsert' }),
  makeSlashItem({ id: 'callout-help', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.calloutHelp', hint: '[!question]', keywords: ['callout', 'question', 'help', 'wenti', '问题'], insertKey: 'ed2.slash.calloutHelpInsert' }),
  makeSlashItem({ id: 'quote', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.quote', hint: '>', keywords: ['quote', 'blockquote', 'yinyong', '引用'], insert: '> ', caretOffset: 2 }),
  makeSlashItem({ id: 'code', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.code', hint: '```', keywords: ['code', 'fence', 'daima', '代码'], insert: '```\n\n```', caretOffset: 4 }),
  makeSlashItem({
    id: 'mermaid',
    groupKey: 'ed2.slash.group.study',
    labelKey: 'ed2.slash.mermaid',
    hint: 'mermaid',
    keywords: ['mermaid', 'diagram', 'flowchart', 'sequence', 'chart', 'liuchengtu', 'tubiao', '流程图', '图表', '架构图'],
    insertKey: 'ed2.slash.mermaidInsert',
    caretOffset: 11,
  }),
  makeSlashItem({ id: 'math', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.math', hint: '$$', keywords: ['math', 'latex', 'formula', 'gongshi', '公式'], insert: '$$\n\n$$', caretOffset: 3 }),
  makeSlashItem({ id: 'math-inline', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.mathInline', hint: '$…$', keywords: ['math', 'inline', 'latex', 'formula', 'gongshi', '行内公式'], insert: '$$', caretOffset: 1 }),
  makeSlashItem({ id: 'hr', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.hr', hint: '---', keywords: ['hr', 'divider', 'line', 'fengexian', '分隔'], insert: '---\n', caretOffset: 4 }),
  makeSlashItem({ id: 'link', groupKey: 'ed2.slash.group.study', labelKey: 'ed2.slash.link', hint: '[]()', keywords: ['link', 'url', 'lianjie', '链接'], insertKey: 'ed2.slash.linkInsert', caretOffset: 1 }),
  makeSlashItem({
    id: 'ai-continue',
    groupKey: 'ed2.slash.group.ai',
    labelKey: 'ed2.slash.aiContinue',
    hint: 'AI',
    keywords: ['ai', 'continue', 'write', 'xuxie', '续写'],
    insert: '',
    caretOffset: 0,
    aiPromptKey: 'ed2.slash.aiContinuePrompt',
  }),
  makeSlashItem({
    id: 'ai-summarize',
    groupKey: 'ed2.slash.group.ai',
    labelKey: 'ed2.slash.aiSummarize',
    hint: 'AI',
    keywords: ['ai', 'summary', 'summarize', 'zongjie', '总结'],
    insert: '',
    caretOffset: 0,
    aiPromptKey: 'ed2.slash.aiSummarizePrompt',
  }),
  makeSlashItem({
    id: 'ai-outline',
    groupKey: 'ed2.slash.group.ai',
    labelKey: 'ed2.slash.aiOutline',
    hint: 'AI',
    keywords: ['ai', 'outline', 'structure', 'dagang', '大纲'],
    insert: '',
    caretOffset: 0,
    aiPromptKey: 'ed2.slash.aiOutlinePrompt',
  }),
]

export interface SlashTrigger {
  /** Absolute offset of the triggering `/` character. */
  readonly from: number
  /** Absolute offset of the cursor (end of query). */
  readonly to: number
  /** Query typed after `/`. */
  readonly query: string
}

const EXCLUDED_NODES = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'HTMLBlock', 'Link', 'URL'])

function isInsideExcludedNode(state: EditorState, pos: number): boolean {
  let node = syntaxTree(state).resolveInner(pos, -1) as ReturnType<ReturnType<typeof syntaxTree>['resolveInner']> | null
  while (node !== null) {
    if (EXCLUDED_NODES.has(node.name)) return true
    node = node.parent
  }
  return false
}

/**
 * Detects a Notion-style `/` command trigger at the cursor position.
 * Only activates when `/` starts a line or follows whitespace, outside code/URLs.
 */
export function detectSlashTrigger(state: EditorState, pos = state.selection.main.head): SlashTrigger | null {
  if (!state.selection.main.empty) return null
  if (isInsideExcludedNode(state, pos)) return null
  const line = state.doc.lineAt(pos)
  const before = line.text.slice(0, pos - line.from)
  const match = /(^|\s)\/([^\s/]*)$/.exec(before)
  if (match === null) return null
  const query = match[2] ?? ''
  if (query.length > 24) return null
  const slashCol = match.index + (match[1]?.length ?? 0)
  return {
    from: line.from + slashCol,
    to: pos,
    query,
  }
}

export function filterSlashCommands(query: string): readonly SlashCommandItem[] {
  const q = query.trim().toLowerCase()
  if (q === '') return SLASH_COMMANDS
  return SLASH_COMMANDS.filter(item => {
    if (item.label.toLowerCase().includes(q)) return true
    if (item.id.toLowerCase().includes(q)) return true
    if (item.hint.toLowerCase().includes(q)) return true
    return item.keywords.some(k => k.toLowerCase().includes(q))
  })
}
