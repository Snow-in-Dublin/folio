import { parseDocument, stringify } from 'yaml'
import { z } from 'zod'
import { ALL_DRIVER_IDS, DEFAULT_TOOL_POLICY, MODEL_ROLES, resolveToolAction } from '@folio/protocol'
import type { ModelRole, ToolAction, ToolPolicy } from '@folio/protocol'
import { isPlainObject } from './plain-object.ts'

/** What a tool may do without asking. Unknown keys are kept so a newer backend's tools still round-trip. */
export const toolPolicyActionSchema = z.enum(['allow', 'ask', 'deny'])

export const completionScopeSchema = z.enum(['note', 'study', 'linked', 'workspace'])
export type CompletionScope = z.infer<typeof completionScopeSchema>
export const completionModeSchema = z.enum(['auto', 'manual'])
export type CompletionMode = z.infer<typeof completionModeSchema>
export const completionLengthSchema = z.enum(['short', 'medium', 'long', 'custom'])
export type CompletionLength = z.infer<typeof completionLengthSchema>
export const COMPLETION_CUSTOM_TOKENS_MIN = 32
export const COMPLETION_CUSTOM_TOKENS_MAX = 4096

export interface CompletionSettings {
  readonly enabled: boolean
  readonly mode: CompletionMode
  readonly scope: CompletionScope
  readonly length: CompletionLength
  readonly customMaxTokens?: number
  readonly debounceMs: number
  readonly inMathAndCode: boolean
}

export const DEFAULT_COMPLETION_SETTINGS: CompletionSettings = Object.freeze({
  enabled: false,
  mode: 'manual',
  scope: 'study',
  length: 'short',
  debounceMs: 450,
  inMathAndCode: true,
})

export function resolveCompletionSettings(raw?: Partial<CompletionSettings> | null): CompletionSettings {
  const customMaxTokens =
    typeof raw?.customMaxTokens === 'number' && Number.isFinite(raw.customMaxTokens)
      ? Math.max(COMPLETION_CUSTOM_TOKENS_MIN, Math.min(COMPLETION_CUSTOM_TOKENS_MAX, Math.round(raw.customMaxTokens)))
      : undefined
  return {
    enabled: raw?.enabled === true,
    mode: raw?.mode === 'auto' ? 'auto' : 'manual',
    scope:
      raw?.scope === 'note' || raw?.scope === 'study' || raw?.scope === 'linked' || raw?.scope === 'workspace'
        ? raw.scope
        : DEFAULT_COMPLETION_SETTINGS.scope,
    length:
      raw?.length === 'short' || raw?.length === 'medium' || raw?.length === 'long' || raw?.length === 'custom'
        ? raw.length
        : DEFAULT_COMPLETION_SETTINGS.length,
    ...(customMaxTokens === undefined ? {} : { customMaxTokens }),
    debounceMs:
      typeof raw?.debounceMs === 'number' && Number.isFinite(raw.debounceMs)
        ? Math.max(150, Math.min(2000, Math.round(raw.debounceMs)))
        : DEFAULT_COMPLETION_SETTINGS.debounceMs,
    inMathAndCode: raw?.inMathAndCode !== false,
  }
}

const roleMapSchema = z.partialRecord(z.enum(MODEL_ROLES), z.string())

/**
 * One settings file, user or workspace. Every field is optional: a missing file
 * and a missing key both mean "no opinion". Unknown keys are dropped from the
 * typed view (`parseSettings`) but kept in the raw document so a rewrite does
 * not lose them.
 */
