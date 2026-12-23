import { execFile } from 'node:child_process'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ConversationStore } from '../src/conversations/store.ts'
import { HistoryStore } from '../src/workspace/history-store.ts'
import { WorkspaceRegistry } from '../src/workspace/workspace-registry.ts'
import { workspaceIdForRoot } from '../src/workspace/workspace-switch.ts'

const PROCESSES = 3
const OPENS = 8
const source = (file: string): string => JSON.stringify(new URL(`../src/${file}`, import.meta.url).href)

/** What one Folio server writes to the shared config dir while folders are opened in it. */
const SERVER = `
  import { ConversationStore } from ${source('conversations/store.ts')}
  import { HistoryStore } from ${source('workspace/history-store.ts')}
  import { WorkspaceRegistry } from ${source('workspace/workspace-registry.ts')}
  const [dir, name, workspaceId] = process.argv.slice(1)
  const registry = new WorkspaceRegistry({ file: dir + '/workspaces.json' })
  const history = new HistoryStore({ file: dir + '/history.json', registry })
  const conversations = new ConversationStore({ configDir: dir })
  for (let n = 0; n < ${OPENS}; n += 1) {
    const folder = '/folder/' + name + '-' + n
    await registry.setTrusted(folder, true)
    await history.recordWorkspaceOpened(folder)
    await conversations.createOrdinary({ workspaceId, requestId: name + '-' + n, title: folder, driverId: 'codex', profileKey: 'default' })
  }
`

let dir: string
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'folio-config-'))
})
afterEach(() => rm(dir, { recursive: true, force: true }))

it('keeps what every server wrote when several share one config dir', async () => {
  const workspaceId = workspaceIdForRoot('/shared')
  await Promise.all(Array.from({ length: PROCESSES }, (_v, n) => promisify(execFile)(
    process.execPath,
    ['--conditions=@folio/source', '--input-type=module', '--eval', SERVER, dir, `s${n}`, workspaceId],
    { cwd: fileURLToPath(new URL('..', import.meta.url)) },
  )))
  const registry = new WorkspaceRegistry({ file: path.join(dir, 'workspaces.json') })
  const history = new HistoryStore({ file: path.join(dir, 'history.json'), registry })
  const total = PROCESSES * OPENS
  expect((await registry.read()).data.trusted).toHaveLength(total)
  expect((await history.getSnapshot()).workspaces).toHaveLength(total)
  expect((await new ConversationStore({ configDir: dir }).list({ workspaceId, limit: 100 })).total).toBe(total)
  expect((await readdir(dir)).filter(name => name.includes('.lock'))).toEqual([])
}, 30_000)
