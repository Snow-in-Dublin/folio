import { emptyManifest, pendingStage, PIPELINE_STAGES } from '@folio/shared'
import type { ChunkResult, ChunkState, CommittedOperation, FramesIndex, MaterialManifest, Outline, PipelineStage, StagePreset, Transcript } from '@folio/shared'
import type { PipelineStore } from '../src/types.ts'

const DOWNSTREAM: Record<PipelineStage, PipelineStage[]> = {
  probe: [...PIPELINE_STAGES],
  subtitles: ['subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'],
  frames: ['frames', 'chunks', 'understanding', 'summary', 'index'],
  chunks: ['chunks', 'understanding', 'summary', 'index'],
  understanding: ['understanding', 'summary', 'index'],
  summary: ['summary', 'index'],
  index: ['index'],
}

/** In-memory stand-in. `updateManifest` creates the manifest, matching MaterialStore. */
export class MemoryStore implements PipelineStore {
  fingerprint = 'fp'
  source = ''
  manifest: MaterialManifest | undefined
  transcript: Transcript | undefined
  subtitlesCheckpoint: Transcript | undefined
  archivedCheckpoints: Transcript[] = []
  frames = new Map<string, Buffer>()
  framesIndex: FramesIndex | undefined
  chunks = new Map<number, ChunkResult>()
  outline: Outline | undefined
  summary: string | undefined
  frameDirectory = ''
  #chain: Promise<unknown> = Promise.resolve()