export const settingsSchema = z.looseObject({
  backend: z
    .looseObject({
      /** Selected agent driver (`codex` default, `agy` via official bridge, `mock` dev/test only). User scope only. */
      driver: z.enum(ALL_DRIVER_IDS).optional(),
      /** Optional path override for the user-installed `agy` executable. User scope only. */
      agyPath: z.string().optional(),
      /** Legacy backend command retained for migration notice (never executed automatically over driver choice). */
      command: z.string().optional(),
    })
    .optional(),
  /** Opening an unknown folder trusts it immediately. Default off. User scope only. */
  workspace: z.looseObject({ defaultTrust: z.boolean().optional() }).optional(),
  /** Cold-start preference: resume last workspace or open Start page. User scope only. */
  startup: z.looseObject({ mode: z.enum(['resume', 'home']).optional() }).optional(),
  /** User-scope UI appearance and language preferences. User scope only. */
  ui: z
    .looseObject({
      theme: z.enum(['light', 'dark']).optional(),
      locale: z.enum(['zh-CN', 'en-US']).optional(),
    })
    .optional(),
  /** Per-video default conversation behavior & optional local read-only copy. User scope only. */
  videoChat: z
    .looseObject({
      autoSwitch: z.boolean().optional(),
      localTranscriptCopy: z.boolean().optional(),
    })
    .optional(),
  /** Editor preferences (autosave cadence, width, view mode). User scope only. */
  editor: z
    .looseObject({
      autoSave: z.enum(['1s', '3s', 'blur', 'off']).optional(),
      wideMode: z.boolean().optional(),
      viewMode: z.enum(['edit', 'preview']).optional(),
    })
    .optional(),
  /** Agent chat preferences (e.g. attach active reader context). User scope only. */
  agent: z
    .looseObject({
      attachReader: z.boolean().optional(),
    })
    .optional(),
  /** Editor AI Tab completion preferences (default disabled). */
  completion: z
    .looseObject({
      enabled: z.boolean().optional(),
      mode: completionModeSchema.optional(),
      scope: completionScopeSchema.optional(),
      length: completionLengthSchema.optional(),
      customMaxTokens: z.number().int().min(COMPLETION_CUSTOM_TOKENS_MIN).max(COMPLETION_CUSTOM_TOKENS_MAX).optional(),
      debounceMs: z.number().int().min(150).max(2000).optional(),
      inMathAndCode: z.boolean().optional(),
    })
    .optional(),
  /** Whisper-compatible HTTP API for transcribing videos without subtitles. User scope only. */
  asr: z
    .looseObject({
      baseUrl: z.string().optional(),
      apiKey: z.string().optional(),
      model: z.string().optional(),
      language: z.string().optional(),
    })
    .optional(),
  toolPolicy: z.record(z.string(), toolPolicyActionSchema).optional(),
  /** Legacy global model roles (still read as fallback when driver-specific roles are absent). */
  modelRoles: roleMapSchema.optional(),
  /** Per-driver model roles keyed by driverId (`codex`, `agy`, ...). */
  driverRoles: z.record(z.string(), roleMapSchema).optional(),
  privacy: z
    .looseObject({
      sessionLog: z.boolean().optional(),
      pluginInventory: z.boolean().optional(),
    })
    .optional(),
})
export type Settings = z.infer<typeof settingsSchema>

/** The privacy switches as the backend process sees them. Both default off. */
export interface PrivacySettings {
  sessionLog: boolean
  pluginInventory: boolean
}

export const DEFAULT_PRIVACY: PrivacySettings = Object.freeze({ sessionLog: false, pluginInventory: false })

export const EMPTY_SETTINGS: Settings = Object.freeze({})

/** Set on the backend process only when the switch is on; unset means off. */
export const PRIVACY_ENV = {
  sessionLog: 'FOLIO_PRIVACY_SESSION_LOG',
  pluginInventory: 'FOLIO_PRIVACY_PLUGIN_INVENTORY',
} as const

export class SettingsParseError extends Error {
  override readonly name = 'SettingsParseError'
}

/**
 * Deep-merges plain objects; arrays and everything else are replaced whole.
 * `over` wins. `undefined` in `over` does not erase a key (a patch omits what it does not change).
 */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (Array.isArray(over)) return over.slice()
  if (isPlainObject(base) && isPlainObject(over)) {
    const out: Record<string, unknown> = { ...base }
    for (const [key, value] of Object.entries(over)) {
      if (value === undefined) continue
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      out[key] = Object.hasOwn(base, key) ? deepMerge(base[key], value) : structuredClone(value)
    }
    return out
  }
  return structuredClone(over)
}

const TIGHTEN: Record<ToolAction, number> = { allow: 0, ask: 1, deny: 2 }

/**
 * A workspace file comes from a folder the user opened, so it may only tighten policy.
 * `backend.command` is never taken from it. `toolPolicy` may move a tool toward deny
 * (`allow` → `ask` → `deny`) compared with the built-in default plus the user layer,
 * never the other way. `privacy` may not be turned on. Loosening entries are dropped
 * and reported. `modelRoles` is not a safety switch and still overrides.
 */
