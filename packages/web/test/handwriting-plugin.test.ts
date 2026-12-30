import { readFileSync } from 'node:fs'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorSelection, EditorState } from '@codemirror/state'
import { describe, expect, it, vi } from 'vitest'
import {
  buildLivePreview,
  describeDecorations,
  docPathFacet,
  markdownSupport,
  pluginImageWidgetsFacet,
  PluginImageWidget,
} from '../src/editor/livePreview.ts'
import { WebPluginHost } from '../src/plugins/host.ts'
import type { GatewayClient } from '../src/gateway/client.ts'
import { switchWorkspace } from '../src/workspace/switchWorkspace.ts'
import { applyFrozenInsert, captureInsertTarget } from '../src/notes/record.ts'
import type { LiveInsertContext } from '../src/notes/record.ts'
import {
  StrokeHistory,
  classifyPointerInput,
  computeSamplePressure,
  computeStrokeBBox,
  hitTestStroke,
  strokeToSvgPath,
} from '../../../plugins/folio-handwriting/ink-engine.mjs'
import {
  conflictCopyPath,
  createInkBlockPaths,
  decodeInkBlockSvg,
  decodeInkBlockSvgResult,
  decodeOverlayJson,
  decodeOverlayJsonResult,
  encodeInkBlockSvg,
  encodeOverlayJson,
  isInkBlockImage,
  legacyOverlayPathForNote,
  overlayPathForNote,
  resolveNoteRelativePath,
} from '../../../plugins/folio-handwriting/svg-codec.mjs'
import { OverlayDocStore } from '../../../plugins/folio-handwriting/overlay-layer.mjs'
import { computeFreeformExtraBottom, computeMaxInkBottomDocY } from '../../../plugins/folio-handwriting/overlay-anchors.mjs'
import { InlineDocStore } from '../../../plugins/folio-handwriting/inline-block.mjs'

