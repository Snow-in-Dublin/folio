import type { Page } from '@playwright/test'

const STAGES = ['probe', 'subtitles', 'frames', 'chunks', 'understanding', 'summary', 'index'] as const

export interface ScriptedJob {
  materialId: string
  frames: Array<Record<string, unknown>>
  stepMs?: number
}

export function stageList(doneUntil: number, running?: string): Array<Record<string, unknown>> {
  return STAGES.map((stage, index) => ({
    stage,
    status: index < doneUntil ? 'done' : stage === running ? 'running' : 'pending',
    ...(stage === running ? { progress: { done: 1, total: 2 } } : {}),
  }))
}

export function idleStatus(materialId: string, aiAvailable = true): Record<string, unknown> {
  return { materialId, phase: 'idle', stages: stageList(0), retryable: false, aiAvailable }
}

export function doneStatus(materialId: string): Record<string, unknown> {
  return {
    materialId,
    phase: 'done',
    stage: 'index',
    stages: STAGES.map(stage => ({ stage, status: 'done' })),
    chunks: { done: 2, failed: 0, total: 2 },
    retryable: false,
    aiAvailable: true,
    startedAt: '2026-10-28T00:00:00.000Z',
    runId: 'run-done',
    runStartedAt: '2026-10-28T00:00:00.000Z',
    finishedAt: '2026-10-28T00:01:00.000Z',
  }
}

/**
 * Test-only gateway shim. Installed with addInitScript before navigation, it wraps the
 * real GatewayClient: preprocess/* is answered from a script; everything else passes through.
 * Drive it with `window.__wbPreprocess` from the test.
 */
export async function installPreprocessMock(page: Page): Promise<void> {
  await page.addInitScript(() => {
    type Status = Record<string, unknown> & { materialId: string; phase: string }
    interface Api {
      jobs: Record<string, { frames: Status[]; stepMs: number; cursor: number; timer?: number }>
      presets: Array<{ id: string; title: string; isDefault: boolean }>
      calls: Array<{ method: string; params: Record<string, unknown> }>
      statuses: Record<string, Status>
    }
    const api: Api = {
      jobs: {},
      presets: [{ id: 'default', title: '默认', isDefault: true }],
      calls: [],
      statuses: {},
    }
    ;(window as unknown as { __wbPreprocess: Api }).__wbPreprocess = api

    const deliver = (client: object, status: Status): void => {
      api.statuses[status.materialId] = status
      const listeners = (client as unknown as { __listeners?: Set<(message: unknown) => void> }).__listeners
      if (listeners === undefined) return
      for (const listener of listeners) listener({ type: 'preprocess/progress', status })
    }

    ;(globalThis as { __wbGateway?: (client: { subscribe: Function; request: Function; state: string; onState: Function }) => void }).__wbGateway =
      client => {
        const listeners = new Set<(message: unknown) => void>()
        ;(client as unknown as { __listeners: typeof listeners }).__listeners = listeners
        const original = client.subscribe.bind(client)
        client.subscribe = (listener: (message: unknown) => void) => {
          listeners.add(listener)
          const stop = original(listener)
          return () => {
            listeners.delete(listener)
            stop()
          }
        }
        const originalRequest = client.request.bind(client)
        client.request = async (method: string, params: Record<string, unknown>) => {
          if (!method.startsWith('preprocess/')) return originalRequest(method, params)
          api.calls.push({ method, params })
          if (method === 'preprocess/presets') return { presets: api.presets }
          if (method === 'preprocess/queue/status') {
            return {
              workspaceId: '',
              workspaceEpoch: 1,
              backendInstanceId: 'mock-instance',
              queue: {
                version: 1,
                workspaceId: '',
                revision: 0,
                mode: 'running',
                batches: [],
                items: [],
              },
            }
          }
          if (method === 'preprocess/batch/create' || method === 'preprocess/queue/control') {
            return originalRequest(method, params)
          }
          if (method === 'preprocess/status') {
            const id = params['materialId']
            for (const [jobId, job] of Object.entries(api.jobs)) {
              if (api.statuses[jobId] === undefined && job.frames[0] !== undefined) api.statuses[jobId] = job.frames[0]
            }
            const items = id === undefined ? Object.values(api.statuses) : api.statuses[String(id)] === undefined ? [] : [api.statuses[String(id)]!]
            return { items }
          }
          const id = String(params['materialId'] ?? '')
          if (method === 'preprocess/cancel') {
            const job = api.jobs[id]
            if (job?.timer !== undefined) window.clearInterval(job.timer)
            const status: Status = { ...(api.statuses[id] ?? { materialId: id, stages: [], retryable: true, aiAvailable: true }), phase: 'cancelled' }
            deliver(client, status)
            return { status }
          }
          const job = api.jobs[id]
          const frames = job?.frames ?? []
          const first = frames[0] ?? ({ materialId: id, phase: 'running', stages: [], retryable: false, aiAvailable: true } as Status)
          const status = { ...first, materialId: id } as Status
          if (params['mode'] === 'retry-failed') status.phase = 'running'
          if (params['mode'] === 'restart') {
            status.phase = 'running'
            status.runId = 'run-restart'
            status.runStartedAt = '2026-10-28T00:02:00.000Z'
            status.startedAt = '2026-10-28T00:02:00.000Z'
          }
          deliver(client, status)
          if (params['mode'] === 'restart') {
            window.setTimeout(() => {
              deliver(client, {
                ...status,
                phase: 'done',
                stage: 'index',
                finishedAt: '2026-10-28T00:03:00.000Z',
              })
            }, job?.stepMs ?? 150)
          } else if (job !== undefined) {
            job.cursor = 0
            if (job.timer !== undefined) window.clearInterval(job.timer)
            job.timer = window.setInterval(() => {
              job.cursor += 1
              const frame = frames[Math.min(job.cursor, frames.length - 1)]
              if (frame !== undefined) deliver(client, { ...frame, materialId: id })
              if (job.cursor >= frames.length - 1 && job.timer !== undefined) window.clearInterval(job.timer)
            }, job.stepMs)
          }
          return { status }
        }
      }
  })
}

export async function scriptJob(page: Page, materialId: string, frames: Array<Record<string, unknown>>, stepMs = 150): Promise<void> {
  await page.evaluate(
    ({ materialId, frames, stepMs }) => {
      const api = (window as unknown as { __wbPreprocess: { jobs: Record<string, unknown>; statuses: Record<string, unknown> } }).__wbPreprocess
      api.jobs[materialId] = { frames, stepMs, cursor: 0 }
      api.statuses[materialId] = frames[0]
    },
    { materialId, frames, stepMs },
  )
}
