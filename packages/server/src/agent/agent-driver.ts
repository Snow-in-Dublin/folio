import { accessSync, constants as fsConstants } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AcpProtocolVersion } from '@folio/protocol'
import { envAllowlistForDriver } from './backend-process.ts'

export class UnknownDriverError extends Error {
  override readonly name = 'UnknownDriverError'
  readonly driverId: string
  constructor(driverId: string) {
    super(`未知的 Agent 驱动：${driverId}（仅支持 codex 或 agy）`)
    this.driverId = driverId
  }
}

export interface AgentDriverContext {
  readonly cwd: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Record<string, string | undefined>
  readonly preferredProtocol?: AcpProtocolVersion | 'auto'
  /** Optional user-installed `agy` binary path for the `agy` driver. */
  readonly agyPath?: string
  /** Optional private persistent state directory for `folio-agy-bridge`. */
  readonly bridgeStateDir?: string
  /** Optional extra flag for `folio-agy-bridge` systemPrompt opt-in (default false). */
  readonly enableAgySystemPromptAppend?: boolean
  /** Optional isolated config overrides for background learning tasks. */
  readonly purpose?: 'chat' | 'completion' | 'task'
}

export interface AgentDriverLaunch {
  readonly driverId: string
  readonly command: string
  readonly args: readonly string[]
  readonly env?: Record<string, string | undefined>
  readonly envAllowlist?: readonly string[]
  readonly cwd?: string
  readonly preferredProtocol: AcpProtocolVersion | 'auto'
  /** True when the driver expects the peer strictly on ACP v2 (never downgrade to v1). */
  readonly strictV2?: boolean
}

/**
 * Pluggable AI backend driver contract (Folio ACP v2).
 *
 * Production drivers (`codex`, `agy`) strictly require ACP v2 on the wire between Folio
 * and the driver process.
 */
export interface AgentDriver {
  readonly id: string
  readonly label: string
  readonly description: string
  readonly supportedProtocols: readonly AcpProtocolVersion[]
  readonly requiresCliLogin?: boolean
  resolveLaunch(context: AgentDriverContext): Promise<AgentDriverLaunch> | AgentDriverLaunch
}

function resolveCodexAcpEntry(): string {
  const require = createRequire(import.meta.url)
  return require.resolve('@agentclientprotocol/codex-acp/dist/index.js')
}

function hasBundledCodex(): boolean {
  try {
    const require = createRequire(import.meta.url)
    require.resolve('@openai/codex/bin/codex.js')
    return true
  } catch {
    return false
  }
}

export function findExecutableOnPath(name: string, pathEnv: string | undefined = process.env['PATH']): string | undefined {
  const dirs = (pathEnv ?? '').split(path.delimiter).filter(Boolean)
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : ['']
  for (const dir of dirs) {
    for (const suffix of suffixes) {
      const candidate = path.join(dir, name + suffix)
      try {
        accessSync(candidate, fsConstants.X_OK)
        return candidate
      } catch {
        // keep looking
      }
    }
  }
  return undefined
}

function resolveAgyBridgeEntry(): { file: string; args: string[] } {
  const file = fileURLToPath(import.meta.resolve('@folio/agy-bridge/bin'))
  return {
    file,
    args: file.endsWith('.ts') ? ['--conditions=@folio/source', file] : [file],
  }
}

