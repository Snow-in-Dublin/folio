import { execFile } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { captureFrame, FrameError } from '../src/frame.ts'

const PNG = '89504e470d0a1a0a'
const CONTAINERS = ['mp4', 'mkv', 'webm', 'avi', 'flv', 'mov', 'ts', 'm2ts', 'mpg', 'mpeg', 'wmv', 'asf', 'ogv', '3gp', 'mts'] as const

function ffmpeg(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(stdout)
    })
  })
}

type Container = (typeof CONTAINERS)[number]

function encodeArgs(container: Container, out: string): string[] {
  // One solid colour per second, so a wrong seek is a different picture.
  const src = ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:r=1:d=2', '-f', 'lavfi', '-i', 'color=c=green:s=32x32:r=1:d=2', '-f', 'lavfi', '-i', 'color=c=blue:s=32x32:r=1:d=2', '-filter_complex', '[0][1][2]concat=n=3:v=1:a=0']
  // Every frame is a keyframe, so a seek lands on the colour of that second.
  const gop = ['-g', '1', '-keyint_min', '1']
  if (container === 'm2ts' || container === 'mts') return [...src, '-c:v', 'libx264', ...gop, '-pix_fmt', 'yuv420p', '-f', 'mpegts', '-mpegts_m2ts_mode', '1', out]
  if (container === 'ts') return [...src, '-c:v', 'libx264', ...gop, '-pix_fmt', 'yuv420p', '-f', 'mpegts', out]
  if (container === 'avi') return [...src, '-c:v', 'mpeg4', ...gop, out]
  if (container === 'mpg' || container === 'mpeg') return [...src, '-c:v', 'mpeg2video', ...gop, '-f', 'mpeg', out]
  if (container === 'wmv' || container === 'asf') return [...src, '-c:v', 'wmv2', out]
  if (container === 'ogv') return [...src, '-c:v', 'libtheora', '-g', '1', '-f', 'ogg', out]
  if (container === '3gp') return [...src, '-c:v', 'libx264', ...gop, '-pix_fmt', 'yuv420p', '-f', '3gp', out]
  if (container === 'webm') return [...src, '-c:v', 'libvpx-vp9', '-g', '1', '-f', 'webm', out]
  if (container === 'flv') return [...src, '-c:v', 'flv1', '-g', '1', '-f', 'flv', out]
  return [...src, '-c:v', 'libx264', ...gop, '-pix_fmt', 'yuv420p', out]
}

function encoderOf(container: Container): string {
  const args = encodeArgs(container, '')
  return args[args.indexOf('-c:v') + 1] ?? ''
}

/**
 * Builds differ in the encoders they ship: Homebrew's ffmpeg, for one, has no libtheora.
 * `-c:v` takes an encoder name or a codec name, so both count: ` V....D flv   FLV / Sorenson Spark (codec flv1)`.
 */
const encoders = new Set((await ffmpeg(['-v', 'error', '-encoders'])).toString('utf8').split('\n')
  .flatMap(line => [line.trim().split(/\s+/)[1], /\(codec (\w+)\)$/.exec(line.trim())?.[1]]))
const [encodable, missing] = [true, false].map(has => CONTAINERS.filter(container => encoders.has(encoderOf(container)) === has)) as [Container[], Container[]]
const casesOf = (containers: readonly Container[]) => containers.flatMap(container => [0, 2.9].map(t => [container, t, encoderOf(container)] as const))

/** Average red, green, blue of a PNG, ignoring the filter bytes is unnecessary: we decode with ffmpeg. */
async function average(png: Buffer): Promise<[number, number, number]> {
  const raw = await new Promise<Buffer>((resolve, reject) => {
    execFile('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error !== null) reject(error)
      else resolve(stdout)
    }).stdin?.end(png)
  })
  let r = 0, g = 0, b = 0
  const pixels = raw.length / 3
  for (let i = 0; i < raw.length; i += 3) {
    r += raw[i] ?? 0
    g += raw[i + 1] ?? 0
    b += raw[i + 2] ?? 0
  }
  return [r / pixels, g / pixels, b / pixels]
}

function distance(a: [number, number, number], b: [number, number, number]): number {
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3
}

const rootPromise = mkdtemp(join(tmpdir(), 'wb-matrix-'))
const files = new Map<string, string>()

describe('frame matrix', () => {
  beforeAll(async () => {
    const root = await rootPromise
    for (const container of encodable) {
      const source = join(root, `clip.${container}`)
      await ffmpeg(encodeArgs(container, source))
      files.set(container, source)
    }
  }, 120_000)

  afterAll(async () => rm(await rootPromise, { recursive: true, force: true }))

  it.skip.each(casesOf(missing))('captures %s at t=%s (this ffmpeg has no %s encoder)', () => undefined)

  it.each(casesOf(encodable))(
    'captures %s at t=%s and matches an exact seek', async (container, t) => {
      const file = files.get(container)
      if (file === undefined) throw new Error('not encoded')
      const png = await captureFrame(file, t)
      expect(png.subarray(0, 8).toString('hex')).toBe(PNG)
      const reference = await ffmpeg(['-v', 'error', '-ss', String(t), '-i', file, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', '-'])
      const got = await average(png)
      const want = await average(reference)
      expect(distance(got, want), `${container} @ ${t}`).toBeLessThan(40)
    }, 30_000,
  )

  it.skipIf(missing.includes('mp4'))('gives different pictures for the start and the middle of an mp4', async () => {
    const file = files.get('mp4')
    if (file === undefined) throw new Error('not encoded')
    const start = await average(await captureFrame(file, 0))
    const middle = await average(await captureFrame(file, 2.9))
    expect(distance(start, middle)).toBeGreaterThan(40)
  }, 30_000)

  it.skipIf(missing.includes('mp4'))('fails when the time is past the end', async () => {
    const file = files.get('mp4')
    if (file === undefined) throw new Error('not encoded')
    await expect(captureFrame(file, 100)).rejects.toBeInstanceOf(FrameError)
  }, 30_000)
})
