import * as fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { UPLOAD_DEFAULT_CHUNK_BYTES } from '@folio/protocol'
import type { UploadStatus } from '@folio/protocol'
import type { WorkspaceStamp } from '../src/gateway.ts'
import { CommitBarrier } from '../src/host/index.ts'
import { SECURITY_HEADERS } from '../src/transport/static.ts'
import { handleUploadPut } from '../src/uploads/http-route.ts'
import { STAGING_SUBDIR, UploadError, UploadService } from '../src/uploads/service.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { linkDirectory } from './fs-fixtures.ts'

function makeStamp(epoch = 1, workspaceId = 'ws-test'): WorkspaceStamp {
  return {
    workspaceId,
    workspaceEpoch: epoch,
    backendInstanceId: 'backend-test',
  }
}

function makePatternBuffer(length: number): Buffer {
  const buf = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i += 1) {
    buf[i] = ((i >>> 16) ^ (i >>> 8) ^ i) & 0xff
  }
  return buf
}

async function startPutServer(service: UploadService): Promise<{
  baseUrl: string
  close(): Promise<void>
}> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const match = /^\/api\/uploads\/([^/]+)$/.exec(url.pathname)
    if (match === null) {
      res.writeHead(404, SECURITY_HEADERS)
      res.end()
      return
    }
    const uploadId = decodeURIComponent(match[1] ?? '')
    const sessionHeader = req.headers['x-session-key']
    const ownerSessionKey = typeof sessionHeader === 'string' ? sessionHeader : ''
    void handleUploadPut(service, req, res, uploadId, ownerSessionKey)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  }
}

