import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mapDeviceIdentities } from '../../../bridge/remote-identity'
import { parseSidebarUnreadSessions, serializeSidebarUnreadSessions, SIDEBAR_UNREAD_SESSIONS_KEY } from '../../../../shared/sidebar-preferences'
import { filterLocalUnreadSessionIds, mergeScopedUnreadSessionIds } from './remote-unread'

const desktopRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('sidebar unread session persistence', () => {
  test('parses, trims, deduplicates, and rejects malformed session identifiers', () => {
    expect(SIDEBAR_UNREAD_SESSIONS_KEY).toBe('sidebar.unread_sessions')
    for (const malformed of [null, '', '{broken', '{"not":"array"}']) expect(parseSidebarUnreadSessions(malformed)).toEqual([])
    expect(parseSidebarUnreadSessions('[" s1 ", "s2", "s1", "", "bad\\u0000id", 42]')).toEqual(['s1', 's2'])
    expect(parseSidebarUnreadSessions(['x'.repeat(513), 'valid'])).toEqual(['valid'])
  })

  test('serializes canonical deduplicated JSON arrays', () => {
    expect(serializeSidebarUnreadSessions(['s2', ' s1 ', 's2', ''])).toBe('["s2","s1"]')
  })

  test('chat renderer wires shared unread storage, window focus guard, and cross-computer unread sync', () => {
    const chat = readFileSync(join(desktopRoot, 'frontend/src/chat/chat.ts'), 'utf8')
    expect(chat).toContain('unreadSessionsQueue = createCollapseWriteQueue(SIDEBAR_UNREAD_SESSIONS_KEY, SIDEBAR_COMPLETED_MIRROR_KEY)')
    expect(chat).toContain('hydrateSidebarUnreadSessions()')
    expect(chat).toContain('applyRemoteSidebarUnreadChange()')
    expect(chat).toContain('isSessionActivelyViewedInFocusedChat(')
    expect(chat).toContain('replaceScopedSidebarCompletedSessions(')
    expect(chat).toContain('klausApi.on.sessionUnreadChanged?.')
    expect(chat).toContain("window.addEventListener('focus', settleOpenUnreadSession)")
    expect(readFileSync(join(desktopRoot, 'main/sessions/configuration.ts'), 'utf8')).toContain('SIDEBAR_UNREAD_SESSIONS_KEY')
  })

  test('mapDeviceIdentities rewrites unread session lists across device boundaries', () => {
    const toRendererList = mapDeviceIdentities(
      { unreadSessionIds: ['s1', 's2'] },
      'mac-studio',
      'to-renderer',
      { channel: 'session:unread-list', kind: 'response' },
    )
    expect(toRendererList).toEqual({
      unreadSessionIds: ['device:mac-studio:s1', 'device:mac-studio:s2'],
    })

    const toRendererPush = mapDeviceIdentities(
      { unreadSessionIds: ['s2'] },
      'mac-studio',
      'to-renderer',
      { channel: 'session:unread-changed', kind: 'event' },
    )
    expect(toRendererPush).toEqual({
      unreadSessionIds: ['device:mac-studio:s2'],
    })

    const toHostMarkRead = mapDeviceIdentities(
      { sessionIds: ['device:mac-studio:s1', 's2'] },
      'mac-studio',
      'to-host',
      { channel: 'session:mark-read', kind: 'request' },
    )
    expect(toHostMarkRead).toEqual({
      sessionIds: ['s1', 's2'],
    })

    expect(() =>
      mapDeviceIdentities(
        { sessionIds: ['device:other-host:s1'] },
        'mac-studio',
        'to-host',
        { channel: 'session:mark-read', kind: 'request' },
      ),
    ).toThrow('A request cannot combine identities from different devices.')
  })

  test('scoped unread merging preserves remote computer unread dots during local updates and vice versa', () => {
    const initial = ['local-1', 'device:host-a:ra1', 'device:host-b:rb1']
    expect(filterLocalUnreadSessionIds(initial)).toEqual(['local-1'])

    // Local preference broadcast replaces only local IDs without wiping host-a or host-b
    const afterLocalRead = mergeScopedUnreadSessionIds(initial, null, [])
    expect(afterLocalRead).toEqual(['device:host-a:ra1', 'device:host-b:rb1'])

    // Remote host-a update replaces only host-a IDs without wiping local or host-b
    const afterHostAUpdate = mergeScopedUnreadSessionIds(initial, 'host-a', ['device:host-a:ra2', 'forged-local'])
    expect(afterHostAUpdate).toEqual(['local-1', 'device:host-b:rb1', 'device:host-a:ra2'])
  })
})
