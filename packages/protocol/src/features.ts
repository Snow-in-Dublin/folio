import { parseWorkbenchCapabilities, knownTaskKinds } from './capabilities.ts'
import type { AgentCapabilitiesLike, WorkbenchCapabilities } from './capabilities.ts'
import { FOLIO_PROTOCOL_VERSION } from './constants.ts'
import type { TaskKind } from './common.ts'

/** How the backend is doing, as far as feature gating is concerned. `untrusted`: the open folder is not trusted, so the process is not started. */
export type BackendStatus = 'running' | 'starting' | 'stopped' | 'crashed' | 'untrusted'

/**
 * What the UI may offer, derived from the backend's advertised capabilities.
 */
/** Raw ACP capabilities advertised directly by the connected agent (independent from Folio policy). */
export interface AcpRawCapabilities {
  readonly loadSession: boolean
  readonly listSessions: boolean
  readonly resumeSession: boolean
  readonly deleteSession: boolean
  readonly systemPromptAppend: boolean
  readonly imagePrompt: boolean
  readonly audioPrompt: boolean
  readonly embeddedContext: boolean
  readonly httpMcp: boolean
}

export interface EnabledFeatures {
  /** Backend is connected and initialized. When false, every AI feature below is off. */
  aiAvailable: boolean
  /** Plain ACP chat (any ACP agent provides it). */
  chat: boolean
  /** The backend speaks `_folio/*` v0. When false, all other workbench flags are off. */
  workbenchExtension: boolean
  /** `complete` missing: Tab completion off. */
  tabCompletion: boolean
  /** `_folio/task` kinds available. */
  taskKinds: readonly TaskKind[]
  /** `tasks` missing: preprocessing runs only the non-AI steps (frames, subtitles, text layers, rendering). */
  aiPreprocess: boolean
  /** Context packs for completion need the `context-pack` task. */
  contextPack: boolean
  /** `note` task missing: notes are generated in the chat instead. */
  noteGeneration: 'task' | 'chat'
  /** `transcribe` missing: use existing subtitles only; videos without subtitles are marked "missing transcript". */
  transcription: 'backend' | 'subtitles-only'
  /** `ocr` missing: scanned pages are marked "unrecognized". */
  ocr: boolean
  /** `promptCapabilities.image` missing: region screenshots are disabled. */
  regionScreenshot: boolean
  /** `presets` missing: only workspace presets are used. */
  backendPresets: boolean
  /** Model list (`models`). */
  models: boolean
  /** Role assignment (`roles`, and `models`). */
  roles: boolean
  /** Provider config editing / discover / test (independent from model listing). */
  modelConfig?: boolean
  /** Built-in account login/logout management (independent from CLI-managed auth). */
  accountManagement?: boolean
  /** `toolPolicy` missing: the settings page warns that approval follows the backend's own behavior. */
  perToolApproval: boolean
  /** Session history (`loadSession` and/or `sessionCapabilities.list`). */
  sessionHistory: boolean
  /** Workbench MCP tools can be passed in `session/new` (`mcpCapabilities.http`). */
  mcpTools: boolean
  /** Why something is off, for the status bar and settings page. */
  notes: readonly string[]
  /** Raw ACP capabilities advertised by the wire peer. */
  acpRaw?: AcpRawCapabilities
  /** Machine-readable reasons keyed by feature name when Folio disables a feature. */
  disabledReasons?: Readonly<Record<string, string>>
}

const NO_AI: EnabledFeatures = Object.freeze({
  aiAvailable: false,
  chat: false,
  workbenchExtension: false,
  tabCompletion: false,
  taskKinds: Object.freeze([]) as readonly TaskKind[],
  aiPreprocess: false,
  contextPack: false,
  noteGeneration: 'chat',
  transcription: 'subtitles-only',
  ocr: false,
  regionScreenshot: false,
  backendPresets: false,
  models: false,
  roles: false,
  perToolApproval: false,
  sessionHistory: false,
  mcpTools: false,
  notes: Object.freeze([]) as readonly string[],
})

/**
 * Capabilities to enabled features. Pass `undefined`/`null` as `agentCapabilities`
 * when the backend is not (yet) initialized, and the backend `status` when known.
 */
