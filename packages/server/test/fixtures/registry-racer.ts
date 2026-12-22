/** Child of the cross-process registry test. Registers one video, or grabs the lock and dies. */
import { MaterialStore } from '../../src/media/materials.ts'
import { withFileLock } from '../../src/workspace/file-lock.ts'
import { Workspace } from '../../src/workspace/workspace.ts'

const [root, mode, arg] = process.argv.slice(2)

const main = async (): Promise<void> => {
  if (root === undefined || mode === undefined) throw new Error('usage: registry-racer <root> <register|hold> [arg]')
  if (mode === 'hold') {
    const lock = `${root}/.folio/materials.json.lock`
    await withFileLock(lock, async () => {
      await new Promise(resolve => setTimeout(resolve, 300))
      process.kill(process.pid, 'SIGKILL')
      return new Promise(() => undefined)
    }, { heartbeatMs: 50 })
    return
  }
  const store = new MaterialStore(await Workspace.open(root))
  const registered = await store.register(arg ?? '')
  process.stdout.write(`${registered.id}\n`)
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${message}\n`)
  process.exit(1)
})
