import { PRESET_CONFIG_ID } from '@folio/protocol'
import type { ConfigOption } from '../gateway/types.ts'

export interface SelectChoice {
  value: string
  name: string
  description: string | null
}

export interface SelectOption {
  id: string
  name: string
  category?: string
  currentValue: string
  /** Groups are flattened: the UI shows one list. */
  choices: SelectChoice[]
}

/** Session config id fallbacks when `category` is absent (ACP v1 / legacy backends). */
export const MODEL_CONFIG_ID = 'model'
export const EFFORT_CONFIG_ID = 'reasoning_effort'

type RawOption = {
  id?: unknown
  configId?: unknown
  name?: unknown
  category?: unknown
  type?: unknown
  currentValue?: unknown
  options?: unknown
}

function optionIdOf(option: RawOption): string | undefined {
  if (typeof option.configId === 'string' && option.configId !== '') return option.configId
  if (typeof option.id === 'string' && option.id !== '') return option.id
  return undefined
}

function toSelectOption(option: RawOption): SelectOption | undefined {
  const id = optionIdOf(option)
  if (id === undefined || option.type !== 'select' || !Array.isArray(option.options)) return undefined
  const choices: SelectChoice[] = []
  for (const entry of option.options) {
    if (typeof entry !== 'object' || entry === null) continue
    const rec = entry as Record<string, unknown>
    if ('group' in rec && Array.isArray(rec['options'])) {
      for (const inner of rec['options']) {
        if (typeof inner !== 'object' || inner === null) continue
        const i = inner as Record<string, unknown>
        if (typeof i['value'] === 'string' && typeof i['name'] === 'string') {
          choices.push({ value: i['value'], name: i['name'], description: typeof i['description'] === 'string' ? i['description'] : null })
        }
      }
    } else if (typeof rec['value'] === 'string' && typeof rec['name'] === 'string') {
      choices.push({ value: rec['value'], name: rec['name'], description: typeof rec['description'] === 'string' ? rec['description'] : null })
    }
  }
  return {
    id,
    name: typeof option.name === 'string' ? option.name : id,
    ...(typeof option.category === 'string' ? { category: option.category } : {}),
    currentValue: typeof option.currentValue === 'string' ? option.currentValue : '',
    choices,
  }
}

/** One select matched by `configId`/`id` (supports both ACP v2 `configId` and v1 `id`, groups flattened). */
export function selectOption(options: readonly ConfigOption[], id: string): SelectOption | undefined {
  for (const raw of options as readonly RawOption[]) {
    if (optionIdOf(raw) === id && raw.type === 'select') return toSelectOption(raw)
  }
  return undefined
}

/** Matches a select option by ACP v2 `category` first, then falls back to `fallbackId`. */
export function selectByCategory(options: readonly ConfigOption[], category: string, fallbackId?: string): SelectOption | undefined {
  for (const raw of options as readonly RawOption[]) {
    if (raw.category === category && raw.type === 'select') return toSelectOption(raw)
  }
  return fallbackId === undefined ? undefined : selectOption(options, fallbackId)
}

/** The session's learning preset drop-down (`_preset` category or `id: "preset"`). Never maps `mode`! */
export function presetSelect(options: readonly ConfigOption[]): SelectOption | undefined {
  return selectByCategory(options, '_preset', PRESET_CONFIG_ID)
}

/** The session's model drop-down (`category: "model"` or fallback `id: "model"`). */
export function modelSelect(options: readonly ConfigOption[]): SelectOption | undefined {
  return selectByCategory(options, 'model', MODEL_CONFIG_ID)
}

/** The session's reasoning-effort drop-down (`category: "thought_level"` or fallback `id: "reasoning_effort"`). */
export function effortSelect(options: readonly ConfigOption[]): SelectOption | undefined {
  return selectByCategory(options, 'thought_level', EFFORT_CONFIG_ID)
}

export function currentPresetName(options: readonly ConfigOption[]): string | undefined {
  const select = presetSelect(options)
  return select?.choices.find(c => c.value === select.currentValue)?.name
}

export function currentModelName(options: readonly ConfigOption[]): string | undefined {
  const select = modelSelect(options)
  return select?.choices.find(c => c.value === select.currentValue)?.name
}

/**
 * Reports image capability from explicit capability flags rather than guessing
 * from `description === 'image'`. Falls back to optional explicit `regionScreenshot`.
 */
export function modelAcceptsImage(_options: readonly ConfigOption[], regionScreenshot?: boolean): boolean {
  return regionScreenshot === true
}
