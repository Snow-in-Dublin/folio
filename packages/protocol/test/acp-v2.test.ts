import { describe, expect, it } from 'vitest'
import {
  AcpV2ReplayGuard,
  applyAcpV2Update,
  applyMetaPatch,
  createAcpV2EntityState,
  enabledFeatures,
  evaluateM3CompletionGate,
  evaluateM5BookPipelineGate,
  negotiateAcpProtocol,
} from '../src/index.ts'

describe('ACP v2 negotiation, entity upsert, _meta patch, and replay boundary', () => {
  it('negotiates ACP v2 directly, falls back to v1 when allowed, and rejects unsupported versions', () => {
    expect(negotiateAcpProtocol(2, 2)).toEqual({ accepted: true, version: 2, downgraded: false })
    expect(negotiateAcpProtocol(2, 1)).toMatchObject({ accepted: true, version: 1, downgraded: true })
    expect(negotiateAcpProtocol(2, 1, { allowDowngrade: false }).accepted).toBe(false)
    expect(negotiateAcpProtocol(1, 1)).toEqual({ accepted: true, version: 1, downgraded: false })
    expect(negotiateAcpProtocol(2, 99).accepted).toBe(false)
  })

  it('implements ACP v2 top-level _meta patch rules without nested merging', () => {
    const base = { a: { nested: 1, keep: 2 }, b: 'old', c: true }
    expect(applyMetaPatch(base, undefined)).toBe(base)
    expect(applyMetaPatch(base, {})).toBe(base)
    expect(applyMetaPatch(base, null)).toBeUndefined()
    expect(applyMetaPatch(base, { a: { nested: 99 }, b: null, d: 'added' })).toEqual({
      a: { nested: 99 },
      c: true,
      d: 'added',
    })
  })

  it('applies structured entity upserts, ignores chunk _meta, and enforces idempotent state_update & replay boundary', () => {
    const state = createAcpV2EntityState()
    const guard = new AcpV2ReplayGuard()

    // Begin resume replay
    guard.begin('s1', state)
    expect(guard.isReplaying('s1')).toBe(true)

    applyAcpV2Update(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'hel' },
      _meta: { chunkOnly: true },
    })
    applyAcpV2Update(state, {
      sessionUpdate: 'agent_message_chunk',
      messageId: 'm1',
      content: { type: 'text', text: 'lo' },
    })
    // Chunk metadata must NOT patch entity metadata
    expect(state.messages.get('m1')?.meta).toBeUndefined()
    expect(state.messages.get('m1')?.content.map(c => c.text).join('')).toBe('hello')

    // Upsert with content replaces accumulated chunks; _meta patches entity metadata
    applyAcpV2Update(state, {
      sessionUpdate: 'agent_message',
      messageId: 'm1',
      content: [{ type: 'text', text: 'hello final' }],
      _meta: { source: 'replay', temp: 1 },
    })
    // Subsequent upsert omitting content preserves content while removing `temp`
    applyAcpV2Update(state, {
      sessionUpdate: 'agent_message',
      messageId: 'm1',
      _meta: { temp: null },
    })
    expect(state.messages.get('m1')).toEqual({
      messageId: 'm1',
      role: 'agent',
      content: [{ type: 'text', text: 'hello final' }],
      meta: { source: 'replay' },
    })

    // Tool call upsert & field clearing
    applyAcpV2Update(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      name: 'read',
      title: '读取文件',
      status: 'in_progress',
      _meta: { step: 1 },
    })
    applyAcpV2Update(state, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc1',
      status: 'completed',
      _meta: { step: null, ok: true },
    })
    expect(state.toolCalls.get('tc1')).toMatchObject({
      toolCallId: 'tc1',
      name: 'read',
      title: '读取文件',
      status: 'completed',
      meta: { ok: true },
    })

    // Post-replay state_update closes replay boundary WITHOUT counting as a new turn completion
    const closed = applyAcpV2Update(state, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
    guard.observe('s1', closed)
    expect(closed).toEqual({ closedReplay: true, completedTurn: false })
    expect(guard.isReplaying('s1')).toBe(false)
    expect(state.completionCount).toBe(0)
    expect(state.lastStopReason).toBe('end_turn')
    expect(guard.finish('s1', state)).toEqual({ receivedSnapshot: true })

    // Repeated idle snapshot is idempotent (still 0 completions)
    const repeatIdle = applyAcpV2Update(state, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
    expect(repeatIdle.completedTurn).toBe(false)
    expect(state.completionCount).toBe(0)

    // Live running -> idle counts exactly once
    applyAcpV2Update(state, { sessionUpdate: 'state_update', state: 'running' })
    const finished = applyAcpV2Update(state, { sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn' })
    expect(finished.completedTurn).toBe(true)
    expect(state.completionCount).toBe(1)
  })

  it('evaluates independent M3 completion and M5 book pipeline readiness gates', () => {
    const off = evaluateM3CompletionGate(enabledFeatures(null, 'stopped'))
    expect(off.ready).toBe(false)

    const noComplete = evaluateM3CompletionGate(enabledFeatures({ _meta: { folio: { version: 'v0', complete: false } } }))
    expect(noComplete.ready).toBe(false)

    const withComplete = evaluateM3CompletionGate(
      enabledFeatures({ _meta: { folio: { version: 'v0', complete: true, tasks: ['context-pack'] } } }),
    )
    expect(withComplete).toEqual({ ready: true, contextPackEnhanced: true })

    const m5NotReady = evaluateM5BookPipelineGate({ pdfEngineReady: false, epubEngineReady: false, pageAnchorsReady: false })
    expect(m5NotReady.ready).toBe(false)
    expect(m5NotReady.pdfReady).toBe(false)
    expect(m5NotReady.epubReady).toBe(false)
    expect(m5NotReady.missing.length).toBe(3)

    const m5PdfOnly = evaluateM5BookPipelineGate({ pdfEngineReady: true, epubEngineReady: false, pageAnchorsReady: true, ocrAvailable: true })
    expect(m5PdfOnly.ready).toBe(false)
    expect(m5PdfOnly.pdfReady).toBe(true)
    expect(m5PdfOnly.epubReady).toBe(false)
    expect(m5PdfOnly.ocrReady).toBe(true)
  })
})
