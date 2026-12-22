import type { PresetInfo } from '@folio/protocol'
import { SECTION_SYSTEM_PROMPT, findSection, parsePreset, presetFile, serializePreset, tryParsePreset, withSection } from '@folio/shared'
import { sameStamp } from '../gateway/client.ts'
import { GatewayRequestError } from '../gateway/types.ts'
import type { FsConflictData, WorkspaceStamp } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import type { DocEntry, DocumentClient, SaveOutcome } from '../state/documents.ts'
import { presetTabId } from '../state/editorGroups.ts'

export interface PresetDocMeta {
  id: string
  diskPath: string
  info: PresetInfo
  builtinPrompt: string
  overridden: boolean
  workspaceText: string | null
}

export interface PresetStoreHost {
  readonly client: DocumentClient
  getEntry(path: string): DocEntry | undefined
  patchEntry(path: string, patch: Partial<DocEntry>): void
  getText(path: string): string | undefined
  getWorkspaceStamp(): WorkspaceStamp | null
  getInstanceGen(): number
  nextReadSeq(entryId: number): number
  isReadSeq(entryId: number, seq: number): boolean
  isFileVersionConflict(data: unknown, path: string): data is FsConflictData
}

/**
 * Manages virtual `wb:preset:<id>` document metadata, loading, versioned workspace override
 * writes, restore-to-builtin, and external disk change checks on behalf of `DocumentStore`.
 */
export class PresetStore {
  readonly #host: PresetStoreHost
  readonly #presets = new Map<string, PresetDocMeta>()

  constructor(host: PresetStoreHost) {
    this.#host = host
  }

  get(id: string): PresetDocMeta | undefined {
    return this.#presets.get(id)
  }

  delete(id: string): void {
    this.#presets.delete(id)
  }

  clear(): void {
    this.#presets.clear()
  }

  values(): IterableIterator<PresetDocMeta> {
    return this.#presets.values()
  }

  serialize(meta: PresetDocMeta, trimmedPrompt: string): string {
    const base =
      tryParsePreset(meta.workspaceText ?? '', { kind: 'chat', name: meta.info.name }) ??
      parsePreset(`---\nkind: chat\nname: ${meta.info.name}\n---\n`, { kind: 'chat', name: meta.info.name })
    return serializePreset(
      withSection(
        { ...base, frontmatter: { ...base.frontmatter, kind: 'chat', name: meta.info.name } },
        SECTION_SYSTEM_PROMPT,
        trimmedPrompt,
      ),
    )
  }

