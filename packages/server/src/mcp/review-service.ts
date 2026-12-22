import { randomUUID } from 'node:crypto'
import { FOLIO_DIR, sha256Hex } from '@folio/shared'
import type { ReviewProposal, ReviewProposalOwner } from '@folio/protocol'
import type { FsWriteResult, WorkspaceStamp } from '../gateway.ts'
import type { WorkspaceCoordinator } from '../host/workspace-coordinator.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import { assertNotInsideRealFolio, isFolioInternalSegment } from '../workspace/guard.ts'

const DEFAULT_PROPOSAL_TTL_MS = 10 * 60 * 1000
const MARKDOWN_EXT = /\.(?:md|markdown)$/i

export interface ProposeNoteInput {
  readonly sessionId: string
  readonly owner?: ReviewProposalOwner
  readonly generation: number
  readonly path: string
  readonly newText: string
  readonly kind?: 'edit' | 'create'
  /** Optional pre-generation baseline digest/mtime frozen BEFORE model inference (N4 / T17). */
  readonly expectedBaseDigest?: string | null
  readonly expectedBaseMtimeMs?: number | null
  /** Optional staged PNG attachment digests to publish atomically on approval. */
  readonly attachments?: readonly string[]
  readonly ttlMs?: number
}

export interface ReviewDecisionResult {
  readonly status: ReviewProposal['status']
  readonly proposal: ReviewProposal
  readonly written?: FsWriteResult
  readonly reason?: string
}

interface StoredProposal {
  proposal: ReviewProposal
  readonly stamp: WorkspaceStamp
  readonly generation: number
  deciding: boolean
}

function sameStamp(a: WorkspaceStamp, b: WorkspaceStamp): boolean {
  return (
    a.workspaceId === b.workspaceId
    && a.workspaceEpoch === b.workspaceEpoch
    && a.backendInstanceId === b.backendInstanceId
  )
}

function validateMarkdownTarget(rawPath: string): string {
  const segments = parseRelativePath(rawPath)
  if (segments.length === 0) throw new WorkspaceError('invalid_path', 'proposal path must name a Markdown file')
  if (isFolioInternalSegment(segments[0] ?? '')) throw new WorkspaceError('read_only', 'proposals cannot modify .folio/')
  const normalized = segments.join('/')
  if (!MARKDOWN_EXT.test(normalized)) {
    throw new WorkspaceError('invalid_path', 'proposals currently support Markdown files (.md / .markdown) only')
  }
  return normalized
}

/**
 * Server-owned draft proposal & approval service (`folio_propose_note_edit`, `note` drafts).
 *
 * Guarantees:
 *  - Agent proposals NEVER write directly to disk.
 *  - `oldText`, `oldDigest`, and `baseMtimeMs` are computed strictly by the server from `Workspace`.
 *  - Reject, cancel, expiry, stale version, workspace switch, or missing subscriber => ZERO writes.
 *  - Concurrent approvals from multiple browser windows execute AT MOST ONCE.
 *  - Edits re-verify `expectedMtimeMs` AND `sha256` inside the write barrier; creates use exclusive `Workspace.create`.
 */
export class ReviewService {
  readonly #scope: WorkspaceCoordinator
  readonly #proposals = new Map<string, StoredProposal>()
  readonly #now: () => number
  readonly #listeners = new Set<(event: { type: 'created' | 'resolved'; proposal: ReviewProposal }) => void>()

  constructor(scope: WorkspaceCoordinator, options: { now?: () => number } = {}) {
    this.#scope = scope
    this.#now = options.now ?? Date.now
  }

  onEvent(listener: (event: { type: 'created' | 'resolved'; proposal: ReviewProposal }) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #emit(type: 'created' | 'resolved', proposal: ReviewProposal): void {
    const snapshot = { ...proposal }
    for (const listener of this.#listeners) {
      try {
        listener({ type, proposal: snapshot })
      } catch {
        // dropped
      }
    }
  }

