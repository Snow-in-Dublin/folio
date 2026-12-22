import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it } from 'vitest'
import { DEFAULT_COMPLETION_SETTINGS, resolveCompletionSettings } from '@folio/shared'
import { enabledFeatures } from '@folio/protocol'
import {
  createCompletionExtension,
  currentGhostText,
  ghostTextField,
  nextGhostChunk,
  setGhostText,
  shouldSuppressAutoCompletion,
} from '../src/editor/completion.ts'
import {
  assembleCompletionContext,
  describeCompletionSources,
  extractLinkedMaterialIds,
  maxTokensForLength,
} from '../src/editor/completionContext.ts'
import { completionPillLabel } from '../src/editor/CompletionStatusPill.tsx'

describe('completion settings and status pill labels', () => {
  it('defaults to disabled with manual mode and study scope', () => {
    expect(DEFAULT_COMPLETION_SETTINGS).toEqual({
      enabled: false,
      mode: 'manual',
      scope: 'study',
      length: 'short',
      debounceMs: 450,
      inMathAndCode: true,
    })
    expect(resolveCompletionSettings(undefined)).toEqual(DEFAULT_COMPLETION_SETTINGS)
    expect(resolveCompletionSettings({ enabled: true, mode: 'auto', debounceMs: 50 }).debounceMs).toBe(150)
    expect(resolveCompletionSettings({ length: 'custom', customMaxTokens: 10 }).customMaxTokens).toBe(32)
    expect(resolveCompletionSettings({ length: 'custom', customMaxTokens: 9999 }).customMaxTokens).toBe(4096)
    expect(resolveCompletionSettings({ length: 'custom', customMaxTokens: 512 }).customMaxTokens).toBe(512)
  })

  it('formats pill labels with spaces and zero middle dots', () => {
    expect(completionPillLabel({ enabled: true, mode: 'auto', ready: true, pausedForDoc: false })).toBe('补全 自动')
    expect(completionPillLabel({ enabled: true, mode: 'manual', ready: true, pausedForDoc: false })).toBe('补全 手动')
    expect(completionPillLabel({ enabled: false, mode: 'auto', ready: true, pausedForDoc: false })).toBe('补全 关闭')
    expect(completionPillLabel({ enabled: true, mode: 'auto', ready: true, pausedForDoc: true })).toBe('补全 关闭')
    expect(completionPillLabel({ enabled: true, mode: 'auto', ready: false, pausedForDoc: false })).toBe('补全 不可用')
  })
})

describe('ghost text chunking, type-through, gate, and suppression zones', () => {
  it('splits English words and short CJK phrases for partial acceptance', () => {
    expect(nextGhostChunk('hello world')).toBe('hello')
    expect(nextGhostChunk('特征值分解是一种方法')).toBe('特征值分')
  })

  it('advances ghost text smoothly on matching type-through', () => {
    let state = EditorState.create({ doc: 'hello ', extensions: [ghostTextField] })
    state = state.update({ effects: setGhostText.of({ pos: 6, text: 'world!' }) }).state
    state = state.update({ changes: { from: 6, to: 6, insert: 'wo' }, selection: EditorSelection.cursor(8) }).state
    expect(currentGhostText(state)).toEqual({ pos: 8, text: 'rld!' })
  })

  it('respects enabled=false and activates via learningPortReady + singleTurnNoToolsVerified', () => {
    const features = enabledFeatures({ _meta: {} })
    const disabled = createCompletionExtension({
      enabled: false,
      features,
      learningPortReady: true,
      singleTurnNoToolsVerified: true,
      fetchSuggestion: async () => 'x',
    })
    expect(disabled).toEqual([])

    const active = createCompletionExtension({
      enabled: true,
      features,
      learningPortReady: true,
      singleTurnNoToolsVerified: true,
      fetchSuggestion: async () => 'x',
    })
    expect(Array.isArray(active) ? active.length : 1).toBeGreaterThan(0)
  })

  it('suppresses auto-completion in folio:// URLs, folio-widget blocks, mid-word, and disabled math/code', () => {
    const urlState = EditorState.create({ doc: '[1:00](folio://m/abc', selection: EditorSelection.cursor(20) })
    expect(shouldSuppressAutoCompletion(urlState, 20)).toBe(true)

    const widgetDoc = '```folio-widget\n<div>hi</div>\n```'
    const widgetState = EditorState.create({ doc: widgetDoc, selection: EditorSelection.cursor(22) })
    expect(shouldSuppressAutoCompletion(widgetState, 22)).toBe(true)

    const midWord = EditorState.create({ doc: 'hello', selection: EditorSelection.cursor(2) })
    expect(shouldSuppressAutoCompletion(midWord, 2)).toBe(true)

    const inMath = EditorState.create({ doc: '$x + y$', selection: EditorSelection.cursor(6) })
    expect(shouldSuppressAutoCompletion(inMath, 6, { inMathAndCode: false })).toBe(true)
    expect(shouldSuppressAutoCompletion(inMath, 6, { inMathAndCode: true })).toBe(false)
  })
})

describe('4-level completion context scoping', () => {
  it('describes active sources and assembles outline + book context while respecting exclusions', async () => {
    const docText = '# 特征值\n## 定义\n参考 [1:00](folio://m/lec4?t=60)\n'
    expect(extractLinkedMaterialIds(docText)).toEqual(['lec4'])
    expect(maxTokensForLength('short')).toBe(128)
    expect(maxTokensForLength('medium')).toBe(384)
    expect(maxTokensForLength('long')).toBe(1024)
    expect(maxTokensForLength('custom', 640)).toBe(640)
    expect(maxTokensForLength('custom', 10)).toBe(32)
    expect(maxTokensForLength('custom', 8000)).toBe(4096)

    const sources = describeCompletionSources({
      scope: 'study',
      docName: 'notes.md',
      docText,
      study: {
        video: { materialId: 'lec4', title: '第4讲', timeSec: 120 },
        book: { path: 'la.pdf', title: 'la.pdf', page: 42 },
      },
    })
    expect(sources.map(s => s.kind)).toEqual(['note', 'video', 'book'])

    const assembled = await assembleCompletionContext({
      scope: 'study',
      docPath: 'notes.md',
      docText,
      prefix: '特征值满足 ',
      study: { book: { path: 'la.pdf', title: 'la.pdf', page: 42 } },
      excludedSourceIds: new Set(),
    })
    expect(assembled.pack).toContain('# 特征值')
    expect(assembled.pack).toContain('la.pdf (第 42 页)')

    const excluded = await assembleCompletionContext({
      scope: 'study',
      docPath: 'notes.md',
      docText,
      prefix: '特征值满足 ',
      study: { book: { path: 'la.pdf', title: 'la.pdf', page: 42 } },
      excludedSourceIds: new Set(['book:la.pdf']),
    })
    expect(excluded.pack).not.toContain('la.pdf')

    const withExtra = await assembleCompletionContext({
      scope: 'note',
      docPath: 'notes.md',
      docText,
      prefix: '特征值满足 ',
      study: {},
      excludedSourceIds: new Set(),
      extraFiles: [{ path: 'refs/summary.md', kind: 'markdown' }],
      getOpenDocText: p => (p === 'refs/summary.md' ? '矩阵 A 的特征多项式 det(A - λI) = 0。' : undefined),
    })
    expect(withExtra.pack).toContain('refs/summary.md')
    expect(withExtra.pack).toContain('det(A - λI) = 0')
  })
})
