import type { EditorState } from '@codemirror/state'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'
import { findMathAtPosition } from './math.ts'

export type LatexSnippetCategory = 'structure' | 'greek' | 'operator' | 'matrix'

export interface LatexSnippet {
  readonly id: string
  readonly category: LatexSnippetCategory
  readonly label: string
  readonly previewLatex: string
  readonly insert: string
  /** Caret offset relative to the start of `insert`. */
  readonly cursorOffset: number
}

export interface LatexCommandItem {
  readonly cmd: string
  readonly detail: string
  readonly insert: string
  readonly cursorOffset: number
}

export interface LatexCommandTrigger {
  /** Absolute offset of the triggering `\` character. */
  readonly from: number
  /** Absolute offset of the cursor (end of query). */
  readonly to: number
  /** Command prefix typed after `\`. */
  readonly query: string
}

function cat(id: LatexSnippetCategory, key: MessageKey): { id: LatexSnippetCategory; label: string } {
  return { id, get label() { return t(key) } }
}

function snip(
  id: string,
  category: LatexSnippetCategory,
  labelOrKey: MessageKey | string,
  previewLatex: string,
  insert: string,
  cursorOffset: number,
  localized = true,
): LatexSnippet {
  if (!localized) {
    return { id, category, label: labelOrKey, previewLatex, insert, cursorOffset }
  }
  const key = labelOrKey as MessageKey
  return { id, category, get label() { return t(key) }, previewLatex, insert, cursorOffset }
}

function cmdItem(
  cmd: string,
  detailOrKey: MessageKey | string,
  insert: string,
  cursorOffset: number,
  localized = false,
): LatexCommandItem {
  if (!localized) {
    return { cmd, detail: detailOrKey, insert, cursorOffset }
  }
  const key = detailOrKey as MessageKey
  return { cmd, get detail() { return t(key) }, insert, cursorOffset }
}

export const LATEX_SNIPPET_CATEGORIES: ReadonlyArray<{ id: LatexSnippetCategory; label: string }> = [
  cat('structure', 'ed2.latex.cat.structure'),
  cat('greek', 'ed2.latex.cat.greek'),
  cat('operator', 'ed2.latex.cat.operator'),
  cat('matrix', 'ed2.latex.cat.matrix'),
]

