import { useCallback, useRef } from 'react'

/**
 * A callback whose identity never changes but which always runs the latest closure, so memoised
 * children and long-lived listeners do not go stale. Call it from events and effects, never while rendering.
 */
export function useEvent<Args extends unknown[], Result>(handler: (...args: Args) => Result): (...args: Args) => Result {
  const latest = useRef(handler)
  latest.current = handler
  return useCallback((...args: Args) => latest.current(...args), [])
}
