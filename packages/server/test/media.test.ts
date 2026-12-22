import { windows, linkDirectory } from './fs-fixtures.ts'
import { execFile } from 'node:child_process'
import { readdirSync, createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mediaOpenStreams, parseByteRange } from '../src/media/media.ts'
import { startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, createReadStream: vi.fn(fs.createReadStream) }
})

const exec = promisify(execFile)

async function makeMp4(file: string, seconds = 1): Promise<Buffer> {
  await exec('ffmpeg', ['-y', '-f', 'lavfi', '-i', `color=c=black:s=160x120:d=${seconds}`, '-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file], { timeout: 30_000 })
  return readFile(file)
}

function fdCount(): number {
  return readdirSync('/proc/self/fd').length
}

describe('parseByteRange', () => {
  it('covers start, middle, suffix, open end, and rejects the rest', () => {
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ kind: 'ok', start: 0, end: 9 })
    expect(parseByteRange('bytes=90-', 100)).toEqual({ kind: 'ok', start: 90, end: 99 })
    expect(parseByteRange('bytes=-10', 100)).toEqual({ kind: 'ok', start: 90, end: 99 })
    expect(parseByteRange('bytes=50-1000', 100)).toEqual({ kind: 'ok', start: 50, end: 99 })
    expect(parseByteRange('bytes=100-110', 100).kind).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-1,2-3', 100).kind).toBe('multipart')
    expect(parseByteRange('bytes=0-1, 4-5', 100).kind).toBe('multipart')
    expect(parseByteRange('bytes=20-10', 100).kind).toBe('unsatisfiable')
    expect(parseByteRange('bytes=0-0', 0).kind).toBe('unsatisfiable')
    expect(parseByteRange('bytes=-500', 100)).toEqual({ kind: 'ok', start: 0, end: 99 })
    expect(parseByteRange('bytes=abc', 100).kind).toBe('invalid')
    expect(parseByteRange('bytes=-0', 100).kind).toBe('unsatisfiable')
    expect(parseByteRange('bytes=-', 100).kind).toBe('invalid')
  })
})

