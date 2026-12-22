import type { UploadFileSpec, UploadPrepareItem, UploadPutResponse, UploadStatus } from '@folio/protocol'
import { UPLOAD_MAX_CONCURRENT } from '@folio/protocol'
import { t } from '../i18n/index.ts'

export interface LocalUploadEntry {
  readonly clientId: string
  readonly file: File
  readonly pairId?: string
}

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm', '.avi', '.m4v'])
const SUBTITLE_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa'])

/** Pairs videos with same-stem subtitles (e.g. `lecture.mp4` + `lecture.srt`) so conflict renaming keeps them together. */
export function buildUploadSpecs(files: readonly File[]): LocalUploadEntry[] {
  const stemVideo = new Set<string>()
  const stemSub = new Set<string>()
  const splitName = (name: string): { stem: string; ext: string } => {
    const dot = name.lastIndexOf('.')
    return {
      stem: (dot > 0 ? name.slice(0, dot) : name).toLowerCase(),
      ext: dot > 0 ? name.slice(dot).toLowerCase() : '',
    }
  }
  for (const f of files) {
    const { stem, ext } = splitName(f.name)
    if (VIDEO_EXTS.has(ext)) stemVideo.add(stem)
    else if (SUBTITLE_EXTS.has(ext)) stemSub.add(stem)
  }
  return files.map((file, idx) => {
    const { stem, ext } = splitName(file.name)
    const isMediaPair = stemVideo.has(stem) && stemSub.has(stem) && (VIDEO_EXTS.has(ext) || SUBTITLE_EXTS.has(ext))
    const pairId = isMediaPair ? `pair-${stem}` : undefined
    return {
      clientId: `up-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      file,
      ...(pairId === undefined ? {} : { pairId }),
    }
  })
}

export function toFileSpecs(entries: readonly LocalUploadEntry[]): UploadFileSpec[] {
  return entries.map(e => ({
    clientId: e.clientId,
    name: e.file.name,
    size: e.file.size,
    lastModified: e.file.lastModified,
    ...(e.pairId === undefined ? {} : { pairId: e.pairId }),
  }))
}

export interface UploadProgressUpdate {
  readonly uploadId: string
  readonly name: string
  readonly sentBytes: number
  readonly totalBytes: number
  readonly state: 'uploading' | 'published' | 'cancelled' | 'failed'
  readonly relativePath?: string
  readonly error?: string
}

/**
 * Streams a single prepared upload over `PUT /api/uploads/:uploadId` in sequential `chunkBytes` slices.
 * Never buffers the entire file in memory; respects abort signal and returns server-confirmed offset.
 */
export async function streamUploadChunks(
  uploadId: string,
  file: File,
  chunkBytes: number,
  initialOffset: number,
  signal: AbortSignal,
  onProgress: (sentBytes: number) => void,
): Promise<void> {
  let offset = initialOffset
  if (file.size === 0) {
    onProgress(0)
    return
  }

  while (offset < file.size) {
    if (signal.aborted) throw new DOMException('Upload cancelled', 'AbortError')
    const end = Math.min(offset + chunkBytes, file.size)
    const slice = file.slice(offset, end)
    const res = await fetch(`/api/uploads/${encodeURIComponent(uploadId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Range': `bytes ${offset}-${end - 1}/${file.size}`,
      },
      body: slice,
      signal,
    })
    if (!res.ok) {
      let msg = t('ws2.upload.chunkFailed', { status: res.status })
      try {
        const body = (await res.json()) as { error?: string }
        if (body.error) msg = body.error
      } catch {
        // ignore JSON parse failure
      }
      throw new Error(msg)
    }
    const ack = (await res.json()) as UploadPutResponse
    offset = ack.nextOffset
    onProgress(offset)
    if (ack.complete) break
  }
}

export async function runUploadBatch(
  readyItems: readonly { item: Extract<UploadPrepareItem, { state: 'ready' }>; file: File; initialOffset?: number }[],
  deps: {
    finish(uploadId: string): Promise<UploadStatus>
    status?(uploadId: string): Promise<UploadStatus>
    signal: AbortSignal
    onUpdate(update: UploadProgressUpdate): void
  },
): Promise<{ published: string[]; failed: string[] }> {
  // Upload subtitles first so video opening immediately discovers matching sidecars (U02).
  const isSub = (name: string) => {
    const dot = name.lastIndexOf('.')
    return dot > 0 && SUBTITLE_EXTS.has(name.slice(dot).toLowerCase())
  }
  const ordered = [...readyItems].sort((a, b) => Number(isSub(b.file.name)) - Number(isSub(a.file.name)))
  const published: string[] = []
  const failed: string[] = []
  let cursor = 0

  const worker = async (): Promise<void> => {
    while (cursor < ordered.length && !deps.signal.aborted) {
      const current = ordered[cursor++]!
      let lastSentBytes = current.initialOffset ?? 0
      deps.onUpdate({
        uploadId: current.item.uploadId,
        name: current.file.name,
        sentBytes: lastSentBytes,
        totalBytes: current.file.size,
        state: 'uploading',
      })
      try {
        let shouldStream = true
        if (deps.status !== undefined) {
          const currentStatus = await deps.status(current.item.uploadId)
          if (currentStatus.state === 'published') {
            published.push(currentStatus.relativePath)
            deps.onUpdate({
              uploadId: current.item.uploadId,
              name: current.file.name,
              sentBytes: current.file.size,
              totalBytes: current.file.size,
              state: 'published',
              relativePath: currentStatus.relativePath,
            })
            continue
          }
          if (
            currentStatus.state === 'cancelled' ||
            currentStatus.state === 'expired' ||
            currentStatus.state === 'failed'
          ) {
            failed.push(current.file.name)
            deps.onUpdate({
              uploadId: current.item.uploadId,
              name: current.file.name,
              sentBytes: currentStatus.nextOffset,
              totalBytes: current.file.size,
              state: 'failed',
              error: currentStatus.reason,
            })
            continue
          }
          lastSentBytes = Math.max(0, Math.min(currentStatus.nextOffset, current.file.size))
          shouldStream = currentStatus.state === 'prepared' || currentStatus.state === 'receiving'
          deps.onUpdate({
            uploadId: current.item.uploadId,
            name: current.file.name,
            sentBytes: lastSentBytes,
            totalBytes: current.file.size,
            state: 'uploading',
          })
        }

        if (shouldStream) {
          await streamUploadChunks(
            current.item.uploadId,
            current.file,
            current.item.chunkBytes,
            lastSentBytes,
            deps.signal,
            sentBytes => {
              lastSentBytes = sentBytes
              deps.onUpdate({
                uploadId: current.item.uploadId,
                name: current.file.name,
                sentBytes,
                totalBytes: current.file.size,
                state: 'uploading',
              })
            },
          )
        }
        const finished = await deps.finish(current.item.uploadId)
        if (finished.state === 'published') {
          published.push(finished.relativePath)
          deps.onUpdate({
            uploadId: current.item.uploadId,
            name: current.file.name,
            sentBytes: current.file.size,
            totalBytes: current.file.size,
            state: 'published',
            relativePath: finished.relativePath,
          })
        } else {
          failed.push(current.file.name)
          deps.onUpdate({
            uploadId: current.item.uploadId,
            name: current.file.name,
            sentBytes: finished.nextOffset,
            totalBytes: current.file.size,
            state: 'failed',
            error: finished.state === 'failed' || finished.state === 'cancelled' || finished.state === 'expired' ? finished.reason : finished.state,
          })
        }
      } catch (error) {
        const aborted = deps.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')
        if (!aborted) failed.push(current.file.name)
        deps.onUpdate({
          uploadId: current.item.uploadId,
          name: current.file.name,
          sentBytes: lastSentBytes,
          totalBytes: current.file.size,
          state: aborted ? 'cancelled' : 'failed',
          error: aborted ? t('ws2.upload.state.cancelled') : error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const workers = Array.from({ length: Math.min(UPLOAD_MAX_CONCURRENT, ordered.length) }, () => worker())
  await Promise.all(workers)
  return { published, failed }
}