describe('folio.handwriting ink engine (pressure, palm rejection, eraser, history)', () => {
  it('enforces strict pen-only palm rejection by default and switches cleanly in all-input mode', () => {
    // Pen-only default (A3)
    expect(classifyPointerInput({ pointerType: 'pen', button: 0, buttons: 1 }, 'pen-only')).toBe('draw')
    expect(classifyPointerInput({ pointerType: 'pen', button: 5, buttons: 32 }, 'pen-only')).toBe('erase')
    expect(classifyPointerInput({ pointerType: 'touch', width: 14, height: 14 }, 'pen-only')).toBe('scroll')
    // Real touchscreens commonly report normal fingertips/thumbs at 38–64 CSS px
    expect(classifyPointerInput({ pointerType: 'touch', width: 48, height: 48 }, 'pen-only')).toBe('scroll')
    expect(classifyPointerInput({ pointerType: 'touch', width: 96, height: 96 }, 'pen-only')).toBe('ignore-palm')
    expect(classifyPointerInput({ pointerType: 'touch', width: 12, height: 12 }, 'pen-only', { activePenCount: 1 })).toBe('ignore-palm')
    expect(classifyPointerInput({ pointerType: 'mouse', button: 0 }, 'pen-only')).toBe('reject-mouse')

    // All-input mode
    expect(classifyPointerInput({ pointerType: 'mouse', button: 0 }, 'all')).toBe('draw')
    expect(classifyPointerInput({ pointerType: 'mouse', button: 2 }, 'all')).toBe('ignore')
    expect(classifyPointerInput({ pointerType: 'touch', width: 14, height: 14 }, 'all', { activeTouchCount: 1 })).toBe('draw')
    expect(classifyPointerInput({ pointerType: 'touch', width: 48, height: 48 }, 'all', { activeTouchCount: 1 })).toBe('draw')
    expect(classifyPointerInput({ pointerType: 'touch', width: 48, height: 48 }, 'all', { activeTouchCount: 2 })).toBe('scroll')
    expect(classifyPointerInput({ pointerType: 'touch', width: 96, height: 96 }, 'all', { activeTouchCount: 1 })).toBe('ignore-palm')
    expect(classifyPointerInput({ pointerType: 'touch', width: 14, height: 14 }, 'all', { activePenCount: 1 })).toBe('ignore-palm')
  })

  it('produces variable-width closed SVG outlines sensitive to stylus pressure', () => {
    const lowPressure = strokeToSvgPath({
      tool: 'pen',
      size: 6,
      points: [
        { x: 10, y: 50, p: 0.12 },
        { x: 40, y: 50, p: 0.12 },
        { x: 80, y: 50, p: 0.12 },
      ],
    })
    const highPressure = strokeToSvgPath({
      tool: 'pen',
      size: 6,
      points: [
        { x: 10, y: 50, p: 0.95 },
        { x: 40, y: 50, p: 0.95 },
        { x: 80, y: 50, p: 0.95 },
      ],
    })
    expect(lowPressure.startsWith('M')).toBe(true)
    expect(lowPressure.endsWith('Z')).toBe(true)
    expect(highPressure.startsWith('M')).toBe(true)
    expect(highPressure.endsWith('Z')).toBe(true)

    const ySpan = (path: string): number => {
      const ys: number[] = []
      for (const m of path.matchAll(/[MQ]\s*(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)) {
        ys.push(Number(m[2]))
      }
      return Math.max(...ys) - Math.min(...ys)
    }
    expect(ySpan(highPressure)).toBeGreaterThan(ySpan(lowPressure) * 2)

    // Single-point dot renders a clean circle
    const dot = strokeToSvgPath({ tool: 'pen', size: 4, points: [{ x: 25, y: 30, p: 0.6 }] })
    expect(dot).toContain('A')
    expect(dot.endsWith('Z')).toBe(true)
  })

  it('uses real stylus pressure and falls back to velocity pressure for mouse input', () => {
    const penP = computeSamplePressure({ pointerType: 'pen', pressure: 0.88, timeStamp: 100 }, null)
    expect(penP).toBeCloseTo(0.88, 2)

    // Pen pressure === 0 preserves previous stylus pressure instead of falling back to mouse velocity
    const zeroPenP = computeSamplePressure(
      { pointerType: 'pen', pressure: 0, timeStamp: 110, _localX: 200, _localY: 10 },
      { x: 10, y: 10, p: 0.88, t: 100 },
    )
    expect(zeroPenP).toBeCloseTo(0.88, 2)

    const slowMouse = computeSamplePressure(
      { pointerType: 'mouse', pressure: 0.5, timeStamp: 200, _localX: 12, _localY: 10 },
      { x: 10, y: 10, p: 0.5, t: 100 },
    )
    const fastMouse = computeSamplePressure(
      { pointerType: 'mouse', pressure: 0.5, timeStamp: 110, _localX: 110, _localY: 10 },
      { x: 10, y: 10, p: 0.5, t: 100 },
    )
    expect(slowMouse).toBeGreaterThan(fastMouse)
  })

  it('hit-tests strokes accurately and manages undo/redo history', () => {
    const stroke = {
      id: 's1',
      tool: 'pen' as const,
      colorId: 'ink',
      size: 4,
      points: [
        { x: 0, y: 0, p: 0.5 },
        { x: 100, y: 0, p: 0.5 },
      ],
      bbox: computeStrokeBBox(
        [
          { x: 0, y: 0, p: 0.5 },
          { x: 100, y: 0, p: 0.5 },
        ],
        4,
      ),
    }
    expect(hitTestStroke(stroke, 50, 4, 10)).toBe(true)
    expect(hitTestStroke(stroke, 50, 40, 10)).toBe(false)

    const hist = new StrokeHistory([])
    expect(hist.canUndo).toBe(false)
    hist.commit([stroke])
    expect(hist.strokes).toHaveLength(1)
    expect(hist.canUndo).toBe(true)
    expect(hist.undo()).toBe(true)
    expect(hist.strokes).toHaveLength(0)
    expect(hist.canRedo).toBe(true)
    expect(hist.redo()).toBe(true)
    expect(hist.strokes).toHaveLength(1)
  })
})

describe('folio.handwriting SVG & overlay codecs and path helpers', () => {
  it('round-trips inline SVG blocks with embedded pressure metadata and zero scripts/inline styles', () => {
    const svg = encodeInkBlockSvg({
      width: 680,
      height: 300,
      paper: 'grid',
      strokes: [
        {
          id: 's1',
          tool: 'pen',
          colorId: 'cobalt',
          size: 4,
          points: [
            { x: 12, y: 20, p: 0.3, tx: 15, ty: -10 },
            { x: 48, y: 42, p: 0.82, tx: 18, ty: -8 },
          ],
        },
        {
          id: 's2',
          tool: 'highlighter',
          colorId: 'amber',
          size: 18,
          points: [
            { x: 20, y: 100, p: 0.5 },
            { x: 140, y: 100, p: 0.5 },
          ],
        },
      ],
    })
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"')
    expect(svg).toContain('data-folio-ink="1"')
    expect(svg).toContain('fill="#fbfaf7"')
    expect(svg).not.toMatch(/<script\b/i)
    expect(svg).not.toMatch(/\bstyle=/i)

    const decoded = decodeInkBlockSvg(svg)
    expect(decoded).not.toBeNull()
    expect(decoded?.width).toBe(680)
    expect(decoded?.height).toBe(300)
    expect(decoded?.paper).toBe('grid')
    expect(decoded?.strokes).toHaveLength(2)
    expect(decoded?.strokes[0]?.points[1]).toMatchObject({ x: 48, y: 42, p: 0.82, tx: 18, ty: -8 })
    expect(decoded?.strokes[1]?.tool).toBe('highlighter')

    // Arbitrary SVG without metadata returns null / not_folio_ink cleanly
    expect(decodeInkBlockSvg('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>')).toBeNull()
    expect(decodeInkBlockSvgResult('<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>')).toEqual({
      ok: false,
      reason: 'not_folio_ink',
    })

    // Future version, wrong kind, corrupt JSON, and invalid stroke entries are strictly rejected
    expect(
      decodeInkBlockSvgResult(
        '<svg data-folio-ink="1"><metadata data-folio-ink-json="2">{"v":2,"kind":"inline-block","strokes":[]}</metadata></svg>',
      ),
    ).toMatchObject({ ok: false, reason: 'unsupported_version' })
    expect(
      decodeInkBlockSvgResult(
        '<svg data-folio-ink="1"><metadata data-folio-ink-json="1">{"v":1,"kind":"page-overlay","strokes":[]}</metadata></svg>',
      ),
    ).toMatchObject({ ok: false, reason: 'invalid_kind' })
    expect(
      decodeInkBlockSvgResult('<svg data-folio-ink="1"><metadata data-folio-ink-json="1">{broken</metadata></svg>'),
    ).toMatchObject({ ok: false, reason: 'corrupt_json' })
    expect(
      decodeOverlayJsonResult('{"v":99,"kind":"page-overlay","docPath":"a.md","strokes":[]}'),
    ).toMatchObject({ ok: false, reason: 'unsupported_version' })
    expect(
      decodeOverlayJsonResult('{"v":1,"kind":"inline-block","docPath":"a.md","strokes":[]}'),
    ).toMatchObject({ ok: false, reason: 'invalid_kind' })
    expect(
      decodeOverlayJsonResult('{"v":1,"kind":"page-overlay","docPath":"a.md","strokes":[{"points":"bad"}]}'),
    ).toMatchObject({ ok: false, reason: 'invalid_strokes' })
  })

  it('round-trips compact overlay JSON and separates colliding note names losslessly (P1-2)', () => {
    const json = encodeOverlayJson({
      docPath: 'course/第1讲.md',
      refWidth: 720,
      strokes: [{ id: 'o1', tool: 'pen', colorId: 'crimson', size: 4, points: [{ x: 10, y: 20, p: 0.7 }] }],
    })
    // Compact single-line JSON (no pretty-print indentation bloat)
    expect(json.trim().includes('\n')).toBe(false)
    const decoded = decodeOverlayJson(json)
    expect(decoded?.docPath).toBe('course/第1讲.md')
    expect(decoded?.strokes).toHaveLength(1)

    // P1-2: distinct extensions, whitespace, and percent literals map to distinct canonical paths
    expect(overlayPathForNote('course/第1讲.md')).toBe('course/assets/第1讲.md.overlay.ink.json')
    expect(overlayPathForNote('notes.md')).toBe('assets/notes.md.overlay.ink.json')
    const pMd = overlayPathForNote('a.md')
    const pMarkdown = overlayPathForNote('a.markdown')
    const pSpace = overlayPathForNote('a .md')
    const pPct = overlayPathForNote('a%20.md')
    expect(new Set([pMd, pMarkdown, pSpace, pPct]).size).toBe(4)
    expect(legacyOverlayPathForNote('a.md')).toBe('assets/a.overlay.ink.json')
    expect(conflictCopyPath('assets/a.md.overlay.ink.json', 1700)).toMatch(/^assets\/a\.md\.conflict-1700-[a-z0-9]+\.overlay\.ink\.json$/)
    expect(conflictCopyPath('assets/ink-1.svg', 1700)).toMatch(/^assets\/ink-1\.conflict-1700-[a-z0-9]+\.svg$/)

    const created = createInkBlockPaths('course/week1.md', 1700000000000)
    expect(created.mdRel).toMatch(/^assets\/ink-1700000000000-[a-z0-9]+\.svg$/)
    expect(created.workspacePath).toBe(`course/${created.mdRel}`)

    expect(resolveNoteRelativePath('course/week1.md', 'assets/ink-1.svg')).toBe('course/assets/ink-1.svg')
    expect(resolveNoteRelativePath('course/week1.md', '../shared/ink-1.svg')).toBe('shared/ink-1.svg')
    expect(resolveNoteRelativePath('course/week1.md', '../../escape.svg')).toBeNull()
    expect(resolveNoteRelativePath('course/week1.md', '.folio/secret.svg')).toBeNull()

    expect(isInkBlockImage('手写块', 'assets/ink-123.svg')).toBe(true)
    expect(isInkBlockImage('handwriting', 'assets/diagram.svg')).toBe(true)
    expect(isInkBlockImage('logo', 'assets/logo.svg')).toBe(false)
    expect(isInkBlockImage('photo', 'assets/photo.png')).toBe(false)
  })
})

describe('Live Preview pluginImageWidgetsFacet integration', () => {
  it('replaces matched Markdown images with PluginImageWidget off the cursor line and leaves other images intact', () => {
    const doc = '# 笔记\n\n![手写块](assets/ink-1.svg)\n\n![截图](assets/pic.png)\n\n正文'
    const state = EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.length),
      extensions: [
        markdownSupport(),
        docPathFacet.of('course/lec1.md'),
        pluginImageWidgetsFacet.of([
          {
            key: 'folio.handwriting:ink-block',
            spec: {
              match: info => isInkBlockImage(info.alt, info.rawUrl),
              mount: () => undefined,
            },
          },
        ]),
      ],
    })
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)
    if (tree === null) throw new Error('syntax tree not ready')

    const decos = buildLivePreview(state, [{ from: 0, to: state.doc.length }], tree, true)
    const widgets: unknown[] = []
    for (const c = decos.iter(); c.value !== null; c.next()) {
      const w = (c.value.spec as { widget?: unknown }).widget
      if (w !== undefined) widgets.push(w)
    }
    expect(widgets.filter(w => w instanceof PluginImageWidget)).toHaveLength(1)
    const infos = describeDecorations(decos)
    expect(infos.filter(i => i.kind === 'image')).toHaveLength(2)

    // Moving cursor onto the ink image line reveals raw Markdown source
    const onInkLine = EditorState.create({
      doc,
      selection: EditorSelection.cursor(doc.indexOf('ink-1.svg')),
      extensions: [
        markdownSupport(),
        docPathFacet.of('course/lec1.md'),
        pluginImageWidgetsFacet.of([
          {
            key: 'folio.handwriting:ink-block',
            spec: {
              match: info => isInkBlockImage(info.alt, info.rawUrl),
              mount: () => undefined,
            },
          },
        ]),
      ],
    })
    const onInkTree = ensureSyntaxTree(onInkLine, onInkLine.doc.length, 5000)
    if (onInkTree === null) throw new Error('syntax tree not ready')
    const onInkDecos = buildLivePreview(onInkLine, [{ from: 0, to: onInkLine.doc.length }], onInkTree, true)
    const onInkWidgets: unknown[] = []
    for (const c = onInkDecos.iter(); c.value !== null; c.next()) {
      const w = (c.value.spec as { widget?: unknown }).widget
      if (w instanceof PluginImageWidget) onInkWidgets.push(w)
    }
    expect(onInkWidgets).toHaveLength(0)
  })
})

