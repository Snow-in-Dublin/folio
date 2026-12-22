export type SettingsSection =
  | 'backend'
  | 'workspace'
  | 'roles'
  | 'approval'
  | 'presets'
  | 'plugins'
  | 'shortcuts'
  | 'about'

/** Canonical settings sections (all implemented; zero placeholder stubs). */
export const ACTIVE_SECTIONS: readonly SettingsSection[] = [
  'backend',
  'workspace',
  'roles',
  'approval',
  'presets',
  'plugins',
  'shortcuts',
  'about',
]

export const SETTINGS_SECTIONS: readonly SettingsSection[] = ACTIVE_SECTIONS
