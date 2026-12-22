import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { NotesService } from '../src/notes/service.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { Workspace } from '../src/workspace/workspace.ts'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

describe('NotesService.restoreHistory path safety', () => {
  it('restores a renamed note to its current path and never overwrites a new note reusing the old path', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'folio-restore-'))
    dirs.push(root)
    const ws = await Workspace.open(root)
    const materials = new MaterialStore(ws)
    const notes = new NotesService({
      workspace: ws,
      materials,
      learning: {
        availableTaskKinds: () => [],
        runNoteTask: async () => { throw new Error('not used') },
      } as never,
      reviews: {
        propose: () => { throw new Error('not used') },
        onEvent: () => () => undefined,
      } as never,
      getGeneration: () => 1,
      runPrompt: async () => { throw new Error('not used') },
    })

    // 1. Create `old.md`, ensure stable docId, and capture a history snapshot.
    await writeFile(path.join(root, 'old.md'), '# 原笔记 v1\n', 'utf8')
    const doc = await notes.catalog.ensureDocId('old.md')
    const recorded = await notes.history.recordVersion(doc.docId, 'old.md', '# 原笔记 v1\n', 'manual_save', 'v1')
    const versions = await notes.history.listVersions(doc.docId)
    expect(versions.length).toBeGreaterThanOrEqual(1)
    const versionId = recorded.versionId

    // 2. Rename `old.md` -> `moved.md`, edit `moved.md`, and create a DIFFERENT note at `old.md`.
    await ws.rename('old.md', 'moved.md')
    await notes.handleRename('old.md', 'moved.md')
    await writeFile(path.join(root, 'moved.md'), '# 原笔记 v2（被改坏）\n', 'utf8')
    await writeFile(path.join(root, 'old.md'), '# 全新的无关笔记\n', 'utf8')
    await notes.rebuildRefs()

    // 3. Restore by stable `docId` (snapshot still says `old.md`) — MUST write `moved.md` and leave `old.md` untouched!
    const restored = await notes.restoreHistory(doc.docId, versionId)
    expect(restored.path).toBe('moved.md')
    expect(restored.originalPath).toBe('old.md')
    expect(await readFile(path.join(root, 'moved.md'), 'utf8')).toBe('# 原笔记 v1\n')
    expect(await readFile(path.join(root, 'old.md'), 'utf8')).toBe('# 全新的无关笔记\n')

    await notes.flush()
    notes.close()
    ws.close()
  })
})
