import { FOLIO_DIR } from '@folio/shared'
import type { Workspace } from '../workspace/workspace.ts'
import type { ContextPackSnippet } from './context-pack.ts'

const MAX_ENTRIES = 40
const MAX_SNIPPET_CHARS = 1200

/** Openings of the workspace's Markdown notes, as background for completions and tasks. Unreadable files are left out. */
export async function loadWorkspaceSnippets(workspace: Workspace): Promise<readonly ContextPackSnippet[]> {
  const listing = await workspace.list('', { recursive: true }).catch(() => undefined)
  const snippets: ContextPackSnippet[] = []
  for (const entry of listing?.entries.slice(0, MAX_ENTRIES) ?? []) {
    if (entry.type !== 'file' || !/\.(?:md|markdown)$/i.test(entry.path)) continue
    if (entry.path.startsWith(`${FOLIO_DIR}/`)) continue
    const file = await workspace.read(entry.path, 'utf8').catch(() => undefined)
    if (file !== undefined) snippets.push({ source: entry.path, text: file.content.slice(0, MAX_SNIPPET_CHARS) })
  }
  return snippets
}
