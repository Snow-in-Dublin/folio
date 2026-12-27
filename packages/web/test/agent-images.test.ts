import { enabledFeatures } from '@folio/protocol'
import { describe, expect, it, vi } from 'vitest'
import {
  extractClipboardImageFiles,
  extractDataUrlBase64,
  imageDataUrl,
  normalizeMimeType,
  parseImageBlocks,
  resolveImageFileMimeType,
} from '../src/agent/imageAttachments.ts'
import { chatReducer, initialChatState } from '../src/agent/reducer.ts'
import type { ChatAction, ChatState, UserItem } from '../src/agent/reducer.ts'
import { createAppRuntime } from '../src/app/appRuntime.ts'
import { GATEWAY_PROTOCOL_VERSION } from '../src/gateway/types.ts'
import type { GatewayResult, HelloMessage } from '../src/gateway/types.ts'
import { createAppStore } from '../src/state/appStore.ts'

const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII='

const run = (actions: ChatAction[], from: ChatState = initialChatState): ChatState => actions.reduce(chatReducer, from)

describe('imageAttachments helpers', () => {
  it('normalizes supported raster MIME types and rejects unsupported or unsafe types', () => {
    expect(normalizeMimeType('image/png')).toBe('image/png')
    expect(normalizeMimeType('IMAGE/JPG')).toBe('image/jpeg')
    expect(normalizeMimeType('image/jpeg')).toBe('image/jpeg')
    expect(normalizeMimeType('image/webp')).toBe('image/webp')
    expect(normalizeMimeType('image/gif')).toBe('image/gif')
    expect(normalizeMimeType('image/svg+xml')).toBeNull()
    expect(normalizeMimeType('text/plain')).toBeNull()
  })

  it('falls back to file extension when File.type is empty', () => {
    expect(resolveImageFileMimeType({ type: '', name: 'diagram.PNG' })).toBe('image/png')
    expect(resolveImageFileMimeType({ type: '', name: 'photo.jpg' })).toBe('image/jpeg')
    expect(resolveImageFileMimeType({ type: '', name: 'vector.svg' })).toBeNull()
    expect(resolveImageFileMimeType({ type: 'image/svg+xml', name: 'spoof.png' })).toBeNull()
  })

  it('builds safe data URLs and parses only valid image content blocks', () => {
    expect(extractDataUrlBase64(`data:image/png;base64,${SAMPLE_PNG_BASE64}`)).toBe(SAMPLE_PNG_BASE64)
    expect(extractDataUrlBase64('data:image/png;base64,not valid!!')).toBeNull()
    expect(imageDataUrl({ mimeType: 'image/png', data: SAMPLE_PNG_BASE64 })).toBe(`data:image/png;base64,${SAMPLE_PNG_BASE64}`)
    expect(imageDataUrl({ mimeType: 'image/svg+xml', data: SAMPLE_PNG_BASE64 })).toBeNull()
    expect(imageDataUrl({ mimeType: 'image/png', data: '' })).toBeNull()

    expect(
      parseImageBlocks([
        { type: 'text', text: 'hello' },
        { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
        { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/svg+xml' },
        { type: 'image', data: 'invalid!@#', mimeType: 'image/jpeg' },
      ]),
    ).toEqual([{ data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }])
  })

  it('extracts image files from clipboard items and falls back to clipboard files', () => {
    const pngFile = new File(['x'], 'shot.png', { type: 'image/png' })
    const txtFile = new File(['x'], 'notes.txt', { type: 'text/plain' })
    const withItems = {
      items: [
        { kind: 'file', getAsFile: () => pngFile },
        { kind: 'file', getAsFile: () => txtFile },
        { kind: 'string', getAsFile: () => null },
      ],
      files: [],
    } as unknown as DataTransfer
    expect(extractClipboardImageFiles(withItems)).toEqual([pngFile])

    const withFilesOnly = {
      items: [],
      files: [pngFile, txtFile],
    } as unknown as DataTransfer
    expect(extractClipboardImageFiles(withFilesOnly)).toEqual([pngFile])
  })
})

describe('chat reducer image support', () => {
  it('stores local sent images and merges with user_message echo without losing filenames', () => {
    const img = { data: SAMPLE_PNG_BASE64, mimeType: 'image/png', name: 'chart.png' }
    const state = run([
      { type: 'session/created', sessionId: 's1', configOptions: [] },
      { type: 'prompt/sent', submissionId: 'sub-1', text: 'explain this', images: [img], context: null },
      { type: 'prompt/accepted', submissionId: 'sub-1', messageId: 'u-1' },
      {
        type: 'update',
        update: {
          sessionUpdate: 'user_message',
          messageId: 'u-1',
          content: [
            { type: 'text', text: 'explain this' },
            { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' },
          ],
        },
      } as unknown as ChatAction,
    ])
    const users = state.items.filter((i): i is UserItem => i.type === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]?.text).toBe('explain this')
    expect(users[0]?.images).toEqual([img])
  })

  it('deduplicates when user_message echo arrives before prompt/accepted', () => {
    const img = { data: SAMPLE_PNG_BASE64, mimeType: 'image/png', name: 'shot.png' }
    const state = run([
      { type: 'session/created', sessionId: 's1', configOptions: [] },
      { type: 'prompt/sent', submissionId: 'sub-2', text: '', images: [img], context: null },
      {
        type: 'update',
        update: {
          sessionUpdate: 'user_message',
          messageId: 'u-2',
          content: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
        },
      } as unknown as ChatAction,
      { type: 'prompt/accepted', submissionId: 'sub-2', messageId: 'u-2' },
    ])
    const users = state.items.filter((i): i is UserItem => i.type === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]?.messageId).toBe('u-2')
    expect(users[0]?.images).toEqual([img])
  })

  it('replays image-only and mixed user messages from history updates', () => {
    const state = run([
      { type: 'session/created', sessionId: 's1', configOptions: [] },
      {
        type: 'update',
        update: {
          sessionUpdate: 'user_message',
          messageId: 'u-hist-1',
          content: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
        },
      } as unknown as ChatAction,
      {
        type: 'update',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-hist-2',
          content: { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg' },
        },
      } as ChatAction,
      {
        type: 'update',
        update: {
          sessionUpdate: 'user_message_chunk',
          messageId: 'u-hist-2',
          content: { type: 'text', text: 'caption' },
        },
      } as ChatAction,
    ])
    const users = state.items.filter((i): i is UserItem => i.type === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]).toMatchObject({
      text: '',
      images: [{ data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
    })
    expect(users[1]).toMatchObject({
      text: 'caption',
      images: [{ data: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg' }],
    })
  })
})

describe('chat store image prompts', () => {
  function setupStore() {
    const runtime = createAppRuntime()
    const app = createAppStore(runtime)
    const session: GatewayResult<'session/new'> = { sessionId: 's1', configOptions: [] }
    const request = vi.spyOn(runtime.client, 'request').mockImplementation((method => {
      if (method === 'session/new') return Promise.resolve(session)
      if (method === 'session/prompt') return Promise.resolve({ stopReason: 'end_turn' })
      return Promise.resolve({})
    }) as typeof runtime.client.request)
    const hello: HelloMessage = {
      type: 'hello',
      protocol: GATEWAY_PROTOCOL_VERSION,
      workspace: 'w',
      workspacePath: '/w',
      workspaceId: 'a'.repeat(64),
      workspaceEpoch: 1,
      backendInstanceId: 'host',
      connectionId: 1,
      trust: 'trusted',
      backend: {
        status: 'running',
        features: enabledFeatures({ promptCapabilities: { image: true } }, 'running'),
        capabilities: { promptCapabilities: { image: true } },
        starts: 1,
        command: '',
      },
    }
    app.acceptHello(hello)
    return { app, request, report: vi.fn(), state: () => app.store.getState().chat }
  }

  it('sends an image-only prompt without an empty text block', async () => {
    const { app, request, report, state } = setupStore()
    await app.chat.createSession()
    const img = { data: SAMPLE_PNG_BASE64, mimeType: 'image/png', name: 'only.png' }
    const ok = await app.chat.send('', () => undefined, report, undefined, undefined, undefined, { images: [img] })
    expect(ok).toBe(true)
    const promptCall = request.mock.calls.find(call => call[0] === 'session/prompt')
    expect(promptCall?.[1]).toMatchObject({
      sessionId: 's1',
      prompt: [{ type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/png' }],
    })
    const userItem = state().items.find((i): i is UserItem => i.type === 'user')
    expect(userItem?.text).toBe('')
    expect(userItem?.images).toEqual([img])
    expect(userItem?.snapshot?.images).toEqual([img])
  })

  it('sends text and image blocks together when both are provided', async () => {
    const { app, request, report } = setupStore()
    await app.chat.createSession()
    const img = { data: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg', name: 'diagram.jpg' }
    const ok = await app.chat.send('summarize this diagram', () => undefined, report, undefined, undefined, undefined, {
      images: [img],
    })
    expect(ok).toBe(true)
    const promptCall = request.mock.calls.find(call => call[0] === 'session/prompt')
    expect(promptCall?.[1]).toMatchObject({
      sessionId: 's1',
      prompt: [
        { type: 'text', text: 'summarize this diagram' },
        { type: 'image', data: SAMPLE_PNG_BASE64, mimeType: 'image/jpeg' },
      ],
    })
  })

  it('appends a second distinct turn with images when re-sending from a snapshot (matching append-only replay)', async () => {
    const { app, request, report, state } = setupStore()
    await app.chat.createSession()
    const img = { data: SAMPLE_PNG_BASE64, mimeType: 'image/png', name: 'diagram.png' }

    expect(
      await app.chat.send('diagram', () => undefined, report, undefined, undefined, undefined, { images: [img] }),
    ).toBe(true)
    const firstUser = state().items.find((i): i is UserItem => i.type === 'user')
    expect(firstUser?.snapshot?.images).toEqual([img])

    expect(
      await app.chat.send(
        firstUser!.snapshot!.text,
        () => undefined,
        report,
        undefined,
        firstUser!.snapshot!.mentions,
        firstUser!.snapshot!.timeNodes,
        { images: firstUser!.snapshot!.images },
      ),
    ).toBe(true)

    const users = state().items.filter((i): i is UserItem => i.type === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]?.submissionId).not.toBe(users[1]?.submissionId)
    expect(users.map(u => u.images)).toEqual([[img], [img]])
    const promptCalls = request.mock.calls.filter(call => call[0] === 'session/prompt')
    expect(promptCalls).toHaveLength(2)
  })
})
