import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_PIPELINE_PRESET, PipelineRunner } from '../src/index.ts'
import type { ChunkUnderstandingInput, PipelineEvent, PipelinePreset } from '../src/types.ts'
import { MemoryStore } from './memory-store.ts'

const dirs: string[] = []

async function makeVideo(durationSec = 24): Promise<{ dir: string; file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-pipe-pause-'))
  dirs.push(dir)
  const file = path.join(dir, 'clip.mp4')
  await new Promise<void>((resolve, reject) => {
    execFile(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        `testsrc=size=64x64:rate=8:duration=${durationSec}`,
        '-f',
        'lavfi',
        '-i',
        `sine=frequency=440:duration=${durationSec}`,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        file,
      ],
      { timeout: 40_000 },
      error => (error === null ? resolve() : reject(error)),
    )
  })
  const srt = [
    '1',
    '00:00:00,000 --> 00:00:02,000',
    '第一段内容。',
    '',
    '2',
    '00:00:12,500 --> 00:00:14,500',
    '第二段内容。',
    '',
  ].join('\n')
  await writeFile(path.join(dir, 'clip.srt'), srt)
  return { dir, file }
}

function testPreset(overrides?: Partial<PipelinePreset['params']>): PipelinePreset {
  return {
    ...DEFAULT_PIPELINE_PRESET,
    params: {
      ...DEFAULT_PIPELINE_PRESET.params,
      intervalSec: 2,
      chunkTargetSec: 12,
      chunkMinSec: 10,
      chunkMaxSec: 20,
      understandingConcurrency: 1,
      ...overrides,
    },
  }
}

function makeRunner(
  store: MemoryStore,
  file: string,
  ai: ConstructorParameters<typeof PipelineRunner>[1]['ai'],
  onExternalCallState?: ConstructorParameters<typeof PipelineRunner>[1]['onExternalCallState'],
) {
  return new PipelineRunner(store, {
    ai,
    listDir: async () => readdir(path.dirname(file)),
    statSidecar: async relative => {
      const { stat } = await import('node:fs/promises')
      const info = await stat(path.join(path.dirname(file), path.basename(relative)))
      return { size: info.size, mtimeMs: info.mtimeMs }
    },
    readSubtitleFile: async name => {
      const { readFile } = await import('node:fs/promises')
      return readFile(path.join(path.dirname(file), path.basename(name)), 'utf8')
    },
    frameDir: async () => path.join(path.dirname(file), 'frames'),
    heartbeatIntervalMs: 60_000,
    backoff: async () => undefined,
    ...(onExternalCallState === undefined ? {} : { onExternalCallState }),
  })
}

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

