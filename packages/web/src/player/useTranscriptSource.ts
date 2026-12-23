import { useCallback, useEffect, useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import { applyEdits } from './correction.ts'
import { EMPTY_TRANSCRIPT, loadTranscript } from './loadTranscript.ts'
import type { TranscriptState } from './loadTranscript.ts'
import { sidecar } from './videoHelpers.ts'
import type { Cue } from './transcript.ts'

const NO_CUES: readonly Cue[] = []

export interface TranscriptSource extends TranscriptState {
  /** `cues`, or an empty list while loading. */
  readonly list: readonly Cue[]
  reload(): void
  /** Shows a saved line without reloading; `result` names the version it was saved as. */
  applySaved(index: number, text: string | undefined, result: { revision: string; corrected?: TranscriptState['corrected'] }): void
}

/** The transcript of a material: processed cues, or the subtitle file next to the video. */
export function useTranscriptSource(materialId: string, path: string): TranscriptSource {
  const { client } = useApp()
  const [state, setState] = useState(EMPTY_TRANSCRIPT)
  const [reloads, setReloads] = useState(0)

  useEffect(() => {
    let cancelled = false
    const publish = (patch: Partial<TranscriptState>): void => setState(previous => ({ ...previous, ...patch }))
    publish({ revision: undefined, loadFailed: false })
    loadTranscript({
      requestPage: (offset, revision) => client.request('materials/transcript', { id: materialId, offset, limit: 2000, revision }),
      requestSidecar: () => sidecar(materialId),
      publish,
      current: () => !cancelled,
    }).catch(() => {
      if (!cancelled) publish({ loadFailed: true })
    })
    return () => { cancelled = true }
  }, [client, materialId, path, reloads])

  const reload = useCallback(() => setReloads(count => count + 1), [])

  const applySaved = useCallback<TranscriptSource['applySaved']>((index, text, { revision, corrected }) => {
    setState(previous => ({
      ...previous,
      revision,
      corrected,
      cues: previous.cues === null || text === undefined ? previous.cues : applyEdits(previous.cues, [{ n: index, text }]),
    }))
  }, [])

  return useMemo(() => ({ ...state, list: state.cues ?? NO_CUES, reload, applySaved }), [state, reload, applySaved])
}
