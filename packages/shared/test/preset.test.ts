import { describe, expect, it } from 'vitest'
import {
  PresetParseError,
  SECTION_RETRIEVAL,
  SECTION_SYSTEM_PROMPT,
  findSection,
  layerPresets,
  loadPresetEntries,
  mergePreset,
  parsePreset,
  serializePreset,
  splitSections,
  toPresetOverrides,
  tryParsePreset,
  withSection,
} from '../src/index.ts'
import type { PresetEntry } from '../src/index.ts'

/** The example of architecture §8. */
const EXAMPLE = `---
kind: completion
name: 课程笔记仿写
model: completion            # 模型角色名，也可以写后端的具体模型
samples: [笔记/样本/线代第3讲.md]
packBudget: 2000
trigger: auto                # auto | manual
maxTokens: 96
---
## 系统提示
你是一个笔记续写引擎。
## 检索策略
- 优先参考同目录最近修改的笔记
- 当前笔记关联了素材时，取光标附近锚点对应的原文
`

describe('parsePreset', () => {
  it('parses the §8 example', () => {
    const p = parsePreset(EXAMPLE)
    expect(p.frontmatter).toMatchObject({
      kind: 'completion',
      name: '课程笔记仿写',
      model: 'completion',
      samples: ['笔记/样本/线代第3讲.md'],
      packBudget: 2000,
      trigger: 'auto',
      maxTokens: 96,
    })
    expect(p.preamble).toBe('')
    expect(p.sections.map(s => s.title)).toEqual([SECTION_SYSTEM_PROMPT, SECTION_RETRIEVAL])
    expect(findSection(p, SECTION_SYSTEM_PROMPT)?.body).toBe('你是一个笔记续写引擎。')
    expect(findSection(p, SECTION_RETRIEVAL)?.body).toBe('- 优先参考同目录最近修改的笔记\n- 当前笔记关联了素材时，取光标附近锚点对应的原文')
  })

  it('handles CRLF, a BOM and keeps unknown frontmatter keys', () => {
    const p = parsePreset(`﻿---\r\nkind: note\r\nname: N\r\ncustom: {a: 1}\r\n---\r\n\r\nintro\r\n\r\n## A\r\n\r\nbody\r\n`)
    expect(p.frontmatter['custom']).toEqual({ a: 1 })
    expect(p.preamble).toBe('intro')
    expect(p.sections).toEqual([{ title: 'A', body: 'body' }])
  })

  it('does not split at ## inside fenced code blocks, or at ### / # headings', () => {
    const { sections } = splitSections(
      ['## Real', '', '```md', '## not a heading', '```', '', '### sub', '', '~~~', '## also not', '~~~', '# top', '', '## Second', 'x'].join('\n'),
    )
    expect(sections.map(s => s.title)).toEqual(['Real', 'Second'])
    expect(sections[0]?.body).toContain('## not a heading')
    expect(sections[0]?.body).toContain('### sub')
    expect(sections[0]?.body).toContain('## also not')
    expect(sections[0]?.body).toContain('# top')
  })

  it('treats a longer fence as closed only by an equal or longer one', () => {
    const { sections } = splitSections('## A\n````\n```\n## no\n````\n## B\n')
    expect(sections.map(s => s.title)).toEqual(['A', 'B'])
  })

  it('takes kind and name from defaults when the frontmatter omits them', () => {
    const p = parsePreset('## 系统提示\nhi\n', { kind: 'note', name: 'lecture' })
    expect(p.frontmatter).toMatchObject({ kind: 'note', name: 'lecture' })
    expect(parsePreset('---\nname: Mine\n---\n', { kind: 'note', name: 'file-name' }).frontmatter.name).toBe('Mine')
  })

  it('reports invalid presets with PresetParseError', () => {
    expect(() => parsePreset('## no frontmatter\n')).toThrow(PresetParseError)
    expect(() => parsePreset('---\nkind: completion\nname: x\n')).toThrow(/not closed/)
    expect(() => parsePreset('---\nkind: quiz\nname: x\n---\n')).toThrow(/kind/)
    expect(() => parsePreset('---\nkind: completion\nname: x\nmaxTokens: -1\n---\n')).toThrow(/maxTokens/)
    expect(() => parsePreset('---\nkind: completion\nname: x\ntrigger: sometimes\n---\n')).toThrow(/trigger/)
    expect(() => parsePreset('---\n- a\n- b\n---\n')).toThrow(/mapping/)
    expect(() => parsePreset('---\nkind: [unclosed\n---\n')).toThrow(/invalid frontmatter/)
    expect(() => parsePreset('---\nkind: note\nkind: note\nname: x\n---\n')).toThrow(PresetParseError)
    expect(tryParsePreset('nope')).toBeUndefined()
    expect(tryParsePreset(EXAMPLE)).toBeDefined()
  })
})

