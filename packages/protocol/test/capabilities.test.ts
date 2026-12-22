import { describe, expect, it } from 'vitest'
import {
  buildAgentCapabilities,
  enabledFeatures,
  knownTaskKinds,
  parseWorkbenchCapabilities,
} from '../src/index.ts'
import type { AgentCapabilitiesLike, WorkbenchCapabilities } from '../src/index.ts'

/** The example capability declaration of architecture §3.1. */
const FULL: AgentCapabilitiesLike = {
  loadSession: true,
  promptCapabilities: { image: true, embeddedContext: true },
  mcpCapabilities: { http: true },
  sessionCapabilities: { list: {}, resume: {} },
  _meta: {
    folio: {
      version: 'v0',
      complete: true,
      tasks: ['chunk-understanding', 'summarize', 'context-pack', 'note'],
      transcribe: true,
      ocr: true,
      presets: true,
      models: true,
      roles: true,
      toolPolicy: true,
    },
  },
}

function without(...keys: (keyof Omit<WorkbenchCapabilities, 'version'>)[]): AgentCapabilitiesLike {
  const wb = { ...(FULL._meta!['folio'] as WorkbenchCapabilities) }
  for (const k of keys) delete wb[k]
  return { ...FULL, _meta: { folio: wb } }
}

describe('capability declaration', () => {
  it('parses the §3.1 example', () => {
    const wb = parseWorkbenchCapabilities(FULL)
    expect(wb?.version).toBe('v0')
    expect(wb?.tasks).toEqual(['chunk-understanding', 'summarize', 'context-pack', 'note'])
  })

  it('round-trips through buildAgentCapabilities', () => {
    const built = buildAgentCapabilities({ complete: true, tasks: ['note'] }, { loadSession: true })
    expect(built).toEqual({ loadSession: true, _meta: { folio: { version: 'v0', complete: true, tasks: ['note'] } } })
    expect(parseWorkbenchCapabilities(built)?.complete).toBe(true)
  })

  it('returns undefined for plain ACP agents and malformed blocks', () => {
    expect(parseWorkbenchCapabilities({ loadSession: true })).toBeUndefined()
    expect(parseWorkbenchCapabilities(undefined)).toBeUndefined()
    expect(parseWorkbenchCapabilities({ _meta: { folio: { complete: 'yes' } } })).toBeUndefined()
    expect(parseWorkbenchCapabilities({ _meta: null })).toBeUndefined()
  })

  it('drops unknown task kinds and duplicates', () => {
    expect(knownTaskKinds(['note', 'quiz', 'note', 'summarize'])).toEqual(['note', 'summarize'])
    expect(knownTaskKinds(undefined)).toEqual([])
  })
})

describe('degradation table (§3.6)', () => {
  it('explains an untrusted folder', () => {
    expect(enabledFeatures(null, 'untrusted').notes[0]).toContain('not trusted')
    expect(enabledFeatures(null, 'untrusted').aiAvailable).toBe(false)
  })

  it('enables everything for a full backend', () => {
    const f = enabledFeatures(FULL)
    expect(f).toMatchObject({
      aiAvailable: true,
      chat: true,
      workbenchExtension: true,
      tabCompletion: true,
      aiPreprocess: true,
      contextPack: true,
      noteGeneration: 'task',
      transcription: 'backend',
      ocr: true,
      regionScreenshot: true,
      backendPresets: true,
      models: true,
      roles: true,
      perToolApproval: true,
      sessionHistory: true,
      mcpTools: true,
    })
    expect(f.taskKinds).toHaveLength(4)
    expect(f.notes).toEqual([])
  })

  it('complete missing: no Tab completion', () => {
    expect(enabledFeatures(without('complete')).tabCompletion).toBe(false)
  })

  it('tasks missing: non-AI preprocessing only, notes in chat', () => {
    const f = enabledFeatures(without('tasks'))
    expect(f.aiPreprocess).toBe(false)
    expect(f.contextPack).toBe(false)
    expect(f.noteGeneration).toBe('chat')
    expect(f.taskKinds).toEqual([])
  })

  it('tasks partially present: each kind gates its own feature', () => {
    const only = (tasks: string[]): AgentCapabilitiesLike => ({ ...FULL, _meta: { folio: { version: 'v0', tasks } } })
    expect(enabledFeatures(only(['note']))).toMatchObject({ aiPreprocess: false, noteGeneration: 'task', contextPack: false })
    expect(enabledFeatures(only(['summarize']))).toMatchObject({ aiPreprocess: true, noteGeneration: 'chat' })
    expect(enabledFeatures(only(['context-pack']))).toMatchObject({ aiPreprocess: false, contextPack: true })
  })

  it('transcribe missing: existing subtitles only', () => {
    expect(enabledFeatures(without('transcribe')).transcription).toBe('subtitles-only')
  })

  it('ocr missing: scanned pages stay unrecognized', () => {
    expect(enabledFeatures(without('ocr')).ocr).toBe(false)
  })

  it('image prompt capability missing: no region screenshots', () => {
    const f = enabledFeatures({ ...FULL, promptCapabilities: { embeddedContext: true } })
    expect(f.regionScreenshot).toBe(false)
    expect(f.chat).toBe(true)
  })

  it('presets missing: workspace presets only', () => {
    expect(enabledFeatures(without('presets')).backendPresets).toBe(false)
  })

  it('toolPolicy missing: settings page can warn', () => {
    const f = enabledFeatures(without('toolPolicy'))
    expect(f.perToolApproval).toBe(false)
    expect(f.notes.join(' ')).toMatch(/per-tool approval/)
  })

  it.each(['stopped', 'crashed', 'starting'] as const)('backend %s: every AI feature is off', status => {
    const f = enabledFeatures(FULL, status)
    expect(f).toMatchObject({
      aiAvailable: false,
      chat: false,
      tabCompletion: false,
      aiPreprocess: false,
      regionScreenshot: false,
      perToolApproval: false,
      transcription: 'subtitles-only',
    })
    expect(f.notes).toHaveLength(1)
  })

  it('no capabilities yet is treated as stopped', () => {
    expect(enabledFeatures(undefined).aiAvailable).toBe(false)
    expect(enabledFeatures(null, 'crashed').notes[0]).toMatch(/crashed/)
  })

  it('a plain ACP agent gets chat only', () => {
    const f = enabledFeatures({ loadSession: true, promptCapabilities: { image: true } })
    expect(f).toMatchObject({
      aiAvailable: true,
      chat: true,
      workbenchExtension: false,
      tabCompletion: false,
      aiPreprocess: false,
      noteGeneration: 'chat',
      transcription: 'subtitles-only',
      ocr: false,
      backendPresets: false,
      models: false,
      perToolApproval: false,
      regionScreenshot: true,
    })
  })

  it('an unknown extension version is treated as chat only', () => {
    const f = enabledFeatures({ ..._clone(FULL), _meta: { folio: { version: 'v9', complete: true } } })
    expect(f.workbenchExtension).toBe(false)
    expect(f.tabCompletion).toBe(false)
    expect(f.notes.join(' ')).toMatch(/v9/)
  })
})

function _clone<T>(v: T): T {
  return structuredClone(v)
}
