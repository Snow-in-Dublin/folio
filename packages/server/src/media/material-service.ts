import type { GatewayMethod, GatewayResult, ServerMessage } from '../gateway.ts'
import { MaterialStoreError, type MaterialStore } from './materials.ts'
import { WorkspaceSwitchError } from '../workspace/workspace-switch.ts'
import type { WorkspaceCoordinator } from '../host/workspace-coordinator.ts'
import type { Transcript } from '@folio/shared'
import type { AiBackend } from '../agent/ai-backend.ts'
import type { LearningPort } from '../learning/index.ts'
import { correctSegments } from './subtitle-correction.ts'
import { InvalidParamsError, CancelledError, type ServiceRoutes } from '../transport/service-routes.ts'

/** Largest JSON `materials/transcript` and `materials/frames` return in one response. */
const RESPONSE_BYTE_LIMIT = 4 * 1024 * 1024
/** Fixed Chinese text: the folder is not trusted, so its transcripts stay read-only. */
export const UNTRUSTED_TRANSCRIPT = '此文件夹尚未信任，不能修改或校正字幕'

/**
 * Keeps a prefix of `items` whose JSON stays under `limit` bytes. `start` is the index of `items[0]`
 * in the unpaged list, and `nextOffset` continues from there (pass it back as `offset`).
 * The first item is always kept, even when it alone is over `limit`, so a page can advance;
 * that page is `truncated`.
 */
function pageByBytes<T>(items: readonly T[], limit: number, start: number): { items: T[]; truncated: boolean; nextOffset: number } {
  const kept: T[] = []
  let bytes = 2
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item))
    if (kept.length > 0 && bytes + size + 1 > limit) {
      return { items: kept, truncated: true, nextOffset: start + kept.length }
    }
    kept.push(item)
    bytes += size + 1
    if (bytes > limit) return { items: kept, truncated: true, nextOffset: start + kept.length }

  }
  return { items: kept, truncated: false, nextOffset: start + kept.length }
}

export class MaterialService {
  readonly #scope: WorkspaceCoordinator
  readonly #broadcast: (message: ServerMessage) => void
  readonly #backend: AiBackend
  readonly #learning: LearningPort | undefined
  readonly #corrections = new Map<string, AbortController>()

  constructor(scope: WorkspaceCoordinator, broadcast: (message: ServerMessage) => void, backend: AiBackend, learning?: LearningPort) {
    this.#scope = scope
    this.#broadcast = broadcast
    this.#backend = backend
    this.#learning = learning
  }

