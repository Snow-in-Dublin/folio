import {
  DEFAULT_COMPLETE_REASONING_EFFORT,
  contextPackInputSchema,
  subtitleCorrectionInputSchema,
} from '@folio/protocol'
import type {
  ModelRole,
  PresetInfo,
  PresetKind,
  PresetOverride,
  PresetsGetResult,
  TaskKind,
} from '@folio/protocol'
import {
  DEFAULT_COMPLETION_PRESET_ID,
  DEFAULT_NOTE_PRESET_ID,
  DEFAULT_PREPROCESS_PRESET_ID,
  listBuiltinPresets,
  resolveBuiltinPreset,
  tryParsePreset,
} from '@folio/shared'
import type { Settings } from '@folio/shared'
import { ContextPackService } from './context-pack.ts'
import type { ContextPackEnrichRequest, ContextPackSnippet } from './context-pack.ts'
import { readChunkFrames } from './frames.ts'
import type { FrameScaler } from './frames.ts'
import { resolveRoleModel } from '../settings/roles.ts'
import {
  SUBTITLE_CORRECTION_SYSTEM,
  buildChunkUnderstandingPrompt,
  buildContextPackEnrichPrompt,
  buildNotePrompt,
  buildSubtitleCorrectionPrompt,
  buildSummarizePrompt,
  chunkTimeRange,
  classifyTaskError,
  contextPackEnrichOutputSchema,
  correctionMaxTokens,
  parseChunkTaskInput,
  parseNoteTaskInput,
  parseSummarizeTaskInput,
  runJsonTaskWithRetry,
  validateChunkUnderstandingOutput,
  validateNoteOutput,
  validateSubtitleCorrectionOutput,
  validateSummarizeOutput,
} from './tasks.ts'
import type {
  LearningCompleteParams,
  LearningCompleteResult,
  LearningPort,
  LearningPromptRequest,
  LearningSessionRunner,
  LearningTaskParams,
  LearningTaskResult,
  LearningVerificationResult,
  TaskAvailabilityEntry,
} from './types.ts'
import { TaskError } from './types.ts'

const ALL_TASK_KINDS: readonly TaskKind[] = [
  'chunk-understanding',
  'summarize',
  'context-pack',
  'note',
  'subtitle-correction',
]

export interface LearningServiceOptions {
  /** Lazy getter so driver switches take effect immediately without recreating LearningService. */
  readonly getRunner: () => LearningSessionRunner
  readonly getSettings?: () => Settings | undefined
  readonly getPresetOverrides?: () => readonly PresetOverride[]
  readonly getWorkspaceRoot?: () => string | undefined
  readonly getWorkspaceId?: () => string
  readonly contextPacks?: ContextPackService
  readonly loadContextSnippets?: (input: { documentPath: string; documentRevision: string; section?: string; query?: string; presetId?: string; budgetChars?: number }) => Promise<readonly ContextPackSnippet[]>
  readonly scalePng?: FrameScaler
  readonly log?: (message: string) => void
}

function linkAbortSignal(parent: AbortSignal, controller: AbortController): () => void {
  if (parent.aborted) {
    controller.abort(parent.reason)
    return () => undefined
  }
  const onAbort = (): void => {
    controller.abort(parent.reason)
  }
  parent.addEventListener('abort', onAbort, { once: true })
  return () => parent.removeEventListener('abort', onAbort)
}

function buildCompletionUserText(params: LearningCompleteParams): string {
  const candidates = (params.candidates ?? [])
    .map(c => (c.source === undefined ? c.text : `# ${c.source}\n${c.text}`))
    .join('\n\n')
  const context = [params.pack, candidates].filter(part => part !== undefined && part !== '').join('\n\n')
  const contextBlock = context === '' ? '' : `<context>\n${context}\n</context>\n`
  return `${contextBlock}<before>${params.prefix}</before><cursor/><after>${params.suffix ?? ''}</after>`
}

