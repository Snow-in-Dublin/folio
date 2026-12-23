import { randomUUID } from 'node:crypto'
import type { WorkspaceStamp } from '../gateway.ts'
import type { McpService } from './mcp.ts'
import { MCP_SESSION_HEADER, type McpBindingScope, type ReaderStateStore } from './reader-state.ts'

export interface PrepareMcpOptions {
  readonly workspaceStamp?: WorkspaceStamp
  readonly driverId?: string
  readonly generation?: number
  readonly allowedTools?: readonly string[]
}

/** Keeps reader binding, scoped MCP authorization, and HTTP transport details out of the session driver. */
export class McpBridgeService {
  readonly #reader: ReaderStateStore
  readonly #mcp: McpService
  readonly #port: () => number

  constructor(reader: ReaderStateStore, mcp: McpService, port: () => number) {
    this.#reader = reader
    this.#mcp = mcp
    this.#port = port
  }

  get token(): string { return this.#mcp.token }

  note(sessionId: string, prompt: readonly unknown[]): void {
    this.#reader.note(sessionId, prompt)
  }

  revokeSession(sessionId: string): number {
    return this.#reader.unbindSession(sessionId)
  }

  revokeGeneration(generation: number): number {
    return this.#reader.revokeGeneration(generation)
  }

  #scopeFor(options: PrepareMcpOptions): McpBindingScope | undefined {
    return options.workspaceStamp === undefined
      ? undefined
      : {
          workspaceId: options.workspaceStamp.workspaceId,
          workspaceEpoch: options.workspaceStamp.workspaceEpoch,
          backendInstanceId: options.workspaceStamp.backendInstanceId,
          driverId: options.driverId ?? 'unknown',
          generation: options.generation ?? 0,
          ...(options.allowedTools === undefined ? {} : { allowedTools: new Set(options.allowedTools) }),
        }
  }

  /** Refreshes existing MCP key bindings for `sessionId` in place, keeping its header key unchanged. */
  refreshSession(sessionId: string, http: boolean, options: PrepareMcpOptions = {}): boolean {
    if (!http) return true
    return this.#reader.refreshSession(sessionId, this.#scopeFor(options))
  }

  prepare(http: boolean, options: PrepareMcpOptions = {}) {
    const key = randomUUID()
    const scope = this.#scopeFor(options)
    return {
      key,
      servers: http ? this.#mcpServers(key) : [],
      bind: (id: string) => this.#reader.bind(key, id, scope),
      revoke: () => this.#reader.unbindKey(key),
    }
  }

  /**
   * The MCP server list for `session/new` and `session/load`: empty unless the backend advertises
   * `mcpCapabilities.http`. `key` goes into `MCP_SESSION_HEADER` so tools can tell which session calls them.
   */
  #mcpServers(key: string): { type: 'http'; name: string; url: string; headers: { name: string; value: string }[] }[] {
    return [
      {
        type: 'http',
        name: 'wb',
        url: `http://127.0.0.1:${this.#port()}/mcp`,
        headers: [
          { name: 'Authorization', value: `Bearer ${this.#mcp.token}` },
          { name: MCP_SESSION_HEADER, value: key },
        ],
      },
    ]
  }
}
