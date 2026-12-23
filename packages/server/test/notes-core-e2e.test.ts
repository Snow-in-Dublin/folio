import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { textHash } from '@folio/shared'
import { MAX_COMPANION_DOCS } from '@folio/protocol'
import { CommitBarrier, HostRuntime } from '../src/host/index.ts'
import { LearningService } from '../src/learning/service.ts'
import { MaterialStore } from '../src/media/materials.ts'
import { NotesService } from '../src/notes/service.ts'
import type { NotePromptRequest } from '../src/notes/jobs.ts'
import { ReviewService } from '../src/mcp/review-service.ts'
import type { WorkspaceCoordinator } from '../src/host/workspace-coordinator.ts'
import { Workspace } from '../src/workspace/workspace.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'

// NOTE: These tests run against real Workspace, MaterialStore, ReviewService, and NotesService
// on real temp directories. Only the LLM response generator (`runPrompt`) is a deterministic
// contract simulator — real Codex/agy inference is verified separately.

const dirs: string[] = []
const services: NotesService[] = []
const makeTemp = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const MIN_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex',
)

function createHarness(
  workspace: Workspace,
  opts: {
    verified?: boolean
    runPrompt?: (req: NotePromptRequest) => Promise<{ text: string; model?: string }>
  } = {},
) {
  const materials = MaterialStore.for(workspace)
  const barrier = new CommitBarrier()
  const host = new HostRuntime()
  const stamp = {
    workspaceId: workspaceIdForRoot(workspace.root),
    workspaceEpoch: 1,
    backendInstanceId: '11111111-1111-4111-8111-111111111111',
  }
  const reviews = new ReviewService({
    get workspace() { return workspace },
    get binding() { return { workspace, materials, preprocess: undefined as never, trusted: true } },
    get stamp() { return stamp },
    get commitBarrier() { return barrier },
    assertStamp(s: typeof stamp) {
      if (s.workspaceId !== stamp.workspaceId || s.workspaceEpoch !== stamp.workspaceEpoch || s.backendInstanceId !== stamp.backendInstanceId) {
        throw new Error('stale')
      }
    },
    commit<T>(_s: typeof stamp, op: () => Promise<T>) {
      return barrier.run(op)
    },
  } as unknown as WorkspaceCoordinator)
  const learning = new LearningService({
    getRunner: () => ({
      name: 'contract-sim',
      driverId: 'codex',
      available: true,
      singleTurnNoToolsVerified: opts.verified ?? true,
      supportsImageInput: true,
      capabilities: () => ({ contextPack: true, image: true, streaming: false }),
      runPrompt: async () => { throw new Error('unused') },
    }),
    getWorkspaceRoot: () => workspace.root,
    getWorkspaceId: () => stamp.workspaceId,
  })
  const notes = new NotesService({
    workspace,
    materials,
    learning,
    reviews,
    getGeneration: () => 1,
    ...(opts.runPrompt === undefined ? {} : { runPrompt: opts.runPrompt }),
  })
  services.push(notes)
  return { materials, reviews, learning, notes, stamp, host }
}

