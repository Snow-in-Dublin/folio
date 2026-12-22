import { useEffect, useState } from 'react'
import type { GatewayClient } from '../gateway/client.ts'
import { preprocessRequest } from '../gateway/preprocess.ts'
import type { PreprocessPreset } from '../gateway/preprocess.ts'

export function usePresets(client: GatewayClient, connection: string): PreprocessPreset[] {
  const [presets, setPresets] = useState<PreprocessPreset[]>([])
  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void preprocessRequest(client, 'preprocess/presets', {}).then(
      result => {
        if (!cancelled) setPresets(result.presets)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [client, connection])
  return presets
}
