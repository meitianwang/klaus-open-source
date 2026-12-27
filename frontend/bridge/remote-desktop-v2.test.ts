import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DESKTOP_DIRECT_HEAD_START_MS,
  DESKTOP_DIRECT_UPGRADE_INTERVAL_MS,
  DESKTOP_REMOTE_PROTOCOL_VERSION,
  DESKTOP_RESUME_PROBE_BUDGET_MS,
  desktopRemoteChannelAllowed,
  desktopRemoteEventAllowed,
  desktopRemotePanelAllowed,
} from '../../contracts/desktop-remote'
import { DESKTOP_TRANSPORT_FEATURES, desktopRemotePolicy, desktopRemotePriority } from '../../contracts/desktop-remote-policy'
import { DeviceSessionCatalog } from './device-session-catalog'
import { WINDOW_LOCAL_NATIVE_PANEL_CHANNELS, WINDOW_LOCAL_NATIVE_PANEL_PREFIXES, browserPresentationApi } from './window-presentation'
import { deviceIdentity, mapDeviceIdentities, parseDeviceIdentity } from './remote-identity'
import { matchingDeviceTarget } from '../src/chat/device-location-model'
import { SpecDocumentModel } from '../src/chat/spec-document-model'

const vectorsDir = join(dirname(fileURLToPath(import.meta.url)), '../../contracts/vectors')
const readVector = (name: string) => JSON.parse(readFileSync(join(vectorsDir, name), 'utf8'))

describe('desktop remote contract vectors', () => {
  it('enforces allowed channels, forbidden channels, events, priorities, and routing constants', () => {
    const vector = readVector('desktop-remote-vectors.json')
    expect(vector.protocolVersion).toBe(DESKTOP_REMOTE_PROTOCOL_VERSION)
    for (const channel of vector.requiredChannels) {
      expect(desktopRemoteChannelAllowed(channel)).toBe(true)
    }
    for (const channel of vector.forbiddenChannels) {
      expect(desktopRemoteChannelAllowed(channel)).toBe(false)
    }
    for (const event of vector.requiredEvents) {
      expect(desktopRemoteEventAllowed(event)).toBe(true)
    }
    for (const event of vector.forbiddenEvents) {
      expect(desktopRemoteEventAllowed(event)).toBe(false)
    }
    for (const panel of vector.allowedPanels) {
      expect(desktopRemotePanelAllowed(panel)).toBe(true)
    }
    for (const panel of vector.forbiddenPanels) {
      expect(desktopRemotePanelAllowed(panel)).toBe(false)
    }
    expect(DESKTOP_TRANSPORT_FEATURES.appServerWorkspace).toBe(1)
    for (const control of vector.transportRecovery.essentialControls) {
      expect(desktopRemotePriority(control)).toBe('critical')
    }
    expect(desktopRemotePolicy('session:history')).toBe('read')
    expect(desktopRemotePolicy('chat:pasted-text-read')).toBe('read')
    expect(desktopRemotePolicy('chat:pasted-text-create')).toBe('mutation')
    expect(desktopRemotePolicy('usage:subscriptions')).toBe('read')
    expect(desktopRemotePolicy('chat:send')).toBe('mutation')
    expect(desktopRemotePolicy('terminal:write')).toBe('stream')
    expect(vector.routing.directHeadStartMs).toBe(DESKTOP_DIRECT_HEAD_START_MS)
    expect(vector.routing.directUpgradeIntervalMs).toBe(DESKTOP_DIRECT_UPGRADE_INTERVAL_MS)
    expect(vector.routing.resumeProbeBudgetMs).toBe(DESKTOP_RESUME_PROBE_BUDGET_MS)
  })

  it('matches device-location vectors for qualified identities and cross-platform repository matching', () => {
    const vector = readVector('device-location-vectors.json')
    expect(vector.picker.openRender).toBe('synchronous-from-local-cache')
    expect(vector.picker.modelPickerResetOnSwitch).toBe(false)
    expect(vector.picker.dualProjectEntry).toEqual(['remote-device', 'ssh'])
    const qualified = deviceIdentity(vector.identity.host, vector.identity.session)
    expect(qualified).toBe(vector.identity.qualified)
    expect(parseDeviceIdentity(qualified)).toEqual({
      hostId: vector.identity.host,
      id: vector.identity.session,
    })
    expect(matchingDeviceTarget(vector.source, vector.remote)).toEqual(vector.matched)
  })

  it('matches spec-device vectors for session-scoped spec document keys', () => {
    const vector = readVector('spec-device-vectors.json')
    expect(vector.capabilities.scopedRead).toBe(true)
    const model = new SpecDocumentModel({ read: async () => ({ content: '' }) })
    model.register('device:office-mac:s-1', '/work/repo/docs/spec.md')
    model.register('s-local', '/work/repo/docs/spec.md')
    expect(model.list('device:office-mac:s-1').map(d => d.path)).toEqual(['/work/repo/docs/spec.md'])
    expect(model.list('s-local').map(d => d.path)).toEqual(['/work/repo/docs/spec.md'])
  })

  it('leaves forbidden rich-panel envelopes opaque instead of rewriting device identities', () => {
    const diagramReply = mapDeviceIdentities(
      { ok: true, document: { id: 'arch-1', sessionId: 'sess-7', title: 'Flow', version: 1, pages: [] } },
      'office-mac',
      'to-renderer',
      { channel: 'digram:get', kind: 'response' },
    )
    expect(diagramReply.document.sessionId).toBe('sess-7')

    const model3dReply = mapDeviceIdentities(
      { ok: true, document: { id: 'scene-1', sessionId: 'sess-7', title: 'Scene', version: 1, objects: [] } },
      'office-mac',
      'to-renderer',
      { channel: 'model3d:get', kind: 'response' },
    )
    expect(model3dReply.document.sessionId).toBe('sess-7')
  })
})

