import path from 'node:path'
import {
  MAX_STYLE_SAMPLES,
} from '@folio/protocol'
import type {
  NoteContextMode,
  NoteDepth,
  NoteEvidence,
  NoteGenerateOptions,
  NoteManifestSourceEntry,
  NoteOrganizeMode,
  NoteOutputMode,
  NotePlanRequest,
  NotePlanResult,
  NoteSelectionSpan,
  NoteSourceInput,
  NoteSourceRole,
  NoteTemplateKind,
} from '@folio/protocol'
import {
  DEFAULT_NOTE_PRESET_ID,
  formatAnchor,
  frameFile,
  sha256Hex,
  textHash,
} from '@folio/shared'
import type { ChunkResult, FramesIndex, MaterialManifest, Outline, Transcript } from '@folio/shared'
import { isFolioInternalPath } from '../workspace/guard.ts'
import { TaskError } from '../learning/types.ts'
import type { LearningService } from '../learning/service.ts'
import { MaterialStoreError } from '../media/materials.ts'
import type { MaterialStore } from '../media/materials.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { NoteCatalogStore } from './catalog.ts'

const MARKDOWN_EXT = /\.(?:md|markdown)$/i
const DEFAULT_MAX_BUDGET_CHARS = 60_000
const PREVIEW_MAX_CHARS = 240
const CHARS_PER_TOKEN_EST = 3.2
const TOKENS_PER_IMAGE_EST = 765

const DEFAULT_OPTIONS: NoteGenerateOptions = {
  includeAnchors: true,
  includeImages: false,
  includeConcepts: true,
  includeFormulasAndCode: true,
  includeReviewQuestions: false,
  mergeUserNotes: true,
}

export interface PreparedFrameRef {
  readonly frameId: string
  readonly materialId: string
  readonly tSec: number
  readonly file: string
  readonly relPath: string
  readonly hash: string
  readonly caption: string
}

export interface PreparedSourceBlock {
  readonly key: string
  readonly kind: 'video' | 'text'
  readonly id: string
  readonly path: string
  readonly title: string
  readonly role: NoteSourceRole
  readonly revision: string
  readonly sentText: string
  readonly omittedNote?: string
}

export interface PreparedNotePlan {
  readonly plan: NotePlanResult
  readonly title?: string
  readonly instruction: string
  readonly options: NoteGenerateOptions
  readonly sources: readonly PreparedSourceBlock[]
  readonly styleSamples: readonly PreparedSourceBlock[]
  readonly evidence: readonly NoteEvidence[]
  readonly frameRefs: readonly PreparedFrameRef[]
  readonly memoryExcerpts: readonly { readonly id: string; readonly label: string; readonly text: string }[]
  readonly selectionSpans: readonly NoteSelectionSpan[]
  readonly materialDurations: Readonly<Record<string, number>>
  readonly allowedMaterialIds: readonly string[]
  readonly targetContent: string | null
  readonly maxBudgetChars: number
}

export interface NoteSourcePlannerOptions {
  readonly workspace: Workspace
  readonly materials: MaterialStore
  readonly learning: LearningService
  readonly catalog?: NoteCatalogStore
  readonly now?: () => Date
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function validateTargetMarkdownPath(rawPath: string): string {
  const segments = parseRelativePath(rawPath)
  if (segments.length === 0) {
    throw new TaskError('invalid_params', '目标笔记路径不能为空', { retryable: false })
  }
  const normalized = segments.join('/')
  if (isFolioInternalPath(normalized)) {
    throw new TaskError('invalid_params', '目标笔记不能位于 .folio/ 目录内', { retryable: false })
  }
  if (!MARKDOWN_EXT.test(normalized)) {
    throw new TaskError('invalid_params', '目标笔记必须是 .md 或 .markdown 文件', { retryable: false })
  }
  return normalized
}

function outputReserveForDepth(depth: NoteDepth): number {
  switch (depth) {
    case 'concise':
      return 1500
    case 'balanced':
      return 3000
    case 'detailed':
      return 6000
  }
}

function previewSlice(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= PREVIEW_MAX_CHARS) return compact
  return `${compact.slice(0, PREVIEW_MAX_CHARS)}…`
}

function formatMsRange(range: readonly [number, number]): string {
  const s = (range[0] / 1000).toFixed(1).replace(/\.0$/, '')
  const e = (range[1] / 1000).toFixed(1).replace(/\.0$/, '')
  return `${s}s–${e}s`
}