  async updateManifest(_id: string, mutator: (m: MaterialManifest) => MaterialManifest | void): Promise<MaterialManifest> {
    const run = this.#chain.then(async () => {
      const current = this.manifest ?? emptyManifest('clip', { id: 'video-default', hash: 'none' }, new Date().toISOString())
      const next = mutator(current) ?? current
      this.manifest = structuredClone(next)
      return structuredClone(next)
    })
    this.#chain = run.then(() => undefined, () => undefined)
    return run
  }

  async get(): Promise<{ id: string; fingerprint: string } | undefined> {
    return { id: 'clip', fingerprint: this.fingerprint }
  }

  async sourcePath(): Promise<string> {
    return this.source
  }

  async readManifest(): Promise<MaterialManifest> {
    if (this.manifest === undefined) throw new Error('not_ready')
    return structuredClone(this.manifest)
  }

  

  async writeTranscript(_id: string, transcript: Transcript): Promise<void> {
    this.transcript = structuredClone(transcript)
  }

  async readTranscript(): Promise<Transcript> {
    if (this.transcript === undefined) throw new Error('not_ready')
    return structuredClone(this.transcript)
  }

  async writeSubtitlesCheckpoint(_id: string, transcript: Transcript): Promise<void> {
    this.subtitlesCheckpoint = structuredClone(transcript)
  }

  async readSubtitlesCheckpoint(_id: string): Promise<Transcript | undefined> {
    return this.subtitlesCheckpoint === undefined ? undefined : structuredClone(this.subtitlesCheckpoint)
  }

  async clearSubtitlesCheckpoint(_id: string): Promise<void> {
    this.subtitlesCheckpoint = undefined
  }

  async archiveSubtitlesCheckpoint(_id: string, options?: { archiveKey?: string }): Promise<{ status: 'archived' | 'already_archived'; archivePath: string } | { status: 'missing' }> {
    const key = options?.archiveKey ?? String(this.archivedCheckpoints.length + 1)
    const archivePath = `archived-${key}.json`
    if (this.subtitlesCheckpoint === undefined) {
      return { status: 'missing' }
    }
    this.archivedCheckpoints.push(structuredClone(this.subtitlesCheckpoint))
    return { status: 'archived', archivePath }
  }

  async writeFrames(_id: string, entries: readonly { name: string; data: Buffer }[]): Promise<void> {
    for (const entry of entries) this.frames.set(entry.name, Buffer.from(entry.data))
  }

  async listFrames(): Promise<string[]> {
    return [...this.frames.keys()]
  }

  async deleteFrames(_id: string, names?: readonly string[]): Promise<void> {
    const targets = names ?? [...this.frames.keys()]
    for (const name of targets) this.frames.delete(name)
  }

  async writeFramesIndex(_id: string, index: FramesIndex): Promise<void> {
    this.framesIndex = structuredClone(index)
  }

  async readFramesIndex(): Promise<FramesIndex> {
    if (this.framesIndex === undefined) throw new Error('not_ready')
    return structuredClone(this.framesIndex)
  }

  async readChunk(_id: string, n: number): Promise<ChunkResult> {
    const chunk = this.chunks.get(n)
    if (chunk === undefined) throw new Error('not_ready')
    return structuredClone(chunk)
  }

  async writeChunk(_id: string, chunk: ChunkResult): Promise<void> {
    this.chunks.set(chunk.n, structuredClone(chunk))
  }

  async commitChunk(
    id: string,
    chunk: ChunkResult,
    state?: Partial<ChunkState>,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation },
  ): Promise<void> {
    await this.writeChunk(id, chunk)
    await this.updateManifest(id, manifest => {
      const row = manifest.chunks.find(item => item.n === chunk.n)
      if (row !== undefined && state !== undefined) Object.assign(row, state)
      if (options?.committedOperation !== undefined) {
        manifest.committedOperations = {
          ...(manifest.committedOperations ?? {}),
          [`${options.committedOperation.kind}:${options.committedOperation.chunk ?? chunk.n}`]: options.committedOperation,
        }
      }
    })
  }

  async writeOutline(_id: string, outline: Outline): Promise<void> {
    this.outline = structuredClone(outline)
  }

  async readOutline(): Promise<Outline> {
    if (this.outline === undefined) throw new Error('not_ready')
    return structuredClone(this.outline)
  }

  async writeSummary(_id: string, text: string): Promise<void> {
    this.summary = text
  }

  async readSummary(): Promise<string> {
    if (this.summary === undefined) throw new Error('not_ready')
    return this.summary
  }

  async commitSummary(
    id: string,
    outline: Outline,
    summary: string,
    options?: { expectedRunId?: string; committedOperation?: CommittedOperation; stagePreset?: StagePreset; finishedAt?: string },
  ): Promise<void> {
    await this.writeOutline(id, outline)
    await this.writeSummary(id, summary)
    await this.updateManifest(id, manifest => {
      manifest.artifacts = { ...manifest.artifacts, outline: 'outline.json', summary: 'summary.md' }
      const st = manifest.stages.summary ?? pendingStage()
      st.status = 'done'
      st.error = undefined
      st.finishedAt = options?.finishedAt ?? new Date().toISOString()
      st.heartbeatAt = undefined
      manifest.stages.summary = st
      if (options?.stagePreset !== undefined) manifest.stagePreset.summary = options.stagePreset
      if (options?.committedOperation !== undefined) {
        manifest.committedOperations = {
          ...(manifest.committedOperations ?? {}),
          [options.committedOperation.kind]: options.committedOperation,
        }
      }
    })
  }

  /**
   * Matches `MaterialStore.clearStage`: deletes this stage's artifacts and every
   * downstream stage's, and resets those stages. `probe` deletes nothing (it has
   * no artifact file of its own). `{ force: true }` is accepted so a `running`
   * stage can be taken over; without it a running stage in the set throws.
   */
  async updateManifestIf(_id: string, expected: (m: MaterialManifest) => boolean, mutator: (m: MaterialManifest) => MaterialManifest | void): Promise<{ applied: boolean; manifest: MaterialManifest }> {
    let applied = false
    let manifest!: MaterialManifest
    await this.updateManifest(_id, current => {
      if (!expected(current)) {
        manifest = current
        return
      }
      applied = true
      manifest = mutator(current) ?? current
      return manifest
    })
    return { applied, manifest: structuredClone(manifest) }
  }

  async clearStage(id: string, stage: PipelineStage, options?: { force?: boolean; keepFrames?: boolean; keepTranscript?: boolean }): Promise<void> {
    const stages = DOWNSTREAM[stage]
    const running = stages.filter(name => this.manifest?.stages[name]?.status === 'running')
    if (running.length > 0 && options?.force !== true) {
      throw Object.assign(new Error(`stage is running: ${running.join(', ')}`), { code: 'conflict' })
    }
    if ((stage === 'subtitles' || PIPELINE_STAGES.indexOf(stage) < PIPELINE_STAGES.indexOf('subtitles')) && options?.keepTranscript !== true) {
      this.transcript = undefined
    }
    if (stages.includes('frames') && options?.keepFrames !== true) {
      this.frames.clear()
      this.framesIndex = undefined
    }
    if (stages.includes('chunks') || stages.includes('understanding')) this.chunks.clear()
    if (stages.includes('summary')) {
      this.outline = undefined
      this.summary = undefined
    }
    if (this.manifest === undefined) return
    await this.updateManifest(id, manifest => {
      for (const name of stages) manifest.stages[name] = pendingStage()
      if (stages.includes('chunks')) manifest.chunks = []
      else if (stage === 'understanding') manifest.chunks = manifest.chunks.map(chunk => ({ ...chunk, status: 'pending' as const }))
      if (manifest.committedOperations !== undefined) {
        const drop = new Set<PipelineStage>(stages)
        manifest.committedOperations = Object.fromEntries(
          Object.entries(manifest.committedOperations).filter(([, op]) => !drop.has(op.stage)),
        )
      }
    })
  }

  async readFrame(_id: string, name: string): Promise<Buffer | undefined> {
    const data = this.frames.get(name)
    return data === undefined ? undefined : Buffer.from(data)
  }
}
