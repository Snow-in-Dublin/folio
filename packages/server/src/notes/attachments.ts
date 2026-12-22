import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { FOLIO_DIR, frameFile, sha256Hex } from '@folio/shared'
import { captureFrame as extractFramePng } from '@folio/pipeline'
import type { MaterialStore } from '../media/materials.ts'
import { assertNotInsideRealFolio, isFolioInternalPath } from '../workspace/guard.ts'
import { WorkspaceError, parseRelativePath } from '../workspace/workspace.ts'
import type { Workspace } from '../workspace/workspace.ts'

const STAGING_DIR_REL = `${FOLIO_DIR}/notes/jobs/staging`
const DIGEST_RE = /^[0-9a-f]{64}$/
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
const TEMP_PREFIX = '.folio-tmp-'

function isErrno(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && 'code' in error && codes.includes(String((error as NodeJS.ErrnoException).code))
}

function assertDigest(digest: string): string {
  if (!DIGEST_RE.test(digest)) {
    throw new WorkspaceError('invalid_path', `invalid attachment digest: ${JSON.stringify(digest.slice(0, 80))}`)
  }
  return digest
}

function isPng(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
}

function pngDimensions(bytes: Buffer): { width?: number; height?: number } {
  if (!isPng(bytes) || bytes.length < 24) return {}
  if (bytes.subarray(12, 16).toString('ascii') !== 'IHDR') return {}
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0) return {}
  return { width, height }
}

function isInsideRoot(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
}

async function assertNoSymlinkInside(root: string, relPath: string): Promise<string> {
  const segments = relPath.split('/').filter(s => s.length > 0)
  let current = root
  for (const segment of segments) {
    current = path.join(current, segment)
    const stat = await fs.lstat(current).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat?.isSymbolicLink()) {
      throw new WorkspaceError('outside_workspace', `symlink is not allowed for note attachments: ${relPath}`)
    }
  }
  const parent = path.dirname(current)
  const realParent = await fs.realpath(parent).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  })
  if (realParent !== undefined && !isInsideRoot(root, realParent)) {
    throw new WorkspaceError('outside_workspace', `note attachment path leaves workspace: ${relPath}`)
  }
  return current
}

