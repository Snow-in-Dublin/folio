import { FOLIO_METHODS } from '@folio/protocol'
import type { SettingsStore } from '../settings/settings-store.ts'
import type { SettingsView } from '../settings/settings-types.ts'
import type { AiBackendOptions } from './ai-backend.ts'

type ReadyClient = Parameters<NonNullable<AiBackendOptions['onReady']>>[0]

/**
 * Sends the configured model roles to a backend that has just started. Roles of the active driver win
 * over the general ones. A rejection is shown in the settings view and does not stop the backend.
 */
export async function sendModelRoles(
  client: ReadyClient,
  driverId: string | undefined,
  view: SettingsView,
  settings: Pick<SettingsStore, 'noteRoleError'>,
  log: (message: string) => void,
): Promise<void> {
  const driverRoles = driverId === undefined ? undefined : view.effective.driverRoles?.[driverId]
  const roles = { ...view.effective.modelRoles, ...driverRoles }
  if (Object.keys(roles).length === 0) return
  try {
    await client.wb(FOLIO_METHODS.rolesSet, { roles })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const listed = Object.entries(roles).map(([role, model]) => `${role}=${model}`).join(', ')
    const fromWorkspace = view.workspace.driverRoles?.[driverId ?? ''] !== undefined || view.workspace.modelRoles !== undefined
    log(`model roles rejected (${listed}): ${message}`)
    settings.noteRoleError({
      scope: fromWorkspace ? 'workspace' : 'user',
      message: `模型角色无法应用（${listed}）：${message}`,
    })
  }
}
