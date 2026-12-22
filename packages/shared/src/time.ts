/** `mm:ss`, or `h:mm:ss` from one hour on. Fractions of a second are dropped. */
export function formatTimestamp(seconds: number): string {
  if (!Number.isFinite(seconds)) return '--:--'
  const total = Math.max(0, Math.floor(seconds))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

const TIMESTAMP = /^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/

/**
 * Inverse of `formatTimestamp`: accepts `m:ss`, `mm:ss`, `h:mm:ss` and an
 * optional fraction (`12:30.5`). Returns seconds, or `undefined` if malformed.
 */
export function parseTimestamp(text: string): number | undefined {
  const match = TIMESTAMP.exec(text.trim())
  if (match === null) return undefined
  const [, h, m, s, frac] = match
  const minutes = Number(m)
  const secs = Number(s)
  // `m:ss` with minutes >= 60 only makes sense when an hour part is present.
  if (secs >= 60 || (h !== undefined && minutes >= 60)) return undefined
  const fraction = frac === undefined ? 0 : Number(`0.${frac}`)
  return Number(h ?? 0) * 3600 + minutes * 60 + secs + fraction
}