describe('folio.handwriting OverlayDocStore lifecycle, flush serialization, and workspace isolation', () => {
  it('avoids leaking entries on read-only checks, preserves state across Edit<->Preview swaps, and isolates workspaces', async () => {
    let wsKey: string | null = 'ws-a:1'
    const writes: Array<{ path: string; ws: string | null }> = []
    const deletes: string[] = []
    let releaseFirstWrite: (() => void) | null = null
    let writeCalls = 0

    const store = new OverlayDocStore(
      {
        workspaceKey: () => wsKey,
        notify: vi.fn(),
      },
      {
        readText: async () => ({ exists: false, content: null }),
        writeText: async (relPath, _content, expectedWs) => {
          if (expectedWs !== undefined && expectedWs !== wsKey) return { ok: false, skipped: true }
          writeCalls += 1
          writes.push({ path: relPath, ws: wsKey })
          if (writeCalls === 1) {
            await new Promise<void>(resolve => {
              releaseFirstWrite = resolve
            })
          }
          return { ok: true }
        },
        deleteFile: async (relPath, expectedWs) => {
          if (expectedWs !== undefined && expectedWs !== wsKey) return { deleted: false, skipped: true }
          deletes.push(relPath)
          return { deleted: true }
        },
      },
    )

    // Read-only queries must not create refCount=0 leaks in docs
    expect(store.isWriting('notes/a.md')).toBe(false)
    expect(store.peek('notes/a.md')).toBeNull()
    expect(store.docs.size).toBe(0)

    // Retain, load cleanly, draw a stroke, and lock refWidth on first stroke
    const rec = store.retain('notes/a.md')
    await store.ensureLoaded('notes/a.md')
    store.setWriting('notes/a.md', true)
    rec.history.commit([{ id: 's1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 10, y: 10, p: 0.5 }] }])
    store.markDirty('notes/a.md', 648)
    expect(rec.refWidth).toBe(648)
    expect(rec.refWidthLocked).toBe(true)

    // Release followed by immediate retain in the same tick (Edit <-> Preview toggle) preserves state
    store.release('notes/a.md')
    const retainedAgain = store.retain('notes/a.md')
    await Promise.resolve()
    expect(retainedAgain).toBe(rec)
    expect(retainedAgain.writing).toBe(true)
    expect(retainedAgain.history.strokes).toHaveLength(1)

    // Concurrent flush awaits the in-flight write AND writes subsequent edits made mid-flight
    const firstFlush = store.flush('notes/a.md')
    expect(writes).toHaveLength(1)
    rec.history.commit([
      ...rec.history.strokes,
      { id: 's2', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: 20, y: 20, p: 0.6 }] },
    ])
    store.markDirty('notes/a.md', 720) // refWidth must remain locked at 648
    expect(rec.refWidth).toBe(648)

    const secondFlush = store.flush('notes/a.md')
    releaseFirstWrite!()
    await Promise.all([firstFlush, secondFlush])
    expect(writes).toHaveLength(2)

    // Workspace switch cancels pending writes and drops state without writing into the new workspace
    rec.history.commit([...rec.history.strokes, { id: 's3', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 30, y: 30, p: 0.5 }] }])
    store.markDirty('notes/a.md', 648)
    wsKey = 'ws-b:2'
    store.resetForWorkspace()
    store.release('notes/a.md')
    await Promise.resolve()
    expect(store.docs.size).toBe(0)
    expect(writes.every(w => w.ws === 'ws-a:1')).toBe(true)

    // Undoing to empty before a sidecar was ever written skips deleteFile (no trash churn)
    const fresh = store.retain('notes/fresh.md')
    await store.ensureLoaded('notes/fresh.md')
    fresh.history.commit([{ id: 's4', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 5, y: 5, p: 0.5 }] }])
    fresh.history.undo()
    store.markDirty('notes/fresh.md', 648)
    await store.flush('notes/fresh.md')
    expect(deletes).toHaveLength(0)
  })

  it('P0-1: refuses to overwrite or delete existing file when read fails or JSON is corrupt/unsupported', async () => {
    const writes: string[] = []
    const deletes: string[] = []
    const storeErr = new OverlayDocStore(
      { workspaceKey: () => 'ws-1:1', notify: vi.fn() },
      {
        readText: async () => {
          throw Object.assign(new Error('file exceeds the read limit'), { code: 'too_large' })
        },
        writeText: async relPath => {
          writes.push(relPath)
          return { ok: true }
        },
        deleteFile: async relPath => {
          deletes.push(relPath)
          return { deleted: true }
        },
      },
    )

    const rec = storeErr.retain('a.md')
    await storeErr.ensureLoaded('a.md')
    expect((rec as unknown as { status?: string }).status).toBe('error')
    // Even if caller tries to markDirty + flush, store must refuse to overwrite original file
    rec.history.commit([{ id: 's-new', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 1, y: 1, p: 0.5 }] }])
    storeErr.markDirty('a.md', 720)
    await storeErr.flush('a.md')
    expect(writes).toHaveLength(0)
    expect(deletes).toHaveLength(0)

    const storeCorrupt = new OverlayDocStore(
      { workspaceKey: () => 'ws-1:1', notify: vi.fn() },
      {
        readText: async () => ({ exists: true, content: '{"v":999,"kind":"page-overlay","strokes":[]}' }),
        writeText: async relPath => {
          writes.push(relPath)
          return { ok: true }
        },
        deleteFile: async relPath => {
          deletes.push(relPath)
          return { deleted: true }
        },
      },
    )
    const rec2 = storeCorrupt.retain('b.md')
    await storeCorrupt.ensureLoaded('b.md')
    expect((rec2 as unknown as { status?: string }).status).toBe('error')
    storeCorrupt.markDirty('b.md', 720)
    await storeCorrupt.flush('b.md')
    expect(writes).toHaveLength(0)
    expect(deletes).toHaveLength(0)
  })

  it('P0-2: blocks editing while loading so delayed load cannot wipe newly drawn strokes', async () => {
    let resolveRead!: (v: { exists: boolean; content: string | null }) => void
    const store = new OverlayDocStore(
      { workspaceKey: () => 'ws-1:1', notify: vi.fn() },
      {
        readText: () =>
          new Promise(resolve => {
            resolveRead = resolve
          }),
        writeText: async () => ({ ok: true }),
        deleteFile: async () => ({ deleted: true }),
      },
    )
    const rec = store.retain('slow.md')
    const loadPromise = store.ensureLoaded('slow.md')
    expect((rec as unknown as { status?: string }).status).toBe('loading')
    // Attempting to edit before load resolves must be rejected by store guard
    expect((store as unknown as { canEdit?: (docPath: string) => boolean }).canEdit?.('slow.md')).toBe(false)
    resolveRead({
      exists: true,
      content: encodeOverlayJson({
        docPath: 'slow.md',
        refWidth: 720,
        strokes: [{ id: 'old-1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 10, y: 10, p: 0.5 }] }],
      }),
    })
    await loadPromise
    expect((rec as unknown as { status?: string }).status).toBe('ready')
    expect((store as unknown as { canEdit?: (docPath: string) => boolean }).canEdit?.('slow.md')).toBe(true)
    expect(rec.history.strokes).toHaveLength(1)
  })

  it('P0-3: retains dirty unsaved strokes in memory when flush fails during view release so user can recover/retry', async () => {
    let failWrites = true
    let writeCount = 0
    const store = new OverlayDocStore(
      { workspaceKey: () => 'ws-1:1', notify: vi.fn() },
      {
        readText: async () => ({ exists: false, content: null }),
        writeText: async () => {
          writeCount += 1
          if (failWrites) throw new Error('ENOSPC: no space left on device')
          return { ok: true }
        },
        deleteFile: async () => ({ deleted: true }),
      },
    )
    const rec = store.retain('recover.md')
    await store.ensureLoaded('recover.md')
    rec.history.commit([{ id: 'precious', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 42, y: 42, p: 0.7 }] }])
    store.markDirty('recover.md', 720)
    store.release('recover.md')
    await new Promise(resolve => setTimeout(resolve, 220))
    // Save failed: store MUST keep the dirty record in memory instead of deleting it!
    expect(store.docs.has('recover.md')).toBe(true)
    expect(store.peek('recover.md')?.history.strokes).toHaveLength(1)

    // Reopening recovers the exact unsaved stroke and succeeds on retry
    const reopened = store.retain('recover.md')
    expect(reopened.history.strokes[0]?.id).toBe('precious')
    failWrites = false
    await store.flush('recover.md')
    expect(writeCount).toBeGreaterThanOrEqual(2)
    expect(reopened.dirty).toBe(false)
  })

  it('P1-2: loads owned legacy overlay file, migrates on save, blocks ambiguous legacy files, and isolates sibling extensions', async () => {
    const files = new Map<string, string>()
    files.set(
      'assets/a.overlay.ink.json',
      encodeOverlayJson({
        docPath: 'a.md',
        refWidth: 720,
        strokes: [{ id: 'legacy-a', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 10, y: 10, p: 0.5 }] }],
      }),
    )
    files.set(
      'assets/ambiguous.overlay.ink.json',
      JSON.stringify({ v: 1, kind: 'page-overlay', docPath: '', refWidth: 720, strokes: [] }),
    )

    const store = new OverlayDocStore(
      { workspaceKey: () => 'ws:1', notify: vi.fn() },
      {
        readText: async relPath => {
          const content = files.get(relPath)
          return content === undefined ? { exists: false, content: null } : { exists: true, content, mtimeMs: 100 }
        },
        writeText: async (relPath, content) => {
          files.set(relPath, content)
          return { ok: true, mtimeMs: 200 }
        },
        deleteFile: async relPath => {
          const existed = files.delete(relPath)
          return { deleted: existed }
        },
      },
    )

    // Sibling `a.markdown` must NOT load or overwrite `a.md`'s legacy sidecar
    const md2 = store.retain('a.markdown')
    await store.ensureLoaded('a.markdown')
    expect(md2.status).toBe('ready')
    expect(md2.history.strokes).toHaveLength(0)
    md2.history.commit([{ id: 'only-markdown', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: 30, y: 30, p: 0.5 }] }])
    store.markDirty('a.markdown', 720)
    await store.flush('a.markdown')
    expect(files.has('assets/a.markdown.overlay.ink.json')).toBe(true)
    expect(files.get('assets/a.overlay.ink.json')).toContain('legacy-a')

    // Confirmed owner `a.md` loads legacy strokes and migrates to canonical path on write
    const md1 = store.retain('a.md')
    await store.ensureLoaded('a.md')
    expect(md1.status).toBe('ready')
    expect(md1.history.strokes.map(s => s.id)).toEqual(['legacy-a'])
    md1.history.commit([...md1.history.strokes, { id: 'new-a', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 40, y: 40, p: 0.5 }] }])
    store.markDirty('a.md', 720)
    await store.flush('a.md')
    expect(files.get('assets/a.md.overlay.ink.json')).toContain('legacy-a')
    expect(files.get('assets/a.md.overlay.ink.json')).toContain('new-a')

    // Ambiguous legacy file (empty docPath) is refused and preserved untouched
    const amb = store.retain('ambiguous.md')
    await store.ensureLoaded('ambiguous.md')
    expect(amb.status).toBe('error')
    expect(amb.errorCode).toBe('ownership_ambiguous')
    expect(files.has('assets/ambiguous.overlay.ink.json')).toBe(true)
  })

  it('P0-3: switchWorkspace flushes dirty plugins while old workspace is bound and aborts when plugin flush fails', async () => {
    const events: string[] = []
    const stamp = { workspaceId: 'ws-a', workspaceEpoch: 1, backendInstanceId: 'srv-1' }
    let flushShouldSucceed = false

    const makeDeps = () => ({
      client: {
        request: vi.fn(async (method: string) => {
          events.push(method)
          if (method === 'workspace/validate') return { workspaceId: 'ws-b', path: '/tmp/ws-b' }
          if (method === 'workspace/open') return { path: '/tmp/ws-b' }
          return {}
        }),
      } as unknown as Parameters<typeof switchWorkspace>[0]['client'],
      targetPath: '/tmp/ws-b',
      sourceStamp: stamp,
      currentWorkspaceId: 'ws-a',
      getEditor: () => ({ groups: [{ id: 1, tabs: ['a.md'], active: 'a.md' }], activeGroup: 1, nextId: 2 }),
      docs: {
        workspaceStamp: stamp,
        get: () => ({ entryId: 1, dirty: false }),
        getText: () => '# A',
      } as unknown as Parameters<typeof switchWorkspace>[0]['docs'],
      confirm: vi.fn(async () => 'confirm' as const),
      saveTab: vi.fn(async () => true),
      beforeOpenFlush: async () => {
        events.push('plugin-flush')
        return flushShouldSucceed
      },
    })

    // When plugin flush fails, workspace/open must NOT be called
    const aborted = await switchWorkspace(makeDeps())
    expect(aborted.status).toBe('aborted')
    expect(events).toEqual(['workspace/validate', 'plugin-flush'])

    // When plugin flush succeeds, it runs BEFORE workspace/open
    events.length = 0
    flushShouldSucceed = true
    const opened = await switchWorkspace(makeDeps())
    expect(opened.status).toBe('opened')
    expect(events).toEqual(['workspace/validate', 'plugin-flush', 'workspace/open'])
  })

  it('P1-1: frozen insert ignores later selection changes and cancels safely if text was edited while SVG was being written', () => {
    const stamp = { workspaceId: 'ws-1', workspaceEpoch: 1, backendInstanceId: 'srv-1' }
    let state = EditorState.create({
      doc: '第一段\n\n第二段\n\n第三段选中文本',
      selection: EditorSelection.cursor(3),
    })
    let editSeq = 1
    const liveView = {
      get state() {
        return state
      },
      dispatch(spec: Parameters<EditorState['update']>[0]) {
        state = state.update(spec).state
      },
    }
    const ctx = {
      docs: {
        get: () => ({ entryId: 7, revision: 1, editSeq }),
        registerBuffer: () => undefined,
        bumpEdit: () => {
          editSeq += 1
        },
      },
      liveEditors: new Map([['note.md', liveView]]),
      editorCache: new Map(),
      pendingEditorInsert: {
        peekCursor: () => ({ from: 3, to: 3 }),
        peekRange: () => undefined,
        clearRange: () => undefined,
        queue: () => undefined,
      },
      openTabs: () => ['note.md'],
      currentStamp: () => stamp,
      activateTab: () => undefined,
    } as unknown as LiveInsertContext

    const frozen = captureInsertTarget(ctx, 'note.md')
    expect(frozen).not.toBeNull()

    // Simulate user selecting paragraph 3 while async SVG write is in flight (without editing text)
    const p3Start = state.doc.toString().indexOf('第三段选中文本')
    state = state.update({ selection: EditorSelection.range(p3Start, p3Start + '第三段选中文本'.length) }).state

    const okOutcome = applyFrozenInsert(ctx, frozen!, '\n![手写块](assets/ink-1.svg)\n\n')
    expect(okOutcome.ok).toBe(true)
    // Paragraph 3 selected text must remain completely intact!
    expect(state.doc.toString()).toContain('第三段选中文本')
    expect(state.doc.toString()).toContain('第一段\n![手写块](assets/ink-1.svg)')

    // If document text changed while async write was in flight (`editSeq` bumped), insert must abort
    const frozen2 = captureInsertTarget(ctx, 'note.md')
    editSeq += 1
    const staleOutcome = applyFrozenInsert(ctx, frozen2!, '\n![手写块](assets/ink-2.svg)\n\n')
    expect(staleOutcome.ok).toBe(false)
    expect(staleOutcome.reason).toBe('version_changed')
  })

  it('P1-5 + P0-3: InlineDocStore retains dirty strokes on failed flush and protects corrupt SVGs', async () => {
    let failWrite = true
    const store = new InlineDocStore(
      { workspaceKey: () => 'ws:1', notify: vi.fn() },
      {
        readText: async relPath => {
          if (relPath === 'assets/corrupt.svg') {
            return { exists: true, content: '<svg data-folio-ink="1"><metadata data-folio-ink-json="1">{bad</metadata></svg>', mtimeMs: 10 }
          }
          return {
            exists: true,
            content: encodeInkBlockSvg({ width: 720, height: 260, paper: 'dot', strokes: [] }),
            mtimeMs: 10,
          }
        },
        writeText: async () => {
          if (failWrite) throw new Error('disk full')
          return { ok: true, mtimeMs: 20 }
        },
        deleteFile: async () => ({ deleted: true }),
      },
    )

    const bad = store.retain('assets/corrupt.svg', 'note.md')
    await store.ensureLoaded(bad)
    expect(bad.status).toBe('error')
    expect(store.canEdit(bad)).toBe(false)

    const good = store.retain('assets/ink-ok.svg', 'note.md')
    await store.ensureLoaded(good)
    expect(good.status).toBe('ready')
    good.history.commit([{ id: 'keep-me', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 20, y: 20, p: 0.5 }] }])
    store.markDirty(good)
    store.release(good)
    await new Promise(resolve => setTimeout(resolve, 220))
    // Must stay in store after failed flush!
    expect(store.peek('assets/ink-ok.svg', 'ws:1')?.history.strokes[0]?.id).toBe('keep-me')
    failWrite = false
    const retry = await store.flushRecord(good)
    expect(retry.ok).toBe(true)
    expect(good.dirty).toBe(false)
  })
})

