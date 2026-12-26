import { isSameOrInside, movePath } from '../lib/files.ts'

/** Tab id of a chat-preset editor. The id after the prefix is the preset id. */
export const PRESET_TAB_PREFIX = 'wb:preset:'

export function presetTabId(id: string): string {
  return `${PRESET_TAB_PREFIX}${id}`
}

export function presetIdOfTab(tab: string): string | undefined {
  return tab.startsWith(PRESET_TAB_PREFIX) ? tab.slice(PRESET_TAB_PREFIX.length) : undefined
}

/** Tab id of a plugin-registered custom tab (`folio:plugin:<pluginId>:<tabId>`). */
export const PLUGIN_TAB_PREFIX = 'folio:plugin:'

export function pluginTabId(pluginId: string, tabId: string): string {
  return `${PLUGIN_TAB_PREFIX}${pluginId}:${tabId}`
}

export function pluginTabKeyOf(tab: string): { pluginId: string; tabId: string } | undefined {
  if (!tab.startsWith(PLUGIN_TAB_PREFIX)) return undefined
  const rest = tab.slice(PLUGIN_TAB_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0 || sep === rest.length - 1) return undefined
  return { pluginId: rest.slice(0, sep), tabId: rest.slice(sep + 1) }
}

export interface EditorGroup {
  id: number
  tabs: string[]
  active: string | null
}

/** Server persistence shape (`recoveryTabsSchema`): `activeGroup` is a 0-based array index. */
export interface PersistedEditorTabs {
  groups: { tabs: string[]; active: string | null }[]
  activeGroup: number
}

/** Converts runtime editor groups (arbitrary `id`s) to persisted 0-based array indices. */
export function toRecoveryTabs(state: EditorGroupsState): PersistedEditorTabs {
  const index = state.groups.findIndex(g => g.id === state.activeGroup)
  return {
    groups: state.groups.map(g => ({ tabs: [...g.tabs], active: g.active })),
    activeGroup: index >= 0 ? index : 0,
  }
}

/** Hydrates persisted recovery tabs (0-based `activeGroup` index) into runtime editor groups. */
export function fromRecoveryTabs(raw: unknown): EditorGroupsState {
  if (typeof raw !== 'object' || raw === null) return initialEditorGroups
  const value = raw as { groups?: unknown; activeGroup?: unknown }
  if (!Array.isArray(value.groups) || value.groups.length < 1 || value.groups.length > MAX_GROUPS) return initialEditorGroups
  const seen = new Set<string>()
  const groups: EditorGroup[] = []
  for (const [index, g] of value.groups.entries()) {
    const candidate = g as { tabs?: unknown; active?: unknown }
    if (!Array.isArray(candidate.tabs)) return initialEditorGroups
    const tabs: string[] = []
    for (const tab of candidate.tabs) {
      if (typeof tab !== 'string' || tab === '' || tab === 'folio:settings' || seen.has(tab)) continue
      seen.add(tab)
      tabs.push(tab)
    }
    const active = typeof candidate.active === 'string' && tabs.includes(candidate.active) ? candidate.active : (tabs[0] ?? null)
    groups.push({ id: index + 1, tabs, active })
  }
  const activeIndex =
    typeof value.activeGroup === 'number' && Number.isInteger(value.activeGroup) && value.activeGroup >= 0 && value.activeGroup < groups.length
      ? value.activeGroup
      : 0
  return normalize({ groups, activeGroup: (groups[activeIndex] as EditorGroup).id, nextId: groups.length + 1 })
}

/** One or two editor groups (split view). A tab lives in exactly one group. */
export interface EditorGroupsState {
  groups: EditorGroup[]
  activeGroup: number
  nextId: number
}

export type EditorAction =
  | { type: 'open'; tab: string; group?: number }
  | { type: 'activate'; tab: string }
  | { type: 'focusGroup'; group: number }
  | { type: 'close'; tab: string }
  | { type: 'split' }
  | { type: 'unsplit' }
  | { type: 'moveToOther'; tab: string }
  | { type: 'rename'; from: string; to: string }
  | { type: 'closeUnder'; path: string }
  | { type: 'closeAll' }
  | { type: 'replace'; state: EditorGroupsState }

