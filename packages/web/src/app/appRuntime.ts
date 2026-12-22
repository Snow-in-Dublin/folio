import { createEditorRuntime } from '../editor/cache.ts'
import { GatewayClient } from '../gateway/client.ts'
import { createSubtitlePrefs } from '../state/subtitlePrefs.ts'
import { DocumentStore } from '../state/documents.ts'

function createVideoRuntime() {
  type Player = { transcript?: HTMLElement | null; materialId?: string; element: HTMLVideoElement; seek(seconds: number, end?: number): void }
  const players = new Map<string, Player>()
  let workspace = 0
  let sequence = 0
  const pending = new Map<string, { workspace: number; requestId: number; materialId?: string; t: number; end?: number }>()

  function consume(path: string, element: HTMLVideoElement): boolean {
    const player = players.get(path)
    const request = pending.get(path)
    if (!request || request.workspace !== workspace || player?.element !== element || element.readyState === 0) return false
    pending.delete(path)
    if (request.materialId !== undefined && player.materialId !== request.materialId) return false
    player.seek(request.t, request.end)
    return true
  }

  function cancel(path: string) {
    pending.delete(path)
  }

  function attach(path: string, player: Player) {
    const src = player.element.getAttribute('src')
    players.set(path, player)
    consume(path, player.element)
    return () => {
      if (players.get(path) === player) players.delete(path)
      player.element.pause()
      // React can immediately mount the same element again in development.
      queueMicrotask(() => {
        if (players.get(path)?.element === player.element || player.element.getAttribute('src') !== src) return
        player.element.removeAttribute('src')
        player.element.load()
      })
    }
  }

  function jump(path: string, t: number, end?: number, materialId?: string) {
    const requestId = ++sequence
    pending.set(path, { workspace, requestId, materialId, t, end })
    const player = players.get(path)
    if (player) consume(path, player.element)
    return requestId
  }

  function clear() {
    workspace++
    pending.clear()
    for (const player of players.values()) player.element.pause()
    players.clear()
  }

  function transcript(path: string, materialId: string) {
    const player = players.get(path)
    return player?.materialId === materialId ? player.transcript ?? null : null
  }

  return { attach, jump, clear, cancel, consume, transcript }
}

/** One set of live resources per mounted workbench. Only the provider opens the connection. */
export function createAppRuntime(client = new GatewayClient()) {
  const docs = new DocumentStore(client)
  const editors = createEditorRuntime()
  return { client, docs, editors, videos: createVideoRuntime(), subtitlePrefs: createSubtitlePrefs() }
}

export type AppRuntime = ReturnType<typeof createAppRuntime>
