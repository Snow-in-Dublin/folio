/** Child for the file-lock tests. One mode per process; the result is one JSON line on stdout. */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MaterialStore } from '../../src/media/materials.ts'
import { withFileLock } from '../../src/workspace/file-lock.ts'
import { Workspace } from '../../src/workspace/workspace.ts'

const [root, mode, ...args] = process.argv.slice(2)

const main = async (): Promise<void> => {
  if (root === undefined || mode === undefined) throw new Error('usage: lock-worker <root> <mode> [args]')
  if (mode === 'counter') {
    const [file, times, staleMs, heartbeatMs] = args
    const lock = join(root, 'counter.lock')
    for (let n = 0; n < Number(times); n += 1) {
      await withFileLock(lock, async () => {
        const current = Number(await readFile(join(root, file ?? 'counter'), 'utf8').catch(() => '0'))
        await writeFile(join(root, file ?? 'counter'), String(current + 1))
      }, { staleMs: staleMs === undefined ? undefined : Number(staleMs), heartbeatMs: heartbeatMs === undefined ? undefined : Number(heartbeatMs) })
    }
    return
  }
  if (mode === 'hold') {
    const [staleMs, heartbeatMs, holdMs] = args
    await withFileLock(join(root, 'counter.lock'), async () => {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(join(root, 'holding'), String(process.pid))
      await new Promise(resolve => setTimeout(resolve, Number(holdMs ?? 25_000)))
    }, {
      staleMs: Number(staleMs ?? 2000),
      heartbeatMs: Number(heartbeatMs ?? 200),
    })
    return
  }
  if (mode === 'hold-kill') {
    await withFileLock(join(root, '.folio', 'materials.json.lock'), async () => {
      process.kill(process.pid, 'SIGKILL')
      await new Promise(() => undefined)
    }, { heartbeatMs: 50 })
    return
  }
  if (mode === 'watch') {
    const [lock, ms] = args
    const deadline = Date.now() + Number(ms ?? 30_000)
    let bad = 0
    while (Date.now() < deadline) {
      const text = await readFile(lock ?? '', 'utf8').catch(() => undefined)
      if (text !== undefined && text !== '') {
        try {
          const body = JSON.parse(text) as { token?: unknown }
          if (typeof body.token !== 'string' || body.token === '') bad += 1
        } catch {
          bad += 1
        }
      }
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    process.stdout.write(`${JSON.stringify({ bad })}\n`)
    return
  }
  const store = new MaterialStore(await Workspace.open(root))
  if (mode === 'register') {
    const registered = await store.register(args[0] ?? '')
    process.stdout.write(`${registered.id}\n`)
    return
  }
  if (mode === 'remove') {
    await store.remove(args[0] ?? '')
    return
  }
  if (mode === 'refresh') {
    await store.refresh(args[0] ?? '')
    return
  }
  if (mode === 'bump') {
    const [id, times] = args
    for (let n = 0; n < Number(times); n += 1) {
      await store.updateManifest(id ?? '', manifest => {
        const probe = manifest.probe ?? { durationSec: 0, durationSource: 'format' as const, container: 'mp4', video: { codec: 'h264', width: 1, height: 1 }, subtitles: [] }
        const duration = typeof probe.durationSec === 'number' ? probe.durationSec : 0
        return { ...manifest, probe: { ...probe, durationSec: duration + 1 } }
      })
    }
    return
  }
  if (mode === 'claim') {
    const [id, runId] = args
    const outcome = await store.updateManifestIf(
      id ?? '',
      manifest => manifest.stages.frames?.runId === undefined,
      manifest => ({ ...manifest, stages: { ...manifest.stages, frames: { status: 'running' as const, attempts: 1, runId } } }),
    )
    process.stdout.write(`${outcome.applied ? '1' : '0'}\n`)
    return
  }
  throw new Error(`unknown mode ${mode}`)
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
  process.exit(1)
})
