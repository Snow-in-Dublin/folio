import { parseWorkbenchCapabilities } from '@folio/protocol'
import type { BackendState } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'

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
