import { execFile } from 'node:child_process'
import { readFile, readdir, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { startTestServer } from './helpers.ts'
import type { TestServer } from './helpers.ts'
import type { PreprocessStatus } from '../src/gateway.ts'
import { describePreprocessError } from '../src/media/preprocess.ts'

const leftovers: string[] = []
afterEach(async () => {
  await Promise.all(leftovers.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', ['-y', '-v', 'error', ...args], { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
  })
}

async function video(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true })
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(dir, 'clip.mp4')])
  await writeFile(path.join(dir, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,000\nhello rank.\n')
}

async function solid(file: string, color: string): Promise<void> {
  await ffmpeg(['-f', 'lavfi', '-i', `color=c=${color}:s=320x180:d=1:r=5`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file])
}

async function waitDone(client: Awaited<ReturnType<TestServer['connect']>>, id: string): Promise<void> {
  await client.waitFor(
    message => message.type === 'preprocess/progress' && message.status.materialId === id && (message.status.phase === 'done' || message.status.phase === 'failed'),
    { timeoutMs: 25_000 },
  )
}

/** Average colour of a raw rgb24 frame, so two solid-colour videos can be told apart. */
async function frameColor(png: string): Promise<{ r: number; g: number; b: number }> {
  const raw = path.join(path.dirname(png), 'raw.rgb')
  await ffmpeg(['-i', png, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', raw])
  const bytes = await readFile(raw)
  await rm(raw, { force: true })
  let r = 0
  let g = 0
  let b = 0
  const pixels = bytes.length / 3
  for (let i = 0; i < bytes.length; i += 3) {
    r += bytes[i] ?? 0
    g += bytes[i + 1] ?? 0
    b += bytes[i + 2] ?? 0
  }
  return { r: r / pixels, g: g / pixels, b: b / pixels }
}

describe('preprocess error text', () => {
  it('maps timeouts, a missing ffmpeg, connection failures and auth errors to Chinese', () => {
    expect(describePreprocessError('ffmpeg timed out after 30s')).toContain('截取视频画面超时')
    expect(describePreprocessError('ffmpeg is not installed or not on PATH')).toContain('找不到 ffmpeg')
    expect(describePreprocessError('ffprobe is not installed')).toContain('找不到 ffmpeg')
    expect(describePreprocessError('upstream fetch failed: ECONNREFUSED')).toContain('AI 服务暂时连不上')
    expect(describePreprocessError('HTTP 401 unauthorized')).toContain('密钥无效')
    const other = describePreprocessError('disk full')
    expect(other.startsWith('预处理失败：')).toBe(true)
    expect(other).toContain('disk full')
  })
})

describe('preprocess gateway', () => {
  const servers: TestServer[] = []
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => server.stop()))
  })

  it('runs to done, pushes progress, survives a restart, and maps retry and cancel', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-pre-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await video(dir)
    const server = await startTestServer({ dir, log: message => console.error('[wb]', message) })
    servers.push(server)
    const client = await server.connect()
    // Non-AI preprocessing runs without an external AI backend.
    const registered = await client.call('materials/register', { path: 'clip.mp4' })
    const id = registered.material.id
    const missing = await client.request('preprocess/start', { materialId: 'missing-id' })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error.code).toBe('not_found')

    const started = await client.call('preprocess/start', { materialId: id }, 20_000)
    expect(['queued', 'running', 'done']).toContain(started.status.phase)
    const duplicate = await client.call('preprocess/start', { materialId: id })
    expect(duplicate.status.materialId).toBe(id)
    const progress: PreprocessStatus[] = []
    await client.waitFor(message => {
      if (message.type !== 'preprocess/progress') return false
      progress.push(message.status)
      return message.status.phase === 'done' || message.status.phase === 'failed'
    }, { timeoutMs: 20_000 }).catch(error => {
      throw new Error(`${error instanceof Error ? error.message : String(error)} last=${JSON.stringify(progress.at(-1))}`)
    })
    expect(progress.length).toBeGreaterThan(0)
    const status = await client.call('preprocess/status', { materialId: id })
    expect(status.items[0]?.phase).toBe('done')
    expect(status.items[0]?.stages.find(stage => stage.stage === 'probe')?.status).toBe('done')
    expect(status.items[0]?.stages.find(stage => stage.stage === 'understanding')?.status).toBe('skipped')
    expect(status.items[0]?.aiAvailable).toBe(false)
    expect(status.items[0]?.runId).toBeTruthy()
    expect(progress.at(-1)?.runId).toBe(status.items[0]?.runId)
    const presets = await client.call('preprocess/presets', {})
    expect(presets.presets[0]).toMatchObject({ id: 'video-default', isDefault: true })
    await client.close()
    await server.stop()

    const restarted = await startTestServer({ dir })
    servers.push(restarted)
    const next = await restarted.connect()
    const after = await next.call('preprocess/status', {})
    const previous = after.items.find(item => item.materialId === id)
    expect(previous?.phase).toBe('done')
    const previousRun = previous?.runId
    const previousStarted = previous?.runStartedAt
    expect(previousRun).toBeTruthy()
    const failed = await next.call('preprocess/start', { materialId: id, mode: 'retry-failed' })
    expect(failed.status.materialId).toBe(id)
    await next.waitFor(message => message.type === 'preprocess/progress' && message.status.materialId === id && (message.status.phase === 'done' || message.status.phase === 'failed'), { timeoutMs: 20_000 })
    const retried = await next.call('preprocess/status', { materialId: id })
    const again = retried.items[0]
    expect(again?.phase).toBe('done')
    expect(again?.runId).toBeTruthy()
    expect(again?.runId).not.toBe(previousRun)
    expect(again?.runStartedAt === undefined || previousStarted === undefined || again.runStartedAt > previousStarted).toBe(true)
    const currentMeta = await next.call('materials/get', { id })
    const forced = await next.call(
      'preprocess/start',
      { materialId: id, mode: 'restart', expectedTranscriptRevision: currentMeta.transcriptRevision },
      20_000,
    )
    expect(['queued', 'running', 'done']).toContain(forced.status.phase)
    const cancelled = await next.call('preprocess/cancel', { materialId: id })
    expect(['cancelled', 'done', 'queued', 'running']).toContain(cancelled.status.phase)
  }, 90_000)

  it('refuses to remove a running material and allows it after cancel', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-pre-rm-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await video(dir)
    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    // Non-AI preprocessing runs without an external AI backend.
    const id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
    await client.call('preprocess/start', { materialId: id })
    const running = await client.waitFor(
      message => message.type === 'preprocess/progress' && message.status.materialId === id && message.status.phase === 'running',
      { timeoutMs: 20_000 },
    )
    expect(running.type).toBe('preprocess/progress')
    const refused = await client.request('materials/remove', { id })
    expect(refused.ok).toBe(false)
    if (!refused.ok) {
      expect(refused.error.code).toBe('conflict')
      expect(refused.error.message).toContain('预处理正在进行')
    }
    expect((await client.call('materials/list', {})).materials.some(row => row.id === id)).toBe(true)
    await client.call('preprocess/cancel', { materialId: id })
    await client.call('materials/remove', { id })
    expect((await client.call('materials/list', {})).materials.some(row => row.id === id)).toBe(false)
  }, 60_000)

  it('serialises a start and a remove sent at the same time', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-pre-race-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await video(dir)
    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    // Non-AI preprocessing runs without an external AI backend.
    const id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
    // Sent back to back: before the fix the remove could pass its running check while the start
    // was still between its own checks, deleting the material under a queued job.
    const [started, removed] = await Promise.all([
      client.request('preprocess/start', { materialId: id }),
      client.request('materials/remove', { id }),
    ])
    expect(started.ok).toBe(true)
    expect(removed.ok).toBe(false)
    if (!removed.ok) expect(removed.error.code).toBe('conflict')
    expect((await client.call('materials/list', {})).materials.some(row => row.id === id)).toBe(true)
    await client.call('preprocess/cancel', { materialId: id })
  }, 60_000)

  it('refreshes a stale fingerprint before continue so frames come from the new file', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-pre-stale-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await mkdir(dir, { recursive: true })
    const file = path.join(dir, 'clip.mp4')
    await solid(file, 'red')
    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    // Non-AI preprocessing runs without an external AI backend.
    const id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
    await client.call('preprocess/start', { materialId: id, mode: 'continue' })
    await waitDone(client, id)
    const before = await client.call('materials/get', { id })
    const oldFingerprint = before.manifest?.sourceFingerprint
    expect(oldFingerprint).toBeTruthy()
    await solid(file, 'blue')
    const listed = await client.call('materials/list', {})
    expect(listed.materials.find(row => row.id === id)?.stale).toBe(true)
    await client.call('preprocess/start', { materialId: id, mode: 'continue' })
    await waitDone(client, id)
    let after = await client.call('materials/get', { id })
    let row = (await client.call('materials/list', {})).materials.find(item => item.id === id)
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline && after.manifest?.sourceFingerprint !== row?.fingerprint) {
      await new Promise(resolve => setTimeout(resolve, 200))
      after = await client.call('materials/get', { id })
      row = (await client.call('materials/list', {})).materials.find(item => item.id === id)
    }
    expect(row?.stale).toBe(false)
    expect(after.manifest?.sourceFingerprint, `registry=${row?.fingerprint} old=${oldFingerprint}`).toBe(row?.fingerprint)
    expect(after.manifest?.sourceFingerprint).not.toBe(oldFingerprint)
    const framesDir = path.join(dir, '.folio', 'materials', id, 'frames')
    const framesReady = Date.now() + 8_000
    while (Date.now() < framesReady && !(await stat(path.join(dir, '.folio', 'materials', id, 'frames.json')).then(() => true, () => false))) {
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    const frames = await readdir(framesDir)
    const first = frames.filter(name => name.endsWith('.png')).sort()[0]
    expect(first).toBeTruthy()
    const color = await frameColor(path.join(dir, '.folio', 'materials', id, 'frames', first ?? ''))
    expect(color.b).toBeGreaterThan(color.r + 40)
  }, 90_000)

  it('reports a corrupt or unsupported manifest as failed, and restart rebuilds a corrupt one', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'wb-pre-corrupt-'))
    leftovers.push(base)
    const dir = path.join(base, 'workspace')
    await video(dir)
    const server = await startTestServer({ dir })
    servers.push(server)
    const client = await server.connect()
    // Non-AI preprocessing runs without an external AI backend.
    const id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
    const manifestFile = path.join(dir, '.folio', 'materials', id, 'manifest.json')
    await mkdir(path.dirname(manifestFile), { recursive: true })
    await writeFile(manifestFile, '{ not json')
    await client.call('preprocess/start', { materialId: id })
    const bad = await client.call('preprocess/status', { materialId: id })
    expect(bad.items[0]?.phase).toBe('failed')
    expect(bad.items[0]?.retryable).toBe(true)
    expect(bad.items[0]?.error).toContain('预处理记录已损坏')

    await writeFile(manifestFile, JSON.stringify({ version: 99, materialId: id }))
    const newer = await client.call('preprocess/status', { materialId: id })
    expect(newer.items[0]?.phase).toBe('failed')
    expect(newer.items[0]?.retryable).toBe(false)
    expect(newer.items[0]?.error).toContain('请升级后再处理')

    await writeFile(manifestFile, '{ still broken')
    await client.call('preprocess/start', { materialId: id, mode: 'restart' })
    await waitDone(client, id)
    const rebuilt = await client.call('preprocess/status', { materialId: id })
    expect(rebuilt.items[0]?.phase).toBe('done')
  }, 60_000)
})
