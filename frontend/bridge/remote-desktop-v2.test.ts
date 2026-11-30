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
