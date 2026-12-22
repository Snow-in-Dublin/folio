import { randomUUID } from 'node:crypto'
import { FOLIO_METHODS } from '@folio/protocol'
import type { TaskKind } from '@folio/protocol'
import { subtitleCorrectionOutputSchema } from '@folio/protocol'
import { SUBTITLE_CORRECTION_MAX_CHARS, SUBTITLE_CORRECTION_MAX_LINES } from '@folio/shared'
import type { SubtitleCorrectionLine } from '@folio/shared'
import type { TranscriptSegment } from '@folio/protocol'
import type { AiBackend } from '../agent/ai-backend.ts'
import { BackendProtocolError, BackendUnavailableError, UnsupportedError } from '../app/errors.ts'
import { applyCorrection, correctionBatches as sharedCorrectionBatches, type LearningPort } from '../learning/index.ts'

/** A changed line: `n` is the index into the array handed to `correctSegments`. */
export interface CorrectedLine {
  n: number
  text: string
  before: string
}

/**
 * Splits `segments` into correction batches: at most `SUBTITLE_CORRECTION_MAX_LINES` lines and
 * `SUBTITLE_CORRECTION_MAX_CHARS` characters of text each. A single long line still gets its own
 * batch, so paging always advances. Line numbers are the position inside the batch.
 */
export function correctionBatches(segments: readonly TranscriptSegment[]): SubtitleCorrectionLine[][] {
  return sharedCorrectionBatches(segments)
}

/**
 * One `subtitle-correction` batch over legacy `_folio/task` when a workbench-extension backend is active.
 * No hardcoded provider/model string; callers pass explicit model/role if desired.
 */
async function correctBatchWb(
  backend: AiBackend,
  segments: readonly TranscriptSegment[],
  signal: AbortSignal,
  model?: string,
): Promise<{ n: number; text: string }[]> {
  const result = await backend.transport().wb(
    FOLIO_METHODS.task,
    {
      requestId: randomUUID(),
      kind: 'subtitle-correction' satisfies TaskKind,
      input: { segments: segments.map((segment, n) => ({ n, start: segment.start, end: segment.end, text: segment.text })) },
      outputSchema: subtitleCorrectionOutputSchema.toJSONSchema() as Record<string, unknown>,
      ...(model === undefined ? {} : { model }),
    },
    signal,
  )
  const parsed = subtitleCorrectionOutputSchema.safeParse(result.output)
  if (!parsed.success) {
    throw new BackendProtocolError(`subtitle correction output is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`)
  }
  return parsed.data.segments
}

/**
 * Corrects `segments` in batches of at most 200 lines / ~12k characters, one request at a time.
 * Prefers Folio's agent-independent `LearningPort` when supplied (and backend does not declare legacy `_folio/task`),
 * keeping timestamps untouched and validating line indices strictly.
 */
export async function correctSegments(
  backend: AiBackend,
  segments: readonly TranscriptSegment[],
  signal: AbortSignal,
  options: { learning?: LearningPort; model?: string } = {},
): Promise<CorrectedLine[]> {
  const state = backend.state()
  if (!state.features.aiAvailable) throw new BackendUnavailableError(state.features.notes[0] ?? 'AI backend is not running')
  const useWb = state.features.taskKinds.includes('subtitle-correction')
  const useLearning = !useWb && options.learning !== undefined && options.learning.availableTaskKinds().includes('subtitle-correction')
  if (!useWb && !useLearning) {
    const reason = options.learning?.taskAvailability()['subtitle-correction']
    throw new UnsupportedError(
      reason !== undefined && !reason.available && options.learning?.singleTurnNoToolsVerified === false && !state.features.workbenchExtension
        ? (reason.reason ?? '当前驱动尚未通过单次无工具隔离验证，暂不可执行字幕纠错')
        : '当前 AI 后端不支持字幕纠错',
    )
  }
  if (segments.length === 0) return []
  const changed: CorrectedLine[] = []
  let offset = 0
  for (const batch of correctionBatches(segments)) {
    if (signal.aborted) throw new DOMException('aborted', 'AbortError')
    let rows: { n: number; text: string }[]
    if (useLearning && options.learning !== undefined) {
      const res = await options.learning.task(
        {
          kind: 'subtitle-correction',
          input: { segments: batch },
          ...(options.model === undefined ? {} : { model: options.model }),
        },
        signal,
      )
      const parsed = subtitleCorrectionOutputSchema.safeParse(res.output)
      if (!parsed.success) {
        throw new BackendProtocolError(`subtitle correction output is invalid: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`)
      }
      rows = applyCorrection({ segments: batch }, parsed.data).segments
    } else {
      rows = await correctBatchWb(backend, batch, signal, options.model)
    }
    const printed = new Set<number>()
    for (const row of rows) {
      if (printed.has(row.n)) continue
      printed.add(row.n)
      const before = batch[row.n]?.text
      if (before === undefined) continue
      const text = row.text.trim()
      if (text === '' || text === before) continue
      changed.push({ n: offset + row.n, text, before })
    }
    offset += batch.length
  }
  return changed
}

/** Applies `changed` to a copy of `segments`. */
export function withCorrections(segments: readonly TranscriptSegment[], changed: readonly CorrectedLine[]): TranscriptSegment[] {
  const out = segments.map(segment => ({ ...segment }))
  for (const row of changed) {
    const target = out[row.n]
    if (target !== undefined) target.text = row.text
  }
  return out
}
