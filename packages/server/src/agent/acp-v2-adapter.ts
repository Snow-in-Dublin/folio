import type { ContentBlock, McpServer, PromptRequest, SetSessionConfigOptionRequest } from '@agentclientprotocol/sdk/experimental/v2'
import { DEFAULT_TOOL_POLICY, buildSessionMeta, resolveToolAction } from '@folio/protocol'
import { DEFAULT_CHAT_PRESET_ID, WORKSPACE_PRESET_KINDS, loadPresetEntries, resolveBuiltinPreset, toPresetOverrides, type PresetFile } from '@folio/shared'
import type { AiBackend } from './ai-backend.ts'
import type { AgentSessionPort, PromptAcceptedHook } from './session-port.ts'
import { UnsupportedError } from '../app/errors.ts'
import type { GatewayParams, GatewayResult } from '../gateway.ts'
import type { McpBridgeService } from '../mcp/mcp-bridge-service.ts'
import { applyDesiredSessionConfig, findSelectByCategory } from './session-config.ts'
import type { SettingsStore } from '../settings/settings-store.ts'
import type { WorkspaceCoordinator } from '../host/workspace-coordinator.ts'
import { normalizeV2ConfigOptions } from './acp-v2-client.ts'
import { resolveRoleModel } from '../settings/roles.ts'

const MAX_INITIAL_TITLE_CHARS = 80

function deriveInitialSessionTitle(prompt: readonly unknown[]): string {
  let hasImage = false
  for (const block of prompt) {
    if (typeof block !== 'object' || block === null) continue
    const rec = block as { type?: unknown; text?: unknown }
    if (rec.type === 'image') {
      hasImage = true
      continue
    }
    if (rec.type !== 'text' || typeof rec.text !== 'string') continue
    const collapsed = rec.text.replace(/\s+/g, ' ').trim()
    if (collapsed !== '') {
      const chars = Array.from(collapsed)
      return chars.length <= MAX_INITIAL_TITLE_CHARS ? collapsed : chars.slice(0, MAX_INITIAL_TITLE_CHARS).join('')
    }
  }
  return hasImage ? 'Image conversation' : 'Folio session'
}

/**
 * ACP v2 implementation of `AgentSessionPort`.
 * Uses `session/resume` (with `replayFrom` boundary), `systemPrompt.append` (when advertised),
 * `idempotencyKey`, immediate `prompt/accepted` callback, and `state_update` idle completion.
 */
export class AcpV2SessionAdapter implements AgentSessionPort {
  readonly #backend: AiBackend
  readonly #scope: WorkspaceCoordinator
  readonly #bridge: McpBridgeService
  readonly #settings?: SettingsStore
  readonly #log: (message: string) => void
  readonly #onConfigOptions?: (driverId: string, configOptions: readonly unknown[]) => void
  readonly #getExtraPresetFiles?: () => Promise<PresetFile[]>
  readonly #getPluginMcpTools?: () => readonly { fullName: string; riskLevel?: 'read' | 'write' }[]
  readonly #getPluginWidgetTemplates?: () => readonly { id: string; title: string; hint: string }[]
  /** Sessions currently open in this backend generation, so switching back avoids redundant `session/resume` reloads. */
  readonly #live = new Map<
    string,
    {
      generation: number
      workspaceKey: string
      configOptions: GatewayResult<'session/new'>['configOptions']
      needsTitle: boolean
    }
  >()

  constructor(
    backend: AiBackend,
    scope: WorkspaceCoordinator,
    bridge: McpBridgeService,
    log: (message: string) => void,
    settings?: SettingsStore,
    onConfigOptions?: (driverId: string, configOptions: readonly unknown[]) => void,
    getExtraPresetFiles?: () => Promise<PresetFile[]>,
    getPluginMcpTools?: () => readonly { fullName: string; riskLevel?: 'read' | 'write' }[],
    getPluginWidgetTemplates?: () => readonly { id: string; title: string; hint: string }[],
  ) {
    this.#backend = backend
    this.#scope = scope
    this.#bridge = bridge
    this.#log = log
    this.#settings = settings
    this.#onConfigOptions = onConfigOptions
    this.#getExtraPresetFiles = getExtraPresetFiles
    this.#getPluginMcpTools = getPluginMcpTools
    this.#getPluginWidgetTemplates = getPluginWidgetTemplates
  }