export const LATEX_SNIPPETS: readonly LatexSnippet[] = [
  // Structure
  snip('frac', 'structure', 'ed2.latex.snip.frac', '\\frac{a}{b}', '\\frac{}{}', 6),
  snip('sqrt', 'structure', 'ed2.latex.snip.sqrt', '\\sqrt{x}', '\\sqrt{}', 6),
  snip('sup', 'structure', 'ed2.latex.snip.sup', 'x^n', '^{}', 2),
  snip('sub', 'structure', 'ed2.latex.snip.sub', 'x_i', '_{}', 2),
  snip('sum', 'structure', 'ed2.latex.snip.sum', '\\sum_{i=1}^{n}', '\\sum_{i=1}^{n} ', 15),
  snip('int', 'structure', 'ed2.latex.snip.int', '\\int_{a}^{b}', '\\int_{a}^{b} ', 13),
  snip('lim', 'structure', 'ed2.latex.snip.lim', '\\lim_{x \\to 0}', '\\lim_{x \\to } ', 12),
  snip('vec', 'structure', 'ed2.latex.snip.vec', '\\vec{v}', '\\vec{}', 5),
  snip('hat', 'structure', 'ed2.latex.snip.hat', '\\hat{y}', '\\hat{}', 5),
  snip('text', 'structure', 'ed2.latex.snip.text', '\\text{txt}', '\\text{}', 6),

  // Greek
  snip('alpha', 'greek', 'alpha', '\\alpha', '\\alpha ', 7, false),
  snip('beta', 'greek', 'beta', '\\beta', '\\beta ', 6, false),
  snip('gamma', 'greek', 'gamma', '\\gamma', '\\gamma ', 7, false),
  snip('delta', 'greek', 'delta', '\\delta', '\\delta ', 7, false),
  snip('epsilon', 'greek', 'epsilon', '\\varepsilon', '\\varepsilon ', 12, false),
  snip('theta', 'greek', 'theta', '\\theta', '\\theta ', 7, false),
  snip('lambda', 'greek', 'lambda', '\\lambda', '\\lambda ', 8, false),
  snip('mu', 'greek', 'mu', '\\mu', '\\mu ', 4, false),
  snip('pi', 'greek', 'pi', '\\pi', '\\pi ', 4, false),
  snip('sigma', 'greek', 'sigma', '\\sigma', '\\sigma ', 7, false),
  snip('phi', 'greek', 'phi', '\\phi', '\\phi ', 5, false),
  snip('omega', 'greek', 'omega', '\\omega', '\\omega ', 7, false),
  snip('Delta', 'greek', 'Delta', '\\Delta', '\\Delta ', 7, false),
  snip('Omega', 'greek', 'Omega', '\\Omega', '\\Omega ', 7, false),

  // Operators & relations
  snip('pm', 'operator', 'ed2.latex.snip.pm', '\\pm', '\\pm ', 4),
  snip('times', 'operator', 'ed2.latex.snip.times', '\\times', '\\times ', 7),
  snip('cdot', 'operator', 'ed2.latex.snip.cdot', '\\cdot', '\\cdot ', 6),
  snip('le', 'operator', 'ed2.latex.snip.le', '\\le', '\\le ', 4),
  snip('ge', 'operator', 'ed2.latex.snip.ge', '\\ge', '\\ge ', 4),
  snip('ne', 'operator', 'ed2.latex.snip.ne', '\\ne', '\\ne ', 4),
  snip('approx', 'operator', 'ed2.latex.snip.approx', '\\approx', '\\approx ', 8),
  snip('infty', 'operator', 'ed2.latex.snip.infty', '\\infty', '\\infty ', 7),
  snip('to', 'operator', 'ed2.latex.snip.to', '\\to', '\\to ', 4),
  snip('Rightarrow', 'operator', 'ed2.latex.snip.Rightarrow', '\\Rightarrow', '\\Rightarrow ', 12),
  snip('in', 'operator', 'ed2.latex.snip.in', '\\in', '\\in ', 4),
  snip('partial', 'operator', 'ed2.latex.snip.partial', '\\partial', '\\partial ', 9),
  snip('nabla', 'operator', 'ed2.latex.snip.nabla', '\\nabla', '\\nabla ', 7),
  snip('forall', 'operator', 'ed2.latex.snip.forall', '\\forall', '\\forall ', 8),

  // Matrix & environments
  snip(
    'pmatrix',
    'matrix',
    'ed2.latex.snip.pmatrix',
    '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
    '\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}',
    16,
  ),
  snip(
    'bmatrix',
    'matrix',
    'ed2.latex.snip.bmatrix',
    '\\begin{bmatrix} a & b \\\\ c & d \\end{bmatrix}',
    '\\begin{bmatrix}\na & b \\\\\nc & d\n\\end{bmatrix}',
    16,
  ),
  snip(
    'cases',
    'matrix',
    'ed2.latex.snip.cases',
    '\\begin{cases} x, & x \\ge 0 \\\\ -x, & x < 0 \\end{cases}',
    '\\begin{cases}\nx, & x \\ge 0 \\\\\n-x, & x < 0\n\\end{cases}',
    14,
  ),
  snip(
    'aligned',
    'matrix',
    'ed2.latex.snip.aligned',
    '\\begin{aligned} a &= b + c \\\\ &= d \\end{aligned}',
    '\\begin{aligned}\na &= b + c \\\\\n  &= d\n\\end{aligned}',
    16,
  ),
]

