/**
 * Lightweight offscreen video frame extractor with LRU cache.
 * Shared by VideoPlayer's timeline scrub preview AND MarkdownEditor's `folio://` timestamp anchor tooltip.
 */

const MAX_CACHE = 48
const frameCache = new Map<string, string>()

let sharedVideo: HTMLVideoElement | null = null
let sharedSrc = ''
let sharedCanvas: HTMLCanvasElement | null = null
let queue: Promise<void> = Promise.resolve()
let latestTicket = 0

function cacheGet(key: string): string | undefined {
  const hit = frameCache.get(key)
  if (hit !== undefined) {
    frameCache.delete(key)
    frameCache.set(key, hit)
  }
  return hit
}

function cacheSet(key: string, dataUrl: string): void {
  if (frameCache.has(key)) frameCache.delete(key)
  frameCache.set(key, dataUrl)
  while (frameCache.size > MAX_CACHE) {
    const oldest = frameCache.keys().next().value
    if (oldest !== undefined) frameCache.delete(oldest)
  }
}

export function getCachedVideoFrame(src: string, seconds: number): string | undefined {
  const bucket = Math.max(0, Math.floor(seconds))
  return cacheGet(`${src}#${bucket}`)
}

export function requestVideoFrame(src: string, seconds: number, width = 320): Promise<string | null> {
  if (typeof document === 'undefined' || !src) return Promise.resolve(null)
  const bucket = Math.max(0, Math.floor(seconds))
  const key = `${src}#${bucket}`
  const existing = cacheGet(key)
  if (existing !== undefined) return Promise.resolve(existing)

  const ticket = ++latestTicket
  return new Promise<string | null>(resolve => {
    queue = queue.then(async () => {
      if (ticket !== latestTicket) {
        resolve(null)
        return
      }
      const again = cacheGet(key)
      if (again !== undefined) {
        resolve(again)
        return
      }
      try {
        if (sharedVideo === null) {
          sharedVideo = document.createElement('video')
          sharedVideo.muted = true
          sharedVideo.playsInline = true
          sharedVideo.preload = 'metadata'
          sharedVideo.crossOrigin = 'anonymous'
        }
        const video = sharedVideo
        if (sharedSrc !== src) {
          sharedSrc = src
          video.src = src
          await new Promise<void>((ok, fail) => {
            const onMeta = () => { cleanup(); ok() }
            const onErr = () => { cleanup(); fail(new Error('video metadata failed')) }
            const timer = setTimeout(() => { cleanup(); fail(new Error('video metadata timeout')) }, 2500)
            const cleanup = () => {
              clearTimeout(timer)
              video.removeEventListener('loadedmetadata', onMeta)
              video.removeEventListener('error', onErr)
            }
            video.addEventListener('loadedmetadata', onMeta)
            video.addEventListener('error', onErr)
          })
        }
        const target = Math.min(Math.max(0, bucket), Math.max(0, (video.duration || bucket) - 0.1))
        if (Math.abs(video.currentTime - target) > 0.25) {
          await new Promise<void>((ok, fail) => {
            const onSeeked = () => { cleanup(); ok() }
            const onErr = () => { cleanup(); fail(new Error('video seek failed')) }
            const timer = setTimeout(() => { cleanup(); fail(new Error('video seek timeout')) }, 1800)
            const cleanup = () => {
              clearTimeout(timer)
              video.removeEventListener('seeked', onSeeked)
              video.removeEventListener('error', onErr)
            }
            video.addEventListener('seeked', onSeeked)
            video.addEventListener('error', onErr)
            video.currentTime = target
          })
        }
        const vw = video.videoWidth || 640
        const vh = video.videoHeight || 360
        const dpr = typeof window !== 'undefined' ? Math.min(2.5, Math.max(2, window.devicePixelRatio || 1)) : 2
        const targetW = Math.min(vw, Math.max(width, Math.round(width * dpr)))
        const h = Math.max(1, Math.round((targetW * vh) / vw))
        if (sharedCanvas === null) sharedCanvas = document.createElement('canvas')
        sharedCanvas.width = targetW
        sharedCanvas.height = h
        const ctx = sharedCanvas.getContext('2d')
        if (!ctx) {
          resolve(null)
          return
        }
        ctx.imageSmoothingEnabled = true
        ctx.imageSmoothingQuality = 'high'
        ctx.drawImage(video, 0, 0, targetW, h)
        const dataUrl = sharedCanvas.toDataURL('image/jpeg', 0.92)
        cacheSet(key, dataUrl)
        resolve(dataUrl)
      } catch {
        resolve(null)
      }
    })
  })
}
