import { buildReaderContextBlock } from '@folio/protocol'
import type { MentionSpan, ReaderContext } from '@folio/protocol'
import { formatTimestamp } from '@folio/shared'
import { buildMentionNotice } from './mentions.ts'
import { presetSelect, selectOption } from './config.ts'
import type { AppRuntime } from '../app/appRuntime.ts'
import type { ChatAction, ChatState, UserImage, UserSubmissionSnapshot, UserTimeNode } from './reducer.ts'
import type { ChatTimeNode } from '../state/appStore.ts'
import type { ServerMessage } from '../gateway/types.ts'
import { t } from '../i18n/index.ts'
import { describeError } from '../lib/errors.ts'
import { basename } from '../lib/files.ts'
import { saveDirtyNotes } from '../state/saveBeforeAgent.ts'

/** Updates often omit the tool kind, so recheck open notes after any completed call. */
export function finishedWrite(update: { sessionUpdate: string; status?: string | null }): boolean {
  return update.sessionUpdate === 'tool_call_update' && update.status === 'completed'
}

type ReportError = (message: string, tone: 'error') => void

let submissionSeq = 0
function nextSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `sub-${Date.now()}-${++submissionSeq}`
}

/** Each binding owns its callbacks. An old session id can be reused after a restart. */
export function createChatActions(
  { client, docs }: Pick<AppRuntime, 'client' | 'docs'>,
  read: () => ChatState,
  dispatch: (action: ChatAction) => void,
  isCurrent: () => boolean,
  onMessage?: (message: ServerMessage) => void,
) {
  let deferredId: string | undefined
  let replayingSessionId: string | undefined
  function deferRecovery(id: string) { deferredId = id }

  function receive(message: ServerMessage) {
    if (!isCurrent()) return
    onMessage?.(message)
    const { sessionId, resumeId, items } = read()
    if (message.type === 'review/proposal' || message.type === 'review/resolved') {
      const targetSession = message.proposal.sessionId
      if (sessionId !== null && targetSession === sessionId && !deferredId && !resumeId) {
        dispatch({ type: 'proposal/upsert', proposal: message.proposal })
        if (message.type === 'review/resolved' && message.proposal.status === 'approved') {
          docs.recheck()
        }
      }
      return
    }
    if (message.type === 'permission/resolved') {
      // Resolution messages have no session id. Only settle a live card in this conversation.
      if (sessionId !== null && items.some(item => item.type === 'permission' && item.requestId === message.requestId && item.state !== 'resolved')) {
        dispatch({ type: 'permission/resolved', resolved: message })
      }
      return
    }
    // During an explicit full replay (`session/load` with `replayFrom`), accept updates for `replayingSessionId`
    // while strictly suppressing historical permission requests.
    if (replayingSessionId !== undefined && 'sessionId' in message && message.sessionId === replayingSessionId) {
      if (message.type === 'session/update') {
        dispatch({ type: 'update', update: message.update })
      }
      return
    }
    if (sessionId === null || deferredId || resumeId) return
    if (!('sessionId' in message) || message.sessionId !== sessionId) return
    switch (message.type) {
      case 'prompt/accepted':
        dispatch({ type: 'prompt/accepted', submissionId: message.submissionId, messageId: message.messageId })
        break
      case 'session/update':
        dispatch({ type: 'update', update: message.update })
        if (isCurrent() && finishedWrite(message.update)) docs.recheck()
        break
      case 'message/abandoned':
        dispatch({ type: 'abandon', messageId: message.messageId })
        break
      case 'permission/request':
        dispatch({ type: 'permission/request', request: message })
        break
    }
  }

  async function recoverSession(canLoad: boolean, options: { replayFrom?: { type: 'start' } } = {}) {
    if (deferredId && isCurrent()) {
      deferredId = undefined
      dispatch({ type: 'session/suspended' })
    }
    const { resumeId } = read()
    if (!resumeId || !isCurrent() || read().phase !== 'none') return
    dispatch({ type: 'session/creating' })
    if (canLoad) {
      if (options.replayFrom !== undefined) replayingSessionId = resumeId
      try {
        // When local history is retained, omit `replayFrom`; when requesting full replay, pass `{ type: 'start' }`.
        const result = await client.request('session/load', {
          sessionId: resumeId,
          ...(options.replayFrom === undefined ? {} : { replayFrom: options.replayFrom }),
        })
        if (isCurrent()) {
          dispatch({ type: 'session/created', sessionId: resumeId, configOptions: result.configOptions })
          if (result.incompleteReplay === true) dispatch({ type: 'replay/incomplete' })
        }
        return
      } catch {
        if (!isCurrent()) return
      } finally {
        if (replayingSessionId === resumeId) replayingSessionId = undefined
      }
    }
    dispatch({ type: 'session/lost' })
    await createSession()
  }

  async function createSession(preset?: string) {
    if (!isCurrent() || read().phase === 'creating' || read().sessionId !== null) return
    dispatch({ type: 'session/creating' })
    try {
      const result = await client.request('session/new', preset === undefined ? {} : { preset })
      if (isCurrent()) dispatch({ type: 'session/created', sessionId: result.sessionId, configOptions: result.configOptions })
    } catch (error) {
      if (isCurrent()) dispatch({ type: 'session/failed', message: describeError(error) })
    }
  }

  async function saveBeforeAction(report: ReportError, valid: () => boolean) {
    const result = await saveDirtyNotes(docs, valid)
    if (!valid()) return false
    if (!result.ok || docs.hasDirty()) {
      const failed = result.failed ?? []
      if (failed.length > 0) {
        const detail = failed.map(f => t('agent2.store.itemWithReason', { name: basename(f.path), reason: f.reason })).join(t('agent2.store.listSep'))
        report(t('agent2.store.saveFailedDetail', { detail }), 'error')
      } else {
        report(t('agent.send.saveFailed'), 'error')
      }
      return false
    }
    return true
  }

  async function send(
    text: string,
    readerContext: () => ReaderContext | undefined,
    report: ReportError,
    accepted?: () => void,
    mentions?: readonly MentionSpan[],
    timeNodes?: readonly ChatTimeNode[],
    options?: {
      scopedPaths?: readonly string[]
      images?: readonly UserImage[]
    },
  ): Promise<boolean> {
    const { sessionId } = read()
    const trimmed = text.trim()
    const activeImages = options?.images?.filter(img => img.data !== '' && img.mimeType !== '') ?? []
    const valid = () => isCurrent() && !deferredId && read().phase === 'ready' && !read().running && read().sessionId === sessionId
    if (sessionId === null || (!trimmed && activeImages.length === 0) || !valid()) return false
    if (!(await saveBeforeAction(report, valid)) || !valid() || docs.hasDirty()) return false
    const activeMentions = mentions?.filter(m => m.token.length > 0) ?? []
    let resolvedMentions = activeMentions
    if (activeMentions.length > 0) {
      const stamp = docs.workspaceStamp
      if (stamp === null) {
        report(t('agent.send.saveFailed'), 'error')
        return false
      }
      try {
        const checked = await client.request('mentions/resolve', { ...stamp, mentions: activeMentions })
        if (!valid()) return false
        const broken = checked.results.filter(r => !r.ok && !(r.reason === 'version_changed' && r.current !== undefined))
        if (broken.length > 0) {
          const detail = broken
            .map(b => (b.reason ? t('agent2.store.itemWithReason', { name: b.relativePath, reason: b.reason }) : b.relativePath))
            .join(t('agent2.store.listSep'))
          report(t('agent2.store.brokenMentions', { detail }), 'error')
          return false
        }
        resolvedMentions = activeMentions.map((m, i) => {
          const res = checked.results[i]
          return res !== undefined && !res.ok && res.reason === 'version_changed' && res.current !== undefined
            ? { ...m, sourceVersion: res.current.sourceVersion }
            : m
        })
      } catch (error) {
        if (valid()) report(describeError(error), 'error')
        return false
      }
    }
    const reader = readerContext()
    const activeScope = options?.scopedPaths?.filter(p => p.trim() !== '') ?? []
    const scopeNotice = activeScope.length > 0
      ? t('agent2.store.scopeNotice', { sources: activeScope.map(p => `@${p}`).join(t('agent2.store.listSep')) })
      : ''
    const mentionNotice = buildMentionNotice(resolvedMentions)
    const activeNodes = timeNodes ?? []
    const nodeNotice = activeNodes.length === 0
      ? ''
      : t('agent2.store.timeNodesHeader', {
          nodes: activeNodes.map(n => {
            const label = formatTimestamp(n.t)
            const sec = Math.round(n.t * 1000) / 1000
            const quote = n.quote?.trim()
            return `- [${label}](folio://m/${n.materialId}?t=${sec})${quote ? t('agent2.store.timeNodeQuote', { quote: quote.slice(0, 160) }) : ''}`
          }).join('\n'),
        })
    const headerParts = [scopeNotice, nodeNotice, mentionNotice].filter(part => part !== '')
    const promptText = headerParts.length > 0
      ? (trimmed !== '' ? `${headerParts.join('\n\n')}\n\n${trimmed}` : headerParts.join('\n\n'))
      : trimmed
    const prompt: { [key: string]: unknown; type: string }[] = []
    if (promptText !== '') prompt.push({ type: 'text', text: promptText })
    for (const img of activeImages) {
      prompt.push({ type: 'image', data: img.data, mimeType: img.mimeType })
    }
    if (__WB_E2E__ && typeof window !== 'undefined') (window as unknown as { __wbLastPrompt?: unknown }).__wbLastPrompt = reader
    if (reader !== undefined) prompt.push(buildReaderContextBlock(reader))
    const submissionId = nextSubmissionId()
    const userTimeNodes: UserTimeNode[] = activeNodes.map(n => ({
      label: formatTimestamp(n.t),
      materialId: n.materialId,
      t: n.t,
      ...(n.endT === undefined ? {} : { endT: n.endT }),
    }))
    const snapshot: UserSubmissionSnapshot = {
      text: trimmed,
      ...(activeImages.length > 0 ? { images: activeImages } : {}),
      ...(resolvedMentions.length > 0 ? { mentions: resolvedMentions } : {}),
      ...(activeNodes.length > 0 ? { timeNodes: activeNodes } : {}),
      ...(reader !== undefined ? { readerContext: reader } : {}),
      ...(activeScope.length > 0 ? { scopedPaths: activeScope } : {}),
    }
    dispatch({
      type: 'prompt/sent',
      submissionId,
      text: trimmed,
      ...(activeImages.length > 0 ? { images: activeImages } : {}),
      context: reader?.title ?? null,
      file: reader?.file,
      materialId: reader?.materialId ?? reader?.lastVideo?.materialId,
      ...(userTimeNodes.length > 0 ? { timeNodes: userTimeNodes } : {}),
      snapshot,
    })
    accepted?.()
    try {
      const result = await client.request('session/prompt', { sessionId, submissionId, prompt })
      if (isCurrent()) dispatch({ type: 'prompt/done', stopReason: result.stopReason })
    } catch (error) {
      if (isCurrent()) {
        dispatch({ type: 'prompt/failed', message: describeError(error) })
        return false
      }
    }
    return true
  }

  function cancel() {
    const { sessionId, running } = read()
    if (isCurrent() && sessionId !== null && running) client.send({ type: 'session/cancel', sessionId })
  }

  async function answerPermission(requestId: string, optionId: string, report: ReportError) {
    const item = read().items.find(entry => entry.type === 'permission' && entry.requestId === requestId)
    if (!isCurrent() || item?.type !== 'permission' || item.state !== 'pending') return
    const option = item.options.find(entry => entry.optionId === optionId)
    if (!option) return
    dispatch({ type: 'permission/answering', requestId, optionId })
    const valid = () => isCurrent() && read().items.some(entry =>
      entry.type === 'permission' && entry.key === item.key && entry.state === 'answering',
    )
    const allow = option.kind === 'allow_once' || option.kind === 'allow_always'
    let sent = false
    try {
      if (allow && !(await saveBeforeAction(report, valid))) return
      if (!valid() || (allow && docs.hasDirty())) return
      sent = client.send({ type: 'permission/response', requestId, optionId })
      if (!sent) report(describeError(new Error()), 'error')
    } catch (error) {
      if (valid()) report(describeError(error), 'error')
    } finally {
      if (!sent && valid()) dispatch({ type: 'permission/retry', requestId })
    }
  }

  async function decideProposal(proposalId: string, decision: 'approve' | 'reject', report: ReportError) {
    const item = read().items.find(entry => entry.type === 'proposal' && entry.proposal.proposalId === proposalId)
    if (!isCurrent() || item?.type !== 'proposal' || item.proposal.status !== 'pending' || item.deciding) return
    const stamp = docs.workspaceStamp
    if (stamp === null) {
      report(t('agent.send.saveFailed'), 'error')
      return
    }
    dispatch({ type: 'proposal/deciding', proposalId })
    const valid = () => isCurrent() && docs.workspaceStamp !== null
    try {
      if (decision === 'approve' && !(await saveBeforeAction(report, valid))) {
        dispatch({ type: 'proposal/upsert', proposal: { ...item.proposal, status: 'pending' } })
        return
      }
      const result = await client.request('review/decide', { ...stamp, proposalId, decision })
      if (isCurrent()) {
        dispatch({ type: 'proposal/upsert', proposal: result.proposal })
        if (result.status === 'approved') docs.recheck()
        else if (result.status === 'stale' && result.reason) report(result.reason, 'error')
      }
    } catch (error) {
      if (isCurrent()) {
        dispatch({ type: 'proposal/upsert', proposal: { ...item.proposal, status: 'pending' } })
        report(describeError(error), 'error')
      }
    }
  }

  async function setConfig(configId: string, value: string, report: ReportError) {
    const { configOptions, sessionId, running } = read()
    const select = selectOption(configOptions, configId)
    if (!isCurrent() || sessionId === null || select === undefined || running) return
    try {
      const result = await client.request('session/set_config_option', { sessionId, configId: select.id, value })
      if (isCurrent()) dispatch({ type: 'config/updated', configOptions: result.configOptions })
    } catch (error) {
      if (isCurrent()) report(describeError(error), 'error')
    }
  }

  function selectedPreset() {
    return presetSelect(read().configOptions)?.currentValue
  }

  return {
    receive,
    createSession,
    deferRecovery,
    needsRecovery: () => Boolean(deferredId || read().resumeId),
    recoverSession,
    send,
    cancel,
    answerPermission,
    decideProposal,
    setConfig,
    selectedPreset,
    isCurrent,
  }
}