export const MAX_GROUPS = 2

export const initialEditorGroups: EditorGroupsState = {
  groups: [{ id: 1, tabs: [], active: null }],
  activeGroup: 1,
  nextId: 2,
}

export function findTab(state: EditorGroupsState, tab: string): EditorGroup | undefined {
  return state.groups.find(g => g.tabs.includes(tab))
}

export function activeTabOf(state: EditorGroupsState): string | null {
  return state.groups.find(g => g.id === state.activeGroup)?.active ?? null
}

/** Every open tab, in group order. */
export function allTabs(state: EditorGroupsState): string[] {
  return state.groups.flatMap(g => g.tabs)
}

/** The tab to show after `tab` leaves `tabs` while it was active: the right neighbour, else the left one. */
function neighbour(tabs: readonly string[], tab: string): string | null {
  const i = tabs.indexOf(tab)
  return tabs[i + 1] ?? tabs[i - 1] ?? null
}

/**
 * Drops empty groups while split (the last one is kept) and repairs `activeGroup`. `split` itself
 * does not call this: the empty group it creates stays until something is opened in it or
 * another change happens, and a group emptied by closing its last tab disappears at once.
 */
function normalize(state: EditorGroupsState): EditorGroupsState {
  let groups = state.groups
  if (groups.length > 1) {
    const nonEmpty = groups.filter(g => g.tabs.length > 0)
    groups = nonEmpty.length > 0 ? nonEmpty : [groups[0] as EditorGroup]
  }
  const activeGroup = groups.some(g => g.id === state.activeGroup) ? state.activeGroup : (groups[0] as EditorGroup).id
  return groups === state.groups && activeGroup === state.activeGroup ? state : { ...state, groups, activeGroup }
}

function removeFrom(group: EditorGroup, tab: string): EditorGroup {
  const tabs = group.tabs.filter(t => t !== tab)
  return { ...group, tabs, active: group.active === tab ? neighbour(group.tabs, tab) : group.active }
}

