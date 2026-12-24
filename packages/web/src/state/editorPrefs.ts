export type EditorViewMode = 'edit' | 'preview'

const WIDE_MODE_STORAGE_KEY = 'folio:editor-width-wide'
const VIEW_MODE_STORAGE_KEY = 'folio:editor-view-mode'

export function readEditorWideMode(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(WIDE_MODE_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function writeEditorWideMode(wide: boolean): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(WIDE_MODE_STORAGE_KEY, wide ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

export function readEditorViewMode(): EditorViewMode {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(VIEW_MODE_STORAGE_KEY) === 'preview'
      ? 'preview'
      : 'edit'
  } catch {
    return 'edit'
  }
}

export function writeEditorViewMode(mode: EditorViewMode): void {
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode)
  } catch {
    // ignore storage errors
  }
}
