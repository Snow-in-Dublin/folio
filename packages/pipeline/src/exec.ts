import { spawn, type ChildProcess } from 'node:child_process'

const DEFAULT_MAX = 8 * 1024 * 1024

/** Pids spawned by `execCommand` that have not exited. Tests assert this is empty after an abort. */
export const liveChildren = new Set<number>()

export class ExecError extends Error {
  override readonly name = 'ExecError'
  readonly stderr: string
  readonly code: string | number | undefined
  constructor(message: string, stderr: string, code?: string | number) {
    super(message)
    this.stderr = stderr
    this.code = code
  }
}

export interface ExecResult {
  stdout: Buffer
  stderr: string
  /** Extra stdout pipes (`stdio` index 3 and up), in order. */
  extra: Buffer[]
}

export interface ExecOptions {
  timeoutMs: number
  signal?: AbortSignal
  maxBuffer?: number
  input?: Buffer
  /**
   * stdio descriptors. Defaults to stdin/stdout/stderr pipes.
   * Index 3+ may be `'pipe'`; their bytes come back in `extra`.
   */
  stdio?: readonly ('pipe' | 'ignore')[]
}

function pipeError(stream: NodeJS.EventEmitter | null | undefined, settled: () => boolean): void {
  stream?.on('error', (error: NodeJS.ErrnoException) => {
    if (settled()) return
    if (error.code === 'EPIPE' || error.code === 'ERR_STREAM_DESTROYED') return
  })
}

/**
 * `spawn` with an argument array (no shell), a timeout, an AbortSignal that
 * kills the child, and a hard cap on every captured pipe.
 * EPIPE on stdin/stdout/stderr is treated as a normal end (abort or a child
 * that already exited), never an uncaught exception.
 */
export function execCommand(command: string, args: readonly string[], options: ExecOptions): Promise<ExecResult> {

  if (!Number.isFinite(options.timeoutMs) || !(options.timeoutMs > 0)) {
    return Promise.reject(new ExecError('timeoutMs 必须是大于 0 的有限数字', ''))
  }
  const max = options.maxBuffer ?? DEFAULT_MAX
  const stdio = options.stdio ?? (['pipe', 'pipe', 'pipe'] as const)
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) {
      reject(new ExecError('aborted', ''))
      return
    }
    const child: ChildProcess = spawn(command, args, { stdio: [...stdio] })
    if (child.pid !== undefined) liveChildren.add(child.pid)
    const pipes: Buffer[][] = []
    const lengths: number[] = []
    let settled = false
    const isSettled = (): boolean => settled
    const finish = (error: Error | undefined, result?: ExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      options.signal?.removeEventListener('abort', onAbort)
      if (child.pid !== undefined) liveChildren.delete(child.pid)
      child.stdin?.destroy()
      child.stdout?.destroy()
      child.stderr?.destroy()
      for (const stream of child.stdio) stream?.destroy()
      if (error !== undefined) reject(error)
      else if (result !== undefined) resolve(result)
    }
    const kill = (): void => {
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
    const onAbort = (): void => {
      kill()
      finish(new ExecError('aborted', ''))
    }
    const timer = setTimeout(() => {
      kill()
      finish(new ExecError(`${command} timed out after ${options.timeoutMs / 1000}s`, ''))
    }, options.timeoutMs)
    options.signal?.addEventListener('abort', onAbort, { once: true })
    pipeError(child.stdin, isSettled)
    pipeError(child.stdout, isSettled)
    pipeError(child.stderr, isSettled)
    const take = (index: number, chunk: Buffer): void => {
      lengths[index] = (lengths[index] ?? 0) + chunk.length
      if ((lengths[index] ?? 0) > max) {
        kill()
        finish(new ExecError(`${command} output exceeded ${max} bytes`, ''))
        return
      }
      const bucket = pipes[index] ?? []
      bucket.push(chunk)
      pipes[index] = bucket
    }
    child.stdout?.on('data', (chunk: Buffer) => { take(1, chunk) })
    child.stderr?.on('data', (chunk: Buffer) => { take(2, chunk) })
    for (let index = 3; index < child.stdio.length; index += 1) {
      const stream = child.stdio[index]
      pipeError(stream, isSettled)
      if (stream !== null && stream !== undefined && 'on' in stream) {
        const captured = index
        stream.on('data', (chunk: Buffer) => { take(captured, chunk) })
      }
    }
    child.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPIPE') {
        finish(new ExecError('aborted', '', code))
        return
      }
      finish(new ExecError(code === 'ENOENT' ? `${command} is not installed or not on PATH` : error.message, '', code))
    })
    child.on('close', code => {
      const stderr = Buffer.concat(pipes[2] ?? []).toString('utf8')
      if (options.signal?.aborted === true) {
        finish(new ExecError('aborted', stderr))
        return
      }
      if (code === 0) {
        const extra: Buffer[] = []
        for (let index = 3; index < child.stdio.length; index += 1) extra.push(Buffer.concat(pipes[index] ?? []))
        finish(undefined, { stdout: Buffer.concat(pipes[1] ?? []), stderr, extra })
      } else {
        finish(new ExecError(`${command} exited ${code ?? 'null'}: ${stderr.slice(0, 300)}`, stderr, code ?? undefined))
      }
    })
    if (child.stdin !== null) {
      if (options.input !== undefined) child.stdin.end(options.input)
      else child.stdin.end()
    }
  })
}
