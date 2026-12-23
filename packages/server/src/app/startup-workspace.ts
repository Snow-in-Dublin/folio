import { mkdir, mkdtemp, readFile, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { parseSettings } from '@folio/shared'
import type { HistoryStore } from '../workspace/history-store.ts'
import type { WorkspaceRegistry } from '../workspace/workspace-registry.ts'
import { resolveWorkspaceRoot } from '../workspace/workspace-switch.ts'
import type { ServerConfig } from './config.ts'

export interface StartupWorkspace {
  root: string
  trusted: boolean
  /** No workspace is open: the browser shows the Start page. */
  unbound: boolean
  /** Why the last workspace was not reopened, for the Start page. */
  unboundReason?: string
  /**
   * Empty folder that stands in for a workspace while unbound. Never exposed to the browser,
   * registered in history or trusted, and the agent never starts in it. Removed on stop.
   */
  placeholderDir?: string
}

export interface StartupWorkspaceSources {
  userSettingsFile: string
  history: HistoryStore
  registry: WorkspaceRegistry
}

/**
 * Picks the folder to serve at startup:
 *  - a folder in the config is used as is;
 *  - `resume` reopens the last active one, unless the user prefers the Start page. Being the last
 *    one does not make it trusted;
 *  - otherwise the server starts unbound.
 */
export async function resolveStartupWorkspace(
  config: ServerConfig,
  launchMode: NonNullable<ServerConfig['launchMode']>,
  sources: StartupWorkspaceSources,
): Promise<StartupWorkspace> {
  if (config.workspaceRoot !== undefined) {
    if (config.createWorkspace === true) await mkdir(config.workspaceRoot, { recursive: true })
    return { root: config.workspaceRoot, trusted: config.trustInitialWorkspace !== false, unbound: false }
  }
  if (launchMode !== 'resume') return startUnbound()

  const user = await readStartupSettings(sources.userSettingsFile)
  if (user.mode === 'home') return startUnbound('已设为启动时显示开始页')
  const last = await sources.history.getLastActiveWorkspace()
  if (last === undefined) return startUnbound()
  try {
    if (!(await stat(last.canonicalPath)).isDirectory()) return await startUnbound(`上次工作区不可用：${last.canonicalPath}`)
    const root = await resolveWorkspaceRoot(last.canonicalPath)
    const recorded = await sources.registry.read().catch(() => undefined)
    const known = recorded !== undefined && sources.registry.isTrusted(recorded.data, root)
    return { root, trusted: known || user.defaultTrust, unbound: false }
  } catch {
    return startUnbound(`上次工作区不可访问：${last.canonicalPath}`)
  }
}

async function startUnbound(reason?: string): Promise<StartupWorkspace> {
  const placeholderDir = await mkdtemp(path.join(tmpdir(), 'folio-unbound-'))
  return {
    root: placeholderDir,
    trusted: false,
    unbound: true,
    placeholderDir,
    ...(reason === undefined ? {} : { unboundReason: reason }),
  }
}

/** The settings store needs an open workspace, so the two values needed before that are read directly. */
async function readStartupSettings(file: string): Promise<{ mode?: 'resume' | 'home'; defaultTrust: boolean }> {
  try {
    const { settings } = parseSettings(await readFile(file, 'utf8'))
    const mode = settings.startup?.mode
    return { ...(mode === undefined ? {} : { mode }), defaultTrust: settings.workspace?.defaultTrust === true }
  } catch {
    return { defaultTrust: false }
  }
}
