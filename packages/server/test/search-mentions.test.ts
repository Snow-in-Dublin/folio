import { execFile } from 'node:child_process'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fileCandidateSchema, searchHitSchema } from '@folio/protocol'
import { MaterialStore } from '../src/media/materials.ts'
import { FileCatalogService } from '../src/search/catalog.ts'
import { WorkspaceSearchService } from '../src/search/content.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { linkDirectory, tryLinkFile } from './fs-fixtures.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function writeFile(root: string, rel: string, content: string | Buffer): Promise<string> {
  const full = path.join(root, ...rel.split('/'))
  await fs.mkdir(path.dirname(full), { recursive: true })
  await fs.writeFile(full, content)
  return full
}

function makeTestVideo(target: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'ffmpeg',
      ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', target],
      { timeout: 20_000 },
      error => (error === null ? resolve() : reject(error)),
    )
  })
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })))
})

describe('FileCatalogService', () => {
  it('paginates 5007+ files without truncation and finds the very last file by cursor and query (F06)', async () => {
    const root = await makeTempDir('wb-catalog-5007-')
    const totalFiles = 5007
    const writes: Promise<string>[] = []
    for (let i = 0; i < totalFiles; i += 1) {
      const folder = `dir-${Math.floor(i / 500).toString().padStart(2, '0')}`
      const name = `file-${i.toString().padStart(4, '0')}.md`
      writes.push(writeFile(root, `${folder}/${name}`, `content ${i}`))
    }
    await Promise.all(writes)

    const workspace = await Workspace.open(root)
    try {
      const readSpy = vi.spyOn(workspace, 'read')
      const catalog = new FileCatalogService(workspace)

      const seen = new Set<string>()
      let cursor: string | undefined
      let revision: number | undefined
      let pages = 0

      do {
        const res = await catalog.suggest({ q: '', cursor, limit: 500 })
        for (const row of res.rows) {
          expect(fileCandidateSchema.safeParse(row).success).toBe(true)
          seen.add(row.relativePath)
        }
        revision ??= res.revision
        expect(res.revision).toBe(revision)
        cursor = res.nextCursor
        pages += 1
      } while (cursor !== undefined)

      expect(pages).toBeGreaterThan(10)
      expect(seen.size).toBe(totalFiles)
      const lastRel = 'dir-10/file-5006.md'
      expect(seen.has(lastRel)).toBe(true)

      const exact = await catalog.suggest({ q: 'file-5006.md', limit: 10 })
      expect(exact.rows[0]?.relativePath).toBe(lastRel)
      expect(readSpy).not.toHaveBeenCalled()
    } finally {
      workspace.close()
    }
  }, 30_000)

  it('disambiguates same-name files across directories and prioritizes open/recent files', async () => {
    const root = await makeTempDir('wb-catalog-disambig-')
    await writeFile(root, 'a.md', '# root')
    await writeFile(root, 'sub/a.md', '# sub')
    await writeFile(root, 'deep/sub/a.md', '# deep')

    const workspace = await Workspace.open(root)
    try {
      const catalog = new FileCatalogService(workspace)

      const both = await catalog.suggest({ q: 'a.md', limit: 10 })
      expect(both.rows.map(r => r.relativePath)).toEqual(['a.md', 'sub/a.md', 'deep/sub/a.md'])

      const exactSub = await catalog.suggest({ q: 'sub/a.md', limit: 10 })
      expect(exactSub.rows[0]?.relativePath).toBe('sub/a.md')
      expect(exactSub.rows.map(r => r.relativePath)).toEqual(['sub/a.md', 'deep/sub/a.md'])

      const withOpen = await catalog.suggest({
        q: 'a.md',
        openPaths: ['deep/sub/a.md'],
        recentPaths: ['sub/a.md'],
      })
      expect(withOpen.rows.map(r => r.relativePath)).toEqual(['deep/sub/a.md', 'sub/a.md', 'a.md'])
    } finally {
      workspace.close()
    }
  })

  it('excludes .folio/, .git/, node_modules/, dotfiles, escaping symlinks, and unknown binaries (F05)', async () => {
    const root = await makeTempDir('wb-catalog-exclude-')
    const outside = await makeTempDir('wb-catalog-outside-')
    await writeFile(outside, 'secret.md', 'outside secret')

    await writeFile(root, 'notes/ok.md', '# ok')
    await writeFile(root, 'data/info.yml', 'a: 1')
    await writeFile(root, 'videos/clip.mp4', 'video')
    await writeFile(root, 'videos/clip.srt', '1\n00:00:01,000 --> 00:00:02,000\nhi\n')
    await writeFile(root, '.folio/settings.yml', 'secret: true')
    await writeFile(root, '.folio/materials/m1/summary.md', 'internal')
    await writeFile(root, '.git/config', 'gitconfig')
    await writeFile(root, '.git/notes.md', 'git note')
    await writeFile(root, 'node_modules/pkg/README.md', 'dep readme')
    await writeFile(root, '.env', 'TOKEN=123')
    await writeFile(root, '.hidden/secret.md', 'hidden note')
    await writeFile(root, 'bin/tool.exe', 'MZ')
    await writeFile(root, 'bin/archive.bin', 'binary')
    await tryLinkFile(path.join(outside, 'secret.md'), path.join(root, 'escape.md'))
    await linkDirectory(outside, path.join(root, 'escape-dir'))

    const workspace = await Workspace.open(root)
    try {
      const catalog = new FileCatalogService(workspace)
      const res = await catalog.suggest({ q: '', limit: 100 })
      const paths = res.rows.map(r => r.relativePath).sort()
      expect(paths).toEqual(['data/info.yml', 'notes/ok.md', 'videos/clip.mp4', 'videos/clip.srt'])
      expect(res.rows.find(r => r.relativePath === 'notes/ok.md')?.kind).toBe('markdown')
      expect(res.rows.find(r => r.relativePath === 'data/info.yml')?.kind).toBe('text')
      expect(res.rows.find(r => r.relativePath === 'videos/clip.mp4')?.kind).toBe('video')
      expect(res.rows.find(r => r.relativePath === 'videos/clip.srt')?.kind).toBe('subtitle')
    } finally {
      workspace.close()
    }
  })

  it('validates resolveMention and preserves fileId across syncRename while rejecting stale/missing/forbidden/escape (F03, F05)', async () => {
    const root = await makeTempDir('wb-catalog-resolve-')
    const outside = await makeTempDir('wb-catalog-resolve-outside-')
    await writeFile(outside, 'outside.md', 'outside')
    await writeFile(root, 'notes/alpha.md', 'hello')
    await writeFile(root, '.folio/settings.yml', 'internal: true')
    await writeFile(root, '.git/HEAD', 'ref: refs/heads/main')
    await writeFile(root, 'bin/app.exe', 'MZ')
    const fileLinkOk = await tryLinkFile(path.join(outside, 'outside.md'), path.join(root, 'link-out.md'))
    await linkDirectory(outside, path.join(root, 'link-dir'))

    const workspace = await Workspace.open(root)
    try {
      const catalog = new FileCatalogService(workspace)
      const listed = await catalog.suggest({ q: 'alpha.md' })
      const alpha = listed.rows[0]!

      const okRes = await catalog.resolveMention(alpha)
      expect(okRes).toEqual({ ok: true, candidate: alpha })

      // Reject ../ and absolute and .folio/ and .git/ and disallowed extensions and escaping symlinks.
      expect(await catalog.resolveMention({ ...alpha, relativePath: '../outside.md' }))
        .toEqual({ ok: false, reason: 'outside_workspace' })
      expect(await catalog.resolveMention({ ...alpha, relativePath: path.join(outside, 'outside.md') }))
        .toEqual({ ok: false, reason: 'outside_workspace' })
      if (fileLinkOk) {
        expect(await catalog.resolveMention({ ...alpha, relativePath: 'link-out.md' }))
          .toEqual({ ok: false, reason: 'outside_workspace' })
      }
      expect(await catalog.resolveMention({ ...alpha, relativePath: 'link-dir/outside.md' }))
        .toEqual({ ok: false, reason: 'outside_workspace' })
      expect(await catalog.resolveMention({ ...alpha, relativePath: '.folio/settings.yml' }))
        .toEqual({ ok: false, reason: 'forbidden' })
      expect(await catalog.resolveMention({ ...alpha, relativePath: '.git/HEAD' }))
        .toEqual({ ok: false, reason: 'forbidden' })
      expect(await catalog.resolveMention({ ...alpha, relativePath: 'bin/app.exe' }))
        .toEqual({ ok: false, reason: 'forbidden' })

      // Modify content -> sourceVersion changes.
      await workspace.write('notes/alpha.md', 'hello updated content')
      const stale = await catalog.resolveMention(alpha)
      expect(stale.ok).toBe(false)
      if (!stale.ok) {
        expect(stale.reason).toBe('version_changed')
        expect(stale.current?.relativePath).toBe('notes/alpha.md')
        expect(stale.current?.sourceVersion).not.toBe(alpha.sourceVersion)
      }

      // Rename preserves opaque fileId; old path is reported missing.
      const freshAlpha = stale.ok ? stale.candidate : stale.current!
      await workspace.rename('notes/alpha.md', 'notes/beta.md')
      catalog.syncRename('notes/alpha.md', 'notes/beta.md')

      expect(await catalog.resolveMention(freshAlpha)).toEqual({ ok: false, reason: 'missing' })
      const resolvedBeta = await catalog.resolveMention({
        ...freshAlpha,
        relativePath: 'notes/beta.md',
      })
      expect(resolvedBeta.ok).toBe(true)
      if (resolvedBeta.ok) {
        expect(resolvedBeta.candidate.fileId).toBe(alpha.fileId)
      }

      // Delete removes entry and resolves missing.
      await workspace.delete('notes/beta.md')
      catalog.syncDelete('notes/beta.md')
      expect((await catalog.suggest({ q: 'beta.md' })).rows).toEqual([])
      expect(await catalog.resolveMention({
        ...freshAlpha,
        relativePath: 'notes/beta.md',
      })).toEqual({ ok: false, reason: 'missing' })
    } finally {
      workspace.close()
    }
  })
})

