export interface MermaidLightboxPayload {
  readonly code: string
  readonly title?: string | undefined
}

type Listener = (payload: MermaidLightboxPayload | null) => void

const listeners = new Set<Listener>()
let currentPayload: MermaidLightboxPayload | null = null

export function openMermaidLightbox(payload: MermaidLightboxPayload): void {
  currentPayload = payload
  for (const listener of [...listeners]) {
    listener(currentPayload)
  }
}

export function closeMermaidLightbox(): void {
  currentPayload = null
  for (const listener of [...listeners]) {
    listener(null)
  }
}

export function subscribeMermaidLightbox(listener: Listener): () => void {
  listeners.add(listener)
  if (currentPayload !== null) listener(currentPayload)
  return () => {
    listeners.delete(listener)
  }
}
