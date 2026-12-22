const MAX_SAMPLE_POINTS = 20_000

/** Sample times: t=0, then every `intervalSec`, never past `durationSec - 0.5`. */
export function sampleTimes(durationSec: number, intervalSec: number): number[] {
  if (!Number.isFinite(durationSec) || !Number.isFinite(intervalSec)) throw new RangeError('采样参数必须是有限数字')
  if (!(durationSec > 0) || !(intervalSec > 0)) throw new RangeError('采样步长必须为正数')
  const limit = Math.max(0, durationSec - 0.5)
  const times = [0]
  if (limit === 0) return times
  const count = Math.floor(limit / intervalSec) + 1
  if (count > MAX_SAMPLE_POINTS) {
    throw new RangeError(`采样点 ${count} 超过上限 ${MAX_SAMPLE_POINTS}，请加大 intervalSec`)
  }
  for (let t = intervalSec; t <= limit + 1e-9; t += intervalSec) {
    const rounded = Math.round(t * 1000) / 1000
    if (rounded > limit) break
    times.push(rounded)
  }
  return times
}

/** `f<毫秒补零到9位>.png`. The name is the sample time, so a changed interval cannot reuse another time's file. */
export function frameName(tSec: number): string {
  const ms = Math.max(0, Math.round(tSec * 1000))
  return `f${String(ms).padStart(9, '0')}.png`
}

/** Parses `pts_time:` / `frame:… pts_time:` lines from ffmpeg `showinfo`. */
export function parseShowinfoTimes(stderr: string): number[] {
  const times: number[] = []
  const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g
  for (const match of stderr.matchAll(re)) {
    const t = Number(match[1])
    if (Number.isFinite(t)) times.push(Math.round(t * 1000) / 1000)
  }
  return times
}

/** Scene frames first, then an even spread of the rest, always including the first and last kept slot. */
export function selectChunkFrames<T extends { t: number; scene?: boolean }>(frames: readonly T[], maxFrames: number): T[] {
  if (maxFrames <= 0 || frames.length === 0) return []
  const ordered = [...frames].sort((a, b) => a.t - b.t)
  if (ordered.length <= maxFrames) return ordered
  const chosen = new Set<T>()
  for (const frame of ordered) {
    if (frame.scene === true) chosen.add(frame)
  }
  const rest = ordered.filter(frame => !chosen.has(frame))
  const room = Math.max(0, maxFrames - chosen.size)
  if (room === 0) return [...chosen].sort((a, b) => a.t - b.t).slice(0, maxFrames)
  if (rest.length <= room) return [...chosen, ...rest].sort((a, b) => a.t - b.t)
  const picks: T[] = []
  if (room === 1) picks.push(rest[0] as T)
  else {
    for (let i = 0; i < room; i += 1) {
      const at = Math.round(i * (rest.length - 1) / (room - 1))
      picks.push(rest[at] as T)
    }
  }
  return [...chosen, ...picks].sort((a, b) => a.t - b.t).slice(0, maxFrames)
}
