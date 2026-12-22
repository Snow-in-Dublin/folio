import { mkdtemp, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { linkDirectory, tryLinkFile } from './fs-fixtures.ts'
import {
  SUBTITLE_CORRECTION_MAX_CHARS,
  SUBTITLE_CORRECTION_MAX_LINES,
  contextPackOutputSchema,
  noteTaskOutputSchema,
} from '@folio/protocol'
import type { PresetOverride } from '@folio/protocol'
import type { Settings } from '@folio/shared'
import {
  ContextPackService,
  LearningService,
  MAX_FRAME_BYTES,
  TaskError,
  applyCorrection,
  correctionBatches,
  parseModelJson,
  readChunkFrames,
  resolveRoleModel,
} from '../src/learning/index.ts'
import type {
  LearningPromptRequest,
  LearningPromptResponse,
  LearningSessionRunner,
} from '../src/learning/index.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'folio-learning-'): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function createFramesDir(workspaceRoot: string, materialId: string): Promise<string> {
  const dir = path.join(workspaceRoot, '.folio', 'materials', materialId, 'frames')
  await mkdir(dir, { recursive: true })
  return dir
}

function makeRunner(
  overrides: Partial<LearningSessionRunner> & {
    runPrompt?: LearningSessionRunner['runPrompt']
  } = {},
): LearningSessionRunner {
  return {
    driverId: overrides.driverId ?? 'codex',
    supportsImageInput: overrides.supportsImageInput ?? true,
    singleTurnNoToolsVerified: overrides.singleTurnNoToolsVerified ?? true,
    runPrompt: overrides.runPrompt ?? (async () => ({ text: '{}', totalMs: 5, stopReason: 'stop' })),
  }
}

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('resolveRoleModel', () => {
  it('follows explicit -> presetModel -> driverRoles -> legacy modelRoles -> undefined priority', () => {
    const settings: Settings = {
      driverRoles: {
        codex: { agent: 'codex-agent', vision: 'codex-vision', summary: 'codex-summary' },
        agy: { vision: 'agy-vision' },
      },
      modelRoles: {
        agent: 'legacy-agent',
        completion: 'legacy-completion',
        vision: 'legacy-vision',
        summary: 'legacy-summary',
      },
    }

    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'vision',
      explicit: 'vendor/custom:2026-01',
      presetModel: 'summary',
      settings,
    })).toBe('vendor/custom:2026-01')

    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'vision',
      presetModel: 'summary',
      settings,
    })).toBe('codex-summary')

    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'vision',
      presetModel: 'org/opaque/model-v3',
      settings,
    })).toBe('org/opaque/model-v3')

    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'vision',
      settings,
    })).toBe('codex-vision')

    expect(resolveRoleModel({
      driverId: 'agy',
      role: 'summary',
      settings,
    })).toBe('legacy-summary')

    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'ocr',
      settings,
    })).toBeUndefined()
  })

  it('never injects a hardcoded default model and treats model IDs as opaque strings', () => {
    expect(resolveRoleModel({ driverId: 'codex', role: 'summary' })).toBeUndefined()
    expect(resolveRoleModel({ driverId: 'codex', role: 'completion' })).toBeUndefined()
    expect(resolveRoleModel({
      driverId: 'codex',
      role: 'summary',
      settings: { driverRoles: { codex: { summary: 'a/b/c:preview' } } },
    })).toBe('a/b/c:preview')
  })

  it('reflects driver switches dynamically via LearningService lazy getter', () => {
    let active = makeRunner({ driverId: 'codex' })
    const service = new LearningService({
      getRunner: () => active,
      getSettings: () => ({
        driverRoles: {
          codex: { vision: 'codex-v' },
          agy: { vision: 'agy-v' },
        },
      }),
    })
    expect(service.resolveRoleModel('vision')).toBe('codex-v')
    active = makeRunner({ driverId: 'agy', supportsImageInput: false })
    expect(service.driverId).toBe('agy')
    expect(service.resolveRoleModel('vision')).toBe('agy-v')
    expect(service.availableTaskKinds()).not.toContain('chunk-understanding')
  })
})

