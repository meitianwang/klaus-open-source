import { describe, expect, test } from 'bun:test'
import { deviceIdentity } from '../../contracts/desktop-remote'
import type { SessionSearchRequest, SessionSearchResponse } from '../../contracts/session-search'
import { fanOutSessionSearch } from './session-search-fanout'

function makeHit(id: string, title: string, updatedAt: number): SessionSearchResponse['items'][number] {
  return {
    session: { id, title, updatedAt, createdAt: updatedAt },
    role: 'assistant',
    snippet: `Match in ${title}`,
    matches: 1,
    matchedAt: updatedAt,
  }
}

describe('fanOutSessionSearch', () => {
  test('fans out to online devices in parallel, wraps deviceIdentity, skips offline without RPC, and degrades timeout/unsupported', async () => {
    const remoteCalls: Array<{ hostId: string; req: SessionSearchRequest; timeoutMs: number }> = []
    const res = await fanOutSessionSearch(
      { query: 'deadlock', includeRemote: true, limit: 20 },
      {
        devices: () => [
          { id: 'mac-studio', name: 'Mac Studio', connected: true, status: 'online' },
          { id: 'win-box', name: 'ASUS Win', connected: false, status: 'offline' },
          { id: 'slow-box', name: 'Slow Box', connected: true, status: 'online' },
          { id: 'old-box', name: 'Old Box', connected: true, status: 'online' },
        ],
        callLocal: async (req) => {
          expect(req.includeRemote).toBe(false)
          return {
            items: [makeHit('local-1', 'Local Chat', 2000)],
            hasMore: false,
            complete: true,
            backend: 'fts5',
            indexState: 'ready',
          }
        },
        callRemote: async (hostId, req, timeoutMs) => {
          remoteCalls.push({ hostId, req, timeoutMs })
          if (hostId === 'mac-studio') {
            return {
              items: [makeHit('remote-1', 'Studio Chat', 3000)],
              hasMore: false,
              complete: true,
            }
          }
          if (hostId === 'slow-box') {
            throw new Error('The computer read was cancelled or timed out.')
          }
          throw new Error('Remote action unavailable (unsupported channel)')
        },
      },
    )

    // Offline host must never receive an RPC wake call.
    expect(remoteCalls.map(c => c.hostId)).toEqual(['mac-studio', 'slow-box', 'old-box'])
    // Anti-recursion: every remote request forces includeRemote: false.
    for (const call of remoteCalls) {
      expect(call.req.includeRemote).toBe(false)
      expect(call.timeoutMs).toBe(2500)
    }
    // Merged by updatedAt DESC; remote hit id wrapped with deviceIdentity and tagged.
    expect(res.items.map(i => (i.session as any).id)).toEqual([
      deviceIdentity('mac-studio', 'remote-1'),
      'local-1',
    ])
    expect(res.items[0]?.deviceId).toBe('mac-studio')
    expect(res.items[0]?.deviceName).toBe('Mac Studio')
    expect(res.items[1]?.deviceId).toBeUndefined()

    // Partial degradations recorded cleanly without dropping local or healthy remote hits.
    expect(res.remoteFailures?.map(f => ({ hostId: f.hostId, reason: f.reason }))).toEqual([
      { hostId: 'win-box', reason: 'offline' },
      { hostId: 'slow-box', reason: 'timeout' },
      { hostId: 'old-box', reason: 'unsupported' },
    ])
  })

  test('skips remote fan-out when includeRemote is false or local workspace filter is active', async () => {
    let remoteInvoked = false
    const deps = {
      devices: () => [{ id: 'mac-studio', name: 'Mac Studio', connected: true, status: 'online' }],
      callLocal: async () => ({ items: [makeHit('local-1', 'Local Chat', 1000)], hasMore: false }),
      callRemote: async () => {
        remoteInvoked = true
        return { items: [], hasMore: false }
      },
    }
    const r1 = await fanOutSessionSearch({ query: 'abc', includeRemote: false }, deps)
    const r2 = await fanOutSessionSearch({ query: 'abc', workspaceId: 'ws-local' }, deps)
    expect(remoteInvoked).toBe(false)
    expect(r1.items.length).toBe(1)
    expect(r2.items.length).toBe(1)
    expect(r1.remoteFailures).toBeUndefined()
  })
})
