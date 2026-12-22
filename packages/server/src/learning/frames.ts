import { execFile } from 'node:child_process'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { frameFileNameSchema, isValidMaterialId, materialPath } from '@folio/shared'
import { TaskError } from './types.ts'

export const MAX_CHUNK_FRAMES = 8
export const MAX_FRAME_BYTES = 16 * 1024 * 1024

export type FrameScaler = (bytes: Buffer, signal?: AbortSignal) => Promise<Buffer>

export interface SecureFrameInput {
  readonly t: number
  readonly file: string
}

export interface LoadedChunkFrame {
  readonly t: number
  readonly file: string
  readonly bytes: Buffer
  readonly base64: string
  readonly mimeType: 'image/png'
}

export function scalePngWithFfmpeg(bytes: Buffer, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new TaskError('cancelled', 'frame scaling cancelled', { retryable: false }))
      return
    }
    const child = execFile(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        'pipe:0',
        '-vf',
        'scale=1280:1280:force_original_aspect_ratio=decrease',
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'png',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: MAX_FRAME_BYTES, timeout: 20_000, signal },
      (error, stdout) => {
        if (error === null) resolve(stdout)
        else reject(error)
      },
    )
    child.stdin?.end(bytes)
  })
}

async function resolveFramesDir(workspaceRoot: string, materialId: string): Promise<string> {
  if (!isValidMaterialId(materialId)) {
    throw new TaskError('invalid_params', `invalid material id: ${materialId}`, { retryable: false })
  }
  let workspaceReal: string
  try {
    workspaceReal = await realpath(workspaceRoot)
  } catch (error) {
    throw new TaskError('invalid_params', `workspace root is not accessible: ${workspaceRoot}`, {
      retryable: false,
      cause: error,
    })
  }
  const expectedSegments = materialPath(materialId, 'frames').split('/')
  let cursor = workspaceReal
  for (const segment of expectedSegments) {
    cursor = path.join(cursor, segment)
    let stat
    try {
      stat = await lstat(cursor)
    } catch (error) {
      throw new TaskError('invalid_params', `frames directory does not exist for material "${materialId}"`, {
        retryable: false,
        cause: error,
      })
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new TaskError('invalid_params', `frames directory path contains a symlink or non-directory: ${segment}`, {
        retryable: false,
      })
    }
  }
  const framesReal = await realpath(cursor)
  const expectedReal = path.join(workspaceReal, ...expectedSegments)
  if (framesReal !== expectedReal) {
    throw new TaskError('invalid_params', `frames directory escapes expected location for material "${materialId}"`, {
      retryable: false,
    })
  }
  return framesReal
}

function parseFrameEntries(rawFrames: unknown, maxFrames: number): SecureFrameInput[] {
  if (!Array.isArray(rawFrames)) {
    throw new TaskError('invalid_params', 'frames must be an array', { retryable: false })
  }
  if (rawFrames.length > maxFrames) {
    throw new TaskError(
      'invalid_params',
      `too many frames: ${rawFrames.length} exceeds limit of ${maxFrames}`,
      { retryable: false },
    )
  }
  const parsed: SecureFrameInput[] = []
  for (const item of rawFrames) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw new TaskError('invalid_params', 'each frame entry must be an object with { t, file }', {
        retryable: false,
      })
    }
    const record = item as Record<string, unknown>
    if (record['path'] !== undefined) {
      throw new TaskError(
        'invalid_params',
        'frame entries must specify a bare file name (`file`), never a filesystem path (`path`)',
        { retryable: false },
      )
    }
    const t = record['t']
    const file = record['file']
    if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) {
      throw new TaskError('invalid_params', 'frame timestamp `t` must be a finite non-negative number', {
        retryable: false,
      })
    }
    if (typeof file !== 'string' || !frameFileNameSchema.safeParse(file).success) {
      throw new TaskError('invalid_params', `illegal frame file name: ${String(file)}`, {
        retryable: false,
      })
    }
    parsed.push({ t, file })
  }
  return parsed
}

/**
 * Reads and scales up to 8 PNG frames strictly from
 * `<workspace>/.folio/materials/<materialId>/frames/<file>`.
 * Rejects absolute paths, traversal segments, symlinks (on the directory chain or file),
 * oversized files (>16 MiB), and counts above 8 frames.
 */
export async function readChunkFrames(options: {
  readonly workspaceRoot: string
  readonly materialId: string
  readonly frames: unknown
  readonly maxFrames?: number
  readonly maxBytes?: number
  readonly scalePng?: FrameScaler
  readonly signal?: AbortSignal
}): Promise<LoadedChunkFrame[]> {
  const maxFrames = options.maxFrames ?? MAX_CHUNK_FRAMES
  const maxBytes = options.maxBytes ?? MAX_FRAME_BYTES
  const scalePng = options.scalePng ?? scalePngWithFfmpeg

  const entries = parseFrameEntries(options.frames, maxFrames)
  if (entries.length === 0) return []

  const framesDir = await resolveFramesDir(options.workspaceRoot, options.materialId)
  const loaded: LoadedChunkFrame[] = []

  for (const entry of entries) {
    if (options.signal?.aborted) {
      throw new TaskError('cancelled', 'frame reading cancelled', { retryable: false })
    }
    const candidate = path.join(framesDir, entry.file)
    let stat
    try {
      stat = await lstat(candidate)
    } catch (error) {
      throw new TaskError('invalid_params', `frame file not found: ${entry.file}`, {
        retryable: false,
        cause: error,
      })
    }
    if (stat.isSymbolicLink()) {
      throw new TaskError('invalid_params', `frame file must not be a symlink: ${entry.file}`, {
        retryable: false,
      })
    }
    if (!stat.isFile()) {
      throw new TaskError('invalid_params', `frame entry is not a regular file: ${entry.file}`, {
        retryable: false,
      })
    }
    if (stat.size <= 0 || stat.size > maxBytes) {
      throw new TaskError(
        'invalid_params',
        `frame file "${entry.file}" size ${stat.size} exceeds limit (1..${maxBytes} bytes)`,
        { retryable: false },
      )
    }
    const real = await realpath(candidate)
    if (path.relative(framesDir, real) !== entry.file || path.dirname(real) !== framesDir) {
      throw new TaskError('invalid_params', `frame file escapes material frames directory: ${entry.file}`, {
        retryable: false,
      })
    }
    const raw = await readFile(real)
    if (raw.byteLength === 0 || raw.byteLength > maxBytes) {
      throw new TaskError(
        'invalid_params',
        `frame file "${entry.file}" size ${raw.byteLength} exceeds limit (1..${maxBytes} bytes)`,
        { retryable: false },
      )
    }
    const scaled = await scalePng(raw, options.signal)
    if (scaled.byteLength > maxBytes) {
      throw new TaskError(
        'invalid_params',
        `scaled frame "${entry.file}" exceeds size limit (${scaled.byteLength} > ${maxBytes} bytes)`,
        { retryable: false },
      )
    }
    loaded.push({
      t: entry.t,
      file: entry.file,
      bytes: scaled,
      base64: scaled.toString('base64'),
      mimeType: 'image/png',
    })
  }

  return loaded
}
