import { readJson, writeJson } from '../lib/storage.ts'
import type { KeyValueStore } from '../lib/storage.ts'

export type ActivityId = 'explorer' | 'library' | 'search' | 'presets' | 'settings'
export const ACTIVITIES: readonly ActivityId[] = ['explorer', 'library', 'search', 'presets', 'settings']

export interface LayoutState {
  activity: ActivityId
  sideOpen: boolean
  /** px */
  sideWidth: number
  agentOpen: boolean
  /** px */
  agentWidth: number
  /** Share of the editor area the first group gets while the editor is split. */
  splitRatio: number
}

/** Pane size limits in px (ratio for the split). Defaults leave room for split view on 1366×768. */
export const LAYOUT_LIMITS = {
  side: { min: 180, max: 520, default: 224 },
  agent: { min: 280, max: 640, default: 340 },
  split: { min: 0.2, max: 0.8, default: 0.5 },
} as const

export const defaultLayout: LayoutState = {
  activity: 'explorer',
  sideOpen: true,
  sideWidth: LAYOUT_LIMITS.side.default,
  agentOpen: true,
  agentWidth: LAYOUT_LIMITS.agent.default,
  splitRatio: LAYOUT_LIMITS.split.default,
}

export const LAYOUT_KEY = 'wb.layout.v1'
export const TABS_KEY = 'wb.tabs.v1'

export function tabsStorageKey(workspaceId: string | null | undefined): string {
  return workspaceId ? `${TABS_KEY}.${workspaceId}` : TABS_KEY
}

export const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? clamp(value, min, max) : fallback
}

/** Turns whatever was in localStorage into a valid layout (unknown fields dropped, numbers clamped). */
export function sanitizeLayout(raw: unknown): LayoutState {
  if (typeof raw !== 'object' || raw === null) return defaultLayout
  const v = raw as Record<string, unknown>
  const { side, agent, split } = LAYOUT_LIMITS
  return {
    activity: ACTIVITIES.includes(v['activity'] as ActivityId) ? (v['activity'] as ActivityId) : defaultLayout.activity,
    sideOpen: typeof v['sideOpen'] === 'boolean' ? v['sideOpen'] : defaultLayout.sideOpen,
    sideWidth: num(v['sideWidth'], side.default, side.min, side.max),
    agentOpen: typeof v['agentOpen'] === 'boolean' ? v['agentOpen'] : defaultLayout.agentOpen,
    agentWidth: num(v['agentWidth'], agent.default, agent.min, agent.max),
    splitRatio: num(v['splitRatio'], split.default, split.min, split.max),
  }
}

export function loadLayout(store?: KeyValueStore): LayoutState {
  return sanitizeLayout(store === undefined ? readJson(LAYOUT_KEY) : readJson(LAYOUT_KEY, store))
}

export function saveLayout(layout: LayoutState, store?: KeyValueStore): void {
  if (store === undefined) writeJson(LAYOUT_KEY, layout)
  else writeJson(LAYOUT_KEY, layout, store)
}

export type LayoutAction =
  /** Clicking the active activity again hides the side panel, like VS Code. */
  | { type: 'activity'; activity: ActivityId }
  /** Opens an activity without toggling the side panel closed when it is already showing. */
  | { type: 'showActivity'; activity: ActivityId }
  | { type: 'toggleSide' }
  | { type: 'toggleAgent' }
  /** Narrow viewports collapse the side and agent panes; the user can open them again. */
  | { type: 'fitViewport'; width: number }
  | { type: 'sideWidth'; width: number }
  | { type: 'agentWidth'; width: number }
  | { type: 'splitRatio'; ratio: number }
  /** Restores desktop layout from server recovery state without overwriting a narrow viewport collapse. */
  | { type: 'hydrateDesktop'; layout: LayoutState }

export function layoutReducer(state: LayoutState, action: LayoutAction): LayoutState {
  const { side, agent, split } = LAYOUT_LIMITS
  switch (action.type) {
    case 'activity':
      if (state.activity === action.activity) return { ...state, sideOpen: !state.sideOpen }
      return { ...state, activity: action.activity, sideOpen: true }
    case 'showActivity':
      if (state.activity === action.activity && state.sideOpen) return state
      return { ...state, activity: action.activity, sideOpen: true }
    case 'toggleSide':
      return { ...state, sideOpen: !state.sideOpen }
    case 'toggleAgent':
      return { ...state, agentOpen: !state.agentOpen }
    case 'fitViewport':
      return {
        ...state,
        agentOpen: action.width < 1100 ? false : state.agentOpen,
        sideOpen: action.width < 800 ? false : state.sideOpen,
      }
    case 'sideWidth':
      return { ...state, sideWidth: clamp(Math.round(action.width), side.min, side.max) }
    case 'agentWidth':
      return { ...state, agentWidth: clamp(Math.round(action.width), agent.min, agent.max) }
    case 'splitRatio':
      return { ...state, splitRatio: clamp(action.ratio, split.min, split.max) }
    case 'hydrateDesktop':
      return action.layout
  }
}


export interface ViewportLayout {
  desktop: LayoutState
  current: LayoutState
  width: number
}

export function fitLayout(desktop: LayoutState, width: number): ViewportLayout {
  return { desktop, width, current: width >= 1100 ? desktop : layoutReducer(desktop, { type: 'fitViewport', width }) }
}

export function viewportReducer(state: ViewportLayout, action: LayoutAction): ViewportLayout {
  if (action.type === 'hydrateDesktop') {
    return fitLayout(action.layout, state.width)
  }
  if (action.type === 'fitViewport') {
    const band = (width: number) => width < 800 ? 0 : width < 1100 ? 1 : 2
    return band(action.width) === band(state.width) ? state : fitLayout(state.desktop, action.width)
  }
  const current = layoutReducer(state.current, action)
  return { ...state, current, desktop: state.width >= 1100 ? current : state.desktop }
}

// The handle has zero layout width. Only the first slot's 1px border takes space.
export function splitGeometry(width: number, ratio: number) {
  const available = Math.max(0, width - 1)
  const min = Math.max(LAYOUT_LIMITS.split.min, 360 / Math.max(1, available))
  const max = Math.min(LAYOUT_LIMITS.split.max, 1 - min)
  const canFit = min <= max
  const fits = ratio >= min && ratio <= max
  const effectiveRatio = canFit ? clamp(ratio, min, max) : ratio
  return { available, min, max, fits, canFit, effectiveRatio }
}

/** Chooses a pane to auto-collapse before splitting so split view avoids silent compact mode. */
export function choosePaneToCollapseForSplit(mainWidth: number, layout: LayoutState): 'side' | 'agent' | null {
  if (mainWidth <= 0 || splitGeometry(mainWidth, layout.splitRatio).canFit) return null
  if (layout.sideOpen && splitGeometry(mainWidth + layout.sideWidth, layout.splitRatio).canFit) return 'side'
  if (layout.agentOpen) return 'agent'
  return null
}
