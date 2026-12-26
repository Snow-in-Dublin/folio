import { sameStamp } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import type { GatewayMethod, GatewayParams, GatewayResult, WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { basename } from '../lib/files.ts'
import type { DocumentStore } from '../state/documents.ts'
import { allTabs, presetIdOfTab } from '../state/editorGroups.ts'
import type { EditorGroupsState } from '../state/editorGroups.ts'
import type { ConfirmOptions } from '../ui/Confirm.tsx'

export interface SwitchClient {
  request<M extends GatewayMethod>(method: M, params: GatewayParams<M>): Promise<GatewayResult<M>>
}

export interface PlannedDiscardItem {
  path: string
  entryId: number
  text: string | undefined
}

export interface SwitchWorkspaceDeps {
  client: SwitchClient
  targetPath: string
  sourceStamp: WorkspaceStamp | null
  currentWorkspaceId: string | null
  getEditor: () => EditorGroupsState
  docs: DocumentStore
  confirm(options: ConfirmOptions): Promise<'confirm' | 'secondary' | 'cancel'>
  saveTab(tab: string): Promise<boolean>
  /** Flushes dirty plugin state while the source workspace is still active; returning false aborts switch. */
  beforeOpenFlush?: (sourceStamp: WorkspaceStamp) => Promise<boolean>
  onBeforeOpen?: (discarded: readonly PlannedDiscardItem[], sourceStamp: WorkspaceStamp, targetPath: string) => void
  onOpenFailed?: (sourceStamp: WorkspaceStamp) => void
  onAfterOpen?: (opened: GatewayResult<'workspace/open'>) => void
}

export type SwitchOutcome =
  | { status: 'same_workspace' }
  | { status: 'cancelled' }
  | { status: 'aborted'; reason: 'dirty' | 'conflict' | 'stale' | 'error'; error?: unknown }
  | { status: 'opened'; result: GatewayResult<'workspace/open'> }

/**
 * Staged workspace switch:
 * 1. Validate target and short-circuit on same workspaceId (no dirty prompts, no closed tabs).
 * 2. Collect save/discard/cancel decisions for ALL dirty tabs without mutating layout.
 * 3. Execute chosen saves and re-verify live editor tabs, discarded text snapshots, and source stamp.
 * 4. Request `workspace/open` with source stamp; target layout is loaded by the `hello` handler.
 */
export async function switchWorkspace(deps: SwitchWorkspaceDeps): Promise<SwitchOutcome> {
  const { client, targetPath, sourceStamp, currentWorkspaceId, getEditor, docs, confirm, saveTab } = deps

  let validated: GatewayResult<'workspace/validate'>
  try {
    validated = await client.request('workspace/validate', { path: targetPath })
  } catch (error) {
    return { status: 'aborted', reason: 'error', error }
  }

  if (currentWorkspaceId !== null && validated.workspaceId === currentWorkspaceId) {
    return { status: 'same_workspace' }
  }

  if (sourceStamp === null || !sameStamp(docs.workspaceStamp, sourceStamp)) {
    return { status: 'aborted', reason: 'stale', error: new GatewayRequestError('stale_workspace', 'workspace is not bound') }
  }

  const tabs = allTabs(getEditor())
  const decisions = new Map<string, 'save' | 'discard'>()
  const discardSnapshots = new Map<string, string | undefined>()
  const entryIds = new Map<string, number>()

  for (const tab of tabs) {
    const entry = docs.get(tab)
    if (entry?.dirty !== true) continue
    entryIds.set(tab, entry.entryId)
    const pid = presetIdOfTab(tab)
    const displayName = pid !== undefined ? t('tab.preset', { name: docs.getPreset(pid)?.info.name ?? pid }) : basename(tab)
    const choice = await confirm({
      title: t('editor.dirtyClose.title'),
      message: t('editor.dirtyClose.message', { name: displayName }),
      confirmLabel: t('editor.dirtyClose.save'),
      secondaryLabel: t('editor.dirtyClose.discard'),
    })
    if (choice === 'cancel') return { status: 'cancelled' }
    if (choice === 'confirm') {
      decisions.set(tab, 'save')
    } else {
      decisions.set(tab, 'discard')
      discardSnapshots.set(tab, docs.getText(tab))
    }
  }

  for (const [tab, action] of decisions) {
    if (action !== 'save') continue
    if (!sameStamp(docs.workspaceStamp, sourceStamp) || docs.get(tab)?.entryId !== entryIds.get(tab)) {
      return { status: 'aborted', reason: 'stale' }
    }
    const ok = await saveTab(tab)
    if (!ok || docs.get(tab)?.dirty === true) {
      return { status: 'aborted', reason: 'conflict' }
    }
  }

  // Re-verify against latest open tabs, discarded text snapshots, and active stamp.
  for (const tab of allTabs(getEditor())) {
    const entry = docs.get(tab)
    if (entry?.dirty === true) {
      const decision = decisions.get(tab)
      if (decision !== 'discard') return { status: 'aborted', reason: 'dirty' }
      if (docs.getText(tab) !== discardSnapshots.get(tab)) return { status: 'aborted', reason: 'dirty' }
    }
  }
  if (!sameStamp(docs.workspaceStamp, sourceStamp)) {
    return { status: 'aborted', reason: 'stale' }
  }

  if (deps.beforeOpenFlush !== undefined) {
    const flushed = await deps.beforeOpenFlush(sourceStamp)
    if (!flushed) return { status: 'aborted', reason: 'dirty' }
    if (!sameStamp(docs.workspaceStamp, sourceStamp)) {
      return { status: 'aborted', reason: 'stale' }
    }
  }

  const discarded: PlannedDiscardItem[] = [...decisions.entries()]
    .filter(([, act]) => act === 'discard')
    .map(([path]) => ({ path, entryId: entryIds.get(path)!, text: discardSnapshots.get(path) }))
  deps.onBeforeOpen?.(discarded, sourceStamp, validated.path)

  let opened: GatewayResult<'workspace/open'>
  try {
    opened = await client.request('workspace/open', { ...sourceStamp, path: validated.path })
  } catch (error) {
    deps.onOpenFailed?.(sourceStamp)
    if (error instanceof GatewayRequestError && error.code === 'stale_workspace') {
      return { status: 'aborted', reason: 'stale', error }
    }
    return { status: 'aborted', reason: 'error', error }
  }

  deps.onAfterOpen?.(opened)
  return { status: 'opened', result: opened }
}