async function writeDigestExclusive(root: string, relPath: string, digest: string, bytes: Buffer): Promise<'published' | 'reused'> {
  const target = await assertNoSymlinkInside(root, relPath)
  const dir = path.dirname(target)
  await fs.mkdir(dir, { recursive: true })
  const realDir = await fs.realpath(dir)
  if (!isInsideRoot(root, realDir)) {
    throw new WorkspaceError('outside_workspace', `note attachment path leaves workspace: ${relPath}`)
  }

  const verifyExisting = async (): Promise<'reused'> => {
    const stat = await fs.lstat(target)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new WorkspaceError('outside_workspace', `attachment destination is not a regular file: ${relPath}`)
    }
    const existing = await fs.readFile(target)
    const existingDigest = sha256Hex(existing)
    if (existingDigest !== digest) {
      throw new WorkspaceError('conflict', `existing attachment digest mismatch at ${relPath}: expected ${digest}, found ${existingDigest}`)
    }
    return 'reused'
  }

  const existingStat = await fs.lstat(target).catch((error: unknown) => {
    if (isErrno(error, 'ENOENT')) return undefined
    throw error
  })
  if (existingStat !== undefined) {
    return verifyExisting()
  }

  const temp = path.join(realDir, `${TEMP_PREFIX}${randomBytes(12).toString('hex')}`)
  let ownsTemp = false
  try {
    const handle = await fs.open(temp, 'wx', 0o600)
    ownsTemp = true
    try {
      await handle.writeFile(bytes)
      await handle.chmod(0o600)
    } finally {
      await handle.close()
    }
    try {
      await fs.link(temp, target)
      return 'published'
    } catch (error) {
      if (isErrno(error, 'EEXIST')) {
        return verifyExisting()
      }
      if (isErrno(error, 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS')) {
        const afterStat = await fs.lstat(target).catch((statErr: unknown) => {
          if (isErrno(statErr, 'ENOENT')) return undefined
          throw statErr
        })
        if (afterStat !== undefined) {
          return verifyExisting()
        }
        await fs.rename(temp, target)
        ownsTemp = false
        return 'published'
      }
      throw error
    }
  } finally {
    if (ownsTemp) await fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

export class NoteAttachmentStore {
  readonly #workspace: Workspace
  readonly #materials: MaterialStore

  constructor(workspace: Workspace, materials: MaterialStore) {
    this.#workspace = workspace
    this.#materials = materials
  }

  #stagingRel(digest: string): string {
    return `${STAGING_DIR_REL}/${digest}.png`
  }

  #stagingUrl(digest: string): string {
    return `/api/notes/staging/${digest}.png`
  }

  async #fallbackNearestExtractedFrame(materialId: string, timeSec: number, fingerprint: string): Promise<Buffer | undefined> {
    let framesIndex
    try {
      framesIndex = await this.#materials.readFramesIndex(materialId)
    } catch {
      return undefined
    }
    if (framesIndex.sourceFingerprint !== undefined && framesIndex.sourceFingerprint !== fingerprint) {
      return undefined
    }
    const candidates = framesIndex.frames.filter(frame => frame.keep)
    if (candidates.length === 0) return undefined
    let best = candidates[0]!
    let bestDelta = Math.abs(best.t - timeSec)
    for (let i = 1; i < candidates.length; i++) {
      const candidate = candidates[i]!
      const delta = Math.abs(candidate.t - timeSec)
      if (delta < bestDelta) {
        best = candidate
        bestDelta = delta
      }
    }
    let rel: string
    try {
      rel = frameFile(materialId, best.file)
    } catch {
      return undefined
    }
    const target = await assertNoSymlinkInside(this.#workspace.root, rel).catch(() => undefined)
    if (target === undefined) return undefined
    const bytes = await fs.readFile(target).catch(() => undefined)
    if (bytes === undefined || !isPng(bytes)) return undefined
    return bytes
  }

  async captureFrame(
    materialId: string,
    timeSec: number,
    expectedFingerprint?: string,
  ): Promise<{
    frameId: string
    digest: string
    url: string
    width?: number
    height?: number
    timeSec: number
    sourceVersion: string
  }> {
    if (typeof timeSec !== 'number' || !Number.isFinite(timeSec) || timeSec < 0) {
      throw new WorkspaceError('invalid_path', `invalid frame timestamp: ${String(timeSec)}`)
    }
    const material = await this.#materials.get(materialId)
    if (material === undefined) {
      throw new WorkspaceError('not_found', `material not found: ${materialId}`)
    }
    if (expectedFingerprint !== undefined && material.fingerprint !== expectedFingerprint) {
      throw new WorkspaceError('conflict', `material fingerprint changed for ${materialId}`)
    }

    let png: Buffer | undefined
    let captureFailure: unknown
    try {
      const absVideoPath = await this.#materials.sourcePath(materialId)
      png = await extractFramePng(absVideoPath, timeSec)
    } catch (error) {
      captureFailure = error
      png = await this.#fallbackNearestExtractedFrame(materialId, timeSec, material.fingerprint)
    }
    if (png === undefined) {
      const reason = captureFailure instanceof Error ? captureFailure.message : String(captureFailure ?? 'frame extraction failed')
      throw new WorkspaceError('unsupported', `failed to capture PNG frame for ${materialId} at ${timeSec}s: ${reason}`)
    }
    if (!isPng(png)) {
      throw new WorkspaceError('unsupported', `captured frame for ${materialId} at ${timeSec}s is not a valid PNG`)
    }

    const staged = await this.stagePng(png)
    const dims = pngDimensions(png)
    return {
      frameId: staged.frameId,
      digest: staged.digest,
      url: staged.url,
      ...(dims.width !== undefined ? { width: dims.width } : {}),
      ...(dims.height !== undefined ? { height: dims.height } : {}),
      timeSec,
      sourceVersion: material.fingerprint,
    }
  }

  async stagePng(bytes: Buffer): Promise<{ frameId: string; digest: string; url: string }> {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw new WorkspaceError('unsupported', 'attachment payload must be a non-empty PNG buffer')
    }
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new WorkspaceError('too_large', `attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`)
    }
    if (!isPng(bytes)) {
      throw new WorkspaceError('unsupported', 'attachment payload is not a valid PNG image')
    }
    const digest = sha256Hex(bytes)
    await writeDigestExclusive(this.#workspace.root, this.#stagingRel(digest), digest, bytes)
    return {
      frameId: `frame-${digest.slice(0, 12)}`,
      digest,
      url: this.#stagingUrl(digest),
    }
  }

  async readStaged(digest: string): Promise<Buffer | undefined> {
    assertDigest(digest)
    const rel = this.#stagingRel(digest)
    const target = await assertNoSymlinkInside(this.#workspace.root, rel)
    const stat = await fs.lstat(target).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return undefined
      throw error
    })
    if (stat === undefined) return undefined
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new WorkspaceError('outside_workspace', `staged attachment is not a regular file: ${digest}`)
    }
    const bytes = await fs.readFile(target)
    const actualDigest = sha256Hex(bytes)
    if (actualDigest !== digest) {
      throw new WorkspaceError('conflict', `staged attachment digest mismatch: expected ${digest}, found ${actualDigest}`)
    }
    return bytes
  }

  async publishForNote(
    noteRelPath: string,
    digests: readonly string[],
  ): Promise<{ published: string[]; reused: string[]; relativePaths: Record<string, string> }> {
    const segments = parseRelativePath(noteRelPath)
    if (segments.length === 0) {
      throw new WorkspaceError('invalid_path', 'note path cannot be empty')
    }
    if (isFolioInternalPath(noteRelPath)) {
      throw new WorkspaceError('read_only', 'publishing attachments into .folio/ is not allowed')
    }
    await assertNotInsideRealFolio(this.#workspace.root, segments)
    const normNote = segments.join('/')
    const noteDir = path.posix.dirname(normNote)
    const assetsDirRel = noteDir === '.' ? 'assets' : `${noteDir}/assets`

    const published: string[] = []
    const reused: string[] = []
    const relativePaths: Record<string, string> = {}
    const seen = new Set<string>()

    for (const rawDigest of digests) {
      const digest = assertDigest(rawDigest)
      if (seen.has(digest)) continue
      seen.add(digest)
      const destRel = `${assetsDirRel}/${digest}.png`
      const markdownRel = `assets/${digest}.png`

      const destTarget = await assertNoSymlinkInside(this.#workspace.root, destRel)
      const destStat = await fs.lstat(destTarget).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return undefined
        throw error
      })

      if (destStat !== undefined) {
        if (destStat.isSymbolicLink() || !destStat.isFile()) {
          throw new WorkspaceError('outside_workspace', `attachment destination is not a regular file: ${destRel}`)
        }
        const existingBytes = await fs.readFile(destTarget)
        const existingDigest = sha256Hex(existingBytes)
        if (existingDigest !== digest) {
          throw new WorkspaceError('conflict', `existing attachment digest mismatch at ${destRel}: expected ${digest}, found ${existingDigest}`)
        }
        reused.push(digest)
        relativePaths[digest] = markdownRel
        continue
      }

      const stagedBytes = await this.readStaged(digest)
      if (stagedBytes === undefined) {
        throw new WorkspaceError('not_found', `staged attachment not found: ${digest}`)
      }
      const outcome = await writeDigestExclusive(this.#workspace.root, destRel, digest, stagedBytes)
      if (outcome === 'published') published.push(digest)
      else reused.push(digest)
      relativePaths[digest] = markdownRel
    }

    return { published, reused, relativePaths }
  }

  async pruneUnreferencedStaging(keepDigests: ReadonlySet<string>): Promise<number> {
    const dir = await assertNoSymlinkInside(this.#workspace.root, STAGING_DIR_REL)
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: unknown) => {
      if (isErrno(error, 'ENOENT')) return []
      throw error
    })
    let removed = 0
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.png')) continue
      const digest = entry.name.slice(0, -4)
      if (!DIGEST_RE.test(digest)) continue
      if (keepDigests.has(digest)) continue
      const full = path.join(dir, entry.name)
      const stat = await fs.lstat(full).catch(() => undefined)
      if (stat === undefined || stat.isSymbolicLink() || !stat.isFile()) continue
      await fs.unlink(full).catch((error: unknown) => {
        if (isErrno(error, 'ENOENT')) return
        throw error
      })
      removed += 1
    }
    return removed
  }
}
