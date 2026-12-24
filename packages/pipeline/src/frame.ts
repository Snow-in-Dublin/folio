import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, openSync, readFileSync, readSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { isVideoPath } from '@folio/shared'

const FRAME_TIMEOUT_MS = 30_000
const MAX_WIDTH = 1280
const SNIFF_BYTES = 64 * 1024
const TS_PACKET = 188
/** Boxes that may precede the movie data. `pnot` is not one of them. */
const ISO_SKIP_BOXES = new Set(['free', 'skip', 'wide', 'uuid', 'styp', 'sidx', 'meta', 'pdin', 'prft', 'junk'])
const ISO_ACCEPT_BOXES = new Set(['ftyp', 'moov', 'mdat', 'moof'])

export class FrameError extends Error {
  override readonly name = 'FrameError'
}

function extOf(file: string): string {
  const base = file.replaceAll('\\', '/').split('/').at(-1) ?? file
  const dot = base.lastIndexOf('.')
  return dot < 0 ? '' : base.slice(dot).toLowerCase()
}

/** How many `stride`-byte steps from `start` still land on the MPEG-TS sync byte. */
function syncRun(buf: Buffer, start: number, stride: number): number {
  let hits = 0
  for (let offset = start; offset < buf.length; offset += stride) {
    if (buf[offset] !== 0x47) break
    hits += 1
  }
  return hits
}

/**
 * MPEG-TS (`0x47` every 188 bytes from 0) or BDAV m2ts (every 192 bytes from 4,
 * because each packet carries a 4 byte timestamp). Five packets is the bar: a
 * TP_extra_header can itself contain `0x47`, so one fixed list of offsets accepts
 * a false start. A read shorter than 1 KiB can only prove three packets.
 */
function looksLikeMpegTs(buf: Buffer): 'mpegts' | 'm2ts' | undefined {
  const need = buf.length >= 1024 ? 5 : 3
  if (syncRun(buf, 0, TS_PACKET) >= need) return 'mpegts'
  if (syncRun(buf, 4, TS_PACKET + 4) >= need) return 'm2ts'
  const window = Math.min(buf.length, TS_PACKET)
  for (let start = 1; start < window; start += 1) {
    if (buf[start] === 0x47 && syncRun(buf, start, TS_PACKET) >= need) return 'mpegts'
  }
  return undefined
}

/**
 * An ISO BMFF file. Walks at most 8 top-level boxes, skipping `free`/`styp`/`sidx`
 * and the other boxes that may precede the movie, and accepts `ftyp`, `moov`,
 * `mdat` or `moof`. Size `1` is a 64-bit largesize; size `0` means the box runs to EOF.
 */
function looksLikeIsoBmff(header: Buffer): boolean {
  let offset = 0
  for (let n = 0; n < 8; n += 1) {
    if (offset + 8 > header.length) return false
    const size32 = header.readUInt32BE(offset)
    const type = header.subarray(offset + 4, offset + 8).toString('ascii')
    if (ISO_ACCEPT_BOXES.has(type)) return true
    if (!ISO_SKIP_BOXES.has(type)) return false
    let size = size32
    if (size32 === 1) {
      if (offset + 16 > header.length) return false
      const high = header.readUInt32BE(offset + 8)
      const low = header.readUInt32BE(offset + 12)
      if (high > 0 || low > header.length - offset) return false
      size = low
    } else if (size32 === 0) {
      return false
    }
    if (size < 8 || offset + size > header.length) return false
    offset += size
  }
  return false
}

/**
 * ffmpeg `-f` value from the file header. A renamed playlist (m3u8 text, concat
 * script, sdp) does not match any of these and is rejected. `.m2ts`/`.mts` is
 * still `mpegts`: the 4 byte timestamp is what `-mpegts_m2ts_mode` writes.
 */
