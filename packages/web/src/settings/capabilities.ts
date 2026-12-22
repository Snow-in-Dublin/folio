import { parseWorkbenchCapabilities } from '@folio/protocol'
import type { BackendState } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import type { MessageKey } from '../i18n/index.ts'

export interface CapabilityRow {
  id: string
  label: string
  supported: boolean
}

/**
 * What the backend can do, as the settings page lists it. Derived from `features`;
 * empty while the backend is not running.
 */
export function capabilityRows(backend: BackendState | null): CapabilityRow[] {
  const f = backend?.features
  if (f === undefined || !f.aiAvailable) return []
  const row = (id: string, key: MessageKey, supported: boolean): CapabilityRow => ({ id, label: t(key), supported })
  return [
    row('chat', 'cap.chat', f.chat),
    row('presets', 'cap.presets', f.backendPresets),
    row('completion', 'cap.completion', f.tabCompletion),
    row('tasks', 'cap.tasks', f.aiPreprocess),
    row('contextPack', 'cap.contextPack', f.contextPack),
    row('transcribe', 'cap.transcribe', f.transcription === 'backend'),
    row('ocr', 'cap.ocr', f.ocr),
    row('image', 'cap.image', f.regionScreenshot),
    row('models', 'cap.models', f.models),
    row('toolPolicy', 'cap.toolPolicy', f.perToolApproval),
    row('history', 'cap.history', f.sessionHistory),
    row('mcp', 'cap.mcp', f.mcpTools),
  ]
}

/** Notes from the protocol layer are English sentences; known ones are shown in Chinese. */
const NOTE_KEYS: Record<string, MessageKey> = {
  'AI backend crashed': 'note.crashed',
  'AI backend is starting': 'note.starting',
  'AI backend is not running': 'note.stopped',
  'Backend does not advertise the workbench extension: chat only': 'note.noExtension',
  'Backend has no completion: Tab completion is off': 'note.noCompletion',
  'Backend has no tasks: preprocessing runs only the non-AI steps; notes are generated in chat': 'note.noTasks',
  'Backend has no transcription: only existing subtitles are used': 'note.noTranscribe',
  'Backend has no OCR: scanned pages are marked unrecognized': 'note.noOcr',
  'Backend has no presets: only workspace presets are used': 'note.noPresets',
  'Backend does not support per-tool approval: approval follows the backend': 'note.noToolPolicy',
  'Backend takes no image input: region screenshots are off': 'note.noImage',
}

export function translateNote(note: string): string {
  const key = NOTE_KEYS[note]
  return key === undefined ? note : t(key)
}

/** The one-line summary next to the status dot, showing actual two-segment protocol versions when bridged. */
export function statusSummary(backend: BackendState | null): string {
  if (backend === null) return t('settings.state.unknown')
  switch (backend.status) {
    case 'running': {
      const info = backend.agentInfo
      const ext = parseWorkbenchCapabilities(backend.capabilities)?.version
      const wire = backend.protocolVersion
      const protocolLabel =
        wire === undefined
          ? undefined
          : backend.downstreamVersion !== undefined
            ? `ACP v${wire} → ${backend.downstreamAgentInfo?.name ?? 'agy'} v${backend.downstreamVersion}`
            : `ACP v${wire}`
      const parts = [
        t('settings.state.running'),
        backend.driverId === undefined ? undefined : t('set2.cap.driver', { driver: backend.driverId }),
        info === undefined ? undefined : `${info.title ?? info.name} ${info.version}`,
        protocolLabel,
        ext === undefined ? t('settings.state.noExtension') : t('settings.state.extension', { version: ext }),
      ]
      return parts.filter((part): part is string => part !== undefined).join(' · ')
    }
    case 'starting':
      return t('settings.state.starting')
    case 'crashed':
      return backend.error === undefined
        ? t('settings.state.crashed')
        : t('set2.cap.stateWithError', { state: t('settings.state.crashed'), error: backend.error })
    case 'stopped':
      return backend.error === undefined
        ? t('settings.state.stopped')
        : t('set2.cap.stateWithError', { state: t('settings.state.stopped'), error: backend.error })
    case 'untrusted':
      return t('workspace.untrustedNotice')
  }
}
