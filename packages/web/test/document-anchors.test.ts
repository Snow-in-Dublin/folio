import { describe, expect, it } from 'vitest'
import { indexMarkdownBlocks, normalizeDocText, resolveAnchorInBlocks } from '../src/editor/documentBlocks.ts'
import {
  GroupHistory,
  applyDocumentChangeToLiveAnchors,
  computeGroupProjection,
  computeHorizontalOverflow,
  convertViewportStrokeToGroupLocal,
  selectTargetGroupForStroke,
  unprojectPoint,
} from '../../../plugins/folio-handwriting/overlay-anchors.mjs'
import {
  OVERLAY_FORMAT_VERSION,
  decodeOverlayJsonResult,
  encodeOverlayJson,
  v1BackupPath,
} from '../../../plugins/folio-handwriting/svg-codec.mjs'

describe('P1-4 documentBlocks indexer & 3-tier anchor disambiguation', () => {
  it('indexes frontmatter, headings, paragraphs, single/multiline math, images, lists, and UTF-16 CJK/emoji offsets identically', () => {
    const raw = [
      '---',
      'title: 物理 🚀',
      '---',
      '',
      '# 质能方程推导',
      '',
      '前面一段中文介绍与 😀 表情。',
      '',
      '$$E = mc^2$$',
      '',
      '$$',
      'F = ma',
      '$$',
      '',
      '![示意图](assets/diagram.png)',
      '',
      '- 第一项',
      '  - 嵌套子项',
      '',
    ].join('\r\n')

    const norm = normalizeDocText(raw)
    const blocks = indexMarkdownBlocks(raw)
    const types = blocks.map(b => b.blockType)
    expect(types).toEqual([
      'frontmatter',
      'heading',
      'paragraph',
      'math-block',
      'math-block',
      'image',
      'list-item',
      'list-item',
    ])
    for (const blk of blocks) {
      expect(norm.slice(blk.from, blk.to)).toBe(blk.exact)
    }
    const math1 = blocks.find(b => b.exact === '$$E = mc^2$$')
    expect(math1?.blockType).toBe('math-block')
    const math2 = blocks.find(b => b.exact === '$$\nF = ma\n$$')
    expect(math2?.blockType).toBe('math-block')
  })

  it('tracks target across preceding inserts/heading edits, refuses to steal duplicate formula on delete, and re-attaches on Undo', () => {
    const initial = [
      '# 质能方程',
      '',
      '第一段前文介绍。',
      '',
      '$$E = mc^2$$',
      '',
      '第一段后文说明。',
      '',
      '第二段独立上下文。',
      '',
      '$$E = mc^2$$',
      '',
      '结尾说明。',
    ].join('\n')

    const initBlocks = indexMarkdownBlocks(initial)
    const mathBlocks = initBlocks.filter(b => b.blockType === 'math-block')
    expect(mathBlocks).toHaveLength(2)
    const target1 = mathBlocks[0]!
    const anchor = {
      blockType: target1.blockType,
      source: {
        from: target1.from,
        to: target1.to,
        exact: target1.exact,
        prefix: target1.prefix,
        suffix: target1.suffix,
      },
    }

    // 1. Insert a 3rd identical formula AND edit heading above target1 -> MUST stay bound to original target1 (now index 1)
    const insertedAbove = initial.replace(
      '# 质能方程\n\n',
      () => '# 相对论能量方程\n\n新增前置公式：\n\n$$E = mc^2$$\n\n新增过渡段落。\n\n',
    )
    const afterInsertBlocks = indexMarkdownBlocks(insertedAbove)
    const afterInsertMaths = afterInsertBlocks.filter(b => b.blockType === 'math-block')
    expect(afterInsertMaths).toHaveLength(3)
    const res1 = resolveAnchorInBlocks(anchor, afterInsertBlocks, insertedAbove)
    expect(res1.status).toBe('matched')
    if (res1.status === 'matched') {
      expect(res1.block.from).toBe(afterInsertMaths[1]!.from)
      expect(res1.block.suffix).toContain('第一段后文说明')
    }

    // 2. Delete original target1 -> MUST report `deleted` (NEVER silently jump to duplicate #0 or #2!)
    const deletedDoc = insertedAbove.replace('第一段前文介绍。\n\n$$E = mc^2$$\n\n第一段后文说明。', '第一段前文介绍。\n\n第一段后文说明。')
    const deletedBlocks = indexMarkdownBlocks(deletedDoc)
    expect(deletedBlocks.filter(b => b.blockType === 'math-block')).toHaveLength(2)
    const resDeleted = resolveAnchorInBlocks(anchor, deletedBlocks, deletedDoc, { deletedInSession: true })
    expect(resDeleted.status).toBe('deleted')

    // Even on fresh reopen (without `deletedInSession`), unrelated duplicates with different context are NOT stolen
    const resReopenDeleted = resolveAnchorInBlocks(anchor, deletedBlocks, deletedDoc)
    expect(resReopenDeleted.status).toBe('deleted')

    // 3. Undo restores original target1 -> without transaction proof (`restoredRange`), active deletion stays `deleted`;
    // with transaction-proven `restoredRange` at the deleted site, it automatically re-attaches!
    expect(resolveAnchorInBlocks(anchor, afterInsertBlocks, insertedAbove, { deletedInSession: true }).status).toBe('deleted')
    const resRestored = resolveAnchorInBlocks(anchor, afterInsertBlocks, insertedAbove, {
      deletedInSession: true,
      restoredRange: { from: afterInsertMaths[1]!.from, to: afterInsertMaths[1]!.to },
    })
    expect(resRestored.status).toBe('matched')
    if (resRestored.status === 'matched') {
      expect(resRestored.block.from).toBe(afterInsertMaths[1]!.from)
    }

    // 4. Two indistinguishable duplicates with identical surrounding context -> `ambiguous` with both candidates
    const dupSameCtx = ['相同上文', '', '$$x + y$$', '', '相同下文', '', '相同上文', '', '$$x + y$$', '', '相同下文'].join('\n')
    const dupBlocks = indexMarkdownBlocks(dupSameCtx)
    const dupMaths = dupBlocks.filter(b => b.blockType === 'math-block')
    const shiftedAnchor = {
      blockType: 'math-block',
      source: {
        from: 999,
        to: 1008,
        exact: '$$x + y$$',
        prefix: dupMaths[0]!.prefix,
        suffix: dupMaths[0]!.suffix,
      },
    }
    const resAmbig = resolveAnchorInBlocks(shiftedAnchor, dupBlocks, dupSameCtx)
    expect(resAmbig.status).toBe('ambiguous')
    if (resAmbig.status === 'ambiguous') {
      expect(resAmbig.candidates).toHaveLength(2)
    }
  })

  it('acceptance regressions: deleting #1 leaving only unrelated #2 never steals #2; inserting duplicate at exact old offset never steals new #0', () => {
    const dupInitial = [
      '# 双公式防串绑测试',
      '',
      '第一处公式前文上下文。',
      '',
      '$$E = mc^2$$',
      '',
      '第一处公式后文说明。',
      '',
      '第二处独立段落与公式：',
      '',
      '$$E = mc^2$$',
      '',
      '结尾说明。',
      '',
    ].join('\n')

    const initBlocks = indexMarkdownBlocks(dupInitial)
    const initMaths = initBlocks.filter(b => b.blockType === 'math-block')
    expect(initMaths).toHaveLength(2)
    const f1 = initMaths[0]!
    const anchor1 = {
      blockType: f1.blockType,
      source: { from: f1.from, to: f1.to, exact: f1.exact, prefix: f1.prefix, suffix: f1.suffix },
    }

    // Bug 1: Delete #1 leaving ONLY unrelated #2 (exactCandidates.length === 1)
    const afterDelete1 = dupInitial.replace('$$E = mc^2$$\n\n第一处公式后文说明。', '\n\n第一处公式后文说明。')
    const delBlocks = indexMarkdownBlocks(afterDelete1)
    expect(delBlocks.filter(b => b.blockType === 'math-block')).toHaveLength(1)
    // Both persisted `orphaned: true` AND raw external deletion without `orphaned` MUST refuse to steal #2
    expect(resolveAnchorInBlocks({ ...anchor1, orphaned: true }, delBlocks, afterDelete1).status).toBe('deleted')
    expect(resolveAnchorInBlocks(anchor1, delBlocks, afterDelete1).status).toBe('deleted')

    // Restoring #1 in its original context MUST re-attach cleanly even from `orphaned: true`
    const restoredRes = resolveAnchorInBlocks({ ...anchor1, orphaned: true }, initBlocks, dupInitial)
    expect(restoredRes.status).toBe('matched')
    if (restoredRes.status === 'matched') {
      expect(restoredRes.block.from).toBe(f1.from)
    }

    // Bug 2: Insert identical `$$E = mc^2$$` right at #1's EXACT old offset (`f1.from`)
    const afterInsertBefore1 =
      dupInitial.slice(0, f1.from) + '$$E = mc^2$$\n\n' + dupInitial.slice(f1.from)
    const threeBlocks = indexMarkdownBlocks(afterInsertBefore1)
    const threeMaths = threeBlocks.filter(b => b.blockType === 'math-block')
    expect(threeMaths).toHaveLength(3)
    expect(threeMaths[0]!.from).toBe(f1.from) // newly inserted #0 now occupies old offset!
    expect(threeMaths[1]!.suffix).toContain('第一处公式后文说明') // original #1 shifted to index 1!

    // Without synced sidecar (external edit), Tier 1 MUST NOT blindly pick new #0 at old offset -> ambiguous!
    const externalRes = resolveAnchorInBlocks(anchor1, threeBlocks, afterInsertBefore1)
    expect(externalRes.status).toBe('ambiguous')

    // With synced sidecar updated on document save (source moved to threeMaths[1]), reload MUST lock onto original #1!
    const syncedAnchor = {
      blockType: threeMaths[1]!.blockType,
      source: {
        from: threeMaths[1]!.from,
        to: threeMaths[1]!.to,
        exact: threeMaths[1]!.exact,
        prefix: threeMaths[1]!.prefix,
        suffix: threeMaths[1]!.suffix,
      },
    }
    const syncedRes = resolveAnchorInBlocks(syncedAnchor, threeBlocks, afterInsertBefore1)
    expect(syncedRes.status).toBe('matched')
    if (syncedRes.status === 'matched') {
      expect(syncedRes.block.from).toBe(threeMaths[1]!.from)
    }

    // Normal single-formula relocation (insert 3 paragraphs before single formula) MUST still work even externally!
    const singleInitial = '---\ntitle: t\n---\n\n# H\n\n介绍文字。\n\n$$E = mc^2$$\n\n公式后文说明。\n'
    const singleBlocks0 = indexMarkdownBlocks(singleInitial)
    const sf0 = singleBlocks0.find(b => b.blockType === 'math-block')!
    const singleShifted = singleInitial.replace('$$E = mc^2$$', () => '新增一段\n\n新增二段\n\n新增三段\n\n$$E = mc^2$$')
    const singleBlocks1 = indexMarkdownBlocks(singleShifted)
    const singleRes = resolveAnchorInBlocks(
      { blockType: 'math-block', source: { from: sf0.from, to: sf0.to, exact: sf0.exact, prefix: sf0.prefix, suffix: sf0.suffix } },
      singleBlocks1,
      singleShifted,
    )
    expect(singleRes.status).toBe('matched')

    // Codec round-trips `orphaned: true`, `orphanMeta`, and `headingPath` cleanly
    const orphanedJson = encodeOverlayJson({
      docPath: 'dup.md',
      refWidth: 720,
      groups: [
        {
          id: 'g-orph',
          anchor: {
            kind: 'block',
            blockType: 'math-block',
            orphaned: true,
            orphanMeta: {
              deletedFrom: f1.from,
              deletedTo: f1.from,
              excludedRanges: [{ from: 80, to: 92 }],
              remainingCount: 1,
            },
            source: { ...anchor1.source, headingPath: ['# 双公式防串绑测试'] },
          },
          referenceBounds: { x: 100, y: 100, width: 70, height: 25 },
          fallbackOrigin: { x: 135, y: 112 },
          transform: 'content-scale',
          strokes: [{ id: 's1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 0, y: 0, p: 0.5 }] }],
        },
      ],
    })
    const decOrph = decodeOverlayJsonResult(orphanedJson)
    expect(decOrph.ok).toBe(true)
    if (decOrph.ok) {
      const a = decOrph.doc.groups[0]!.anchor
      expect(a.kind).toBe('block')
      if (a.kind === 'block') {
        expect(a.orphaned).toBe(true)
        expect(a.source.headingPath).toEqual(['# 双公式防串绑测试'])
        expect(a.orphanMeta).toEqual({
          deletedFrom: f1.from,
          deletedTo: f1.from,
          excludedRanges: [{ from: 80, to: 92 }],
          remainingCount: 1,
        })
      }
    }
  })

  it('same-template regression (F1 variant): deleting #1 never steals identical #2 in-session, Ctrl+Z re-attaches #1, save+reopen stays orphaned, and heading rename still relocates', () => {
    const intro = '根据已知条件，可得下面的静止能量公式：'
    const tail = '代入题目给出的质量和光速，计算结果如下。'
    const templateDoc = `# 例题一\n\n${intro}\n\n$$E = mc^2$$\n\n${tail}\n\n# 例题二\n\n${intro}\n\n$$E = mc^2$$\n\n${tail}\n\n结尾说明。`

    const initBlocks = indexMarkdownBlocks(templateDoc)
    const initMaths = initBlocks.filter(b => b.blockType === 'math-block')
    expect(initMaths).toHaveLength(2)
    const f1 = initMaths[0]!
    const f2 = initMaths[1]!
    expect(f1.headingPath).toEqual(['# 例题一'])
    expect(f2.headingPath).toEqual(['# 例题二'])

    const group: import('../../../plugins/folio-handwriting/overlay-anchors.mjs').AnchorGroup = {
      id: 'g-tpl',
      anchor: {
        kind: 'block',
        blockType: 'math-block',
        source: {
          from: f1.from,
          to: f1.to,
          exact: f1.exact,
          prefix: f1.prefix,
          suffix: f1.suffix,
          headingPath: f1.headingPath,
        },
      },
      referenceBounds: { x: 100, y: 100, width: 70, height: 25 },
      fallbackOrigin: { x: 135, y: 112 },
      transform: 'content-scale',
      strokes: [{ id: 's-tpl', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 0, y: 0, p: 0.5 }] }],
    }

    // 1. Delete Formula #1 via editor transaction (WITHOUT saving):
    const deletedDoc = templateDoc.slice(0, f1.from) + templateDoc.slice(f1.to)
    const deletedBlocks = indexMarkdownBlocks(deletedDoc)
    const remMaths = deletedBlocks.filter(b => b.blockType === 'math-block')
    expect(remMaths).toHaveLength(1)
    const delLen = f1.to - f1.from

    const liveMap = new Map<string, import('../../../plugins/folio-handwriting/overlay-anchors.mjs').LiveAnchorTrackState>()
    applyDocumentChangeToLiveAnchors(
      [group],
      liveMap,
      {
        docPath: 'template.md',
        isExternal: false,
        isUndo: false,
        isRedo: false,
        mapPos: (pos: number) => (pos <= f1.from ? pos : pos <= f1.to ? f1.from : pos - delLen),
        changes: [{ fromA: f1.from, toA: f1.to, fromB: f1.from, toB: f1.from }],
        docLength: deletedDoc.length,
        getSlice: () => '',
      },
      deletedBlocks,
    )

    const stAfterDelete = liveMap.get('g-tpl')!
    expect(stAfterDelete.deletedInSession).toBe(true)
    expect(stAfterDelete.deletedRange).toEqual({ from: f1.from, to: f1.from })
    expect(stAfterDelete.excludedSiblings).toEqual([{ from: remMaths[0]!.from, to: remMaths[0]!.to }])
    expect(stAfterDelete.restoredRange).toBeNull()

    // Runtime resolution MUST stay `deleted` (NEVER jump to Formula #2!)
    const runtimeAfterDelete = resolveAnchorInBlocks(
      { blockType: 'math-block', source: group.anchor.source! },
      deletedBlocks,
      deletedDoc,
      {
        liveRange: { from: stAfterDelete.from, to: stAfterDelete.to },
        deletedInSession: stAfterDelete.deletedInSession,
        deletedRange: stAfterDelete.deletedRange,
        restoredRange: stAfterDelete.restoredRange,
        excludedRanges: stAfterDelete.excludedSiblings,
      },
    )
    expect(runtimeAfterDelete.status).toBe('deleted')

    // 2. Immediate Ctrl+Z Undo restores Formula #1 at `f1.from..f1.to`:
    applyDocumentChangeToLiveAnchors(
      [group],
      liveMap,
      {
        docPath: 'template.md',
        isExternal: false,
        isUndo: true,
        isRedo: false,
        mapPos: (pos: number, assoc = 1) =>
          pos < f1.from ? pos : pos === f1.from ? (assoc < 0 ? f1.from : f1.to) : pos + delLen,
        changes: [{ fromA: f1.from, toA: f1.from, fromB: f1.from, toB: f1.to }],
        docLength: templateDoc.length,
        getSlice: (a: number, b: number) => templateDoc.slice(a, b),
      },
      initBlocks,
    )

    const stAfterUndo = liveMap.get('g-tpl')!
    expect(stAfterUndo.excludedSiblings).toEqual([{ from: f2.from, to: f2.to }])
    expect(stAfterUndo.restoredRange).toEqual({ from: f1.from, to: f1.to })

    const runtimeAfterUndo = resolveAnchorInBlocks(
      { blockType: 'math-block', source: group.anchor.source! },
      initBlocks,
      templateDoc,
      {
        liveRange: { from: stAfterUndo.from, to: stAfterUndo.to },
        deletedInSession: stAfterUndo.deletedInSession,
        deletedRange: stAfterUndo.deletedRange,
        restoredRange: stAfterUndo.restoredRange,
        excludedRanges: stAfterUndo.excludedSiblings,
      },
    )
    expect(runtimeAfterUndo.status).toBe('matched')
    if (runtimeAfterUndo.status === 'matched') {
      expect(runtimeAfterUndo.block.from).toBe(f1.from)
      expect(runtimeAfterUndo.block.headingPath).toEqual(['# 例题一'])
    }

    // 3. Delete -> Save (persisting `orphaned: true` + `orphanMeta`) -> Reload MUST stay `deleted`,
    // AND Undo without reload MUST stay attached across subsequent frames (`deletedInSession: false` overrides stale `orphaned: true`)!
    const savedOrphanAnchor = {
      blockType: 'math-block',
      orphaned: true,
      orphanMeta: {
        deletedFrom: f1.from,
        deletedTo: f1.from,
        excludedRanges: [{ from: remMaths[0]!.from, to: remMaths[0]!.to }],
        remainingCount: 1,
      },
      source: group.anchor.source!,
    }
    expect(resolveAnchorInBlocks(savedOrphanAnchor, deletedBlocks, deletedDoc).status).toBe('deleted')
    // External deletion without `orphaned: true` also refuses cross-section hijacking from `# 例题一` to `# 例题二`
    expect(resolveAnchorInBlocks({ blockType: 'math-block', source: group.anchor.source! }, deletedBlocks, deletedDoc).status).toBe(
      'deleted',
    )
    // After delete -> save -> Undo without reload, active session (`deletedInSession: false`) stays attached to Formula #1
    const afterSaveThenUndo = resolveAnchorInBlocks(savedOrphanAnchor, initBlocks, templateDoc, {
      liveRange: { from: f1.from, to: f1.to },
      deletedInSession: false,
    })
    expect(afterSaveThenUndo.status).toBe('matched')
    if (afterSaveThenUndo.status === 'matched') {
      expect(afterSaveThenUndo.block.from).toBe(f1.from)
    }

    // 4. Extreme case: 100%-identical sections (EVEN identical headings `# 例题` / `# 例题`)
    const identicalDoc = `# 例题\n\n${intro}\n\n$$E = mc^2$$\n\n${tail}\n\n# 例题\n\n${intro}\n\n$$E = mc^2$$\n\n${tail}\n`
    const idBlocks = indexMarkdownBlocks(identicalDoc)
    const idMaths = idBlocks.filter(b => b.blockType === 'math-block')
    const id1 = idMaths[0]!
    const idDelDoc = identicalDoc.slice(0, id1.from) + identicalDoc.slice(id1.to)
    const idDelBlocks = indexMarkdownBlocks(idDelDoc)
    const idRem = idDelBlocks.filter(b => b.blockType === 'math-block')[0]!
    const idAnchor = {
      blockType: 'math-block',
      orphaned: true,
      orphanMeta: {
        deletedFrom: id1.from,
        deletedTo: id1.from,
        excludedRanges: [{ from: idRem.from, to: idRem.to }],
        remainingCount: 1,
      },
      source: {
        from: id1.from,
        to: id1.to,
        exact: id1.exact,
        prefix: id1.prefix,
        suffix: id1.suffix,
        headingPath: id1.headingPath,
      },
    }
    // Reload stays `deleted` (never steals identical copy #2)
    expect(resolveAnchorInBlocks(idAnchor, idDelBlocks, idDelDoc).status).toBe('deleted')
    // External full restore (`git checkout`) re-attaches cleanly to #1 (not #2)
    const idExtRestore = resolveAnchorInBlocks(idAnchor, idBlocks, identicalDoc)
    expect(idExtRestore.status).toBe('matched')
    if (idExtRestore.status === 'matched') {
      expect(idExtRestore.block.from).toBe(id1.from)
    }

    // 5. Normal heading rename on a single-formula document MUST still relocate cleanly!
    const singleDoc = '# 质能方程推导\n\n介绍文字。\n\n$$E = mc^2$$\n\n后文说明。\n'
    const single0 = indexMarkdownBlocks(singleDoc).find(b => b.blockType === 'math-block')!
    const renamedDoc = '# 相对论质能关系\n\n介绍文字。\n\n$$E = mc^2$$\n\n后文说明。\n'
    const renamedBlocks = indexMarkdownBlocks(renamedDoc)
    const renamedRes = resolveAnchorInBlocks(
      {
        blockType: 'math-block',
        source: {
          from: single0.from,
          to: single0.to,
          exact: single0.exact,
          prefix: single0.prefix,
          suffix: single0.suffix,
          headingPath: single0.headingPath,
        },
      },
      renamedBlocks,
      renamedDoc,
    )
    expect(renamedRes.status).toBe('matched')
  })
})

