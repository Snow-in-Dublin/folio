/**
 * Browser <-> server protocol types. Type-only imports: the runtime part of
 * `@folio/server/gateway` (zod schemas) stays out of the web bundle.
 */
import type {
  BackendState,
  ClientMessage,
  FsChange,
  FsConflictData,
  FsEntry,
  FsFile,
  FsWatchStatusMessage,
  GatewayError,
  GatewayMethod,
  GatewayParams,
  GatewayRequest,
  GatewayResult,
  HelloMessage,
  HistoryChangedMessage,
  HomeHelloMessage,
  MessageAbandonedMessage,
  NoteJobUpdatedMessage,
  PermissionRequestMessage,
  PermissionResolvedMessage,
  PromptAcceptedMessage,
  ReviewProposalMessage,
  ReviewResolvedMessage,
  ServerMessage,
  SessionUpdateMessage,
  StaleWorkspaceData,
  WorkspaceStamp,
} from '@folio/server/gateway'

export { GATEWAY_PROTOCOL_VERSION } from '@folio/server/gateway'
export type {
  BackendState,
  ClientMessage,
  FsChange,
  FsConflictData,
  FsEntry,
  FsFile,
  FsWatchStatusMessage,
  GatewayError,
  GatewayMethod,
  GatewayParams,
  GatewayResult,
  HelloMessage,
  HistoryChangedMessage,
  HomeHelloMessage,
  MessageAbandonedMessage,
  NoteJobUpdatedMessage,
  PermissionRequestMessage,
  PermissionResolvedMessage,
  PromptAcceptedMessage,
  ReviewProposalMessage,
  ReviewResolvedMessage,
  ServerMessage,
  SessionUpdateMessage,
  StaleWorkspaceData,
  WorkspaceStamp,
}
export type ReviewProposal = ReviewProposalMessage['proposal']

// ACP payload types, derived from the gateway messages so the web package needs no ACP SDK dependency.
export type SessionUpdate = SessionUpdateMessage['update']
export type ToolCallUpdate = PermissionRequestMessage['toolCall']
export type PermissionOption = PermissionRequestMessage['options'][number]
export type ToolContent = NonNullable<ToolCallUpdate['content']>[number]
export type ToolKind = NonNullable<ToolCallUpdate['kind']>
export type ToolStatus = NonNullable<ToolCallUpdate['status']>
export type ConfigOption = GatewayResult<'session/new'>['configOptions'][number]
export type StopReason = GatewayResult<'session/prompt'>['stopReason']

/** WebSocket endpoint of the gateway (`GATEWAY_PATH` in the server package). */
export const GATEWAY_PATH = '/ws'

/** Client messages that are not request/response pairs. */
export type FireAndForget = Exclude<ClientMessage, GatewayRequest>

export type ConnectionState = 'connecting' | 'open' | 'closed'

/** Error codes the client itself adds on top of the server's. */
export type ClientErrorCode = GatewayError['code'] | 'disconnected'

export class GatewayRequestError extends Error {
  override readonly name = 'GatewayRequestError'
  readonly code: ClientErrorCode
  readonly data: unknown

  constructor(code: ClientErrorCode, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}