function createStopFilter(stops: readonly string[] | undefined): {
  push(chunk: string): { emit: string; hitStop: boolean }
  flush(): string
} {
  const activeStops = (stops ?? []).filter(word => word !== '')
  if (activeStops.length === 0) {
    return {
      push: chunk => ({ emit: chunk, hitStop: false }),
      flush: () => '',
    }
  }
  const maxStopLen = activeStops.reduce((max, word) => Math.max(max, word.length), 0)
  let pending = ''
  let stopped = false
  return {
    push(chunk) {
      if (stopped) return { emit: '', hitStop: true }
      pending += chunk
      let earliest = -1
      for (const word of activeStops) {
        const idx = pending.indexOf(word)
        if (idx !== -1 && (earliest === -1 || idx < earliest)) earliest = idx
      }
      if (earliest !== -1) {
        const emit = pending.slice(0, earliest)
        pending = ''
        stopped = true
        return { emit, hitStop: true }
      }
      const hold = Math.min(pending.length, Math.max(0, maxStopLen - 1))
      const safeEnd = pending.length - hold
      const emit = pending.slice(0, safeEnd)
      pending = pending.slice(safeEnd)
      return { emit, hitStop: false }
    },
    flush() {
      if (stopped) return ''
      const emit = pending
      pending = ''
      return emit
    },
  }
}

interface QueuedTask {
  readonly run: () => Promise<void>
}

export class LearningService implements LearningPort {
  readonly #getRunner: () => LearningSessionRunner
  readonly #getSettings: () => Settings | undefined
  readonly #getPresetOverrides: () => readonly PresetOverride[]
  readonly #getWorkspaceRoot: () => string | undefined
  readonly #contextPacks: ContextPackService
  readonly #scalePng: FrameScaler | undefined
  readonly #log: ((message: string) => void) | undefined

  #activeComplete: AbortController | undefined
  #taskTail: Promise<void> = Promise.resolve()

