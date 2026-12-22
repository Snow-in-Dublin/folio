import type { Settings } from '@folio/shared'

export type SettingsScope = 'user' | 'workspace'

/** Where the backend command in effect came from. `cli` means the settings page should say it was given on the command line. A workspace file cannot supply it. */
export type BackendCommandSource = 'cli' | 'user' | 'default'

export interface SettingsError {
  scope: SettingsScope
  message: string
}

/** `settings/get` and `settings/set`. `user` and `workspace` are each file; `effective` is the merge. */
export interface SettingsView {
  user: Settings
  workspace: Settings
  effective: Settings
  sources: { backendCommand: BackendCommandSource; driver?: BackendCommandSource }
  /** Resolved driver id (`codex`, `agy`, or explicit `mock`). */
  driverId?: string
  /** True when user settings still contain a legacy `backend.command` without an explicit driver selection. */
  legacyCommandPresent?: boolean
  /** True when a Whisper-compatible ASR API key is stored in user settings (the key itself is never returned). */
  asrApiKeyConfigured?: boolean
  /** A file that could not be parsed. That file counts as empty; the server keeps running. */
  errors: SettingsError[]
  /** `backend.driver`, `backend.agyPath`, `backend.command`, or `privacy` differs from the running backend. Nothing restarts on its own. */
  restartRequired: boolean
}