  async #prepare(params: GatewayParams<'session/new'>, resuming = false) {
    const stamp = this.#scope.stamp
    const client = this.#backend.clientV2()
    const state = this.#backend.state()
    if (resuming && state.capabilities?.loadSession !== true) {
      throw new UnsupportedError('the AI backend cannot resume sessions')
    }
    const meta = await this.#sessionMeta(params)
    const systemPrompt = await this.#systemPrompt(params.preset)
    this.#scope.assertStamp(stamp)
    const driverId = state.driverId ?? 'codex'
    const settingsView = await this.#settings?.view()
    const effectivePolicy = settingsView?.effective.toolPolicy ?? {}
    const bridge = this.#bridge.prepare(state.capabilities?.mcpCapabilities?.http === true, {
      workspaceStamp: stamp,
      driverId,
      generation: this.#backend.generation,
      allowedTools: this.#allowedTools(effectivePolicy, params.toolPolicy),
    })
    const request = {
      cwd: this.#scope.workspace.root,
      mcpServers: bridge.servers as unknown as McpServer[],
      ...(client.supportsSystemPrompt && systemPrompt !== undefined
        ? { systemPrompt: { mode: 'append' as const, content: [{ type: 'text' as const, text: systemPrompt }] } }
        : {}),
      ...(meta === undefined ? {} : { _meta: meta }),
    }
    return { client, stamp, bridge, request, driverId, settingsView }
  }

  #allowedTools(
    effectivePolicy: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>,
    override?: Readonly<Record<string, 'allow' | 'ask' | 'deny'>>,
  ): readonly string[] {
    const merged = { ...DEFAULT_TOOL_POLICY, ...effectivePolicy, ...override }
    const core = Object.keys(merged).filter(name => name.startsWith('folio_') && resolveToolAction(merged, name) !== 'deny')
    const pluginTools = (this.#getPluginMcpTools?.() ?? [])
      .filter(tool => {
        const action = resolveToolAction(merged, tool.fullName)
        return tool.riskLevel === 'write' ? action === 'allow' : action !== 'deny'
      })
      .map(tool => tool.fullName)
    return [...core, ...pluginTools]
  }

  #workspaceKey(stamp: { workspaceId: string; workspaceEpoch: number; backendInstanceId: string }): string {
    return `${stamp.workspaceId}:${stamp.workspaceEpoch}:${stamp.backendInstanceId}`
  }

  #rememberLive(
    sessionId: string,
    generation: number,
    workspaceKey: string,
    configOptions: GatewayResult<'session/new'>['configOptions'],
    needsTitle: boolean,
  ): void {
    for (const [id, entry] of this.#live) {
      if (entry.generation !== generation) this.#live.delete(id)
    }
    this.#live.set(sessionId, { generation, workspaceKey, configOptions, needsTitle })
  }

  async create(params: GatewayParams<'session/new'>): Promise<GatewayResult<'session/new'>> {
    const { client, stamp, bridge, request, driverId, settingsView } = await this.#prepare(params)
    const generation = this.#backend.generation
    const response = await client.newSession(request)
    this.#scope.assertStamp(stamp)
    bridge.bind(response.sessionId)
    let configOptions = normalizeV2ConfigOptions(response.configOptions)

    // Apply `driverRoles[driverId].agent` (or matching legacy `modelRoles.agent`) BEFORE returning the new session.
    const driverRole = settingsView?.effective.driverRoles?.[driverId]?.agent
    const legacyRole = settingsView?.effective.modelRoles?.agent
    const modelOpt = findSelectByCategory(configOptions, 'model', ['model'])
    const desiredModel = resolveRoleModel({
      driverId,
      role: 'agent',
      settings:
        driverRole !== undefined
          ? settingsView?.effective
          : legacyRole !== undefined && modelOpt?.choices.some(c => c.value === legacyRole)
            ? settingsView?.effective
            : undefined,
    })
    if (desiredModel !== undefined) {
      const applied = await applyDesiredSessionConfig(
        client,
        response.sessionId,
        configOptions,
        { model: desiredModel },
        { strict: false },
      )
      configOptions = normalizeV2ConfigOptions(applied.configOptions)
      if (applied.modelWarning !== undefined) {
        this.#log(`agent role not applied (${desiredModel}): ${applied.modelWarning}`)
        this.#settings?.noteRoleError({
          scope: settingsView?.workspace.driverRoles?.[driverId]?.agent !== undefined ? 'workspace' : 'user',
          message: applied.modelWarning,
        })
      }
    }
    this.#rememberLive(
      response.sessionId,
      generation,
      this.#workspaceKey(stamp),
      configOptions as GatewayResult<'session/new'>['configOptions'],
      true,
    )
    this.#onConfigOptions?.(driverId, configOptions)
    return {
      sessionId: response.sessionId,
      configOptions: configOptions as GatewayResult<'session/new'>['configOptions'],
    }
  }

  async list(): Promise<GatewayResult<'session/list'>> {
    const client = this.#backend.clientV2()
    if (this.#backend.state().capabilities?.sessionCapabilities?.['list'] === undefined) {
      throw new UnsupportedError('the AI backend cannot list sessions')
    }
    const response = await client.listSessions({ cwd: this.#scope.workspace.root })
    return { sessions: response.sessions as unknown as GatewayResult<'session/list'>['sessions'] }
  }

  async load(
    sessionId: string,
    options: { replayFrom?: { type: 'start' } } = {},
  ): Promise<GatewayResult<'session/load'> & { incompleteReplay?: boolean; replayedHistory?: boolean }> {
    const stamp = this.#scope.stamp
    const generation = this.#backend.generation
    const workspaceKey = this.#workspaceKey(stamp)
    const state = this.#backend.state()
    // When switching back to a session that is already live in this backend process (without a
    // full replay), refresh its existing MCP binding in place instead of calling `session/resume`,
    // which would force codex-acp to reload `mcpServers` and fail on unpersisted/busy threads.
    if (options.replayFrom === undefined) {
      const live = this.#live.get(sessionId)
      if (live !== undefined && live.generation === generation && live.workspaceKey === workspaceKey) {
        this.#backend.clientV2()
        const settingsView = await this.#settings?.view()
        this.#scope.assertStamp(stamp)
        if (this.#backend.generation === generation && this.#live.get(sessionId) === live) {
          const effectivePolicy = settingsView?.effective.toolPolicy ?? {}
          const driverId = state.driverId ?? 'codex'
          const refreshed = this.#bridge.refreshSession(sessionId, state.capabilities?.mcpCapabilities?.http === true, {
            workspaceStamp: stamp,
            driverId,
            generation,
            allowedTools: this.#allowedTools(effectivePolicy),
          })
          if (refreshed) {
            return {
              configOptions: live.configOptions,
              incompleteReplay: false,
            }
          }
        }
      }
    }

    const { client, stamp: preparedStamp, bridge, request, driverId } = await this.#prepare({}, true)
    const resumeGeneration = this.#backend.generation
    bridge.bind(sessionId)
    let response
    try {
      response = await client.resumeSession({
        sessionId,
        ...request,
        ...(options.replayFrom === undefined ? {} : { replayFrom: options.replayFrom }),
      })
    } catch (error) {
      bridge.revoke()
      this.#live.delete(sessionId)
      throw error
    }
    this.#scope.assertStamp(preparedStamp)
    const incompleteReplay = !response.receivedSnapshot || response.truncated === true
    if (!response.receivedSnapshot) {
      this.#log(`ACP v2 session/resume (${sessionId}) returned without a post-replay state_update snapshot`)
    }
    if (response.truncated === true) {
      this.#log(`ACP v2 session/resume (${sessionId}) replay ended without replay_complete`)
    }
    const configOptions = normalizeV2ConfigOptions(response.configOptions)
    this.#rememberLive(
      sessionId,
      resumeGeneration,
      this.#workspaceKey(preparedStamp),
      configOptions as GatewayResult<'session/load'>['configOptions'],
      false,
    )
    this.#onConfigOptions?.(driverId, configOptions)
    return {
      configOptions: configOptions as GatewayResult<'session/load'>['configOptions'],
      ...(incompleteReplay ? { incompleteReplay: true } : {}),
      ...(response.hasHistory === true ? { replayedHistory: true } : {}),
    }
  }

  async prompt(
    { sessionId, prompt, submissionId }: GatewayParams<'session/prompt'> & { submissionId?: string },
    hooks: PromptAcceptedHook = {},
  ): Promise<GatewayResult<'session/prompt'>> {
    const client = this.#backend.clientV2()
    this.#bridge.note(sessionId, prompt)
    // Pre-set an explicit title before the first turn on backends advertising `session.title`
    // (notably `@agentclientprotocol/codex-acp`) so the adapter skips its background auto-title
    // generator, which hardcodes a separate model (`gpt-5.6-luna`) regardless of session model.
    const live = this.#live.get(sessionId)
    if (live !== undefined && live.generation === this.#backend.generation && live.needsTitle) {
      live.needsTitle = false
      if (client.supportsSessionTitle) {
        const title = deriveInitialSessionTitle(prompt)
        await client.setSessionTitle({ sessionId, title }).catch(error => {
          this.#log(`session/set_title (${sessionId}) failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      }
    }
    const payload: PromptRequest = {
      sessionId,
      prompt: prompt as unknown as ContentBlock[],
      ...(submissionId !== undefined && submissionId !== '' ? { idempotencyKey: submissionId } : {}),
    }
    const response = await client.prompt(payload, {
      onAccepted: messageId => hooks.onAccepted?.(messageId),
    })
    return { stopReason: response.stopReason as GatewayResult<'session/prompt'>['stopReason'] }
  }

  async configure({ sessionId, configId, value }: GatewayParams<'session/set_config_option'>): Promise<GatewayResult<'session/set_config_option'>> {
    const client = this.#backend.clientV2()
    const payload: SetSessionConfigOptionRequest =
      typeof value === 'boolean'
        ? { sessionId, configId, type: 'boolean', value }
        : { sessionId, configId, type: 'id', value }
    const response = await client.setConfigOption(payload)
    const configOptions = normalizeV2ConfigOptions(response.configOptions)
    const live = this.#live.get(sessionId)
    if (live !== undefined && live.generation === this.#backend.generation) {
      live.configOptions = configOptions as GatewayResult<'session/set_config_option'>['configOptions']
    }
    this.#onConfigOptions?.(this.#backend.state().driverId ?? 'codex', configOptions)
    return {
      configOptions: configOptions as GatewayResult<'session/set_config_option'>['configOptions'],
    }
  }

  async cancel(sessionId: string): Promise<void> {
    await this.#backend.clientV2().cancel(sessionId)
  }

  async close(sessionId: string): Promise<void> {
    this.#live.delete(sessionId)
    await this.#backend.clientV2().closeSession(sessionId)
  }

  async delete(sessionId: string): Promise<void> {
    const client = this.#backend.clientV2()
    if (!client.supportsSessionDelete) {
      throw new UnsupportedError('当前 AI 后端暂不支持删除会话记录')
    }
    await client.deleteSession(sessionId)
    this.#live.delete(sessionId)
  }

  async #systemPrompt(presetId: string | undefined): Promise<string | undefined> {
    const id = presetId ?? DEFAULT_CHAT_PRESET_ID
    const overrides = await this.#presetOverrides()
    const resolved = resolveBuiltinPreset('chat', id, overrides)
    const uiHint = [
      '你可以在适合交互式演示、动态可视化、公式推导实验、随堂测验或参数对比时，输出 fenced 代码块 ` ```folio-widget `（可选属性 `title="标题"`）：',
      '- 代码块内直接写自包含的 HTML + CSS + SVG/Canvas + Vanilla JS（无需构建，不引用外网 CDN）。',
      '- 沙盒已预装离线 KaTeX 与 Folio 主题 CSS 变量（`var(--bg-app)`, `var(--bg-elevated)`, `var(--bg-surface-sunken)`, `var(--border-default)`, `var(--text-primary)`, `var(--text-secondary)`, `var(--accent-default)`, `var(--accent-soft)`, `var(--font-ui)`, `var(--font-mono)`）。',
      '- 数学公式联动：静态公式可写 `<span data-latex="E=mc^2"></span>` 或 `<div data-latex="\\frac{a}{b}" data-display="true"></div>`；动态更新公式调用 `window.folio.renderMath(latex, el, { display: true })`。',
      '- 视频/书籍回跳：调用 `window.folio.jumpTo({ t: 120 })`（秒）或 `window.folio.jumpTo({ page: 12 })`。高度会自动适配，必要时可调用 `window.folio.resize()`。',
      '- 常用模式范例：1) 滑块+Canvas/SVG+`folio.renderMath` 联动公式可视化；2) 带即时判错与解析的交互测验；3) 分 Tab/可筛选对比视图。',
      '- 同样的 ` ```folio-widget ` 代码块也可以直接写入 Markdown 笔记文档中，在笔记阅读与编辑时直接交互运行。',
      '普通解释直接用简洁 Markdown + LaTeX（`$...$` / `$$...$$`）回复；仅当交互展示明显更直观时再使用 `folio-widget`。',
    ].join('\n')
    const extraTemplates = this.#getPluginWidgetTemplates?.() ?? []
    const extraHint =
      extraTemplates.length > 0
        ? `\n已安装插件提供的额外交互模板：\n${extraTemplates.map(t => `- ${t.title} (${t.id})：${t.hint}`).join('\n')}`
        : ''
    const fullUiHint = `${uiHint}${extraHint}`
    if (resolved !== undefined && resolved.systemPrompt !== '') return `${resolved.systemPrompt}\n\n${fullUiHint}`
    return fullUiHint
  }

  async #sessionMeta(params: { preset?: string; toolPolicy?: Record<string, 'allow' | 'ask' | 'deny'> }): Promise<ReturnType<typeof buildSessionMeta> | undefined> {
    const features = this.#backend.state().features
    // External ACP v2 agents MUST NOT receive `_folio/*` extension metadata.
    if (!features.workbenchExtension) return undefined
    const fromSettings = features.perToolApproval ? ((await this.#settings?.view())?.effective.toolPolicy ?? {}) : {}
    return buildSessionMeta({
      toolPolicy: features.perToolApproval ? { ...DEFAULT_TOOL_POLICY, ...fromSettings, ...params.toolPolicy } : undefined,
      preset: params.preset,
      presetOverrides: features.backendPresets ? await this.#presetOverrides() : undefined,
    })
  }

  async #presetOverrides() {
    const pluginFiles = (await this.#getExtraPresetFiles?.()) ?? []
    const workspaceFiles = this.#scope.binding.trusted
      ? await this.#scope.workspace.readPresetFiles(WORKSPACE_PRESET_KINDS)
      : []
    const { entries, errors } = loadPresetEntries([...pluginFiles, ...(workspaceFiles as PresetFile[])])
    for (const e of errors) this.#log(`ignoring preset ${e.kind}/${e.id}: ${e.message}`)
    return toPresetOverrides(entries)
  }
}
