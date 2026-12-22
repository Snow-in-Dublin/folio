import { RequestError } from '@agentclientprotocol/sdk'
import { RequestError as RequestErrorV2 } from '@agentclientprotocol/sdk/experimental/v2'
import { MaterialParseError, MaterialVersionError } from '@folio/shared'
import { BackendProtocolError, BackendUnavailableError, TaskError, UnsupportedError } from '../app/errors.ts'
import { ConversationConflictError, ConversationCorruptError, ConversationValidationError } from '../conversations/service.ts'
import type { GatewayError, GatewayErrorCode } from '../gateway.ts'
import { MaterialStoreError } from '../media/materials.ts'
import { SettingsRejectedError } from '../settings/settings-store.ts'
import { UploadError } from '../uploads/service.ts'
import { HistoryConflictError, HistoryCorruptError } from '../workspace/history-store.ts'
import { WorkspaceSwitchError } from '../workspace/workspace-switch.ts'
import { WorkspaceError } from '../workspace/workspace.ts'
import { CancelledError, InvalidParamsError } from './service-routes.ts'

/** Converts anything thrown while serving a request into the error the browser sees. */
export function toGatewayError(error: unknown): GatewayError {
  if (error instanceof HistoryConflictError || error instanceof ConversationConflictError) {
    return { code: 'conflict', message: error.message, data: { currentRevision: error.currentRevision } }
  }
  if (error instanceof HistoryCorruptError || error instanceof ConversationCorruptError) {
    return { code: 'corrupt', message: error.message }
  }
  if (error instanceof ConversationValidationError) {
    return { code: 'invalid_params', message: error.message }
  }
  if (error instanceof UploadError) {
    const code: GatewayErrorCode =
      error.status === 404 ? 'not_found'
        : error.status === 409 ? 'conflict'
          : error.status === 403 ? 'outside_workspace'
            : 'invalid_params'
    return { code, message: error.message }
  }
  if (error instanceof WorkspaceError) {
    return { code: error.code, message: error.message, ...(error.data === undefined ? {} : { data: error.data }) }
  }
  if (error instanceof MaterialVersionError || error instanceof MaterialParseError) {
    return { code: error instanceof MaterialVersionError ? 'unsupported' : 'corrupt', message: error.message }
  }
  if (error instanceof MaterialStoreError) {
    return { code: error.code, message: error.message }
  }
  if (error instanceof TaskError) {
    if (error.code === 'cancelled') return { code: 'cancelled', message: error.message }
    if (error.code === 'unsupported') return { code: 'unsupported', message: error.message }
    if (error.code === 'invalid_params') return { code: 'invalid_params', message: error.message }
    if (error.code === 'unavailable') return { code: 'backend_unavailable', message: error.message }
    return { code: 'backend_error', message: error.message, data: { taskCode: error.code, retryable: error.retryable } }
  }
  if (error instanceof BackendUnavailableError) return { code: 'backend_unavailable', message: error.message }
  if (error instanceof UnsupportedError) return { code: 'unsupported', message: error.message }
  if (error instanceof CancelledError) return { code: 'cancelled', message: 'cancelled' }
  if (error instanceof WorkspaceSwitchError) {
    return { code: error.code === 'untrusted' ? 'untrusted' : error.code === 'busy' ? 'busy' : error.code, message: error.message }
  }
  if (error instanceof InvalidParamsError || error instanceof SettingsRejectedError) {
    return { code: 'invalid_params', message: error.message }
  }
  if (error instanceof RequestError || error instanceof RequestErrorV2) {
    if (error.code === -32800) return { code: 'cancelled', message: 'cancelled' }
    return { code: 'backend_error', message: error.message, data: { acpCode: error.code, acpData: error.data } }
  }
  if (error instanceof BackendProtocolError) return { code: 'backend_error', message: error.message }
  // Not ours: do not leak internals to the browser.
  return { code: 'internal', message: 'internal error' }
}
