import { execCommand } from './exec.ts'
import { FrameError, captureFrameWith } from './frame.ts'
import { probeFile } from './probe.ts'
import type { FfprobeJson, MediaTools } from './types.ts'

const TIMEOUT_MS = 60_000

/** Mean absolute difference of two equal-length byte strings. 0–255. */
export function signatureDistance(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length)
  if (n === 0) return 255
  let sum = 0
  for (let i = 0; i < n; i += 1) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0))
  return sum / n
}

/** True when the new frame is close enough to the previous kept frame to drop. */
export function isDuplicate(previous: Uint8Array | undefined, next: Uint8Array, threshold: number): boolean {
  if (previous === undefined) return false
  return signatureDistance(previous, next) < threshold
}

/** Signature of an already captured PNG. The frame path prefers `captureFrameWith`, which does this in the same process. */
export async function frameSignature(png: Buffer, signal?: AbortSignal): Promise<Uint8Array> {
  let pngs = 0
  for (let i = 0; i + 8 <= png.length; i += 1) {
    if (png[i] === 0x89 && png[i + 1] === 0x50 && png[i + 2] === 0x4e && png[i + 3] === 0x47) pngs += 1
    if (pngs > 1) break
  }
  if (pngs !== 1) throw new FrameError(`frameSignature expects exactly one PNG, got ${pngs}`)
  const result = await execCommand('ffmpeg', [
    '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
    '-vf', 'scale=16:16,format=gray',
    '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1',
  ], { timeoutMs: 15_000, signal, input: png, maxBuffer: 64 * 1024 })
  return new Uint8Array(result.stdout)
}

async function extractEmbeddedSubtitle(path: string, streamIndex: number, signal?: AbortSignal): Promise<string> {
  const result = await execCommand('ffmpeg', [
    '-v', 'error', '-protocol_whitelist', 'file', '-i', path, '-map', `0:${streamIndex}`, '-f', 'srt', 'pipe:1',
  ], { timeoutMs: TIMEOUT_MS, signal, maxBuffer: 8 * 1024 * 1024 })
  return result.stdout.toString('utf8')
}

/** Real ffmpeg/ffprobe. Tests pass their own `MediaTools`. */
export function defaultMedia(): MediaTools {
  return {
    probe: (path, signal) => probeFile(path, signal),
    extractFrame: async (path, t, options) => {
      const frame = await captureFrameWith(path, t, { maxWidth: options.maxWidth, signal: options.signal, signature: true })
      return { png: frame.png, signature: frame.signature ?? new Uint8Array() }
    },
    frameSignature,
    extractEmbeddedSubtitle,
  }
}

export async function probeMedia(media: MediaTools, path: string, signal?: AbortSignal): Promise<FfprobeJson> {
  return media.probe(path, signal)
}
