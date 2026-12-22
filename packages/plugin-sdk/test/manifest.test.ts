import { describe, expect, it } from 'vitest'
import { isFolioVersionCompatible, pluginManifestSchema } from '../src/index.ts'

describe('@folio/plugin-sdk manifest & version compatibility', () => {
  it('validates declarative, web-only code, and full-stack code plugin manifests', () => {
    const manifests = [
      {
        schemaVersion: 1,
        id: 'sample.declarative',
        name: 'Sample Presets',
        version: '1.0.0',
        description: 'Declarative presets plugin',
        kind: 'declarative',
        engines: { folio: '>=0.1.0' },
        permissions: [],
        contributes: { presets: ['./presets/chat/focus.md'] },
      },
      {
        schemaVersion: 1,
        id: 'sample.web-panel',
        name: 'Sample Web Panel',
        version: '1.0.0',
        description: 'Web-only code plugin',
        kind: 'code',
        engines: { folio: '>=0.1.0' },
        permissions: ['commands', 'ui:panel', 'ui:statusbar', 'storage'],
        entry: { web: './web/index.js', style: './web/style.css' },
        contributes: {
          commands: [{ id: 'open', title: 'Open Panel', target: 'web' }],
          panels: [{ id: 'main', title: 'Panel', icon: 'puzzle' }],
        },
      },
      {
        schemaVersion: 1,
        id: 'sample.fullstack',
        name: 'Sample Exporter',
        version: '1.0.0',
        description: 'Server and web plugin',
        kind: 'code',
        engines: { folio: '>=0.1.0' },
        permissions: ['workspace:read', 'materials:read', 'commands', 'ui:editorAction'],
        entry: { server: './server/index.js', web: './web/index.js' },
        contributes: {
          commands: [{ id: 'export', title: 'Export', target: 'web' }],
        },
      },
    ]
    for (const raw of manifests) {
      const parsed = pluginManifestSchema.safeParse(raw)
      expect(parsed.success, `${raw.id}: ${JSON.stringify(parsed.error?.issues)}`).toBe(true)
    }
  })

  it('rejects declarative plugins with JS entries or permissions', () => {
    const res = pluginManifestSchema.safeParse({
      schemaVersion: 1,
      id: 'bad.declarative',
      name: 'Bad',
      version: '1.0.0',
      description: 'Should fail',
      kind: 'declarative',
      permissions: ['workspace:read'],
      entry: { web: './web/index.js' },
    })
    expect(res.success).toBe(false)
  })

  it('rejects path traversal in entry points and duplicate command ids', () => {
    expect(
      pluginManifestSchema.safeParse({
        schemaVersion: 1,
        id: 'bad.path',
        name: 'Bad',
        version: '1.0.0',
        description: 'Traversal',
        kind: 'code',
        entry: { server: '../escape.js' },
      }).success,
    ).toBe(false)

    expect(
      pluginManifestSchema.safeParse({
        schemaVersion: 1,
        id: 'bad.cmd',
        name: 'Bad',
        version: '1.0.0',
        description: 'Dup cmd',
        kind: 'code',
        entry: { web: './web/index.js' },
        contributes: {
          commands: [
            { id: 'dup', title: 'A' },
            { id: 'dup', title: 'B' },
          ],
        },
      }).success,
    ).toBe(false)
  })

  it('checks semver compatibility ranges', () => {
    expect(isFolioVersionCompatible('>=0.1.2', '0.1.2').ok).toBe(true)
    expect(isFolioVersionCompatible('>=0.2.0', '0.1.2').ok).toBe(false)
    expect(isFolioVersionCompatible('^0.1.0', '0.1.9').ok).toBe(true)
    expect(isFolioVersionCompatible('^0.1.0', '0.2.0').ok).toBe(false)
    expect(isFolioVersionCompatible('~0.1.2', '0.1.5').ok).toBe(true)
    expect(isFolioVersionCompatible('~0.1.2', '0.2.0').ok).toBe(false)
    expect(isFolioVersionCompatible('0.1.2', '0.1.2').ok).toBe(true)
  })
})
