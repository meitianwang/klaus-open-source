import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))

describe('session moveToProject bridge and chat.ts caller contract', () => {
  const prevWindow = (globalThis as any).window
  const prevDocument = (globalThis as any).document
  const prevNavigator = (globalThis as any).navigator
  const calls: Array<{ channel: string; payload: unknown }> = []

  beforeAll(async () => {
    const fakeDesktop = {
      core: {
        invoke: async (wireChannel: string, envelope?: { channel?: string; args?: unknown[] }) => {
          if (wireChannel === 'ipc_invoke' && envelope && typeof envelope.channel === 'string') {
            calls.push({ channel: envelope.channel, payload: envelope.args?.[0] })
            return { ok: true, value: { ok: true } }
          }
          calls.push({ channel: wireChannel, payload: envelope })
          return { ok: true }
        },
      },
      event: {
        listen: () => () => {},
      },
      window: {
        getCurrentWindow: () => ({
          setTitle: () => {},
          close: () => {},
          minimize: () => {},
          toggleMaximize: () => {},
          isMaximized: async () => false,
          onResized: () => () => {},
        }),
      },
    }
    ;(globalThis as any).navigator = prevNavigator ?? { platform: 'MacIntel', userAgent: 'Mozilla/5.0' }
    ;(globalThis as any).document = prevDocument ?? {
      documentElement: { dataset: {}, classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false } },
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
      querySelectorAll: () => [],
    }
    ;(globalThis as any).window = {
      ...(prevWindow ?? {}),
      __KLAUS_DESKTOP__: fakeDesktop,
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    }
    const bridgeModulePath = resolve(__dirname, '../../../bridge/klaus-api.ts')
    await import(bridgeModulePath)
  })

  afterAll(() => {
    if (prevWindow === undefined) delete (globalThis as any).window
    else (globalThis as any).window = prevWindow
    if (prevDocument === undefined) delete (globalThis as any).document
    else (globalThis as any).document = prevDocument
    if (prevNavigator === undefined) delete (globalThis as any).navigator
    else (globalThis as any).navigator = prevNavigator
  })

  test('window.klaus.session.moveToProject forwards positional arguments including confirmWithoutAddingFolders and fallbackWorkdir', async () => {
    calls.length = 0
    const klaus = (globalThis as any).window.klaus
    expect(typeof klaus?.session?.moveToProject).toBe('function')

    await klaus.session.moveToProject('sess-1', '/synthetic/gta', {
      addMissingFolders: false,
      fallbackWorkdir: '/synthetic/dingtalk',
    })
    expect(calls[0]).toEqual({
      channel: 'session:move-to-project',
      payload: {
        sessionId: 'sess-1',
        targetProjectKey: '/synthetic/gta',
        addMissingFolders: false,
        fallbackWorkdir: '/synthetic/dingtalk',
      },
    })

    await klaus.session.moveToProject('sess-1', '/synthetic/gta', {
      addMissingFolders: false,
      confirmWithoutAddingFolders: true,
      fallbackWorkdir: '/synthetic/dingtalk',
    })
    expect(calls[1]).toEqual({
      channel: 'session:move-to-project',
      payload: {
        sessionId: 'sess-1',
        targetProjectKey: '/synthetic/gta',
        addMissingFolders: false,
        confirmWithoutAddingFolders: true,
        fallbackWorkdir: '/synthetic/dingtalk',
      },
    })

    await klaus.session.moveToProject('sess-1', null, { fallbackWorkdir: '/synthetic/gta' })
    expect(calls[2]).toEqual({
      channel: 'session:move-to-project',
      payload: {
        sessionId: 'sess-1',
        targetProjectKey: null,
        fallbackWorkdir: '/synthetic/gta',
      },
    })
  })

  test('window.klaus.session.moveToProject also accepts single-object payload defensively', async () => {
    calls.length = 0
    const klaus = (globalThis as any).window.klaus
    await klaus.session.moveToProject({
      sessionId: 'sess-obj',
      targetProjectKey: 'ws:multi',
      addMissingFolders: true,
      confirmWithoutAddingFolders: false,
      fallbackWorkdir: '/synthetic/src',
    })
    expect(calls[0]).toEqual({
      channel: 'session:move-to-project',
      payload: {
        sessionId: 'sess-obj',
        targetProjectKey: 'ws:multi',
        addMissingFolders: true,
        confirmWithoutAddingFolders: false,
        fallbackWorkdir: '/synthetic/src',
      },
    })
  })

  test('chat.ts moveSessionToProjectInteractive passes positional args, reads res.projectKey, and never passes boolean to session.archive', () => {
    const chatTs = readFileSync(resolve(__dirname, '../chat.ts'), 'utf8')
    expect(chatTs).toContain('klausApi.session.moveToProject(sessionId, targetProjectKey, {')
    expect(chatTs).toContain('confirmWithoutAddingFolders: choice === \'without\'')
    expect(chatTs).toContain('fallbackWorkdir,')
    expect(chatTs).toContain('typeof res.projectKey === \'string\'')
    expect(chatTs).not.toContain('klausApi.session.archive(s.id, true)')
  })
})
