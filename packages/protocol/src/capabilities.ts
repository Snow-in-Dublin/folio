import { z } from 'zod'
import { FOLIO_META_KEY, FOLIO_PROTOCOL_VERSION } from './constants.ts'
import { taskKindSchema } from './common.ts'
import type { TaskKind } from './common.ts'

/**
 * `agentCapabilities._meta.folio` (architecture §3.1). Every flag is
 * optional on the wire: a missing flag means "not supported".
 */
export const workbenchCapabilitiesSchema = z.object({
  /** Version of the workbench extension. Currently `v0`. */
  version: z.string(),
  complete: z.boolean().optional(),
  /** `_folio/task` kinds the backend can run. Unknown kinds are dropped. */
  tasks: z.array(z.string()).optional(),
  transcribe: z.boolean().optional(),
  ocr: z.boolean().optional(),
  presets: z.boolean().optional(),
  models: z.boolean().optional(),
  /** `_folio/roles/set` is implemented (requires `models`). */
  roles: z.boolean().optional(),
  toolPolicy: z.boolean().optional(),
})
export type WorkbenchCapabilities = z.infer<typeof workbenchCapabilitiesSchema>

/**
 * The part of ACP's `AgentCapabilities` the workbench looks at, kept
 * structural so that this package does not depend on the ACP SDK. Unknown keys
 * are preserved.
 */
export const agentCapabilitiesSchema = z.looseObject({
  loadSession: z.boolean().optional(),
  promptCapabilities: z
    .looseObject({
      image: z.boolean().optional(),
      audio: z.boolean().optional(),
      embeddedContext: z.boolean().optional(),
    })
    .optional(),
  mcpCapabilities: z.looseObject({ http: z.boolean().optional(), sse: z.boolean().optional() }).optional(),
  sessionCapabilities: z.looseObject({}).optional(),
  _meta: z.looseObject({ [FOLIO_META_KEY]: z.unknown().optional() }).nullish(),
})
export type AgentCapabilitiesLike = z.infer<typeof agentCapabilitiesSchema>

/** Builds the `agentCapabilities` object an agent returns from `initialize`. */
export function buildAgentCapabilities(
  folio: Omit<WorkbenchCapabilities, 'version'> & { version?: string },
  base: Omit<AgentCapabilitiesLike, '_meta'> = {},
): AgentCapabilitiesLike & { _meta: { folio: WorkbenchCapabilities } } {
  return {
    ...base,
    _meta: { [FOLIO_META_KEY]: { ...folio, version: folio.version ?? FOLIO_PROTOCOL_VERSION } },
  }
}

/** Reads the workbench block out of `agentCapabilities`; `undefined` when absent or malformed. */
export function parseWorkbenchCapabilities(
  agentCapabilities: unknown,
): WorkbenchCapabilities | undefined {
  const caps = agentCapabilitiesSchema.safeParse(agentCapabilities)
  if (!caps.success) return undefined
  const block = workbenchCapabilitiesSchema.safeParse(caps.data._meta?.[FOLIO_META_KEY])
  return block.success ? block.data : undefined
}

/** Narrows a list of strings to the `_folio/task` kinds this protocol version knows. */
export function knownTaskKinds(tasks: readonly string[] | undefined): TaskKind[] {
  const out: TaskKind[] = []
  for (const t of tasks ?? []) {
    const parsed = taskKindSchema.safeParse(t)
    if (parsed.success && !out.includes(parsed.data)) out.push(parsed.data)
  }
  return out
}
