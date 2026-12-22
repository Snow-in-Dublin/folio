import { describe, expect, it } from 'vitest'
import { testMedia } from './media-fixture.ts'
import { setMessages } from '../src/i18n/index.ts'
import { zhCN } from '../src/i18n/zh-CN.ts'
import { initialEditorGroups, parseEditorGroups } from '../src/state/editorGroups.ts'
import { defaultLayout, fitLayout, viewportReducer } from '../src/state/layout.ts'

setMessages(zhCN)

describe('client state hydration & source-version playback', () => {
  it('hydrates savedPlayback and skips paths already touched by live playback', () => {
    const media = testMedia()
    media.remember({ materialId: 'm1', title: 'a.mp4', path: 'a.mp4', t: 9, sourceVersion: 'v1' })
    media.hydratePlayback(
      {
        'a.mp4': { time: 2, sourceVersion: 'v1' },
        'b.mp4': { time: 44.5, sourceVersion: 'sha256:fresh' },
      },
      new Set(['a.mp4']),
    )
    expect(media.read().savedPlayback.get('a.mp4')).toEqual({ time: 9, sourceVersion: 'v1' })
    expect(media.read().savedPlayback.get('b.mp4')).toEqual({ time: 44.5, sourceVersion: 'sha256:fresh' })

    media.clear('b.mp4')
    expect(media.read().savedPlayback.has('b.mp4')).toBe(false)
  })

  it('hydrateDesktop preserves narrow viewport collapse without overwriting desktop preferences', () => {
    const narrow = fitLayout(defaultLayout, 390)
    expect(narrow.current.sideOpen).toBe(false)
    const next = viewportReducer(narrow, {
      type: 'hydrateDesktop',
      layout: { ...defaultLayout, sideWidth: 340, sideOpen: true, agentOpen: true },
    })
    expect(next.desktop.sideWidth).toBe(340)
    expect(next.desktop.sideOpen).toBe(true)
    // Narrow viewport keeps panes collapsed even after hydrating desktop layout.
    expect(next.current.sideOpen).toBe(false)
    expect(next.current.agentOpen).toBe(false)
  })

  it('parseEditorGroups drops malformed tabs and preserves valid workspace tab layout', () => {
    expect(parseEditorGroups(null)).toEqual(initialEditorGroups)
    const parsed = parseEditorGroups({
      groups: [{ tabs: ['a.md', 'video.mp4'], active: 'video.mp4' }],
      activeGroup: 0,
    })
    expect(parsed.groups[0]?.tabs).toEqual(['a.md', 'video.mp4'])
    expect(parsed.groups[0]?.active).toBe('video.mp4')
  })
})
