export type WorkspaceErrorCode =
  | 'invalid_path'
  | 'outside_workspace'
  | 'not_found'
  | 'exists'
  | 'not_a_file'
  | 'not_a_directory'
  | 'not_empty'
  | 'too_large'
  | 'conflict'
  | 'read_only'
  | 'unsupported'
  | 'stale_workspace'

export class WorkspaceError extends Error {
  override readonly name = 'WorkspaceError'
  readonly code: WorkspaceErrorCode
  readonly data?: unknown
  constructor(code: WorkspaceErrorCode, message: string, data?: unknown) {
    super(message)
    this.code = code
    this.data = data
  }
}
