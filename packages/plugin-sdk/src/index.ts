import { z } from 'zod'

export const PLUGIN_SCHEMA_VERSION = 1
export const FOLIO_HOST_VERSION = '0.1.0'

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/

export const pluginPermissionSchema = z.enum([
  'workspace:read',
  'workspace:write',
  'materials:read',
  'notes:read',
  'commands',
  'ui:panel',
  'ui:tab',
  'ui:statusbar',
  'ui:editorAction',
  'editor:extend',
  'media:extend',
  'reader:extend',
  'agent:mcpTool',
  'ui:widget',
  'storage',
  'network',
])
export type PluginPermission = z.infer<typeof pluginPermissionSchema>

export const PERMISSION_LABELS: Record<PluginPermission, string> = {
  'workspace:read': 'Read files in the current workspace (excluding .folio/ internals)',
  'workspace:write': 'Write files in the current workspace (subject to workspace trust and write guards)',
  'materials:read': 'Read video/book material indexes, transcripts, and outlines',
  'notes:read': 'Read note metadata, linked sources, and backlinks',
  commands: 'Register and run plugin commands in the Command Palette',
  'ui:panel': 'Add custom views to the Activity Bar and Side Panel',
  'ui:tab': 'Open custom plugin tabs in the editor area',
  'ui:statusbar': 'Display summary items in the Status Bar',
  'ui:editorAction': 'Add quick action buttons to the note toolbar',
  'editor:extend': 'Register CodeMirror 6 extensions, slash commands, and selection actions',
  'media:extend': 'Extend video player side tabs, subtitle row actions, and excerpt formatters',
  'reader:extend': 'Extend PDF/EPUB selection actions or register custom document readers',
  'agent:mcpTool': 'Register namespaced custom MCP tools for the Agent',
  'ui:widget': 'Register custom folio-widget templates for Agent and notes',
  storage: 'Read and write isolated local key-value storage (plugin-data)',
  network: 'Declare external network access (advisory for local trusted code plugins; not OS-blocked in-process)',
}

const safeRelativeEntrySchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    value =>
      value !== '.'
      && !value.startsWith('/')
      && !/^[A-Za-z]:/.test(value)
      && !value.includes('\\')
      && !value.includes('\0')
      && !value.split('/').includes('..'),
    'entry path must be a safe relative path inside the plugin directory',
  )

export const pluginCommandContributionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,63}$/),
  title: z.string().min(1).max(80),
  description: z.string().max(200).optional(),
  shortcut: z.string().max(40).optional(),
  /** Execution target: `'server'` invokes `plugins/command`, `'web'` invokes the web handler. */
  target: z.enum(['server', 'web']).default('web'),
})
export type PluginCommandContribution = z.infer<typeof pluginCommandContributionSchema>

export const pluginPanelContributionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/),
  title: z.string().min(1).max(40),
  icon: z.string().max(40).default('puzzle'),
})
export type PluginPanelContribution = z.infer<typeof pluginPanelContributionSchema>

export const pluginStatusBarContributionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/),
  title: z.string().min(1).max(40),
})
export type PluginStatusBarContribution = z.infer<typeof pluginStatusBarContributionSchema>

export const pluginEditorActionContributionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/),
  title: z.string().min(1).max(40),
  command: z.string().min(1).max(80),
  kinds: z.array(z.enum(['markdown', 'text'])).default(['markdown']),
})
export type PluginEditorActionContribution = z.infer<typeof pluginEditorActionContributionSchema>

export const pluginWidgetTemplateContributionSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,47}$/),
  title: z.string().min(1).max(60),
  hint: z.string().min(1).max(400),
})
export type PluginWidgetTemplateContribution = z.infer<typeof pluginWidgetTemplateContributionSchema>

