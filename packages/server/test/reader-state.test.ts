import { describe, expect, it } from 'vitest'
import { buildReaderContextBlock } from '@folio/protocol'
import { ReaderStateStore } from '../src/mcp/reader-state.ts'

describe('ReaderStateStore', () => {
  it('drops the least recently used session, and a live one survives new sessions', () => {
    const store = new ReaderStateStore()
    const block = buildReaderContextBlock({ file: 'a.md', kind: 'note' })
    store.note('s0', [block])
    store.bind('k0', 's0')
    for (let i = 1; i < 300; i++) {
      store.note(`s${i}`, [block])
      store.bind(`k${i}`, `s${i}`)
      store.get('s0')
      store.getByKey('k0')
    }
    expect(store.get('s0')?.file).toBe('a.md')
    expect(store.getByKey('k0').status).toBe('found')
    expect(store.getByKey('k1').status).toBe('expired')
    expect(store.getByKey('never')).toEqual({ status: 'none' })
  })

  it('separates reading value lifetime from MCP session binding lifetime', () => {
    let clock = 10_000
    const store = new ReaderStateStore({
      maxValues: 10,
      valueTtlMs: 5_000,
      maxBindings: 10,
      bindingTtlMs: 2_000,
      maxTombstones: 16,
      now: () => clock,
    })
    const block = buildReaderContextBlock({ file: 'notes/ch1.md', kind: 'note' })
    store.note('s1', [block])
    store.bind('k1', 's1')
    store.bind('k2', 's1')

    expect(store.getByKey('k1')).toEqual({ status: 'found', reader: expect.objectContaining({ file: 'notes/ch1.md' }) })

    // Unbinding one key expires only that binding; reading value and sibling key survive.
    expect(store.unbindKey('k1')).toBe(true)
    expect(store.getByKey('k1')).toEqual({ status: 'expired' })
    expect(store.get('s1')?.file).toBe('notes/ch1.md')
    expect(store.getByKey('k2').status).toBe('found')

    // Advancing past bindingTtlMs expires k2 while reading value still exists within valueTtlMs.
    clock += 2_500
    expect(store.getByKey('k2')).toEqual({ status: 'expired' })
    expect(store.get('s1')?.file).toBe('notes/ch1.md')

    // Rebinding a fresh key sees the surviving reading value until valueTtlMs elapses.
    store.bind('k3', 's1')
    expect(store.getByKey('k3').status).toBe('found')
    clock += 3_000
    expect(store.get('s1')).toBeUndefined()
    expect(store.getByKey('k3')).toEqual({ status: 'expired' })
  })

  it('keeps bindings, values, and evicted tombstones strictly bounded in memory', () => {
    const store = new ReaderStateStore({ maxValues: 4, maxBindings: 6, maxTombstones: 8 })
    const block = buildReaderContextBlock({ file: 'x.md', kind: 'note' })
    for (let i = 0; i < 100; i++) {
      store.note(`s${i}`, [block])
      store.bind(`k${i}`, `s${i}`)
    }
    const stats = store.stats()
    expect(stats.values).toBeLessThanOrEqual(4)
    expect(stats.bindings).toBeLessThanOrEqual(6)
    expect(stats.tombstones).toBeLessThanOrEqual(8)

    expect(store.unbindSession('s99')).toBe(1)
    expect(store.getByKey('k99')).toEqual({ status: 'expired' })
    expect(store.dropValue('s99')).toBe(true)
    expect(store.get('s99')).toBeUndefined()
  })

  it('refreshes live session bindings in place with updated TTL and allowedTools scope', () => {
    let clock = 50_000
    const store = new ReaderStateStore({ bindingTtlMs: 2_000, now: () => clock })
    const expected = { workspaceId: 'ws-1', workspaceEpoch: 1, backendInstanceId: 'bi-1', generation: 1 }

    store.bind('k-live', 's-live', {
      ...expected,
      driverId: 'codex',
      allowedTools: new Set(['folio_note_read']),
    })

    expect(store.authorizeCall('k-live', 'folio_note_read', expected)).toMatchObject({ ok: true, sessionId: 's-live' })
    expect(store.authorizeCall('k-live', 'folio_propose_note_edit', expected)).toMatchObject({ ok: false })

    // Advance near expiry, then refresh with a new allowedTools set and extended TTL.
    clock += 1_500
    const refreshed = store.refreshSession('s-live', {
      ...expected,
      driverId: 'codex',
      allowedTools: new Set(['folio_note_read', 'folio_propose_note_edit']),
    })
    expect(refreshed).toBe(true)

    // Still valid 1.5s later (past the original 2s TTL) and now allows the updated tool set.
    clock += 1_500
    expect(store.authorizeCall('k-live', 'folio_propose_note_edit', expected)).toMatchObject({ ok: true, sessionId: 's-live' })

    // Once expired, refreshSession prunes the stale binding and returns false.
    clock += 2_500
    expect(store.refreshSession('s-live')).toBe(false)
    expect(store.authorizeCall('k-live', 'folio_note_read', expected)).toMatchObject({ ok: false })
  })
})
