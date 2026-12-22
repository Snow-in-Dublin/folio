import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MaterialStore } from '../src/media/materials.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

const cleanup: string[] = []
const servers: TestServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop()))
  await Promise.all(cleanup.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

function ffmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout: 30_000 }, error => (error === null ? resolve() : reject(error)))
  })
}

const SRT = [
  '1',
  '00:00:00,000 --> 00:00:01,000',
  '矩阵的秩',
  '',
  '2',
  '00:00:01,000 --> 00:00:02,000',
  '矩阵的零空间',
  '',
  '3',
  '00:00:02,000 --> 00:00:03,000',
  '秩加零化度等于列数',
  '',
].join('\n')

/** A server with one registered `clip.mp4`, its transcript written by `preprocess/start`. */
async function setup(options: { trusted?: boolean } = {}): Promise<{ server: TestServer, client: TestClient, id: string, dir: string }> {
  const base = await mkdtemp(join(tmpdir(), 'wb-corr-'))
  cleanup.push(base)
  const dir = join(base, 'workspace')
  await mkdir(dir, { recursive: true })
  await ffmpeg(['-f', 'lavfi', '-i', 'testsrc=size=32x32:rate=5:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'clip.mp4')])
  await writeFile(join(dir, 'clip.srt'), SRT)
  const server = await startTestServer({
    dir,
    ...(options.trusted === false ? { trustInitialWorkspace: false } : {}),
  })
  servers.push(server)
  const client = await server.connect()
  const id = (await client.call('materials/register', { path: 'clip.mp4' })).material.id
  return { server, client, id, dir }
}

async function transcriptFile(dir: string, id: string): Promise<{ segments: { start: number, end: number, text: string }[], corrected?: { at: string, by: string } }> {
  return JSON.parse(await readFile(join(dir, '.folio', 'materials', id, 'transcript.json'), 'utf8'))
}

/** Writes `transcript.json` and, optionally, the backup, without running the pipeline. */
async function seedTranscript(dir: string, id: string, segments: { start: number, end: number, text: string }[], backup?: typeof segments): Promise<void> {
  const folder = join(dir, '.folio', 'materials', id)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'transcript.json'), `${JSON.stringify({ version: 1, source: 'external', segments }, null, 2)}\n`)
  if (backup !== undefined) {
    await writeFile(join(folder, 'transcript.original.json'), `${JSON.stringify({ version: 1, source: 'external', segments: backup }, null, 2)}\n`)
  }
}

const LINES = [
  { start: 0, end: 1, text: '矩阵的秩' },
  { start: 1, end: 2, text: '矩阵的零空间' },
  { start: 2, end: 3, text: '秩加零化度等于列数' },
]

async function baseline(client: TestClient, id: string) {
  return { id, revision: (await client.call('materials/transcript', { id })).revision }
}

describe('materials/transcript/edit', () => {
  it('rewrites the named lines, records a manual correction and returns them', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    const result = await client.call('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 1, text: '零空间的维数' }] })
    expect(result.segments).toEqual([{ n: 1, start: 1, end: 2, text: '零空间的维数' }])
    expect(result.corrected?.by).toBe('manual')
    const file = await transcriptFile(dir, id)
    expect(file.segments.map(segment => segment.text)).toEqual(['矩阵的秩', '零空间的维数', '秩加零化度等于列数'])
    expect(file.corrected?.by).toBe('manual')
    // The first correction saves the untouched transcript.
    const backup = JSON.parse(await readFile(join(dir, '.folio', 'materials', id, 'transcript.original.json'), 'utf8'))
    expect(backup.segments.map((segment: { text: string }) => segment.text)).toEqual(LINES.map(line => line.text))
  })

  it('rejects an out-of-range line, an empty line, a line over 2000 characters and more than 500 edits', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    const outOfRange = await client.request('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 3, text: 'x' }] })
    expect(outOfRange).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    if (!outOfRange.ok) expect(outOfRange.error.message).toContain('第 4 行不存在')
    expect(await client.request('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 0, text: '' }] })).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    const long = await client.request('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 0, text: 'x'.repeat(2001) }] })
    expect(long).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    const many = await client.request('materials/transcript/edit', {
      ...await baseline(client, id),
      edits: Array.from({ length: 501 }, (_, n) => ({ n: n % 3, text: `第${n}行` })),
    })
    expect(many).toMatchObject({ ok: false, error: { code: 'invalid_params' } })
    // Nothing was written by the rejected requests.
    const file = await transcriptFile(dir, id)
    expect(file.corrected).toBeUndefined()
    expect(file.segments.map(segment => segment.text)).toEqual(LINES.map(line => line.text))
  })

  it('refuses a transcript that does not exist and an unknown material', async () => {
    const { client, id } = await setup()
    expect(await client.request('materials/transcript/edit', { id, revision: '0'.repeat(64), edits: [{ n: 0, text: 'x' }] })).toMatchObject({ ok: false, error: { code: 'not_ready' } })
    expect(await client.request('materials/transcript/edit', { id: 'missing', revision: '0'.repeat(64), edits: [{ n: 0, text: 'x' }] })).toMatchObject({ ok: false, error: { code: 'not_found' } })
  })
})

describe('materials/transcript/restore', () => {
  it('puts the backup back and clears the correction record', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    await client.call('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 0, text: '改过的' }] })
    const restored = await client.call('materials/transcript/restore', { ...await baseline(client, id) })
    expect(restored.total).toBe(3)
    expect(restored.segments.map(segment => segment.text)).toEqual(LINES.map(line => line.text))
    const file = await transcriptFile(dir, id)
    expect(file.corrected).toBeUndefined()
    expect(file.segments[0]?.text).toBe('矩阵的秩')
  })

  it('is not_ready when nothing was ever corrected', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    const response = await client.request('materials/transcript/restore', { ...await baseline(client, id) })
    expect(response).toMatchObject({ ok: false, error: { code: 'not_ready' } })
  })
})

