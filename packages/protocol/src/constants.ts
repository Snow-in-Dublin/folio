/**
 * Names and URIs of the Folio AI extension protocol v0.
 *
 * ACP custom methods MUST be spelled with the leading underscore: the SDK does
 * not add it. All Folio extensions live under `_folio/`.
 */

/** Extension protocol version, advertised in `agentCapabilities._meta.folio.version`. */
export const FOLIO_PROTOCOL_VERSION = 'v0' as const

/** ACP protocol version the workbench speaks (stable v1 only). */
export const ACP_PROTOCOL_VERSION = 1 as const

/** Key under which Folio data lives in any ACP `_meta` object. */
export const FOLIO_META_KEY = 'folio' as const

/** Requests sent by Folio to the AI backend. */
export const FOLIO_METHODS = {
  complete: '_folio/complete',
  task: '_folio/task',
  transcribe: '_folio/transcribe',
  ocr: '_folio/ocr',
  presetsList: '_folio/presets/list',
  presetsGet: '_folio/presets/get',
  modelsList: '_folio/models/list',
  rolesSet: '_folio/roles/set',
} as const

/** Notifications sent by the AI backend to the workbench. */
export const FOLIO_NOTIFICATIONS = {
  completeDelta: '_folio/complete/delta',
  taskProgress: '_folio/task/progress',
  messageAbandoned: '_folio/message/abandoned',
} as const

/**
 * Cancelling an in-flight request (JSON-RPC level, not workbench specific).
 * The ACP SDK sends it when the `signal` passed in the request options aborts.
 */
export const CANCEL_REQUEST_METHOD = '$/cancel_request' as const

export type WbMethodName = (typeof FOLIO_METHODS)[keyof typeof FOLIO_METHODS]
export type WbNotificationName = (typeof FOLIO_NOTIFICATIONS)[keyof typeof FOLIO_NOTIFICATIONS]

export const FOLIO_METHOD_NAMES = Object.values(FOLIO_METHODS) as readonly WbMethodName[]
export const FOLIO_NOTIFICATION_NAMES = Object.values(FOLIO_NOTIFICATIONS) as readonly WbNotificationName[]

/** URI of the hidden reader-position block attached to every `session/prompt` (§3.2). */
export const READER_CONTEXT_URI = 'folio://context/reader' as const

/** `session/set_config_option` id and category of the preset drop-down (§3.2). */
export const PRESET_CONFIG_ID = 'preset' as const
export const PRESET_CONFIG_CATEGORY = '_preset' as const