describe('UploadService & handleUploadPut', () => {
  let root: string
  let outsideDir: string
  let stamp: WorkspaceStamp
  let barrier: CommitBarrier
  let service: UploadService

  const assertStamp = (incoming: WorkspaceStamp): void => {
    if (
      incoming.workspaceId !== stamp.workspaceId
      || incoming.workspaceEpoch !== stamp.workspaceEpoch
      || incoming.backendInstanceId !== stamp.backendInstanceId
    ) {
      throw new UploadError('stale_workspace', 'stale stamp', 409)
    }
  }

  beforeEach(async () => {
    root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-uploads-ws-')))
    outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'wb-uploads-out-')))
    stamp = makeStamp(1)
    barrier = new CommitBarrier()
    service = new UploadService({
      workspaceRoot: root,
      getActiveStamp: () => stamp,
    })
  })

  afterEach(async () => {
    await service.dispose()
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(outsideDir, { recursive: true, force: true })
  })

  it('U03: streams an 18 MiB file across 5 x 4 MiB HTTP PUT chunks with exact byte equality', async () => {
    const totalBytes = 18 * 1024 * 1024
    const data = makePatternBuffer(totalBytes)
    const progress: UploadStatus[] = []
    const unsubscribe = service.onProgress(item => progress.push(item))
    const server = await startPutServer(service)

    try {
      const prepared = await service.prepare({
        ownerSessionKey: 'sess-a',
        stamp,
        requestId: 'req-18m',
        targetDir: '',
        files: [{ clientId: 'c1', name: 'lecture.mp4', size: totalBytes, lastModified: 1000 }],
      })
      expect(prepared).toHaveLength(1)
      const item = prepared[0]!
      expect(item.state).toBe('ready')
      if (item.state !== 'ready') throw new Error('expected ready')
      expect(item.chunkBytes).toBe(UPLOAD_DEFAULT_CHUNK_BYTES)

      // Staging files stay hidden from Workspace.list.
      const ws = await Workspace.open(root)
      const listing = await ws.list('', { recursive: true })
      expect(listing.entries).toEqual([])

      let offset = 0
      let chunkCount = 0
      while (offset < totalBytes) {
        const end = Math.min(offset + UPLOAD_DEFAULT_CHUNK_BYTES, totalBytes) - 1
        const chunk = data.subarray(offset, end + 1)
        const resp = await fetch(`${server.baseUrl}/api/uploads/${item.uploadId}`, {
          method: 'PUT',
          headers: {
            'x-session-key': 'sess-a',
            'Content-Range': `bytes ${offset}-${end}/${totalBytes}`,
          },
          body: chunk,
        })
        expect(resp.status).toBe(200)
        expect(resp.headers.get('x-content-type-options')).toBe(SECURITY_HEADERS['X-Content-Type-Options'])
        expect(resp.headers.get('cache-control')).toBe(SECURITY_HEADERS['Cache-Control'])
        expect(resp.headers.get('x-frame-options')).toBe(SECURITY_HEADERS['X-Frame-Options'])
        const body = await resp.json() as { uploadId: string; nextOffset: number; complete: boolean }
        offset = end + 1
        chunkCount += 1
        expect(body).toEqual({
          uploadId: item.uploadId,
          nextOffset: offset,
          complete: offset === totalBytes,
        })
      }
      expect(chunkCount).toBe(5)

      const finished = await service.finish(item.uploadId, {
        ownerSessionKey: 'sess-a',
        stamp,
        commitBarrier: barrier,
        assertStamp,
      })
      expect(finished.state).toBe('published')
      if (finished.state !== 'published') throw new Error('expected published')
      expect(finished.relativePath).toBe('lecture.mp4')
      expect(finished.sourceVersion.length).toBeGreaterThan(0)

      const diskBytes = await fs.readFile(path.join(root, 'lecture.mp4'))
      expect(diskBytes.length).toBe(totalBytes)
      expect(diskBytes.equals(data)).toBe(true)

      const stagingPath = path.join(root, '.folio', STAGING_SUBDIR, `${item.uploadId}.part`)
      await expect(fs.lstat(stagingPath)).rejects.toMatchObject({ code: 'ENOENT' })

      expect(progress.some(p => p.state === 'prepared')).toBe(true)
      expect(progress.some(p => p.state === 'receiving' && p.nextOffset === totalBytes)).toBe(true)
      expect(progress.some(p => p.state === 'published')).toBe(true)
    } finally {
      unsubscribe()
      await server.close()
    }
  })

  it('U04: detects disk & batch conflicts, preserves paired keepBoth suffixes, and respects skip', async () => {
    const originalVideo = Buffer.from('original-video-bytes')
    const existingSub1 = Buffer.from('existing-sub-1')
    await fs.writeFile(path.join(root, 'lecture.mp4'), originalVideo)
    await fs.writeFile(path.join(root, 'lecture (1).srt'), existingSub1)

    // Without choices, both paired items report conflict sharing suffix (2) because `lecture (1).srt` is occupied.
    const conflictBatch = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-conflict',
      targetDir: '',
      files: [
        { clientId: 'v1', name: 'lecture.mp4', size: 10, lastModified: 1, pairId: 'pair-1' },
        { clientId: 's1', name: 'lecture.srt', size: 8, lastModified: 1, pairId: 'pair-1' },
        { clientId: 'n1', name: 'notes.md', size: 4, lastModified: 1 },
        { clientId: 'n2', name: 'notes.md', size: 4, lastModified: 1 },
      ],
    })
    expect(conflictBatch[0]).toMatchObject({
      clientId: 'v1',
      state: 'conflict',
      relativePath: 'lecture.mp4',
      suggestion: 'lecture (2).mp4',
    })
    expect(conflictBatch[1]).toMatchObject({
      clientId: 's1',
      state: 'conflict',
      relativePath: 'lecture.srt',
      suggestion: 'lecture (2).srt',
    })
    expect(conflictBatch[2]).toMatchObject({
      clientId: 'n1',
      state: 'ready',
      relativePath: 'notes.md',
    })
    expect(conflictBatch[3]).toMatchObject({
      clientId: 'n2',
      state: 'conflict',
      relativePath: 'notes.md',
      suggestion: 'notes (1).md',
    })

    // keepBoth assigns the same suffix (2) to both paired files.
    const keepBothBatch = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-keepboth',
      targetDir: '',
      files: [
        { clientId: 'v1', name: 'lecture.mp4', size: 5, lastModified: 1, pairId: 'pair-1' },
        { clientId: 's1', name: 'lecture.srt', size: 6, lastModified: 1, pairId: 'pair-1' },
      ],
      choices: { v1: 'keepBoth', s1: 'keepBoth' },
    })
    expect(keepBothBatch[0]).toMatchObject({ state: 'ready', relativePath: 'lecture (2).mp4' })
    expect(keepBothBatch[1]).toMatchObject({ state: 'ready', relativePath: 'lecture (2).srt' })

    // Verify clean paired upload & skip leaves original untouched.
    const skipBatch = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-skip',
      targetDir: '',
      files: [{ clientId: 'v-skip', name: 'lecture.mp4', size: 3, lastModified: 1 }],
      choices: { 'v-skip': 'skip' },
    })
    expect(skipBatch[0]).toMatchObject({ clientId: 'v-skip', state: 'skipped' })
    expect((await fs.readFile(path.join(root, 'lecture.mp4'))).equals(originalVideo)).toBe(true)

    // Case-insensitive conflict check on win32 platform mode.
    const winService = new UploadService({
      workspaceRoot: root,
      platform: 'win32',
      getActiveStamp: () => stamp,
    })
    try {
      const winBatch = await winService.prepare({
        ownerSessionKey: 'sess-a',
        stamp,
        requestId: 'req-win',
        targetDir: '',
        files: [{ clientId: 'wc1', name: 'LECTURE.MP4', size: 5, lastModified: 1 }],
      })
      expect(winBatch[0]).toMatchObject({
        clientId: 'wc1',
        state: 'conflict',
        relativePath: 'LECTURE.MP4',
        suggestion: 'LECTURE (1).MP4',
      })
    } finally {
      await winService.dispose()
    }
  })

  it('U07: rejects .folio, traversal, symlink target dirs, hidden/disallowed names, and bad ranges', async () => {
    await fs.mkdir(path.join(root, '.folio'), { recursive: true })
    await linkDirectory(outsideDir, path.join(root, 'linked'))

    await expect(service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-wb',
      targetDir: '.folio',
      files: [],
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    await expect(service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-wb-sub',
      targetDir: '.folio/sub',
      files: [],
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    await expect(service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-esc',
      targetDir: '../escape',
      files: [],
    })).rejects.toMatchObject({ code: 'invalid_path', status: 400 })

    await expect(service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-sym',
      targetDir: 'linked',
      files: [],
    })).rejects.toMatchObject({ code: 'forbidden', status: 403 })

    const smallLimitService = new UploadService({
      workspaceRoot: root,
      maxFileBytes: 1024,
      maxChunkBytes: 4,
      getActiveStamp: () => stamp,
    })
    const server = await startPutServer(smallLimitService)
    try {
      const batch = await smallLimitService.prepare({
        ownerSessionKey: 'sess-a',
        stamp,
        requestId: 'req-bad-files',
        targetDir: '',
        files: [
          { clientId: 'sep', name: 'sub/a.md', size: 1, lastModified: 1 },
          { clientId: 'bs', name: 'sub\\a.md', size: 1, lastModified: 1 },
          { clientId: 'wb', name: '.folio', size: 1, lastModified: 1 },
          { clientId: 'dot', name: '.hidden.md', size: 1, lastModified: 1 },
          { clientId: 'ext', name: 'payload.exe', size: 1, lastModified: 1 },
          { clientId: 'big', name: 'huge.mp4', size: 2048, lastModified: 1 },
          { clientId: 'ok', name: 'good.txt', size: 8, lastModified: 1 },
        ],
      })
      expect(batch.slice(0, 6).every(item => item.state === 'rejected')).toBe(true)
      const okItem = batch[6]!
      expect(okItem.state).toBe('ready')
      if (okItem.state !== 'ready') throw new Error('expected ready')

      // Out-of-order Content-Range -> 416.
      const outOfOrder = await fetch(`${server.baseUrl}/api/uploads/${okItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'sess-a',
          'Content-Range': 'bytes 4-7/8',
        },
        body: Buffer.from('5678'),
      })
      expect(outOfOrder.status).toBe(416)

      // Oversize chunk exceeding maxChunkBytes (4) -> 413.
      const oversize = await fetch(`${server.baseUrl}/api/uploads/${okItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'sess-a',
          'Content-Range': 'bytes 0-7/8',
        },
        body: Buffer.from('12345678'),
      })
      expect(oversize.status).toBe(413)
    } finally {
      await server.close()
      await smallLimitService.dispose()
    }
  })

  it('U08: duplicate finish is idempotent and never overwrites an existing file', async () => {
    const payload = Buffer.from('hello world')
    const [item] = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-idem',
      targetDir: '',
      files: [{ clientId: 'f1', name: 'note.md', size: payload.length, lastModified: 1 }],
    })
    if (item === undefined || item.state !== 'ready') throw new Error('expected ready')

    const server = await startPutServer(service)
    try {
      const resp = await fetch(`${server.baseUrl}/api/uploads/${item.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'sess-a',
          'Content-Range': `bytes 0-${payload.length - 1}/${payload.length}`,
        },
        body: payload,
      })
      expect(resp.status).toBe(200)
    } finally {
      await server.close()
    }

    const first = await service.finish(item.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp,
      commitBarrier: barrier,
      assertStamp,
    })
    const statBefore = await fs.stat(path.join(root, 'note.md'))
    const second = await service.finish(item.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp,
      commitBarrier: barrier,
      assertStamp,
    })
    const statAfter = await fs.stat(path.join(root, 'note.md'))

    expect(second).toEqual(first)
    expect(statAfter.ino).toBe(statBefore.ino)
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs)

    // External file created before finish blocks exclusive publish and preserves existing content.
    const [raceItem] = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-race',
      targetDir: '',
      files: [{ clientId: 'r1', name: 'race.txt', size: 3, lastModified: 1 }],
    })
    if (raceItem === undefined || raceItem.state !== 'ready') throw new Error('expected ready')
    const server2 = await startPutServer(service)
    try {
      const put = await fetch(`${server2.baseUrl}/api/uploads/${raceItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'sess-a',
          'Content-Range': 'bytes 0-2/3',
        },
        body: Buffer.from('new'),
      })
      expect(put.status).toBe(200)
    } finally {
      await server2.close()
    }
    await fs.writeFile(path.join(root, 'race.txt'), 'existing')
    await expect(service.finish(raceItem.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp,
      commitBarrier: barrier,
      assertStamp,
    })).rejects.toMatchObject({ code: 'conflict', status: 409 })
    expect(await fs.readFile(path.join(root, 'race.txt'), 'utf8')).toBe('existing')
  })

  it('U05: cancel cleans staging, preserves already-published files, and rejects wrong ownerSessionKey', async () => {
    const [cancelItem, keepItem] = await service.prepare({
      ownerSessionKey: 'owner-1',
      stamp,
      requestId: 'req-cancel',
      targetDir: '',
      files: [
        { clientId: 'c1', name: 'drop.txt', size: 10, lastModified: 1 },
        { clientId: 'c2', name: 'keep.txt', size: 4, lastModified: 1 },
      ],
    })
    if (cancelItem === undefined || cancelItem.state !== 'ready') throw new Error('expected ready')
    if (keepItem === undefined || keepItem.state !== 'ready') throw new Error('expected ready')

    const server = await startPutServer(service)
    try {
      // Wrong session rejected across HTTP PUT and service methods.
      const wrongPut = await fetch(`${server.baseUrl}/api/uploads/${cancelItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'owner-2',
          'Content-Range': 'bytes 0-3/10',
        },
        body: Buffer.from('abcd'),
      })
      expect(wrongPut.status).toBe(403)
      expect(() => service.status(cancelItem.uploadId, 'owner-2')).toThrow(UploadError)
      await expect(service.cancel(cancelItem.uploadId, 'owner-2')).rejects.toMatchObject({ status: 403 })
      await expect(service.finish(cancelItem.uploadId, {
        ownerSessionKey: 'owner-2',
        stamp,
        commitBarrier: barrier,
        assertStamp,
      })).rejects.toMatchObject({ status: 403 })

      // Upload first chunk then cancel.
      const partialPut = await fetch(`${server.baseUrl}/api/uploads/${cancelItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'owner-1',
          'Content-Range': 'bytes 0-3/10',
        },
        body: Buffer.from('abcd'),
      })
      expect(partialPut.status).toBe(200)

      const cancelled = await service.cancel(cancelItem.uploadId, 'owner-1')
      expect(cancelled.state).toBe('cancelled')
      await expect(fs.lstat(path.join(root, '.folio', STAGING_SUBDIR, `${cancelItem.uploadId}.part`)))
        .rejects.toMatchObject({ code: 'ENOENT' })
      await expect(fs.lstat(path.join(root, 'drop.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

      // Upload and publish keep.txt, then cancel after publish.
      const keepPut = await fetch(`${server.baseUrl}/api/uploads/${keepItem.uploadId}`, {
        method: 'PUT',
        headers: {
          'x-session-key': 'owner-1',
          'Content-Range': 'bytes 0-3/4',
        },
        body: Buffer.from('keep'),
      })
      expect(keepPut.status).toBe(200)
      const pub = await service.finish(keepItem.uploadId, {
        ownerSessionKey: 'owner-1',
        stamp,
        commitBarrier: barrier,
        assertStamp,
      })
      expect(pub.state).toBe('published')

      const afterCancel = await service.cancel(keepItem.uploadId, 'owner-1')
      expect(afterCancel.state).toBe('published')
      expect(await fs.readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('keep')
    } finally {
      await server.close()
    }
  })

  it('U05: dispose removes staging and rejects late finish with stale stamp; sweepStaging removes orphans', async () => {
    const stagingDir = path.join(root, '.folio', STAGING_SUBDIR)
    await fs.mkdir(stagingDir, { recursive: true })
    await fs.writeFile(path.join(stagingDir, 'orphan.part'), 'stale')
    await service.sweepStaging()
    await expect(fs.lstat(path.join(stagingDir, 'orphan.part'))).rejects.toMatchObject({ code: 'ENOENT' })

    const [item] = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-dispose',
      targetDir: '',
      files: [{ clientId: 'd1', name: 'empty.txt', size: 0, lastModified: 1 }],
    })
    if (item === undefined || item.state !== 'ready') throw new Error('expected ready')

    // Simulate workspace switch before dispose: stale stamp is refused.
    const oldStamp = stamp
    stamp = makeStamp(2, 'ws-other')
    await expect(service.finish(item.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp: oldStamp,
      commitBarrier: barrier,
      assertStamp,
    })).rejects.toMatchObject({ code: 'stale_workspace' })

    await service.dispose()
    await expect(fs.lstat(stagingDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fs.lstat(path.join(root, 'empty.txt'))).rejects.toMatchObject({ code: 'ENOENT' })

    await expect(service.finish(item.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp,
      commitBarrier: barrier,
      assertStamp,
    })).rejects.toMatchObject({ code: 'stale_workspace' })
  })

  it('handles duplicate normalized filenames in one drop without hanging and assigns distinct suffixes', async () => {
    const res = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-dup-pair',
      targetDir: '',
      files: [
        { clientId: 'dup1', name: 'note.md', size: 3, lastModified: 1, pairId: 'pair-note' },
        { clientId: 'dup2', name: 'note.md', size: 3, lastModified: 2, pairId: 'pair-note' },
      ],
      choices: { dup1: 'keepBoth', dup2: 'keepBoth' },
    })
    expect(res).toHaveLength(2)
    expect(res[0]?.state).toBe('ready')
    expect(res[1]?.state).toBe('ready')
    if (res[0]?.state === 'ready' && res[1]?.state === 'ready') {
      expect(res[0].relativePath).not.toBe(res[1].relativePath)
    }
  })

  it('publishes a 0-byte file cleanly without requiring a chunk PUT', async () => {
    const [item] = await service.prepare({
      ownerSessionKey: 'sess-a',
      stamp,
      requestId: 'req-zero',
      targetDir: '',
      files: [{ clientId: 'z1', name: 'empty.md', size: 0, lastModified: 1 }],
    })
    expect(item?.state).toBe('ready')
    if (item?.state !== 'ready') return
    const finished = await service.finish(item.uploadId, {
      ownerSessionKey: 'sess-a',
      stamp,
      commitBarrier: barrier,
      assertStamp,
    })
    expect(finished.state).toBe('published')
    expect((await fs.readFile(path.join(root, 'empty.md'))).length).toBe(0)
  })
})