describe('presets', () => {
  it('lists and resolves all built-in presets with trusted override and malformed fallback', () => {
    const service = new LearningService({ getRunner: () => makeRunner() })
    const ids = service.listPresets().map(preset => preset.id)
    expect(ids).toEqual(['wb-tutor', 'wb-writer', 'wb-completion', 'wb-preprocess', 'wb-note'])

    const validOverride: PresetOverride = {
      kind: 'completion',
      id: 'wb-completion',
      content: [
        '---',
        'kind: completion',
        'name: 自定义续写',
        'model: my/opaque-comp',
        'maxTokens: 64',
        '---',
        '',
        '## 系统提示',
        '只输出极短续写。',
      ].join('\n'),
    }
    const overridden = service.getPreset('completion', 'wb-completion', [validOverride])
    expect(overridden?.preset.name).toBe('自定义续写')
    expect(overridden?.preset.content).toBe(validOverride.content)
    expect(overridden?.preset.builtinContent).toContain('行内文本续写引擎')

    const brokenOverride: PresetOverride = {
      kind: 'completion',
      id: 'wb-completion',
      content: '---\nkind: [broken\n---\n',
    }
    const fallback = service.getPreset('completion', 'wb-completion', [brokenOverride])
    expect(fallback?.preset.name).toBe('笔记续写')
    expect(fallback?.preset.builtinContent).toBeUndefined()
  })
})

describe('completion', () => {
  it('refuses when singleTurnNoToolsVerified is false', async () => {
    const runPrompt = vi.fn()
    const service = new LearningService({
      getRunner: () => makeRunner({ singleTurnNoToolsVerified: false, runPrompt }),
    })
    await expect(
      service.complete({ prefix: 'hello ' }, new AbortController().signal, () => undefined),
    ).rejects.toMatchObject({ name: 'TaskError', code: 'unsupported', retryable: false })
    expect(runPrompt).not.toHaveBeenCalled()
  })

  it('streams deltas with firstTokenMs, enforces stop words, and sends disableTools: true', async () => {
    const seen: LearningPromptRequest[] = []
    const deltas: { index: number; text: string }[] = []
    const service = new LearningService({
      getRunner: () => makeRunner({
        runPrompt: async req => {
          seen.push(req)
          req.onDelta?.(0, '线性代')
          req.onDelta?.(1, '数基础<END>后面的内容')
          return { text: '线性代数基础<END>后面的内容', firstTokenMs: 12, totalMs: 42, stopReason: 'stop' }
        },
      }),
    })
    const result = await service.complete(
      {
        prefix: '今天学习',
        suffix: '。',
        pack: '风格：严谨',
        candidates: [{ source: 'lec1.md', text: '矩阵与向量' }],
        stop: ['<END>'],
      },
      new AbortController().signal,
      (index, text) => deltas.push({ index, text }),
    )
    expect(seen[0]?.disableTools).toBe(true)
    expect(seen[0]?.purpose).toBe('completion')
    expect(seen[0]?.reasoningEffort).toBe('off')
    expect(result.text).toBe('线性代数基础')
    expect(deltas.map(d => d.text).join('')).toBe('线性代数基础')
    expect(result.stopReason).toBe('stop')
    expect(result.firstTokenMs).toBeTypeOf('number')
    expect(result.totalMs).toBe(42)
  })

  it('does not double-emit held-back stop prefix when runner finishes without hitting stop', async () => {
    const deltas: string[] = []
    const service = new LearningService({
      getRunner: () => makeRunner({
        runPrompt: async req => {
          req.onDelta?.(0, 'hel')
          return { text: 'hel', totalMs: 10, stopReason: 'stop' }
        },
      }),
    })
    const result = await service.complete(
      { prefix: 'say ', stop: ['STOP'] },
      new AbortController().signal,
      (_i, text) => deltas.push(text),
    )
    expect(result.text).toBe('hel')
    expect(deltas.join('')).toBe('hel')
  })

  it('uses latest-wins abort and discards late results from superseded or aborted requests', async () => {
    const firstStarted = deferred()
    const firstRelease = deferred<LearningPromptResponse>()
    let firstSignal!: AbortSignal
    let call = 0
    const deltas1: string[] = []
    const deltas2: string[] = []

    const service = new LearningService({
      getRunner: () => makeRunner({
        runPrompt: async (req, signal) => {
          call += 1
          if (call === 1) {
            firstSignal = signal
            firstStarted.resolve()
            const res = await firstRelease.promise
            req.onDelta?.(0, 'late-stale')
            return res
          }
          req.onDelta?.(0, 'fresh')
          return { text: 'fresh', totalMs: 5, stopReason: 'stop' }
        },
      }),
    })

    const p1 = service.complete(
      { prefix: 'one' },
      new AbortController().signal,
      (_i, text) => deltas1.push(text),
    )
    await firstStarted.promise

    const p2 = service.complete(
      { prefix: 'two' },
      new AbortController().signal,
      (_i, text) => deltas2.push(text),
    )
    expect(firstSignal.aborted).toBe(true)

    firstRelease.resolve({ text: 'late-stale', totalMs: 99, stopReason: 'stop' })
    await expect(p1).rejects.toMatchObject({ name: 'TaskError', code: 'cancelled' })
    expect(deltas1).toEqual([])

    const res2 = await p2
    expect(res2.text).toBe('fresh')
    expect(deltas2).toEqual(['fresh'])
  })
})