describe('WorkspaceSearchService', () => {
  it('finds markdown text with 1-based line/column, respects overlay precedence, skips .folio/ and >4 MiB files', async () => {
    const root = await makeTempDir('wb-search-content-')
    await writeFile(root, 'notes/lesson.md', 'intro line\nHere is the targetPhrase in markdown.\n')
    await writeFile(root, 'notes/dirty.md', 'oldDiskToken stays on disk only')
    await writeFile(root, '.folio/chat.md', 'targetPhrase must never leak from workbench')
    await writeFile(root, '.hidden/secret.md', 'targetPhrase hidden')
    await writeFile(root, 'node_modules/pkg/doc.md', 'targetPhrase dependency')
    await writeFile(root, 'notes/huge.txt', Buffer.alloc(4 * 1024 * 1024 + 10, 'targetPhrase '))
    await writeFile(root, 'notes/bin.txt', Buffer.from([0x74, 0x00, 0x61, 0x62]))

    const workspace = await Workspace.open(root)
    try {
      const catalog = new FileCatalogService(workspace)
      const search = new WorkspaceSearchService(workspace, { catalog })

      const res = await search.search({ q: 'targetPhrase' })
      expect(res.hits).toHaveLength(1)
      const hit = res.hits[0]!
      expect(searchHitSchema.safeParse(hit).success).toBe(true)
      expect(hit.relativePath).toBe('notes/lesson.md')
      expect(hit.line).toBe(2)
      expect(hit.column).toBe(13)
      expect(hit.excerpt).toContain('targetPhrase')
      expect(res.skipped.some(item => item.relativePath === 'notes/huge.txt' && item.reason === 'too_large')).toBe(true)
      expect(res.skipped.some(item => item.relativePath === 'notes/bin.txt' && item.reason === 'binary')).toBe(true)

      // Overlay suppresses old disk text and surfaces unsaved text.
      const overlays = new Map<string, string>([
        ['notes/dirty.md', 'first line\nunsavedNeedle appeared here'],
        ['notes/brand-new.md', 'unsavedNeedle in new buffer'],
        ['.folio/leak.md', 'unsavedNeedle should be ignored'],
      ])
      const oldHit = await search.search({ q: 'oldDiskToken', overlays })
      expect(oldHit.hits).toEqual([])

      const overlayHits = await search.search({ q: 'unsavedNeedle', overlays })
      expect(overlayHits.hits.map(h => h.relativePath)).toEqual(['notes/brand-new.md', 'notes/dirty.md'])
      expect(overlayHits.hits.find(h => h.relativePath === 'notes/dirty.md')?.line).toBe(2)
    } finally {
      workspace.close()
    }
  })

  it('searches registered material subtitle cues and paginates results', async () => {
    const root = await makeTempDir('wb-search-subtitles-')
    const videoPath = path.join(root, 'videos', 'lecture.mp4')
    await fs.mkdir(path.dirname(videoPath), { recursive: true })
    await makeTestVideo(videoPath)
    await writeFile(root, 'notes/a.md', 'eigenvalue note one')
    await writeFile(root, 'notes/b.md', 'eigenvalue note two')

    const workspace = await Workspace.open(root)
    const materials = new MaterialStore(workspace)
    try {
      const reg = await materials.register('videos/lecture.mp4')
      await materials.writeTranscript(reg.id, {
        version: 1,
        source: 'external',
        segments: [
          { start: 12.5, end: 15.0, text: 'unrelated cue' },
          { start: 42.25, end: 47.0, text: 'Here we explain the eigenvalue theorem.' },
        ],
      })

      const catalog = new FileCatalogService(workspace, { materials })
      const catalogVideo = await catalog.suggest({ q: 'lecture.mp4' })
      expect(catalogVideo.rows[0]?.materialId).toBe(reg.id)
      const search = new WorkspaceSearchService(workspace, { catalog, materials })

      const page1 = await search.search({ q: 'eigenvalue', limit: 2 })
      expect(page1.hits).toHaveLength(2)
      expect(page1.nextCursor).toBeDefined()

      const page2 = await search.search({ q: 'eigenvalue', cursor: page1.nextCursor, limit: 2, revision: page1.revision })
      expect(page2.hits).toHaveLength(1)
      expect(page2.nextCursor).toBeUndefined()

      const all = [...page1.hits, ...page2.hits]
      const subHit = all.find(h => h.kind === 'subtitle')
      expect(subHit).toBeDefined()
      expect(searchHitSchema.safeParse(subHit).success).toBe(true)
      expect(subHit?.materialId).toBe(reg.id)
      expect(subHit?.seconds).toBe(42.25)
      expect(subHit?.excerpt).toContain('eigenvalue')
      expect(subHit?.relativePath).toBe('videos/lecture.mp4')
    } finally {
      workspace.close()
    }
  })

  it('cancels cleanly when AbortSignal is aborted', async () => {
    const root = await makeTempDir('wb-search-abort-')
    for (let i = 0; i < 80; i += 1) {
      await writeFile(root, `notes/doc-${i}.md`, 'needle '.repeat(200))
    }

    const workspace = await Workspace.open(root)
    try {
      const catalog = new FileCatalogService(workspace)
      const search = new WorkspaceSearchService(workspace, { catalog })

      // Already-aborted signal rejects immediately.
      const preAborted = new AbortController()
      preAborted.abort()
      await expect(search.search({ q: 'needle', signal: preAborted.signal })).rejects.toThrow()

      // Mid-flight abort stops an active search cleanly.
      const controller = new AbortController()
      const pending = search.search({ q: 'needle', signal: controller.signal })
      controller.abort()
      await expect(pending).rejects.toThrow()
    } finally {
      workspace.close()
    }
  })

  it('invalidates via debounced workspace.onChange and cleans up on dispose', async () => {
    const root = await makeTempDir('wb-catalog-watch-')
    await writeFile(root, 'initial.md', '# Initial')
    const workspace = await Workspace.open(root)
    const catalog = new FileCatalogService(workspace)
    try {
      const before = await catalog.suggest({ q: '' })
      expect(before.rows.map(r => r.relativePath)).toEqual(['initial.md'])

      await writeFile(root, 'added.md', '# Added')
      await new Promise(r => setTimeout(r, 350))
      const after = await catalog.suggest({ q: '' })
      expect(after.revision).toBeGreaterThan(before.revision)
      expect(after.rows.map(r => r.relativePath)).toContain('added.md')

      const revBeforeDispose = after.revision
      catalog.dispose()
      await writeFile(root, 'after-dispose.md', '# Ignored')
      await new Promise(r => setTimeout(r, 350))
      expect(catalog.revision).toBe(revBeforeDispose)
    } finally {
      catalog.dispose()
      workspace.close()
    }
  })
})
