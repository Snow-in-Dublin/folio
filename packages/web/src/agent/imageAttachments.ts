export const SUPPORTED_IMAGE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const

export type SupportedImageMimeType = (typeof SUPPORTED_IMAGE_MIME_TYPES)[number]

export const IMAGE_FILE_ACCEPT = SUPPORTED_IMAGE_MIME_TYPES.join(',')

export const MAX_IMAGES_PER_MESSAGE = 6
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024
export const MAX_IMAGE_MB = Math.round(MAX_IMAGE_BYTES / (1024 * 1024))
export const MAX_TOTAL_IMAGE_MB = Math.round(MAX_TOTAL_IMAGE_BYTES / (1024 * 1024))

export interface UserImage {
  readonly data: string
  readonly mimeType: string
  readonly name?: string
}

export interface PendingImage extends UserImage {
  readonly id: string
  readonly mimeType: SupportedImageMimeType
  readonly name: string
  readonly sizeBytes: number
}

const MIME_SET: ReadonlySet<string> = new Set(SUPPORTED_IMAGE_MIME_TYPES)

const EXT_TO_MIME: Readonly<Record<string, SupportedImageMimeType>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
}

const BASE64_RE = /^[A-Za-z0-9+/]+=*$/

let imageSeq = 0

function nextImageId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `img-${Date.now()}-${++imageSeq}`
}

export function normalizeMimeType(raw: string): SupportedImageMimeType | null {
  const lower = raw.trim().toLowerCase()
  if (lower === 'image/jpg') return 'image/jpeg'
  return MIME_SET.has(lower) ? (lower as SupportedImageMimeType) : null
}

export function resolveImageFileMimeType(file: Pick<File, 'type' | 'name'>): SupportedImageMimeType | null {
  if (file.type !== '') {
    return normalizeMimeType(file.type)
  }
  const dot = file.name.lastIndexOf('.')
  if (dot < 0) return null
  const ext = file.name.slice(dot + 1).toLowerCase()
  return EXT_TO_MIME[ext] ?? null
}

export function extractDataUrlBase64(dataUrl: string): string | null {
  const marker = ';base64,'
  const idx = dataUrl.indexOf(marker)
  if (idx < 0) return null
  const data = dataUrl.slice(idx + marker.length).trim()
  return data.length > 0 && BASE64_RE.test(data) ? data : null
}

/** Builds a safe inline `data:` URL only for supported raster image MIME types and valid base64 payloads. */
export function imageDataUrl(image: Pick<UserImage, 'data' | 'mimeType'>): string | null {
  const mime = normalizeMimeType(image.mimeType)
  if (mime === null) return null
  const clean = image.data.replace(/\s+/g, '')
  if (clean.length === 0 || !BASE64_RE.test(clean)) return null
  return `data:${mime};base64,${clean}`
}

export function readImageFile(file: File): Promise<PendingImage> {
  const mimeType = resolveImageFileMimeType(file)
  if (mimeType === null) {
    return Promise.reject(new Error('unsupported_image_type'))
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result !== 'string') {
        reject(new Error('image_read_failed'))
        return
      }
      const data = extractDataUrlBase64(reader.result)
      if (data === null) {
        reject(new Error('image_read_failed'))
        return
      }
      const fallbackExt = mimeType.split('/')[1] ?? 'png'
      const name = file.name.trim() !== '' ? file.name.trim() : `image-${imageSeq + 1}.${fallbackExt}`
      resolve({
        id: nextImageId(),
        data,
        mimeType,
        name,
        sizeBytes: file.size,
      })
    }
    reader.onerror = () => reject(new Error('image_read_failed'))
    reader.readAsDataURL(file)
  })
}

export function extractClipboardImageFiles(data: DataTransfer | null): File[] {
  if (data === null) return []
  const files: File[] = []
  if (data.items !== undefined && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== 'file') continue
      const file = item.getAsFile()
      if (file !== null && (file.type.startsWith('image/') || resolveImageFileMimeType(file) !== null)) {
        files.push(file)
      }
    }
  }
  if (files.length === 0 && data.files !== undefined && data.files.length > 0) {
    for (const file of Array.from(data.files)) {
      if (file.type.startsWith('image/') || resolveImageFileMimeType(file) !== null) {
        files.push(file)
      }
    }
  }
  return files
}

export function hasDraggedFiles(data: DataTransfer | null): boolean {
  if (data === null) return false
  if (data.types !== undefined && Array.from(data.types).includes('Files')) return true
  return data.files !== undefined && data.files.length > 0
}

export function parseImageBlocks(content: unknown): UserImage[] {
  if (!Array.isArray(content)) return []
  const images: UserImage[] = []
  for (const block of content) {
    if (typeof block !== 'object' || block === null) continue
    const rec = block as { type?: unknown; data?: unknown; mimeType?: unknown }
    if (rec.type !== 'image' || typeof rec.data !== 'string' || typeof rec.mimeType !== 'string') continue
    const mimeType = normalizeMimeType(rec.mimeType)
    const data = rec.data.replace(/\s+/g, '')
    if (mimeType === null || data.length === 0 || !BASE64_RE.test(data)) continue
    images.push({ data, mimeType })
  }
  return images
}
