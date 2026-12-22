import { describe, expect, it } from 'vitest'
import {
  CANCEL_REQUEST_METHOD,
  DEFAULT_COMPLETE_REASONING_EFFORT,
  FOLIO_METHODS,
  FOLIO_METHOD_NAMES,
  FOLIO_NOTIFICATIONS,
  FOLIO_NOTIFICATION_NAMES,
  completeDeltaSchema,
  completeParamsSchema,
  isStreamingMethod,
  messageAbandonedSchema,
  modelsListResultSchema,
  ocrResultSchema,
  presetsGetResultSchema,
  presetsListParamsSchema,
  rolesSetParamsSchema,
  SUBTITLE_CORRECTION_MAX_LINES,
  subtitleCorrectionInputSchema,
  subtitleCorrectionOutputSchema,
  taskParamsSchema,
  taskProgressSchema,
  transcribeResultSchema,
  wbMethodSchemas,
} from '../src/index.ts'

describe('method names', () => {
  it('every _folio method and notification has the leading underscore the SDK does not add', () => {
    for (const name of [...FOLIO_METHOD_NAMES, ...FOLIO_NOTIFICATION_NAMES]) expect(name).toMatch(/^_folio\/[a-z]+(\/[a-z]+)*$/)
    expect(CANCEL_REQUEST_METHOD).toBe('$/cancel_request')
  })

  it('covers every _folio extension method and notification', () => {
    expect([...FOLIO_METHOD_NAMES].sort()).toEqual(
      [
        '_folio/complete',
        '_folio/task',
        '_folio/transcribe',
        '_folio/ocr',
        '_folio/presets/list',
        '_folio/presets/get',
        '_folio/models/list',
        '_folio/roles/set',
      ].sort(),
    )
    expect(FOLIO_NOTIFICATIONS.messageAbandoned).toBe('_folio/message/abandoned')
    expect(FOLIO_NOTIFICATIONS.completeDelta).toBe('_folio/complete/delta')
    expect(FOLIO_NOTIFICATIONS.taskProgress).toBe('_folio/task/progress')
  })

  it('has a params and result schema for each method', () => {
    for (const name of FOLIO_METHOD_NAMES) {
      expect(wbMethodSchemas[name].params).toBeDefined()
      expect(wbMethodSchemas[name].result).toBeDefined()
    }
  })

  it('knows which methods stream', () => {
    expect(FOLIO_METHOD_NAMES.filter(isStreamingMethod).sort()).toEqual([FOLIO_METHODS.complete, FOLIO_METHODS.task, FOLIO_METHODS.transcribe].sort())
  })
})

describe('_folio/complete', () => {
  it('requires prefix and a client-supplied requestId', () => {
    expect(completeParamsSchema.safeParse({ prefix: 'a' }).success).toBe(false)
    expect(completeParamsSchema.safeParse({ requestId: 'r1' }).success).toBe(false)
    const ok = completeParamsSchema.parse({
      requestId: 'r1',
      prefix: 'The derivative of',
      suffix: ' is x.',
      candidates: [{ text: 'snippet', source: 'a.md' }],
      maxTokens: 96,
      reasoningEffort: 'off',
      stop: ['\n\n'],
    })
    expect(ok.maxTokens).toBe(96)
  })

  it('takes the reasoning effort per call and defaults completion to off', () => {
    expect(DEFAULT_COMPLETE_REASONING_EFFORT).toBe('off')
    expect(completeParamsSchema.parse({ requestId: 'r', prefix: '' }).reasoningEffort).toBeUndefined()
    expect(completeParamsSchema.safeParse({ requestId: 'r', prefix: '', reasoningEffort: 'turbo' }).success).toBe(false)
    expect(completeParamsSchema.parse({ requestId: 'r', prefix: '', reasoningEffort: 'auto' }).reasoningEffort).toBe('auto')
    expect(taskParamsSchema.parse({ requestId: 'r', kind: 'summarize', input: {}, reasoningEffort: 'high' }).reasoningEffort).toBe('high')
    expect(taskParamsSchema.parse({ requestId: 'r', kind: 'summarize', input: {}, reasoningEffort: 'auto' }).reasoningEffort).toBe('auto')
  })

  it('rejects an empty requestId and a non-positive maxTokens', () => {
    expect(completeParamsSchema.safeParse({ requestId: '', prefix: '' }).success).toBe(false)
    expect(completeParamsSchema.safeParse({ requestId: 'r', prefix: '', maxTokens: 0 }).success).toBe(false)
  })

  it('delta notification correlates by requestId', () => {
    expect(completeDeltaSchema.parse({ requestId: 'r1', index: 0, text: 'x' })).toEqual({ requestId: 'r1', index: 0, text: 'x' })
    expect(completeDeltaSchema.safeParse({ index: 0, text: 'x' }).success).toBe(false)
    expect(completeDeltaSchema.safeParse({ requestId: 'r1', index: -1, text: 'x' }).success).toBe(false)
  })
})

