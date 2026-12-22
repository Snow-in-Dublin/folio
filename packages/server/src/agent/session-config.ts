import type { AcpV2Client } from './acp-v2-client.ts'
import { TaskError } from '../app/errors.ts'

export interface NormalizedChoice {
  readonly value: string
  readonly name: string
  readonly description?: string
}

export interface NormalizedSelectOption {
  readonly configId: string
  readonly name: string
  readonly category?: string
  readonly currentValue: string
  readonly choices: readonly NormalizedChoice[]
}

export interface SessionModelCatalog {
  readonly driverId: string
  readonly source: 'session' | 'none'
  readonly models: readonly NormalizedChoice[]
  readonly efforts: readonly NormalizedChoice[]
  readonly currentModel?: string
  readonly currentEffort?: string
  readonly updatedAt: string
}

function asSelectOption(raw: unknown): NormalizedSelectOption | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  const configId = typeof rec['configId'] === 'string' && rec['configId'] !== ''
    ? rec['configId']
    : typeof rec['id'] === 'string' && rec['id'] !== ''
      ? rec['id']
      : undefined
  if (configId === undefined || rec['type'] !== 'select' || !Array.isArray(rec['options'])) return undefined

  const choices: NormalizedChoice[] = []
  for (const entry of rec['options']) {
    if (typeof entry !== 'object' || entry === null) continue
    const item = entry as Record<string, unknown>
    if ('group' in item && Array.isArray(item['options'])) {
      for (const inner of item['options']) {
        if (typeof inner !== 'object' || inner === null) continue
        const sub = inner as Record<string, unknown>
        if (typeof sub['value'] === 'string' && typeof sub['name'] === 'string') {
          choices.push({
            value: sub['value'],
            name: sub['name'],
            ...(typeof sub['description'] === 'string' && sub['description'] !== '' ? { description: sub['description'] } : {}),
          })
        }
      }
    } else if (typeof item['value'] === 'string' && typeof item['name'] === 'string') {
      choices.push({
        value: item['value'],
        name: item['name'],
        ...(typeof item['description'] === 'string' && item['description'] !== '' ? { description: item['description'] } : {}),
      })
    }
  }

  return {
    configId,
    name: typeof rec['name'] === 'string' ? rec['name'] : configId,
    ...(typeof rec['category'] === 'string' ? { category: rec['category'] } : {}),
    currentValue: typeof rec['currentValue'] === 'string' ? rec['currentValue'] : '',
    choices,
  }
}

/** Finds a select option by ACP v2 `category` first, falling back to known config ids. */
export function findSelectByCategory(
  options: readonly unknown[] | undefined,
  category: string,
  fallbackIds: readonly string[],
): NormalizedSelectOption | undefined {
  if (!Array.isArray(options)) return undefined
  for (const raw of options) {
    const parsed = asSelectOption(raw)
    if (parsed !== undefined && parsed.category === category) return parsed
  }
  for (const id of fallbackIds) {
    for (const raw of options) {
      const parsed = asSelectOption(raw)
      if (parsed !== undefined && parsed.configId === id) return parsed
    }
  }
  return undefined
}

/** Normalizes live session `configOptions` into honest driver-scoped model & effort candidates. */
export function extractSessionModelCatalog(
  driverId: string,
  options: readonly unknown[] | undefined,
): SessionModelCatalog {
  const modelOpt = findSelectByCategory(options, 'model', ['model'])
  const effortOpt = findSelectByCategory(options, 'thought_level', ['thought_level', 'reasoning_effort'])
  const hasAny = (modelOpt !== undefined && modelOpt.choices.length > 0) || (effortOpt !== undefined && effortOpt.choices.length > 0)
  return {
    driverId,
    source: hasAny ? 'session' : 'none',
    models: modelOpt?.choices ?? [],
    efforts: effortOpt?.choices ?? [],
    ...(modelOpt?.currentValue ? { currentModel: modelOpt.currentValue } : {}),
    ...(effortOpt?.currentValue ? { currentEffort: effortOpt.currentValue } : {}),
    updatedAt: new Date().toISOString(),
  }
}

