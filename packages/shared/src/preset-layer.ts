import type { PresetKind, PresetOverride } from '@folio/protocol'
import { PresetParseError, parsePreset, serializePreset, withSection } from './preset.ts'
import type { Preset } from './preset.ts'

/**
 * Preset layering (architecture §8). Two sources, the later wins:
 *  1. presets the backend provides;
 *  2. files in the workspace's `.folio/presets/<kind>/`, matched to the
 *     backend preset by kind and id (the file name without `.md`).
 *
 * A workspace file replaces the backend preset as a whole. That is what the
 * "copy to workspace, then edit" flow of the preset page expects: deleting a
 * section in the copy removes it. A file that wants to change only a few
 * things says `extends: backend` in its frontmatter; it then inherits whatever
 * it leaves out (frontmatter keys, sections, preamble) from the backend preset.
 */
export interface PresetEntry {
  id: string
  preset: Preset
  /** The file content as read (or as the backend sent it). Used verbatim when sent on as an override. */
  content?: string
}

export type PresetSource = 'backend' | 'workspace' | 'merged'

export interface ResolvedPreset {
  id: string
  kind: PresetKind
  preset: Preset
  source: PresetSource
  /** The workspace file shadows a backend preset of the same kind and id. */
  overridesBackend: boolean
}

const keyOf = (kind: PresetKind, id: string): string => `${kind}/${id}`

/** Field-level merge: `override` wins; sections match by title, new ones are appended. */
export function mergePreset(base: Preset, override: Preset): Preset {
  const { extends: _extends, ...overrideFrontmatter } = override.frontmatter
  let merged: Preset = {
    frontmatter: { ...base.frontmatter, ...overrideFrontmatter },
    preamble: override.preamble !== '' ? override.preamble : base.preamble,
    sections: [...base.sections],
  }
  for (const section of override.sections) merged = withSection(merged, section.title, section.body)
  return merged
}

/**
 * Resolves the effective presets. Order: backend presets in their given order
 * (replaced in place where the workspace overrides them), then workspace-only
 * presets in their given order. When several entries share a kind and id in one
 * layer, the last one wins.
 */
export function layerPresets(
  backend: readonly PresetEntry[],
  workspace: readonly PresetEntry[],
): ResolvedPreset[] {
  const order: string[] = []
  const resolved = new Map<string, ResolvedPreset>()

  for (const entry of backend) {
    const kind = entry.preset.frontmatter.kind
    const key = keyOf(kind, entry.id)
    if (!resolved.has(key)) order.push(key)
    resolved.set(key, { id: entry.id, kind, preset: entry.preset, source: 'backend', overridesBackend: false })
  }
  const workspaceByKey = new Map<string, PresetEntry>()
  for (const entry of workspace) workspaceByKey.set(keyOf(entry.preset.frontmatter.kind, entry.id), entry)

  for (const [key, entry] of workspaceByKey) {
    const kind = entry.preset.frontmatter.kind
    const base = resolved.get(key)
    if (base === undefined) {
      order.push(key)
      resolved.set(key, { id: entry.id, kind, preset: entry.preset, source: 'workspace', overridesBackend: false })
    } else if (entry.preset.frontmatter.extends === 'backend') {
      resolved.set(key, {
        id: entry.id,
        kind,
        preset: mergePreset(base.preset, entry.preset),
        source: 'merged',
        overridesBackend: true,
      })
    } else {
      resolved.set(key, { id: entry.id, kind, preset: entry.preset, source: 'workspace', overridesBackend: true })
    }
  }
  return order.map(key => resolved.get(key) as ResolvedPreset)
}

export interface PresetFile {
  kind: PresetKind
  id: string
  content: string
}

export interface PresetLoadError {
  kind: PresetKind
  id: string
  message: string
}

/**
 * Parses preset files, taking `kind` and `name` from the file's location when
 * the frontmatter lacks them. A file that fails to parse is reported and
 * skipped, so one broken preset does not hide the others.
 */
export function loadPresetEntries(files: readonly PresetFile[]): { entries: PresetEntry[]; errors: PresetLoadError[] } {
  const entries: PresetEntry[] = []
  const errors: PresetLoadError[] = []
  for (const file of files) {
    try {
      const preset = parsePreset(file.content, { kind: file.kind, name: file.id })
      if (preset.frontmatter.kind !== file.kind) {
        throw new PresetParseError(`frontmatter kind "${preset.frontmatter.kind}" does not match its directory "${file.kind}"`)
      }
      entries.push({ id: file.id, preset, content: file.content })
    } catch (error) {
      if (!(error instanceof PresetParseError)) throw error
      errors.push({ kind: file.kind, id: file.id, message: error.message })
    }
  }
  return { entries, errors }
}

/** The workspace presets in the form sent with `session/new`, `_folio/complete` and `_folio/task`. */
export function toPresetOverrides(workspace: readonly PresetEntry[]): PresetOverride[] {
  return workspace.map(entry => ({
    kind: entry.preset.frontmatter.kind,
    id: entry.id,
    content: entry.content ?? serializePreset(entry.preset),
  }))
}
