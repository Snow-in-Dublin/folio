import { windows, linkDirectory } from './fs-fixtures.ts'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseRelativePath, WorkspaceError } from '../src/workspace/workspace.ts'
import { assertBrowserWritable, isFolioInternalPath, isFolioInternalSegment } from '../src/workspace/guard.ts'
import { BROKEN_BACKEND, startTestServer } from './helpers.ts'
import type { TestClient, TestServer } from './helpers.ts'

describe('workbench guard', () => {
  let t: TestServer
  let client: TestClient

  beforeAll(async () => {
    t = await startTestServer({ backend: BROKEN_BACKEND })
    client = await t.connect()
    await client.waitForBackend('crashed')
  })

  afterAll(async () => {
    await client.close().catch(() => undefined)
    await t.stop().catch(() => undefined)
  })

  const refused = async (method: 'fs/create' | 'fs/write' | 'fs/delete' | 'fs/rename' | 'fs/mkdir', params: Record<string, unknown>): Promise<void> => {
    const response = await client.request(method, params as never)
    expect(response.ok ? undefined : response.error?.code, JSON.stringify(params)).toBe('read_only')
  }

  it('rejects lexical case variants, platform-gated Windows 8.3 short names, dot segments and backslashes', async () => {
    const lexicalCases = ['.FOLIO/materials.json', '.Folio/settings.yml', '.folio/./materials.json']
    if (windows) lexicalCases.push('FOLIO~1/materials.json')
    for (const path of lexicalCases) {
      await refused('fs/write', { path, content: 'x' })
      await refused('fs/create', { path, content: 'x' })
    }
    const dotted = await client.request('fs/write', { path: 'foo/../.folio/x', content: 'x' })
    expect(dotted.ok ? undefined : dotted.error?.code).toBe('invalid_path')
    const slash = await client.request('fs/write', { path: '.folio\\materials.json', content: 'x' })
    expect(slash.ok ? undefined : slash.error?.code).toBe('invalid_path')
  })

  it('gates Windows 8.3 short-name lexical blocking to win32 only and enforces UTF-16 vs UTF-8 255 boundaries', () => {
    // 8.3 short names are blocked on win32, allowed as ordinary names on linux/darwin.
    expect(isFolioInternalSegment('FOLIO~1', 'win32')).toBe(true)
    expect(isFolioInternalSegment('ABCDEF~2', 'win32')).toBe(true)
    expect(isFolioInternalSegment('FOLIO~1', 'linux')).toBe(false)
    expect(isFolioInternalSegment('FOLIO~1', 'darwin')).toBe(false)
    expect(() => assertBrowserWritable('FOLIO~1/materials.json', 'win32')).toThrow(WorkspaceError)
    expect(assertBrowserWritable('FOLIO~1/materials.json', 'linux')).toEqual(['FOLIO~1', 'materials.json'])
    expect(assertBrowserWritable('FOLIO~1/materials.json', 'darwin')).toEqual(['FOLIO~1', 'materials.json'])

    // `.folio` (including case and NFC/NFD variants) stays blocked on every platform.
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      expect(isFolioInternalSegment('.FOLIO', platform)).toBe(true)
      expect(isFolioInternalPath('.Folio/materials.json', platform)).toBe(true)
      expect(isFolioInternalPath('nested/.folio/secret.md', platform)).toBe(true)
      expect(isFolioInternalPath('notes/chapter1.md', platform)).toBe(false)
      expect(() => assertBrowserWritable('.Folio/materials.json', platform)).toThrow(WorkspaceError)
      expect(assertBrowserWritable('.folio/presets/tutor/custom.md', platform)).toEqual(['.folio', 'presets', 'tutor', 'custom.md'])
    }

    // UTF-8 vs UTF-16 255-unit boundary checks:
    // 85 CJK chars = 85 UTF-16 code units, 255 UTF-8 bytes (valid everywhere).
    const cjk85 = '中'.repeat(85)
    // 86 CJK chars = 86 UTF-16 code units, 258 UTF-8 bytes (valid on win32 NTFS, rejected on POSIX).
    const cjk86 = '中'.repeat(86)
    expect(parseRelativePath(cjk85, 'linux')).toEqual([cjk85])
    expect(parseRelativePath(cjk85, 'win32')).toEqual([cjk85])
    expect(parseRelativePath(cjk86, 'win32')).toEqual([cjk86])
    expect(() => parseRelativePath(cjk86, 'linux')).toThrow(WorkspaceError)
    expect(() => parseRelativePath(cjk86, 'darwin')).toThrow(WorkspaceError)

    // 4-byte surrogate-pair emojis: 63 = 126 UTF-16 units / 252 UTF-8 bytes; 64 = 128 UTF-16 / 256 UTF-8; 128 = 256 UTF-16 / 512 UTF-8.
    const emoji63 = '😀'.repeat(63)
    const emoji64 = '😀'.repeat(64)
    const emoji127 = '😀'.repeat(127)
    const emoji128 = '😀'.repeat(128)
    expect(parseRelativePath(emoji63, 'linux')).toEqual([emoji63])
    expect(() => parseRelativePath(emoji64, 'linux')).toThrow(WorkspaceError)
    expect(parseRelativePath(emoji127, 'win32')).toEqual([emoji127])
    expect(() => parseRelativePath(emoji128, 'win32')).toThrow(WorkspaceError)

    // Combining characters (NFD): 'e\u0301' = 2 UTF-16 units, 3 UTF-8 bytes.
    const combining85 = 'e\u0301'.repeat(85) // 170 UTF-16 units, 255 UTF-8 bytes
    const combining86 = 'e\u0301'.repeat(86) // 172 UTF-16 units, 258 UTF-8 bytes
    expect(parseRelativePath(combining85, 'darwin')).toEqual([combining85])
    expect(() => parseRelativePath(combining86, 'darwin')).toThrow(WorkspaceError)
    expect(parseRelativePath(combining86, 'win32')).toEqual([combining86])
  })

  it('rejects symlink escapes and still allows a real preset file', async () => {
    const root = t.dir
    await mkdir(join(root, '.folio', 'materials'), { recursive: true })
    await writeFile(join(root, '.folio', 'materials.json'), '{"version":1}\n')
    await mkdir(join(root, '.folio', 'presets', 'completion'), { recursive: true })
    await linkDirectory(join(root, '.folio'), join(root, 'link-wb'))
    if (windows) await linkDirectory(join(root, '.folio', 'materials'), join(root, '.folio', 'presets', 'completion', 'x.md'))
    else await symlink(join(root, '.folio', 'materials.json'), join(root, '.folio', 'presets', 'completion', 'x.md'))
    await linkDirectory(join(root, '.folio', 'materials'), join(root, '.folio', 'presets', 'aliased'))

    await refused('fs/write', { path: '.folio/presets/completion/x.md', content: 'pwned' })
    await refused('fs/create', { path: '.folio/presets/completion/x.md', content: 'pwned' })
    await refused('fs/write', { path: 'link-wb/materials.json', content: 'pwned' })
    await refused('fs/create', { path: 'link-wb/materials.json', content: 'pwned' })
    await refused('fs/delete', { path: 'link-wb/materials', recursive: true })
    await refused('fs/rename', { from: 'link-wb/materials.json', to: 'escaped.json' })
    await refused('fs/write', { path: '.folio/presets/aliased/note.md', content: 'pwned', createDirs: true })

    const preset = await client.call('fs/write', { path: '.folio/presets/completion/a.md', content: '# ok', createDirs: true })
    expect(preset.size).toBeGreaterThan(0)
    await refused('fs/rename', { from: '.folio/presets/completion/a.md', to: '.folio/materials/stolen.json' })
    const view = await client.call('settings/set', { scope: 'workspace', patch: {} })
    expect(view.workspace).toBeDefined()
  })
})