  async #readSnapshot(id: string): Promise<{
    info: PresetInfo
    builtinPrompt: string
    prompt: string
    overridden: boolean
    workspaceText: string | null
    mtimeMs: number
  }> {
    const listed = await this.#host.client.request('learning/presets/list', { kind: 'chat' })
    const info = listed.presets.find(p => p.id === id)
    if (info === undefined) throw new GatewayRequestError('not_found', `missing preset: ${id}`)
    const got = await this.#host.client.request('learning/presets/get', { kind: 'chat', id: info.id })
    const builtin = tryParsePreset(got.preset.builtinContent ?? got.preset.content, { kind: 'chat', name: info.name })
    const builtinPrompt = builtin === undefined ? '' : (findSection(builtin, SECTION_SYSTEM_PROMPT)?.body ?? '')
    const diskPath = presetFile('chat', info.id)
    let workspaceText: string | null = null
    let mtimeMs = 0
    try {
      const file = await this.#host.client.request('fs/read', { path: diskPath, encoding: 'utf8' })
      workspaceText = file.encoding === 'utf8' ? file.content : null
      mtimeMs = file.mtimeMs
    } catch (err) {
      if (!(err instanceof GatewayRequestError && err.code === 'not_found')) throw err
      workspaceText = null
      mtimeMs = 0
    }
    const parsedWs = workspaceText === null ? undefined : tryParsePreset(workspaceText, { kind: 'chat', name: info.name })
    const section = parsedWs === undefined ? undefined : findSection(parsedWs, SECTION_SYSTEM_PROMPT)
    const overridden = parsedWs !== undefined && parsedWs.frontmatter.kind === 'chat' && (section?.body.trim() ?? '') !== ''
    return {
      info,
      builtinPrompt,
      prompt: overridden && section !== undefined ? section.body : builtinPrompt,
      overridden,
      workspaceText,
      mtimeMs: workspaceText === null ? 0 : mtimeMs,
    }
  }

  async load(id: string, replace: boolean, entryId: number): Promise<boolean> {
    const key = presetTabId(id)
    const gen = this.#host.getInstanceGen()
    const targetStamp = this.#host.getWorkspaceStamp()
    const seq = this.#host.nextReadSeq(entryId)
    try {
      const snap = await this.#readSnapshot(id)
      if (gen !== this.#host.getInstanceGen() || !this.#host.isReadSeq(entryId, seq)) return false
      const entry = this.#host.getEntry(key)
      if (entry === undefined || entry.entryId !== entryId) return false
      this.#presets.set(id, {
        id,
        diskPath: presetFile('chat', id),
        info: snap.info,
        builtinPrompt: snap.builtinPrompt,
        overridden: snap.overridden,
        workspaceText: snap.workspaceText,
      })
      this.#host.patchEntry(key, {
        status: 'ready',
        errorCode: null,
        errorMessage: null,
        text: snap.prompt,
        draftOverride: undefined,
        mtimeMs: snap.mtimeMs,
        revision: replace || entry.status !== 'ready' ? entry.revision + 1 : entry.revision,
        dirty: false,
        external: 'none',
        forceRequired: undefined,
        stamp: targetStamp,
        conflictLatest: null,
      })
      return true
    } catch (error) {
      if (gen !== this.#host.getInstanceGen() || !this.#host.isReadSeq(entryId, seq)) return false
      const entry = this.#host.getEntry(key)
      if (entry === undefined || entry.entryId !== entryId) return false
      const failure = error instanceof GatewayRequestError ? error : new GatewayRequestError('internal', String(error))
      if (!entry.dirty) {
        this.#host.patchEntry(key, { status: 'error', errorCode: failure.code, errorMessage: failure.message })
      }
      return false
    }
  }

  /** Version-verified restore to built-in default: refuses to delete if another window wrote a newer override. */
  async restore(id: string, force = false): Promise<SaveOutcome> {
    const key = presetTabId(id)
    const gen = this.#host.getInstanceGen()
    const entry = this.#host.getEntry(key)
    const meta = this.#presets.get(id)
    if (entry === undefined || entry.status !== 'ready' || meta === undefined || entry.saving) return { result: 'noop' }
    const entryId = entry.entryId
    const capturedEditSeq = entry.editSeq
    const activeStamp = this.#host.getWorkspaceStamp()
    if (activeStamp === null || (entry.stamp !== null && !sameStamp(activeStamp, entry.stamp))) {
      return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace is not bound') }
    }
    this.#host.patchEntry(key, { saving: true })
    try {
      await this.#host.client.request('fs/delete', {
        ...activeStamp,
        path: meta.diskPath,
        ...(force || entry.mtimeMs <= 0 ? {} : { expectedMtimeMs: entry.mtimeMs }),
      })
    } catch (error) {
      if (gen !== this.#host.getInstanceGen() || this.#host.getEntry(key)?.entryId !== entryId) {
        return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while restoring') }
      }
      if (!(error instanceof GatewayRequestError && error.code === 'not_found')) {
        this.#host.patchEntry(key, { saving: false })
        if (error instanceof GatewayRequestError && error.code === 'conflict') {
          const conflictLatest = this.#host.isFileVersionConflict(error.data, meta.diskPath) ? error.data.latest : null
          this.#host.patchEntry(key, {
            external: 'modified',
            forceRequired: conflictLatest?.state === 'file' && conflictLatest.mtimeMs === entry.mtimeMs ? true : entry.forceRequired,
            conflictLatest,
          })
          return { result: 'conflict' }
        }
        return { result: 'error', error }
      }
    }
    if (gen !== this.#host.getInstanceGen() || this.#host.getEntry(key)?.entryId !== entryId) {
      return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while restoring') }
    }
    this.#host.nextReadSeq(entryId)
    this.#presets.set(id, { ...meta, overridden: false, workspaceText: null })
    const liveEntry = this.#host.getEntry(key)
    const stillSame = liveEntry?.editSeq === capturedEditSeq
    this.#host.patchEntry(key, {
      saving: false,
      text: meta.builtinPrompt,
      draftOverride: stillSame ? undefined : this.#host.getText(key),
      mtimeMs: 0,
      revision: entry.revision + 1,
      dirty: !stillSame,
      external: 'none',
      forceRequired: undefined,
      conflictLatest: null,
    })
    return { result: 'saved' }
  }

  async write(id: string, force: boolean): Promise<SaveOutcome> {
    const key = presetTabId(id)
    const gen = this.#host.getInstanceGen()
    const entry = this.#host.getEntry(key)
    const meta = this.#presets.get(id)
    const rawDraft = this.#host.getText(key)
    if (entry === undefined || entry.status !== 'ready' || meta === undefined || rawDraft === undefined || entry.saving) {
      return { result: 'noop' }
    }
    const trimmed = rawDraft.trim()
    if (trimmed === '') {
      return { result: 'error', error: new Error(t('set2.presets.emptyPromptError')) }
    }
    const entryId = entry.entryId
    const capturedEditSeq = entry.editSeq
    const activeStamp = this.#host.getWorkspaceStamp()
    if (activeStamp === null || (entry.stamp !== null && !sameStamp(activeStamp, entry.stamp))) {
      return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace is not bound') }
    }
    if (!force && (entry.external === 'modified' || entry.forceRequired === true)) {
      if (entry.external !== 'modified') this.#host.patchEntry(key, { external: 'modified' })
      return { result: 'conflict' }
    }
    const content = this.serialize(meta, trimmed)
    this.#host.patchEntry(key, { saving: true })
    const exclusiveCreate = !force && (entry.mtimeMs <= 0 || entry.external === 'deleted')
    try {
      const result = exclusiveCreate
        ? await this.#host.client.request('fs/create', {
            ...activeStamp,
            path: meta.diskPath,
            content,
            encoding: 'utf8',
            createDirs: true,
          })
        : await this.#host.client.request('fs/write', {
            ...activeStamp,
            path: meta.diskPath,
            content,
            encoding: 'utf8',
            ...(force ? { createDirs: true } : { expectedMtimeMs: entry.mtimeMs }),
          })
      if (gen !== this.#host.getInstanceGen() || this.#host.getEntry(key)?.entryId !== entryId) {
        return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while saving') }
      }
      this.#host.nextReadSeq(entryId)
      this.#presets.set(id, { ...meta, overridden: true, workspaceText: content })
      const liveEntry = this.#host.getEntry(key)
      const latestRaw = this.#host.getText(key) ?? trimmed
      const stillSame = liveEntry?.editSeq === capturedEditSeq && (latestRaw === rawDraft || latestRaw === trimmed)
      this.#host.patchEntry(key, {
        saving: false,
        text: trimmed,
        draftOverride: stillSame ? undefined : latestRaw,
        mtimeMs: result.mtimeMs,
        dirty: !stillSame,
        external: 'none',
        forceRequired: undefined,
        conflictLatest: null,
      })
      return { result: 'saved' }
    } catch (error) {
      if (gen !== this.#host.getInstanceGen() || this.#host.getEntry(key)?.entryId !== entryId) {
        return { result: 'error', error: new GatewayRequestError('stale_workspace', 'workspace changed while saving') }
      }
      this.#host.patchEntry(key, { saving: false })
      if (error instanceof GatewayRequestError && error.code === 'exists' && exclusiveCreate) {
        this.#host.patchEntry(key, { external: 'modified', conflictLatest: null })
        return { result: 'conflict' }
      }
      if (error instanceof GatewayRequestError && error.code === 'conflict') {
        if (this.#host.isFileVersionConflict(error.data, meta.diskPath)) {
          if (error.data.latest.state === 'missing') {
            this.#host.patchEntry(key, { external: 'deleted', conflictLatest: error.data.latest })
          } else {
            this.#host.patchEntry(key, {
              external: 'modified',
              forceRequired: error.data.latest.mtimeMs === entry.mtimeMs ? true : entry.forceRequired,
              conflictLatest: error.data.latest,
            })
          }
          return { result: 'conflict' }
        }
        this.#host.patchEntry(key, { external: 'modified', conflictLatest: null })
        return { result: 'conflict' }
      }
      return { result: 'error', error }
    }
  }

  async checkDisk(id: string, expectedEntryId: number): Promise<void> {
    const key = presetTabId(id)
    const gen = this.#host.getInstanceGen()
    const before = this.#host.getEntry(key)
    const meta = this.#presets.get(id)
    if (before === undefined || before.status !== 'ready' || before.entryId !== expectedEntryId || meta === undefined) return
    const seq = this.#host.nextReadSeq(expectedEntryId)
    try {
      const file = await this.#host.client.request('fs/read', { path: meta.diskPath, encoding: 'utf8' })
      if (gen !== this.#host.getInstanceGen() || !this.#host.isReadSeq(expectedEntryId, seq)) return
      const entry = this.#host.getEntry(key)
      const latestMeta = this.#presets.get(id)
      if (entry === undefined || entry.entryId !== expectedEntryId || latestMeta === undefined) return
      if (file.mtimeMs === entry.mtimeMs && file.content === (latestMeta.workspaceText ?? '')) return
      const parsed = tryParsePreset(file.content, { kind: 'chat', name: latestMeta.info.name })
      const section = parsed === undefined ? undefined : findSection(parsed, SECTION_SYSTEM_PROMPT)
      const overridden = parsed !== undefined && parsed.frontmatter.kind === 'chat' && (section?.body.trim() ?? '') !== ''
      const nextPrompt = overridden && section !== undefined ? section.body : latestMeta.builtinPrompt
      if (entry.dirty) {
        this.#host.patchEntry(key, {
          external: 'modified',
          forceRequired: file.mtimeMs === entry.mtimeMs ? true : entry.forceRequired,
          conflictLatest: { state: 'file', size: file.size, mtimeMs: file.mtimeMs, encoding: file.encoding, content: file.content },
        })
        return
      }
      this.#presets.set(id, { ...latestMeta, overridden, workspaceText: file.content })
      this.#host.patchEntry(key, {
        text: nextPrompt,
        draftOverride: undefined,
        mtimeMs: file.mtimeMs,
        revision: entry.revision + 1,
        external: 'none',
        conflictLatest: null,
      })
    } catch (error) {
      if (gen !== this.#host.getInstanceGen() || !this.#host.isReadSeq(expectedEntryId, seq)) return
      const entry = this.#host.getEntry(key)
      const latestMeta = this.#presets.get(id)
      if (entry === undefined || entry.entryId !== expectedEntryId || latestMeta === undefined) return
      if (error instanceof GatewayRequestError && error.code === 'not_found') {
        if (entry.mtimeMs <= 0) return
        if (entry.dirty) {
          this.#host.patchEntry(key, { external: 'deleted', conflictLatest: { state: 'missing' } })
          return
        }
        this.#presets.set(id, { ...latestMeta, overridden: false, workspaceText: null })
        this.#host.patchEntry(key, {
          text: latestMeta.builtinPrompt,
          draftOverride: undefined,
          mtimeMs: 0,
          revision: entry.revision + 1,
          external: 'none',
          conflictLatest: null,
        })
      }
    }
  }
}