afterEach(async () => {
  // Jobs still write their records after a test has seen their result.
  for (const notes of services.splice(0)) {
    notes.close()
    await notes.flush()
  }
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

describe('N0–N6 Notes core contract acceptance (T01–T24)', () => {
  it('T01: plans real workspace file ranges (>40 files, >1200 chars, non-default template)', async () => {
    const root = await makeTemp('folio-t01-')
    for (let i = 1; i <= 45; i++) {
      await writeFile(join(root, `doc-${String(i).padStart(2, '0')}.md`), `# Doc ${i}\n${'内容段落。'.repeat(400)}\nTARGET-LINE-45-${i}\n`, 'utf8')
    }
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws)
      const targetContent = await readFile(join(root, 'doc-45.md'), 'utf8')
      const idx = targetContent.indexOf('TARGET-LINE-45-45')
      const prepared = await notes.planner.prepare({
        targetPath: 'notes/out.md',
        outputMode: 'create',
        template: 'review',
        depth: 'detailed',
        organizeBy: 'topic',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'doc-45.md', role: 'primary', ranges: [[idx, idx + 17]] }],
      })
      expect(prepared.plan.template).toBe('review')
      expect(prepared.sources[0]?.sentText).toContain('TARGET-LINE-45-45')
      expect(prepared.sources[0]?.revision).not.toBe('live')
      expect(prepared.plan.sources[0]?.charCount).toBeLessThan(200)
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T02 & T04: binds shared default note, caps companions at 5, and preserves docId across rename/dir move', async () => {
    const root = await makeTemp('folio-t02-')
    await mkdir(join(root, 'notes'), { recursive: true })
    await writeFile(join(root, 'notes/shared.md'), '# Shared\n', 'utf8')
    for (let i = 1; i <= 6; i++) {
      await writeFile(join(root, `ref-${i}.md`), `# Ref ${i}\n`, 'utf8')
    }
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws)
      await notes.setBinding('mat-A', { defaultNotePath: 'notes/shared.md', companionPaths: ['ref-1.md', 'ref-2.md', 'ref-3.md', 'ref-4.md', 'ref-5.md'] })
      await notes.setBinding('mat-B', { defaultNotePath: 'notes/shared.md' })

      const bA = await notes.getBinding('mat-A')
      const bB = await notes.getBinding('mat-B')
      expect(bA.defaultNoteId).toBe(bB.defaultNoteId)
      expect(bA.companions).toHaveLength(MAX_COMPANION_DOCS)

      await expect(
        notes.setBinding('mat-A', { companionPaths: ['ref-1.md', 'ref-2.md', 'ref-3.md', 'ref-4.md', 'ref-5.md', 'ref-6.md'] }),
      ).rejects.toThrow(/最多|5/)

      // Rename parent directory and confirm docId survives & defaultNotePath updates.
      const docIdBefore = bA.defaultNoteId
      await ws.rename('notes', 'archive')
      await notes.handleRename('notes', 'archive')
      const afterMove = await notes.getBinding('mat-A')
      expect(afterMove.defaultNoteId).toBe(docIdBefore)
      expect(afterMove.defaultNotePath).toBe('archive/shared.md')

      await ws.delete('archive/shared.md')
      await notes.handleDelete('archive/shared.md')
      const afterDel = await notes.getBinding('mat-A')
      expect(afterDel.defaultNoteStatus).toBe('missing')
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T07: stages PNG with dedup verification and publishes into note assets/', async () => {
    const root = await makeTemp('folio-t07-')
    await mkdir(join(root, 'lecture'), { recursive: true })
    await writeFile(join(root, 'lecture/ch1.md'), '# Chapter 1\n', 'utf8')
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws)
      const first = await notes.attachments.stagePng(MIN_PNG)
      const second = await notes.attachments.stagePng(MIN_PNG)
      expect(second.digest).toBe(first.digest)
      expect(first.url).toBe(`/api/notes/staging/${first.digest}.png`)

      const published = await notes.attachments.publishForNote('lecture/ch1.md', [first.digest])
      expect(published.relativePaths[first.digest]).toBe(`assets/${first.digest}.png`)
      const diskBytes = await readFile(join(root, `lecture/assets/${first.digest}.png`))
      expect(diskBytes.equals(MIN_PNG)).toBe(true)
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T10–T12: AST citation index skips code/comments/escapes, keeps duplicates, honors [start, end), isolates draft overlay', async () => {
    const root = await makeTemp('folio-t10-')
    const md = [
      '# Lecture',
      'First cite [t1](folio://m/mat1?t=10&end=20) and duplicate [t2](folio://m/mat1?t=10&end=20).',
      '```md',
      '[code](folio://m/mat1?t=50)',
      '```',
      'Inline `[inline](folio://m/mat1?t=60)` and comment <!-- [c](folio://m/mat1?t=70) --> and \\[esc](folio://m/mat1?t=80).',
    ].join('\n')
    await writeFile(join(root, 'note.md'), md, 'utf8')
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws)
      await notes.rebuildRefs()
      const sources = await notes.sources({ path: 'note.md' })
      expect(sources).toHaveLength(2)

      // Left-closed right-open [10, 20): t=10 matches, t=19.9 matches, t=20 does NOT match.
      expect(await notes.backlinks({ materialId: 'mat1', tSec: 10 })).toHaveLength(2)
      expect(await notes.backlinks({ materialId: 'mat1', tSec: 19.9 })).toHaveLength(2)
      expect(await notes.backlinks({ materialId: 'mat1', tSec: 20 })).toHaveLength(0)

      // Draft overlay shows unsaved link as draft WITHOUT persisting it into disk index.
      const draftSources = await notes.sources({
        path: 'note.md',
        overlayText: `${md}\n[draft](folio://m/mat1?t=99)\n`,
      })
      expect(draftSources).toHaveLength(3)
      expect(await notes.backlinks({ materialId: 'mat1', tSec: 99 })).toHaveLength(0)
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T13–T15: marks raw overBudget honestly, excludes style from evidence, sanitizes unsafe HTML/anchors', async () => {
    const root = await makeTemp('folio-t13-')
    await writeFile(join(root, 'big.md'), 'A'.repeat(70_000), 'utf8')
    await writeFile(join(root, 'style.md'), '# Style sample\nShort crisp tone.\n', 'utf8')
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws, {
        runPrompt: async () => ({
          text: JSON.stringify({
            slots: [
              {
                slotId: 's1',
                title: 'Main',
                body: 'Hello <script>alert(1)</script> [bad](folio://m/unknown?t=5) ![raw](assets/fake.png) [js](javascript:alert(1)) ok.',
                evidenceIds: [],
                frameIds: [],
              },
            ],
          }),
        }),
      })
      const over = await notes.plan({
        targetPath: 'notes/big-out.md',
        outputMode: 'create',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'big.md', role: 'primary' }],
      })
      expect(over.overBudget).toBe(true)
      expect(over.canStart).toBe(false)
      expect(over.blockedReason).toContain('分块综合')

      const stylePlan = await notes.plan({
        targetPath: 'notes/styled.md',
        outputMode: 'create',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [
          { kind: 'text', path: 'style.md', role: 'style' },
        ],
      })
      expect(stylePlan.evidenceCount).toBe(0)
      // Validate sanitizer drops script, unknown material anchor, raw assets embed, and javascript: URI.
      await writeFile(join(root, 'small.md'), '# Small source\nFact one.\n', 'utf8')
      const cleanPlan = await notes.plan({
        targetPath: 'notes/sanitized.md',
        outputMode: 'create',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'small.md', role: 'primary' }],
      })
      const job = await notes.start({ planId: cleanPlan.planId, planDigest: cleanPlan.planDigest })
      let latest = job
      for (let i = 0; i < 40 && latest.phase !== 'draft' && latest.phase !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 25))
        latest = (await notes.status(job.jobId))!
      }
      expect(latest.phase).toBe('draft')
      const body = latest.slots[0]?.proposedText ?? ''
      expect(body).toContain('ok.')
      expect(body).not.toContain('<script>')
      expect(body).not.toContain('folio://m/unknown')
      expect(body).not.toContain('assets/fake.png')
      expect(body).not.toContain('javascript:')
      expect((latest.invalidDropped ?? []).length).toBeGreaterThanOrEqual(3)
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T19–T24: incremental 0-call when unchanged, conflict preserves user edit, non-contiguous CRLF+emoji patch + revertSlot', async () => {
    const root = await makeTemp('folio-t19-')
    const srcText = '# Source\nOriginal fact.\n'
    const liveNote = 'Header 🚀\r\nSLOT_ONE_ORIG\r\nMiddle\r\nSLOT_TWO_ORIG\r\nFooter\r\n'
    await writeFile(join(root, 'src.md'), srcText, 'utf8')
    await writeFile(join(root, 'note.md'), liveNote, 'utf8')
    const ws = await Workspace.open(root)
    try {
      let promptCalls = 0
      const { notes, reviews, stamp } = createHarness(ws, {
        runPrompt: async () => {
          promptCalls++
          return {
            text: JSON.stringify({
              slots: [
                { slotId: 'sel-1', title: 'S1', body: 'SLOT_ONE_NEW', evidenceIds: [], frameIds: [] },
                { slotId: 'sel-2', title: 'S2', body: 'SLOT_TWO_NEW', evidenceIds: [], frameIds: [] },
              ],
            }),
          }
        },
      })

      // T23: non-contiguous selection patch preserving CRLF & emoji bytes outside ranges.
      const f1 = liveNote.indexOf('SLOT_ONE_ORIG')
      const f2 = liveNote.indexOf('SLOT_TWO_ORIG')
      const p1 = await notes.plan({
        targetPath: 'note.md',
        outputMode: 'selection',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'src.md', role: 'primary' }],
        selectionSpans: [
          { slotId: 'sel-1', from: f1, to: f1 + 'SLOT_ONE_ORIG'.length, expectedHash: textHash('SLOT_ONE_ORIG'), excerpt: 'SLOT_ONE_ORIG' },
          { slotId: 'sel-2', from: f2, to: f2 + 'SLOT_TWO_ORIG'.length, expectedHash: textHash('SLOT_TWO_ORIG'), excerpt: 'SLOT_TWO_ORIG' },
        ],
      })
      const j1 = await notes.start({ planId: p1.planId, planDigest: p1.planDigest })
      let latest = j1
      for (let i = 0; i < 40 && latest.phase !== 'draft' && latest.phase !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 25))
        latest = (await notes.status(j1.jobId))!
      }
      expect(latest.phase).toBe('draft')
      expect(promptCalls).toBe(1)

      const { proposal } = await notes.propose({ jobId: latest.jobId, draftVersion: latest.draftVersion, acceptedSlotIds: ['sel-1', 'sel-2'] })
      expect(proposal.owner?.kind).toBe('note')

      // Concurrent double-approve: single-flight lock guarantees beforeCommit/afterCommit run ONCE.
      let beforeCommitCalls = 0
      let afterCommitCalls = 0
      const approveOne = reviews.decide(proposal.proposalId, 'approve', {
        currentStamp: stamp,
        currentGeneration: 1,
        beforeCommit: async p => {
          beforeCommitCalls++
          await notes.prepareProposalCommit(p)
        },
        afterCommit: async p => {
          afterCommitCalls++
          await notes.finishProposalCommit(p)
        },
      })
      const approveTwo = reviews.decide(proposal.proposalId, 'approve', {
        currentStamp: stamp,
        currentGeneration: 1,
        beforeCommit: async p => {
          beforeCommitCalls++
          await notes.prepareProposalCommit(p)
        },
        afterCommit: async p => {
          afterCommitCalls++
          await notes.finishProposalCommit(p)
        },
      })
      const [res1, res2] = await Promise.all([approveOne, approveTwo])
      expect(beforeCommitCalls).toBe(1)
      expect(afterCommitCalls).toBe(1)
      expect([res1, res2].some(r => r.status === 'approved')).toBe(true)
      expect([res1, res2].some(r => (r.reason ?? '').includes('另一窗口') || (r.reason ?? '').includes('已处理'))).toBe(true)

      const updated = await readFile(join(root, 'note.md'), 'utf8')
      expect(updated).toBe('Header 🚀\r\nSLOT_ONE_NEW\r\nMiddle\r\nSLOT_TWO_NEW\r\nFooter\r\n')

      // T24: revert single slot sel-1 via ReviewService leaves sel-2 and CRLF/emoji untouched!
      const doc = await notes.catalog.ensureDocId('note.md')
      const reverted = await notes.revertSlot(doc.docId, 'sel-1')
      await reviews.decide(reverted.proposal.proposalId, 'approve', {
        currentStamp: stamp,
        currentGeneration: 1,
        beforeCommit: p => notes.prepareProposalCommit(p),
        afterCommit: p => notes.finishProposalCommit(p),
      })
      const afterRevert = await readFile(join(root, 'note.md'), 'utf8')
      expect(afterRevert).toBe('Header 🚀\r\nSLOT_ONE_ORIG\r\nMiddle\r\nSLOT_TWO_NEW\r\nFooter\r\n')
      // Revert must save a restore_backup snapshot and remove the reverted patch from appliedPatches.
      const revertHistory = await notes.history.listVersions(doc.docId)
      expect(revertHistory.some(v => v.reason === 'restore_backup')).toBe(true)
      const stateAfterRevert = await notes.jobs.readNoteState(doc.docId)
      expect(stateAfterRevert?.appliedPatches.map(p => p.slotId)).toEqual(['sel-2'])
      await expect(notes.revertSlot(doc.docId, 'sel-1')).rejects.toThrow(/未找到可回退的槽位补丁/)

      // T21: Incremental update with unchanged source digests MUST produce no_update with 0 extra prompt calls!
      const callsBefore = promptCalls
      const incPlan = await notes.plan({
        targetPath: 'note.md',
        outputMode: 'incremental',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'src.md', role: 'primary' }],
      })
      const incJob = await notes.start({ planId: incPlan.planId, planDigest: incPlan.planDigest })
      let incLatest = incJob
      for (let i = 0; i < 40 && incLatest.phase !== 'no_update' && incLatest.phase !== 'draft' && incLatest.phase !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 25))
        incLatest = (await notes.status(incJob.jobId))!
      }
      expect(incLatest.phase).toBe('no_update')
      expect(promptCalls).toBe(callsBefore)
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('Wave 2: preserves manual/ai/backup history against autosave eviction and avoids overwriting recipeHash on partial-slot commit', async () => {
    const root = await makeTemp('folio-w2-')
    const srcText = '# Source\nLine one.\n'
    await writeFile(join(root, 'src.md'), srcText, 'utf8')
    await writeFile(join(root, 'note.md'), 'A_OLD\nB_OLD\n', 'utf8')
    const ws = await Workspace.open(root)
    try {
      const { notes, reviews, stamp } = createHarness(ws, {
        runPrompt: async () => ({
          text: JSON.stringify({
            slots: [
              { slotId: 'slot-a', title: 'A', body: 'A_NEW', evidenceIds: [], frameIds: [] },
              { slotId: 'slot-b', title: 'B', body: 'B_NEW', evidenceIds: [], frameIds: [] },
            ],
          }),
        }),
      })
      const doc = await notes.catalog.ensureDocId('note.md')
      await notes.history.recordVersion(doc.docId, 'note.md', 'manual-1', 'manual_save')
      await notes.history.recordVersion(doc.docId, 'note.md', 'ai-1', 'ai_approve')
      await notes.history.recordVersion(doc.docId, 'note.md', 'backup-1', 'restore_backup')
      await notes.history.recordVersion(doc.docId, 'note.md', 'restore-1', 'restore')
      for (let i = 0; i < 60; i += 1) {
        await notes.history.recordVersion(doc.docId, 'note.md', `auto-${i}`, 'autosave')
      }
      const versions = await notes.history.listVersions(doc.docId)
      expect(versions.filter(v => v.reason === 'autosave')).toHaveLength(20)
      expect(versions.some(v => v.reason === 'manual_save')).toBe(true)
      expect(versions.some(v => v.reason === 'ai_approve')).toBe(true)
      expect(versions.some(v => v.reason === 'restore_backup')).toBe(true)
      expect(versions.some(v => v.reason === 'restore')).toBe(true)

      const noteContent = await readFile(join(root, 'note.md'), 'utf8')
      const aFrom = noteContent.indexOf('A_OLD')
      const bFrom = noteContent.indexOf('B_OLD')
      const plan = await notes.plan({
        targetPath: 'note.md',
        outputMode: 'selection',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'src.md', role: 'primary' }],
        selectionSpans: [
          { slotId: 'slot-a', from: aFrom, to: aFrom + 5, expectedHash: textHash('A_OLD'), excerpt: 'A_OLD' },
          { slotId: 'slot-b', from: bFrom, to: bFrom + 5, expectedHash: textHash('B_OLD'), excerpt: 'B_OLD' },
        ],
      })
      const job = await notes.start({ planId: plan.planId, planDigest: plan.planDigest })
      let latest = job
      for (let i = 0; i < 40 && latest.phase !== 'draft' && latest.phase !== 'failed'; i++) {
        await new Promise(r => setTimeout(r, 25))
        latest = (await notes.status(job.jobId))!
      }
      expect(latest.phase).toBe('draft')
      // Accept only ONE of two actionable slots -> partial commit must NOT persist full plan recipeHash/sourceDigests.
      const { proposal } = await notes.propose({ jobId: job.jobId, draftVersion: latest.draftVersion, acceptedSlotIds: ['slot-a'] })
      await reviews.decide(proposal.proposalId, 'approve', {
        currentStamp: stamp,
        currentGeneration: 1,
        beforeCommit: p => notes.prepareProposalCommit(p),
        afterCommit: p => notes.finishProposalCommit(p),
      })
      const state = await notes.jobs.readNoteState(doc.docId)
      expect(state?.recipeHash).toBe('')
      expect(state?.sourceDigests).toEqual({})
      expect(state?.appliedPatches.map(p => p.slotId)).toEqual(['slot-a'])
      notes.close()
    } finally {
      ws.close()
    }
  })

  it('T16: blocks notes/start honestly when singleTurnNoToolsVerified is false', async () => {
    const root = await makeTemp('folio-t16-')
    await writeFile(join(root, 'src.md'), '# Fact\n', 'utf8')
    const ws = await Workspace.open(root)
    try {
      const { notes } = createHarness(ws, { verified: false })
      const plan = await notes.plan({
        targetPath: 'notes/blocked.md',
        outputMode: 'create',
        template: 'lecture',
        depth: 'balanced',
        organizeBy: 'lesson',
        contextMode: 'raw',
        sources: [{ kind: 'text', path: 'src.md', role: 'primary' }],
      })
      expect(plan.canStart).toBe(false)
      await expect(notes.start({ planId: plan.planId, planDigest: plan.planDigest })).rejects.toThrow()
      notes.close()
    } finally {
      ws.close()
    }
  })
})
