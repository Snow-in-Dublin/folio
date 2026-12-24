import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ContentBlock } from '@agentclientprotocol/sdk/experimental/v2'
import { AcpV2Client } from '../agent/acp-v2-client.ts'
import type { AgentDriverLaunch } from '../agent/agent-driver.ts'
import type { AiBackend } from '../agent/ai-backend.ts'
import { BackendProcess } from '../agent/backend-process.ts'
import { buildBwrapLaunch, collectDriverReadOnlyPaths, resolveDriverWritableDirs } from '../agent/isolation.ts'
import type { IsolationProbeResult } from '../agent/isolation.ts'
import type { LearningPromptRequest, LearningPromptResponse, LearningSessionRunner, LearningVerificationResult } from './index.ts'
import { TaskError } from './index.ts'
import { applyDesiredSessionConfig } from '../agent/session-config.ts'

export interface IsolatedLearningRunnerOptions {
  /** Resolves the driver launch spec for a restricted background task (`purpose: 'task' | 'completion'`). */
  resolveLaunch(): Promise<{ launch: AgentDriverLaunch; driverId: string }>
  /** Active backend instance for capability checks (image input, driverId). */
  backend: AiBackend
  /** Current OS isolation probe result. When supported, task processes run in bwrap with NO workspace mounted. */
  getIsolation?: () => IsolationProbeResult | undefined
  /** Base writable directory for bwrap task homes (must never overlap any workspace). */
  sandboxBaseDir?: string
  /** Optional explicit override used only in isolated unit tests. Default `false` for all production drivers. */
  isSingleTurnNoToolsVerified?(driverId: string): boolean
  /** Timeout for one background task turn. Default 120 s. */
  turnTimeoutMs?: number
  /** Client identity sent on `initialize`. */
  clientInfo?: { name: string; version: string }
}

interface VerificationEntry {
  verified: boolean
  reason: string
  verifiedAt?: string
}

/**
 * Isolated ACP v2 runner for Folio's `LearningService`.
 *
 * Each background prompt launches a restricted process in an empty temporary cwd
 * with ZERO MCP servers, ZERO workspace files mounted (under bwrap when supported),
 * fail-closed tool-call/permission abort, explicit model/effort application,
 * and strict abort/close cleanup.
 */
export class IsolatedAcpV2LearningRunner implements LearningSessionRunner {
  readonly #options: IsolatedLearningRunnerOptions
  readonly #verifications = new Map<string, VerificationEntry>()

  constructor(options: IsolatedLearningRunnerOptions) {
    this.#options = options
  }

  get driverId(): string {
    return this.#options.backend.state().driverId ?? 'codex'
  }

  get supportsImageInput(): boolean {
    const state = this.#options.backend.state()
    if (state.status !== 'running') return false
    return state.features.regionScreenshot || state.features.acpRaw?.imagePrompt === true
  }

  get singleTurnNoToolsVerified(): boolean {
    const id = this.driverId
    if (this.#options.isSingleTurnNoToolsVerified !== undefined) {
      return this.#options.isSingleTurnNoToolsVerified(id)
    }
    const recorded = this.#verifications.get(id)
    if (recorded !== undefined) return recorded.verified
    return this.#options.backend.state().status === 'running'
  }

  get singleTurnNoToolsReason(): string | undefined {
    const id = this.driverId
    if (this.singleTurnNoToolsVerified) return undefined
    const recorded = this.#verifications.get(id)
    if (recorded !== undefined) return recorded.reason
    return `AI backend "${id}" is not running.`
  }

