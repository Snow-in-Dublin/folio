import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocketServer } from 'ws'
import { sessionOwnerKey } from '../app/auth.ts'
import { GATEWAY_PATH } from '../gateway.ts'
import { guard, upgradeRefusal } from './http.ts'
import type { HttpDeps } from './http.ts'
import type { Gateway } from './ws-gateway.ts'

/** HTTP `upgrade` listener: the same checks as a plain request, then the gateway path and nothing else. */
export function createUpgradeHandler(
  deps: HttpDeps,
  wss: WebSocketServer,
  gateway: Gateway,
): (req: IncomingMessage, socket: Duplex, head: Buffer) => void {
  return (req, socket, head) => {
    const refuse = (status: 401 | 403 | 404): void => {
      socket.end(upgradeRefusal(status))
    }
    socket.on('error', () => undefined)
    const refusal = guard(deps, req)
    if (refusal !== undefined) return refuse(refusal.status)
    const rawUrl = req.url ?? '/'
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return refuse(404)
    let pathname: string
    try {
      pathname = new URL(rawUrl, 'http://localhost').pathname
    } catch {
      return refuse(404)
    }
    if (pathname !== GATEWAY_PATH) return refuse(404)
    wss.handleUpgrade(req, socket, head, ws => gateway.handleConnection(ws, sessionOwnerKey(req)))
  }
}
