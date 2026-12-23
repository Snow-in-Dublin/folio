import { GatewayRequestError } from '../gateway/types.ts'
import { cuesSorted, readPages } from './transcript.ts'
import type { Cue, TranscriptPage } from './transcript.ts'
import type { TranscriptResult } from './videoHelpers.ts'

export interface TranscriptState {
  /** `null` until the first page or fallback arrived. */
  cues: Cue[] | null
  total: number
  /** Known once every page is loaded; editing needs it. */
  revision: string | undefined
  corrected: TranscriptResult['corrected']
  /** Why the subtitle file next to the video is shown instead of the processed transcript. */
  fallback: TranscriptResult['fallback']
  sidecarError: SidecarSubtitles['error']
  loadFailed: boolean
}

export interface SidecarSubtitles {
  segments: Cue[]
  error?: 'too_large' | 'corrupt'
}

export const EMPTY_TRANSCRIPT: TranscriptState = {
  cues: null,
  total: 0,
  revision: undefined,
  corrected: undefined,
  fallback: 'none',
  sidecarError: undefined,
  loadFailed: false,
}

function sidecarFallback(sidecar: SidecarSubtitles, fallback: TranscriptResult['fallback']): Partial<TranscriptState> {
  const cues = cuesSorted(sidecar.segments) ? sidecar.segments : [...sidecar.segments].sort((a, b) => a.start - b.start)
  return { cues, total: cues.length, fallback, sidecarError: sidecar.error, corrected: undefined }
}

/**
 * Loads the processed transcript page by page and publishes it as it grows. A video that has none, or
 * an unreadable one, shows the subtitle file next to it instead. Rejects on any other failure.
 */
export async function loadTranscript({
  requestPage,
  requestSidecar,
  publish,
  current,
}: {
  requestPage: (offset: number, revision?: string) => Promise<TranscriptPage>
  requestSidecar: () => Promise<SidecarSubtitles>
  publish: (patch: Partial<TranscriptState>) => void
  /** False once a newer load has started; nothing is published after that. */
  current: () => boolean
}): Promise<void> {
  let empty: TranscriptPage | undefined
  try {
    await readPages(
      requestPage,
      (cues, first) => {
        if (first.total === 0) {
          empty = first
          return
        }
        publish({
          cues,
          total: first.total,
          fallback: 'none',
          sidecarError: undefined,
          corrected: first.corrected,
          ...(cues.length === first.total ? { revision: first.revision } : {}),
        })
      },
      current,
    )
  } catch (error) {
    if (!current()) return
    if (!(error instanceof GatewayRequestError)) throw error
    const { code } = error
    if (code !== 'not_ready' && code !== 'corrupt' && code !== 'not_found') throw error
    const sidecar = await requestSidecar()
    if (current()) publish(sidecarFallback(sidecar, code))
    return
  }
  if (empty === undefined || !current()) return
  const sidecar = await requestSidecar()
  if (!current()) return
  publish(sidecar.segments.length > 0
    ? sidecarFallback(sidecar, 'not_ready')
    : { cues: [], total: 0, fallback: 'none', sidecarError: sidecar.error, corrected: empty.corrected })
}