describe('GET /media', () => {
  let t: TestServer
  let mp4: Buffer
  let id: string
  const extra: string[] = []

  beforeAll(async () => {
    const base = await mkdtemp(join(tmpdir(), 'wb-media-'))
    extra.push(base)
    mp4 = await makeMp4(join(base, 'clip.mp4'))
    t = await startTestServer()
    await writeFile(join(t.dir, 'clip.mp4'), mp4)
    const client = await t.connect()
    id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
  }, 40_000)

  afterAll(async () => {
    await t.stop()
    for (const dir of extra) await rm(dir, { recursive: true, force: true })
  })

  const headers = (): Record<string, string> => ({ cookie: t.cookie })

  it('refuses anonymous callers, the MCP token, unknown ids and bad ids', async () => {
    expect((await fetch(`${t.running.origin}/media/${id}`)).status).toBe(401)
    const mcp = await fetch(`${t.running.origin}/media/${id}`, { headers: { authorization: `Bearer ${t.server.mcpToken}` } })
    expect(mcp.status).toBe(401)
    expect((await fetch(`${t.running.origin}/media/no-such-video`, { headers: headers() })).status).toBe(404)
    expect((await fetch(`${t.running.origin}/media/NOT_VALID`, { headers: headers() })).status).toBe(404)
  })

  it('serves the file, ranges, HEAD and 416', async () => {
    const whole = await fetch(`${t.running.origin}/media/${id}`, { headers: headers() })
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-type')).toBe('video/mp4')
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    expect(whole.headers.get('cache-control')).toBe('private, no-cache')
    expect(whole.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(whole.headers.get('etag')).toBeTruthy()
    const etag = whole.headers.get('etag') ?? ''
    const cached = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), 'if-none-match': etag } })
    expect(cached.status).toBe(304)
    const stale = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), 'if-modified-since': 'Thu, 01 Jan 1970 00:00:00 GMT' } })
    expect(stale.status).toBe(200)
    expect(whole.headers.get('x-content-type-options')).toBe('nosniff')
    expect(Buffer.from(await whole.arrayBuffer()).equals(mp4)).toBe(true)

    const head = await fetch(`${t.running.origin}/media/${id}`, { method: 'HEAD', headers: { ...headers(), range: 'bytes=0-3' } })
    expect(head.status).toBe(206)
    expect(head.headers.get('content-range')).toBe(`bytes 0-3/${mp4.length}`)
    expect(head.headers.get('content-length')).toBe('4')
    expect((await head.arrayBuffer()).byteLength).toBe(0)

    const cases: [string, number, number][] = [
      ['bytes=0-7', 0, 7],
      ['bytes=10-20', 10, 20],
      ['bytes=40-', 40, mp4.length - 1],
      [`bytes=-8`, mp4.length - 8, mp4.length - 1],
    ]
    for (const [range, start, end] of cases) {
      const response = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range } })
      expect(response.status, range).toBe(206)
      expect(response.headers.get('content-range')).toBe(`bytes ${start}-${end}/${mp4.length}`)
      expect(response.headers.get('content-length')).toBe(String(end - start + 1))
      expect(Buffer.from(await response.arrayBuffer()).equals(mp4.subarray(start, end + 1))).toBe(true)
    }
    const over = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range: `bytes=${mp4.length}-` } })
    expect(over.status).toBe(416)
    expect(over.headers.get('content-range')).toBe(`bytes */${mp4.length}`)
    const multi = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range: 'bytes=0-1,2-3' } })
    expect(multi.status).toBe(416)
    expect(multi.headers.get('content-range')).toBe(`bytes */${mp4.length}`)
    expect((await multi.arrayBuffer()).byteLength).toBe(0)

    const probe = await fetch(`${t.running.origin}/media/${id}`, { method: 'HEAD', headers: headers() })
    const tag = probe.headers.get('etag') ?? ''
    const modified = probe.headers.get('last-modified') ?? ''
    const ranged = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range: 'bytes=0-3', 'if-range': tag } })
    expect(ranged.status).toBe(206)
    const mismatch = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range: 'bytes=0-3', 'if-range': 'W/"other"' } })
    expect(mismatch.status).toBe(200)
    expect(Number(mismatch.headers.get('content-length'))).toBe(mp4.length)
    const dated = await fetch(`${t.running.origin}/media/${id}`, { headers: { ...headers(), range: 'bytes=0-3', 'if-range': modified } })
    expect(dated.status).toBe(206)
  })

  it('does not serve other files under .folio', async () => {
    await mkdir(join(t.dir, '.folio'), { recursive: true })
    await writeFile(join(t.dir, '.folio', 'secret.txt'), 'hidden')
    const leaked = await fetch(`${t.running.origin}/media/../.folio/secret.txt`, { headers: headers(), redirect: 'manual' })
    expect(leaked.status).not.toBe(200)
    const text = await leaked.text()
    expect(text).not.toContain('hidden')
  })

  it('serves sidecar subtitles in UTF-8, UTF-16, GBK and ASS, else 404', async () => {
    await writeFile(join(t.dir, 'clip.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhello\n')
    const utf8 = await fetch(`${t.running.origin}/media/${id}/subtitles.json`, { headers: headers() })
    expect(utf8.status).toBe(200)
    const utf8Body = (await utf8.json()) as { segments: { text: string }[]; file: string; source: string }
    expect(utf8Body.file).toBe('clip.srt')
    expect(utf8Body.source).toBe('external')
    expect(utf8Body.segments[0]?.text).toContain('hello')

    await writeFile(join(t.dir, 'wide.mp4'), mp4)
    await writeFile(join(t.dir, 'wide.srt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('1\n00:00:00,000 --> 00:00:01,000\n甲\n', 'utf16le')]))
    const client = await t.connect()
    const wide = (await client.call('materials/register', { path: 'wide.mp4' })).material.id
    const utf16 = await fetch(`${t.running.origin}/media/${wide}/subtitles.json`, { headers: headers() })
    expect(((await utf16.json()) as { segments: { text: string }[] }).segments[0]?.text).toContain('甲')

    await writeFile(join(t.dir, 'han.mp4'), mp4)
    await writeFile(join(t.dir, 'han.srt'), Buffer.concat([Buffer.from([0x84, 0x31, 0x95, 0x33]), Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHi\n')]))
    const han = (await client.call('materials/register', { path: 'han.mp4' })).material.id
    const gbk = await fetch(`${t.running.origin}/media/${han}/subtitles.json`, { headers: headers() })
    expect(((await gbk.json()) as { segments: { text: string }[] }).segments[0]?.text).toContain('Hi')

    await writeFile(join(t.dir, 'notes.mp4'), mp4)
    await writeFile(join(t.dir, 'notes.ass'), '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Frame text\n')
    const ass = (await client.call('materials/register', { path: 'notes.mp4' })).material.id
    const assBody = await fetch(`${t.running.origin}/media/${ass}/subtitles.json`, { headers: headers() })
    expect(((await assBody.json()) as { segments: { text: string }[] }).segments.some(row => row.text.includes('Frame text'))).toBe(true)

    await writeFile(join(t.dir, 'bare.mp4'), mp4)
    const bare = (await client.call('materials/register', { path: 'bare.mp4' })).material.id
    expect((await fetch(`${t.running.origin}/media/${bare}/subtitles.json`, { headers: headers() })).status).toBe(404)
    const headMissing = await fetch(`${t.running.origin}/media/${bare}/subtitles.json`, { method: 'HEAD', headers: headers() })
    expect(headMissing.status).toBe(404)
    const headFound = await fetch(`${t.running.origin}/media/${id}/subtitles.json`, { method: 'HEAD', headers: headers() })
    expect(headFound.status).toBe(200)
    expect((await headFound.arrayBuffer()).byteLength).toBe(0)
  })

  it('rejects frame traversal and symlinks', async () => {
    const frames = join(t.dir, '.folio', 'materials', id, 'frames')
    await mkdir(frames, { recursive: true })
    await writeFile(join(frames, '0001.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    const ok = await fetch(`${t.running.origin}/media/${id}/frames/0001.png`, { headers: headers() })
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/png')
    for (const bad of ['..%2f..%2fsecret.txt', '..%2Fsecret.txt', '%2e%2e%2fsecret.txt', 'a%5cb.png', '0001.png%00.png']) {
      expect((await fetch(`${t.running.origin}/media/${id}/frames/${bad}`, { headers: headers() })).status, bad).toBe(404)
    }
    await writeFile(join(t.dir, '.folio', 'secret.txt'), 'nope')
    if (windows) await linkDirectory(join(t.dir, '.folio'), join(frames, 'link.png'))
    else await symlink(join(t.dir, '.folio', 'secret.txt'), join(frames, 'link.png'))
    expect((await fetch(`${t.running.origin}/media/${id}/frames/link.png`, { headers: headers() })).status).toBe(404)
  })

  it('closes the file when the client disconnects', async () => {
    const before = process.platform === 'linux' ? fdCount() : undefined
    const streams = vi.mocked(createReadStream)
    streams.mockClear()
    const streamsBefore = mediaOpenStreams()
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port: t.running.port, path: `/media/${id}`, headers: { cookie: t.cookie, range: 'bytes=0-' } },
        response => {
          response.once('data', () => req.destroy())
          response.on('close', () => resolve())
          response.on('error', () => resolve())
        },
      )
      req.on('error', () => resolve())
      req.end()
      req.setTimeout(5000, () => reject(new Error('timeout')))
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    if (before !== undefined) expect(fdCount()).toBeLessThanOrEqual(before + 2)
    expect(streams).toHaveBeenCalled()
    for (const stream of streams.mock.results) {
      expect(stream.type).toBe('return')
      expect(stream.value.closed).toBe(true)
    }
    expect(mediaOpenStreams()).toBeLessThanOrEqual(streamsBefore)
  })

  it('refuses a source or sidecar that is a symlink into .folio', async () => {
    await mkdir(join(t.dir, '.folio'), { recursive: true })
    await writeFile(join(t.dir, '.folio', 'settings.yml'), 'secret: true')
    await writeFile(join(t.dir, 'linked.mp4'), mp4)
    await mkdir(join(t.dir, 'media'), { recursive: true })
    await writeFile(join(t.dir, 'media', 'real.mp4'), mp4)
    await writeFile(join(t.dir, 'media', 'real.srt'), '1\n00:00:01,000 --> 00:00:02,000\nbeside the real file\n')
    const client = await t.connect()
    const linked = (await client.call('materials/register', { path: 'linked.mp4' })).material.id
    const real = (await client.call('materials/register', { path: 'media/real.mp4' })).material.id
    await rm(join(t.dir, 'linked.mp4'))
    if (windows) await linkDirectory(join(t.dir, '.folio'), join(t.dir, 'linked.mp4'))
    else await symlink(join(t.dir, '.folio', 'settings.yml'), join(t.dir, 'linked.mp4'))
    await writeFile(join(t.dir, 'linked.srt'), '1\n00:00:00,000 --> 00:00:01,000\nnope\n')
    await rm(join(t.dir, 'linked.srt'))
    if (windows) await linkDirectory(join(t.dir, '.folio'), join(t.dir, 'linked.srt'))
    else await symlink(join(t.dir, '.folio', 'settings.yml'), join(t.dir, 'linked.srt'))
    const video = await fetch(`${t.running.origin}/media/${linked}`, { headers: headers() })
    expect(video.status).toBe(404)
    expect(await video.text()).not.toContain('secret')
    const sub = await fetch(`${t.running.origin}/media/${linked}/subtitles.json`, { headers: headers() })
    expect(sub.status).toBe(404)
    expect(await sub.text()).not.toContain('secret')

    await writeFile(join(t.dir, 'alias.srt'), '1\n00:00:00,000 --> 00:00:01,000\nwrong directory\n')
    if (windows) await linkDirectory(join(t.dir, 'media'), join(t.dir, 'alias'))
    else await symlink(join(t.dir, 'media', 'real.mp4'), join(t.dir, 'alias.mp4'))
    const alias = (await client.call('materials/register', { path: windows ? 'alias/real.mp4' : 'alias.mp4' })).material.id
    const via = await fetch(`${t.running.origin}/media/${alias}/subtitles.json`, { headers: headers() })
    expect(via.status).toBe(200)
    const viaBody = (await via.json()) as { segments: { text: string }[]; file: string }
    expect(viaBody.file).toBe('real.srt')
    expect(viaBody.segments[0]?.text).toContain('beside the real file')
  })

  it('refuses a sidecar subtitle that is a symlink outside the workspace', async () => {
    // A cloned repo can ship `lecture.srt -> /elsewhere/private.srt`; the player fetches it on open.
    const outside = await mkdtemp(join(tmpdir(), 'wb-media-out-'))
    extra.push(outside)
    await writeFile(join(outside, 'private.srt'), '1\n00:00:01,000 --> 00:00:02,000\nPRIVATE-OUTSIDE\n')
    await writeFile(join(t.dir, 'leak.mp4'), mp4)
    if (windows) await linkDirectory(outside, join(t.dir, 'leak.srt'))
    else await symlink(join(outside, 'private.srt'), join(t.dir, 'leak.srt'))
    const client = await t.connect()
    const id = (await client.call('materials/register', { path: 'leak.mp4' })).material.id
    const sub = await fetch(`${t.running.origin}/media/${id}/subtitles.json`, { headers: headers() })
    expect(sub.status).toBe(404)
    expect(await sub.text()).not.toContain('PRIVATE-OUTSIDE')
    const head = await fetch(`${t.running.origin}/media/${id}/subtitles.json`, { method: 'HEAD', headers: headers() })
    expect(head.status).toBe(404)
  })

  it('answers 404 when .folio itself points outside, and 409 when the registry is read-only', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'wb-media-out-'))
    extra.push(outside)
    await writeFile(join(outside, 'elsewhere.mp4'), mp4)
    await writeFile(join(t.dir, 'inside.mp4'), mp4)
    const client = await t.connect()
    const inside = (await client.call('materials/register', { path: 'inside.mp4' })).material.id
    await rm(join(t.dir, '.folio'), { recursive: true, force: true })
    await linkDirectory(outside, join(t.dir, '.folio'))
    for (const path of [`/media/${inside}`, `/media/${inside}/frames/0001.png`, `/media/${inside}/subtitles.json`]) {
      const response = await fetch(`${t.running.origin}${path}`, { headers: headers() })
      expect(response.status, path).toBe(404)
      const body = await response.text()
      expect(body).not.toContain(t.dir)
      expect(body).not.toContain(outside)
    }
    await unlink(join(t.dir, '.folio'))
  })

  it('answers 409 when the registry was written by a newer version', async () => {
    await mkdir(join(t.dir, '.folio'), { recursive: true })
    const frames = join(t.dir, '.folio', 'materials', id, 'frames')
    await mkdir(frames, { recursive: true })
    await writeFile(join(frames, '0001.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(t.dir, '.folio', 'materials.json'), `${JSON.stringify({ version: 99, materials: [], retired: [] })}\n`)
    await fetch(`${t.running.origin}/media/${id}/frames/0001.png`, { headers: headers() })
    const frame = await fetch(`${t.running.origin}/media/${id}/frames/0001.png`, { headers: headers() })
    expect(frame.status).toBe(409)
    const body = await frame.text()
    expect(body).not.toContain(t.dir)
    expect(body).toContain('read_only')
    await utimes(join(t.dir, 'clip.mp4'), new Date(), new Date())
  })
})
