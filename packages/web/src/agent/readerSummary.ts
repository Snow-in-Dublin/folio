import { renderReaderContextText } from '@folio/protocol'
import type { ReaderContext } from '@folio/protocol'
import { t } from '../i18n/index.ts'

/** One line for the composer; videos lead with the timestamp so long filenames never hide it. */
export function readerContextSummary(reader: ReaderContext): string {
  const label = reader.title ?? reader.file ?? ''
  const seconds = reader.position?.t
  if (seconds !== undefined) {
    const total = Math.max(0, Math.floor(seconds))
    const h = Math.floor(total / 3600)
    const m = Math.floor((total % 3600) / 60)
    const s = String(total % 60).padStart(2, '0')
    const clock = h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${String(m).padStart(2, '0')}:${s}`
    return label === '' ? clock : `${clock} · ${label}`
  }
  if (reader.position?.page !== undefined) return t('agent2.reader.page', { label, page: reader.position.page })
  if (reader.selection !== undefined && reader.selection.length > 0) {
    const count = [...reader.selection].length
    return t('agent2.reader.selection', { label, count })
  }
  return label
}

export function readerContextFullText(reader: ReaderContext): string {
  return renderReaderContextText(reader)
}
