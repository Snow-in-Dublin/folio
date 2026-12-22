import { describe, expect, it } from 'vitest'
import { computeBarCoords } from '../src/reader/BookSelectionToolbar.tsx'
import { buildNoteSources } from '../src/notes/NoteGenerateModal.tsx'
import { formatDeletedAt } from '../src/workspace/TrashModal.tsx'

describe('BookSelectionToolbar positioning', () => {
  it('places toolbar above selection when space is sufficient', () => {
    const pos = computeBarCoords(200, 220, 300, 100, 0, 0, 800, 600, 200, 36)
    expect(pos.top).toBe(200 - 36 - 8)
    expect(pos.left).toBe(300 + 50 - 100)
  })

  it('flips toolbar below selection when too close to top clearance', () => {
    const pos = computeBarCoords(60, 80, 300, 100, 0, 0, 800, 600, 200, 36)
    expect(pos.top).toBe(80 + 8)
  })

  it('clamps toolbar inside host horizontal and vertical bounds', () => {
    const leftEdge = computeBarCoords(200, 220, 5, 10, 0, 0, 400, 300, 200, 36)
    expect(leftEdge.left).toBe(8)

    const rightEdge = computeBarCoords(200, 220, 390, 20, 0, 0, 400, 300, 200, 36)
    expect(rightEdge.left).toBe(400 - 200 - 8)

    const bottomEdge = computeBarCoords(40, 290, 100, 50, 0, 0, 400, 300, 200, 36)
    expect(bottomEdge.top).toBe(300 - 36 - 8)
  })
})

describe('NoteGenerateModal source assembly', () => {
  it('combines primary video materials and reference notes in order', () => {
    const sources = buildNoteSources(['vid-1', 'vid-2'], ['notes/ch1.md'])
    expect(sources).toEqual([
      { kind: 'video', materialId: 'vid-1', role: 'primary', includeTranscript: true, includeSummary: true },
      { kind: 'video', materialId: 'vid-2', role: 'primary', includeTranscript: true, includeSummary: true },
      { kind: 'text', path: 'notes/ch1.md', role: 'reference' },
    ])
  })

  it('returns an empty list when nothing is selected', () => {
    expect(buildNoteSources([], [])).toEqual([])
  })
})

describe('TrashModal timestamp formatting', () => {
  it('returns empty string for zero timestamp and formatted date for valid epoch ms', () => {
    expect(formatDeletedAt(0)).toBe('')
    const formatted = formatDeletedAt(Date.UTC(2026, 5, 15, 8, 30))
    expect(formatted.length).toBeGreaterThan(0)
  })
})
