import { useCallback, useEffect, useReducer, useRef } from 'react'
import { sameStamp } from '../gateway/client.ts'
import type { GatewayClient } from '../gateway/client.ts'
import type { ConnectionState, WorkspaceStamp } from '../gateway/types.ts'
import { describeError } from '../lib/errors.ts'
import { dirname, sortEntries } from '../lib/files.ts'
import { initialTree, treeReducer } from './treeModel.ts'

const REFRESH_DEBOUNCE_MS = 120

/**
 * Folder listings from `fs/list`, loaded lazily as folders open and kept fresh by `fs/changed`.
 * Drops stale responses across directory reloads and workspace switches.
 */
export function useFileTree(client: GatewayClient, connection: ConnectionState, workspaceStamp: WorkspaceStamp | null = null) {
  const [state, dispatch] = useReducer(treeReducer, initialTree)
  const latest = useRef(state)
  latest.current = state
  const stampRef = useRef(workspaceStamp)
  stampRef.current = workspaceStamp
  const dirSeq = useRef(new Map<string, number>())
  const treeEpoch = useRef(0)

  const loadDir = useCallback(
    async (dir: string): Promise<void> => {
      const epoch = treeEpoch.current
      const seq = (dirSeq.current.get(dir) ?? 0) + 1
      dirSeq.current.set(dir, seq)
      dispatch({ type: 'loading', dir })
      try {
        const result = await client.request('fs/list', { path: dir })
        if (epoch !== treeEpoch.current || dirSeq.current.get(dir) !== seq) return
        dispatch({ type: 'listed', dir, entries: sortEntries(result.entries), truncated: result.truncated })
      } catch (error) {
        if (epoch !== treeEpoch.current || dirSeq.current.get(dir) !== seq) return
        dispatch({ type: 'failed', dir, error: describeError(error) })
      }
    },
    [client],
  )

  /** Reloads the root and every currently expanded folder. */
  const refreshAll = useCallback((): void => {
    void loadDir('')
    for (const [dir, expanded] of Object.entries(latest.current.expanded)) {
      if (dir !== '' && expanded) void loadDir(dir)
    }
  }, [loadDir])

  useEffect(() => {
    if (connection === 'open') refreshAll()
  }, [connection, refreshAll])

  const reload = useCallback((): void => {
    treeEpoch.current += 1
    dirSeq.current.clear()
    dispatch({ type: 'reset' })
    void loadDir('')
  }, [loadDir])

  // Outside changes: reload the folders that contain a changed path (scoped to active workspace stamp).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const dirs = new Set<string>()
    const stop = client.subscribe(message => {
      if (message.type !== 'fs/changed') return
      if (stampRef.current === null || !sameStamp(stampRef.current, message)) return
      for (const change of message.changes) {
        dirs.add(dirname(change.path))
        if (change.isDir === true) dirs.add(change.path)
      }
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        const known = latest.current.listings
        for (const dir of dirs) if (dir === '' || known[dir] !== undefined) void loadDir(dir)
        dirs.clear()
      }, REFRESH_DEBOUNCE_MS)
    })
    return () => {
      stop()
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [client, loadDir])

  const expand = useCallback(
    (dir: string): void => {
      dispatch({ type: 'expand', dir })
      if (latest.current.listings[dir] === undefined) void loadDir(dir)
    },
    [loadDir],
  )
  const collapse = useCallback((dir: string): void => dispatch({ type: 'collapse', dir }), [])
  const toggle = useCallback(
    (dir: string): void => (latest.current.expanded[dir] === true ? collapse(dir) : expand(dir)),
    [collapse, expand],
  )

  return { state, dispatch, loadDir, refreshAll, reload, expand, collapse, toggle }
}