describe('folio.handwriting CSS visibility contract and WebPluginHost stability', () => {
  it('enforces [hidden] display:none overrides on styled dock buttons and overlay canvas', () => {
    const css = readFileSync(new URL('../../../plugins/folio-handwriting/style.css', import.meta.url), 'utf8')
    expect(css).toMatch(/\.folio-hw-dock-btn\[hidden\]\s*\{[^}]*display:\s*none/)
    expect(css).toMatch(/\.folio-hw-overlay-canvas\[hidden\]\s*\{[^}]*display:\s*none/)
    // Freeform bottom expansion must target the inner <article>, never the [data-testid='markdown-preview'] scroll container itself
    expect(css).toMatch(/\[data-folio-hw-extend='true'\]\[data-testid='markdown-preview'\]\s*>\s*article\s*\{[^}]*padding-bottom:/)
    expect(css).not.toMatch(/\[data-folio-hw-extend='true'\]\[data-testid='markdown-preview'\]\s*\{/)
  })

  it('computes on-demand OneNote-style vertical freeform padding without pre-expanding on toggle and preserves lowest ink after exiting', () => {
    const baseArgs = {
      viewportHeight: 720,
      docTopOffset: 38,
      naturalContentBottom: 90,
      baseBottomPadding: 96,
      maxInkBottomDocY: 0,
      desiredScrollTop: 0,
      currentExtraBottom: 0,
    }

    // Untouched short note outside writing mode -> zero extra padding
    expect(computeFreeformExtraBottom({ ...baseArgs, writing: false, visible: true })).toBe(0)

    // Turning on writing mode alone does NOT pre-allocate blank tail space (scrollbar stays unchanged)
    expect(computeFreeformExtraBottom({ ...baseArgs, writing: true, visible: true })).toBe(0)
    expect(
      computeFreeformExtraBottom({ ...baseArgs, naturalContentBottom: 2400, writing: true, visible: true }),
    ).toBe(0)

    // Annotating near the top/middle of the page does NOT expand the scrollbar
    expect(
      computeFreeformExtraBottom({
        ...baseArgs,
        writing: true,
        visible: true,
        maxInkBottomDocY: 120,
        inkTriggered: true,
      }),
    ).toBe(0)

    // Writing near the bottom edge of the viewport expands on demand
    const nearBottomInkExtra = computeFreeformExtraBottom({
      ...baseArgs,
      writing: true,
      visible: true,
      maxInkBottomDocY: 560,
      inkTriggered: true,
    })
    expect(nearBottomInkExtra).toBeGreaterThan(400)

    // Explicit bottom overscroll (wheel / touch pull-up) extends the canvas and stays idempotent on passive frames
    const firstOverscroll = computeFreeformExtraBottom({
      ...baseArgs,
      writing: true,
      visible: true,
      desiredScrollTop: 80,
      expandRequested: true,
    })
    expect(firstOverscroll).toBeGreaterThan(900)
    expect(
      computeFreeformExtraBottom({ ...baseArgs, writing: true, visible: true, currentExtraBottom: firstOverscroll }),
    ).toBe(firstOverscroll)

    // Pulling further downward extends in viewport chunks
    const afterPull = computeFreeformExtraBottom({
      ...baseArgs,
      writing: true,
      visible: true,
      desiredScrollTop: 900,
      currentExtraBottom: firstOverscroll,
      expandRequested: true,
    })
    expect(afterPull).toBeGreaterThan(firstOverscroll + 400)

    // Deep page-anchored freeform stroke below a 2-line note
    const maxBottom = computeMaxInkBottomDocY(
      [
        {
          id: 'g-free',
          anchor: { kind: 'page' },
          strokes: [{ id: 's1', tool: 'pen', size: 4, points: [{ x: 40, y: 2400, p: 0.5 }], bbox: [30, 2390, 120, 2460] }],
        },
      ],
      () => null,
      { left: 100, top: 38, width: 720, height: 90 },
      { left: 0, top: 0, width: 1200, height: 720 },
    )
    expect(maxBottom).toBe(2460)

    // Exiting writing mode collapses empty tail pages while keeping enough height to view the lowest stroke
    const viewOnlyExtra = computeFreeformExtraBottom({
      ...baseArgs,
      writing: false,
      visible: true,
      maxInkBottomDocY: maxBottom,
      currentExtraBottom: afterPull + 1000,
    })
    expect(viewOnlyExtra).toBe(Math.ceil(38 + 2460 + 120 - (90 + 96)))

    // Hiding ink restores untouched note height
    expect(
      computeFreeformExtraBottom({ ...baseArgs, writing: false, visible: false, maxInkBottomDocY: maxBottom }),
    ).toBe(0)
  })

  it('keeps editorExtensions/editorImageWidgets/editorOverlays references stable across unrelated host emissions and notifies workspace changes', () => {
    const client = {
      request: vi.fn(),
    } as unknown as GatewayClient
    const host = new WebPluginHost({
      client,
      getStamp: () => null,
      getActiveFile: () => 'notes/a.md',
      getActiveFileText: () => '# A',
      openFile: () => undefined,
      notify: () => undefined,
    })

    const snap1 = host.getSnapshot()
    host.notifyWorkspaceChanged('ws-1:1')
    const snap2 = host.getSnapshot()
    expect(snap2.editorExtensions).toBe(snap1.editorExtensions)
    expect(snap2.editorOverlays).toBe(snap1.editorOverlays)
    expect(snap2.editorImageWidgets).toBe(snap1.editorImageWidgets)
  })
})
