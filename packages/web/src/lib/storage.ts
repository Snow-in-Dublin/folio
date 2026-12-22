/** Minimal slice of `Storage`, so tests can pass a fake. */
export interface KeyValueStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** Removes a key; failures (no storage, denied access) are ignored. */
export function removeKey(key: string): void {
  try {
    window.localStorage.removeItem(key)
  } catch {
    // Nothing to clean up when the browser refuses storage.
  }
}

/**
 * `window.localStorage`, or `undefined` when the browser refuses it (the accessor itself
 * throws in some private modes and with blocked site data).
 */
export function defaultStore(): KeyValueStore | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

/** Reads a JSON value; any failure (no storage, missing key, bad JSON) yields `undefined`. */
export function readJson(key: string, store: KeyValueStore | undefined = defaultStore()): unknown {
  try {
    const raw = store?.getItem(key)
    return raw === null || raw === undefined ? undefined : (JSON.parse(raw) as unknown)
  } catch {
    return undefined
  }
}

/** Writes a JSON value; failures (quota, private mode) are ignored: the UI just forgets next time. */
export function writeJson(key: string, value: unknown, store: KeyValueStore | undefined = defaultStore()): void {
  try {
    store?.setItem(key, JSON.stringify(value))
  } catch {
    // The layout is a convenience, never worth an error.
  }
}
