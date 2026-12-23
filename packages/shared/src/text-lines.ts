/** Offset of the first character of every line. The first entry is always 0. */
export function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

/** 1-based line that contains `offset`, given the result of `lineStartsOf`. */
export function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((starts[mid] ?? 0) <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}