export function sniffContainer(header: Buffer): string {
  if (looksLikeIsoBmff(header)) return 'mp4'
  if (header.length >= 4 && header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) return 'matroska'
  if (header.length >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF' && header.subarray(8, 12).toString('ascii') === 'AVI ') return 'avi'
  if (header.length >= 3 && header.subarray(0, 3).toString('latin1') === 'FLV') return 'flv'
  if (looksLikeMpegTs(header) !== undefined) return 'mpegts'
  if (header.length >= 4 && header.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg'
  if (header.length >= 4 && header[0] === 0x30 && header[1] === 0x26 && header[2] === 0xb2 && header[3] === 0x75) return 'asf'
  if (header.length >= 4 && header[0] === 0x00 && header[1] === 0x00 && header[2] === 0x01 && (header[3] === 0xba || header[3] === 0xb3)) return 'mpeg'
  throw new FrameError('无法识别的视频容器')
}

interface FileIdentity { dev: number; ino: number; size: number; mtimeMs: number }

function identityOf(file: string): FileIdentity {
  let stat: ReturnType<typeof statSync>
  try {
    stat = statSync(file)
  } catch (error) {
    throw new FrameError(error instanceof Error ? error.message : String(error))
  }
  if (!stat.isFile() || stat.size <= 0) throw new FrameError(`不是可读的视频文件: ${file}`)
  return { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs }
}

/** Extension gate, then a regular non-empty file, then the header. `header` skips the read. */
export function frameContainer(file: string, header?: Buffer): string {
  const ext = extOf(file)
  if (!isVideoPath(file)) {
    throw new FrameError(`unsupported video type "${ext || '(none)'}": playlists and scripts cannot be opened`)
  }
  if (header === undefined) identityOf(file)
  return sniffContainer(header ?? readHeader(file))
}

function readHeader(file: string): Buffer {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(SNIFF_BYTES)
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

export interface CaptureOptions {
  maxWidth?: number
  signal?: AbortSignal
  timeoutMs?: number
  /** Also return a 16\u00d716 gray signature from the same ffmpeg process. */
  signature?: boolean
  /**
   * How the 16\u00d716 gray output is transferred from ffmpeg.
   * Defaults to `'pipe'` (`pipe:3`) on POSIX and `'file'` (temp file) on Windows,
   * where Win32 ffmpeg cannot write to inherited fd 3 (`EBADF`).
   */
  signatureTransport?: 'pipe' | 'file'
}

export interface CapturedFrame {
  png: Buffer
  /** 16\u00d716 gray raw bytes. Present only when `signature` was set. */
  signature?: Uint8Array
}

function finiteWidth(value: number | undefined): number {
  const width = value ?? MAX_WIDTH
  if (typeof width !== 'number' || !Number.isFinite(width)) throw new FrameError('maxWidth 必须是有限数字')
  return Math.trunc(width)
}

/**
 * One PNG frame of `file` at `t` seconds, scaled to at most `maxWidth` px wide (default 1280).
 * `ffmpeg` is invoked with an argument array (no shell) and a timeout. AbortSignal kills the child.
 * Only a whitelisted container is accepted, and only the file protocol.
 * With `signature`, one process emits the PNG on stdout and a 16×16 gray raw
 * frame on `pipe:3` (`split`), so dedup does not spawn a second ffmpeg.
 */
export function captureFrame(file: string, t: number, options?: CaptureOptions): Promise<Buffer> {
  return captureFrameWith(file, t, options).then(frame => frame.png)
}

export function captureFrameWith(file: string, t: number, options?: CaptureOptions): Promise<CapturedFrame> {
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) throw new FrameError('invalid time')
  const seen = identityOf(file)
  const format = frameContainer(file)
  const again = identityOf(file)
  if (again.dev !== seen.dev || again.ino !== seen.ino || again.size !== seen.size || again.mtimeMs !== seen.mtimeMs) {
    throw new FrameError('视频文件在截帧前发生了变化')
  }
  const at = t
  const coarse = Math.max(0, at - 10)
  const fine = Math.min(at, 10)
  const maxWidth = finiteWidth(options?.maxWidth)
  const timeout = options?.timeoutMs ?? FRAME_TIMEOUT_MS
  const withSignature = options?.signature === true
  const useSigFile =
    withSignature
    && (options?.signatureTransport === 'file'
      || (options?.signatureTransport === undefined && process.platform === 'win32'))
  const usePipe3 = withSignature && !useSigFile
  const sigFile = useSigFile ? path.join(tmpdir(), `folio-sig-${process.pid}-${randomUUID()}.raw`) : undefined
  const scale = `scale='min(${String(maxWidth)},iw)':-2`
  const args = [
    ...(sigFile !== undefined ? ['-y'] : []),
    '-v', 'error',
    '-protocol_whitelist', 'file',
    '-f', format,
    '-ss', String(coarse),
    '-i', file,
    '-an',
  ]
  if (withSignature) {
    // Both outputs carry the fine seek. A bare `-map 0:v:0` emits a second PNG
    // of the coarse position (t−10 s) into the same pipe, so the signature is black.
    args.push(
      '-filter_complex', `${scale},split[png][sig];[sig]scale=16:16,format=gray[gray]`,
      '-map', '[png]', '-ss', String(fine), '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1',
      '-map', '[gray]', '-ss', String(fine), '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray',
      sigFile ?? 'pipe:3',
    )
  } else {
    args.push('-ss', String(fine), '-frames:v', '1', '-vf', scale, '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1')
  }
  return new Promise((resolve, reject) => {
    if (options?.signal?.aborted === true) {
      reject(new FrameError('aborted'))
      return
    }
    const child = spawn('ffmpeg', args, {
      stdio: ['ignore', 'pipe', 'pipe', ...(usePipe3 ? ['pipe' as const] : [])],
      windowsHide: true,
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    const extra: Buffer[] = []
    let outLen = 0
    let settled = false
    let pendingFailure: FrameError | undefined
    let closeFallback: ReturnType<typeof setTimeout> | undefined
    const max = 32 * 1024 * 1024
    const cleanupSigFile = (): void => {
      if (sigFile === undefined) return
      try {
        rmSync(sigFile, { force: true, maxRetries: 5, retryDelay: 50 })
      } catch {
        // ignore temp file cleanup errors
      }
    }
    const finish = (error: Error | undefined, frame?: CapturedFrame): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (closeFallback !== undefined) {
        clearTimeout(closeFallback)
        closeFallback = undefined
      }
      options?.signal?.removeEventListener('abort', onAbort)
      child.stdout?.destroy()
      child.stderr?.destroy()
      child.stdio[3]?.destroy()
      if (error !== undefined) reject(error)
      else if (frame !== undefined) resolve(frame)
    }
    const kill = (): void => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const terminate = (error: FrameError): void => {
      if (settled) return
      pendingFailure ??= error
      kill()
      if (child.exitCode !== null || child.signalCode !== null) {
        cleanupSigFile()
        finish(pendingFailure)
        return
      }
      if (closeFallback === undefined) {
        closeFallback = setTimeout(() => {
          cleanupSigFile()
          finish(pendingFailure)
        }, 1500)
      }
    }
    const onAbort = (): void => {
      terminate(new FrameError('aborted'))
    }
    const timer = setTimeout(() => {
      terminate(new FrameError(`ffmpeg timed out after ${timeout / 1000}s`))
    }, timeout)
    const swallow = (stream: { on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): void } | null | undefined): void => {
      stream?.on('error', (error: NodeJS.ErrnoException) => {
        if (settled) return
        if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
      })
    }
    swallow(child.stdout)
    swallow(child.stderr)
    swallow(child.stdio[3])
    options?.signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => {
      outLen += chunk.length
      if (outLen > max) {
        terminate(new FrameError('ffmpeg stdout exceeded the buffer'))
        return
      }
      out.push(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => { err.push(chunk) })
    const third = child.stdio[3]
    if (third !== null && third !== undefined && 'on' in third) {
      third.on('data', (chunk: Buffer) => { extra.push(chunk) })
    }
    child.on('error', error => {
      cleanupSigFile()
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') finish(new FrameError('ffmpeg is not installed or not on PATH'))
      else if (code === 'EPIPE') finish(new FrameError('aborted'))
      else finish(new FrameError(error.message.slice(0, 300)))
    })
    child.on('close', code => {
      if (pendingFailure !== undefined || options?.signal?.aborted === true) {
        cleanupSigFile()
        finish(pendingFailure ?? new FrameError('aborted'))
        return
      }
      const errText = Buffer.concat(err).toString('utf8')
      if (code !== 0) {
        cleanupSigFile()
        if (errText.includes('does not contain any stream') || errText.includes('Stream map') || errText.includes('matches no streams')) {
          finish(new FrameError('文件没有视频流'))
          return
        }
        finish(new FrameError(`ffmpeg failed: ${errText.slice(0, 300) || `exit ${code ?? 'null'}`}`))
        return
      }
      const png = Buffer.concat(out)
      if (png.length === 0) {
        cleanupSigFile()
        finish(new FrameError(`ffmpeg produced no frame at t=${t}`))
        return
      }
      let signature: Uint8Array | undefined
      if (sigFile !== undefined) {
        try {
          signature = new Uint8Array(readFileSync(sigFile))
        } catch {
          signature = undefined
        } finally {
          cleanupSigFile()
        }
      } else if (withSignature) {
        signature = new Uint8Array(Buffer.concat(extra))
      }
      if (withSignature && (signature === undefined || signature.length === 0)) {
        finish(new FrameError('ffmpeg produced no signature'))
        return
      }
      finish(undefined, { png, ...(signature !== undefined ? { signature } : {}) })
    })
  })
}
