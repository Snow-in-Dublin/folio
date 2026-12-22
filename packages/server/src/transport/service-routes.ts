import type { GatewayMethod, GatewayParams, GatewayResult } from '../gateway.ts'

/** Domain handlers need a caller identity for cancellation, never the socket itself. */
export type ServiceRoutes<M extends GatewayMethod> = {
  [K in M]: (caller: { readonly id: number }, params: GatewayParams<K>) => Promise<GatewayResult<K>>
}

/** The request is well-formed JSON but not acceptable (for example a reused requestId). */
export class InvalidParamsError extends Error {
  override readonly name = 'InvalidParamsError'
}

/** The client cancelled the request. */
export class CancelledError extends Error {
  override readonly name = 'CancelledError'
}
