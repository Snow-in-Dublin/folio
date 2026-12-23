import { describe, expect, it } from 'vitest'
import {
  MATERIALS_REGISTRY_FILE,
  SETTINGS_FILE,
  FOLIO_DIR,
  chunkFile,
  isInsideWorkbenchDir,
  materialDir,
  materialPath,
  presetFile,
  presetsDir,
} from '../src/index.ts'

describe('.folio paths (§7)', () => {
  it('matches the documented layout', () => {
    expect(FOLIO_DIR).toBe('.folio')
    expect(SETTINGS_FILE).toBe('.folio/settings.yml')
    expect(MATERIALS_REGISTRY_FILE).toBe('.folio/materials.json')
    expect(presetsDir('completion')).toBe('.folio/presets/completion')
    expect(presetFile('note', 'lecture')).toBe('.folio/presets/note/lecture.md')
    expect(materialDir('m1')).toBe('.folio/materials/m1')
    expect(materialPath('m1', 'manifest')).toBe('.folio/materials/m1/manifest.json')
    expect(materialPath('m1', 'transcript')).toBe('.folio/materials/m1/transcript.json')
    expect(materialPath('m1', 'frames')).toBe('.folio/materials/m1/frames')
    expect(materialPath('m1', 'framesIndex')).toBe('.folio/materials/m1/frames.json')
    expect(materialPath('m1', 'pages')).toBe('.folio/materials/m1/pages')
    expect(materialPath('m1', 'outline')).toBe('.folio/materials/m1/outline.json')
    expect(materialPath('m1', 'summary')).toBe('.folio/materials/m1/summary.md')
    expect(materialPath('m1', 'index')).toBe('.folio/materials/m1/index.json')
    expect(chunkFile('m1', 3)).toBe('.folio/materials/m1/chunks/3.json')
  })

  it('refuses ids that could escape their directory', () => {
    for (const id of ['', '.', '..', 'a/b', 'a\\b', '../x']) {
      expect(() => presetFile('note', id)).toThrow(RangeError)
    }
    expect(() => materialDir('../x')).toThrow(RangeError)
    expect(() => materialDir('')).toThrow(RangeError)
    expect(() => chunkFile('m1', -1)).toThrow(RangeError)
  })

  it('knows what is inside .folio', () => {
    expect(isInsideWorkbenchDir('.folio')).toBe(true)
    expect(isInsideWorkbenchDir('.folio/settings.yml')).toBe(true)
    expect(isInsideWorkbenchDir('./.folio/x')).toBe(true)
    expect(isInsideWorkbenchDir('notes/.folio')).toBe(false)
    expect(isInsideWorkbenchDir('.folio-old/x')).toBe(false)
  })
})
