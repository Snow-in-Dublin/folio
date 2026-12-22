import type { Anchor } from '@folio/shared'
import type { MaterialIndex } from '../state/materials.ts'

export type AnchorJump =
  | {
      kind: 'time'
      path: string
      materialId: string
      t: number
      end?: number
    }
  | {
      kind: 'page'
      path: string
      materialId: string
      page: number
    }
  | {
      kind: 'cfi'
      path: string
      materialId: string
      cfi: string
    }

export type AnchorDispatch =
  | { action: 'seek'; jump: AnchorJump }
  | { action: 'missing' }
  | { action: 'unsupported' }

/** Time anchors open the registered video; page and CFI anchors open the registered book reader. */
export function dispatchAnchor(anchor: Anchor, index: MaterialIndex): AnchorDispatch {
  const row = index.byId.get(anchor.materialId)
  if (row === undefined) return { action: 'missing' }
  if (anchor.kind === 'time') {
    return {
      action: 'seek',
      jump: {
        kind: 'time',
        path: row.path,
        materialId: row.id,
        t: anchor.t,
        ...(anchor.end === undefined ? {} : { end: anchor.end }),
      },
    }
  }
  if (anchor.kind === 'page') {
    return {
      action: 'seek',
      jump: {
        kind: 'page',
        path: row.path,
        materialId: row.id,
        page: anchor.page,
      },
    }
  }
  return {
    action: 'seek',
    jump: {
      kind: 'cfi',
      path: row.path,
      materialId: row.id,
      cfi: anchor.cfi,
    },
  }
}
