import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TOOL_POLICY,
  buildSessionMeta,
  parseSessionMeta,
  resolveToolAction,
  toolPolicySchema,
} from '../src/index.ts'

describe('tool policy', () => {
  it('validates allow, ask and deny only', () => {
    expect(toolPolicySchema.safeParse({ read: 'allow', write: 'ask', bash: 'deny' }).success).toBe(true)
    expect(toolPolicySchema.safeParse({ read: 'maybe' }).success).toBe(false)
  })

  it('resolves exact rule, then *, then ask', () => {
    expect(resolveToolAction({ read: 'allow', '*': 'deny' }, 'read')).toBe('allow')
    expect(resolveToolAction({ read: 'allow', '*': 'deny' }, 'rm')).toBe('deny')
    expect(resolveToolAction({}, 'anything')).toBe('ask')
  })

  it('defaults follow §3.4: workbench tools and reads allow, writes and commands ask', () => {
    for (const t of [
      'folio_reader_state', 'folio_material_list', 'folio_material_search', 'folio_material_read', 'folio_capture_frame', 'folio_render_page',
      'mcp__folio__folio_reader_state', 'mcp__folio__folio_material_list', 'mcp__folio__folio_material_search', 'mcp__folio__folio_material_read', 'mcp__folio__folio_capture_frame',
      'read', 'glob', 'grep', 'working_directory', 'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
    ]) {
      expect(resolveToolAction(DEFAULT_TOOL_POLICY, t)).toBe('allow')
    }
    for (const t of ['write', 'edit', 'bash', 'mcp__folio__read', 'unknown-tool']) {
      expect(resolveToolAction(DEFAULT_TOOL_POLICY, t)).toBe('ask')
    }
  })

  it('applies * only to names that are not listed', () => {
    expect(resolveToolAction(DEFAULT_TOOL_POLICY, 'read')).toBe('allow')
    expect(resolveToolAction({ ...DEFAULT_TOOL_POLICY, '*': 'deny' }, 'read')).toBe('allow')
    expect(resolveToolAction({ ...DEFAULT_TOOL_POLICY, '*': 'deny' }, 'mcp__other__echo')).toBe('deny')
  })
})

describe('session/new _meta.folio', () => {
  it('round-trips tool policy, preset and workspace overrides', () => {
    const meta = buildSessionMeta({
      toolPolicy: { write: 'ask' },
      preset: 'tutor',
      presetOverrides: [{ kind: 'completion', id: 'notes', content: '---\nkind: completion\n---' }],
    })
    expect(Object.keys(meta)).toEqual(['folio'])
    expect(parseSessionMeta(meta).toolPolicy).toEqual({ write: 'ask' })
    expect(parseSessionMeta(meta).presetOverrides?.[0]?.id).toBe('notes')
    expect(parseSessionMeta(meta).preset).toBe('tutor')
  })

  it('tolerates missing or malformed _meta', () => {
    expect(parseSessionMeta(undefined)).toEqual({})
    expect(parseSessionMeta(null)).toEqual({})
    expect(parseSessionMeta({ folio: { toolPolicy: { read: 'sure' } } })).toEqual({})
    expect(parseSessionMeta({ other: 1 })).toEqual({})
  })
})
