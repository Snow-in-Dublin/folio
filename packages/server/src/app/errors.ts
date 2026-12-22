/** The AI backend is not running, or went away under a pending call. */
export class BackendUnavailableError extends Error {
  override readonly name = 'BackendUnavailableError'
}

/** A request the AI backend cannot serve because the capability is missing. */
export class UnsupportedError extends Error {
  override readonly name = 'UnsupportedError'
}

/** The backend answered, but not in the shape the protocol says. */
export class BackendProtocolError extends Error {
  override readonly name = 'BackendProtocolError'
}

export type TaskErrorCode =
  | 'unsupported'
  | 'invalid_params'
  | 'invalid_output'
  | 'cancelled'
  | 'auth'
  | 'permission'
  | 'quota'
  | 'unknown'
  | 'unavailable'

export class TaskError extends Error {
  override readonly name = 'TaskError'
  readonly code: TaskErrorCode
  readonly retryable: boolean

  constructor(code: TaskErrorCode, message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.code = code
    this.retryable = options?.retryable ?? code === 'invalid_output'
  }
}