  routes(): ServiceRoutes<Extract<GatewayMethod, `materials/${string}`>> {
    return {
      'materials/list': async () => {
        const store = this.#scope.binding.materials
        const materials = await store.list()
        return store.registryError === undefined
          ? { materials }
          : { materials, registryError: store.registryError }
      },
      'materials/register': (_conn, params) => this.#scope.commit(this.#scope.stamp, async () => {
        const material = await this.#scope.binding.materials.register(params.path)
        if (material.changed) this.#broadcast({ type: 'materials/changed' })
        return { material }
      }),
      'materials/relocate': (_conn, params) => this.#scope.commit(this.#scope.stamp, async () => {
        const material = await this.#scope.binding.materials.relocate(params.id, params.path)
        this.#broadcast({ type: 'materials/changed' })
        return { material }
      }),
      'materials/remove': async (_conn, params) => {
        const stamp = this.#scope.stamp
        return this.#scope.perMaterial(params.id, () => this.#scope.commit(stamp, async () => {
          const jobs = await this.#scope.binding.preprocess.status(params.id).catch((error: unknown) => {
            if (error instanceof MaterialStoreError && error.code === 'not_found') return []
            throw error
          })
          if (
            this.#scope.binding.preprocess.hasActiveMaterial(params.id)
            || jobs.some(job => job.phase === 'queued' || job.phase === 'running' || job.phase === 'pausing' || job.phase === 'paused')
          ) {
            throw new MaterialStoreError('conflict', '预处理正在进行或仍在后台队列中，请先取消再删除')
          }
          const { changed } = await this.#scope.binding.materials.remove(params.id)
          if (changed) this.#broadcast({ type: 'materials/changed' })
          return {}
        }))
      },
      'materials/get': async (_conn, params) => {
        const store = this.#scope.binding.materials
        const material = await this.#requireMaterial(store, params.id)
        const transcriptRevision = await store.transcriptRevision(params.id).catch(() => undefined)
        try {
          return {
            material,
            manifest: await store.readManifest(params.id),
            ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
          }
        } catch (error) {
          if (error instanceof MaterialStoreError && (error.code === 'not_found' || error.code === 'not_ready')) {
            return {
              material,
              ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
            }
          }
          if (error instanceof MaterialStoreError && (error.code === 'corrupt' || error.code === 'unsupported' || error.code === 'not_a_file' || error.code === 'too_large')) {
            return {
              material,
              manifestError: { code: error.code, message: error.message },
              ...(transcriptRevision === undefined ? {} : { transcriptRevision }),
            }
          }
          throw error
        }
      },
      'materials/transcript': async (_conn, params) => {
        const store = this.#scope.binding.materials
        await this.#requireMaterial(store, params.id)
        const { transcript, revision } = await store.transcriptPageSource(params.id)
        const from = params.from ?? Number.NEGATIVE_INFINITY
        const to = params.to ?? Number.POSITIVE_INFINITY
        if (params.revision !== undefined && params.revision !== revision) {
          throw new MaterialStoreError('conflict', '逐字稿版本已更新')
        }
        const overlapping = params.from === undefined && params.to === undefined
          ? transcript.segments
          : transcript.segments.filter(segment => segment.end >= from && segment.start <= to)
        const offset = params.offset ?? 0
        const limit = params.limit ?? 2000
        const window = overlapping.slice(offset, offset + limit)
        const page = pageByBytes(window, RESPONSE_BYTE_LIMIT, offset)
        const limited = window.length < overlapping.length - offset
        const truncated = page.truncated || limited
        return {
          segments: page.items,
          revision,
          total: overlapping.length,
          ...(transcript.language === undefined ? {} : { language: transcript.language }),
          source: transcript.source,
          ...(transcript.coverageEnd === undefined ? {} : { coverageEnd: transcript.coverageEnd }),
          ...(transcript.corrected === undefined ? {} : { corrected: transcript.corrected }),
          ...(truncated ? { truncated: true, nextOffset: page.nextOffset } : {}),
        }
      },
      'materials/frames': async (_conn, params) => {
        const store = this.#scope.binding.materials
        await this.#requireMaterial(store, params.id)
        const index = await store.readFramesIndex(params.id)
        const from = params.from ?? Number.NEGATIVE_INFINITY
        const to = params.to ?? Number.POSITIVE_INFINITY
        const frames = index.frames.filter(frame => frame.t >= from && frame.t <= to && (params.includeDropped === true || frame.keep))
        const offset = params.offset ?? 0
        const limit = params.limit ?? 1000
        const window = frames.slice(offset, offset + limit)
        const page = pageByBytes(window, RESPONSE_BYTE_LIMIT, offset)
        const truncated = page.truncated || window.length < frames.length - offset
        return {
          intervalSec: index.intervalSec,
          frames: page.items,
          total: frames.length,
          ...(truncated ? { truncated: true, nextOffset: page.nextOffset } : {}),
        }
      },
      'materials/chunk': async (_conn, params) => {
        const store = this.#scope.binding.materials
        await this.#requireMaterial(store, params.id)
        return store.readChunk(params.id, params.n)
      },
      'materials/outline': async (_conn, params) => {
        const store = this.#scope.binding.materials
        await this.#requireMaterial(store, params.id)
        const outline = await store.readOutline(params.id)
        try {
          return { outline: outline.outline, summary: await store.readSummary(params.id) }
        } catch (error) {
          if (error instanceof MaterialStoreError && (error.code === 'not_found' || error.code === 'not_ready')) return { outline: outline.outline }
          throw error
        }
      },
      'materials/refresh': (_conn, params) => this.#scope.commit(this.#scope.stamp, async () => {
        const material = await this.#scope.binding.materials.refresh(params.id)
        if (material.changed) this.#broadcast({ type: 'materials/changed' })
        return { material }
      }),
      'materials/transcript/edit': async (_conn, params) =>
        this.#writableTranscript(async () => {
          const store = this.#scope.binding.materials
          const { transcript, revision } = await store.transcriptPageSource(params.id)
          if (revision !== params.revision) throw new MaterialStoreError('conflict', '字幕已更新，请核对新版后重试')
          const duplicate = new Set<number>()
          for (const edit of params.edits) {
            if (edit.n >= transcript.segments.length) {
              throw new InvalidParamsError(`第 ${edit.n + 1} 行不存在，这份逐字稿只有 ${transcript.segments.length} 行`)
            }
            if (duplicate.has(edit.n)) throw new InvalidParamsError(`第 ${edit.n + 1} 行在本次编辑里出现了两次`)
            duplicate.add(edit.n)
            if (edit.text.trim() === '') throw new InvalidParamsError(`第 ${edit.n + 1} 行的文字不能为空`)
          }
          const lines = params.edits.map(edit => ({ ...edit, before: transcript.segments[edit.n]!.text }))
          const { transcript: written, revision: saved } = await store.commitTranscript(params.id, revision, { by: 'manual', lines })
          const segments = params.edits
            .map(edit => {
              const row = written.segments[edit.n] as Transcript['segments'][number]
              return { n: edit.n, start: row.start, end: row.end, text: row.text }
            })
            .sort((left, right) => left.n - right.n)
          return {
            segments, revision: saved, corrected: written.corrected,
          }
        }),
      'materials/transcript/cancel': async (conn, params) => {
        const controller = this.#corrections.get(conn.id + ':' + params.id)
        controller?.abort()
        return { cancelled: controller !== undefined }
      },
      'materials/transcript/correct': async (conn, params) => {
        const stamp = this.#scope.stamp
        const store = this.#scope.binding.materials
        if (!this.#scope.binding.trusted) throw new WorkspaceSwitchError('untrusted', UNTRUSTED_TRANSCRIPT)
        const key = conn.id + ':' + params.id
        if (this.#corrections.has(key)) throw new MaterialStoreError('conflict', '正在纠错')
        const controller = new AbortController()
        this.#corrections.set(key, controller)
        try {
          const { transcript, revision } = await store.transcriptPageSource(params.id)
          if (revision !== params.revision) throw new MaterialStoreError('conflict', '字幕已更新，请重新选择')
          const total = transcript.segments.length
          let targets: number[]
          if (params.all === true) {
            targets = transcript.segments.map((_, index) => index)
          } else {
            const ns = [...new Set(params.ns ?? [])].sort((left, right) => left - right)
            if (ns.length === 0) throw new InvalidParamsError('没有选中任何字幕行')
            for (const n of ns) {
              if (n >= total) throw new InvalidParamsError(`第 ${n + 1} 行不存在，这份逐字稿只有 ${total} 行`)
            }
            targets = ns
          }
          const selected = targets.map(n => transcript.segments[n]!)
          const changed = await correctSegments(this.#backend, selected, controller.signal, { learning: this.#learning })
          const updated = changed.map(row => ({ n: targets[row.n]!, text: row.text, before: row.before }))
          controller.signal.throwIfAborted()
          this.#scope.assertStamp(stamp)
          if (params.persist === false || updated.length === 0) return { updated, revision, corrected: transcript.corrected }
          try {
            const saved = await this.#writableTranscript(() => store.commitTranscript(params.id, revision, { by: 'model', lines: updated }, controller.signal))
            return { updated, revision: saved.revision, corrected: saved.transcript.corrected }
          } catch (error) {
            if (error instanceof MaterialStoreError && error.code === 'conflict') return { updated, revision, review: true }
            throw error
          }
        } catch (error) {
          if (controller.signal.aborted) throw new CancelledError()
          throw error
        } finally {
          this.#corrections.delete(key)
        }
      },
      'materials/transcript/restore': async (_conn, params) =>
        this.#writableTranscript(async () => {
          const { transcript: restored, revision } = await this.#scope.binding.materials.commitTranscript(params.id, params.revision, { by: 'restore' })
          const page = pageByBytes(restored.segments, RESPONSE_BYTE_LIMIT, 0)
          return {
            revision, segments: page.items,
            total: restored.segments.length,
            ...(page.truncated ? { truncated: true as const, nextOffset: page.nextOffset } : {}),
          }
        }),
    }
  }

  cancel(callerId?: number): void {
    for (const [key, controller] of this.#corrections) {
      if (callerId === undefined || key.startsWith(callerId + ':')) controller.abort()
    }
  }

  async #requireMaterial(store: MaterialStore, id: string): Promise<GatewayResult<'materials/get'>['material']> {
    const material = await store.get(id)
    if (material === undefined) throw new MaterialStoreError('not_found', `no such material: ${id}`)
    return material
  }

  /**
   * Transcript edit, correction and restore all rewrite preprocessing output, so an untrusted
   * folder refuses them the same way `preprocess/start` does.
   */
  async #writableTranscript<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.#scope.binding.trusted) throw new WorkspaceSwitchError('untrusted', UNTRUSTED_TRANSCRIPT)
    return this.#scope.commit(this.#scope.stamp, operation)
  }

}
