import { describe, expect, it } from 'bun:test'
import { formatDeviceSubtitle, sortDevicesDeterministically, supportsRemoteExecution } from './device-location'
import {
  deviceProjectKey,
  deviceWorkspaceKey,
  parseDeviceProjectKey,
  parseDeviceWorkspaceKey,
} from './device-location-model'
import { prepareDeviceDraftFiles, retainLocalDeviceSessions } from './device-draft-selection'
import {
  clearRemoteDeviceRegistries,
  remoteProjectRowsForHost,
  setRemoteHostProjectRegistry,
} from './remote-device-projects'

const dict: Record<string, string> = {
  device_route_lan: '局域网直连',
  device_route_direct: '内网直连',
  device_route_relay: '云端中转',
  device_online: '在线',
  device_offline: '离线',
  device_reconnecting: '正在重连…',
  device_execution_disabled: '该电脑已关闭跨电脑远程执行权限。',
  device_update_required: '请更新该电脑上的 Klaus 客户端后再发起远程会话。',
}
const t = (key: string) => dict[key] || key

describe('device-location presentation and ordering', () => {
  it('keeps alphabetical order deterministic regardless of online/offline transitions', () => {
    const initial = [
      { id: 'h-2', name: 'Workstation', status: 'online', features: { desktopSessions: 1 } },
      { id: 'h-1', name: 'MacBook Pro', status: 'offline', features: { desktopSessions: 1 } },
      { id: 'h-3', name: 'Build Mini', status: 'online', features: { desktopSessions: 1 } },
    ]
    const ordered1 = sortDevicesDeterministically(initial).map(h => h.id)
    expect(ordered1).toEqual(['h-3', 'h-1', 'h-2'])

    // Flipping statuses never reorders items under the user's pointer.
    const flipped = initial.map(h => ({ ...h, status: h.status === 'online' ? 'offline' : 'online' }))
    const ordered2 = sortDevicesDeterministically(flipped).map(h => h.id)
    expect(ordered2).toEqual(ordered1)
  })

  it('formats route kind and RTT latency subtitles clearly', () => {
    expect(formatDeviceSubtitle({ id: 'a', name: 'A', status: 'online', routeKind: 'lan', rttMs: 1.8, features: { desktopSessions: 1 } }, t))
      .toBe('局域网直连 · 2ms')
    expect(formatDeviceSubtitle({ id: 'b', name: 'B', status: 'online', routeKind: 'vpn', rttMs: 9.2, features: { desktopSessions: 1 } }, t))
      .toBe('内网直连 · 9ms')
    expect(formatDeviceSubtitle({ id: 'c', name: 'C', status: 'online', routeKind: 'relay', rttMs: 44.6, features: { desktopSessions: 1 } }, t))
      .toBe('云端中转 · 45ms')
    expect(formatDeviceSubtitle({ id: 'd', name: 'D', status: 'offline', features: { desktopSessions: 1 } }, t))
      .toBe('离线')
    expect(formatDeviceSubtitle({ id: 'e', name: 'E', status: 'online', features: { desktopSessions: 1, desktopRemoteExecution: false } }, t))
      .toBe('该电脑已关闭跨电脑远程执行权限。')
    expect(formatDeviceSubtitle({ id: 'f', name: 'F', status: 'online', features: { desktopSessions: 0 } }, t))
      .toBe('该电脑已关闭跨电脑远程执行权限。')
    expect(formatDeviceSubtitle({ id: 'g', name: 'G', status: 'online', features: { threadCommunication: 1 } }, t))
      .toBe('请更新该电脑上的 Klaus 客户端后再发起远程会话。')
    expect(supportsRemoteExecution({ id: 'a', name: 'A', status: 'online', features: { desktopSessions: 1 } })).toBe(true)
    expect(supportsRemoteExecution({ id: 'f', name: 'F', status: 'online', features: { desktopSessions: 0 } })).toBe(false)
    expect(supportsRemoteExecution({ id: 'g', name: 'G', status: 'online', features: { threadCommunication: 1 } })).toBe(false)
  })
})

describe('per-device project registry isolation & lazy attachment transfer', () => {
  it('encodes remote project and workspace keys without colliding with local or ssh:// paths', () => {
    const projKey = deviceProjectKey('mac-studio', '/Users/dev/repo')
    expect(parseDeviceProjectKey(projKey)).toEqual({ hostId: 'mac-studio', workdir: '/Users/dev/repo' })
    expect(parseDeviceProjectKey('/Users/dev/repo')).toBeNull()
    expect(parseDeviceProjectKey('ssh://dev@box/srv/app')).toBeNull()

    const wsKey = deviceWorkspaceKey('mac-studio', 'ws-1')
    expect(parseDeviceWorkspaceKey(wsKey)).toEqual({ hostId: 'mac-studio', workspaceId: 'ws-1' })
    expect(parseDeviceWorkspaceKey('ws:local-1')).toBeNull()

    clearRemoteDeviceRegistries()
    setRemoteHostProjectRegistry('mac-studio', {
      roots: ['/Users/dev/alpha'],
      labels: { '/Users/dev/alpha': 'Alpha Repo' },
      activeRoot: '/Users/dev/alpha',
    })
    const rows = remoteProjectRowsForHost(
      'mac-studio',
      [
        { id: 'local-1', workdir: 'ssh://root@10.0.0.2/data/app', updatedAt: 10 },
        { id: 'device:mac-studio:s-9', workdir: '/Users/dev/beta', updatedAt: 50 },
      ],
      raw => raw ? String(raw) : null,
      w => w,
      () => true,
      { withHostSuffix: true },
    )
    expect(rows.map(r => r.workdir)).toEqual(['/Users/dev/alpha', '/Users/dev/beta'])
    expect(rows[0]?.name).toContain('Alpha Repo · ')
    clearRemoteDeviceRegistries()
  })

  it('preserves local draft attachments untouched when remote upload fails and transfers on send', async () => {
    const draftFiles = [
      {
        file: { name: 'diagram.png', type: 'image/png', size: 4 },
        sourceFile: { arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer },
        uploadPath: '/local/.klaus/uploads/diagram.png',
        uploadHostId: null as string | null,
        uploading: false,
      },
    ]

    let caughtError = ''
    try {
      await prepareDeviceDraftFiles(
        draftFiles,
        'remote-mac',
        async () => ({ ok: false, error: 'network_down' }),
        () => true,
      )
    } catch (err: any) {
      caughtError = String(err?.message || err)
    }
    expect(caughtError).toContain('device_attachment_transfer_failed')

    // Original draft entry remains completely intact after failed remote transfer.
    expect(draftFiles[0]!.uploadPath).toBe('/local/.klaus/uploads/diagram.png')
    expect(draftFiles[0]!.uploadHostId).toBeNull()

    const transferred = await prepareDeviceDraftFiles(
      draftFiles,
      'remote-mac',
      async () => ({ ok: true, path: '/remote/.klaus/uploads/diagram.png', name: 'diagram.png', type: 'image/png', size: 4 }),
      () => true,
    )
    expect(transferred[0]!.uploadPath).toBe('/remote/.klaus/uploads/diagram.png')
    expect(transferred[0]!.uploadHostId).toBe('remote-mac')

    expect(
      retainLocalDeviceSessions([
        { id: 'local-abc' },
        { id: 'device:remote-mac:remote-123' },
      ]),
    ).toEqual([{ id: 'local-abc' }])
  })
})
