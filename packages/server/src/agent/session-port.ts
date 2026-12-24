import type { GatewayParams, GatewayResult } from '../gateway.ts'

export interface PromptAcceptedHook {
  onAccepted?(messageId: string): void
}

export interface AgentSessionPort {
  create(params: GatewayParams<'session/new'>): Promise<GatewayResult<'session/new'>>
  list(): Promise<GatewayResult<'session/list'>>
  load(sessionId: string, options?: { replayFrom?: { type: 'start' } }): Promise<GatewayResult<'session/load'> & { incompleteReplay?: boolean; replayedHistory?: boolean }>
  prompt(params: GatewayParams<'session/prompt'> & { submissionId?: string }, hooks?: PromptAcceptedHook): Promise<GatewayResult<'session/prompt'>>
  configure(params: GatewayParams<'session/set_config_option'>): Promise<GatewayResult<'session/set_config_option'>>
  cancel(sessionId: string): Promise<void>
  close?(sessionId: string): Promise<void>
  delete?(sessionId: string): Promise<void>
}