describe('cooperative pause and shutdown checkpoints', () => {
  it('waits for an in-flight chunk call, commits it, pauses cleanly, and skips it on resume', async () => {
    const { file } = await makeVideo(24)
    const store = new MemoryStore()
    store.source = file

    const callsByChunk = new Map<number, number>()
    const externalEvents: Array<{ kind: string; active: boolean }> = []
    let releaseChunk0!: () => void
    let enteredChunk0!: () => void
    const chunk0Entered = new Promise<void>(resolve => { enteredChunk0 = resolve })
    const chunk0Gate = new Promise<void>(resolve => { releaseChunk0 = resolve })

    const ai = {
      async chunkUnderstanding(input: ChunkUnderstandingInput) {
        callsByChunk.set(input.n, (callsByChunk.get(input.n) ?? 0) + 1)
        if (input.n === 0 && callsByChunk.get(0) === 1) {
          enteredChunk0()
          await chunk0Gate
        }
        return {
          keyPoints: [{ text: `要点 ${input.n}`, anchor: `folio://m/${input.materialId}?t=${input.start}` }],
          onScreenText: [],
          terms: [`术语${input.n}`],
        }
      },
      async summarize() {
        return { outline: [{ title: '总览', start: 0 }], summary: '汇总文本' }
      },
    }

    const runner = makeRunner(store, file, ai, event => {
      externalEvents.push({ kind: event.kind, active: event.active })
    })
    const events: PipelineEvent[] = []
    runner.onEvent(e => events.push(e))

    const firstRun = runner.start('clip', testPreset(), { runId: 'run-pause-1' })
    await chunk0Entered

    await runner.pause('clip')
    expect(events.some(e => e.type === 'pausing' && e.waitingForExternalCall === true)).toBe(true)
    expect(runner.status().find(s => s.materialId === 'clip')?.phase).toBe('pausing')

    // Release in-flight chunk 0: it must commit chunk 0 and stop before chunk 1.
    releaseChunk0()
    const pausedSummary = await firstRun
    expect(pausedSummary.outcome).toBe('paused')
    expect(pausedSummary.pausedStage).toBe('understanding')
    expect(callsByChunk.get(0)).toBe(1)
    expect(callsByChunk.get(1)).toBeUndefined()

    const midManifest = await store.readManifest()
    expect(midManifest.stages.understanding?.status).toBe('pending')
    expect(midManifest.chunks.find(c => c.n === 0)?.status).toBe('done')
    expect(midManifest.chunks.find(c => c.n === 1)?.status).toBe('pending')
    expect(externalEvents.some(e => e.kind === 'chunk-understanding' && e.active)).toBe(true)
    expect(externalEvents.some(e => e.kind === 'chunk-understanding' && !e.active)).toBe(true)

    // Resume: chunk 0 MUST NOT be called again; chunk 1 and summary complete.
    const resumedSummary = await runner.start('clip', testPreset(), { runId: 'run-pause-2' })
    expect(resumedSummary.outcome).toBe('done')
    expect(callsByChunk.get(0)).toBe(1)
    expect(callsByChunk.get(1)).toBe(1)

    const finalManifest = await store.readManifest()
    expect(finalManifest.stages.understanding?.status).toBe('done')
    expect(finalManifest.stages.summary?.status).toBe('done')
    await runner.close()
  }, 60_000)

  it('distinguishes graceful shutdown (interrupted + unknown external call) from user cancel', async () => {
    const { file } = await makeVideo(24)
    const store = new MemoryStore()
    store.source = file

    let enteredChunk0!: () => void
    const chunk0Entered = new Promise<void>(resolve => { enteredChunk0 = resolve })

    const ai = {
      async chunkUnderstanding(_input: ChunkUnderstandingInput, signal: AbortSignal) {
        enteredChunk0()
        return await new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
        })
      },
      async summarize() {
        return { outline: [{ title: '总览', start: 0 }], summary: '汇总' }
      },
    }

    const runner = makeRunner(store, file, ai)
    const runPromise = runner.start('clip', testPreset(), { runId: 'run-shutdown-1' })
    await chunk0Entered

    await runner.close(2_000, { reason: 'shutdown', pauseGraceMs: 100 })
    const summary = await runPromise
    expect(summary.outcome).toBe('interrupted')
    expect(summary.externalCallInFlight).toBe('chunk-understanding')

    const manifest = await store.readManifest()
    // Shutdown must not mark the stage as user-cancelled.
    expect(manifest.stages.understanding?.status).not.toBe('cancelled')
    expect(manifest.stages.understanding?.cancelRequested).toBeUndefined()
  }, 60_000)

  it('P1-1: pausing during audio extraction makes zero ASR calls before resume; pausing during ASR persists checkpoint and runs ASR+correct once each', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wb-pipe-asr-pause-'))
    dirs.push(dir)
    const file = path.join(dir, 'nosub.mp4')
    await new Promise<void>((resolve, reject) => {
      execFile(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=2',
          '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-shortest',
          file,
        ],
        { timeout: 40_000 },
        error => (error === null ? resolve() : reject(error)),
      )
    })

    // Case A: pause requested during extractAudio -> ZERO ASR calls before resume.
    {
      const store = new MemoryStore()
      store.source = file
      const events: string[] = []
      const runner = new PipelineRunner(store, {
        listDir: async () => [],
        readSubtitleFile: async () => '',
        frameDir: async () => path.join(dir, 'frames-a'),
        heartbeatIntervalMs: 60_000,
        backoff: async () => undefined,
        extractAudio: async () => {
          events.push('extract')
          if (events.length === 1) await runner.pause('clip')
          const mp3 = path.join(dir, `audio-a-${events.length}.mp3`)
          await writeFile(mp3, 'fake-mp3')
          return mp3
        },
        ai: {
          transcribe: async () => {
            events.push('ASR')
            return { segments: [{ start: 0, end: 1, text: 'hello world' }] }
          },
          correctSubtitles: async ({ segments }) => {
            events.push('correct')
            return { segments: segments.map((s, n) => ({ n, text: `${s.text}.` })) }
          },
        },
      })
      const preset = testPreset({ correctSubtitles: true })
      const first = await runner.start('clip', preset, { runId: 'asr-ext-1' })
      expect(first.outcome).toBe('paused')
      expect(events).toEqual(['extract'])
      expect(events.filter(e => e === 'ASR')).toHaveLength(0)

      const second = await runner.start('clip', preset, { runId: 'asr-ext-2' })
      expect(second.outcome).toBe('done')
      expect(events.filter(e => e === 'ASR')).toHaveLength(1)
      expect(events.filter(e => e === 'correct')).toHaveLength(1)
      await runner.close()
    }

    // Case B: pause requested during ASR with correctSubtitles=true -> saves reusable checkpoint,
    // does NOT mark subtitles done yet, does NOT overwrite existing transcript, resumes straight to correct.
    {
      const store = new MemoryStore()
      store.source = file
      const events: string[] = []
      const runner = new PipelineRunner(store, {
        listDir: async () => [],
        readSubtitleFile: async () => '',
        frameDir: async () => path.join(dir, 'frames-b'),
        heartbeatIntervalMs: 60_000,
        backoff: async () => undefined,
        extractAudio: async () => {
          const mp3 = path.join(dir, `audio-b-${Date.now()}.mp3`)
          await writeFile(mp3, 'fake-mp3')
          return mp3
        },
        ai: {
          transcribe: async () => {
            events.push('ASR')
            if (events.length === 1) await runner.pause('clip')
            return { segments: [{ start: 0, end: 1, text: 'sample line' }] }
          },
          correctSubtitles: async ({ segments }) => {
            events.push('correct')
            return { segments: segments.map((s, n) => ({ n, text: `${s.text} corrected` })) }
          },
        },
      })
      const preset = testPreset({ correctSubtitles: true })
      const first = await runner.start('clip', preset, { runId: 'asr-mid-1' })
      expect(first.outcome).toBe('paused')
      expect(events).toEqual(['ASR'])
      // Subtitles stage must NOT be marked done before correction runs.
      const pausedManifest = await store.readManifest()
      expect(pausedManifest.stages.subtitles?.status).toBe('pending')

      const second = await runner.start('clip', preset, { runId: 'asr-mid-2' })
      expect(second.outcome).toBe('done')
      expect(events).toEqual(['ASR', 'correct'])
      expect(store.transcript?.segments[0]?.text).toBe('sample line corrected')
      await runner.close()
    }
  }, 60_000)

  it('P1-2: aborts before calling AI/ASR when pre-call state persistence fails and clears inFlight only after committing artifacts', async () => {
    const { file } = await makeVideo(24)

    // Case A: onExternalCallState(active: true) throws -> ZERO AI calls, not swallowed by chunk retry or subtitle correction.
    {
      const store = new MemoryStore()
      store.source = file
      const calls: string[] = []
      const runner = makeRunner(
        store,
        file,
        {
          correctSubtitles: async ({ segments }) => {
            calls.push('correct')
            return { segments: segments.map((s, n) => ({ n, text: `${s.text}!` })) }
          },
          chunkUnderstanding: async input => {
            calls.push(`chunk:${input.n}`)
            return { keyPoints: [{ text: 'kp', anchor: `folio://m/${input.materialId}?t=0` }], onScreenText: [], terms: [] }
          },
          summarize: async () => {
            calls.push('summarize')
            return { outline: [{ title: 'A', start: 0 }], summary: 'sum' }
          },
        },
        event => {
          if (event.active) throw new Error('disk full')
        },
      )
      const summary = await runner.start('clip', testPreset({ correctSubtitles: true }), { runId: 'persist-fail-1' })
      expect(summary.outcome).toBe('failed')
      expect(summary.error).toContain('disk full')
      expect(calls).toEqual([])
      await runner.close()
    }

    // Case B: commitChunk & writeSummary MUST occur BEFORE onExternalCallState({ active: false }).
    {
      const store = new MemoryStore()
      store.source = file
      const order: string[] = []
      const origCommit = store.commitChunk.bind(store)
      store.commitChunk = async (id, chunk, st) => {
        order.push(`commitChunk:${chunk.n}`)
        return origCommit(id, chunk, st)
      }
      const origSummary = store.writeSummary.bind(store)
      store.writeSummary = async (id, text) => {
        order.push('writeSummary')
        return origSummary(id, text)
      }
      const runner = makeRunner(
        store,
        file,
        {
          chunkUnderstanding: async input => {
            order.push(`ai:chunk:${input.n}`)
            return { keyPoints: [{ text: 'kp', anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] }
          },
          summarize: async () => {
            order.push('ai:summarize')
            return { outline: [{ title: 'A', start: 0 }], summary: 'sum' }
          },
        },
        event => {
          order.push(`ext:${event.kind}:${event.active ? 'start' : 'end'}`)
        },
      )
      const summary = await runner.start('clip', testPreset(), { runId: 'order-1' })
      expect(summary.outcome).toBe('done')
      expect(order.indexOf('commitChunk:0')).toBeGreaterThan(order.indexOf('ai:chunk:0'))
      expect(order.indexOf('commitChunk:0')).toBeLessThan(order.indexOf('ext:chunk-understanding:end'))
      expect(order.indexOf('writeSummary')).toBeGreaterThan(order.indexOf('ai:summarize'))
      expect(order.indexOf('writeSummary')).toBeLessThan(order.indexOf('ext:summarize:end'))
      await runner.close()
    }
  }, 60_000)

  it('R2 P1-1: local commitChunk / writeTranscript failures never re-invoke AI model (transient retries commit locally; persistent stops with local_commit_failed)', async () => {
    const { file } = await makeVideo(24)

    // Case A: single transient ENOSPC on commitChunk -> retries local write ONLY, chunkUnderstanding called ONCE per chunk.
    {
      const store = new MemoryStore()
      store.source = file
      const chunkCalls = new Map<number, number>()
      let injected = false
      const origCommit = store.commitChunk.bind(store)
      store.commitChunk = async (id, chunk, st) => {
        if (!injected && chunk.n === 0) {
          injected = true
          throw new Error('ENOSPC: transient write failure')
        }
        return origCommit(id, chunk, st)
      }
      const runner = makeRunner(store, file, {
        chunkUnderstanding: async input => {
          chunkCalls.set(input.n, (chunkCalls.get(input.n) ?? 0) + 1)
          return { keyPoints: [{ text: `kp ${input.n}`, anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] }
        },
        summarize: async () => ({ outline: [{ title: 'A', start: 0 }], summary: 'sum' }),
      })
      const summary = await runner.start('clip', testPreset(), { runId: 'r2-p1-1-transient' })
      expect(summary.outcome).toBe('done')
      expect(chunkCalls.get(0)).toBe(1)
      expect(chunkCalls.get(1)).toBe(1)
      await runner.close()
    }

    // Case B: persistent ENOSPC on commitChunk -> remote AI called ONCE (not retried!), clear local_commit_failed error, inFlight NOT cleared.
    {
      const store = new MemoryStore()
      store.source = file
      let chunk0Calls = 0
      const extEvents: Array<{ kind: string; active: boolean }> = []
      store.commitChunk = async () => {
        throw new Error('ENOSPC: disk permanently full')
      }
      const runner = makeRunner(
        store,
        file,
        {
          chunkUnderstanding: async input => {
            if (input.n === 0) chunk0Calls += 1
            return { keyPoints: [{ text: `kp ${input.n}`, anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] }
          },
          summarize: async () => ({ outline: [{ title: 'A', start: 0 }], summary: 'sum' }),
        },
        e => { extEvents.push({ kind: e.kind, active: e.active }) },
      )
      const summary = await runner.start('clip', testPreset(), { runId: 'r2-p1-1-persist' })
      expect(summary.outcome).toBe('failed')
      expect(chunk0Calls).toBe(1)
      expect(summary.externalCallInFlight).toBe('chunk-understanding')
      expect(extEvents.filter(e => e.kind === 'chunk-understanding' && !e.active)).toHaveLength(0)
      await runner.close()
    }

    // Case C: subtitle correction local publish failure MUST NOT be swallowed as a warning!
    {
      const store = new MemoryStore()
      store.source = file
      let correctCalls = 0
      store.writeTranscript = async () => {
        throw new Error('ENOSPC: cannot write transcript')
      }
      const runner = makeRunner(store, file, {
        correctSubtitles: async ({ segments }) => {
          correctCalls += 1
          return { segments: segments.map((s, n) => ({ n, text: `${s.text}!` })) }
        },
      })
      const summary = await runner.start('clip', testPreset({ correctSubtitles: true }), { runId: 'r2-p1-1-sub-commit' })
      expect(summary.outcome).toBe('failed')
      expect(correctCalls).toBe(1)
      expect(summary.externalCallInFlight).toBe('subtitle-correction')
      await runner.close()
    }
  }, 60_000)

  it('R2 P1-2: failure clearing inFlightExternalCall blocks subsequent summarize call and preserves committed chunks for resume', async () => {
    const { file } = await makeVideo(12)
    const store = new MemoryStore()
    store.source = file
    const aiCalls: string[] = []
    let failClear = true

    const runner = makeRunner(
      store,
      file,
      {
        chunkUnderstanding: async input => {
          aiCalls.push(`chunk:${input.n}`)
          return { keyPoints: [{ text: `kp ${input.n}`, anchor: `folio://m/${input.materialId}?t=${input.start}` }], onScreenText: [], terms: [] }
        },
        summarize: async () => {
          aiCalls.push('summarize')
          return { outline: [{ title: 'A', start: 0 }], summary: 'sum' }
        },
      },
      event => {
        if (!event.active && failClear) {
          failClear = false
          throw new Error('ENOSPC clear')
        }
      },
    )

    const first = await runner.start('clip', testPreset(), { runId: 'r2-p1-2-a' })
    expect(first.outcome).toBe('failed')
    expect(aiCalls).toEqual(['chunk:0'])

    // Manifest chunk 0 MUST be done and understanding stage MUST NOT be 'failed' (so resume skips chunk 0).
    const mid = await store.readManifest()
    expect(mid.chunks[0]?.status).toBe('done')
    expect(mid.stages.understanding?.status).toBe('pending')

    // Resume after disk recovers -> skips chunk:0 and runs ONLY summarize!
    const second = await runner.start('clip', testPreset(), { runId: 'r2-p1-2-b' })
    expect(second.outcome).toBe('done')
    expect(aiCalls).toEqual(['chunk:0', 'summarize'])
    await runner.close()
  }, 60_000)

  it('R2 P1-5: missing, corrupt, and unreadable ASR checkpoints never silently re-transcribe', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'wb-pipe-cp-err-'))
    dirs.push(dir)
    const file = path.join(dir, 'nosub.mp4')
    await new Promise<void>((resolve, reject) => {
      execFile(
        'ffmpeg',
        ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file],
        { timeout: 40_000 },
        error => (error === null ? resolve() : reject(error)),
      )
    })

    for (const mode of ['missing', 'corrupt', 'unreadable'] as const) {
      const store = new MemoryStore()
      store.source = file
      let savedCp: unknown = undefined
      let readMode: 'ok' | 'missing' | 'corrupt' | 'unreadable' = 'ok'
      store.writeSubtitlesCheckpoint = async (_id, t) => { savedCp = structuredClone(t) }
      store.readSubtitlesCheckpoint = async () => {
        if (readMode === 'missing') return undefined
        if (readMode === 'corrupt') throw Object.assign(new Error('invalid JSON'), { code: 'corrupt' })
        if (readMode === 'unreadable') throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        return savedCp as never
      }
      store.clearSubtitlesCheckpoint = async () => { savedCp = undefined }

      let asrCalls = 0
      const runner = new PipelineRunner(store, {
        listDir: async () => [],
        readSubtitleFile: async () => '',
        frameDir: async () => path.join(dir, `frames-${mode}`),
        heartbeatIntervalMs: 60_000,
        backoff: async () => undefined,
        extractAudio: async () => {
          const mp3 = path.join(dir, `audio-${mode}-${asrCalls}.mp3`)
          await writeFile(mp3, 'fake-mp3')
          return mp3
        },
        ai: {
          transcribe: async () => {
            asrCalls += 1
            if (asrCalls === 1) await runner.pause('clip')
            return { segments: [{ start: 0, end: 1, text: `asr-${asrCalls}` }] }
          },
          correctSubtitles: async ({ segments }) => ({ segments: segments.map((s, n) => ({ n, text: `${s.text} ok` })) }),
        },
      })
      const preset = testPreset({ correctSubtitles: true })
      const first = await runner.start('clip', preset, { runId: `cp-${mode}-1` })
      expect(first.outcome).toBe('paused')
      expect(asrCalls).toBe(1)

      readMode = mode
      const second = await runner.start('clip', preset, { runId: `cp-${mode}-2` })
      expect(second.outcome).toBe('failed')
      // MUST NEVER silently re-invoke ASR!
      expect(asrCalls).toBe(1)

      if (mode === 'unreadable') {
        // After temporary I/O error clears, retrying re-reads existing checkpoint with ZERO extra ASR calls!
        readMode = 'ok'
        const third = await runner.start('clip', preset, { runId: `cp-${mode}-3` })
        expect(third.outcome).toBe('done')
        expect(asrCalls).toBe(1)
        expect(store.transcript?.segments[0]?.text).toBe('asr-1 ok')
      }
      await runner.close()
    }
  }, 60_000)
})