export function enabledFeatures(
  agentCapabilities: AgentCapabilitiesLike | null | undefined,
  status: BackendStatus = agentCapabilities == null ? 'stopped' : 'running',
): EnabledFeatures {
  if (agentCapabilities == null || status !== 'running') {
    const why =
      status === 'crashed'
        ? 'AI backend crashed'
        : status === 'starting'
          ? 'AI backend is starting'
          : status === 'untrusted'
            ? 'AI backend is off because this folder is not trusted'
            : 'AI backend is not running'
    return { ...NO_AI, notes: [why] }
  }

  const caps = agentCapabilities
  const wb: WorkbenchCapabilities | undefined = parseWorkbenchCapabilities(caps)
  const notes: string[] = []
  const compatible = wb !== undefined && wb.version === FOLIO_PROTOCOL_VERSION
  if (wb === undefined) notes.push('Backend does not advertise the Folio extension: chat only')
  else if (!compatible) {
    notes.push(`Backend Folio extension ${wb.version} is not supported (expected ${FOLIO_PROTOCOL_VERSION}): chat only`)
  }
  const ext = compatible ? wb : undefined

  const taskKinds = knownTaskKinds(ext?.tasks)
  const has = (k: TaskKind): boolean => taskKinds.includes(k)
  const tabCompletion = ext?.complete === true
  if (ext !== undefined && !tabCompletion) notes.push('Backend has no completion: Tab completion is off')
  if (ext !== undefined && taskKinds.length === 0) {
    notes.push('Backend has no tasks: preprocessing runs only the non-AI steps; notes are generated in chat')
  }
  if (ext !== undefined && ext.transcribe !== true) {
    notes.push('Backend has no transcription: only existing subtitles are used')
  }
  if (ext !== undefined && ext.ocr !== true) notes.push('Backend has no OCR: scanned pages are marked unrecognized')
  if (ext !== undefined && ext.presets !== true) notes.push('Backend has no presets: only workspace presets are used')
  if (ext !== undefined && ext.toolPolicy !== true) {
    notes.push('Backend does not support per-tool approval: approval follows the backend')
  }
  if (caps.promptCapabilities?.image !== true) notes.push('Backend takes no image input: region screenshots are off')

  const meta = caps._meta as Record<string, unknown> | null | undefined
  const acpRaw: AcpRawCapabilities = {
    loadSession: caps.loadSession === true,
    listSessions: caps.sessionCapabilities?.['list'] !== undefined,
    resumeSession: caps.sessionCapabilities?.['resume'] !== undefined,
    deleteSession: caps.sessionCapabilities?.['delete'] !== undefined,
    systemPromptAppend: meta?.['systemPromptAppend'] === true,
    imagePrompt: caps.promptCapabilities?.image === true,
    audioPrompt: caps.promptCapabilities?.audio === true,
    embeddedContext: caps.promptCapabilities?.embeddedContext === true,
    httpMcp: caps.mcpCapabilities?.http === true,
  }
  const disabledReasons: Record<string, string> = {}
  if (ext?.transcribe !== true) disabledReasons['transcription'] = 'Current driver does not provide timestamped speech transcription (ASR)'
  if (ext?.ocr !== true) disabledReasons['ocr'] = 'Current driver does not provide full-page optical character recognition (OCR)'
  if (caps.promptCapabilities?.image !== true) disabledReasons['regionScreenshot'] = 'Current driver does not advertise image input support'

  return {
    aiAvailable: true,
    chat: true,
    workbenchExtension: ext !== undefined,
    tabCompletion,
    taskKinds,
    aiPreprocess: has('chunk-understanding') || has('summarize'),
    contextPack: has('context-pack'),
    noteGeneration: has('note') ? 'task' : 'chat',
    transcription: ext?.transcribe === true ? 'backend' : 'subtitles-only',
    ocr: ext?.ocr === true,
    regionScreenshot: caps.promptCapabilities?.image === true,
    backendPresets: ext?.presets === true,
    models: ext?.models === true,
    roles: ext?.models === true && ext?.roles === true,
    perToolApproval: ext?.toolPolicy === true,
    sessionHistory: acpRaw.loadSession || acpRaw.listSessions || acpRaw.resumeSession,
    mcpTools: acpRaw.httpMcp,
    notes,
    acpRaw,
    disabledReasons,
  }
}

/** Independent integration gate for Tab ghost-text completion. */
export interface M3CompletionGate {
  readonly ready: boolean
  readonly contextPackEnhanced: boolean
  readonly reason?: string
}

export function evaluateM3CompletionGate(
  features: EnabledFeatures | null | undefined,
  options: { learningPortReady?: boolean; singleTurnNoToolsVerified?: boolean } = {},
): M3CompletionGate {
  if (features == null || !features.aiAvailable) {
    return { ready: false, contextPackEnhanced: false, reason: 'AI backend is not ready; Tab completion stays off' }
  }
  if (options.learningPortReady === true) {
    if (options.singleTurnNoToolsVerified !== true) {
      return {
        ready: false,
        contextPackEnhanced: features.contextPack,
        reason: 'Current driver has not verified single-turn tool-free isolation; Tab completion stays off',
      }
    }
    return { ready: true, contextPackEnhanced: features.contextPack }
  }
  if (!features.workbenchExtension) {
    return { ready: false, contextPackEnhanced: false, reason: 'Backend does not advertise the _folio extension; Tab completion is unavailable' }
  }
  if (!features.tabCompletion) {
    return { ready: false, contextPackEnhanced: false, reason: 'Backend does not support completion; Tab completion stays off' }
  }
  return { ready: true, contextPackEnhanced: features.contextPack }
}

/** Independent integration gate for the book reading pipeline (`pdf.js` / EPUB + page anchors). */
export interface M5BookPipelineInput {
  readonly pdfEngineReady: boolean
  readonly epubEngineReady: boolean
  readonly pageAnchorsReady: boolean
  readonly ocrAvailable?: boolean
}

export interface M5BookPipelineGate {
  readonly ready: boolean
  readonly pdfReady: boolean
  readonly epubReady: boolean
  readonly pageAnchorsReady: boolean
  readonly ocrReady: boolean
  readonly missing: readonly string[]
}

export function evaluateM5BookPipelineGate(input: M5BookPipelineInput): M5BookPipelineGate {
  const missing: string[] = []
  if (!input.pdfEngineReady) missing.push('pdf.js 阅读引擎未挂载')
  if (!input.epubEngineReady) missing.push('foliate-js 阅读引擎未挂载')
  if (!input.pageAnchorsReady) missing.push('书页锚点解析与定位链路未就绪')
  const pdfReady = input.pdfEngineReady && input.pageAnchorsReady
  const epubReady = input.epubEngineReady && input.pageAnchorsReady
  return {
    ready: pdfReady && epubReady,
    pdfReady,
    epubReady,
    pageAnchorsReady: input.pageAnchorsReady,
    ocrReady: input.ocrAvailable === true,
    missing,
  }
}
