import { Document, isScalar, parseDocument, visit } from 'yaml'
import { z } from 'zod'
import { presetKindSchema } from '@folio/protocol'
import type { PresetKind } from '@folio/protocol'

/**
 * Presets are Markdown files: YAML frontmatter for parameters, the body split
 * into sections by `## ` headings (architecture §8).
 *
 *   ---
 *   kind: completion
 *   name: 课程笔记仿写
 *   model: completion
 *   samples: [笔记/样本/线代第3讲.md]
 *   packBudget: 2000
 *   trigger: auto
 *   maxTokens: 96
 *   ---
 *   ## 系统提示
 *   ……
 *   ## 检索策略
 *   - 优先参考同目录最近修改的笔记
 */

/** Well-known section titles. */
export const SECTION_SYSTEM_PROMPT = '系统提示'
export const SECTION_RETRIEVAL = '检索策略'

export const presetFrontmatterSchema = z.looseObject({
  kind: presetKindSchema,
  name: z.string().min(1),
  description: z.string().optional(),
  /** A model role name (`completion`, `vision`, ...) or a concrete backend model id. */
  model: z.string().min(1).optional(),
  /** Workspace-relative paths of sample notes. */
  samples: z.array(z.string()).optional(),
  /** Token budget of the context pack. */
  packBudget: z.number().int().nonnegative().optional(),
  trigger: z.enum(['auto', 'manual']).optional(),
  maxTokens: z.number().int().positive().optional(),
  /** In a workspace file: `backend` inherits what the file leaves out from the backend preset of the same id. */
  extends: z.literal('backend').optional(),
})
export type PresetFrontmatter = z.infer<typeof presetFrontmatterSchema>

export interface PresetSection {
  /** Heading text without the `## `. */
  title: string
  /** Markdown below the heading, without leading and trailing blank lines. */
  body: string
}

export interface Preset {
  frontmatter: PresetFrontmatter
  /** Text between the frontmatter and the first `## ` heading. */
  preamble: string
  sections: PresetSection[]
}

export class PresetParseError extends Error {
  override readonly name = 'PresetParseError'
}

/** Frontmatter keys written first, in this order; others follow in their original order. */
const KEY_ORDER = ['kind', 'name', 'description', 'model', 'samples', 'packBudget', 'trigger', 'maxTokens', 'extends']

const FENCE = /^ {0,3}(`{3,}|~{3,})/
const HEADING = /^##[ \t]+(\S.*?)[ \t]*$/

function splitFrontmatter(text: string): { yamlText: string; body: string } | undefined {
  const lines = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trimEnd() !== '---') return undefined
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]?.trimEnd()
    if (line === '---' || line === '...') {
      return { yamlText: lines.slice(1, i).join('\n'), body: lines.slice(i + 1).join('\n') }
    }
  }
  throw new PresetParseError('frontmatter is not closed (missing the closing ---)')
}

/** Drops leading blank lines (keeping the first line's indentation) and trailing whitespace. */
function trimBlankLines(text: string): string {
  return text.replace(/^(?:[ \t]*\n)+/, '').trimEnd()
}

/** Splits a Markdown body at `## ` headings, ignoring headings inside fenced code blocks. */
export function splitSections(body: string): { preamble: string; sections: PresetSection[] } {
  const preamble: string[] = []
  const sections: { title: string; lines: string[] }[] = []
  let fence: string | undefined
  for (const line of body.replace(/\r\n?/g, '\n').split('\n')) {
    const fenceMatch = FENCE.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1] ?? ''
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined
    }
    const heading = fence === undefined ? HEADING.exec(line) : null
    if (heading !== null) {
      sections.push({ title: heading[1] ?? '', lines: [] })
      continue
    }
    const current = sections.at(-1)
    if (current === undefined) preamble.push(line)
    else current.lines.push(line)
  }
  return {
    preamble: trimBlankLines(preamble.join('\n')),
    sections: sections.map(s => ({ title: s.title, body: trimBlankLines(s.lines.join('\n')) })),
  }
}

export interface PresetDefaults {
  kind?: PresetKind
  name?: string
}

/**
 * Parses a preset file. `defaults` fill in `kind` and `name` when the
 * frontmatter omits them (a workspace file knows its kind from its directory
 * and its name from the file name). Throws `PresetParseError`.
 */
export function parsePreset(text: string, defaults: PresetDefaults = {}): Preset {
  const split = splitFrontmatter(text)
  let raw: Record<string, unknown> = {}
  if (split !== undefined) {
    const doc = parseDocument(split.yamlText, { prettyErrors: false })
    const error = doc.errors[0]
    if (error !== undefined) throw new PresetParseError(`invalid frontmatter: ${error.message}`)
    const value: unknown = doc.toJS()
    if (value !== null && value !== undefined) {
      if (typeof value !== 'object' || Array.isArray(value)) {
        throw new PresetParseError('frontmatter must be a YAML mapping')
      }
      raw = value as Record<string, unknown>
    }
  }
  const merged = { ...(defaults.kind === undefined ? {} : { kind: defaults.kind }), ...(defaults.name === undefined ? {} : { name: defaults.name }), ...raw }
  const parsed = presetFrontmatterSchema.safeParse(merged)
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')
    throw new PresetParseError(`invalid preset frontmatter: ${issues}`)
  }
  const { preamble, sections } = splitSections(split === undefined ? text : split.body)
  return { frontmatter: parsed.data, preamble, sections }
}

/** Like `parsePreset`, but returns `undefined` instead of throwing. */
export function tryParsePreset(text: string, defaults?: PresetDefaults): Preset | undefined {
  try {
    return parsePreset(text, defaults)
  } catch (error) {
    if (error instanceof PresetParseError) return undefined
    throw error
  }
}

function orderedFrontmatter(frontmatter: PresetFrontmatter): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const source = frontmatter as Record<string, unknown>
  for (const key of KEY_ORDER) if (source[key] !== undefined) out[key] = source[key]
  for (const [key, value] of Object.entries(source)) if (!(key in out) && value !== undefined) out[key] = value
  return out
}

/**
 * Writes a preset in canonical form: frontmatter (short string lists inline),
 * a blank line, the preamble if any, then each section as `## title`.
 * Note: YAML comments in the frontmatter are not preserved.
 */
export function serializePreset(preset: Preset): string {
  const doc = new Document(orderedFrontmatter(preset.frontmatter))
  visit(doc, {
    Seq(_key, seq) {
      if (seq.items.length > 0 && seq.items.every(isScalar)) seq.flow = true
    },
  })
  const yamlText = doc.toString({ lineWidth: 0 }).trimEnd()
  const parts = [`---\n${yamlText}\n---`]
  const preamble = trimBlankLines(preset.preamble)
  if (preamble !== '') parts.push(preamble)
  for (const section of preset.sections) {
    const body = trimBlankLines(section.body)
    parts.push(body === '' ? `## ${section.title}` : `## ${section.title}\n\n${body}`)
  }
  return `${parts.join('\n\n')}\n`
}

/** First section whose title equals one of `titles` (case-insensitive). */
export function findSection(preset: Preset, ...titles: string[]): PresetSection | undefined {
  const wanted = titles.map(t => t.trim().toLowerCase())
  return preset.sections.find(s => wanted.includes(s.title.trim().toLowerCase()))
}

/** A copy of the preset with the section replaced (same title) or appended. */
export function withSection(preset: Preset, title: string, body: string): Preset {
  const index = preset.sections.findIndex(s => s.title === title)
  const sections = [...preset.sections]
  if (index >= 0) sections[index] = { title, body }
  else sections.push({ title, body })
  return { ...preset, sections }
}
