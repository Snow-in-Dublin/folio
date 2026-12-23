import { formatTimestamp } from '@folio/shared'
import type { Cue } from './transcript.ts'

function srtTime(seconds: number): string {
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  const ms = Math.max(0, Math.round(seconds * 1000))
  const h = Math.floor(ms / 3_600_000)
  const m = Math.floor((ms % 3_600_000) / 60_000)
  const s = Math.floor((ms % 60_000) / 1000)
  return `${pad(h)}:${pad(m)}:${pad(s)},${pad(ms % 1000, 3)}`
}

export function toSrt(cues: readonly Cue[]): string {
  return cues.map((cue, idx) => `${idx + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`).join('\n')
}

/** The transcript as a Markdown list whose timestamps link back into the video. */
export function toMarkdownTranscript(cues: readonly Cue[], title: string, materialId: string): string {
  const lines = cues.map(cue => `- [${formatTimestamp(cue.start)}](folio://m/${materialId}?t=${Math.round(cue.start * 10) / 10}) ${cue.text}`)
  return `# ${title}\n\n${lines.join('\n')}\n`
}

export function downloadText(filename: string, body: string, mimeType: string): void {
  const url = URL.createObjectURL(new Blob([body], { type: mimeType }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
