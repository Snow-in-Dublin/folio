import { isValidMaterialId } from './anchor.ts'
import { frameFileNameSchema } from './material.ts'

/**
 * Layout of the `.folio/` directory (architecture §7). All paths are
 * workspace-relative and use `/`; the server joins them onto the workspace root.
 *
 *   .folio/
 *   ├─ settings.yml
 *   ├─ presets/{chat,completion,preprocess,note}/*.md
 *   ├─ materials.json
 *   ├─ materials/<id>/
 *   │  ├─ manifest.json  transcript.json  frames.json  outline.json  summary.md  index.json
 *   │  ├─ frames/   pages/
 *   │  └─ chunks/<n>.json
 *   └─ cache/packs/<doc>.<preset>.md
 */
export const FOLIO_DIR = '.folio'
export const SETTINGS_FILE = `${FOLIO_DIR}/settings.yml`
export const PRESETS_DIR = `${FOLIO_DIR}/presets`
export const MATERIALS_REGISTRY_FILE = `${FOLIO_DIR}/materials.json`
export const MATERIALS_DIR = `${FOLIO_DIR}/materials`
export const PACKS_DIR = `${FOLIO_DIR}/cache/packs`

/** Preset kinds that have a directory in the workspace (§7). `chat` overrides the backend's agent presets. */
export const WORKSPACE_PRESET_KINDS = ['chat', 'completion', 'preprocess', 'note'] as const
export type WorkspacePresetKind = (typeof WORKSPACE_PRESET_KINDS)[number]

/** Files and directories inside `.folio/materials/<id>/`. */
export const MATERIAL_FILES = {
  manifest: 'manifest.json',
  transcript: 'transcript.json',
  /** First transcript of a material, saved before the first correction. Restored on request. */
  transcriptBackup: 'transcript.original.json',
  frames: 'frames',
  framesIndex: 'frames.json',
  pages: 'pages',
  chunks: 'chunks',
  outline: 'outline.json',
  summary: 'summary.md',
  index: 'index.json',
} as const

const SAFE_SEGMENT = /^[^\\/:*?"<>|\0]+$/

function assertSegment(kind: string, value: string): void {
  if (value === '' || value === '.' || value === '..' || !SAFE_SEGMENT.test(value)) {
    throw new RangeError(`invalid ${kind}: ${JSON.stringify(value)}`)
  }
}

export function presetsDir(kind: WorkspacePresetKind): string {
  return `${PRESETS_DIR}/${kind}`
}

/** `.folio/presets/<kind>/<id>.md`; `id` is the file name without extension. */
export function presetFile(kind: WorkspacePresetKind, id: string): string {
  assertSegment('preset id', id)
  return `${presetsDir(kind)}/${id}.md`
}

export function materialDir(materialId: string): string {
  if (!isValidMaterialId(materialId)) throw new RangeError(`invalid material id: ${JSON.stringify(materialId)}`)
  return `${MATERIALS_DIR}/${materialId}`
}

/** A file or directory inside a material directory, e.g. `materialPath(id, 'transcript')`. */
export function materialPath(materialId: string, name: keyof typeof MATERIAL_FILES): string {
  return `${materialDir(materialId)}/${MATERIAL_FILES[name]}`
}

/** `.folio/materials/<id>/chunks/<n>.json` */
export function chunkFile(materialId: string, n: number): string {
  if (!Number.isInteger(n) || n < 0) throw new RangeError(`invalid chunk number: ${n}`)
  return `${materialPath(materialId, 'chunks')}/${n}.json`
}

/** `.folio/materials/<id>/frames/<name>`. `name` is a single path segment. */
export function frameFile(materialId: string, name: string): string {
  if (!frameFileNameSchema.safeParse(name).success) throw new RangeError(`invalid frame file: ${JSON.stringify(name)}`)
  return `${materialPath(materialId, 'frames')}/${name}`
}

/**
 * Turns a workspace-relative document path into one file-name segment,
 * reversibly: characters that are illegal in file names (and `%`) become `%XX`.
 * `笔记/线代.md` -> `笔记%2F线代.md`
 */
export function flattenDocPath(doc: string): string {
  const normalized = doc.replaceAll('\\', '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '')
  if (normalized === '') throw new RangeError('empty document path')
  return normalized.replace(/[/\\:*?"<>|%\0]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
}

/** `.folio/cache/packs/<doc>.<preset>.md` */
export function packFile(doc: string, presetId: string): string {
  assertSegment('preset id', presetId)
  return `${PACKS_DIR}/${flattenDocPath(doc)}.${presetId}.md`
}

/** True if a workspace-relative path is `.folio` or inside it. */
export function isInsideWorkbenchDir(relativePath: string, platform: NodeJS.Platform = process.platform): boolean {
  const parts: string[] = []
  for (const seg of relativePath.replaceAll('\\', '/').split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  let first = (parts[0] ?? '').normalize('NFC').toLowerCase()
  if (platform === 'win32') {
    first = first.replace(/[. ]+$/, '')
    if (/^[^~]{1,6}~\d+$/.test(first)) return true
  }
  return first === FOLIO_DIR
}