describe('DeviceSessionCatalog cold-start seed and account isolation', () => {
  it('hydrates SQLite snapshots in 0ms without blocking on network discovery and revokes on account switch', async () => {
    const changes: any[] = []
    let networkReadCount = 0
    const catalog = new DeviceSessionCatalog({
      discover: async () => ({ accountId: 'user-1', hosts: [{ id: 'studio-mac', status: 'offline', features: { desktopSessions: 1 } }] }),
      read: async () => { networkReadCount++; return [] },
      change: event => changes.push(event),
      status: () => {},
    })

    const t0 = performance.now()
    catalog.seed('user-1', {
      'session:list': {
        'studio-mac': [{ id: 'device:studio-mac:sess-42', title: 'Remote Build', updatedAt: 100 }],
      },
    })
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(10)
    expect(networkReadCount).toBe(0)
    expect(catalog.snapshot('session:list').rows).toEqual([
      { id: 'device:studio-mac:sess-42', title: 'Remote Build', updatedAt: 100 },
    ])

    catalog.upsertSession('session:list', 'studio-mac', { id: 'device:studio-mac:sess-43', title: 'New Remote Chat', updatedAt: 200 })
    expect(catalog.snapshot('session:list').rows.map(r => r.id)).toEqual([
      'device:studio-mac:sess-43',
      'device:studio-mac:sess-42',
    ])

    // Offline refresh retains cached rows instead of dropping remote conversations from the sidebar.
    await catalog.refresh('session:list', true)
    expect(catalog.snapshot('session:list').rows).toHaveLength(2)

    // Account switch clears previous account's remote catalog immediately.
    catalog.setAccount('user-2')
    expect(catalog.snapshot('session:list').rows).toEqual([])
  })

  it('never polls unconnected computers and evicts a computer immediately upon disconnect', async () => {
    const polledHosts: string[] = []
    const catalog = new DeviceSessionCatalog({
      discover: async () => ({
        accountId: 'user-1',
        hosts: [
          { id: 'unconnected-win', status: 'online', connected: false, features: { desktopSessions: 1 } },
          { id: 'connected-mac', status: 'online', connected: true, features: { desktopSessions: 1 } },
        ],
      }),
      read: async (hostId) => {
        polledHosts.push(hostId)
        return [{ id: `device:${hostId}:s-1`, title: 'Connected Session', updatedAt: 10 }]
      },
      change: () => {},
      status: () => {},
    })

    catalog.refresh('session:list', true)
    await catalog.idle()

    expect(polledHosts).toEqual(['connected-mac'])
    expect(catalog.snapshot('session:list').rows.map(r => r.id)).toEqual(['device:connected-mac:s-1'])

    catalog.evictHost('connected-mac')
    expect(catalog.snapshot('session:list').rows).toEqual([])
  })

  it('maps session:runtime-state arrays and planning envelopes across device identities', () => {
    const runtimeReply = mapDeviceIdentities(
      { sessionIds: ['s-1', 's-2'], unavailableSessionIds: ['s-3'] },
      'office-mac',
      'to-renderer',
      { channel: 'session:runtime-state', kind: 'response' },
    )
    expect(runtimeReply).toEqual({
      sessionIds: ['device:office-mac:s-1', 'device:office-mac:s-2'],
      unavailableSessionIds: ['device:office-mac:s-3'],
    })

    const pendingQuestions = mapDeviceIdentities(
      { pending: [{ requestId: 'req-1', sessionId: 's-1' }] },
      'office-mac',
      'to-renderer',
      { channel: 'planning-input:pending', kind: 'response' },
    )
    expect(pendingQuestions).toEqual({
      pending: [{ requestId: 'device:office-mac:req-1', sessionId: 'device:office-mac:s-1' }],
    })
  })
})

