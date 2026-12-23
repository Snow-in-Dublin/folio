import { z } from 'zod'

/**
 * Tool approval rules. One rule per tool name; `*` is the
 * fallback. Folio stores the rules, and the backend enforces them.
 */
export const toolActionSchema = z.enum(['allow', 'ask', 'deny'])
export type ToolAction = z.infer<typeof toolActionSchema>

export const toolPolicySchema = z.record(z.string().min(1), toolActionSchema)
export type ToolPolicy = z.infer<typeof toolPolicySchema>

/** Fallback for tools without an explicit rule and without `*`. */
export const FALLBACK_TOOL_ACTION: ToolAction = 'ask'

/**
 * Default policy: Folio tools and reads are allowed; writes and command
 * execution ask. Standard agent tool names (`read`, `write`, `edit`, `grep`).
 *
 * `*` applies only to names that are not listed. A listed name never falls through
 * to `*`, including a longer name that merely contains a listed one. Settings UI
 * must say so: a rule for `read` does not cover `mcp__server__read`.
 *
 * The `mcp__folio__*` entries are Folio's own MCP tools. Other MCP tools
 * are not listed, so they follow `*`.
 */
export const DEFAULT_TOOL_POLICY: Readonly<ToolPolicy> = Object.freeze({
  folio_reader_state: 'allow',
  folio_material_list: 'allow',
  folio_material_search: 'allow',
  folio_material_read: 'allow',
  folio_capture_frame: 'allow',
  folio_render_page: 'allow',
  folio_note_read: 'allow',
  folio_note_search: 'allow',
  folio_book_read: 'allow',
  folio_propose_note_edit: 'allow',
  'mcp__folio__folio_reader_state': 'allow',
  'mcp__folio__folio_material_list': 'allow',
  'mcp__folio__folio_material_search': 'allow',
  'mcp__folio__folio_material_read': 'allow',
  'mcp__folio__folio_capture_frame': 'allow',
  'mcp__folio__folio_render_page': 'allow',
  'mcp__folio__folio_note_read': 'allow',
  'mcp__folio__folio_note_search': 'allow',
  'mcp__folio__folio_book_read': 'allow',
  'mcp__folio__folio_propose_note_edit': 'allow',
  read: 'allow',
  glob: 'allow',
  grep: 'allow',
  working_directory: 'allow',
  list_mcp_resources: 'allow',
  list_mcp_resource_templates: 'allow',
  read_mcp_resource: 'allow',
  mcp: 'allow',
  write: 'ask',
  edit: 'ask',
  bash: 'ask',
  '*': 'ask',
})

/**
 * Effective action for a tool: the exact listed name, otherwise `*`, otherwise
 * `FALLBACK_TOOL_ACTION`. `*` does not apply to a name that is listed.
 */
export function resolveToolAction(policy: Readonly<ToolPolicy>, toolName: string): ToolAction {
  const direct = Object.hasOwn(policy, toolName) ? policy[toolName] : undefined
  const wildcard = Object.hasOwn(policy, '*') ? policy['*'] : undefined
  return direct ?? wildcard ?? FALLBACK_TOOL_ACTION
}
