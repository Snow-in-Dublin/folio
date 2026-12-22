import { GatewayRequestError } from '../gateway/types.ts'
import { getLocale, t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'

const KEYS: Record<string, MessageKey> = {
  invalid_path: 'error.invalid_path',
  outside_workspace: 'error.outside_workspace',
  not_found: 'error.not_found',
  exists: 'error.exists',
  not_a_file: 'error.not_a_file',
  not_a_directory: 'error.not_a_directory',
  not_empty: 'error.not_empty',
  too_large: 'error.too_large',
  conflict: 'error.conflict',
  stale_workspace: 'error.stale_workspace',
  read_only: 'error.read_only',
  not_a_video: 'error.not_a_video',
  corrupt: 'error.corrupt',
  not_ready: 'error.not_ready',
  busy: 'error.busy',
  untrusted: 'error.untrusted',
  backend_unavailable: 'error.backend_unavailable',
  unsupported: 'error.unsupported',
  cancelled: 'error.cancelled',
  backend_error: 'error.backend_error',
  disconnected: 'error.disconnected',
  invalid_params: 'error.invalid_params',
  invalid_message: 'error.invalid_params',
  unknown_method: 'error.invalid_params',
  internal: 'error.internal',
}

/** Codes where the server's own message adds something the translated text does not say. */
const WITH_DETAIL = new Set(['backend_error', 'invalid_params', 'unsupported', 'backend_unavailable', 'read_only'])

/** Known English backend capability errors mapped to clear Chinese explanations. */
const UNSUPPORTED_MESSAGES: Record<string, MessageKey> = {
  'the AI backend does not support model listing': 'error.unsupported.models',
}

/** A short localized sentence for an error from the gateway (or any other thrown value). */
export function describeError(error: unknown): string {
  const colon = getLocale() === 'en-US' ? ': ' : '：'
  if (error instanceof GatewayRequestError) {
    if (error.code === 'unsupported') {
      const known = UNSUPPORTED_MESSAGES[error.message]
      if (known !== undefined) return t(known)
      if (/newer|version|format|schema|manifest/i.test(error.message)) {
        return error.message !== '' ? `${t('error.unsupportedVersion')}${colon}${error.message}` : t('error.unsupportedVersion')
      }
      return error.message !== '' ? `${t('error.unsupported')}${colon}${error.message}` : t('error.unsupported')
    }
    const key = KEYS[error.code]
    const base = key === undefined ? t('error.generic') : t(key)
    return WITH_DETAIL.has(error.code) && error.message !== '' ? `${base}${colon}${error.message}` : base
  }
  return error instanceof Error && error.message !== '' ? error.message : t('error.generic')
}