describe('_folio/task', () => {
  it('accepts the known kinds and rejects unknown ones', () => {
    for (const kind of ['chunk-understanding', 'summarize', 'context-pack', 'note', 'subtitle-correction']) {
      expect(taskParamsSchema.safeParse({ requestId: 'r', kind, input: {} }).success).toBe(true)
    }
    expect(taskParamsSchema.safeParse({ requestId: 'r', kind: 'quiz', input: {} }).success).toBe(false)
  })

  it('progress is 0..1 and carries the requestId', () => {
    expect(taskProgressSchema.parse({ requestId: 'r', progress: 0.5, stage: 'chunks' }).progress).toBe(0.5)
    expect(taskProgressSchema.safeParse({ requestId: 'r', progress: 1.5 }).success).toBe(false)
  })
})

describe('_folio/task subtitle-correction', () => {
  const line = (n: number, text: string) => ({ n, start: n, end: n + 1, text })

  it('accepts a batch of numbered lines and rejects more than 200 of them', () => {
    expect(subtitleCorrectionInputSchema.parse({ segments: [line(0, '秩的定义')] }).segments[0]?.n).toBe(0)
    const many = Array.from({ length: 200 }, (_, n) => line(n, 'x'))
    expect(subtitleCorrectionInputSchema.safeParse({ segments: many }).success).toBe(true)
    expect(subtitleCorrectionInputSchema.safeParse({ segments: [...many, line(200, 'y')] }).success).toBe(false)
    expect(subtitleCorrectionInputSchema.safeParse({ segments: [] }).success).toBe(false)
    expect(SUBTITLE_CORRECTION_MAX_LINES).toBe(200)
  })

  it('rejects a line without a number, a negative number, or a negative start', () => {
    expect(subtitleCorrectionInputSchema.safeParse({ segments: [{ start: 0, end: 1, text: 'x' }] }).success).toBe(false)
    expect(subtitleCorrectionInputSchema.safeParse({ segments: [{ n: -1, start: 0, end: 1, text: 'x' }] }).success).toBe(false)
    expect(subtitleCorrectionInputSchema.safeParse({ segments: [{ n: 0, start: -1, end: 1, text: 'x' }] }).success).toBe(false)
  })

  it('output carries only changed lines, and an empty list is legal', () => {
    expect(subtitleCorrectionOutputSchema.parse({ segments: [] }).segments).toEqual([])
    expect(subtitleCorrectionOutputSchema.parse({ segments: [{ n: 3, text: '改好的句子。' }] }).segments[0]).toEqual({ n: 3, text: '改好的句子。' })
    expect(subtitleCorrectionOutputSchema.safeParse({ segments: [{ n: 0, text: '' }] }).success).toBe(false)
    expect(subtitleCorrectionOutputSchema.safeParse({ segments: [{ n: 0 }] }).success).toBe(false)
  })

  it('a correction task carries the numbered segments under input', () => {
    const params = taskParamsSchema.parse({
      requestId: 'r',
      kind: 'subtitle-correction',
      input: { segments: [line(0, 'a'), line(1, 'b')] },
      model: 'provider/demo-model',
      reasoningEffort: 'low',
    })
    expect(params.kind).toBe('subtitle-correction')
    expect(params.model).toBe('provider/demo-model')
  })
})

describe('other methods', () => {
  it('transcribe segments', () => {
    expect(transcribeResultSchema.parse({ segments: [{ start: 0, end: 1.5, text: 'hi' }] }).segments).toHaveLength(1)
    expect(transcribeResultSchema.safeParse({ segments: [{ start: -1, end: 1, text: 'x' }] }).success).toBe(false)
  })

  it('ocr blocks carry a bbox', () => {
    const r = ocrResultSchema.parse({ blocks: [{ text: 'a', bbox: { x: 1, y: 2, width: 3, height: 4 } }] })
    expect(r.blocks[0]?.bbox.width).toBe(3)
    expect(ocrResultSchema.safeParse({ blocks: [{ text: 'a' }] }).success).toBe(false)
  })

  it('presets and models', () => {
    expect(presetsListParamsSchema.parse({}).kind).toBeUndefined()
    expect(presetsListParamsSchema.safeParse({ kind: 'bogus' }).success).toBe(false)
    expect(
      presetsGetResultSchema.parse({ preset: { id: 'x', kind: 'completion', name: 'X', content: '---\nkind: completion\n---' } }).preset.id,
    ).toBe('x')
    const models = modelsListResultSchema.parse({
      models: [{ id: 'm', name: 'M', capabilities: { image: true } }],
      roles: { agent: 'm' },
    })
    expect(models.roles?.agent).toBe('m')
  })

  it('roles/set accepts partial role maps and rejects unknown roles', () => {
    expect(rolesSetParamsSchema.parse({ roles: { agent: 'a', completion: 'b' } }).roles.completion).toBe('b')
    expect(rolesSetParamsSchema.safeParse({ roles: { dancer: 'a' } }).success).toBe(false)
  })

  it('message/abandoned names the session and message', () => {
    expect(messageAbandonedSchema.parse({ sessionId: 's', messageId: 'm' })).toEqual({ sessionId: 's', messageId: 'm' })
    expect(messageAbandonedSchema.safeParse({ sessionId: 's' }).success).toBe(false)
  })
})
