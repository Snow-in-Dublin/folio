import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ensureSampleWorkspace } from '../src/workspace/sample-workspace.ts'

const temps: string[] = []

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('ensureSampleWorkspace', () => {
  it('seeds zh-CN sample notes when empty and preserves edits on subsequent calls', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'folio-sample-zh-'))
    temps.push(base)

    const wsDir = await ensureSampleWorkspace(base, 'zh-CN')
    const entries = await readdir(wsDir)
    expect(entries).toContain('欢迎使用 Folio.md')
    expect(entries).toContain('笔记')

    const custom = '# User edited note\n'
    await writeFile(path.join(wsDir, '欢迎使用 Folio.md'), custom, 'utf8')

    await ensureSampleWorkspace(base, 'en-US')
    expect(await readFile(path.join(wsDir, '欢迎使用 Folio.md'), 'utf8')).toBe(custom)
  })

  it('seeds en-US sample notes when requested', async () => {
    const base = await mkdtemp(path.join(tmpdir(), 'folio-sample-en-'))
    temps.push(base)

    const wsDir = await ensureSampleWorkspace(base, 'en-US')
    const entries = await readdir(wsDir)
    expect(entries).toContain('Welcome to Folio.md')
    expect(entries).toContain('Notes')
  })
})