/** Official Codex ACP v2 adapter (`@agentclientprotocol/codex-acp`), spawning the user-installed `codex` CLI. */
export const codexDriver: AgentDriver = {
  id: 'codex',
  label: 'Codex (ACP v2)',
  description: '通过 @agentclientprotocol/codex-acp 连接用户安装的 Codex CLI（ACP v2）；登录与配额由 Codex CLI 管理',
  supportedProtocols: [2],
  requiresCliLogin: true,
  resolveLaunch(context) {
    const entry = resolveCodexAcpEntry()
    const explicitCodex = context.env?.['CODEX_PATH']?.trim() || process.env['CODEX_PATH']?.trim() || ''
    const resolvedCodex =
      explicitCodex !== ''
        ? explicitCodex
        : findExecutableOnPath('codex', context.env?.['PATH'] ?? process.env['PATH'])
    if (resolvedCodex === undefined && !hasBundledCodex()) {
      throw new Error(
        'Codex CLI ("codex") was not found on PATH. Install it with `npm install -g @openai/codex` (or set CODEX_PATH) and run `codex login`.',
      )
    }
    const env: Record<string, string | undefined> = {
      INITIAL_AGENT_MODE: 'read-only',
      NO_BROWSER: '1',
      ...context.env,
      ...(resolvedCodex !== undefined ? { CODEX_PATH: resolvedCodex } : {}),
    }
    return {
      driverId: 'codex',
      command: context.command ?? process.execPath,
      args: context.args ?? [entry],
      env,
      envAllowlist: envAllowlistForDriver('codex'),
      cwd: context.cwd,
      preferredProtocol: 2,
      strictV2: true,
    }
  },
}

/** Official Antigravity `agy acp` via standalone Folio ACP v1 -> v2 stdio bridge (`@folio/agy-bridge`). */
export const agyDriver: AgentDriver = {
  id: 'agy',
  label: 'Antigravity (经官方桥 ACP v2)',
  description: '通过独立 folio-agy-bridge 连接用户安装的官方 agy acp（桥上游 v2、桥下游 v1），不使用 PTY',
  supportedProtocols: [2],
  requiresCliLogin: true,
  resolveLaunch(context) {
    const bridge = resolveAgyBridgeEntry()
    const args = context.args !== undefined ? [...context.args] : [...bridge.args]
    if (context.args === undefined) {
      const agyBinary = context.agyPath !== undefined && context.agyPath.trim() !== '' ? context.agyPath.trim() : 'agy'
      args.push('--agy-path', agyBinary)
      if (context.bridgeStateDir !== undefined && context.bridgeStateDir.trim() !== '') {
        args.push('--state-dir', path.resolve(context.bridgeStateDir))
      }
      if (context.enableAgySystemPromptAppend === true) {
        args.push('--enable-system-prompt-append')
      }
    }
    return {
      driverId: 'agy',
      command: context.command ?? process.execPath,
      args,
      env: {
        DISABLE_TELEMETRY: '1',
        NO_BROWSER: '1',
        ...context.env,
      },
      envAllowlist: envAllowlistForDriver('agy'),
      cwd: context.cwd,
      preferredProtocol: 2,
      strictV2: true,
    }
  },
}

/** Registry for pluggable AI backend drivers. Returns unregister hooks compatible with Cordis `HostRuntime`. */
export class AgentDriverRegistry {
  readonly #drivers = new Map<string, AgentDriver>()

  register(driver: AgentDriver): () => void {
    if (driver.id.trim() === '') throw new Error('agent driver id must not be empty')
    this.#drivers.set(driver.id, driver)
    return () => {
      if (this.#drivers.get(driver.id) === driver) this.#drivers.delete(driver.id)
    }
  }

  get(id: string): AgentDriver | undefined {
    return this.#drivers.get(id)
  }

  list(): readonly AgentDriver[] {
    return [...this.#drivers.values()]
  }

  select(preferredId?: string, fallbackId = 'codex'): AgentDriver {
    if (preferredId !== undefined && preferredId.trim() !== '') {
      const found = this.#drivers.get(preferredId)
      if (found === undefined) throw new UnknownDriverError(preferredId)
      return found
    }
    const fallback = this.#drivers.get(fallbackId)
    if (fallback === undefined) throw new UnknownDriverError(fallbackId)
    return fallback
  }
}

export function createDefaultDriverRegistry(): AgentDriverRegistry {
  const registry = new AgentDriverRegistry()
  registry.register(codexDriver)
  registry.register(agyDriver)
  return registry
}
