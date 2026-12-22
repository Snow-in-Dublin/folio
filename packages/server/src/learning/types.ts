import type {
  ModelRole,
  PresetInfo,
  PresetKind,
  PresetOverride,
  PresetsGetResult,
  ReasoningEffort,
  TaskKind,
} from '@folio/protocol'

export type LearningPromptContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly data: string; readonly mimeType: string }

export interface LearningPromptRequest {
  readonly purpose: 'completion' | 'task'
  readonly systemPrompt: string
  readonly content: readonly LearningPromptContentBlock[]
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly maxTokens?: number
  readonly stop?: readonly string[]
  readonly disableTools: true
  readonly onDelta?: (index: number, text: string) => void
}

export interface LearningPromptResponse {
  readonly text: string
  readonly firstTokenMs?: number
  readonly totalMs: number
  readonly stopReason: string
}

export interface LearningSessionRunner {
  readonly driverId: string
  readonly supportsImageInput: boolean
  readonly singleTurnNoToolsVerified: boolean
  runPrompt(request: LearningPromptRequest, signal: AbortSignal): Promise<LearningPromptResponse>
}

export interface LearningCompleteParams {
  readonly presetId?: string
  readonly presetOverrides?: readonly PresetOverride[]
  readonly prefix: string
  readonly suffix?: string
  readonly pack?: string
  readonly candidates?: readonly { readonly source?: string; readonly text: string }[]
  readonly maxTokens?: number
  readonly stop?: readonly string[]
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
}

export interface LearningCompleteResult {
  readonly text: string
  readonly stopReason?: 'stop' | 'max_tokens' | 'cancelled'
  readonly firstTokenMs?: number
  readonly totalMs?: number
}

export interface LearningTaskProgress {
  readonly stage?: string
  readonly progress?: number
  readonly message?: string
}

export interface LearningTaskParams {
  readonly kind: TaskKind
  readonly presetId?: string
  readonly presetOverrides?: readonly PresetOverride[]
  readonly input: Record<string, unknown>
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffort
  readonly onProgress?: (progress: LearningTaskProgress) => void
}

export interface LearningTaskResult {
  readonly output: unknown
  readonly model?: string
  readonly retried?: boolean
}

export interface TaskAvailabilityEntry {
  readonly available: boolean
  readonly reason?: string
}

export interface LearningVerificationResult {
  readonly driverId: string
  readonly verified: boolean
  readonly reason: string
  readonly verifiedAt?: string
}

export interface LearningPort {
  complete(
    params: LearningCompleteParams,
    signal: AbortSignal,
    delta: (index: number, text: string) => void,
  ): Promise<LearningCompleteResult>
  task(params: LearningTaskParams, signal: AbortSignal): Promise<LearningTaskResult>
  readonly singleTurnNoToolsVerified: boolean
  readonly singleTurnNoToolsReason?: string
  readonly driverId: string
  readonly supportsImageInput: boolean
  availableTaskKinds(): readonly TaskKind[]
  taskAvailability(): Readonly<Record<TaskKind, TaskAvailabilityEntry>>
  verifySingleTurnNoTools?(signal?: AbortSignal): Promise<LearningVerificationResult>
  listPresets(kind?: PresetKind, overrides?: readonly PresetOverride[]): PresetInfo[]
  getPreset(kind: PresetKind, id: string, overrides?: readonly PresetOverride[]): PresetsGetResult | undefined
  resolveRoleModel(role: ModelRole, options?: { explicit?: string; presetModel?: string }): string | undefined
}

export { TaskError } from '../app/errors.ts'
export type { TaskErrorCode } from '../app/errors.ts'