describe('P1-4 overlay-anchors grouping, projection/unprojection, overflow, and v2/v1 codec', () => {
  const hostRect = { left: 100, top: 50, width: 800, height: 700 }
  const contentBox = { left: 200, top: 80, width: 600, height: 600 }
  const f1Block = { blockType: 'math-block', from: 20, to: 32, exact: '$$E = mc^2$$', prefix: 'p1', suffix: 's1' }
  const f2Block = { blockType: 'math-block', from: 60, to: 72, exact: '$$F = ma$$', prefix: 'p2', suffix: 's2' }
  const visibleBlocks = [
    {
      block: f1Block,
      rect: { x: 200, y: 200, width: 600, height: 30 },
      contentRect: { x: 465, y: 203, width: 70, height: 24 },
    },
    {
      block: f2Block,
      rect: { x: 200, y: 270, width: 600, height: 30 },
      contentRect: { x: 470, y: 273, width: 60, height: 24 },
    },
  ]

  it('counterexample A & B: rapid circles on two different formulas never merge; paused superscript in margin stays in one group', () => {
    const groups: import('../../../plugins/folio-handwriting/overlay-anchors.mjs').AnchorGroup[] = []
    const getProj = (g: import('../../../plugins/folio-handwriting/overlay-anchors.mjs').AnchorGroup) => {
      const hit = visibleBlocks.find(v => v.block.from === g.anchor.source?.from)
      return computeGroupProjection(
        g,
        hit ? { status: 'resolved', block: hit.block, rect: hit.rect, contentRect: hit.contentRect } : null,
        contentBox,
        hostRect,
        0,
      )
    }

    // Rapidly circle Formula 1 (even starting outside formula!)
    const circle1Pts = [
      { x: 440, y: 215, p: 0.5 },
      { x: 500, y: 190, p: 0.5 },
      { x: 560, y: 215, p: 0.5 },
      { x: 500, y: 240, p: 0.5 },
      { x: 440, y: 215, p: 0.5 },
    ]
    const sel1 = selectTargetGroupForStroke({
      viewportPoints: circle1Pts,
      strokeSize: 4,
      visibleBlocks,
      existingGroups: groups,
      getProjection: getProj,
      contentBox,
      hostRect,
      panX: 0,
    })
    expect(sel1.kind).toBe('new')
    expect(sel1.group.anchor.kind).toBe('block')
    expect(sel1.group.anchor.source?.exact).toBe('$$E = mc^2$$')
    sel1.group.strokes.push(convertViewportStrokeToGroupLocal({ id: 'c1', tool: 'pen', colorId: 'ink', size: 4, points: circle1Pts }, sel1.proj, hostRect))
    groups.push(sel1.group)

    // Immediately circle Formula 2 -> MUST create a distinct second `block` group, NEVER merge into group 1
    const circle2Pts = [
      { x: 445, y: 285, p: 0.5 },
      { x: 500, y: 260, p: 0.5 },
      { x: 555, y: 285, p: 0.5 },
      { x: 500, y: 310, p: 0.5 },
      { x: 445, y: 285, p: 0.5 },
    ]
    const sel2 = selectTargetGroupForStroke({
      viewportPoints: circle2Pts,
      strokeSize: 4,
      visibleBlocks,
      existingGroups: groups,
      getProjection: getProj,
      contentBox,
      hostRect,
      panX: 0,
    })
    expect(sel2.kind).toBe('new')
    expect(sel2.group.anchor.kind).toBe('block')
    expect(sel2.group.anchor.source?.exact).toBe('$$F = ma$$')
    expect(sel2.group.id).not.toBe(sel1.group.id)
    sel2.group.strokes.push(convertViewportStrokeToGroupLocal({ id: 'c2', tool: 'pen', colorId: 'ink', size: 4, points: circle2Pts }, sel2.proj, hostRect))
    groups.push(sel2.group)

    // Write `mc` in the right margin beside Formula 1
    const marginWordPts = [
      { x: 600, y: 210, p: 0.5 },
      { x: 635, y: 220, p: 0.5 },
    ]
    const selMargin1 = selectTargetGroupForStroke({
      viewportPoints: marginWordPts,
      strokeSize: 3,
      visibleBlocks,
      existingGroups: groups,
      getProjection: getProj,
      contentBox,
      hostRect,
      panX: 0,
    })
    expect(selMargin1.kind).toBe('new')
    expect(selMargin1.group.anchor.kind).toBe('margin')
    expect(selMargin1.group.anchor.side).toBe('right')
    selMargin1.group.strokes.push(
      convertViewportStrokeToGroupLocal({ id: 'm1', tool: 'pen', colorId: 'ink', size: 3, points: marginWordPts }, selMargin1.proj, hostRect),
    )
    groups.push(selMargin1.group)

    // After a pause, add superscript `2` slightly right and above `c` -> MUST merge into the SAME margin group!
    const supPts = [
      { x: 645, y: 198, p: 0.5 },
      { x: 655, y: 204, p: 0.5 },
    ]
    const selMargin2 = selectTargetGroupForStroke({
      viewportPoints: supPts,
      strokeSize: 3,
      visibleBlocks,
      existingGroups: groups,
      getProjection: getProj,
      contentBox,
      hostRect,
      panX: 0,
    })
    expect(selMargin2.kind).toBe('existing')
    expect(selMargin2.group.id).toBe(selMargin1.group.id)
    selMargin1.group.strokes.push(
      convertViewportStrokeToGroupLocal({ id: 'm2', tool: 'pen', colorId: 'ink', size: 3, points: supPts }, selMargin2.proj, hostRect),
    )

    // Verify exact inverse round-trip for eraser hit testing after formula moves down by +120px
    const movedProj = computeGroupProjection(
      sel1.group,
      {
        status: 'resolved',
        block: f1Block,
        rect: { x: 200, y: 320, width: 600, height: 30 },
        contentRect: { x: 465, y: 323, width: 70, height: 24 },
      },
      contentBox,
      hostRect,
      0,
    )
    const sampleLocal = sel1.group.strokes[0]!.points[0]!
    const screenCanvasX = movedProj.tx + sampleLocal.x * movedProj.sx
    const screenCanvasY = movedProj.ty + sampleLocal.y * movedProj.sy
    const back = unprojectPoint(movedProj, screenCanvasX, screenCanvasY)
    expect(Math.abs(back.x - sampleLocal.x)).toBeLessThan(0.05)
    expect(Math.abs(back.y - sampleLocal.y)).toBeLessThan(0.05)

    // Verify narrow-screen horizontal overflow detection for right-margin handwriting without altering stored strokes
    const narrowHost = { left: 0, top: 0, width: 420, height: 700 }
    const narrowContent = { left: 20, top: 40, width: 380, height: 600 }
    const overflow = computeHorizontalOverflow(
      groups,
      g =>
        computeGroupProjection(
          g,
          {
            status: 'resolved',
            block: f1Block,
            rect: { x: 20, y: 200, width: 380, height: 30 },
            contentRect: { x: 310, y: 203, width: 70, height: 24 },
          },
          narrowContent,
          narrowHost,
          0,
        ),
      narrowHost.width,
    )
    expect(overflow.hasOverflow).toBe(true)
    expect(overflow.rightOverflowPx).toBeGreaterThan(20)
  })

  it('v2 codec round-trips anchored groups, keeps v1 readable as legacy-page, rejects v3, and tracks live transaction deletions', () => {
    const v1Json = encodeOverlayJson({
      docPath: 'old.md',
      refWidth: 720,
      strokes: [{ id: 's1', tool: 'pen', colorId: 'ink', size: 4, points: [{ x: 10, y: 20, p: 0.5 }] }],
    })
    const dec1 = decodeOverlayJsonResult(v1Json)
    expect(dec1.ok).toBe(true)
    if (dec1.ok) {
      expect(dec1.doc.v).toBe(1)
      expect(dec1.doc.groups).toHaveLength(1)
      expect(dec1.doc.groups[0]!.anchor.kind).toBe('legacy-page')
    }

    const v2Json = encodeOverlayJson({
      docPath: 'physics.md',
      refWidth: 720,
      groups: [
        {
          id: 'g1',
          anchor: {
            kind: 'block',
            blockType: 'math-block',
            source: { from: 10, to: 22, exact: '$$E = mc^2$$', prefix: 'a', suffix: 'b' },
          },
          referenceBounds: { x: 100, y: 100, width: 70, height: 25 },
          fallbackOrigin: { x: 135, y: 112 },
          transform: 'content-scale',
          strokes: [{ id: 's2', tool: 'pen', colorId: 'cobalt', size: 4, points: [{ x: -40, y: 0, p: 0.6 }] }],
        },
      ],
    })
    expect(v2Json.includes('\n  ')).toBe(false)
    const dec2 = decodeOverlayJsonResult(v2Json)
    expect(dec2.ok).toBe(true)
    if (dec2.ok) {
      expect(dec2.doc.v).toBe(OVERLAY_FORMAT_VERSION)
      expect(dec2.doc.groups).toHaveLength(1)
      expect(dec2.doc.groups[0]!.anchor.kind).toBe('block')
      expect(dec2.doc.strokes).toHaveLength(1)
    }

    const decFuture = decodeOverlayJsonResult(JSON.stringify({ v: 3, kind: 'page-overlay', groups: [] }))
    expect(decFuture.ok).toBe(false)
    if (!decFuture.ok) expect(decFuture.reason).toBe('unsupported_version')

    expect(v1BackupPath('assets/old.md.overlay.ink.json')).toBe('assets/old.md.v1-backup.overlay.ink.json')

    // Transaction live-anchor mapping: shift before target, then delete target
    const hist = new GroupHistory(dec2.ok ? dec2.doc.groups : [])
    const liveMap = new Map()
    applyDocumentChangeToLiveAnchors(hist.groups, liveMap, {
      docPath: 'physics.md',
      isExternal: false,
      isUndo: false,
      isRedo: false,
      mapPos: (pos: number) => pos + 15,
      changes: [{ fromA: 0, toA: 0, fromB: 0, toB: 15 }],
      docLength: 50,
      getSlice: () => '$$E = mc^2$$',
    })
    expect(liveMap.get('g1')).toMatchObject({ from: 25, to: 37, deletedInSession: false })

    applyDocumentChangeToLiveAnchors(hist.groups, liveMap, {
      docPath: 'physics.md',
      isExternal: false,
      isUndo: false,
      isRedo: false,
      mapPos: (pos: number) => (pos >= 25 && pos <= 37 ? 25 : pos),
      changes: [{ fromA: 25, toA: 37, fromB: 25, toB: 25 }],
      docLength: 38,
      getSlice: () => '',
    })
    expect(liveMap.get('g1')?.deletedInSession).toBe(true)
  })
})
