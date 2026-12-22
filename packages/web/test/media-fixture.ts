import { createAppRuntime } from '../src/app/appRuntime.ts'
import type { GatewayClient } from '../src/gateway/client.ts'
import { createAppStore } from '../src/state/appStore.ts'

export function testMedia(client?: GatewayClient) {
  return createAppStore(createAppRuntime(client)).media
}