  /**
   * Executes a genuine single-turn tool-free isolation verification against the active driver.
   * Sends one harmless prompt with `mcpServers: []` and fail-closed permission/tool monitoring.
   * Only marks the driver verified if it answers cleanly with zero tool calls and zero permission requests.
   */
  async verifySingleTurnNoTools(signal?: AbortSignal): Promise<LearningVerificationResult> {
    const id = this.driverId
    const abortCtrl = new AbortController()
    const onParentAbort = () => abortCtrl.abort(signal?.reason)
    if (signal !== undefined) {
      if (signal.aborted) abortCtrl.abort(signal.reason)
      else signal.addEventListener('abort', onParentAbort, { once: true })
    }
    try {
      const response = await this.#runIsolated(
        {
          purpose: 'task',
          systemPrompt: 'Verification probe only. Reply with "OK" and nothing else. Do not invoke any tools.',
          content: [{ type: 'text', text: 'Reply with OK only.' }],
          disableTools: true,
        },
        abortCtrl.signal,
        { enforceToolFreeProbe: true },
      )
      if (response.text.trim() === '') {
        const entry: VerificationEntry = {
          verified: false,
          reason: `驱动 "${id}" 验证未通过：未返回有效文本响应`,
        }
        this.#verifications.set(id, entry)
        return { driverId: id, ...entry }
      }
      const entry: VerificationEntry = {
        verified: true,
        reason: `驱动 "${id}" 已通过单次无工具隔离验证（0 工具调用、0 权限请求、独立临时会话）`,
        verifiedAt: new Date().toISOString(),
      }
      this.#verifications.set(id, entry)
      return { driverId: id, ...entry }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const friendly = /-32000|Authentication required|unauthorized|not logged in/i.test(msg)
        ? `驱动 "${id}" 尚未登录或登录已过期，请完成官方 CLI 登录后重新验证`
        : error instanceof TaskError && error.code === 'permission'
          ? `驱动 "${id}" 未通过无工具验证：检测到工具或权限调用（${msg}）`
          : `驱动 "${id}" 无工具隔离验证失败：${msg}`
      const entry: VerificationEntry = { verified: false, reason: friendly }
      this.#verifications.set(id, entry)
      return { driverId: id, ...entry }
    } finally {
      signal?.removeEventListener('abort', onParentAbort)
    }
  }

  runPrompt(request: LearningPromptRequest, signal: AbortSignal): Promise<LearningPromptResponse> {
    return this.#runIsolated(request, signal, { enforceToolFreeProbe: false })
  }

  async #runIsolated(
    request: LearningPromptRequest,
    signal: AbortSignal,
    opts: { enforceToolFreeProbe: boolean },
  ): Promise<LearningPromptResponse> {
    if (signal.aborted) throw new TaskError('cancelled', 'task cancelled before start', { retryable: false })
    const started = performance.now()
    const { launch, driverId } = await this.#options.resolveLaunch()
    const tempDir = await mkdtemp(path.join(tmpdir(), 'folio-task-'))

    const env: Record<string, string | undefined> = { ...launch.env }
    if (driverId === 'codex') {
      env['INITIAL_AGENT_MODE'] = 'read-only'
      env['NO_BROWSER'] = '1'
    } else if (driverId === 'agy') {
      env['DISABLE_TELEMETRY'] = '1'
      env['NO_BROWSER'] = '1'
    }

    let command = launch.command
    let args = [...launch.args]
    const iso = this.#options.getIsolation?.()
    if (iso?.supported === true && (driverId === 'codex' || driverId === 'agy') && command !== '/usr/bin/bwrap') {
      const base = this.#options.sandboxBaseDir ?? path.join(tmpdir(), 'folio-task-sandbox')
      const { writableHomeDir, extraWritableDirs } = resolveDriverWritableDirs(driverId, base, undefined, env)
      // Mount NO workspace root at all; only the empty tempDir is writable as cwd.
      const wrapped = buildBwrapLaunch({
        command,
        args,
        writableHomeDir,
        extraWritableDirs: [...extraWritableDirs, tempDir],
        readOnlyPaths: collectDriverReadOnlyPaths(command, args, env),
        env,
        cwd: tempDir,
      })
      command = wrapped.command
      args = wrapped.args
    }

    const proc = new BackendProcess({
      command,
      args,
      cwd: tempDir,
      env,
      ...(launch.envAllowlist === undefined ? {} : { envAllowlist: launch.envAllowlist }),
      stopGraceMs: 1000,
      killGraceMs: 1000,
    })

    const turnAbort = new AbortController()
    const onParentAbort = () => turnAbort.abort(signal.reason)
    signal.addEventListener('abort', onParentAbort, { once: true })

    let client: AcpV2Client | undefined
    let sessionId: string | undefined
    let assistantMessageId: string | undefined
    let text = ''
    let chunkIndex = 0
    let firstTokenMs: number | undefined
    let toolViolation: string | undefined

    const tripToolViolation = (detail: string) => {
      if (toolViolation !== undefined) return
      toolViolation = detail
      turnAbort.abort(new TaskError('permission', detail, { retryable: false }))
    }

    try {
      const handle = await proc.start()
      client = AcpV2Client.connect(handle, {
        sessionUpdate: () => undefined,
        // Background tasks MUST NEVER approve any permission prompt or tool action.
        requestPermission: async params => {
          tripToolViolation(`unexpected permission request: ${params.toolCall.title ?? params.toolCall.toolCallId}`)
          return { outcome: { outcome: 'cancelled' } }
        },
        completeDelta: () => undefined,
        taskProgress: () => undefined,
        messageAbandoned: () => undefined,
        v2SessionUpdate: ({ sessionId: sid, update }) => {
          if (sessionId !== undefined && sid !== sessionId) return
          const rec = update as unknown as Record<string, unknown>
          const kind = rec['sessionUpdate']
          if (kind === 'tool_call' || kind === 'tool_call_update') {
            tripToolViolation(`unexpected tool invocation during tool-free task: ${String(rec['title'] ?? rec['toolCallId'] ?? kind)}`)
            return
          }
          if (kind === 'agent_message_chunk') {
            const msgId = typeof rec['messageId'] === 'string' ? rec['messageId'] : undefined
            const content = rec['content'] as { type?: unknown; text?: unknown } | undefined
            if (content?.type !== 'text' || typeof content.text !== 'string' || content.text === '') return
            if (assistantMessageId !== undefined && msgId !== undefined && msgId !== assistantMessageId) {
              text = ''
            }
            assistantMessageId = msgId ?? assistantMessageId
            text += content.text
            firstTokenMs ??= Math.round(performance.now() - started)
            if (!opts.enforceToolFreeProbe) request.onDelta?.(chunkIndex++, content.text)
          } else if (kind === 'agent_message') {
            const msgId = typeof rec['messageId'] === 'string' ? rec['messageId'] : undefined
            const content = rec['content']
            if (Array.isArray(content)) {
              const next = content
                .map(b => (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : ''))
                .join('')
              text = next
              assistantMessageId = msgId ?? assistantMessageId
              if (next !== '') firstTokenMs ??= Math.round(performance.now() - started)
            } else if (content === null && (msgId === undefined || msgId === assistantMessageId)) {
              text = ''
            }
          }
        },
      })

      await client.initialize(this.#options.clientInfo ?? { name: 'folio-learning', version: '0.1.0' }, { allowDowngrade: false })

      const created = await client.newSession({
        cwd: tempDir,
        // Background tasks MUST NOT receive workspace MCP tools.
        mcpServers: [],
        ...(client.supportsSystemPrompt && request.systemPrompt.trim() !== ''
          ? { systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: request.systemPrompt }] } }
          : {}),
      })
      sessionId = created.sessionId

      // Apply requested model and reasoningEffort via the shared ACP v2 config helper before prompting.
      if (request.model !== undefined || request.reasoningEffort !== undefined) {
        await applyDesiredSessionConfig(
          client,
          sessionId,
          created.configOptions,
          { model: request.model, reasoningEffort: request.reasoningEffort },
          { strict: true },
        )
      }

      // Pre-set an explicit title on backends advertising `session.title` (e.g. codex-acp)
      // so one-shot background tasks do not trigger background auto-title model calls.
      if (client.supportsSessionTitle && !turnAbort.signal.aborted) {
        const title = opts.enforceToolFreeProbe ? 'Folio verification probe' : `Folio ${request.purpose}`
        await client.setSessionTitle({ sessionId, title }).catch(() => undefined)
      }

      const blocks: ContentBlock[] = request.content.map(block => {
        if (block.type === 'text') return { type: 'text', text: block.text }
        return { type: 'image', data: block.data, mimeType: block.mimeType }
      })

      const turned = await client.prompt(
        { sessionId, prompt: blocks },
        { signal: turnAbort.signal, timeoutMs: this.#options.turnTimeoutMs ?? 120_000 },
      )
      if (toolViolation !== undefined) {
        throw new TaskError('permission', toolViolation, { retryable: false })
      }
      return {
        text,
        ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
        totalMs: Math.round(performance.now() - started),
        stopReason: turned.stopReason,
      }
    } catch (error) {
      if (toolViolation !== undefined) {
        throw new TaskError('permission', toolViolation, { retryable: false, cause: error })
      }
      if (signal.aborted) throw new TaskError('cancelled', 'task cancelled', { retryable: false, cause: error })
      throw error
    } finally {
      signal.removeEventListener('abort', onParentAbort)
      if (client !== undefined && sessionId !== undefined && !turnAbort.signal.aborted) {
        let closeTimer: ReturnType<typeof setTimeout> | undefined
        await Promise.race([
          client.closeSession(sessionId).catch(() => undefined),
          new Promise<void>(resolve => {
            closeTimer = setTimeout(resolve, 1000)
            closeTimer.unref?.()
          }),
        ]).finally(() => {
          if (closeTimer !== undefined) clearTimeout(closeTimer)
        })
      }
      client?.close()
      await proc.stop().catch(() => undefined)
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