export interface ApplySessionConfigResult {
  readonly configOptions: unknown[]
  readonly appliedModel?: string
  readonly appliedEffort?: string
  readonly modelWarning?: string
  readonly effortWarning?: string
}

/**
 * Shared config applier for BOTH chat (`AcpV2SessionAdapter.create`) and background learning tasks
 * (`IsolatedAcpV2LearningRunner.runPrompt`).
 *
 * Sets `model` first, reads back the refreshed `configOptions`, then applies `reasoningEffort`
 * against the refreshed effort option so model-dependent effort levels are validated accurately.
 */
export async function applyDesiredSessionConfig(
  client: AcpV2Client,
  sessionId: string,
  initialOptions: readonly unknown[] | undefined,
  desired: { readonly model?: string; readonly reasoningEffort?: string },
  options: { readonly strict?: boolean } = {},
): Promise<ApplySessionConfigResult> {
  const strict = options.strict === true
  let current = Array.isArray(initialOptions) ? [...initialOptions] : []
  let modelWarning: string | undefined
  let effortWarning: string | undefined

  const wantedModel = desired.model?.trim()
  if (wantedModel !== undefined && wantedModel !== '') {
    const modelOpt = findSelectByCategory(current, 'model', ['model'])
    if (modelOpt === undefined) {
      modelWarning = `会话未提供模型配置项，无法应用模型 "${wantedModel}"`
      if (strict) throw new TaskError('unsupported', modelWarning, { retryable: false })
    } else if (!modelOpt.choices.some(c => c.value === wantedModel)) {
      modelWarning = `当前驱动会话不支持模型 "${wantedModel}"（可用：${modelOpt.choices.map(c => c.value).slice(0, 6).join(', ')}）`
      if (strict) throw new TaskError('invalid_params', modelWarning, { retryable: false })
    } else if (modelOpt.currentValue !== wantedModel) {
      const updated = await client.setConfigOption({
        sessionId,
        configId: modelOpt.configId,
        type: 'id',
        value: wantedModel,
      })
      current = Array.isArray(updated.configOptions) ? [...updated.configOptions] : current
    }
  }

  const wantedEffort = desired.reasoningEffort?.trim()
  if (wantedEffort !== undefined && wantedEffort !== '') {
    const effortOpt = findSelectByCategory(current, 'thought_level', ['thought_level', 'reasoning_effort'])
    if (effortOpt === undefined) {
      effortWarning = `会话未提供思考强度配置项，无法应用 "${wantedEffort}"`
      if (strict) throw new TaskError('unsupported', effortWarning, { retryable: false })
    } else if (!effortOpt.choices.some(c => c.value === wantedEffort)) {
      effortWarning = `当前模型不支持思考强度 "${wantedEffort}"（可用：${effortOpt.choices.map(c => c.value).join(', ')}）`
      if (strict) throw new TaskError('invalid_params', effortWarning, { retryable: false })
    } else if (effortOpt.currentValue !== wantedEffort) {
      const updated = await client.setConfigOption({
        sessionId,
        configId: effortOpt.configId,
        type: 'id',
        value: wantedEffort,
      })
      current = Array.isArray(updated.configOptions) ? [...updated.configOptions] : current
    }
  }

  const finalModel = findSelectByCategory(current, 'model', ['model'])?.currentValue
  const finalEffort = findSelectByCategory(current, 'thought_level', ['thought_level', 'reasoning_effort'])?.currentValue
  return {
    configOptions: current,
    ...(finalModel ? { appliedModel: finalModel } : {}),
    ...(finalEffort ? { appliedEffort: finalEffort } : {}),
    ...(modelWarning === undefined ? {} : { modelWarning }),
    ...(effortWarning === undefined ? {} : { effortWarning }),
  }
}
