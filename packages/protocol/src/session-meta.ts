import { z } from 'zod'
import { FOLIO_META_KEY } from './constants.ts'
import { presetOverrideSchema } from './common.ts'
import { toolPolicySchema } from './tool-policy.ts'
import type { ToolPolicy } from './tool-policy.ts'
import type { PresetOverride } from './common.ts'

/**
 * `session/new` `_meta.folio` (architecture §3.2, §3.5, §8): tool approval
 * rules, the initial preset and the workspace preset overrides.
 */
export const sessionMetaSchema = z.object({
  toolPolicy: toolPolicySchema.optional(),
  /** Initial value of the `preset` config option. */
  preset: z.string().min(1).optional(),
  /** Workspace files from `.folio/presets/`, applied over the backend presets of the same id. */
  presetOverrides: z.array(presetOverrideSchema).optional(),
})
export type SessionMeta = z.infer<typeof sessionMetaSchema>

export interface SessionMetaInput {
  toolPolicy?: ToolPolicy
  preset?: string
  presetOverrides?: PresetOverride[]
}

/** Wraps the data in the `_meta` object to put on a `session/new` request. */
export function buildSessionMeta(input: SessionMetaInput): { folio: SessionMeta } {
  return { [FOLIO_META_KEY]: sessionMetaSchema.parse(input) }
}

/** Reads `_meta.folio` of a `session/new` request; malformed data yields `{}`. */
export function parseSessionMeta(meta: unknown): SessionMeta {
  if (meta === null || typeof meta !== 'object') return {}
  const parsed = sessionMetaSchema.safeParse((meta as Record<string, unknown>)[FOLIO_META_KEY])
  return parsed.success ? parsed.data : {}
}