export function constrainWorkspaceSettings(workspace: Settings, user: Settings = EMPTY_SETTINGS): { settings: Settings; errors: string[] } {
  const errors: string[] = []
  const settings: Settings = {}
  const userPolicy: ToolPolicy = { ...DEFAULT_TOOL_POLICY, ...user.toolPolicy }
  if (workspace.backend?.command !== undefined && workspace.backend.command.trim() !== '') {
    errors.push('工作区设置不能指定后端命令，请在用户设置里配置')
  }
  if (workspace.backend?.driver !== undefined) {
    errors.push('工作区设置不能指定 Agent 驱动，请在用户设置里配置')
  }
  if (workspace.backend?.agyPath !== undefined && workspace.backend.agyPath.trim() !== '') {
    errors.push('工作区设置不能指定 agy 可执行路径，请在用户设置里配置')
  }
  if (workspace.workspace?.defaultTrust !== undefined) {
    errors.push('工作区设置不能指定新文件夹的默认信任，请在用户设置里配置')
  }
  if (workspace.startup?.mode !== undefined) {
    errors.push('工作区设置不能指定启动偏好，请在用户设置里配置')
  }
  if (workspace.ui?.theme !== undefined || workspace.ui?.locale !== undefined) {
    errors.push('工作区设置不能修改界面外观或语言，请在用户设置里配置')
  }
  if (workspace.videoChat?.autoSwitch !== undefined || workspace.videoChat?.localTranscriptCopy !== undefined) {
    errors.push('工作区设置不能修改视频对话偏好，请在用户设置里配置')
  }
  if (
    workspace.editor?.autoSave !== undefined
    || workspace.editor?.wideMode !== undefined
    || workspace.editor?.viewMode !== undefined
  ) {
    errors.push('工作区设置不能修改编辑器偏好，请在用户设置里配置')
  }
  if (workspace.agent?.attachReader !== undefined) {
    errors.push('工作区设置不能修改 Agent 交互偏好，请在用户设置里配置')
  }
  if (workspace.toolPolicy !== undefined) {
    const kept: Record<string, ToolAction> = {}
    for (const [tool, action] of Object.entries(workspace.toolPolicy)) {
      const baseline = resolveToolAction(userPolicy, tool)
      if (TIGHTEN[action] >= TIGHTEN[baseline]) kept[tool] = action
      else errors.push(`工作区设置不能放宽工具审批：${tool} 不能从 ${baseline} 改为 ${action}`)
    }
    if (Object.keys(kept).length > 0) settings.toolPolicy = kept
  }
  if (workspace.modelRoles !== undefined) settings.modelRoles = { ...workspace.modelRoles }
  if (workspace.driverRoles !== undefined) settings.driverRoles = structuredClone(workspace.driverRoles)
  if (workspace.privacy !== undefined) {
    const privacy: NonNullable<Settings['privacy']> = {}
    if (workspace.privacy.sessionLog === true) errors.push('工作区设置不能打开隐私开关 sessionLog')
    else if (workspace.privacy.sessionLog === false) privacy.sessionLog = false
    if (workspace.privacy.pluginInventory === true) errors.push('工作区设置不能打开隐私开关 pluginInventory')
    else if (workspace.privacy.pluginInventory === false) privacy.pluginInventory = false
    if (Object.keys(privacy).length > 0) settings.privacy = privacy
  }
  return { settings, errors }
}

/** User settings underneath, workspace settings on top. The workspace layer is tightened against the user layer first. */
export function mergeSettings(user: Settings, workspace: Settings): Settings {
  return settingsSchema.parse(deepMerge(user, constrainWorkspaceSettings(workspace, user).settings))
}

/** Reads one settings document. An empty string is empty settings. Throws `SettingsParseError` on bad YAML or a bad shape. */
export function parseSettings(text: string): { settings: Settings; raw: Record<string, unknown> } {
  let doc: ReturnType<typeof parseDocument>
  try {
    doc = parseDocument(text)
  } catch (error) {
    throw new SettingsParseError(error instanceof Error ? error.message : String(error))
  }
  if (doc.errors.length > 0) {
    throw new SettingsParseError(doc.errors.map(e => e.message).join('; '))
  }
  const json: unknown = doc.toJSON()
  if (json == null) return { settings: {}, raw: {} }
  if (!isPlainObject(json)) throw new SettingsParseError('settings file must be a YAML mapping')
  const parsed = settingsSchema.safeParse(json)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    const where = issue?.path.map(String).join('.') || '(root)'
    throw new SettingsParseError(`${where}: ${issue?.message ?? 'invalid settings'}`)
  }
  return { settings: parsed.data, raw: json }
}

/** Applies a partial settings document onto a raw file, keeping keys the schema does not know. */
export function applySettingsPatch(raw: Record<string, unknown>, patch: Settings): Record<string, unknown> {
  return deepMerge(raw, settingsSchema.parse(patch)) as Record<string, unknown>
}

/** YAML text for a settings document. A trailing newline is included. */
export function stringifySettings(value: Record<string, unknown>): string {
  return stringify(value)
}

/** Effective privacy: omitted switches are off. */
export function effectivePrivacy(settings: Settings): PrivacySettings {
  return {
    sessionLog: settings.privacy?.sessionLog ?? DEFAULT_PRIVACY.sessionLog,
    pluginInventory: settings.privacy?.pluginInventory ?? DEFAULT_PRIVACY.pluginInventory,
  }
}

/**
 * Environment entries for the backend child. Only switches that are on are set
 * (`1`); the rest are absent, which the backend reads as off.
 */
export function privacyEnv(privacy: PrivacySettings): Record<string, string> {
  const env: Record<string, string> = {}
  if (privacy.sessionLog) env[PRIVACY_ENV.sessionLog] = '1'
  if (privacy.pluginInventory) env[PRIVACY_ENV.pluginInventory] = '1'
  return env
}

/** Models the bundled forwarder route lists when the user has not chosen any. */
export type ModelRoleMap = Partial<Record<ModelRole, string>>