  /** Creates a pending edit/create proposal with server-computed diff baseline. Zero writes occur here. */
  async propose(input: ProposeNoteInput): Promise<ReviewProposal> {
    const stamp = this.#scope.stamp
    const rel = validateMarkdownTarget(input.path)
    const ws = this.#scope.workspace
    await assertNotInsideRealFolio(ws.root, rel.split('/'))

    let existingContent: string | null = null
    let baseMtimeMs: number | null = null
    try {
      const file = await ws.read(rel, 'utf8')
      existingContent = file.content
      baseMtimeMs = file.mtimeMs
    } catch (error) {
      if (!(error instanceof WorkspaceError && error.code === 'not_found')) throw error
    }

    const kind: 'edit' | 'create' = input.kind ?? (existingContent === null ? 'create' : 'edit')
    if (kind === 'create' && existingContent !== null) {
      throw new WorkspaceError('exists', `file already exists: ${rel}`)
    }
    if (kind === 'edit' && existingContent === null) {
      throw new WorkspaceError('not_found', `no such Markdown file to edit: ${rel}`)
    }

    const currentDigest = existingContent === null ? null : sha256Hex(Buffer.from(existingContent, 'utf8'))
    if (input.expectedBaseDigest !== undefined && input.expectedBaseDigest !== currentDigest) {
      throw new WorkspaceError('conflict', `target note changed since generation started: ${rel}`)
    }
    if (input.expectedBaseMtimeMs !== undefined && input.expectedBaseMtimeMs !== baseMtimeMs) {
      throw new WorkspaceError('conflict', `target note mtime changed since generation started: ${rel}`)
    }

    // Ensure workspace did not switch while reading the baseline.
    this.#scope.assertStamp(stamp)

    const proposal: ReviewProposal = {
      proposalId: `prop-${randomUUID()}`,
      sessionId: input.sessionId,
      ...(input.owner === undefined ? { owner: { kind: 'chat' as const, sessionId: input.sessionId } } : { owner: input.owner }),
      path: rel,
      kind,
      oldText: existingContent,
      newText: input.newText,
      oldDigest: currentDigest,
      baseMtimeMs,
      ...(input.attachments === undefined || input.attachments.length === 0 ? {} : { attachments: [...input.attachments] }),
      expiresAt: this.#now() + (input.ttlMs ?? DEFAULT_PROPOSAL_TTL_MS),
      status: 'pending',
    }
    this.#proposals.set(proposal.proposalId, {
      proposal,
      stamp,
      generation: input.generation,
      deciding: false,
    })
    this.#emit('created', proposal)
    return { ...proposal }
  }

  get(proposalId: string): ReviewProposal | undefined {
    const entry = this.#proposals.get(proposalId)
    if (entry === undefined) return undefined
    if (entry.proposal.status === 'pending' && this.#now() > entry.proposal.expiresAt) {
      entry.proposal = { ...entry.proposal, status: 'expired', reason: '提议已过期，请重新生成' }
      this.#emit('resolved', entry.proposal)
    }
    return { ...entry.proposal }
  }

  list(sessionId?: string): ReviewProposal[] {
    const out: ReviewProposal[] = []
    for (const id of [...this.#proposals.keys()]) {
      const p = this.get(id)
      if (p === undefined) continue
      if (sessionId === undefined || p.sessionId === sessionId) out.push(p)
    }
    return out
  }

  /** Cancels/invalidates all pending proposals (on workspace switch, disconnect, or backend restart). */
  invalidateAll(reason = '工作区或会话已变更，旧提议已失效'): number {
    let count = 0
    for (const entry of this.#proposals.values()) {
      if (entry.proposal.status !== 'pending') continue
      entry.proposal = { ...entry.proposal, status: 'stale', reason }
      this.#emit('resolved', entry.proposal)
      count += 1
    }
    return count
  }

  /** Invalidates pending proposals for a specific session (e.g. session closed or unsubscribed). */
  invalidateSession(sessionId: string, reason = '会话已结束，未审批提议已取消'): number {
    let count = 0
    for (const entry of this.#proposals.values()) {
      if (entry.proposal.sessionId !== sessionId || entry.proposal.status !== 'pending') continue
      entry.proposal = { ...entry.proposal, status: 'rejected', reason }
      this.#emit('resolved', entry.proposal)
      count += 1
    }
    return count
  }

  /**
   * Decides a pending proposal exactly once.
   * Two concurrent windows approving the same `proposalId`: the first enters `deciding = true`
   * synchronously, and the second observes the settled/deciding state and performs zero writes.
   */
  async decide(
    proposalId: string,
    decision: 'approve' | 'reject',
    options: {
      currentStamp: WorkspaceStamp
      currentGeneration?: number
      /** Optional unsaved-draft guard: return false if local dirty buffer could not be saved. */
      beforeApprove?: (relPath: string) => Promise<boolean> | boolean
      /** Optional pre-write hook executed inside the commit barrier (e.g. publish attachments + tx log). */
      beforeCommit?: (proposal: ReviewProposal) => Promise<void>
      /** Optional post-write hook after Markdown write completes (e.g. update history, block baseline, refs). */
      afterCommit?: (proposal: ReviewProposal, written: FsWriteResult) => Promise<void>
    },
  ): Promise<ReviewDecisionResult> {
    const entry = this.#proposals.get(proposalId)
    if (entry === undefined) {
      throw new WorkspaceError('not_found', `unknown proposal: ${proposalId}`)
    }
    if (entry.deciding || entry.proposal.status !== 'pending') {
      const current = this.get(proposalId) ?? entry.proposal
      return {
        status: current.status,
        proposal: { ...current },
        reason: entry.deciding ? '另一窗口正在处理此提议' : `提议已处理（状态：${current.status}）`,
      }
    }
    if (this.#now() > entry.proposal.expiresAt) {
      entry.proposal = { ...entry.proposal, status: 'expired', reason: '提议已过期，未写入磁盘' }
      this.#emit('resolved', entry.proposal)
      return { status: 'expired', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
    }
    if (decision === 'reject') {
      entry.proposal = { ...entry.proposal, status: 'rejected', reason: '已拒绝，未写入磁盘' }
      this.#emit('resolved', entry.proposal)
      return { status: 'rejected', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
    }

    // Synchronous single-flight lock before any await.
    entry.deciding = true
    try {
      if (!sameStamp(entry.stamp, options.currentStamp) || !sameStamp(entry.stamp, this.#scope.stamp)) {
        entry.proposal = { ...entry.proposal, status: 'stale', reason: '工作区已切换，旧提议已失效' }
        this.#emit('resolved', entry.proposal)
        return { status: 'stale', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
      }
      if (options.currentGeneration !== undefined && entry.generation !== options.currentGeneration) {
        entry.proposal = { ...entry.proposal, status: 'stale', reason: 'Agent 进程已重启，请重新生成提议' }
        this.#emit('resolved', entry.proposal)
        return { status: 'stale', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
      }
      if (options.beforeApprove !== undefined) {
        const safe = await options.beforeApprove(entry.proposal.path)
        if (!safe) {
          entry.proposal = { ...entry.proposal, status: 'stale', reason: '仍有未保存的草稿或保存失败，已拒绝写入' }
          this.#emit('resolved', entry.proposal)
          return { status: 'stale', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
        }
      }

      const rel = validateMarkdownTarget(entry.proposal.path)
      const ws = this.#scope.workspace
      await assertNotInsideRealFolio(ws.root, rel.split('/'))
      let written: FsWriteResult
      try {
        written = await this.#scope.commit(entry.stamp, async () => {
          if (options.beforeCommit !== undefined) await options.beforeCommit(entry.proposal)
          if (entry.proposal.kind === 'create') {
            return ws.create(rel, entry.proposal.newText, { encoding: 'utf8', createDirs: true })
          }
          const latest = await ws.read(rel, 'utf8')
          const latestDigest = sha256Hex(Buffer.from(latest.content, 'utf8'))
          if (latestDigest !== entry.proposal.oldDigest || (entry.proposal.baseMtimeMs !== null && latest.mtimeMs !== entry.proposal.baseMtimeMs)) {
            throw new WorkspaceError('conflict', '文件在提议生成后已被修改，请重新生成提议')
          }
          return ws.write(rel, entry.proposal.newText, {
            encoding: 'utf8',
            ...(entry.proposal.baseMtimeMs === null ? {} : { expectedMtimeMs: entry.proposal.baseMtimeMs }),
          })
        })
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === 'conflict' || error.code === 'exists' || error.code === 'stale_workspace' || error.code === 'not_found')) {
          entry.proposal = { ...entry.proposal, status: 'stale', reason: error.message }
          this.#emit('resolved', entry.proposal)
          return { status: 'stale', proposal: { ...entry.proposal }, reason: entry.proposal.reason }
        }
        throw error
      }

      entry.proposal = { ...entry.proposal, status: 'approved' }
      if (options.afterCommit !== undefined) {
        await options.afterCommit(entry.proposal, written).catch(() => undefined)
      }
      this.#emit('resolved', entry.proposal)
      return { status: 'approved', proposal: { ...entry.proposal }, written }
    } finally {
      entry.deciding = false
    }
  }
}
