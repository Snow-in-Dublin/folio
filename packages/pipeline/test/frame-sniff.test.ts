import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { execCommand, liveChildren } from '../src/exec.ts'
import { FrameError, captureFrame, captureFrameWith, frameContainer, sniffContainer } from '../src/frame.ts'

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 20_000 }, error => (error === null ? resolve() : reject(error)))
  })
}

describe('container sniff', () => {
  it('maps magic bytes to a demuxer and rejects playlist text', () => {
    const ftyp = Buffer.alloc(16)
    ftyp.writeUInt32BE(16, 0)
    ftyp.write('ftypisom', 4)
    expect(sniffContainer(ftyp)).toBe('mp4')
    expect(sniffContainer(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBe('matroska')
    const avi = Buffer.alloc(12)
    avi.write('RIFF', 0)
    avi.write('AVI ', 8)
    expect(sniffContainer(avi)).toBe('avi')
    expect(sniffContainer(Buffer.from('FLV\x01'))).toBe('flv')
    expect(sniffContainer(Buffer.from('OggS'))).toBe('ogg')
    expect(sniffContainer(Buffer.from([0x30, 0x26, 0xb2, 0x75]))).toBe('asf')
    expect(sniffContainer(Buffer.from([0x00, 0x00, 0x01, 0xba]))).toBe('mpeg')
    const ts = Buffer.alloc(188 * 4)
    ts[0] = 0x47
    ts[188] = 0x47
    ts[376] = 0x47
    ts[564] = 0x47
    expect(sniffContainer(ts)).toBe('mpegts')
    const m2ts = Buffer.alloc(1024)
    for (let offset = 4; offset < m2ts.length; offset += 192) m2ts[offset] = 0x47
    expect(sniffContainer(m2ts)).toBe('mpegts')
    const text = Buffer.alloc(1024, 0x41)
    text[0] = 0x47
    text[188] = 0x47
    expect(() => sniffContainer(text)).toThrow(/无法识别的视频容器/)
    const moov = Buffer.alloc(16)
    moov.writeUInt32BE(16, 0)
    moov.write('moov', 4)
    expect(sniffContainer(moov)).toBe('mp4')
    expect(() => sniffContainer(Buffer.from('#EXTM3U\n'))).toThrow(/无法识别的视频容器/)
    const box = (type: string, payload = 8): Buffer => {
      const buf = Buffer.alloc(payload)
      buf.writeUInt32BE(payload, 0)
      buf.write(type, 4)
      return buf
    }
    for (const type of ['styp', 'sidx', 'uuid']) {
      expect(sniffContainer(Buffer.concat([box(type, 16), box('mdat', 8)])), type).toBe('mp4')
    }
    const pnot = Buffer.alloc(16)
    pnot.writeUInt32BE(16, 0)
    pnot.write('pnot', 4)
    expect(() => sniffContainer(pnot)).toThrow(/无法识别的视频容器/)
    const cut = Buffer.alloc(188 * 6, 0)
    for (let n = 0; n < 6; n += 1) cut[40 + n * 188] = 0x47
    expect(sniffContainer(cut)).toBe('mpegts')
  })

  it('rejects a fifo immediately instead of blocking on open', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-fifo-'))
    const fifo = join(dir, 'fifo.mp4')
    // Use a non-regular path on Windows where mkfifo is unavailable.
    const script = `
      import { execFileSync } from 'node:child_process'
      import { mkdirSync } from 'node:fs'
      import { frameContainer } from ${JSON.stringify(new URL('../src/frame.ts', import.meta.url).href)}
      const file = ${JSON.stringify(fifo)}
      if (process.platform === 'win32') mkdirSync(file)
      else execFileSync('mkfifo', [file])
      const started = Date.now()
      let failed = false
      try { frameContainer(file) } catch (error) { failed = error.message.includes('不是可读的视频文件') }
      if (!failed || Date.now() - started >= 1000) process.exit(1)
    `
    try {
      await new Promise<void>((resolve, reject) => {
        // The source condition resolves workspace packages to TypeScript, so no prior build is needed.
        execFile(process.execPath, ['--conditions=@folio/source', '--experimental-strip-types', '-e', script], { timeout: 5_000 }, error => (error === null ? resolve() : reject(error)))
      })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses an m3u8 renamed to mp4, and a real playlist extension', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-sniff-'))
    try {
      const fake = join(dir, 'x.mp4')
      await writeFile(fake, '#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n')
      expect(() => frameContainer(fake)).toThrow(FrameError)
      expect(() => frameContainer(join(dir, 'play.m3u8'))).toThrow(/unsupported video type/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('captures a frame from a generated mp4', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'wb-frame-'))
    const video = join(dir, 'clip.mp4')
    try {
      await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=10:duration=1', video])
      const png = await captureFrame(video, 0.2)
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
      const audio = join(dir, 'audio.mp4')
      await ffmpeg(['-y', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=8000:cl=mono', '-t', '1', '-c:a', 'aac', audio])
      await expect(captureFrame(audio, 0)).rejects.toThrow(/没有视频流/)
      for (const t of [Number.NaN, Number.POSITIVE_INFINITY, -1, '1' as unknown as number, null as unknown as number, undefined as unknown as number]) {
        expect(() => captureFrame(video, t)).toThrow(/invalid time/)
      }
      expect(() => captureFrame(video, 0, { maxWidth: 'scale=320,drawtext=textfile=/etc/passwd' as unknown as number })).toThrow(/maxWidth/)
      const both = await captureFrameWith(video, 0.2, { signature: true })
      expect(both.signature).toHaveLength(256)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('exec abort', () => {
  it('kills ffmpeg on abort and reports aborted instead of a NaN timeout', async () => {
    const controller = new AbortController()
    const pending = execCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5', '-f', 'null', '-'], {
      timeoutMs: 30_000, signal: controller.signal,
    })
    setTimeout(() => controller.abort(), 200)
    await expect(pending).rejects.toThrow(/aborted/)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect(liveChildren.size).toBe(0)
  })

  it('does not crash when a large stdin is aborted', async () => {
    const controller = new AbortController()
    const pending = execCommand('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0', '-f', 'null', '-'], {
      timeoutMs: 10_000, signal: controller.signal, input: Buffer.alloc(2 * 1024 * 1024, 1),
    })
    setTimeout(() => controller.abort(), 5)
    await expect(pending).rejects.toThrow(/aborted|exited/)
  })
})

const FIXTURES = process.env.FOLIO_FIXTURES
const LECTURE_FLV = FIXTURES ? join(FIXTURES, 'sample-lecture.flv') : ''

describe.skipIf(!LECTURE_FLV || !existsSync(LECTURE_FLV))('real lecture flv', () => {
  it('captures t=750 even though the extension is wrong', async () => {
    const fh = await open(LECTURE_FLV, 'r')
    const header = Buffer.alloc(16)
    try {
      await fh.read(header, 0, 16, 0)
    } finally {
      await fh.close()
    }
    expect(header.subarray(4, 8).toString('ascii')).toBe('ftyp')
    const png = await captureFrame(LECTURE_FLV, 750, { timeoutMs: 120_000 })
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a')
    expect(png.length).toBeGreaterThan(1000)
  }, 150_000)
})