describe('untrusted folder', () => {
  it('refuses edit, correct and restore with fixed Chinese text', async () => {
    const { client, id, dir } = await setup({ trusted: false })
    await seedTranscript(dir, id, LINES)
    for (const [method, params] of [
      ['materials/transcript/edit', { id, edits: [{ n: 0, text: 'x' }] }],
      ['materials/transcript/correct', { id, ns: [0] }],
      ['materials/transcript/restore', { id }],
    ] as const) {
      const response = await client.request(method, { ...params, revision: '0'.repeat(64) } as never)
      expect(response, method).toMatchObject({ ok: false, error: { code: 'untrusted', message: '此文件夹尚未信任，不能修改或校正字幕' } })
    }
    expect((await transcriptFile(dir, id)).segments[0]?.text).toBe('矩阵的秩')
  })
})

describe('corrected field', () => {
  it('records who corrected the transcript and survives a reread', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    const edited = await client.call('materials/transcript/edit', { ...await baseline(client, id), edits: [{ n: 0, text: '手改' }] })
    expect(edited.corrected?.by).toBe('manual')
    expect(Date.parse(edited.corrected?.at ?? '')).not.toBeNaN()
    const read = await client.call('materials/transcript', { id })
    expect(read.segments[0]?.text).toBe('手改')
    // Reading the file directly keeps the field, which is what the UI badge reads.
    expect((await transcriptFile(dir, id)).corrected?.by).toBe('manual')
  })
})

describe('preprocess/start correctSubtitles', () => {
  it('leaves the transcript alone when the switch is off', async () => {
    const { client, id, dir } = await setup()
    await client.call('preprocess/start', { materialId: id }, 30_000)
    await client.waitFor(
      message => message.type === 'preprocess/progress' && message.status.materialId === id && (message.status.phase === 'done' || message.status.phase === 'failed'),
      { timeoutMs: 30_000 },
    )
    const file = await transcriptFile(dir, id)
    expect(file.corrected).toBeUndefined()
    expect(file.segments[0]?.text).toBe('矩阵的秩')
  })
})

describe('字幕条件提交', () => {
  it('双窗口使用同一版本时只允许一次提交，过期还原、过期纠错和迟到的重跑均保留胜方', async () => {
    const { client, server, id, dir } = await setup()
    await seedTranscript(dir, id, LINES)
    const base = await baseline(client, id)
    const second = await server.connect()
    const replies = await Promise.all([client, second].map((c, i) =>
      c.request('materials/transcript/edit', { ...base, edits: [{ n: 0, text: '修改' + i }] })))
    expect(replies.filter(r => r.ok)).toHaveLength(1)
    expect(replies.find(r => !r.ok)).toMatchObject({ error: { code: 'conflict' } })
    const text = '修改' + replies.findIndex(r => r.ok)
    expect(await client.request('materials/transcript/restore', base)).toMatchObject({ error: { code: 'conflict' } })
    expect(await client.request('materials/transcript/correct', { ...base, all: true })).toMatchObject({ error: { code: 'conflict' } })
    const workspace = await Workspace.open(dir)
    try {
      const store = new MaterialStore(workspace)
      const fresh = await store.readTranscript(id)
      expect(fresh.segments[0]?.text).toBe(text)
      await expect(store.publishTranscript(id, base.revision, fresh, fresh)).rejects.toThrow(/待复核/)
      expect((await store.readCorrectionBackup(id)).segments).toEqual(LINES)
      expect((await store.readTranscript(id)).segments[0]?.text).toBe(text)
      await expect(store.commitTranscript(id, await store.transcriptRevision(id),
        { by: 'model', lines: [{ n: 0, before: '不符', text: '建议' }] })).rejects.toMatchObject({ code: 'conflict' })
    } finally {
      workspace.close()
    }
  })

  it('还原生成新版本，替换原稿或视频后拒绝旧写入', async () => {
    const { client, id, dir } = await setup()
    await seedTranscript(dir, id, LINES, LINES)
    const base = await baseline(client, id)
    const restored = await client.call('materials/transcript/restore', base)
    expect(restored.revision).not.toBe(base.revision)
    await writeFile(join(dir, '.folio', 'materials', id, 'transcript.original.json'), '{}')
    expect(await client.request('materials/transcript/restore', { id, revision: restored.revision })).toMatchObject({ error: { code: 'conflict' } })
    const after = await baseline(client, id)
    await writeFile(join(dir, 'clip.mp4'), 'replaced')
    expect(await client.request('materials/transcript/edit', { ...after, edits: [{ n: 0, text: '覆盖' }] })).toMatchObject({ error: { code: 'conflict' } })
    expect((await transcriptFile(dir, id)).segments).toEqual(LINES)
  })
})

it('跨页还原后可访问首尾，旧游标不会读到新版', async () => {
  const { client, id, dir } = await setup()
  const rows = Array.from({ length: 4001 }, (_, n) => ({ start: n, end: n + 1, text: String(n) }))
  await seedTranscript(dir, id, LINES, rows)
  const base = await baseline(client, id)
  const { revision } = await client.call('materials/transcript/restore', base)
  expect(await client.request('materials/transcript', { ...base, offset: 1 })).toMatchObject({ error: { code: 'conflict' } })
  const first = await client.call('materials/transcript', { id, revision })
  expect(first.segments[0]?.text).toBe('0')
  const last = await client.call('materials/transcript', { id, revision, offset: 4000 })
  expect(last.segments[0]?.text).toBe('4000')
})
