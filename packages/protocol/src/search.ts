import { z } from 'zod'

export const FILE_CANDIDATE_KINDS = ['markdown', 'text', 'video', 'subtitle', 'pdf', 'epub'] as const
export const fileCandidateKindSchema = z.enum(FILE_CANDIDATE_KINDS)
export type FileCandidateKind = z.infer<typeof fileCandidateKindSchema>

export const fileCandidateSchema = z.object({
  fileId: z.string().min(1).max(128),
  relativePath: z.string().min(1).max(4096),
  sourceVersion: z.string().min(1).max(256),
  kind: fileCandidateKindSchema,
  materialId: z.string().min(1).max(64).optional(),
})
export type FileCandidate = z.infer<typeof fileCandidateSchema>

/** UTF-16 half-open range `[from, to)` inside the user prompt text (excludes reader context blocks). */
export const mentionSpanSchema = fileCandidateSchema.extend({
  from: z.number().int().nonnegative(),
  to: z.number().int().nonnegative(),
  token: z.string().min(1).max(4200),
})
export type MentionSpan = z.infer<typeof mentionSpanSchema>

export const searchHitSchema = fileCandidateSchema.extend({
  excerpt: z.string(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional(),
  materialId: z.string().min(1).max(64).optional(),
  seconds: z.number().finite().nonnegative().optional(),
})
export type SearchHit = z.infer<typeof searchHitSchema>
