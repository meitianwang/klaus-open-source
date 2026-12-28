import assert from 'node:assert/strict';
import type { Json } from '../main/ipc/contract';
import { object, string, type JsonObject } from '../main/services/service-types';
import { Harness, waitFor } from './harness';
import { mobileFixture } from './mobile-fixture';

export async function registerMobileSessionSearchTests(h: Harness): Promise<void> {
  await h.test('mobile session search validates parameters, compacts responses, preserves redaction, and filters companion rows', async () => {
    const f = await mobileFixture({
      catalogVisible: id => id !== 'hidden-private',
    });
    try {
      f.intercept(async (channel, payload): Promise<Json | undefined> => {
        if (channel === 'session:search') {
          return {
            items: [
              {
                session: {
                  id: 's1',
                  title: 'API Key Rotation',
                  workdir: '/repo/app',
                  updatedAt: 1700000100000,
                  archived: false,
                  extraBlobs: 'should-be-stripped',
                },
                role: 'assistant',
                snippet: 'Rotated secret token [REDACTED] for webhook',
                highlightSpans: [
                  { start: 8, end: 14 },
                  { start: 999, end: 1005 },
                ],
                matches: 2,
                turnId: 'turn-7',
                messageUuid: 'msg-77',
                matchedAt: 1700000099000,
                isArchived: false,
              },
              {
                session: { id: 'comp-1', title: 'Screen Companion', role: 'companion' },
                role: 'assistant',
                snippet: 'Rotated secret companion leak',
                matches: 1,
                turnId: 'turn-c1',
              },
              {
                session: { id: 'bot-internal-1', title: 'Look around', botRole: 'look-around' },
                role: 'assistant',
                snippet: 'Rotated internal',
                matches: 1,
              },
              {
                session: { id: 'hidden-private', title: 'Private' },
                role: 'assistant',
                snippet: 'Rotated private',
                matches: 1,
              },
            ],
            hasMore: true,
            nextCursor: 'cursor-2',
            complete: true,
            backend: 'fts5',
            indexState: 'ready',
            elapsedMs: 4,
          };
        }
        if (channel === 'session:search-index-status') {
          return {
            backend: 'fts5',
            state: 'ready',
            indexedSessions: 42,
            totalSessions: 42,
            pendingDirty: 0,
            lastUpdatedAt: 1700000100000,
          };
        }
        if (channel === 'session:cancel-search') {
          return { cancelled: payload.operationId === 'op-cancel-1' };
        }
        return undefined;
      });

      await f.enable();
      const boot = await f.request('GET', '/api/mobile/bootstrap');
      assert.equal(object(boot.body.features).sessionSearch, 1);

      // Invalid payloads rejected with 400.
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: '   ' })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: 'a'.repeat(513) })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: 'ok', archiveScope: 'bogus' })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: 'ok', limit: 51 })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: 'ok', roles: ['unknown_role'] })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search', { query: 'ok', operationId: 'bad id!' })).status, 400);
      assert.equal((await f.request('POST', '/api/mobile/sessions/search/cancel', { operationId: '' })).status, 400);

      // Valid HTTP search compacts session, preserves [REDACTED], filters companion/internal/hidden rows.
      const reply = await f.request('POST', '/api/mobile/sessions/search', {
        query: 'secret',
        archiveScope: 'all',
        limit: 10,
        operationId: 'op-search-1',
      });
      assert.equal(reply.status, 200);
      assert.equal(reply.body.ok, true);
      assert.equal(reply.body.operationId, 'op-search-1');
      assert.equal(reply.body.backend, 'fts5');
      assert.equal(reply.body.hasMore, true);
      assert.equal(reply.body.nextCursor, 'cursor-2');
      const items = reply.body.items as JsonObject[];
      assert.equal(items.length, 1);
      assert.equal(object(items[0]!.session).id, 's1');
      assert.equal('extraBlobs' in object(items[0]!.session), false);
      assert.equal(items[0]!.snippet, 'Rotated secret token [REDACTED] for webhook');
      assert.deepEqual(items[0]!.highlightSpans, [{ start: 8, end: 14 }]);
      assert.equal(items[0]!.turnId, 'turn-7');
      assert.equal(items[0]!.messageUuid, 'msg-77');

      // Search index status & cancel.
      const statusReply = await f.request('GET', '/api/mobile/sessions/search/status');
      assert.equal(statusReply.status, 200);
      assert.equal(object(statusReply.body.status).state, 'ready');
      assert.equal(object(statusReply.body.status).indexedSessions, 42);

      const cancelReply = await f.request('POST', '/api/mobile/sessions/search/cancel', { operationId: 'op-cancel-1' });
      assert.equal(cancelReply.status, 200);
      assert.equal(cancelReply.body.cancelled, true);
    } finally {
      await f.close();
    }
  });

  await h.test('mobile session search over WebSocket propagates cancellation and translates unsupported desktop errors', async () => {
    const f = await mobileFixture();
    let releaseSearch: (() => void) | undefined;
    const cancelledOps: string[] = [];
    let unsupportedMode = false;
    try {
      f.intercept(async (channel, payload): Promise<Json | undefined> => {
        if (channel === 'session:search') {
          if (unsupportedMode) {
            const err = new Error('channel not registered: session:search') as Error & { code?: string };
            err.code = 'CHANNEL_NOT_FOUND';
            throw err;
          }
          if (payload.operationId === 'ws-op-slow') {
            await new Promise<void>(resolve => { releaseSearch = resolve; });
            return { items: [], hasMore: false, cancelled: true };
          }
          return {
            items: [{
              session: { id: 's1', title: 'One', archived: false },
              role: 'user',
              snippet: 'Hello [REDACTED] world',
              highlightSpans: [{ start: 0, end: 5 }],
              matches: 1,
              turnId: 'turn-1',
              messageUuid: 'uuid-1',
            }],
            hasMore: false,
            complete: true,
            backend: 'fts5',
          };
        }
        if (channel === 'session:cancel-search') {
          cancelledOps.push(string(payload.operationId));
          releaseSearch?.();
          return { cancelled: true };
        }
        if (channel === 'session:search-index-status') {
          if (unsupportedMode) throw new Error('unknown channel: session:search-index-status');
          return { backend: 'fts5', state: 'ready', indexedSessions: 2, totalSessions: 2, pendingDirty: 0 };
        }
        return undefined;
      });

      await f.enable();
      const client = await f.connect();
      await client.next('hello');

      // Normal WS search.
      client.socket.send(JSON.stringify({
        type: 'session_search',
        requestId: 'req-1',
        operationId: 'ws-op-1',
        query: 'Hello',
      }));
      const found = await client.next('action_result');
      assert.equal(found.requestId, 'req-1');
      assert.equal(found.ok, true);
      assert.equal(found.action, 'session_search');
      assert.equal((object(found.result).items as JsonObject[]).length, 1);

      // Slow WS search cancelled by session_search_cancel.
      client.socket.send(JSON.stringify({
        type: 'session_search',
        requestId: 'req-slow',
        operationId: 'ws-op-slow',
        query: 'slow',
      }));
      await waitFor(() => Boolean(releaseSearch), 3000, 'in-flight search started');
      client.socket.send(JSON.stringify({
        type: 'session_search_cancel',
        requestId: 'req-cancel',
        operationId: 'ws-op-slow',
      }));
      const cancelAck = await client.next('action_result');
      assert.equal(cancelAck.requestId, 'req-cancel');
      assert.equal(cancelAck.ok, true);
      assert.equal(cancelAck.cancelled, true);
      assert.ok(cancelledOps.includes('ws-op-slow'));

      // Unsupported desktop error maps to explicit 501 / session_search_unavailable.
      unsupportedMode = true;
      const unsupportedHttp = await f.request('POST', '/api/mobile/sessions/search', { query: 'test' });
      assert.equal(unsupportedHttp.status, 501);
      assert.equal(object(unsupportedHttp.body.error).type, 'session_search_unavailable');

      client.socket.send(JSON.stringify({
        type: 'session_search',
        requestId: 'req-unsupported',
        operationId: 'ws-op-unsupported',
        query: 'test',
      }));
      const unsupportedWs = await client.next('error');
      assert.equal(unsupportedWs.requestId, 'req-unsupported');
      assert.equal(unsupportedWs.code, 'session_search_unavailable');
    } finally {
      await f.close();
    }
  });

  await h.test('mobile history-page forwards aroundTurnId and supports archived search hits safely', async () => {
    const f = await mobileFixture();
    try {
      f.intercept(async (channel, payload): Promise<Json | undefined> => {
        if (channel === 'session:list-archived') {
          return [{ id: 'arch-1', title: 'Archived Design', archived: true, updatedAt: 100 }];
        }
        if (channel === 'session:history-page') {
          return {
            messages: [
              { id: 'm1', uuid: 'u1', role: 'user', text: 'Find this', turnId: string(payload.aroundTurnId) || 'turn-9' },
              { id: 'm2', uuid: 'u2', role: 'assistant', text: 'Matched answer [REDACTED]', turnId: string(payload.aroundTurnId) || 'turn-9', thinking: 'strip-me' },
            ],
            turns: [{ id: string(payload.aroundTurnId) || 'turn-9', status: 'completed' }],
            turnStatuses: { [string(payload.aroundTurnId) || 'turn-9']: 'completed' },
            turnDurations: {},
            page: { hasMore: true, nextCursor: 'turn-8' },
            supportsItemAnchors: true,
          };
        }
        return undefined;
      });

      await f.enable();

      // Reject combining cursor + aroundTurnId.
      assert.equal((await f.request('GET', '/api/mobile/sessions/s1/history-page?cursor=t1&aroundTurnId=t2')).status, 400);

      // Active session history-page with aroundTurnId.
      const activePage = await f.request('GET', '/api/mobile/sessions/s1/history-page?aroundTurnId=turn-9&limit=12');
      assert.equal(activePage.status, 200);
      assert.equal(activePage.body.sessionId, 's1');
      assert.equal(activePage.body.supportsItemAnchors, true);
      const msgs = activePage.body.messages as JsonObject[];
      assert.equal(msgs.length, 2);
      assert.equal(msgs[1]!.uuid, 'u2');
      assert.equal('thinking' in msgs[1]!, false, 'compacted mobile page strips thinking blocks');

      // Archived session rejected without includeArchived=1, allowed with includeArchived=1.
      assert.equal((await f.request('GET', '/api/mobile/sessions/arch-1/history-page?aroundTurnId=turn-9')).status, 404);
      const archivedPage = await f.request('GET', '/api/mobile/sessions/arch-1/history-page?aroundTurnId=turn-9&includeArchived=1');
      assert.equal(archivedPage.status, 200);
      assert.equal(archivedPage.body.sessionId, 'arch-1');

      // WS session_history_page for archived hit.
      const client = await f.connect();
      await client.next('hello');
      client.socket.send(JSON.stringify({
        type: 'session_history_page',
        requestId: 'hp-1',
        sessionId: 'arch-1',
        aroundTurnId: 'turn-9',
        limit: 16,
        includeArchived: true,
      }));
      const wsPage = await client.next('action_result');
      assert.equal(wsPage.requestId, 'hp-1');
      assert.equal(wsPage.ok, true);
      assert.equal(wsPage.sessionId, 'arch-1');
      assert.equal((object(wsPage.result).messages as JsonObject[]).length, 2);
    } finally {
      await f.close();
    }
  });
}
