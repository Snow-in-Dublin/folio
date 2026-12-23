import { useEffect, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { dirname } from '../lib/files.ts'
import { pickSiblingVideos } from './videoHelpers.ts'

export type SiblingVideos = Pick<ReturnType<typeof pickSiblingVideos>, 'prev' | 'next'>

const NONE: SiblingVideos = { prev: null, next: null }

/** The videos before and after this one in its folder. */
export function useSiblingVideos(path: string): SiblingVideos {
  const { client, connection } = useApp()
  const [siblings, setSiblings] = useState(NONE)
  useEffect(() => {
    if (connection !== 'open') return
    let cancelled = false
    void client.request('fs/list', { path: dirname(path) }).then(
      result => { if (!cancelled) setSiblings(pickSiblingVideos(result.entries, path)) },
      () => { if (!cancelled) setSiblings(NONE) },
    )
    return () => { cancelled = true }
  }, [client, connection, path])
  return siblings
}
