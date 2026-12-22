import type { WebSocket } from 'ws'
import type { GatewayMethod, GatewayParams, GatewayResult } from '../../gateway.ts'

/** One browser WebSocket connection tracked by the gateway. */
export interface GatewayConnection {
  readonly id: number
  readonly ws: WebSocket
  readonly ownerSessionKey: string
  /** Sessions this connection receives updates for. */
  readonly sessions: Set<string>
  /** In-flight `ai/*` requests by the client's `requestId`. */
  readonly aiRequests: Map<string, AbortController>
  searchAbort: AbortController | undefined
  unsubscribeFs: (() => void) | undefined
  alive: boolean
}

export type RouteHandlers<M extends GatewayMethod> = {
  [K in M]: (conn: GatewayConnection, params: GatewayParams<K>) => Promise<GatewayResult<K>>
}