export const LATEX_COMMANDS: readonly LatexCommandItem[] = [
  cmdItem('frac', 'ed2.latex.cmd.frac', '\\frac{}{}', 6, true),
  cmdItem('dfrac', 'ed2.latex.cmd.dfrac', '\\dfrac{}{}', 7, true),
  cmdItem('sqrt', 'ed2.latex.cmd.sqrt', '\\sqrt{}', 6, true),
  cmdItem('sum', 'ed2.latex.cmd.sum', '\\sum_{i=1}^{n} ', 15, true),
  cmdItem('prod', 'ed2.latex.cmd.prod', '\\prod_{i=1}^{n} ', 16, true),
  cmdItem('int', 'ed2.latex.cmd.int', '\\int_{a}^{b} ', 13, true),
  cmdItem('lim', 'ed2.latex.cmd.lim', '\\lim_{x \\to \\infty} ', 20, true),
  cmdItem('alpha', 'α', '\\alpha', 6),
  cmdItem('beta', 'β', '\\beta', 5),
  cmdItem('gamma', 'γ', '\\gamma', 6),
  cmdItem('delta', 'δ', '\\delta', 6),
  cmdItem('Delta', 'Δ', '\\Delta', 6),
  cmdItem('epsilon', 'ϵ', '\\epsilon', 8),
  cmdItem('varepsilon', 'ε', '\\varepsilon', 11),
  cmdItem('theta', 'θ', '\\theta', 6),
  cmdItem('lambda', 'λ', '\\lambda', 7),
  cmdItem('mu', 'μ', '\\mu', 3),
  cmdItem('pi', 'π', '\\pi', 3),
  cmdItem('sigma', 'σ', '\\sigma', 6),
  cmdItem('Sigma', 'Σ', '\\Sigma', 6),
  cmdItem('phi', 'ϕ', '\\phi', 4),
  cmdItem('varphi', 'φ', '\\varphi', 7),
  cmdItem('omega', 'ω', '\\omega', 6),
  cmdItem('Omega', 'Ω', '\\Omega', 6),
  cmdItem('infty', '∞', '\\infty', 6),
  cmdItem('pm', '±', '\\pm', 3),
  cmdItem('times', '×', '\\times', 6),
  cmdItem('cdot', '·', '\\cdot', 5),
  cmdItem('le', '≤', '\\le', 3),
  cmdItem('ge', '≥', '\\ge', 3),
  cmdItem('ne', '≠', '\\ne', 3),
  cmdItem('approx', '≈', '\\approx', 7),
  cmdItem('equiv', '≡', '\\equiv', 6),
  cmdItem('to', '→', '\\to', 3),
  cmdItem('rightarrow', '→', '\\rightarrow', 11),
  cmdItem('Rightarrow', '⇒', '\\Rightarrow', 11),
  cmdItem('Leftrightarrow', '⇔', '\\Leftrightarrow', 15),
  cmdItem('in', '∈', '\\in', 3),
  cmdItem('notin', '∉', '\\notin', 6),
  cmdItem('subset', '⊂', '\\subset', 7),
  cmdItem('subseteq', '⊆', '\\subseteq', 9),
  cmdItem('cup', '∪', '\\cup', 4),
  cmdItem('cap', '∩', '\\cap', 4),
  cmdItem('forall', '∀', '\\forall', 7),
  cmdItem('exists', '∃', '\\exists', 7),
  cmdItem('partial', '∂', '\\partial', 8),
  cmdItem('nabla', '∇', '\\nabla', 6),
  cmdItem('vec', 'ed2.latex.cmd.vec', '\\vec{}', 5, true),
  cmdItem('hat', 'ed2.latex.cmd.hat', '\\hat{}', 5, true),
  cmdItem('bar', 'ed2.latex.cmd.bar', '\\bar{}', 5, true),
  cmdItem('mathbf', 'ed2.latex.cmd.mathbf', '\\mathbf{}', 8, true),
  cmdItem('mathbb', 'ed2.latex.cmd.mathbb', '\\mathbb{}', 8, true),
  cmdItem('mathrm', 'ed2.latex.cmd.mathrm', '\\mathrm{}', 8, true),
  cmdItem('text', 'ed2.latex.cmd.text', '\\text{}', 6, true),
  cmdItem('left', 'ed2.latex.cmd.left', '\\left(  \\right)', 7, true),
  cmdItem('pmatrix', 'ed2.latex.snip.pmatrix', '\\begin{pmatrix}\na & b \\\\\nc & d\n\\end{pmatrix}', 16, true),
  cmdItem('bmatrix', 'ed2.latex.snip.bmatrix', '\\begin{bmatrix}\na & b \\\\\nc & d\n\\end{bmatrix}', 16, true),
  cmdItem('cases', 'ed2.latex.snip.cases', '\\begin{cases}\n & \\\\\n &\n\\end{cases}', 14, true),
  cmdItem('aligned', 'ed2.latex.snip.aligned', '\\begin{aligned}\n &= \n\\end{aligned}', 16, true),
]

/**
 * Detects a `\` LaTeX command completion trigger when the caret sits inside a math span
 * (`$...$`, `$$...$$`, or multiline `$$ ... $$`) and immediately follows `\...`.
 */
export function detectLatexCommandTrigger(
  state: EditorState,
  pos = state.selection.main.head,
): LatexCommandTrigger | null {
  if (!state.selection.main.empty) return null
  const active = findMathAtPosition(state.doc, pos)
  if (active === null) return null
  if (pos < active.contentFrom || pos > active.contentTo) return null
  const line = state.doc.lineAt(pos)
  const sliceStart = Math.max(line.from, active.contentFrom)
  const before = state.sliceDoc(sliceStart, pos)
  const match = /(?:^|[^\\])\\([A-Za-z]*)$/.exec(before)
  if (match === null) return null
  const query = match[1] ?? ''
  if (query.length > 24) return null
  const slashOffset = pos - query.length - 1
  return { from: slashOffset, to: pos, query }
}

export function filterLatexCommands(query: string, limit = 10): readonly LatexCommandItem[] {
  const q = query.trim().toLowerCase()
  if (q === '') return LATEX_COMMANDS.slice(0, limit)
  const prefix: LatexCommandItem[] = []
  const contains: LatexCommandItem[] = []
  for (const item of LATEX_COMMANDS) {
    const lower = item.cmd.toLowerCase()
    if (lower.startsWith(q)) prefix.push(item)
    else if (lower.includes(q) || item.detail.toLowerCase().includes(q)) contains.push(item)
  }
  return [...prefix, ...contains].slice(0, limit)
}

/** Formats LaTeX source as inline `$...$` or block `$$\n...\n$$` Markdown. */
export function formatMathMarkdown(latex: string, display: boolean): string {
  const trimmed = latex.trim()
  if (trimmed === '') return ''
  if (display) return `$$\n${trimmed}\n$$`
  return `$${trimmed.replace(/\s*\n\s*/g, ' ')}$`
}
