export type {
  LearningCompleteParams,
  LearningCompleteResult,
  LearningPort,
  LearningPromptContentBlock,
  LearningPromptRequest,
  LearningPromptResponse,
  LearningSessionRunner,
  LearningTaskParams,
  LearningTaskProgress,
  LearningTaskResult,
  LearningVerificationResult,
  TaskAvailabilityEntry,
  TaskErrorCode,
} from './types.ts'
export { TaskError } from './types.ts'

export { resolveRoleModel } from '../settings/roles.ts'
export type { ResolveRoleModelOptions } from '../settings/roles.ts'

export {
  ContextPackService,
  DEFAULT_CONTEXT_PACK_BUDGET_CHARS,
  contextPackCacheKey,
} from './context-pack.ts'
export type {
  ContextPackCacheKeyParams,
  ContextPackEnrichRequest,
  ContextPackEnrichResult,
  ContextPackGetOptions,
  ContextPackServiceOptions,
  ContextPackSnippet,
} from './context-pack.ts'

export {
  MAX_CHUNK_FRAMES,
  MAX_FRAME_BYTES,
  readChunkFrames,
  scalePngWithFfmpeg,
} from './frames.ts'
export type { FrameScaler, LoadedChunkFrame, SecureFrameInput } from './frames.ts'

export {
  SUBTITLE_CORRECTION_SYSTEM,
  applyCorrection,
  buildChunkUnderstandingPrompt,
  buildContextPackEnrichPrompt,
  buildNotePrompt,
  buildSubtitleCorrectionPrompt,
  buildSummarizePrompt,
  chunkTimeRange,
  chunkUnderstandingInputSchema,
  classifyTaskError,
  contextPackEnrichOutputSchema,
  correctionBatches,
  correctionMaxTokens,
  parseChunkTaskInput,
  parseModelJson,
  parseNoteTaskInput,
  parseSummarizeTaskInput,
  runJsonTaskWithRetry,
  summarizeTaskInputSchema,
  validateChunkUnderstandingOutput,
  validateNoteOutput,
  validateSubtitleCorrectionOutput,
  validateSummarizeOutput,
} from './tasks.ts'
export type {
  ChunkUnderstandingTaskInput,
  ContextPackEnrichOutput,
  RunJsonTaskOptions,
  SummarizeTaskInput,
} from './tasks.ts'

export { LearningService } from './service.ts'
export type { LearningServiceOptions } from './service.ts'
