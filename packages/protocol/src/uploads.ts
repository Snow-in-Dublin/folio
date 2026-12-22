import { z } from 'zod'

export const UPLOAD_DEFAULT_CHUNK_BYTES = 4 * 1024 * 1024 // 4 MiB
export const UPLOAD_MAX_CONCURRENT = 2
export const UPLOAD_ALLOWED_EXTENSIONS = [
  '.md', '.markdown', '.txt', '.srt', '.vtt', '.ass', '.ssa',
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.flv', '.ts', '.m2ts', '.mts', '.mpg', '.mpeg', '.wmv', '.asf', '.ogv', '.3gp',
  '.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg',
  '.pdf', '.epub',
] as const

export const uploadFileSpecSchema = z.object({
  clientId: z.string().min(1).max(128),
  name: z.string().min(1).max(255),
  size: z.number().int().nonnegative(),
  lastModified: z.number().finite().nonnegative(),
  pairId: z.string().max(128).optional(),
})
export type UploadFileSpec = z.infer<typeof uploadFileSpecSchema>

export const uploadPrepareItemSchema = z.discriminatedUnion('state', [
  z.object({
    clientId: z.string(),
    state: z.literal('ready'),
    uploadId: z.string(),
    relativePath: z.string(),
    chunkBytes: z.number().int().positive(),
    expiresAt: z.number().int().nonnegative(),
  }),
  z.object({
    clientId: z.string(),
    state: z.literal('conflict'),
    relativePath: z.string(),
    suggestion: z.string(),
  }),
  z.object({
    clientId: z.string(),
    state: z.literal('skipped'),
    reason: z.string(),
  }),
  z.object({
    clientId: z.string(),
    state: z.literal('rejected'),
    reason: z.string(),
  }),
])
export type UploadPrepareItem = z.infer<typeof uploadPrepareItemSchema>

export const uploadStatusSchema = z.discriminatedUnion('state', [
  z.object({
    uploadId: z.string(),
    size: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative(),
    state: z.enum(['prepared', 'receiving', 'verifying', 'publishing']),
    expiresAt: z.number().int().nonnegative(),
  }),
  z.object({
    uploadId: z.string(),
    size: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative(),
    state: z.literal('published'),
    relativePath: z.string(),
    sourceVersion: z.string(),
  }),
  z.object({
    uploadId: z.string(),
    size: z.number().int().nonnegative(),
    nextOffset: z.number().int().nonnegative(),
    state: z.enum(['cancelled', 'expired', 'failed']),
    reason: z.string(),
  }),
])
export type UploadStatus = z.infer<typeof uploadStatusSchema>

export type UploadPutResponse = {
  uploadId: string
  nextOffset: number
  complete: boolean
}