describe('background queue concurrency = 1', () => {
  it('serializes background tasks, aborts queued and running tasks, and never blocks completion', async () => {
    let inFlight = 0
    let maxInFlight = 0
    const order: string[] = []
    const task1Started = deferred()
    const task1Release = deferred()
    const task3Started = deferred()
    const task3Release = deferred()

    const service = new LearningService({
      getRunner: () => makeRunner({
        runPrompt: async (req, signal) => {
          if (req.purpose === 'completion') {
            return { text: 'fast-completion', totalMs: 1, stopReason: 'stop' }
          }
          const prompt = req.content[0]?.type === 'text' ? req.content[0].text : ''
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          try {
            if (prompt.includes('task-1')) {
              order.push('start:1')
              task1Started.resolve()
              await task1Release.promise
              order.push('end:1')
            } else if (prompt.includes('task-2')) {
              order.push('start:2')
            } else if (prompt.includes('task-3')) {
              order.push('start:3')
              task3Started.resolve()
              await new Promise<void>((resolve, reject) => {
                signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true })
                void task3Release.promise.then(resolve)
              })
            }
            return {
              text: JSON.stringify({ outline: [{ title: 'ok', start: 0, end: 10 }], summary: 'ok' }),
              totalMs: 5,
              stopReason: 'stop',
            }
          } finally {
            inFlight -= 1
          }
        },
      }),
    })

    const c1 = new AbortController()
    const c2 = new AbortController()
    const c3 = new AbortController()

    const t1 = service.task(
      { kind: 'summarize', input: { materialId: 'm1', chunks: [{ start: 0, end: 10, keyPoints: ['task-1'] }] } },
      c1.signal,
    )
    const t2 = service.task(
      { kind: 'summarize', input: { materialId: 'm1', chunks: [{ start: 0, end: 10, keyPoints: ['task-2'] }] } },
      c2.signal,
    )
    const t3 = service.task(
      { kind: 'summarize', input: { materialId: 'm1', chunks: [{ start: 0, end: 10, keyPoints: ['task-3'] }] } },
      c3.signal,
    )

    await task1Started.promise

    // Completion bypasses the background task queue completely.
    const comp = await service.complete({ prefix: 'hello ' }, new AbortController().signal, () => undefined)
    expect(comp.text).toBe('fast-completion')

    // Abort task-2 while queued.
    c2.abort()
    await expect(t2).rejects.toMatchObject({ name: 'TaskError', code: 'cancelled' })

    task1Release.resolve()
    await t1

    await task3Started.promise
    c3.abort()
    await expect(t3).rejects.toMatchObject({ name: 'TaskError', code: 'cancelled' })

    expect(maxInFlight).toBe(1)
    expect(order).toEqual(['start:1', 'end:1', 'start:3'])
  })
})