function lineStartsOf(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineOfOffset(starts: readonly number[], offset: number): number {
  let lo = 0
  let hi = starts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((starts[mid] ?? 0) <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return hi + 1
}

function splitParagraphSpans(text: string, baseOffset: number): { from: number; to: number; text: string }[] {
  const out: { from: number; to: number; text: string }[] = []
  let i = 0
  while (i < text.length) {
    while (i < text.length && (text[i] === '\r' || text[i] === '\n' || text[i] === ' ' || text[i] === '\t')) i++
    if (i >= text.length) break
    const start = i
    let end = i
    while (end < text.length) {
      if (text[end] === '\n') {
        let next = end + 1
        while (next < text.length && (text[next] === ' ' || text[next] === '\t' || text[next] === '\r')) next++
        if (next < text.length && text[next] === '\n') break
      }
      end++
    }
    const raw = text.slice(start, end)
    const trimmed = raw.trimEnd()
    if (trimmed.length > 0) {
      out.push({
        from: baseOffset + start,
        to: baseOffset + start + trimmed.length,
        text: trimmed,
      })
    }
    i = end + 1
  }
  return out
}

function buildTextSummary(content: string): { summary: string; omittedChars: number; sections: number } {
  const lines = content.split(/\r?\n/)
  const out: string[] = []
  let inFence = false
  let tookLeadForSection = false
  let sections = 0
  for (const line of lines) {
    if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    if (/^ {0,3}#{1,6}[ \t]+/.test(line)) {
      out.push(line.trim())
      sections += 1
      tookLeadForSection = false
      continue
    }
    const trimmed = line.trim()
    if (trimmed !== '' && !tookLeadForSection) {
      out.push(trimmed)
      tookLeadForSection = true
    }
  }
  const summary = out.join('\n')
  const omittedChars = Math.max(0, content.length - summary.length)
  return { summary, omittedChars, sections }
}

function overlapsAnyTimeRange(startSec: number, endSec: number, rangesMs: readonly (readonly [number, number])[] | undefined): boolean {
  if (rangesMs === undefined || rangesMs.length === 0) return true
  const sMs = startSec * 1000
  const eMs = Math.max(endSec, startSec) * 1000
  return rangesMs.some(([from, to]) => (eMs === sMs ? sMs >= from && sMs <= to : eMs > from && sMs < to))
}

function sourceKey(input: NoteSourceInput, index: number): string {
  if (input.kind === 'video') {
    const rangeTag = input.rangesMs === undefined || input.rangesMs.length === 0
      ? 'all'
      : input.rangesMs.map(r => `${r[0]}-${r[1]}`).join(',')
    return `video:${input.materialId}:${input.role}:${rangeTag}:${index}`
  }
  const rangeTag = input.ranges === undefined || input.ranges.length === 0
    ? 'all'
    : input.ranges.map(r => `${r[0]}-${r[1]}`).join(',')
  return `text:${input.path}:${input.role}:${rangeTag}:${index}`
}

function shortSourceId(key: string): string {
  return sha256Hex(Buffer.from(key, 'utf8')).slice(0, 8)
}

function validateSelectionSpans(
  spans: readonly NoteSelectionSpan[],
  targetContent: string | null,
): { valid: boolean; reason?: string } {
  if (targetContent === null) {
    return { valid: false, reason: '选区改写模式要求目标笔记已存在' }
  }
  if (spans.length === 0) {
    return { valid: false, reason: '选区改写模式至少需要一个选区片段' }
  }
  const seen = new Set<string>()
  const sorted = [...spans].sort((a, b) => a.from - b.from || a.to - b.to)
  for (let i = 0; i < sorted.length; i++) {
    const span = sorted[i]!
    if (seen.has(span.slotId)) {
      return { valid: false, reason: `存在重复的选区槽位 ID: ${span.slotId}` }
    }
    seen.add(span.slotId)
    if (span.from < 0 || span.to < span.from || span.to > targetContent.length) {
      return { valid: false, reason: `选区范围超出目标文件边界: ${span.slotId} [${span.from}, ${span.to})` }
    }
    if (i > 0 && span.from < sorted[i - 1]!.to) {
      return { valid: false, reason: `选区范围存在重叠: ${sorted[i - 1]!.slotId} 与 ${span.slotId}` }
    }
    const liveSlice = targetContent.slice(span.from, span.to)
    if (textHash(liveSlice) !== span.expectedHash) {
      return { valid: false, reason: `选区 ${span.slotId} 对应的正文已被修改，请重新框选` }
    }
  }
  return { valid: true }
}

/**
 * Pure, side-effect-free planner for Folio note generation (N0 / N4–N6).
 *
 * Reads real workspace text files and real `MaterialStore` artifacts without
 * truncating raw content, capping source count, staging images, or using
 * placeholder revisions.
 */
export class NoteSourcePlanner {
  readonly #workspace: Workspace
  readonly #materials: MaterialStore
  readonly #learning: LearningService
  readonly #catalog: NoteCatalogStore | undefined
  readonly #now: () => Date

  constructor(options: NoteSourcePlannerOptions) {
    this.#workspace = options.workspace
    this.#materials = options.materials
    this.#learning = options.learning
    this.#catalog = options.catalog
    this.#now = options.now ?? (() => new Date())
  }

  /** Computes only the public `NotePlanResult` without side effects. */
  async plan(request: NotePlanRequest): Promise<NotePlanResult> {
    const { plan } = await this.prepare(request)
    return plan
  }

  /** Computes both the public `NotePlanResult` and internal `PreparedNotePlan`. */
  async prepare(request: NotePlanRequest): Promise<PreparedNotePlan> {
    const targetPath = validateTargetMarkdownPath(request.targetPath)
    const outputMode: NoteOutputMode = request.outputMode
    const template: NoteTemplateKind = request.template
    const depth: NoteDepth = request.depth
    const organizeBy: NoteOrganizeMode = request.organizeBy
    const contextMode: NoteContextMode = request.contextMode
    const presetId = request.presetId ?? DEFAULT_NOTE_PRESET_ID
    const instruction = (request.instruction ?? '').trim()
    const options: NoteGenerateOptions = { ...DEFAULT_OPTIONS, ...request.options }
    const maxBudgetChars = request.maxBudgetChars ?? DEFAULT_MAX_BUDGET_CHARS
    const memoryExcerpts = request.memoryExcerpts ?? []
    const selectionSpans = request.selectionSpans ?? []

    const activeStyleCount = request.sources.filter(s => s.role === 'style' && s.excluded !== true).length
    if (activeStyleCount > MAX_STYLE_SAMPLES) {
      throw new TaskError('invalid_params', `风格样本最多允许 ${MAX_STYLE_SAMPLES} 个（当前 ${activeStyleCount} 个）`, { retryable: false })
    }

    // Read current target state honestly (no placeholder revision).
    let targetContent: string | null = null
    let targetDigest: string | null = null
    let targetMtimeMs: number | null = null
    try {
      const targetFile = await this.#workspace.read(targetPath, 'utf8')
      targetContent = targetFile.content
      targetDigest = textHash(targetFile.content)
      targetMtimeMs = targetFile.mtimeMs
    } catch (error) {
      if (!(error instanceof WorkspaceError && error.code === 'not_found')) throw error
    }
    const targetExists = targetContent !== null

    const manifestEntries: NoteManifestSourceEntry[] = []
    const preparedSources: PreparedSourceBlock[] = []
    const styleSamples: PreparedSourceBlock[] = []
    const evidence: NoteEvidence[] = []
    const frameRefs: PreparedFrameRef[] = []
    const missing: string[] = []
    const warnings: string[] = []
    const materialDurations: Record<string, number> = {}
    const allowedMaterialIds = new Set<string>()
    const digestInputs: unknown[] = []

    for (let i = 0; i < request.sources.length; i++) {
      const input = request.sources[i]!
      const key = sourceKey(input, i)
      const shortId = shortSourceId(key)
      const included = input.excluded !== true

      if (input.kind === 'video') {
        const result = await this.#resolveVideoSource(input, key, shortId, included, contextMode, options)
        manifestEntries.push(result.entry)
        if (result.durationSec !== undefined) materialDurations[input.materialId] = result.durationSec
        if (result.missingMessage !== undefined) missing.push(result.missingMessage)
        warnings.push(...result.warnings)
        if (included && result.block !== undefined) {
          if (input.role === 'style') {
            styleSamples.push(result.block)
          } else {
            preparedSources.push(result.block)
            allowedMaterialIds.add(input.materialId)
            evidence.push(...result.evidence)
            frameRefs.push(...result.frameRefs)
          }
        }
        digestInputs.push({
          key,
          kind: 'video',
          id: input.materialId,
          role: input.role,
          included,
          rangesMs: input.rangesMs ?? null,
          includeTranscript: input.includeTranscript ?? null,
          includeFrames: input.includeFrames ?? null,
          includeSummary: input.includeSummary ?? null,
          revision: result.entry.revision,
          sentDigest: result.block === undefined ? null : textHash(result.block.sentText),
          frameHashes: result.frameRefs.map(f => f.hash),
        })
      } else {
        const result = await this.#resolveTextSource(input, key, shortId, included, contextMode)
        manifestEntries.push(result.entry)
        if (result.missingMessage !== undefined) missing.push(result.missingMessage)
        warnings.push(...result.warnings)
        if (included && result.block !== undefined) {
          if (input.role === 'style') {
            styleSamples.push(result.block)
          } else {
            preparedSources.push(result.block)
            evidence.push(...result.evidence)
          }
        }
        digestInputs.push({
          key,
          kind: 'text',
          id: result.entry.id,
          path: result.entry.path,
          role: input.role,
          included,
          ranges: input.ranges ?? null,
          revision: result.entry.revision,
          sentDigest: result.block === undefined ? null : textHash(result.block.sentText),
        })
      }
    }

    // Memory excerpts in memory context mode.
    const memoryChars = contextMode === 'memory'
      ? memoryExcerpts.reduce((sum, item) => sum + item.text.length, 0)
      : 0

    // Selection spans (strict: only frozen excerpts count as target text).
    const selectionChars = outputMode === 'selection'
      ? selectionSpans.reduce((sum, s) => sum + s.excerpt.length, 0)
      : 0

    // Total chars sent to model (never truncated).
    const sourceSentChars = manifestEntries.reduce((sum, entry) => sum + (entry.included ? entry.sentChars : 0), 0)
    const totalChars = sourceSentChars + memoryChars + selectionChars
    const imageCount = frameRefs.length
    const overBudget = totalChars > maxBudgetChars
    if (overBudget) {
      warnings.push(`当前输入约 ${totalChars} 字符，超过预算 ${maxBudgetChars} 字符；未执行静默截断，建议缩小时间/行范围或切换到摘要模式`)
    }

    // Check output-mode & target guards.
    let blockedReason: string | undefined
    if (outputMode === 'create' && targetExists) {
      blockedReason = `目标文件已存在：${targetPath}，请改用增量更新、追加或重写模式`
    } else if (outputMode === 'selection') {
      const spanCheck = validateSelectionSpans(selectionSpans, targetContent)
      if (!spanCheck.valid) {
        blockedReason = spanCheck.reason
      }
    } else if (outputMode === 'append' && !targetExists) {
      warnings.push(`目标文件尚不存在（${targetPath}），执行时将按新建文件提议`)
    } else if (outputMode === 'incremental' && !targetExists) {
      warnings.push(`目标文件尚不存在（${targetPath}），首次增量生成将作为新笔记草稿提议`)
    }

    // Validate usable inputs.
    const readyNonStyle = manifestEntries.filter(e => e.included && e.role !== 'style' && (e.availability === 'ready' || e.availability === 'stale'))
    const hasMemoryInput = contextMode === 'memory' && memoryExcerpts.length > 0
    const hasSelectionInput = outputMode === 'selection' && selectionSpans.length > 0
    if (blockedReason === undefined && readyNonStyle.length === 0 && !hasMemoryInput && !hasSelectionInput) {
      blockedReason = contextMode === 'memory'
        ? '记忆模式下未提供任何 memoryExcerpts'
        : '没有可用的来源内容（请检查预处理状态或文件路径）'
    }

    // Driver & model resolution.
    const resolvedDriver = this.#learning.driverId
    const resolvedModel = this.#learning.resolveRoleModel(imageCount > 0 ? 'vision' : 'summary', {
      explicit: request.model,
    }) ?? null
    const resolvedEffort = request.reasoningEffort ?? null

    if (imageCount > 0 && !this.#learning.supportsImageInput) {
      warnings.push(`驱动 "${resolvedDriver}" 未声明图片输入能力；已选关键帧将仅作为引用候选，不发送图像像素给模型`)
    }

    if (blockedReason === undefined && overBudget) {
      blockedReason = `当前输入约 ${totalChars} 字符，超过单次预算上限（${maxBudgetChars} 字符）；当前尚未支持分块综合，请缩小时间/行范围或切换到摘要模式后再启动`
    }

    if (blockedReason === undefined && !this.#learning.singleTurnNoToolsVerified) {
      blockedReason = this.#learning.singleTurnNoToolsReason ?? `驱动 "${resolvedDriver}" 尚未通过单次无工具隔离验证，暂不能启动生成`
    }

    const estimatedTokens = Math.ceil(totalChars / CHARS_PER_TOKEN_EST) + imageCount * TOKENS_PER_IMAGE_EST
    const outputReserveTokens = outputReserveForDepth(depth)
    const estimatedCallsMin = totalChars === 0 && !hasSelectionInput ? 0 : Math.max(1, Math.ceil(totalChars / 24_000))
    const estimatedCallsMax = Math.max(estimatedCallsMin, Math.ceil(Math.max(1, totalChars) / 16_000) + (overBudget ? 1 : 0))

    const canonicalPayload = stableStringify({
      targetPath,
      targetDigest,
      outputMode,
      template,
      depth,
      organizeBy,
      contextMode,
      presetId,
      resolvedDriver,
      resolvedModel,
      resolvedEffort,
      sources: digestInputs,
      memoryExcerpts: memoryExcerpts.map(m => ({ id: m.id, label: m.label, digest: textHash(m.text) })),
      selectionSpans: selectionSpans.map(s => ({ slotId: s.slotId, from: s.from, to: s.to, expectedHash: s.expectedHash })),
      instructionDigest: textHash(instruction),
      options,
    })
    const planDigest = sha256Hex(Buffer.from(canonicalPayload, 'utf8'))
    const planId = `plan-${planDigest.slice(0, 16)}`

    const plan: NotePlanResult = {
      planId,
      planDigest,
      targetPath,
      targetExists,
      targetDigest,
      targetMtimeMs,
      outputMode,
      template,
      depth,
      organizeBy,
      contextMode,
      presetId,
      resolvedDriver,
      resolvedModel,
      resolvedEffort,
      sources: manifestEntries,
      evidenceCount: evidence.length,
      totalChars,
      estimatedTokens,
      outputReserveTokens,
      imageCount,
      estimatedCallsMin,
      estimatedCallsMax,
      overBudget,
      missing,
      warnings,
      canStart: blockedReason === undefined,
      ...(blockedReason === undefined ? {} : { blockedReason }),
      createdAt: this.#now().toISOString(),
    }

    return {
      plan,
      ...(request.title === undefined ? {} : { title: request.title }),
      instruction,
      options,
      sources: preparedSources,
      styleSamples,
      evidence,
      frameRefs,
      memoryExcerpts: memoryExcerpts.map(m => ({ id: m.id, label: m.label, text: m.text })),
      selectionSpans: [...selectionSpans],
      materialDurations,
      allowedMaterialIds: [...allowedMaterialIds],
      targetContent,
      maxBudgetChars,
    }
  }

  async #resolveVideoSource(
    input: Extract<NoteSourceInput, { kind: 'video' }>,
    key: string,
    shortId: string,
    included: boolean,
    contextMode: NoteContextMode,
    options: NoteGenerateOptions,
  ): Promise<{
    entry: NoteManifestSourceEntry
    block?: PreparedSourceBlock
    evidence: NoteEvidence[]
    frameRefs: PreparedFrameRef[]
    durationSec?: number
    missingMessage?: string
    warnings: string[]
  }> {
    const warnings: string[] = []
    const record = await this.#materials.get(input.materialId)
    if (record === undefined) {
      return {
        entry: {
          key,
          kind: 'video',
          id: input.materialId,
          path: '',
          title: input.materialId,
          role: input.role,
          availability: 'missing',
          revision: 'missing',
          included: false,
          charCount: 0,
          sentChars: 0,
          imageCount: 0,
          previewExcerpt: '',
          rangeSummary: formatVideoRangeSummary(input.rangesMs),
          missingReason: `未找到素材：${input.materialId}`,
        },
        evidence: [],
        frameRefs: [],
        missingMessage: `视频素材缺失：${input.materialId}`,
        warnings,
      }
    }

    if (input.rangesMs !== undefined) {
      for (const [from, to] of input.rangesMs) {
        if (to < from) {
          return {
            entry: {
              key,
              kind: 'video',
              id: record.id,
              path: record.path,
              title: record.title,
              role: input.role,
              availability: 'unreadable',
              revision: textHash(record.fingerprint),
              included: false,
              charCount: 0,
              sentChars: 0,
              imageCount: 0,
              previewExcerpt: '',
              rangeSummary: formatVideoRangeSummary(input.rangesMs),
              missingReason: `无效的时间范围：${from}–${to}ms`,
            },
            evidence: [],
            frameRefs: [],
            missingMessage: `视频 ${record.title} 时间范围无效`,
            warnings,
          }
        }
      }
    }

    const readOptional = async <T>(fn: () => Promise<T>, label: string): Promise<T | undefined> => {
      try {
        return await fn()
      } catch (error) {
        if (error instanceof MaterialStoreError && error.code === 'not_ready') return undefined
        if (error instanceof MaterialStoreError && (error.code === 'corrupt' || error.code === 'unsupported' || error.code === 'read_only')) {
          warnings.push(`素材 ${record.title} 的 ${label} 不可读：${error.message}`)
          return undefined
        }
        throw error
      }
    }

    const manifest: MaterialManifest | undefined = await readOptional(() => this.#materials.readManifest(record.id), 'manifest')
    const wantTranscript = input.includeTranscript !== false
    const wantSummary = input.includeSummary !== false
    const wantFrames = input.includeFrames === true || (input.includeFrames !== false && options.includeImages)

    const transcript: Transcript | undefined = wantTranscript ? await readOptional(() => this.#materials.readTranscript(record.id), '逐字稿') : undefined
    const outline: Outline | undefined = await readOptional(() => this.#materials.readOutline(record.id), '大纲')
    const summaryText: string | undefined = wantSummary ? await readOptional(() => this.#materials.readSummary(record.id), '摘要') : undefined
    const framesIndex: FramesIndex | undefined = wantFrames ? await readOptional(() => this.#materials.readFramesIndex(record.id), '关键帧索引') : undefined

    const chunks: ChunkResult[] = []
    if (manifest !== undefined && contextMode === 'summary') {
      for (const ch of manifest.chunks) {
        if (ch.status !== 'done') continue
        if (!overlapsAnyTimeRange(ch.start, ch.end, input.rangesMs)) continue
        const parsed = await readOptional(() => this.#materials.readChunk(record.id, ch.n), `分段 ${ch.n}`)
        if (parsed !== undefined) chunks.push(parsed)
      }
    }

    const rawProbeDuration = manifest?.probe?.durationSec
    const durationSec = typeof rawProbeDuration === 'number' && Number.isFinite(rawProbeDuration)
      ? rawProbeDuration
      : transcript?.videoDurationSec

    const filteredCues = (transcript?.segments ?? []).filter(seg => overlapsAnyTimeRange(seg.start, seg.end, input.rangesMs))
    const filteredOutline = (outline?.outline ?? []).filter(item => {
      if (item.start === undefined) return input.rangesMs === undefined || input.rangesMs.length === 0
      return overlapsAnyTimeRange(item.start, item.end ?? item.start, input.rangesMs)
    })
    const keptFrames = (framesIndex?.frames ?? []).filter(f => f.keep && overlapsAnyTimeRange(f.t, f.t, input.rangesMs))

    // Build honest revision from fingerprint + actual artifact contents.
    const revHasherParts = [
      record.fingerprint,
      transcript === undefined ? '' : textHash(JSON.stringify(filteredCues)),
      outline === undefined ? '' : textHash(JSON.stringify(filteredOutline)),
      summaryText === undefined ? '' : textHash(summaryText),
      framesIndex === undefined ? '' : textHash(JSON.stringify(keptFrames)),
      chunks.length === 0 ? '' : textHash(JSON.stringify(chunks)),
    ]
    const revision = sha256Hex(Buffer.from(revHasherParts.join('\0'), 'utf8'))

    const hasAnyArtifact = filteredCues.length > 0 || filteredOutline.length > 0 || (summaryText !== undefined && summaryText.trim() !== '') || chunks.length > 0 || keptFrames.length > 0
    const availability: NoteManifestSourceEntry['availability'] = !hasAnyArtifact
      ? 'needs_preprocess'
      : record.stale
        ? 'stale'
        : 'ready'

    if (availability === 'stale') {
      warnings.push(`素材 ${record.title} 的原视频已变化，当前预处理结果可能已过期`)
    }
    if (availability === 'needs_preprocess') {
      return {
        entry: {
          key,
          kind: 'video',
          id: record.id,
          path: record.path,
          title: record.title,
          role: input.role,
          availability: 'needs_preprocess',
          revision,
          included: false,
          charCount: 0,
          sentChars: 0,
          imageCount: 0,
          previewExcerpt: '',
          rangeSummary: formatVideoRangeSummary(input.rangesMs),
          missingReason: `素材 ${record.title} 尚未完成预处理（缺少可用逐字稿/摘要/大纲）`,
        },
        evidence: [],
        frameRefs: [],
        ...(durationSec === undefined ? {} : { durationSec }),
        missingMessage: `视频 ${record.title} 需要先预处理`,
        warnings,
      }
    }

    const fullTranscriptText = filteredCues
      .map(seg => `[${formatAnchor({ kind: 'time', materialId: record.id, t: seg.start, ...(seg.end > seg.start ? { end: seg.end } : {}) })}] ${seg.text}`)
      .join('\n')
    const outlineText = filteredOutline
      .map(item => {
        const ts = item.start === undefined ? '' : ` (${formatAnchor({ kind: 'time', materialId: record.id, t: item.start, ...(item.end !== undefined && item.end > item.start ? { end: item.end } : {}) })})`
        return `- ${item.title}${ts}`
      })
      .join('\n')
    const chunkText = chunks
      .flatMap(ch => ch.keyPoints.map(kp => `- [${kp.anchor}] ${kp.text}`))
      .join('\n')
    const availableCharCount = fullTranscriptText.length + (summaryText?.length ?? 0) + outlineText.length + chunkText.length

    let sentText = ''
    let omittedNote: string | undefined
    const evidence: NoteEvidence[] = []
    const frameRefs: PreparedFrameRef[] = []

    if (contextMode === 'memory') {
      sentText = ''
      omittedNote = '记忆模式已省略视频正文与逐字稿，仅发送显式传入的 memoryExcerpts'
    } else if (contextMode === 'summary') {
      const parts: string[] = []
      if (summaryText !== undefined && summaryText.trim() !== '') {
        parts.push(`## 已有摘要\n${summaryText.trim()}`)
      }
      if (outlineText !== '') {
        parts.push(`## 大纲\n${outlineText}`)
      }
      if (chunkText !== '') {
        parts.push(`## 分段要点\n${chunkText}`)
      }
      sentText = parts.join('\n\n')
      if (filteredCues.length > 0) {
        omittedNote = `摘要模式已省略 ${filteredCues.length} 条逐字稿原文`
      }
      if (sentText === '' && filteredCues.length > 0) {
        // Honestly report missing summary instead of silently inventing one.
        sentText = ''
        omittedNote = `尚无可用摘要/大纲，已省略 ${filteredCues.length} 条逐字稿（可切换到原文模式或先执行总结阶段）`
        warnings.push(`素材 ${record.title} 在摘要模式下缺少 summary.md/outline.json`)
      }
      if (included && input.role !== 'style') {
        filteredOutline.forEach((item, idx) => {
          const start = item.start ?? 0
          const end = item.end !== undefined && item.end >= start ? item.end : start
          const locator = formatAnchor({ kind: 'time', materialId: record.id, t: start, ...(end > start ? { end } : {}) })
          evidence.push({
            id: `ev:${shortId}:out:${idx}`,
            sourceKind: 'video',
            sourceId: record.id,
            sourcePath: record.path,
            sourceTitle: record.title,
            revision,
            digest: textHash(item.title),
            locator,
            kind: 'cue',
            startMs: Math.round(start * 1000),
            endMs: Math.round(end * 1000),
            excerpt: item.title,
          })
        })
        chunks.forEach(ch => {
          ch.keyPoints.forEach((kp, idx) => {
            evidence.push({
              id: `ev:${shortId}:c${ch.n}:${idx}`,
              sourceKind: 'video',
              sourceId: record.id,
              sourcePath: record.path,
              sourceTitle: record.title,
              revision,
              digest: textHash(kp.text),
              locator: kp.anchor,
              kind: 'cue',
              startMs: Math.round(ch.start * 1000),
              endMs: Math.round(ch.end * 1000),
              excerpt: kp.text,
            })
          })
        })
        if (evidence.length === 0 && summaryText !== undefined && summaryText.trim() !== '') {
          evidence.push({
            id: `ev:${shortId}:sum:0`,
            sourceKind: 'video',
            sourceId: record.id,
            sourcePath: record.path,
            sourceTitle: record.title,
            revision,
            digest: textHash(summaryText),
            locator: formatAnchor({ kind: 'time', materialId: record.id, t: 0 }),
            kind: 'cue',
            startMs: 0,
            excerpt: previewSlice(summaryText),
          })
        }
      }
    } else {
      // 'raw' mode: keep exact selected transcript/outline/summary verbatim — NEVER silently truncate!
      const parts: string[] = []
      if (fullTranscriptText !== '') parts.push(fullTranscriptText)
      else if (summaryText !== undefined && summaryText.trim() !== '') parts.push(summaryText.trim())
      if (outlineText !== '' && fullTranscriptText === '') parts.push(outlineText)
      sentText = parts.join('\n\n')
      if (included && input.role !== 'style') {
        filteredCues.forEach((seg, idx) => {
          const locator = formatAnchor({ kind: 'time', materialId: record.id, t: seg.start, ...(seg.end > seg.start ? { end: seg.end } : {}) })
          evidence.push({
            id: `ev:${shortId}:cue:${idx}`,
            sourceKind: 'video',
            sourceId: record.id,
            sourcePath: record.path,
            sourceTitle: record.title,
            revision,
            digest: textHash(seg.text),
            locator,
            kind: 'cue',
            startMs: Math.round(seg.start * 1000),
            endMs: Math.round(seg.end * 1000),
            excerpt: seg.text,
          })
        })
      }
    }

    if (included && input.role !== 'style' && wantFrames && contextMode !== 'memory') {
      keptFrames.forEach((frame, idx) => {
        const frameId = `frm:${shortId}:${idx}`
        const caption = `${record.title} ${Math.floor(frame.t / 60)}:${String(Math.floor(frame.t % 60)).padStart(2, '0')}`
        const locator = formatAnchor({ kind: 'time', materialId: record.id, t: frame.t })
        frameRefs.push({
          frameId,
          materialId: record.id,
          tSec: frame.t,
          file: frame.file,
          relPath: frameFile(record.id, frame.file),
          hash: frame.hash,
          caption,
        })
        evidence.push({
          id: `ev:${shortId}:frm:${idx}`,
          sourceKind: 'video',
          sourceId: record.id,
          sourcePath: record.path,
          sourceTitle: record.title,
          revision,
          digest: frame.hash,
          locator,
          kind: 'frame',
          startMs: Math.round(frame.t * 1000),
          frameId,
          excerpt: caption,
        })
      })
    }

    return {
      entry: {
        key,
        kind: 'video',
        id: record.id,
        path: record.path,
        title: record.title,
        role: input.role,
        availability,
        revision,
        included,
        charCount: availableCharCount,
        sentChars: included ? sentText.length : 0,
        imageCount: included ? frameRefs.length : 0,
        previewExcerpt: previewSlice(sentText || fullTranscriptText || summaryText || outlineText),
        rangeSummary: formatVideoRangeSummary(input.rangesMs),
        ...(omittedNote === undefined ? {} : { omittedNote }),
      },
      block: {
        key,
        kind: 'video',
        id: record.id,
        path: record.path,
        title: record.title,
        role: input.role,
        revision,
        sentText,
        ...(omittedNote === undefined ? {} : { omittedNote }),
      },
      evidence,
      frameRefs,
      ...(durationSec === undefined ? {} : { durationSec }),
      warnings,
    }
  }

  async #resolveTextSource(
    input: Extract<NoteSourceInput, { kind: 'text' }>,
    key: string,
    shortId: string,
    included: boolean,
    contextMode: NoteContextMode,
  ): Promise<{
    entry: NoteManifestSourceEntry
    block?: PreparedSourceBlock
    evidence: NoteEvidence[]
    missingMessage?: string
    warnings: string[]
  }> {
    const warnings: string[] = []
    let normalizedPath: string
    try {
      const segments = parseRelativePath(input.path)
      if (segments.length === 0) throw new WorkspaceError('invalid_path', 'empty source path')
      normalizedPath = segments.join('/')
      if (isFolioInternalPath(normalizedPath)) {
        return {
          entry: {
            key,
            kind: 'text',
            id: input.docId ?? normalizedPath,
            path: normalizedPath,
            title: path.posix.basename(normalizedPath),
            role: input.role,
            availability: 'unreadable',
            revision: 'unreadable',
            included: false,
            charCount: 0,
            sentChars: 0,
            imageCount: 0,
            previewExcerpt: '',
            rangeSummary: formatTextRangeSummary(input.ranges),
            missingReason: '不能引用 .folio/ 内部文件',
          },
          evidence: [],
          missingMessage: `拒绝读取内部文件：${normalizedPath}`,
          warnings,
        }
      }
    } catch (error) {
      return {
        entry: {
          key,
          kind: 'text',
          id: input.docId ?? input.path,
          path: input.path,
          title: input.path,
          role: input.role,
          availability: 'unreadable',
          revision: 'unreadable',
          included: false,
          charCount: 0,
          sentChars: 0,
          imageCount: 0,
          previewExcerpt: '',
          rangeSummary: formatTextRangeSummary(input.ranges),
          missingReason: error instanceof Error ? error.message : '路径无效',
        },
        evidence: [],
        missingMessage: `无效的来源路径：${input.path}`,
        warnings,
      }
    }

    let content: string
    try {
      const file = await this.#workspace.read(normalizedPath, 'utf8')
      content = file.content
    } catch (error) {
      const isMissing = error instanceof WorkspaceError && error.code === 'not_found'
      const reason = error instanceof Error ? error.message : '无法读取文件'
      return {
        entry: {
          key,
          kind: 'text',
          id: input.docId ?? normalizedPath,
          path: normalizedPath,
          title: path.posix.basename(normalizedPath),
          role: input.role,
          availability: isMissing ? 'missing' : 'unreadable',
          revision: isMissing ? 'missing' : 'unreadable',
          included: false,
          charCount: 0,
          sentChars: 0,
          imageCount: 0,
          previewExcerpt: '',
          rangeSummary: formatTextRangeSummary(input.ranges),
          missingReason: reason,
        },
        evidence: [],
        missingMessage: `${isMissing ? '文件缺失' : '文件不可读'}：${normalizedPath}`,
        warnings,
      }
    }

    const docRecord = this.#catalog === undefined ? undefined : await this.#catalog.getDocByPath(normalizedPath).catch(() => undefined)
    const sourceId = input.docId ?? docRecord?.docId ?? normalizedPath
    const title = path.posix.basename(normalizedPath)
    const revision = textHash(content)
    const lineStarts = lineStartsOf(content)

    // Extract selected UTF-16 ranges verbatim when specified.
    const selectedSlices: { from: number; to: number; text: string }[] = []
    if (input.ranges !== undefined && input.ranges.length > 0) {
      for (const [from, to] of input.ranges) {
        if (from < 0 || to < from || to > content.length) {
          return {
            entry: {
              key,
              kind: 'text',
              id: sourceId,
              path: normalizedPath,
              title,
              role: input.role,
              availability: 'unreadable',
              revision,
              included: false,
              charCount: content.length,
              sentChars: 0,
              imageCount: 0,
              previewExcerpt: '',
              rangeSummary: formatTextRangeSummary(input.ranges),
              missingReason: `选区范围 [${from}, ${to}) 超出文件长度 ${content.length}`,
            },
            evidence: [],
            missingMessage: `文件范围越界：${normalizedPath}`,
            warnings,
          }
        }
        selectedSlices.push({ from, to, text: content.slice(from, to) })
      }
    } else {
      selectedSlices.push({ from: 0, to: content.length, text: content })
    }

    const selectedText = selectedSlices.map(s => s.text).join('\n\n')
    let sentText: string
    let omittedNote: string | undefined
    if (contextMode === 'memory') {
      sentText = ''
      omittedNote = '记忆模式已省略文件正文，仅发送显式传入的 memoryExcerpts'
    } else if (contextMode === 'summary') {
      const summarized = buildTextSummary(selectedText)
      sentText = summarized.summary
      omittedNote = `摘要模式保留 ${summarized.sections} 个标题与各段首段，已省略 ${summarized.omittedChars} 字符`
    } else {
      // 'raw' mode: exact verbatim selected text — NEVER truncated!
      sentText = selectedText
    }

    const evidence: NoteEvidence[] = []
    if (included && input.role !== 'style' && contextMode !== 'memory') {
      let evIdx = 0
      for (const slice of selectedSlices) {
        const paragraphs = splitParagraphSpans(slice.text, slice.from)
        for (const para of paragraphs) {
          const line = lineOfOffset(lineStarts, para.from)
          evidence.push({
            id: `ev:${shortId}:p:${evIdx++}`,
            sourceKind: 'text',
            sourceId,
            sourcePath: normalizedPath,
            sourceTitle: title,
            revision,
            digest: textHash(para.text),
            locator: `${normalizedPath}#L${line}`,
            kind: 'paragraph',
            range: [para.from, para.to],
            excerpt: para.text,
          })
        }
      }
    }

    return {
      entry: {
        key,
        kind: 'text',
        id: sourceId,
        path: normalizedPath,
        title,
        role: input.role,
        availability: 'ready',
        revision,
        included,
        charCount: selectedText.length,
        sentChars: included ? sentText.length : 0,
        imageCount: 0,
        previewExcerpt: previewSlice(sentText || selectedText),
        rangeSummary: formatTextRangeSummary(input.ranges),
        ...(omittedNote === undefined ? {} : { omittedNote }),
      },
      block: {
        key,
        kind: 'text',
        id: sourceId,
        path: normalizedPath,
        title,
        role: input.role,
        revision,
        sentText,
        ...(omittedNote === undefined ? {} : { omittedNote }),
      },
      evidence,
      warnings,
    }
  }
}

function formatVideoRangeSummary(rangesMs: readonly (readonly [number, number])[] | undefined): string {
  if (rangesMs === undefined || rangesMs.length === 0) return '全片'
  return rangesMs.map(formatMsRange).join(', ')
}

function formatTextRangeSummary(ranges: readonly (readonly [number, number])[] | undefined): string {
  if (ranges === undefined || ranges.length === 0) return '全文'
  return ranges.map(([from, to]) => `[${from},${to})`).join(', ')
}