describe('serializePreset', () => {
  it('writes canonical form', () => {
    expect(serializePreset(parsePreset(EXAMPLE))).toBe(
      [
        '---',
        'kind: completion',
        'name: 课程笔记仿写',
        'model: completion',
        'samples: [ 笔记/样本/线代第3讲.md ]',
        'packBudget: 2000',
        'trigger: auto',
        'maxTokens: 96',
        '---',
        '',
        '## 系统提示',
        '',
        '你是一个笔记续写引擎。',
        '',
        '## 检索策略',
        '',
        '- 优先参考同目录最近修改的笔记',
        '- 当前笔记关联了素材时，取光标附近锚点对应的原文',
        '',
      ].join('\n'),
    )
  })

  it('round-trips: parse(serialize(p)) equals p, and serializing twice is stable', () => {
    const first = parsePreset(EXAMPLE)
    const text = serializePreset(first)
    expect(parsePreset(text)).toEqual(first)
    expect(serializePreset(parsePreset(text))).toBe(text)
  })

  it('round-trips awkward content', () => {
    const preset = parsePreset(
      [
        '---',
        'kind: preprocess',
        'name: "Quoted: name # with hash"',
        'samples: []',
        'extra: {nested: [1, 2, {k: v}]}',
        'multi: |',
        '  line one',
        '  line two',
        '---',
        'Preamble text.',
        '',
        '## Empty section',
        '## 提示',
        '```yaml',
        '---',
        '## inside',
        '```',
        '',
        '',
        'trailing   ',
      ].join('\n'),
    )
    expect(preset.sections[0]).toEqual({ title: 'Empty section', body: '' })
    const again = parsePreset(serializePreset(preset))
    expect(again).toEqual(preset)
    expect(again.frontmatter.name).toBe('Quoted: name # with hash')
    expect(again.frontmatter['multi']).toBe('line one\nline two\n')
  })

  it('keeps the indentation of a section that starts with an indented code block', () => {
    const preset = parsePreset('---\nkind: note\nname: n\n---\n## A\n\n    indented code\n\ntext   \n')
    expect(preset.sections[0]?.body).toBe('    indented code\n\ntext')
    expect(parsePreset(serializePreset(preset))).toEqual(preset)
  })

  it('orders known keys first and does not emit undefined values', () => {
    const text = serializePreset({
      frontmatter: { zeta: 1, name: 'n', kind: 'note', maxTokens: undefined, alpha: 2 },
      preamble: '',
      sections: [],
    })
    expect(text).toBe('---\nkind: note\nname: n\nzeta: 1\nalpha: 2\n---\n')
  })

  it('does not wrap long lines', () => {
    const name = 'x '.repeat(100).trim()
    expect(serializePreset({ frontmatter: { kind: 'note', name }, preamble: '', sections: [] })).toContain(`name: ${name}\n`)
  })
})

describe('section helpers', () => {
  it('finds sections case-insensitively and replaces or appends', () => {
    const p = parsePreset(EXAMPLE)
    expect(findSection(p, 'system prompt', SECTION_SYSTEM_PROMPT)?.title).toBe(SECTION_SYSTEM_PROMPT)
    expect(findSection(p, 'missing')).toBeUndefined()
    const replaced = withSection(p, SECTION_SYSTEM_PROMPT, 'new')
    expect(replaced.sections).toHaveLength(2)
    expect(findSection(replaced, SECTION_SYSTEM_PROMPT)?.body).toBe('new')
    expect(withSection(p, '样本', 'x').sections.at(-1)).toEqual({ title: '样本', body: 'x' })
    expect(p.sections[0]?.body).toBe('你是一个笔记续写引擎。') // original untouched
  })
})