export function editorGroupsReducer(state: EditorGroupsState, action: EditorAction): EditorGroupsState {
  switch (action.type) {
    case 'open': {
      const existing = findTab(state, action.tab)
      if (existing !== undefined) {
        if (state.activeGroup === existing.id && existing.active === action.tab) return state
        return {
          ...state,
          activeGroup: existing.id,
          groups: state.groups.map(g => (g.id === existing.id ? { ...g, active: action.tab } : g)),
        }
      }
      const target = state.groups.some(g => g.id === action.group) ? (action.group as number) : state.activeGroup
      return {
        ...state,
        activeGroup: target,
        groups: state.groups.map(g => (g.id === target ? { ...g, tabs: [...g.tabs, action.tab], active: action.tab } : g)),
      }
    }
    case 'activate': {
      const group = findTab(state, action.tab)
      if (group === undefined) return state
      if (state.activeGroup === group.id && group.active === action.tab) return state
      return { ...state, activeGroup: group.id, groups: state.groups.map(g => (g.id === group.id ? { ...g, active: action.tab } : g)) }
    }
    case 'focusGroup':
      if (state.activeGroup === action.group) return state
      return state.groups.some(g => g.id === action.group) ? { ...state, activeGroup: action.group } : state
    case 'close': {
      const group = findTab(state, action.tab)
      if (group === undefined) return state
      return normalize({ ...state, groups: state.groups.map(g => (g.id === group.id ? removeFrom(g, action.tab) : g)) })
    }
    case 'split': {
      if (state.groups.length >= MAX_GROUPS) return state
      const current = state.groups.find(g => g.id === state.activeGroup) as EditorGroup
      const id = state.nextId
      // With several tabs the active one moves to the new group; a lone tab stays and the new group starts empty.
      const moving = current.tabs.length > 1 ? current.active : null
      const first = moving === null ? current : removeFrom(current, moving)
      const second: EditorGroup = { id, tabs: moving === null ? [] : [moving], active: moving }
      return { groups: [first, second], activeGroup: id, nextId: id + 1 }
    }
    case 'unsplit': {
      if (state.groups.length < 2) return state
      const [first, second] = state.groups as [EditorGroup, EditorGroup]
      const activeWasSecond = state.activeGroup === second.id
      const tabs = [...first.tabs, ...second.tabs.filter(t => !first.tabs.includes(t))]
      const active = activeWasSecond ? (second.active ?? first.active) : first.active
      return { ...state, groups: [{ ...first, tabs, active: active ?? tabs[0] ?? null }], activeGroup: first.id }
    }
    case 'moveToOther': {
      const from = findTab(state, action.tab)
      if (from === undefined) return state
      if (state.groups.length < 2) {
        // Splitting only makes sense with something left behind; a lone tab cannot move away from itself.
        if (from.tabs.length < 2) return state
        const id = state.nextId
        const rest = removeFrom(from, action.tab)
        return { groups: [rest, { id, tabs: [action.tab], active: action.tab }], activeGroup: id, nextId: id + 1 }
      }
      const to = state.groups.find(g => g.id !== from.id) as EditorGroup
      return normalize({
        ...state,
        activeGroup: to.id,
        groups: state.groups.map(g => {
          if (g.id === from.id) return removeFrom(g, action.tab)
          return { ...g, tabs: [...g.tabs, action.tab], active: action.tab }
        }),
      })
    }
    case 'rename': {
      const rename = (tab: string): string => (tab.startsWith('wb:preset:') ? tab : movePath(tab, action.from, action.to))
      return {
        ...state,
        groups: state.groups.map(g => ({ ...g, tabs: g.tabs.map(rename), active: g.active === null ? null : rename(g.active) })),
      }
    }
    case 'closeAll':
      return normalize({
        ...state,
        groups: state.groups.map(group => ({ ...group, tabs: [], active: null })),
      })
    case 'closeUnder': {
      const gone = (tab: string): boolean => !tab.startsWith('wb:preset:') && isSameOrInside(tab, action.path)
      return normalize({
        ...state,
        groups: state.groups.map(g => {
          const tabs = g.tabs.filter(t => !gone(t))
          const active = g.active !== null && gone(g.active) ? (tabs[Math.min(g.tabs.indexOf(g.active), tabs.length - 1)] ?? null) : g.active
          return { ...g, tabs, active }
        }),
      })
    }
    case 'replace':
      return normalize(action.state)
  }
}

/** Validates what was saved in localStorage; anything unexpected yields the empty state. */
export function parseEditorGroups(raw: unknown): EditorGroupsState {
  if (typeof raw !== 'object' || raw === null) return initialEditorGroups
  const value = raw as { groups?: unknown; activeGroup?: unknown }
  if (!Array.isArray(value.groups) || value.groups.length < 1 || value.groups.length > MAX_GROUPS) return initialEditorGroups
  const seen = new Set<string>()
  const groups: EditorGroup[] = []
  for (const [index, g] of value.groups.entries()) {
    const candidate = g as { tabs?: unknown; active?: unknown }
    if (!Array.isArray(candidate.tabs)) return initialEditorGroups
    const tabs: string[] = []
    for (const tab of candidate.tabs) {
      if (typeof tab !== 'string' || tab === '' || tab === 'folio:settings' || seen.has(tab)) continue
      seen.add(tab)
      tabs.push(tab)
    }
    const active = typeof candidate.active === 'string' && tabs.includes(candidate.active) ? candidate.active : (tabs[0] ?? null)
    groups.push({ id: index + 1, tabs, active })
  }
  const activeGroup = typeof value.activeGroup === 'number' && groups.some(g => g.id === value.activeGroup) ? value.activeGroup : 1
  return normalize({ groups, activeGroup, nextId: groups.length + 1 })
}