describe('chunk-understanding & secure frames', () => {
  it('rejects symlinks, traversal, absolute paths, path property, >8 frames, and oversized files', async () => {
    const workspace = await makeTempDir()
    const framesDir = await createFramesDir(workspace, 'lec1')
    const outsideFile = path.join(workspace, 'secret.png')
    await writeFile(outsideFile, Buffer.from('secret'))
    await writeFile(path.join(framesDir, 'ok.png'), Buffer.from('png-bytes'))
    const fileLinkOk = await tryLinkFile(outsideFile, path.join(framesDir, 'link.png'))
    const bigFile = path.join(framesDir, 'big.png')
    await writeFile(bigFile, Buffer.alloc(MAX_FRAME_BYTES + 1))

    const scalePng = vi.fn(async (bytes: Buffer) => bytes)

    if (fileLinkOk) {
      await expect(readChunkFrames({
        workspaceRoot: workspace,
        materialId: 'lec1',
        frames: [{ t: 1, file: 'link.png' }],
        scalePng,
      })).rejects.toMatchObject({ code: 'invalid_params' })
    }

    await expect(readChunkFrames({
      workspaceRoot: workspace,
      materialId: 'lec1',
      frames: [{ t: 1, file: '../secret.png' }],
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(readChunkFrames({
      workspaceRoot: workspace,
      materialId: 'lec1',
      frames: [{ t: 1, file: '/etc/passwd' }],
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(readChunkFrames({
      workspaceRoot: workspace,
      materialId: 'lec1',
      frames: [{ t: 1, path: outsideFile }],
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(readChunkFrames({
      workspaceRoot: workspace,
      materialId: 'lec1',
      frames: Array.from({ length: 9 }, (_, i) => ({ t: i, file: 'ok.png' })),
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })

    await expect(readChunkFrames({
      workspaceRoot: workspace,
      materialId: 'lec1',
      frames: [{ t: 1, file: 'big.png' }],
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })

    // Symlinked frames directory itself must also be rejected.
    const symlinkWs = await makeTempDir()
    const matDir = path.join(symlinkWs, '.folio', 'materials', 'lec1')
    await mkdir(matDir, { recursive: true })
    await linkDirectory(framesDir, path.join(matDir, 'frames'))
    await expect(readChunkFrames({
      workspaceRoot: symlinkWs,
      materialId: 'lec1',
      frames: [{ t: 1, file: 'ok.png' }],
      scalePng,
    })).rejects.toMatchObject({ code: 'invalid_params' })
  })

  it('refuses when supportsImageInput is false instead of falling back to subtitle-only', async () => {
    const runPrompt = vi.fn()
    const service = new LearningService({
      getRunner: () => makeRunner({ supportsImageInput: false, runPrompt }),
    })
    await expect(service.task(
      {
        kind: 'chunk-understanding',
        input: { materialId: 'lec1', n: 0, start: 0, end: 30, transcript: 'hello', frames: [] },
      },
      new AbortController().signal,
    )).rejects.toMatchObject({ name: 'TaskError', code: 'unsupported', retryable: false })
    expect(runPrompt).not.toHaveBeenCalled()
  })

  it('sends ACP image blocks, retries once on bad JSON, and fails cleanly on double bad JSON', async () => {
    const workspace = await makeTempDir()
    const framesDir = await createFramesDir(workspace, 'lec1')
    await writeFile(path.join(framesDir, 'f0.png'), Buffer.from('raw-png'))
    const scalePng = vi.fn(async (bytes: Buffer) => Buffer.concat([Buffer.from('scaled:'), bytes]))

    const requests: LearningPromptRequest[] = []
    let attempt = 0
    const service = new LearningService({
      getWorkspaceRoot: () => workspace,
      scalePng,
      getSettings: () => ({ driverRoles: { codex: { vision: 'vision-opaque/v1' } } }),
      getRunner: () => makeRunner({
        supportsImageInput: true,
        runPrompt: async req => {
          requests.push(req)
          attempt += 1
          if (attempt === 1) {
            return { text: 'not valid json', totalMs: 5, stopReason: 'stop' }
          }
          return {
            text: '```json\n{"keyPoints":[{"text":"定义","anchor":"folio://m/lec1?t=10"}],"onScreenText":["TITLE"],"terms":["向量"]}\n```',
            totalMs: 6,
            stopReason: 'stop',
          }
        },
      }),
    })

    const res = await service.task(
      {
        kind: 'chunk-understanding',
        input: {
          materialId: 'lec1',
          n: 0,
          start: 0,
          end: 60,
          transcript: '讲解向量定义',
          frames: [{ t: 10, file: 'f0.png' }],
        },
      },
      new AbortController().signal,
    )

    expect(scalePng).toHaveBeenCalledTimes(1)
    expect(requests).toHaveLength(2)
    expect(requests[0]?.model).toBe('vision-opaque/v1')
    expect(requests[0]?.disableTools).toBe(true)
    const imageBlock = requests[0]?.content.find(block => block.type === 'image')
    expect(imageBlock).toEqual({
      type: 'image',
      data: Buffer.from('scaled:raw-png').toString('base64'),
      mimeType: 'image/png',
    })
    expect(res.retried).toBe(true)
    expect(res.output).toEqual({
      keyPoints: [{ text: '定义', anchor: 'folio://m/lec1?t=10' }],
      onScreenText: ['TITLE'],
      terms: ['向量'],
    })

    // Double bad JSON fails after exactly 2 calls (1 retry) with invalid_output.
    let badCalls = 0
    const badService = new LearningService({
      getWorkspaceRoot: () => workspace,
      scalePng,
      getRunner: () => makeRunner({
        runPrompt: async () => {
          badCalls += 1
          return { text: '{broken', totalMs: 2, stopReason: 'stop' }
        },
      }),
    })
    await expect(badService.task(
      {
        kind: 'chunk-understanding',
        input: { materialId: 'lec1', n: 0, start: 0, end: 60, transcript: 'x', frames: [] },
      },
      new AbortController().signal,
    )).rejects.toMatchObject({ name: 'TaskError', code: 'invalid_output', retryable: false })
    expect(badCalls).toBe(2)
  })
})

describe('summarize', () => {
  it('validates materialId & time anchors and uses summary role', async () => {
    const seen: LearningPromptRequest[] = []
    let calls = 0
    const service = new LearningService({
      getSettings: () => ({
        driverRoles: { codex: { vision: 'vis-model', summary: 'sum-model' } },
      }),
      getRunner: () => makeRunner({
        runPrompt: async req => {
          seen.push(req)
          calls += 1
          if (calls === 1) {
            return {
              text: JSON.stringify({
                outline: [{ title: 'Bad', start: 0, end: 30, anchor: 'folio://m/wrong-id?t=10' }],
                summary: '错误素材',
              }),
              totalMs: 4,
              stopReason: 'stop',
            }
          }
          return {
            text: JSON.stringify({
              outline: [{ title: 'Intro', start: 0, end: 60, anchor: 'folio://m/lec1?t=5' }],
              summary: '核心见 folio://m/lec1?t=12。',
            }),
            totalMs: 5,
            stopReason: 'stop',
          }
        },
      }),
    })

    const res = await service.task(
      {
        kind: 'summarize',
        input: { materialId: 'lec1', chunks: [{ n: 0, start: 0, end: 60, keyPoints: [] }] },
      },
      new AbortController().signal,
    )
    expect(seen[0]?.model).toBe('sum-model')
    expect(calls).toBe(2)
    expect(res.retried).toBe(true)
    expect((res.output as { summary: string }).summary).toContain('folio://m/lec1?t=12')
  })

  it('never retries auth, permission, quota, cancel, or unknown runner errors', async () => {
    const cases: { error: unknown; code: TaskError['code'] }[] = [
      { error: Object.assign(new Error('Authentication required'), { code: -32000 }), code: 'auth' },
      { error: new Error('HTTP 401 unauthorized'), code: 'auth' },
      { error: new Error('403 Forbidden'), code: 'permission' },
      { error: new Error('429 RESOURCE_EXHAUSTED quota exceeded'), code: 'quota' },
      { error: new DOMException('aborted', 'AbortError'), code: 'cancelled' },
      { error: new Error('socket hang up'), code: 'unknown' },
    ]
    for (const item of cases) {
      const runPrompt = vi.fn(async () => {
        throw item.error
      })
      const service = new LearningService({ getRunner: () => makeRunner({ runPrompt }) })
      await expect(service.task(
        { kind: 'summarize', input: { materialId: 'lec1', chunks: [{ start: 0, end: 10 }] } },
        new AbortController().signal,
      )).rejects.toMatchObject({ name: 'TaskError', code: item.code, retryable: false })
      expect(runPrompt).toHaveBeenCalledTimes(1)
    }
  })
})

describe('subtitle-correction', () => {
  it('batches by 200 lines, 12k chars, and isolates oversized single lines', () => {
    const many = Array.from({ length: SUBTITLE_CORRECTION_MAX_LINES + 5 }, (_, i) => ({
      start: i,
      end: i + 1,
      text: `第${i}行`,
    }))
    const lineBatches = correctionBatches(many)
    expect(lineBatches).toHaveLength(2)
    expect(lineBatches[0]).toHaveLength(SUBTITLE_CORRECTION_MAX_LINES)
    expect(lineBatches[1]).toHaveLength(5)
    expect(lineBatches[1]?.[0]?.n).toBe(0)

    const longText = '字'.repeat(SUBTITLE_CORRECTION_MAX_CHARS + 50)
    const charBatches = correctionBatches([
      { start: 0, end: 1, text: '短' },
      { start: 1, end: 2, text: longText },
      { start: 2, end: 3, text: '尾' },
    ])
    expect(charBatches).toHaveLength(3)
    expect(charBatches[1]?.[0]?.text.length).toBe(SUBTITLE_CORRECTION_MAX_CHARS + 50)
  })

  it('dedups, trims, drops out-of-range/unchanged/empty lines, and never mutates timestamps', () => {
    const input = {
      segments: [
        { n: 0, start: 1.5, end: 3.0, text: '原句零' },
        { n: 1, start: 3.0, end: 5.5, text: '原句一' },
        { n: 2, start: 5.5, end: 7.0, text: '原句二' },
      ],
    }
    const output = applyCorrection(input, {
      segments: [
        { n: 0, text: '  改句零  ' },
        { n: 0, text: '重复行忽略' },
        { n: 1, text: '原句一' },
        { n: 2, text: '   ' },
        { n: 99, text: '越界行' },
      ],
    })
    expect(output).toEqual({ segments: [{ n: 0, text: '改句零' }] })
    expect(input.segments[0]?.start).toBe(1.5)
    expect(input.segments[0]?.end).toBe(3.0)
    expect(input.segments[0]?.text).toBe('原句零')
  })

  it('parses fenced JSON without injecting a default model', async () => {
    expect(parseModelJson('```json\n{"segments":[]}\n```')).toEqual({ segments: [] })
    const seen: LearningPromptRequest[] = []
    const service = new LearningService({
      getRunner: () => makeRunner({
        runPrompt: async req => {
          seen.push(req)
          return { text: '{"segments":[{"n":0,"text":"线代"}]}', totalMs: 3, stopReason: 'stop' }
        },
      }),
    })
    const res = await service.task(
      {
        kind: 'subtitle-correction',
        input: { segments: [{ n: 0, start: 0, end: 2, text: '先代' }] },
      },
      new AbortController().signal,
    )
    expect(seen[0]?.model).toBeUndefined()
    expect(res.output).toEqual({ segments: [{ n: 0, text: '线代' }] })
  })
})

describe('context-pack', () => {
  it('caches by workspace, doc revision, section, preset, model, query; supports refresh & invalidate', async () => {
    let wsId = 'ws-a'
    const loadSnippets = vi.fn(async () => [
      { source: 'lec1.md', text: '特征值与特征向量的几何意义', anchor: 'folio://m/lec1?t=10', terms: ['特征值'] },
      { source: 'lec2.md', text: '梯度下降学习率调节方法', anchor: 'folio://m/lec2?t=20', terms: ['梯度下降'] },
    ])
    const packs = new ContextPackService({
      workspaceId: () => wsId,
      loadSnippets,
      now: () => '2026-12-20T00:00:00.000Z',
    })

    const base = {
      documentPath: 'notes/la.md',
      documentRevision: 'rev1',
      section: '特征值',
      presetId: 'wb-completion',
      query: '特征向量',
    }
    const p1 = await packs.get(base, { model: 'm1' })
    const p1Hit = await packs.get(base, { model: 'm1' })
    expect(loadSnippets).toHaveBeenCalledTimes(1)
    expect(p1Hit).toEqual(p1)
    expect(contextPackOutputSchema.parse(p1).model).toBeUndefined()
    expect(p1.references[0]?.source).toBe('lec1.md')

    // Distinct model / revision / section / workspace miss cache.
    await packs.get(base, { model: 'm2' })
    await packs.get({ ...base, documentRevision: 'rev2' }, { model: 'm1' })
    await packs.get({ ...base, section: '矩阵分解' }, { model: 'm1' })
    wsId = 'ws-b'
    await packs.get(base, { model: 'm1' })
    expect(loadSnippets).toHaveBeenCalledTimes(5)

    // Manual refresh forces reload.
    await packs.refresh(base, { model: 'm1' })
    expect(loadSnippets).toHaveBeenCalledTimes(6)

    // Invalidate by documentPath evicts that doc.
    packs.invalidate('notes/la.md')
    await packs.get(base, { model: 'm1' })
    expect(loadSnippets).toHaveBeenCalledTimes(7)
  })

  it('does not invoke model by default and sets model only when enrich is explicitly requested', async () => {
    const runPrompt = vi.fn(async () => ({
      text: JSON.stringify({ styleSummary: '严谨讲义风', terms: ['特征值'] }),
      totalMs: 4,
      stopReason: 'stop',
    }))
    const service = new LearningService({
      getRunner: () => makeRunner({ runPrompt }),
      loadContextSnippets: async () => [{ source: 'a.md', text: '特征值分解' }],
    })
    const local = await service.task(
      {
        kind: 'context-pack',
        input: { documentPath: 'a.md', documentRevision: '1', section: '特征值' },
      },
      new AbortController().signal,
    )
    expect(runPrompt).not.toHaveBeenCalled()
    expect(local.model).toBeUndefined()
    expect((local.output as { model?: string }).model).toBeUndefined()

    const enriched = await service.task(
      {
        kind: 'context-pack',
        model: 'custom-comp-model',
        input: { documentPath: 'a.md', documentRevision: '1', section: '特征值', enrich: true },
      },
      new AbortController().signal,
    )
    expect(runPrompt).toHaveBeenCalledTimes(1)
    expect(enriched.model).toBe('custom-comp-model')
    expect((enriched.output as { model?: string; styleSummary: string }).model).toBe('custom-comp-model')
    expect((enriched.output as { styleSummary: string }).styleSummary).toBe('严谨讲义风')
  })
})

describe('note task', () => {
  it('returns Markdown draft with anchors and never writes to disk', async () => {
    const workspace = await makeTempDir()
    const service = new LearningService({
      getWorkspaceRoot: () => workspace,
      getRunner: () => makeRunner({
        runPrompt: async () => ({
          text: JSON.stringify({
            title: '线代第一讲',
            markdown: '# 线代第一讲\n\n- 向量空间 [00:10](folio://m/lec1?t=10)',
            suggestedPath: 'notes/lec1.md',
            anchors: ['folio://m/lec1?t=10'],
          }),
          totalMs: 4,
          stopReason: 'stop',
        }),
      }),
    })

    const res = await service.task(
      {
        kind: 'note',
        input: {
          materialId: 'lec1',
          targetPath: 'notes/lec1.md',
          selection: '向量空间定义',
          anchors: ['folio://m/lec1?t=10'],
        },
      },
      new AbortController().signal,
    )
    const draft = noteTaskOutputSchema.parse(res.output)
    expect(draft.title).toBe('线代第一讲')
    expect(draft.anchors).toEqual(['folio://m/lec1?t=10'])
    expect(await readdir(workspace)).toEqual([])
  })
})
