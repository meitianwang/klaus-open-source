import { describe, expect, it } from 'bun:test'
import {
  formatDeviceSubtitle,
  resolveDeviceAvailabilityView,
  sortDevicesDeterministically,
  supportsRemoteExecution,
} from './device-location'
import {
  deviceProjectKey,
  deviceWorkspaceKey,
  parseDeviceProjectKey,
  parseDeviceWorkspaceKey,
} from './device-location-model'
import { prepareDeviceDraftFiles, retainLocalDeviceSessions, transferDeviceDraftAttachment } from './device-draft-selection'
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
  device_reconnect_action: '重新连接',
  device_switch_local_action: '切回本机',
  device_banner_reconnecting: '正在重连「{device}」…',
  device_banner_offline: '「{device}」当前离线，恢复连接后即可发送',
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

  it('omits the duplicate reconnect button while reconnecting and restores it when offline', () => {
    const draftReconnecting = resolveDeviceAvailabilityView({
      remote: true,
      hostId: 'home-win',
      host: { id: 'home-win', name: 'HomeWindows', status: 'reconnecting', features: { desktopSessions: 1 } },
      reconnectingInFlight: false,
      locked: false,
      t,
    })
    expect(draftReconnecting).toEqual({
      visible: true,
      status: 'reconnecting',
      message: '正在重连「HomeWindows」…',
      showReconnectAction: false,
      reconnectLabel: '',
      showSwitchLocalAction: true,
      switchLocalLabel: '切回本机',
    })

    const lockedReconnecting = resolveDeviceAvailabilityView({
      remote: true,
      hostId: 'home-win',
      host: { id: 'home-win', name: 'HomeWindows', status: 'offline', features: { desktopSessions: 1 } },
      reconnectingInFlight: true,
      locked: true,
      t,
    })
    expect(lockedReconnecting.showReconnectAction).toBe(false)
    expect(lockedReconnecting.showSwitchLocalAction).toBe(false)
    expect(lockedReconnecting.status).toBe('reconnecting')

    const draftOffline = resolveDeviceAvailabilityView({
      remote: true,
      hostId: 'home-win',
      host: { id: 'home-win', name: 'HomeWindows', status: 'offline', features: { desktopSessions: 1 } },
      reconnectingInFlight: false,
      locked: false,
      t,
    })
    expect(draftOffline).toEqual({
      visible: true,
      status: 'offline',
      message: '「HomeWindows」当前离线，恢复连接后即可发送',
      showReconnectAction: true,
      reconnectLabel: '重新连接',
      showSwitchLocalAction: true,
      switchLocalLabel: '切回本机',
    })

    const online = resolveDeviceAvailabilityView({
      remote: true,
      hostId: 'home-win',
      host: { id: 'home-win', name: 'HomeWindows', status: 'online', features: { desktopSessions: 1 } },
      reconnectingInFlight: false,
      locked: false,
      t,
    })
    expect(online.visible).toBe(false)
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

  it('sends host-native payload objects when transferring file, path, and pasted-text attachments across computers', async () => {
    const invocations: Array<{ hostId: string | null; channel: string; args: unknown[] }> = []
    const invokeDevice = async (hostId: string | null, channel: string, ...args: unknown[]) => {
      invocations.push({ hostId, channel, args })
      if (channel === 'chat:upload') {
        const payload = args[0] as { name?: unknown; type?: unknown; buffer?: unknown } | undefined
        if (args.length !== 1 || !payload || typeof payload !== 'object' || !(payload.buffer instanceof ArrayBuffer)) {
          throw new Error('BAD_REQUEST: A valid binary buffer within the upload limit is required')
        }
        return {
          path: `C:\\remote\\.klaus\\uploads\\${String(payload.name)}`,
          name: String(payload.name),
          type: String(payload.type || ''),
          size: payload.buffer.byteLength,
        }
      }
      if (channel === 'chat:pasted-text-create') {
        const payload = args[0] as { text?: unknown } | undefined
        if (args.length !== 1 || typeof payload?.text !== 'string') {
          throw new Error('BAD_REQUEST: Missing text payload')
        }
        return {
          ok: true,
          path: hostId ? 'C:\\remote\\.klaus\\pasted-text\\id\\pasted-text.txt' : '/local/.klaus/pasted-text/id/pasted-text.txt',
          characterCount: payload.text.length,
        }
      }
      if (channel === 'chat:upload-path') {
        const payload = args[0] as { path?: string; reference?: boolean } | undefined
        if (!payload?.path) throw new Error('BAD_REQUEST: Missing path')
        return {
          ok: true,
          path: hostId ? `C:\\remote\\.klaus\\uploads\\from-path-${payload.path.split('/').pop()}` : payload.path,
        }
      }
      throw new Error(`Unexpected channel: ${channel}`)
    }

    const transport = {
      invokeDevice,
      isInlineImage: (name: string) => name.endsWith('.png'),
      maxBytes: (name: string) => (name.endsWith('.png') ? 10 * 1024 * 1024 : 45 * 1024 * 1024),
    }

    const draftFiles = [
      {
        file: { name: 'screenshot.png', type: 'image/png', size: 4 },
        sourceFile: { arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer },
        uploadPath: '/local/.klaus/uploads/screenshot.png',
        uploadHostId: null as string | null,
        uploading: false,
      },
      {
        kind: 'pasted-text' as const,
        file: { name: 'pasted text', type: 'text/plain', size: 6000 },
        text: 'a'.repeat(6000),
        uploadPath: '/local/.klaus/pasted-text/1/pasted-text.txt',
        uploadHostId: null as string | null,
        uploading: false,
      },
      {
        file: { name: 'notes.md', type: 'text/markdown', size: 120 },
        sourcePath: '/local/docs/notes.md',
        uploadPath: '/local/docs/notes.md',
        uploadHostId: null as string | null,
        uploading: false,
      },
    ]

    const toRemote = await prepareDeviceDraftFiles(
      draftFiles,
      'home-windows',
      entry => transferDeviceDraftAttachment(entry, 'home-windows', transport),
      () => true,
    )
    expect(toRemote.map(item => item.uploadPath)).toEqual([
      'C:\\remote\\.klaus\\uploads\\screenshot.png',
      'C:\\remote\\.klaus\\pasted-text\\id\\pasted-text.txt',
      'C:\\remote\\.klaus\\uploads\\from-path-notes.md',
    ])
    expect(toRemote.every(item => item.uploadHostId === 'home-windows')).toBe(true)

    // Switching back from remote to This computer restores local paths and re-creates local uploads.
    const backToLocal = await prepareDeviceDraftFiles(
      toRemote,
      null,
      entry => transferDeviceDraftAttachment(entry, null, transport),
      () => true,
    )
    expect(backToLocal[1]!.uploadPath).toBe('/local/.klaus/pasted-text/id/pasted-text.txt')
    expect(backToLocal[2]!.uploadPath).toBe('/local/docs/notes.md')
    expect(invocations.at(-1)).toEqual({
      hostId: null,
      channel: 'chat:upload-path',
      args: [{ path: '/local/docs/notes.md', reference: true }],
    })

    // Oversized local in-place files reject immediately before allocating an ArrayBuffer for remote upload.
    let readAttempted = false
    let oversizedCode = ''
    try {
      await prepareDeviceDraftFiles(
        [
          {
            file: { name: 'recording.mp4', type: 'video/mp4', size: 120 * 1024 * 1024 },
            sourceFile: { arrayBuffer: async () => { readAttempted = true; return new ArrayBuffer(0) } },
            sourcePath: '/local/videos/recording.mp4',
            uploadPath: '/local/videos/recording.mp4',
            uploadHostId: null,
            uploading: false,
          },
        ],
        'home-windows',
        entry => transferDeviceDraftAttachment(entry, 'home-windows', transport),
        () => true,
      )
    } catch (err: any) {
      oversizedCode = String(err?.message || err)
    }
    expect(oversizedCode).toBe('file_too_large')
    expect(readAttempted).toBe(false)
  })
})
