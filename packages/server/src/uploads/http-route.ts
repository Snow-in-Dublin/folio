import type { IncomingMessage, ServerResponse } from 'node:http'
import { SECURITY_HEADERS } from '../transport/static.ts'
import { WorkspaceError } from '../workspace/workspace.ts'
import { UploadError, type UploadService } from './service.ts'

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(payload)),
    ...extraHeaders,
  })
  res.end(payload)
}

function mapWorkspaceErrorStatus(error: WorkspaceError): number {
  switch (error.code) {
    case 'stale_workspace':
    case 'exists':
    case 'conflict':
      return 409
    case 'outside_workspace':
    case 'read_only':
      return 403
    case 'not_found':
      return 404
    case 'too_large':
      return 413
    case 'invalid_path':
    case 'not_a_file':
    case 'not_a_directory':
      return 400
    default:
      return 500
  }
}

/**
 * Handles a chunked upload `PUT` request, streaming `req` straight into `UploadService`.
 * Responds with `{ uploadId, nextOffset, complete }` and `SECURITY_HEADERS` on `200`,
 * or clean `400`/`403`/`404`/`409`/`413`/`416` JSON errors.
 */
export async function handleUploadPut(
  service: UploadService,
  req: IncomingMessage,
  res: ServerResponse,
  uploadId: string,
  ownerSessionKey: string,
): Promise<void> {
  if (req.method !== undefined && req.method !== 'PUT') {
    sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'PUT', Connection: 'close' })
    return
  }

  const rawRange = req.headers['content-range']
  const contentRange = typeof rawRange === 'string' ? rawRange : undefined

  try {
    const result = await service.receiveChunk(uploadId, {
      ownerSessionKey,
      contentRange,
      bodyStream: req,
      maxChunkBytes: service.maxChunkBytes,
    })
    sendJson(res, 200, result)
  } catch (error) {
    if (res.headersSent) {
      res.destroy()
      return
    }
    const closeHeader: Record<string, string> = !req.readableEnded && !req.destroyed ? { Connection: 'close' } : {}
    if (error instanceof UploadError) {
      sendJson(res, error.status, { error: error.message }, closeHeader)
      return
    }
    if (error instanceof WorkspaceError) {
      const status = mapWorkspaceErrorStatus(error)
      sendJson(res, status, { error: error.message }, closeHeader)
      return
    }
    sendJson(res, 500, { error: 'internal error' }, closeHeader)
  }
}