it('keeps the local registry isolated and retries unsupported calls after reconnect', async () => {
  const { call, callOnDevice, callOnDeviceRead, setDraftDevice, syncRemoteDeviceReconnecting } = await import('./ipc')
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const calls: any[] = []
  const listeners = new Map<string, (event: unknown) => void>()
  const fakeWindow = {
    currentSessionId: 'device:remote-host:sess-1',
    dispatchEvent: () => true,
    __KLAUS_DESKTOP__: {
      core: { invoke: async (_: string, payload: any) => {
        calls.push(payload)
        if (payload.channel === 'remote-desktop:invoke' && payload.args[0].channel === 'planning-input:pending') {
          throw { message: 'Remote error', details: 'Invalid remote desktop invocation' }
        }
        return {}
      } },
      event: { listen: (name: string, handler: (event: unknown) => void) => { listeners.set(name, handler) } },
    },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: fakeWindow })
  try {
    const localCalls = [
      ['projects:list'], ['projects:set-active', { path: '/tmp/a' }], ['projects:reorder', { keys: ['/tmp/a'] }],
      ['workspaces:list'], ['workspaces:save', { name: 'Local', roots: ['/tmp/a'] }], ['workspaces:delete', { id: 'ws-1' }],
    ] as const
    for (const sessionId of ['device:remote-host:sess-1', '']) {
      fakeWindow.currentSessionId = sessionId
      setDraftDevice(sessionId ? null : 'remote-host')
      for (const [channel, ...args] of localCalls) await call(channel, ...args)
    }
    expect(calls.map(row => row.channel)).toEqual([...localCalls, ...localCalls].map(([channel]) => channel))
    const browser = browserPresentationApi(call)
    const bounds = { x: 20, y: 32, width: 400, height: 300 }
    const { windowLocalBrowserChannels, windowLocalNativePanelChannels } = readVector('desktop-remote-vectors.json').routing
    for (const channel of windowLocalBrowserChannels) expect(desktopRemoteChannelAllowed(channel)).toBe(false)
    expect([...WINDOW_LOCAL_NATIVE_PANEL_CHANNELS].sort()).toEqual(windowLocalNativePanelChannels)
    for (const channel of windowLocalNativePanelChannels) expect(desktopRemoteChannelAllowed(channel)).toBe(false)
    for (const sessionId of ['device:remote-host:sess-1', '']) {
      fakeWindow.currentSessionId = sessionId
      setDraftDevice(sessionId ? null : 'remote-host')
      const start = calls.length
      await browser.setConversation(sessionId || 'manual')
      await browser.setBounds(bounds)
      await browser.hide()
      expect(await call('browser-use:show', { bounds }).catch(error => error)).toBeInstanceOf(Error)
      expect(await call('browser-use:state').catch(error => error)).toBeInstanceOf(Error)
      const sent = calls.slice(start)
      expect(sent[0]).toEqual({ channel: 'browser-use:set-conversation', args: [{ conversationId: 'manual' }] })
      expect([...new Set(sent.map(row => row.channel))].sort()).toEqual(windowLocalBrowserChannels)

      // Switching to a remote session flips currentDevice before native child
      // views finish detaching; hide/close/bounds/open-result must stay local.
      const nativeStart = calls.length
      for (const prefix of WINDOW_LOCAL_NATIVE_PANEL_PREFIXES) {
        await call(`${prefix}:panel-hide`)
        await call(`${prefix}:panel-close`)
        await call(`${prefix}:panel-set-bounds`, { bounds })
        await call(`${prefix}:open-result`, { requestId: 'req-1', ok: false, error: 'background' })
        expect(await call(`${prefix}:list`, { sessionId: 'sess-1' }).catch(error => error)).toBeInstanceOf(Error)
        expect(await call(`${prefix}:panel-show`, { id: 'doc-1', sessionId: 'sess-1', bounds }).catch(error => error)).toBeInstanceOf(Error)
      }
      const nativeSent = calls.slice(nativeStart)
      expect(nativeSent.every(row => row.channel !== 'remote-desktop:invoke')).toBe(true)
      expect([...new Set(nativeSent.map(row => row.channel))].sort()).toEqual(windowLocalNativePanelChannels)
    }
    await call('workspaces:save', { id: 'device:remote-host:ws-1', name: 'Remote', roots: ['/r'] })
    expect(calls.at(-1)?.args[0]).toMatchObject({ hostId: 'remote-host', channel: 'workspaces:save', args: [{ id: 'ws-1' }] })
    await callOnDevice('remote-host', 'projects:list')
    expect(calls.at(-1)?.args[0]).toMatchObject({ hostId: 'remote-host', channel: 'projects:list' })

    const pending = (hostId = 'remote-host') => callOnDevice(hostId, 'planning-input:pending', { sessionId: 'sess-1' }).catch(error => error)
    const attempts = () => calls.filter(row => row.args[0]?.channel === 'planning-input:pending').length
    const error = await pending()
    expect(error).toBeInstanceOf(Error)
    expect(await pending()).toBe(error)
    const caught = await callOnDeviceRead('remote-host', 'planning-input:pending', [{ sessionId: 'sess-1' }]).catch(err => err)
    expect(caught).toBe(error)
    expect(attempts()).toBe(1)
    await pending('other-host')
    expect(attempts()).toBe(2)
    syncRemoteDeviceReconnecting('remote-host')
    const readError = await callOnDeviceRead('remote-host', 'planning-input:pending', [{ sessionId: 'sess-1' }]).catch(error => error)
    expect(await pending()).toBe(readError)
    expect(attempts()).toBe(3)
    listeners.get('ipc:remote-desktop:status')!({ payload: { args: [{ hostId: 'remote-host', status: 'online' }] } })
    await pending()
    expect(attempts()).toBe(4)

    // Legacy remote host rejecting chat:pasted-text-* falls back seamlessly to chat:upload.
    const prevInvoke = fakeWindow.__KLAUS_DESKTOP__.core.invoke
    fakeWindow.__KLAUS_DESKTOP__.core.invoke = async (_: string, payload: any) => {
      calls.push(payload)
      if (payload.channel === 'remote-desktop:invoke' && payload.args[0].channel.startsWith('chat:pasted-text-')) {
        throw { error: { code: 'bad_request', message: 'Invalid remote desktop invocation' } }
      }
      if (payload.channel === 'remote-desktop:invoke' && payload.args[0].channel === 'chat:upload') {
        const uploadArg = payload.args[0].args[0]
        expect(uploadArg.name).toBe('pasted-text.txt')
        expect(typeof uploadArg.buffer?.__klausBinary).toBe('string')
        return { path: 'C:\\remote\\.klaus\\uploads\\pasted-text.txt', name: 'pasted-text.txt', type: 'text/plain' }
      }
      return {}
    }
    try {
      const created = await callOnDevice('legacy-win', 'chat:pasted-text-create', { text: 'hello windows' })
      expect(created).toEqual({
        ok: true,
        path: 'C:\\remote\\.klaus\\uploads\\pasted-text.txt',
        characterCount: 13,
      })
      const readFallback = await callOnDevice('legacy-win', 'chat:pasted-text-read', { path: created.path })
      expect(readFallback).toEqual({ ok: false, error: 'pasted_text_unavailable' })
      const removeFallback = await callOnDevice('legacy-win', 'chat:pasted-text-remove', { path: created.path })
      expect(removeFallback).toEqual({ ok: true })
    } finally {
      fakeWindow.__KLAUS_DESKTOP__.core.invoke = prevInvoke
    }

    // Verify usage:subscriptions routing for remote session, remote draft, local draft, and legacy peer fallback.
    const draftEvents: Array<string | null> = []
    ;(fakeWindow as any).tt = (key: string) => key === 'device_action_unavailable' ? 'LOCALIZED_DEVICE_ACTION_UNAVAILABLE' : key
    ;(fakeWindow as any).dispatchEvent = (ev: CustomEvent) => {
      if (ev?.type === 'klaus:draft-device-changed') draftEvents.push(ev.detail?.hostId ?? null)
      return true
    }

    fakeWindow.currentSessionId = 'device:remote-host:sess-99'
    setDraftDevice(null)
    await call('usage:subscriptions', { sessionId: 'device:remote-host:sess-99', force: true })
    expect(calls.at(-1)).toMatchObject({
      channel: 'remote-desktop:invoke',
      args: [{ hostId: 'remote-host', channel: 'usage:subscriptions', args: [{ sessionId: 'sess-99', force: true }] }],
    })

    fakeWindow.currentSessionId = ''
    setDraftDevice('remote-host')
    setDraftDevice('remote-host') // idempotent: should not emit duplicate draft-device-changed
    expect(draftEvents).toEqual([null, 'remote-host'])
    await call('usage:subscriptions', {})
    expect(calls.at(-1)).toMatchObject({
      channel: 'remote-desktop:invoke',
      args: [{ hostId: 'remote-host', channel: 'usage:subscriptions', args: [{}] }],
    })

    setDraftDevice(null)
    expect(draftEvents).toEqual([null, 'remote-host', null])
    await call('usage:subscriptions', {})
    expect(calls.at(-1)).toMatchObject({
      channel: 'usage:subscriptions',
      args: [{}],
    })

    // Legacy remote host rejecting usage:subscriptions translates error message while preserving unsupported detection.
    const { isUnsupportedRemoteInvocationError } = await import('./ipc')
    const prevInvokeUsage = fakeWindow.__KLAUS_DESKTOP__.core.invoke
    fakeWindow.__KLAUS_DESKTOP__.core.invoke = async (_: string, payload: any) => {
      calls.push(payload)
      if (payload.channel === 'remote-desktop:invoke' && payload.args[0].channel === 'usage:subscriptions') {
        throw { error: { code: 'bad_request', message: 'Invalid remote desktop invocation' } }
      }
      return {}
    }
    try {
      fakeWindow.currentSessionId = 'device:legacy-host:sess-1'
      const legacyErr = await call('usage:subscriptions', { sessionId: 'device:legacy-host:sess-1' }).catch(err => err)
      expect(legacyErr).toBeInstanceOf(Error)
      expect(legacyErr.message).toBe('LOCALIZED_DEVICE_ACTION_UNAVAILABLE')
      expect(isUnsupportedRemoteInvocationError(legacyErr)).toBe(true)
    } finally {
      fakeWindow.__KLAUS_DESKTOP__.core.invoke = prevInvokeUsage
    }
  } finally {
    setDraftDevice(null)
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})

it('isolates remote sidebar selection and suppresses only passive planning failures', () => {
  const source = readFileSync(new URL('../src/chat/chat.ts', import.meta.url), 'utf8')
  expect(source).toContain('if (parseDeviceProjectKey(workdir) || parseDeviceIdentity(workdir)) workdir = null')
  expect(source).toContain('!isFriendStateKey(key) && !parseDeviceProjectKey(key)')
  expect(source).toContain('pendingNewChatWorkdir && !getDraftDevice()')
  expect(source).toContain('setActiveProjectWorkdir(currentComposerHostId() ? null : next,')
  expect(source).toMatch(/if \(isUnsupportedRemoteInvocationError\(error\) \|\| parseDeviceIdentity\(sessionId\)\) return\s+if .*planning_questions_load_failed/)
  expect(source).toMatch(/parseDeviceIdentity\(sessionId\)\) composerSpecEnabled = false\s+else showToast\(tt\('planning_mode_failed'\)\)/)
  expect(source.slice(source.indexOf('async function toggleComposerSpecEnabled()'))).toContain("} catch { showToast(tt('planning_mode_failed')) }")
})
