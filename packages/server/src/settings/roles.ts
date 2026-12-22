import { MODEL_ROLES } from '@folio/protocol'
import type { ModelRole } from '@folio/protocol'
import type { ModelRoleMap, Settings } from '@folio/shared'

export interface ResolveRoleModelOptions {
  readonly driverId: string
  readonly role: ModelRole
  readonly explicit?: string
  readonly presetModel?: string
  readonly settings?: Settings
}

function isModelRole(value: string): value is ModelRole {
  return (MODEL_ROLES as readonly string[]).includes(value)
}

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function readRole(map: ModelRoleMap | undefined, role: ModelRole): string | undefined {
  if (map === undefined || !Object.prototype.hasOwnProperty.call(map, role)) return undefined
  return clean(map[role])
}

function readDriverRoles(settings: Settings | undefined, driverId: string): ModelRoleMap | undefined {
  const all = settings?.driverRoles
  if (all === undefined || !Object.prototype.hasOwnProperty.call(all, driverId)) return undefined
  return all[driverId]
}

/**
 * Resolves the model ID to pass to the active driver without parsing or splitting on `/`.
 * Model IDs are treated strictly as opaque strings, and no provider-specific default is injected.
 *
 * Priority:
 * 1. `explicit` (opaque model ID from caller)
 * 2. `presetModel` (if it names a role, resolve via driverRoles then legacy modelRoles; else opaque ID)
 * 3. `settings.driverRoles[driverId][role]`
 * 4. `settings.modelRoles[role]` (legacy fallback)
 * 5. `undefined`
 */
export function resolveRoleModel(options: ResolveRoleModelOptions): string | undefined {
  const explicit = clean(options.explicit)
  if (explicit !== undefined) return explicit

  const driverMap = readDriverRoles(options.settings, options.driverId)
  const legacyMap = options.settings?.modelRoles

  const presetModel = clean(options.presetModel)
  if (presetModel !== undefined) {
    if (isModelRole(presetModel)) {
      const fromPresetRole = readRole(driverMap, presetModel) ?? readRole(legacyMap, presetModel)
      if (fromPresetRole !== undefined) return fromPresetRole
    } else {
      return presetModel
    }
  }

  return readRole(driverMap, options.role) ?? readRole(legacyMap, options.role)
}