export const pluginManifestSchema = z
  .object({
    schemaVersion: z.literal(PLUGIN_SCHEMA_VERSION),
    id: z.string().regex(PLUGIN_ID_RE, 'invalid plugin id'),
    name: z.string().min(1).max(80),
    version: z.string().regex(/^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/, 'version must be semver'),
    description: z.string().min(1).max(300),
    author: z.string().max(80).optional(),
    kind: z.enum(['declarative', 'code']),
    engines: z
      .object({
        folio: z.string().min(1).max(40).default('>=0.1.0'),
      })
      .default({ folio: '>=0.1.0' }),
    permissions: z.array(pluginPermissionSchema).default([]),
    entry: z
      .object({
        server: safeRelativeEntrySchema.optional(),
        web: safeRelativeEntrySchema.optional(),
        style: safeRelativeEntrySchema.optional(),
      })
      .optional(),
    contributes: z
      .object({
        commands: z.array(pluginCommandContributionSchema).default([]),
        panels: z.array(pluginPanelContributionSchema).default([]),
        statusBar: z.array(pluginStatusBarContributionSchema).default([]),
        editorActions: z.array(pluginEditorActionContributionSchema).default([]),
        presets: z.array(safeRelativeEntrySchema).default([]),
        widgetTemplates: z.array(pluginWidgetTemplateContributionSchema).default([]),
      })
      .default({ commands: [], panels: [], statusBar: [], editorActions: [], presets: [], widgetTemplates: [] }),
  })
  .superRefine((manifest, ctx) => {
    if (manifest.kind === 'declarative') {
      if (manifest.entry?.server !== undefined || manifest.entry?.web !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['entry'],
          message: 'declarative plugins cannot declare server or web JS entry points',
        })
      }
      if (manifest.permissions.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['permissions'],
          message: 'declarative plugins cannot request runtime permissions',
        })
      }
    } else if (manifest.entry?.server === undefined && manifest.entry?.web === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['entry'],
        message: 'code plugins must declare entry.server and/or entry.web',
      })
    }
    const seenCmds = new Set<string>()
    for (const cmd of manifest.contributes.commands) {
      if (seenCmds.has(cmd.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['contributes', 'commands'],
          message: `duplicate command id: ${cmd.id}`,
        })
      }
      seenCmds.add(cmd.id)
    }
  })

export type PluginManifest = z.infer<typeof pluginManifestSchema>

export type PluginEffectiveState =
  | 'active'
  | 'disabled'
  | 'inactive_untrusted'
  | 'incompatible'
  | 'error'

export interface PluginSnapshot {
  readonly id: string
  readonly manifest: PluginManifest
  readonly source: 'builtin' | 'managed' | 'link'
  readonly path: string
  readonly trustState: 'declarative' | 'trusted' | 'untrusted'
  readonly userEnabled: boolean
  readonly workspaceEnabled: boolean
  readonly effectiveState: PluginEffectiveState
  readonly compatible: boolean
  readonly compatibilityReason?: string
  readonly lastError?: string
  readonly hasServerEntry: boolean
  readonly hasWebEntry: boolean
  readonly hasStyleEntry: boolean
  readonly installedAt: string
}

export interface PluginLoadError {
  readonly path: string
  readonly message: string
}

export class PluginPermissionError extends Error {
  override readonly name = 'PluginPermissionError'
  readonly pluginId: string
  readonly permission: PluginPermission
  constructor(pluginId: string, permission: PluginPermission) {
    super(`Plugin "${pluginId}" lacks required permission "${permission}"`)
    this.pluginId = pluginId
    this.permission = permission
  }
}

/**
 * Simple semver compatibility check supporting `>=x.y.z`, `^x.y.z`, `~x.y.z`, `x.y.z`, or `*`.
 */
export function isFolioVersionCompatible(range: string, current: string = FOLIO_HOST_VERSION): { ok: boolean; reason?: string } {
  const trimmed = range.trim()
  if (trimmed === '' || trimmed === '*') return { ok: true }
  const parse = (v: string): [number, number, number] | null => {
    const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())
    if (!m) return null
    return [Number(m[1]), Number(m[2]), Number(m[3])]
  }
  const cmp = (a: [number, number, number], b: [number, number, number]): number =>
    a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] - b[2]

  const cur = parse(current)
  if (!cur) return { ok: true }

  if (trimmed.startsWith('>=')) {
    const req = parse(trimmed.slice(2))
    if (!req) return { ok: false, reason: `Invalid version range: ${trimmed}` }
    return cmp(cur, req) >= 0
      ? { ok: true }
      : { ok: false, reason: `Requires Folio ${trimmed} (current: ${current})` }
  }
  if (trimmed.startsWith('^')) {
    const req = parse(trimmed.slice(1))
    if (!req) return { ok: false, reason: `Invalid version range: ${trimmed}` }
    const upper: [number, number, number] =
      req[0] > 0 ? [req[0] + 1, 0, 0] : req[1] > 0 ? [0, req[1] + 1, 0] : [0, 0, req[2] + 1]
    return cmp(cur, req) >= 0 && cmp(cur, upper) < 0
      ? { ok: true }
      : { ok: false, reason: `Requires Folio ${trimmed} (current: ${current})` }
  }
  if (trimmed.startsWith('~')) {
    const req = parse(trimmed.slice(1))
    if (!req) return { ok: false, reason: `Invalid version range: ${trimmed}` }
    const upper: [number, number, number] = [req[0], req[1] + 1, 0]
    return cmp(cur, req) >= 0 && cmp(cur, upper) < 0
      ? { ok: true }
      : { ok: false, reason: `Requires Folio ${trimmed} (current: ${current})` }
  }
  const exact = parse(trimmed)
  if (!exact) return { ok: false, reason: `Invalid version range: ${trimmed}` }
  return cmp(cur, exact) === 0
    ? { ok: true }
    : { ok: false, reason: `Requires Folio ${trimmed} (current: ${current})` }
}
