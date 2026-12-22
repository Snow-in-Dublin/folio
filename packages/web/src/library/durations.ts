import { useEffect, useState } from 'react'
import type { GatewayClient } from '../gateway/client.ts'

/** Duration in seconds per material id, from `materials/get` once the probe stage has written it. */
export function useDurations(client: GatewayClient, ids: readonly string[]): ReadonlyMap<string, number> {
  const [map, setMap] = useState<ReadonlyMap<string, number>>(() => new Map())
  const key = ids.join('\n')
  useEffect(() => {
    let cancelled = false
    const list = key === '' ? [] : key.split('\n')
    void Promise.all(
      list.map(async id => {
        try {
          const result = await client.request('materials/get', { id })
          const duration = result.manifest?.probe?.durationSec
          return typeof duration === 'number' ? ([id, duration] as const) : undefined
        } catch {
          return undefined
        }
      }),
    ).then(pairs => {
      if (cancelled) return
      setMap(new Map(pairs.filter((pair): pair is readonly [string, number] => pair !== undefined)))
    })
    return () => {
      cancelled = true
    }
  }, [client, key])
  return map
}
