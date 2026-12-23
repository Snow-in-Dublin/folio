import { useMemo, useState } from 'react'
import { useApp } from '../app/AppContext.tsx'
import type { SubtitlePrefs } from '../state/subtitlePrefs.ts'
import { useEvent } from './useEvent.ts'

export interface SubtitleStyle {
  readonly prefs: SubtitlePrefs
  update(patch: Partial<SubtitlePrefs>): void
  /** Back to the default look. Leaves visibility as it is. */
  reset(): void
}

/** How the subtitle over the picture looks and where it sits, remembered per video. */
export function useSubtitleStyle(materialId: string): SubtitleStyle {
  const { subtitlePrefs } = useApp().runtime
  const [prefs, setPrefs] = useState(() => subtitlePrefs.get(materialId))
  const update = useEvent((patch: Partial<SubtitlePrefs>): void => setPrefs(subtitlePrefs.set(materialId, patch)))
  const reset = useEvent((): void => {
    const { visible: _visible, ...look } = subtitlePrefs.defaults()
    update(look)
  })
  return useMemo(() => ({ prefs, update, reset }), [prefs, update, reset])
}