describe('layering', () => {
  const entry = (id: string, text: string): PresetEntry => ({ id, preset: parsePreset(text), content: text })
  const backend = [
    entry('notes', EXAMPLE),
    entry('plain', '---\nkind: completion\nname: Plain\nmaxTokens: 32\n---\n## 系统提示\nbackend prompt\n## 检索策略\nbackend retrieval\n'),
    entry('lecture', '---\nkind: note\nname: Lecture\n---\n## 系统提示\nnote prompt\n'),
  ]

  it('returns backend presets unchanged when the workspace has none', () => {
    const out = layerPresets(backend, [])
    expect(out.map(p => `${p.kind}/${p.id}:${p.source}`)).toEqual(['completion/notes:backend', 'completion/plain:backend', 'note/lecture:backend'])
    expect(out.every(p => !p.overridesBackend)).toBe(true)
  })

  it('a workspace file with the same kind and id replaces the backend preset as a whole', () => {
    const mine = entry('notes', '---\nkind: completion\nname: Mine\nmaxTokens: 10\n---\n## 系统提示\nmine\n')
    const out = layerPresets(backend, [mine])
    const notes = out.find(p => p.id === 'notes')!
    expect(notes).toMatchObject({ source: 'workspace', overridesBackend: true })
    expect(notes.preset.frontmatter.name).toBe('Mine')
    expect(notes.preset.frontmatter.model).toBeUndefined() // not inherited
    expect(notes.preset.sections.map(s => s.title)).toEqual([SECTION_SYSTEM_PROMPT]) // retrieval section dropped
    expect(out.map(p => p.id)).toEqual(['notes', 'plain', 'lecture']) // position kept
  })

  it('matches on kind as well as id', () => {
    const sameIdOtherKind = entry('lecture', '---\nkind: completion\nname: Other\n---\n')
    const out = layerPresets(backend, [sameIdOtherKind])
    expect(out).toHaveLength(4)
    expect(out.find(p => p.kind === 'note' && p.id === 'lecture')?.source).toBe('backend')
    expect(out.find(p => p.kind === 'completion' && p.id === 'lecture')).toMatchObject({ source: 'workspace', overridesBackend: false })
  })

  it('workspace-only presets are appended', () => {
    const out = layerPresets(backend, [entry('extra', '---\nkind: preprocess\nname: Extra\n---\n')])
    expect(out.at(-1)).toMatchObject({ id: 'extra', kind: 'preprocess', source: 'workspace', overridesBackend: false })
  })

  it('extends: backend merges field by field and by section title', () => {
    const partial = entry(
      'plain',
      '---\nkind: completion\nname: Plain+\nextends: backend\ntrigger: manual\n---\nNew preamble\n## 检索策略\nmine\n## 样本\ns\n',
    )
    const plain = layerPresets(backend, [partial]).find(p => p.id === 'plain')!
    expect(plain).toMatchObject({ source: 'merged', overridesBackend: true })
    expect(plain.preset.frontmatter).toMatchObject({ name: 'Plain+', maxTokens: 32, trigger: 'manual' })
    expect(plain.preset.frontmatter.extends).toBeUndefined()
    expect(plain.preset.preamble).toBe('New preamble')
    expect(plain.preset.sections).toEqual([
      { title: '系统提示', body: 'backend prompt' },
      { title: '检索策略', body: 'mine' },
      { title: '样本', body: 's' },
    ])
  })

  it('extends: backend without a backend preset behaves like a plain workspace preset', () => {
    const out = layerPresets([], [entry('x', '---\nkind: note\nname: X\nextends: backend\n---\n')])
    expect(out[0]).toMatchObject({ source: 'workspace', overridesBackend: false })
  })

  it('mergePreset replaces arrays instead of concatenating them', () => {
    const base = parsePreset('---\nkind: completion\nname: B\nsamples: [a.md, b.md]\n---\n')
    const over = parsePreset('---\nkind: completion\nname: B\nsamples: [c.md]\n---\n')
    expect(mergePreset(base, over).frontmatter.samples).toEqual(['c.md'])
  })

  it('later entries of the same layer win', () => {
    const a = entry('same', '---\nkind: note\nname: A\n---\n')
    const b = entry('same', '---\nkind: note\nname: B\n---\n')
    expect(layerPresets([a, b], []).map(p => p.preset.frontmatter.name)).toEqual(['B'])
    expect(layerPresets([], [a, b]).map(p => p.preset.frontmatter.name)).toEqual(['B'])
  })

  it('does not mutate its inputs', () => {
    const snapshot = structuredClone(backend)
    layerPresets(backend, [entry('plain', '---\nkind: completion\nname: P\nextends: backend\n---\n## 检索策略\nx\n')])
    expect(backend).toEqual(snapshot)
  })
})

describe('loading workspace preset files', () => {
  it('parses files using directory kind and file name as defaults', () => {
    const { entries, errors } = loadPresetEntries([
      { kind: 'note', id: 'lecture', content: '## 系统提示\nhi\n' },
      { kind: 'completion', id: 'notes', content: EXAMPLE },
    ])
    expect(errors).toEqual([])
    expect(entries.map(e => e.preset.frontmatter.name)).toEqual(['lecture', '课程笔记仿写'])
  })

  it('reports broken files and files whose kind contradicts their directory, keeping the rest', () => {
    const { entries, errors } = loadPresetEntries([
      { kind: 'note', id: 'broken', content: '---\nkind: [x\n---\n' },
      { kind: 'note', id: 'wrongdir', content: EXAMPLE },
      { kind: 'note', id: 'ok', content: '## s\nx' },
    ])
    expect(entries.map(e => e.id)).toEqual(['ok'])
    expect(errors.map(e => e.id)).toEqual(['broken', 'wrongdir'])
    expect(errors[1]?.message).toMatch(/does not match/)
  })

  it('turns workspace presets into protocol overrides, verbatim when the source text is known', () => {
    const { entries } = loadPresetEntries([{ kind: 'completion', id: 'notes', content: EXAMPLE }])
    expect(toPresetOverrides(entries)).toEqual([{ kind: 'completion', id: 'notes', content: EXAMPLE }])
    const noRaw = toPresetOverrides([{ id: 'n', preset: entries[0]!.preset }])
    expect(parsePreset(noRaw[0]!.content)).toEqual(entries[0]!.preset)
  })
})