  constructor(options: LearningServiceOptions) {
    this.#getRunner = options.getRunner
    this.#getSettings = options.getSettings ?? (() => undefined)
    this.#getPresetOverrides = options.getPresetOverrides ?? (() => [])
    this.#getWorkspaceRoot = options.getWorkspaceRoot ?? (() => undefined)
    this.#scalePng = options.scalePng
    this.#log = options.log
    this.#contextPacks = options.contextPacks ?? new ContextPackService({
      workspaceId: options.getWorkspaceId ?? (() => this.#getWorkspaceRoot() ?? 'default'),
      loadSnippets: options.loadContextSnippets,
    })
  }

  get driverId(): string {
    return this.#getRunner().driverId
  }

  get supportsImageInput(): boolean {
    return this.#getRunner().supportsImageInput
  }

  get singleTurnNoToolsVerified(): boolean {
    return this.#getRunner().singleTurnNoToolsVerified
  }

  get singleTurnNoToolsReason(): string | undefined {
    const runner = this.#getRunner() as LearningSessionRunner & { singleTurnNoToolsReason?: string }
    if (runner.singleTurnNoToolsVerified) return undefined
    return runner.singleTurnNoToolsReason ?? `驱动 "${runner.driverId}" 尚未通过单次无工具隔离验证`
  }

  get contextPacks(): ContextPackService {
    return this.#contextPacks
  }

  taskAvailability(): Readonly<Record<TaskKind, TaskAvailabilityEntry>> {
    const runner = this.#getRunner()
    const verified = runner.singleTurnNoToolsVerified
    const unverifiedReason = this.singleTurnNoToolsReason ?? `驱动 "${runner.driverId}" 尚未通过单次无工具隔离验证`
    const hasImage = runner.supportsImageInput
    return {
      'context-pack': { available: true },
      'chunk-understanding': !verified
        ? { available: false, reason: unverifiedReason }
        : !hasImage
          ? { available: false, reason: `驱动 "${runner.driverId}" 未声明图片输入能力` }
          : { available: true },
      summarize: verified ? { available: true } : { available: false, reason: unverifiedReason },
      note: verified ? { available: true } : { available: false, reason: unverifiedReason },
      'subtitle-correction': verified ? { available: true } : { available: false, reason: unverifiedReason },
    }
  }

  availableTaskKinds(): readonly TaskKind[] {
    const map = this.taskAvailability()
    return ALL_TASK_KINDS.filter(kind => map[kind].available)
  }

  async verifySingleTurnNoTools(signal?: AbortSignal): Promise<LearningVerificationResult> {
    const runner = this.#getRunner() as LearningSessionRunner & {
      verifySingleTurnNoTools?(s?: AbortSignal): Promise<LearningVerificationResult>
    }
    if (runner.verifySingleTurnNoTools !== undefined) {
      return runner.verifySingleTurnNoTools(signal)
    }
    return {
      driverId: runner.driverId,
      verified: runner.singleTurnNoToolsVerified,
      reason: runner.singleTurnNoToolsVerified ? '当前 runner 已确认支持无工具单次执行' : (this.singleTurnNoToolsReason ?? '尚未实现运行时无工具校验'),
    }
  }

  listPresets(kind?: PresetKind, overrides?: readonly PresetOverride[]): PresetInfo[] {
    const builtins = listBuiltinPresets(kind)
    const activeOverrides = overrides ?? this.#getPresetOverrides()
    if (activeOverrides.length === 0) return builtins
    const seen = new Set<string>()
    const resolvedBuiltins = builtins.map(entry => {
      seen.add(`${entry.kind}/${entry.id}`)
      const resolved = resolveBuiltinPreset(entry.kind, entry.id, activeOverrides)
      if (resolved === undefined || !resolved.overridden) return entry
      return {
        ...entry,
        name: resolved.name,
        description: resolved.description,
        overridden: true,
      }
    })
    const customs: PresetInfo[] = []
    for (const override of activeOverrides) {
      if (kind !== undefined && override.kind !== kind) continue
      const key = `${override.kind}/${override.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const parsed = tryParsePreset(override.content, { kind: override.kind, name: override.id })
      if (parsed === undefined || parsed.frontmatter.kind !== override.kind) continue
      customs.push({
        id: override.id,
        kind: override.kind,
        name: parsed.frontmatter.name,
        description: '自定义工作区或插件预设',
      })
    }
    return [...resolvedBuiltins, ...customs]
  }

  getPreset(
    kind: PresetKind,
    id: string,
    overrides?: readonly PresetOverride[],
  ): PresetsGetResult | undefined {
    const activeOverrides = overrides ?? this.#getPresetOverrides()
    const resolved = resolveBuiltinPreset(kind, id, activeOverrides)
    if (resolved !== undefined) {
      return {
        preset: {
          id: resolved.id,
          kind: resolved.kind,
          name: resolved.name,
          description: resolved.description,
          content: resolved.content,
          ...(resolved.overridden ? { builtinContent: resolved.builtinContent } : {}),
        },
      }
    }
    const custom = activeOverrides.find(entry => entry.kind === kind && entry.id === id)
    if (custom === undefined) return undefined
    const parsed = tryParsePreset(custom.content, { kind, name: id })
    if (parsed === undefined || parsed.frontmatter.kind !== kind) return undefined
    return {
      preset: {
        id,
        kind,
        name: parsed.frontmatter.name,
        description: '自定义工作区或插件预设',
        content: custom.content,
      },
    }
  }

  resolveRoleModel(
    role: ModelRole,
    options?: { explicit?: string; presetModel?: string },
  ): string | undefined {
    return resolveRoleModel({
      driverId: this.driverId,
      role,
      explicit: options?.explicit,
      presetModel: options?.presetModel,
      settings: this.#getSettings(),
    })
  }

  async complete(
    params: LearningCompleteParams,
    signal: AbortSignal,
    delta: (index: number, text: string) => void,
  ): Promise<LearningCompleteResult> {
    const runner = this.#getRunner()
    if (!runner.singleTurnNoToolsVerified) {
      throw new TaskError(
        'unsupported',
        `driver "${runner.driverId}" has not verified single-turn tool-free completion`,
        { retryable: false },
      )
    }

    // Latest-wins: abort any earlier in-flight completion immediately.
    this.#activeComplete?.abort(new TaskError('cancelled', 'superseded by newer completion request', { retryable: false }))
    const controller = new AbortController()
    this.#activeComplete = controller
    const unlink = linkAbortSignal(signal, controller)

    const overrides = params.presetOverrides ?? this.#getPresetOverrides()
    const presetId = params.presetId ?? DEFAULT_COMPLETION_PRESET_ID
    const preset = resolveBuiltinPreset('completion', presetId, overrides)
    if (preset === undefined) {
      unlink()
      if (this.#activeComplete === controller) this.#activeComplete = undefined
      throw new TaskError('invalid_params', `unknown completion preset: ${presetId}`, { retryable: false })
    }

    const started = performance.now()
    const model = resolveRoleModel({
      driverId: runner.driverId,
      role: 'completion',
      explicit: params.model,
      presetModel: preset.model,
      settings: this.#getSettings(),
    })
    const reasoningEffort = params.reasoningEffort ?? DEFAULT_COMPLETE_REASONING_EFFORT
    const stopFilter = createStopFilter(params.stop)
    let firstTokenMs: number | undefined
    let emittedText = ''
    let nextIndex = 0
    let hitStop = false
    let sawDelta = false

    const emit = (chunk: string): void => {
      if (chunk === '' || controller.signal.aborted) return
      firstTokenMs ??= Math.round(performance.now() - started)
      emittedText += chunk
      delta(nextIndex++, chunk)
    }

    const request: LearningPromptRequest = {
      purpose: 'completion',
      systemPrompt: preset.systemPrompt,
      content: [{ type: 'text', text: buildCompletionUserText(params) }],
      maxTokens: params.maxTokens ?? preset.maxTokens ?? 128,
      disableTools: true,
      ...(params.stop === undefined ? {} : { stop: params.stop }),
      ...(model === undefined ? {} : { model }),
      ...(reasoningEffort === 'auto' ? {} : { reasoningEffort }),
      onDelta: (_index, text) => {
        if (controller.signal.aborted || hitStop || text === '') return
        sawDelta = true
        const filtered = stopFilter.push(text)
        if (filtered.emit !== '') emit(filtered.emit)
        if (filtered.hitStop) hitStop = true
      },
    }

    try {
      if (controller.signal.aborted) {
        throw new TaskError('cancelled', 'completion cancelled', { retryable: false })
      }
      const response = await runner.runPrompt(request, controller.signal)
      if (controller.signal.aborted || response.stopReason === 'cancelled') {
        throw new TaskError('cancelled', 'completion cancelled', { retryable: false })
      }
      if (response.stopReason === 'error') {
        throw new TaskError('unknown', 'agent reported turn error', { retryable: false })
      }
      if (!hitStop && !sawDelta && response.text !== '') {
        const filtered = stopFilter.push(response.text)
        if (filtered.emit !== '') emit(filtered.emit)
        if (filtered.hitStop) hitStop = true
      }
      if (!hitStop) {
        const tail = stopFilter.flush()
        if (tail !== '') emit(tail)
      }
      const stopReason: LearningCompleteResult['stopReason'] = hitStop || response.stopReason === 'stop'
        ? 'stop'
        : (response.stopReason === 'max_tokens' || response.stopReason === 'max-tokens' ? 'max_tokens' : 'stop')
      const resolvedFirstToken = firstTokenMs ?? response.firstTokenMs
      return {
        text: emittedText,
        stopReason,
        ...(resolvedFirstToken === undefined ? {} : { firstTokenMs: resolvedFirstToken }),
        totalMs: response.totalMs ?? Math.round(performance.now() - started),
      }
    } catch (error) {
      if (controller.signal.aborted) {
        throw new TaskError('cancelled', 'completion cancelled', { retryable: false, cause: error })
      }
      throw classifyTaskError(error, controller.signal)
    } finally {
      unlink()
      if (this.#activeComplete === controller) {
        this.#activeComplete = undefined
      }
    }
  }

  task(params: LearningTaskParams, signal: AbortSignal): Promise<LearningTaskResult> {
    if (signal.aborted) {
      return Promise.reject(new TaskError('cancelled', 'task cancelled', { retryable: false }))
    }

    return new Promise<LearningTaskResult>((resolve, reject) => {
      let settled = false
      const settle = (fn: () => void): void => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        fn()
      }
      const onAbort = (): void => {
        // Rejects immediately while queued; while running, #runTask also receives `signal`.
        settle(() => reject(new TaskError('cancelled', 'task cancelled', { retryable: false })))
      }
      signal.addEventListener('abort', onAbort, { once: true })

      const item: QueuedTask = {
        run: async () => {
          if (settled || signal.aborted) {
            settle(() => reject(new TaskError('cancelled', 'task cancelled', { retryable: false })))
            return
          }
          try {
            const result = await this.#runTask(params, signal)
            if (signal.aborted) {
              settle(() => reject(new TaskError('cancelled', 'task cancelled', { retryable: false })))
              return
            }
            settle(() => resolve(result))
          } catch (error) {
            settle(() => reject(classifyTaskError(error, signal)))
          }
        },
      }

      // FIFO serial queue (concurrency = 1). Completions never wait on this chain.
      this.#taskTail = this.#taskTail.then(item.run, item.run)
    })
  }

  async #runTask(params: LearningTaskParams, signal: AbortSignal): Promise<LearningTaskResult> {
    const runner = this.#getRunner()
    const overrides = params.presetOverrides ?? this.#getPresetOverrides()
    const settings = this.#getSettings()

    switch (params.kind) {
      case 'context-pack': {
        const parsedInput = contextPackInputSchema.safeParse(params.input)
        if (!parsedInput.success) {
          const issue = parsedInput.error.issues[0]
          throw new TaskError(
            'invalid_params',
            `invalid context-pack input: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'schema mismatch'}`,
            { retryable: false },
          )
        }
        const presetId = params.presetId ?? parsedInput.data.presetId ?? DEFAULT_COMPLETION_PRESET_ID
        const preset = resolveBuiltinPreset('completion', presetId, overrides)
        if (preset === undefined) {
          throw new TaskError('invalid_params', `unknown completion preset: ${presetId}`, { retryable: false })
        }
        const useModel = params.input['enrich'] === true || params.input['useModel'] === true
        const forceRefresh = params.input['refresh'] === true
        const model = useModel
          ? resolveRoleModel({
              driverId: runner.driverId,
              role: 'completion',
              explicit: params.model,
              presetModel: preset.model,
              settings,
            })
          : undefined
        if (useModel && !runner.singleTurnNoToolsVerified) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" has not verified single-turn tool-free execution for context-pack enrichment`,
            { retryable: false },
          )
        }
        let retried = false
        const packInput = { ...parsedInput.data, presetId }
        const enrich = useModel
          ? async (request: ContextPackEnrichRequest) => {
              params.onProgress?.({ stage: 'enrich', progress: 0.5, message: '正在提炼上下文概要' })
              const enriched = await runJsonTaskWithRetry({
                runner,
                systemPrompt: preset.systemPrompt,
                model,
                reasoningEffort: params.reasoningEffort,
                maxTokens: 1_024,
                signal: request.signal,
                buildContent: correction => buildContextPackEnrichPrompt({
                  documentPath: request.input.documentPath,
                  section: request.input.section,
                  references: request.basePack.references,
                  budgetChars: request.budgetChars,
                  correction,
                }),
                validate: data => contextPackEnrichOutputSchema.parse(data),
                log: this.#log,
              })
              retried = enriched.retried
              return {
                styleSummary: enriched.output.styleSummary,
                terms: enriched.output.terms,
                model: model ?? runner.driverId,
              }
            }
          : undefined

        const options = {
          presetBudget: preset.packBudget,
          model: useModel ? (model ?? runner.driverId) : undefined,
          signal,
          ...(enrich === undefined ? {} : { enrich }),
        }
        const output = forceRefresh
          ? await this.#contextPacks.refresh(packInput, options)
          : await this.#contextPacks.get(packInput, options)
        return {
          output,
          ...(useModel ? { model: model ?? runner.driverId, retried } : {}),
        }
      }

      case 'chunk-understanding': {
        if (!runner.supportsImageInput) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" does not support image input; refusing chunk-understanding rather than falling back to subtitle-only`,
            { retryable: false },
          )
        }
        if (!runner.singleTurnNoToolsVerified) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" has not verified single-turn tool-free execution for chunk-understanding`,
            { retryable: false },
          )
        }
        const input = parseChunkTaskInput(params.input)
        const presetId = params.presetId ?? DEFAULT_PREPROCESS_PRESET_ID
        const preset = resolveBuiltinPreset('preprocess', presetId, overrides)
        if (preset === undefined) {
          throw new TaskError('invalid_params', `unknown preprocess preset: ${presetId}`, { retryable: false })
        }
        const model = resolveRoleModel({
          driverId: runner.driverId,
          role: 'vision',
          explicit: params.model,
          presetModel: preset.model,
          settings,
        })
        const workspaceRoot = this.#getWorkspaceRoot()
        if (input.frames.length > 0 && workspaceRoot === undefined) {
          throw new TaskError(
            'invalid_params',
            'workspace root is required to read chunk-understanding frames',
            { retryable: false },
          )
        }
        params.onProgress?.({ stage: 'frames', progress: 0.2, message: '正在读取并校验关键帧' })
        const frames = input.frames.length === 0
          ? []
          : await readChunkFrames({
              workspaceRoot: workspaceRoot!,
              materialId: input.materialId,
              frames: input.frames,
              scalePng: this.#scalePng,
              signal,
            })
        params.onProgress?.({ stage: 'understanding', progress: 0.6, message: '正在分析视频分段' })
        const result = await runJsonTaskWithRetry({
          runner,
          systemPrompt: preset.systemPrompt,
          model,
          reasoningEffort: params.reasoningEffort,
          maxTokens: 16_384,
          signal,
          buildContent: correction => buildChunkUnderstandingPrompt({
            materialId: input.materialId,
            n: input.n,
            start: input.start,
            end: input.end,
            transcript: input.transcript,
            frames,
            correction,
          }),
          validate: data => validateChunkUnderstandingOutput(data, input.materialId, {
            start: input.start,
            end: input.end,
          }),
          log: this.#log,
        })
        return {
          output: result.output,
          ...(model === undefined ? {} : { model }),
          retried: result.retried,
        }
      }

      case 'summarize': {
        if (!runner.singleTurnNoToolsVerified) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" has not verified single-turn tool-free execution for summarize`,
            { retryable: false },
          )
        }
        const input = parseSummarizeTaskInput(params.input)
        const presetId = params.presetId ?? DEFAULT_PREPROCESS_PRESET_ID
        const preset = resolveBuiltinPreset('preprocess', presetId, overrides)
        if (preset === undefined) {
          throw new TaskError('invalid_params', `unknown preprocess preset: ${presetId}`, { retryable: false })
        }
        // `wb-preprocess` defaults to `vision` for chunk-understanding; summarize uses the `summary` role unless overridden.
        const model = resolveRoleModel({
          driverId: runner.driverId,
          role: 'summary',
          explicit: params.model,
          presetModel: preset.overridden ? preset.model : undefined,
          settings,
        })
        const range = chunkTimeRange(input.chunks)
        params.onProgress?.({ stage: 'summary', progress: 0.5, message: '正在生成全片大纲与总结' })
        const result = await runJsonTaskWithRetry({
          runner,
          systemPrompt: preset.systemPrompt,
          model,
          reasoningEffort: params.reasoningEffort,
          maxTokens: 16_384,
          signal,
          buildContent: correction => buildSummarizePrompt({
            materialId: input.materialId,
            chunks: input.chunks,
            range,
            correction,
          }),
          validate: data => validateSummarizeOutput(data, input.materialId, range),
          log: this.#log,
        })
        return {
          output: result.output,
          ...(model === undefined ? {} : { model }),
          retried: result.retried,
        }
      }

      case 'subtitle-correction': {
        if (!runner.singleTurnNoToolsVerified) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" has not verified single-turn tool-free execution for subtitle-correction`,
            { retryable: false },
          )
        }
        const checked = subtitleCorrectionInputSchema.safeParse(params.input)
        if (!checked.success) {
          const issue = checked.error.issues[0]
          throw new TaskError(
            'invalid_params',
            `invalid subtitle-correction input: ${issue?.path.join('.') || '(root)'}: ${issue?.message ?? 'schema mismatch'}`,
            { retryable: false },
          )
        }
        const input = checked.data
        const preset = params.presetId === undefined
          ? undefined
          : resolveBuiltinPreset('preprocess', params.presetId, overrides)
        if (params.presetId !== undefined && preset === undefined) {
          throw new TaskError('invalid_params', `unknown preprocess preset: ${params.presetId}`, { retryable: false })
        }
        const model = resolveRoleModel({
          driverId: runner.driverId,
          role: 'summary',
          explicit: params.model,
          presetModel: preset?.overridden ? preset.model : undefined,
          settings,
        })
        params.onProgress?.({ stage: 'subtitle-correction', progress: 0.5, message: '正在校对字幕' })
        const result = await runJsonTaskWithRetry({
          runner,
          systemPrompt: SUBTITLE_CORRECTION_SYSTEM,
          model,
          reasoningEffort: params.reasoningEffort,
          maxTokens: correctionMaxTokens(input.segments.length),
          signal,
          buildContent: correction => buildSubtitleCorrectionPrompt(input, correction),
          validate: data => validateSubtitleCorrectionOutput(data, input),
          log: this.#log,
        })
        return {
          output: result.output,
          ...(model === undefined ? {} : { model }),
          retried: result.retried,
        }
      }

      case 'note': {
        if (!runner.singleTurnNoToolsVerified) {
          throw new TaskError(
            'unsupported',
            `driver "${runner.driverId}" has not verified single-turn tool-free execution for note`,
            { retryable: false },
          )
        }
        const input = parseNoteTaskInput(params.input)
        const presetId = params.presetId ?? DEFAULT_NOTE_PRESET_ID
        const preset = resolveBuiltinPreset('note', presetId, overrides)
        if (preset === undefined) {
          throw new TaskError('invalid_params', `unknown note preset: ${presetId}`, { retryable: false })
        }
        const model = resolveRoleModel({
          driverId: runner.driverId,
          role: 'summary',
          explicit: params.model,
          presetModel: preset.model,
          settings,
        })
        params.onProgress?.({ stage: 'note', progress: 0.5, message: '正在生成笔记草稿' })
        const result = await runJsonTaskWithRetry({
          runner,
          systemPrompt: preset.systemPrompt,
          model,
          reasoningEffort: params.reasoningEffort,
          maxTokens: 16_384,
          signal,
          buildContent: correction => buildNotePrompt(input, correction),
          validate: data => validateNoteOutput(data, input),
          log: this.#log,
        })
        // Never writes to disk: callers present the draft for user review/approval.
        return {
          output: result.output,
          ...(model === undefined ? {} : { model }),
          retried: result.retried,
        }
      }
    }
  }
}
