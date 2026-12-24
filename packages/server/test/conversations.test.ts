import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ConversationConflictError,
  ConversationCorruptError,
  ConversationService,
  ConversationStore,
  ConversationValidationError,
} from '../src/conversations/service.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'

const dirs: string[] = []
const makeTemp = async (prefix: string) => {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() as string, { recursive: true, force: true })
})

const indexPathFor = (configDir: string, workspaceId: string) =>
  join(configDir, 'conversations', workspaceId, 'index.json')

describe('R3 Conversations store & service', () => {
  it('C10: concurrent resolveVideo creates strictly one local conversation and one unique binding', async () => {
    const configDir = await makeTemp('folio-conv-c10-')
    const wsId = workspaceIdForRoot('/fake/workspace/c10')
    const store = new ConversationStore({ configDir })

    const calls = Array.from({ length: 10 }, (_, i) =>
      store.resolveVideo({
        workspaceId: wsId,
        materialId: 'mat-1',
        sourceVersion: 'sv-1',
        title: 'Lecture 1',
        path: 'videos/lecture-1.mp4',
        driverId: 'codex',
        profileKey: 'prof-hash-1',
        requestId: i === 9 ? 'req-0' : `req-${i}`,
      }),
    )

    const results = await Promise.all(calls)
    const created = results.filter(r => r.created)
    expect(created).toHaveLength(1)
    const expectedId = created[0]!.conversation.id
    for (const r of results) {
      expect(r.conversation.id).toBe(expectedId)
      expect(r.binding.conversationId).toBe(expectedId)
      expect(r.binding.state).toBe('bound')
      expect(r.sourceChanged).toBe(false)
    }

    const listed = await store.list({ workspaceId: wsId })
    expect(listed.total).toBe(1)
    expect(listed.rows).toHaveLength(1)
    expect(listed.rows[0]?.video?.materialId).toBe('mat-1')

    const disk = JSON.parse(await readFile(indexPathFor(configDir, wsId), 'utf8')) as {
      conversations: unknown[]
      videoBindings: unknown[]
    }
    expect(disk.conversations).toHaveLength(1)
    expect(disk.videoBindings).toHaveLength(1)
  })

  it('C13: sourceVersion mismatch marks binding source_changed without replacing conversation', async () => {
    const configDir = await makeTemp('folio-conv-c13-sv-')
    const wsId = workspaceIdForRoot('/fake/workspace/c13-sv')
    const store = new ConversationStore({ configDir })

    const first = await store.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-sv',
      sourceVersion: 'v1',
      title: 'Intro Video',
      path: 'media/intro.mp4',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'rv-1',
    })
    expect(first.created).toBe(true)

    const second = await store.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-sv',
      sourceVersion: 'v2',
      title: 'Intro Video Replaced',
      path: 'media/intro.mp4',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'rv-2',
    })
    expect(second.created).toBe(false)
    expect(second.sourceChanged).toBe(true)
    expect(second.conversation.id).toBe(first.conversation.id)
    expect(second.binding.conversationId).toBe(first.conversation.id)
    expect(second.binding.sourceVersion).toBe('v1')
    expect(second.binding.state).toBe('source_changed')

    const listed = await store.list({ workspaceId: wsId })
    expect(listed.total).toBe(1)
    expect(listed.rows[0]?.video?.state).toBe('source_changed')
    expect(listed.rows[0]?.video?.sourceVersion).toBe('v1')

    // Replaying the same requestId stays idempotent and keeps source_changed.
    const replay = await store.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-sv',
      sourceVersion: 'v2',
      title: 'Intro Video Replaced',
      path: 'media/intro.mp4',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'rv-2',
    })
    expect(replay.sourceChanged).toBe(true)
    expect(replay.revision).toBe(second.revision)
  })

  it('C13: syncRename updates file and directory prefixes accurately; syncDelete detaches without deleting conversations', async () => {
    const configDir = await makeTemp('folio-conv-c13-fs-')
    const wsId = workspaceIdForRoot('/fake/workspace/c13-fs')
    const store = new ConversationStore({ configDir })

    const a = await store.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-a',
      sourceVersion: 'va',
      title: 'Week 1',
      path: 'lectures/week1/a.mp4',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'fs-a',
    })
    const b = await store.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-b',
      sourceVersion: 'vb',
      title: 'Week 10',
      path: 'lectures/week10/b.mp4',
      driverId: 'agy',
      profileKey: 'default',
      requestId: 'fs-b',
    })

    // Directory prefix rename must not affect sibling prefix `lectures/week10`.
    const dirRename = await store.syncRename(wsId, 'lectures/week1', 'modules/w1')
    expect(dirRename.changed).toBe(true)
    expect((await store.getBinding(wsId, 'mat-a'))?.lastKnownPath).toBe('modules/w1/a.mp4')
    expect((await store.getBinding(wsId, 'mat-b'))?.lastKnownPath).toBe('lectures/week10/b.mp4')

    // Exact file rename preserves conversation binding.
    const fileRename = await store.syncRename(wsId, 'modules/w1/a.mp4', 'modules/w1/a-final.mp4')
    expect(fileRename.changed).toBe(true)
    const boundA = await store.getBinding(wsId, 'mat-a')
    expect(boundA?.lastKnownPath).toBe('modules/w1/a-final.mp4')
    expect(boundA?.conversationId).toBe(a.conversation.id)
    expect(boundA?.state).toBe('bound')

    // Deleting file detaches binding; conversation remains intact.
    const delFile = await store.syncDelete(wsId, 'modules/w1/a-final.mp4')
    expect(delFile.changed).toBe(true)
    expect((await store.getBinding(wsId, 'mat-a'))?.state).toBe('detached')
    expect((await store.get(wsId, a.conversation.id))?.id).toBe(a.conversation.id)

    // Deleting parent dir detaches matching descendants without deleting conversation.
    const delDir = await store.syncDelete(wsId, 'lectures/week10')
    expect(delDir.changed).toBe(true)
    expect((await store.getBinding(wsId, 'mat-b'))?.state).toBe('detached')
    expect((await store.get(wsId, b.conversation.id))?.id).toBe(b.conversation.id)
    expect((await store.list({ workspaceId: wsId })).total).toBe(2)
  })

  it('C14: createOrdinary, optimistic bind/unbind with expectedBindingRevision, and forgetLocal isolation', async () => {
    const configDir = await makeTemp('folio-conv-c14-cfg-')
    const wsRoot = await makeTemp('folio-conv-c14-ws-')
    await mkdir(join(wsRoot, 'videos'), { recursive: true })
    const videoFile = join(wsRoot, 'videos', 'clip.mp4')
    await writeFile(videoFile, 'video-bytes', 'utf8')
    const wsId = workspaceIdForRoot(wsRoot)

    const store = new ConversationStore({ configDir })
    const ord1 = await store.createOrdinary({
      workspaceId: wsId,
      title: 'Study Notes Chat',
      driverId: 'codex',
      profileKey: 'pk-1',
      requestId: 'ord-1',
    })
    // Simulate restart and verify idempotent createOrdinary deduplication.
    const storeRestarted = new ConversationStore({ configDir })
    const ord1Replay = await storeRestarted.createOrdinary({
      workspaceId: wsId,
      title: 'Study Notes Chat',
      driverId: 'codex',
      profileKey: 'pk-1',
      requestId: 'ord-1',
    })
    expect(ord1Replay.id).toBe(ord1.id)

    const resolved = await storeRestarted.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-clip',
      sourceVersion: 'v1',
      title: 'Clip',
      path: 'videos/clip.mp4',
      driverId: 'codex',
      profileKey: 'pk-1',
      requestId: 'rv-clip',
    })
    const afterResolve = await storeRestarted.list({ workspaceId: wsId })

    // Stale baseRevision throws ConversationConflictError.
    await expect(
      storeRestarted.update({
        workspaceId: wsId,
        edit: {
          op: 'rename',
          conversationId: ord1.id,
          baseRevision: Math.max(0, afterResolve.revision - 1),
          requestId: 'ren-stale',
          title: 'Should Fail',
        },
      }),
    ).rejects.toBeInstanceOf(ConversationConflictError)

    // Bind with expectedBindingRevision: null fails when a binding already exists.
    await expect(
      storeRestarted.update({
        workspaceId: wsId,
        edit: {
          op: 'bind',
          conversationId: ord1.id,
          baseRevision: afterResolve.revision,
          requestId: 'bind-bad-null',
          materialId: 'mat-clip',
          sourceVersion: 'v1',
          lastKnownPath: 'videos/clip.mp4',
          expectedBindingRevision: null,
        },
      }),
    ).rejects.toBeInstanceOf(ConversationConflictError)

    // Bind with outdated numeric revision also fails.
    await expect(
      storeRestarted.update({
        workspaceId: wsId,
        edit: {
          op: 'bind',
          conversationId: ord1.id,
          baseRevision: afterResolve.revision,
          requestId: 'bind-bad-rev',
          materialId: 'mat-clip',
          sourceVersion: 'v1',
          expectedBindingRevision: resolved.binding.revision + 5,
        },
      }),
    ).rejects.toBeInstanceOf(ConversationConflictError)

    // Bind with exact expectedBindingRevision succeeds.
    const rebound = await storeRestarted.update({
      workspaceId: wsId,
      edit: {
        op: 'bind',
        conversationId: ord1.id,
        baseRevision: afterResolve.revision,
        requestId: 'bind-ok',
        materialId: 'mat-clip',
        sourceVersion: 'v1',
        lastKnownPath: 'videos/clip.mp4',
        expectedBindingRevision: resolved.binding.revision,
      },
    })
    expect(rebound.conversation?.id).toBe(ord1.id)
    const bindingAfterRebind = await storeRestarted.getBinding(wsId, 'mat-clip')
    expect(bindingAfterRebind?.conversationId).toBe(ord1.id)
    expect(bindingAfterRebind?.revision).toBe(resolved.binding.revision + 1)

    // Unbind with stale expectedBindingRevision fails.
    await expect(
      storeRestarted.update({
        workspaceId: wsId,
        edit: {
          op: 'unbind',
          conversationId: ord1.id,
          baseRevision: rebound.revision,
          requestId: 'unbind-stale',
          materialId: 'mat-clip',
          expectedBindingRevision: resolved.binding.revision,
        },
      }),
    ).rejects.toBeInstanceOf(ConversationConflictError)

    // Unbind with current expectedBindingRevision detaches binding.
    const unbound = await storeRestarted.update({
      workspaceId: wsId,
      edit: {
        op: 'unbind',
        conversationId: ord1.id,
        baseRevision: rebound.revision,
        requestId: 'unbind-ok',
        materialId: 'mat-clip',
        expectedBindingRevision: bindingAfterRebind!.revision,
      },
    })
    expect((await storeRestarted.getBinding(wsId, 'mat-clip'))?.state).toBe('detached')

    // Re-bind then forgetLocal: removes only local conversation and detaches its binding.
    const currentBinding = await storeRestarted.getBinding(wsId, 'mat-clip')
    const rebound2 = await storeRestarted.update({
      workspaceId: wsId,
      edit: {
        op: 'bind',
        conversationId: ord1.id,
        baseRevision: unbound.revision,
        requestId: 'bind-again',
        materialId: 'mat-clip',
        sourceVersion: 'v1',
        expectedBindingRevision: currentBinding!.revision,
      },
    })

    const forgotten = await storeRestarted.update({
      workspaceId: wsId,
      edit: {
        op: 'forgetLocal',
        conversationId: ord1.id,
        baseRevision: rebound2.revision,
        requestId: 'forget-1',
      },
    })
    expect(forgotten.conversation).toBeUndefined()
    expect(await storeRestarted.get(wsId, ord1.id)).toBeUndefined()
    expect((await storeRestarted.getBinding(wsId, 'mat-clip'))?.state).toBe('detached')
    // Unrelated conversation remains intact.
    expect((await storeRestarted.get(wsId, resolved.conversation.id))?.id).toBe(resolved.conversation.id)
    // Workspace file on disk is untouched.
    expect(await readFile(videoFile, 'utf8')).toBe('video-bytes')

    // Replaying forgotten createOrdinary requestId must not resurrect it.
    await expect(
      storeRestarted.createOrdinary({
        workspaceId: wsId,
        title: 'Study Notes Chat',
        driverId: 'codex',
        profileKey: 'pk-1',
        requestId: 'ord-1',
      }),
    ).rejects.toBeInstanceOf(ConversationConflictError)

    // Re-resolving the forgotten video creates a fresh conversation and rebinds cleanly.
    const freshVideoConv = await storeRestarted.resolveVideo({
      workspaceId: wsId,
      materialId: 'mat-clip',
      sourceVersion: 'v1',
      title: 'Clip Reopened',
      path: 'videos/clip.mp4',
      driverId: 'codex',
      profileKey: 'pk-1',
      requestId: 'rv-clip-2',
    })
    expect(freshVideoConv.created).toBe(true)
    expect(freshVideoConv.conversation.id).not.toBe(ord1.id)
    expect(freshVideoConv.binding.state).toBe('bound')
  })

  it('paginates >200 rows deterministically and filters by title and video path', async () => {
    const configDir = await makeTemp('folio-conv-page-')
    const wsId = workspaceIdForRoot('/fake/workspace/page')
    let tick = 1_000_000
    const store = new ConversationStore({ configDir, now: () => ++tick })

    for (let i = 0; i < 230; i++) {
      if (i % 5 === 0) {
        await store.resolveVideo({
          workspaceId: wsId,
          materialId: `mat-${i}`,
          sourceVersion: 'v1',
          title: `Video Topic ${i}`,
          path: `course/unit-${i}/lesson.mp4`,
          driverId: i % 2 === 0 ? 'codex' : 'agy',
          profileKey: 'default',
          requestId: `page-rv-${i}`,
        })
      } else {
        await store.createOrdinary({
          workspaceId: wsId,
          title: `Ordinary Chat ${i}`,
          driverId: 'codex',
          profileKey: 'default',
          requestId: `page-ord-${i}`,
        })
      }
    }

    const collected: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const page = await store.list({ workspaceId: wsId, limit: 50, cursor })
      expect(page.total).toBe(230)
      for (const row of page.rows) {
        collected.push(row.conversation.id)
      }
      cursor = page.nextCursor
      pages += 1
    } while (cursor !== undefined)

    expect(pages).toBe(5)
    expect(collected).toHaveLength(230)
    expect(new Set(collected).size).toBe(230)

    // Verify descending lastUsedAt ordering.
    const topTwo = await store.list({ workspaceId: wsId, limit: 2 })
    expect(topTwo.rows[0]!.conversation.lastUsedAt).toBeGreaterThanOrEqual(
      topTwo.rows[1]!.conversation.lastUsedAt,
    )

    // Filter by bound video path using backslashes and mixed case.
    const byPath = await store.list({ workspaceId: wsId, q: 'COURSE\\UNIT-25/LESSON' })
    expect(byPath.total).toBe(1)
    expect(byPath.rows[0]?.video?.lastKnownPath).toBe('course/unit-25/lesson.mp4')

    // Filter by conversation title.
    const byTitle = await store.list({ workspaceId: wsId, q: 'ordinary chat 199' })
    expect(byTitle.total).toBe(1)
    expect(byTitle.rows[0]?.conversation.title).toBe('Ordinary Chat 199')

    // Stale cursor fails with ConversationConflictError after mutation.
    await store.createOrdinary({
      workspaceId: wsId,
      title: 'Extra',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'page-extra',
    })
    await expect(
      store.list({ workspaceId: wsId, limit: 50, cursor: topTwo.nextCursor }),
    ).rejects.toBeInstanceOf(ConversationConflictError)
  })

  it('detects corrupt index.json, refuses silent overwrite, backs up verbatim, and recovers', async () => {
    const configDir = await makeTemp('folio-conv-corrupt-')
    const wsId = workspaceIdForRoot('/fake/workspace/corrupt')
    const file = indexPathFor(configDir, wsId)
    await mkdir(join(configDir, 'conversations', wsId), { recursive: true })
    const rawCorrupt = '{broken-json-payload'
    await writeFile(file, rawCorrupt, { mode: 0o600 })

    const store = new ConversationStore({ configDir })
    const listed = await store.list({ workspaceId: wsId })
    expect(listed.corrupt).toBe(true)
    expect(listed.error).toBeDefined()
    expect(listed.rows).toHaveLength(0)

    await expect(
      store.createOrdinary({
        workspaceId: wsId,
        title: 'Must Fail',
        driverId: 'codex',
        profileKey: 'default',
        requestId: 'corrupt-req',
      }),
    ).rejects.toBeInstanceOf(ConversationCorruptError)
    // Original corrupt content is untouched before recovery.
    expect(await readFile(file, 'utf8')).toBe(rawCorrupt)

    const recovered = await store.recoverCorrupt(wsId)
    expect(recovered.revision).toBe(1)
    expect(recovered.backupPath).toBeDefined()
    expect(await readFile(recovered.backupPath!, 'utf8')).toBe(rawCorrupt)

    const after = await store.list({ workspaceId: wsId })
    expect(after.corrupt).toBeUndefined()
    expect(after.revision).toBe(1)
    expect(after.total).toBe(0)
  })

  it('persists index.json with 0o600 and leaks zero prompt, token, or absolute home directory data', async () => {
    const configDir = await makeTemp('folio-conv-sec-')
    const wsId = workspaceIdForRoot('/fake/workspace/sec')
    const store = new ConversationStore({ configDir })
    const home = homedir()

    // Reject absolute home path and parent traversal.
    await expect(
      store.resolveVideo({
        workspaceId: wsId,
        materialId: 'mat-abs',
        sourceVersion: 'v1',
        title: 'Bad Path',
        path: join(home, 'private', 'video.mp4'),
        driverId: 'codex',
        profileKey: 'opaque-key',
        requestId: 'sec-abs',
      }),
    ).rejects.toBeInstanceOf(ConversationValidationError)

    await expect(
      store.resolveVideo({
        workspaceId: wsId,
        materialId: 'mat-dot',
        sourceVersion: 'v1',
        title: 'Bad Traversal',
        path: '../escape/video.mp4',
        driverId: 'codex',
        profileKey: 'opaque-key',
        requestId: 'sec-dot',
      }),
    ).rejects.toBeInstanceOf(ConversationValidationError)

    // Extra secret/prompt fields passed at runtime must be stripped before persistence.
    await store.createOrdinary({
      workspaceId: wsId,
      title: 'Safe Title',
      driverId: 'codex',
      profileKey: 'sha256_opaque_profile',
      requestId: 'sec-ord',
      prompt: 'TOP_SECRET_PROMPT_TEXT',
      messages: [{ role: 'user', text: 'SECRET_MESSAGE' }],
      token: 'sk-SECRET-TOKEN',
      accessToken: 'ACCESS_SECRET',
      apiKey: 'API_KEY_SECRET',
      homeDir: home,
    } as never)

    const file = indexPathFor(configDir, wsId)
    const raw = await readFile(file, 'utf8')
    expect(raw).not.toContain('TOP_SECRET_PROMPT_TEXT')
    expect(raw).not.toContain('SECRET_MESSAGE')
    expect(raw).not.toContain('sk-SECRET-TOKEN')
    expect(raw).not.toContain('ACCESS_SECRET')
    expect(raw).not.toContain('API_KEY_SECRET')
    expect(raw).not.toContain(home)

    if (process.platform !== 'win32') {
      const mode = (await stat(file)).mode & 0o777
      expect(mode).toBe(0o600)
    }
  })

  it('ConversationService emits revision updates and handles session lifecycle transitions', async () => {
    const configDir = await makeTemp('folio-conv-svc-')
    const wsId = workspaceIdForRoot('/fake/workspace/svc')
    const store = new ConversationStore({ configDir })
    const service = new ConversationService({ store })

    const revisions: Array<{ revision: number; workspaceId: string }> = []
    const unsub = service.onChanged((revision, changedWsId) => {
      revisions.push({ revision, workspaceId: changedWsId })
    })

    const conv = await service.createOrdinary({
      workspaceId: wsId,
      title: 'Service Chat',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'svc-1',
    })
    expect(conv.state).toBe('local')

    const created = await service.recordSessionCreated(wsId, conv.id, 'sess-abc', {
      configMeta: { modelId: 'gpt-5', effort: 'high', presetId: 'tutor' },
    })
    expect(created.conversation.sessionId).toBe('sess-abc')
    expect(created.conversation.state).toBe('ready')
    expect(created.conversation.modelId).toBe('gpt-5')
    expect(created.conversation.effort).toBe('high')
    expect(created.conversation.presetId).toBe('tutor')

    const offline = await service.recordSessionFailed(wsId, conv.id, 'offline')
    expect(offline.conversation.state).toBe('local')

    const uncertain = await service.markUncertain(wsId, conv.id, true)
    expect(uncertain.conversation.uncertainCreate).toBe(true)
    expect(uncertain.conversation.state).toBe('needs_attention')
    const listedUncertain = await service.list({ workspaceId: wsId })
    expect(listedUncertain.rows[0]?.canResume).toBe(false)

    // Re-attaching a sessionId clears uncertainCreate and restores ready/canResume.
    const recoveredSession = await service.recordSessionCreated(wsId, conv.id, 'sess-def')
    expect(recoveredSession.conversation.uncertainCreate).toBeUndefined()
    expect(recoveredSession.conversation.state).toBe('ready')
    const listedReady = await service.list({ workspaceId: wsId })
    expect(listedReady.rows[0]?.canResume).toBe(true)

    const failed = await service.recordSessionFailed(wsId, conv.id, 'resume_failed')
    expect(failed.conversation.state).toBe('needs_attention')

    // Idempotent replay does not emit duplicate revision change.
    const beforeCount = revisions.length
    await service.createOrdinary({
      workspaceId: wsId,
      title: 'Service Chat',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'svc-1',
    })
    expect(revisions.length).toBe(beforeCount)

    expect(revisions.map(r => r.revision)).toEqual([1, 2, 3, 4, 5, 6])
    expect(revisions.every(r => r.workspaceId === wsId)).toBe(true)

    unsub()
    service.dispose()
  })

  it('tracks hasPrompted per backend session id and resets it when replaced by a new session', async () => {
    const configDir = await makeTemp('folio-conv-prompted-')
    const wsId = workspaceIdForRoot('/fake/workspace/prompted')
    const store = new ConversationStore({ configDir })
    const service = new ConversationService({ store })

    const revisions: number[] = []
    const unsub = service.onChanged(revision => revisions.push(revision))

    const conv = await service.createOrdinary({
      workspaceId: wsId,
      title: 'Prompted Chat',
      driverId: 'codex',
      profileKey: 'default',
      requestId: 'prompted-1',
    })
    await service.recordSessionCreated(wsId, conv.id, 'sess-1')
    expect((await service.get(wsId, conv.id))?.hasPrompted).toBeUndefined()

    // First successful prompt marks hasPrompted: true.
    await service.recordSessionPrompted(wsId, 'sess-1')
    expect((await service.get(wsId, conv.id))?.hasPrompted).toBe(true)
    const revAfterFirstPrompt = revisions.length

    // Second prompt on the same session is an idempotent no-op (no redundant revision/write).
    await service.recordSessionPrompted(wsId, 'sess-1')
    expect(revisions.length).toBe(revAfterFirstPrompt)

    // Re-attaching the same sessionId preserves hasPrompted.
    await service.recordSessionCreated(wsId, conv.id, 'sess-1')
    expect((await service.get(wsId, conv.id))?.hasPrompted).toBe(true)

    // Replacing with a new sessionId clears hasPrompted.
    await service.recordSessionCreated(wsId, conv.id, 'sess-2')
    expect((await service.get(wsId, conv.id))?.hasPrompted).toBeUndefined()

    // Auto-creates a persisted conversation for an unbound sessionId on first successful prompt.
    const autoCreated = await service.recordSessionPrompted(wsId, 'sess-unbound', {
      driverId: 'codex',
      profileKey: 'codex:default',
      title: '新对话',
    })
    expect(autoCreated).toBe(true)
    const listed = await service.list({ workspaceId: wsId })
    const unboundRow = listed.rows.find(r => r.conversation.sessionId === 'sess-unbound')
    expect(unboundRow?.conversation.hasPrompted).toBe(true)
    expect(unboundRow?.conversation.state).toBe('ready')
    expect(unboundRow?.conversation.title).toBe('新对话')

    // Second prompt on the same auto-created session is an idempotent no-op.
    expect(await service.recordSessionPrompted(wsId, 'sess-unbound', {
      driverId: 'codex',
      profileKey: 'codex:default',
      title: '新对话',
    })).toBe(false)

    unsub()
    service.dispose()
  })
})
