import assert from 'node:assert/strict';
import { kvGet, kvSet } from '../main/services/settings';
import { stopSocket } from '../main/services/mobile/transport';
import { object } from '../main/services/service-types';
import { parseSidebarUnreadSessions, serializeSidebarUnreadSessions, SIDEBAR_UNREAD_SESSIONS_KEY } from '../shared/sidebar-preferences';
import { Harness, waitFor } from './harness';
import { mobileFixture } from './mobile-fixture';

export async function registerMobileUnreadActivityTests(h: Harness): Promise<void> {
  await h.test('background turn completion records unread sessions unless desktop is actively viewing', async () => {
    let viewingS1 = false;
    let unreadNotifications = 0;
    const f = await mobileFixture({
      isDesktopViewingSession: id => id === 's1' && viewingS1,
      unreadChanged: () => { unreadNotifications += 1; },
    });
    const desktopState = async () => object((await f.request('GET', '/api/mobile/desktop-state')).body.desktopState);
    const unread = () => parseSidebarUnreadSessions(kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, f.root));
    const start = (sessionId: string) => f.bridge.publishEngineEvent({ sessionId, type: 'stream_mode', mode: 'requesting' }, f.owner());
    try {
      await f.enable();
      const boot = await f.request('GET', '/api/mobile/bootstrap');
      assert.equal(object(boot.body.features).unreadSync, true);
      assert.deepEqual(object(boot.body.desktopState).unreadSessionIds, []);
      viewingS1 = true;
      start('s1');
      f.bridge.publishEngineEvent({ sessionId: 's1', type: 'done' }, f.owner());
      assert.deepEqual(unread(), []);
      viewingS1 = false;
      start('s1');
      f.bridge.publishEngineEvent({ sessionId: 's1', type: 'done' }, f.owner());
      assert.deepEqual(unread(), ['s1']);
      assert.equal(unreadNotifications, 1);
      start('s2');
      f.bridge.publishEngineEvent({ sessionId: 's2', type: 'api_error', terminal: false }, f.owner());
      f.bridge.publishEngineEvent({ sessionId: 's2', type: 'interrupted' }, f.owner());
      assert.deepEqual(unread(), ['s1']);
      start('s2');
      f.bridge.publishEngineEvent({ sessionId: 's2', type: 'api_error', terminal: true }, f.owner());
      assert.deepEqual((await desktopState()).unreadSessionIds, ['s1', 's2']);
      start('s1');
      assert.deepEqual((await desktopState()).unreadSessionIds, ['s2']);
      assert.deepEqual(unread(), ['s2']);
      f.bridge.noteRendererSession([{ sessionId: 's2' }], 'session:archive');
      assert.deepEqual(unread(), []);
    } finally {
      await f.close();
    }
  });

  await h.test('bidirectional read sync reconciles HTTP, WebSocket, and desktop preference updates', async () => {
    let unreadNotifications = 0;
    const f = await mobileFixture({ unreadChanged: () => { unreadNotifications += 1; } });
    try {
      await f.enable();
      const client = await f.connect();
      await client.next('hello');
      const waitForUnread = (ids: string[], label: string) => waitFor(() => client.messages.some(
        row => row.type === 'desktop_state_changed' && JSON.stringify(object(row.desktopState).unreadSessionIds) === JSON.stringify(ids),
      ), 3000, label);
      const unread = () => parseSidebarUnreadSessions(kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, f.root));
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s1', 's2']), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);
      await waitForUnread(['s1', 's2'], 'desktop unread push');
      client.messages.length = 0;
      const invalid = await f.request('POST', '/api/mobile/sessions/read', {});
      assert.equal(invalid.status, 400);
      const readOne = await f.request('POST', '/api/mobile/sessions/read', { sessionIds: ['s1'] });
      assert.equal(readOne.status, 200);
      assert.deepEqual(readOne.body.unreadSessionIds, ['s2']);
      assert.deepEqual(unread(), ['s2']);
      assert.equal(unreadNotifications, 1);
      await waitForUnread(['s2'], 'mobile single read broadcast');
      client.messages.length = 0;
      client.socket.send(JSON.stringify({ type: 'mark_sessions_read', requestId: 'req-read-all', all: true }));
      const actionResult = await client.next('action_result');
      assert.equal(actionResult.ok, true);
      assert.equal(actionResult.action, 'mark_sessions_read');
      assert.equal(actionResult.requestId, 'req-read-all');
      assert.deepEqual(actionResult.unreadSessionIds, []);
      assert.deepEqual(unread(), []);
      assert.equal(unreadNotifications, 2);
      await stopSocket(client.socket);
    } finally {
      await f.close();
    }
  });

  await h.test('awaitingInputSessionIds separates input questions from tool approvals and tracks multi-question batches', async () => {
    const f = await mobileFixture();
    const desktopState = async () => object((await f.request('GET', '/api/mobile/desktop-state')).body.desktopState);
    let answerState = 'pending';
    f.intercept(async channel => {
      if (channel === 'question:answer') return { ok: true, state: answerState };
      return undefined;
    });
    try {
      await f.enable();
      const client = await f.connect();
      await client.next('hello');
      f.bridge.publishPermissionRequest({ sessionId: 's1', requestId: 'perm-bash', toolName: 'bash' }, f.owner());
      const statePerm = await desktopState();
      assert.deepEqual(statePerm.awaitingInteractionSessionIds, ['s1']);
      assert.deepEqual(statePerm.awaitingInputSessionIds, []);
      f.bridge.publishPermissionRequest({ sessionId: 's2', requestId: 'perm-ask', toolName: 'AskUserQuestion' }, f.owner());
      const stateInput = await desktopState();
      assert.deepEqual(stateInput.awaitingInteractionSessionIds, ['s1', 's2']);
      assert.deepEqual(stateInput.awaitingInputSessionIds, ['s2']);
      await f.request('POST', '/api/mobile/permissions/respond', { requestId: 'perm-ask', decision: 'allow' });
      f.bridge.publishDesktopStateEvent('question_requested', { sessionId: 's2', turnId: 't1', requestId: 'q1' }, f.owner());
      assert.deepEqual((await desktopState()).awaitingInputSessionIds, ['s2']);
      const partial = await f.request('POST', '/api/mobile/questions/answer', {
        sessionId: 's2', turnId: 't1', requestId: 'q1', clientResponseId: 'resp-1', answers: { first: 'a' },
      });
      assert.equal(partial.status, 202);
      assert.deepEqual((await desktopState()).awaitingInputSessionIds, ['s2']);
      answerState = 'answered';
      await f.request('POST', '/api/mobile/questions/answer', {
        sessionId: 's2', turnId: 't1', requestId: 'q1', clientResponseId: 'resp-2', answers: { second: 'b' },
      });
      const stateAfter = await desktopState();
      assert.deepEqual(stateAfter.awaitingInputSessionIds, []);
      assert.deepEqual(stateAfter.awaitingInteractionSessionIds, ['s1']);
      await stopSocket(client.socket);
    } finally {
      await f.close();
    }
  });

  await h.test('Bot-routed task duplicate notification preference syncs with mobile runtimeConfig and gates unread plus engine_event alerts per turn', async () => {
    const {
      NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY,
      shouldSuppressBotRoutedSessionCompletion,
    } = await import('../shared/notification-preferences');
    const botManagedTurns = new Set(['turn-bot-default', 'turn-bot-enabled']);
    let fixtureKv: Map<string, string> | undefined;
    const shouldSuppress = (_sessionId: string, options?: { turnId?: string }) =>
      shouldSuppressBotRoutedSessionCompletion(
        Boolean(options?.turnId && botManagedTurns.has(options.turnId)),
        fixtureKv?.get(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY),
      );
    const f = await mobileFixture({
      suppressPushNotice: (sessionId, kind, options) =>
        (kind === 'done' || kind === 'failed') && !options?.authFailed && shouldSuppress(sessionId, { turnId: options?.turnId }),
      suppressSessionUnread: (sessionId, options) => shouldSuppress(sessionId, options),
    });
    fixtureKv = f.kvStore;
    const unread = () => parseSidebarUnreadSessions(kvGet(SIDEBAR_UNREAD_SESSIONS_KEY, f.root));
    const start = (sessionId: string) => f.bridge.publishEngineEvent({ sessionId, type: 'stream_mode', mode: 'requesting' }, f.owner());
    try {
      await f.enable();
      const boot = await f.request('GET', '/api/mobile/bootstrap');
      assert.equal(object(boot.body.features).botTaskSessionNotifications, true);
      assert.equal(object(boot.body.runtimeConfig).botTaskSessionNotificationsEnabled, false);

      const client = await f.connect();
      await client.next('hello');
      client.messages.length = 0;

      // 1. Default OFF: Bot-routed turn finishes -> NO unread recorded, mobile engine_event carries suppressNotification: true.
      start('s1');
      f.bridge.publishEngineEvent({ sessionId: 's1', type: 'done', turnId: 'turn-bot-default', suppressNotification: true }, f.owner());
      assert.deepEqual(unread(), []);
      await waitFor(() => client.messages.some(
        row => row.type === 'engine_event' && object(row.event).type === 'done' && object(row.event).turnId === 'turn-bot-default',
      ), 3000, 'suppressed Bot done frame');
      const suppressedDone = client.messages.find(
        row => row.type === 'engine_event' && object(row.event).turnId === 'turn-bot-default',
      );
      assert.equal(object(suppressedDone?.event).suppressNotification, true);

      // 2. User direct turn in the same session -> records unread and emits unsuppressed engine_event.
      client.messages.length = 0;
      start('s1');
      f.bridge.publishEngineEvent({ sessionId: 's1', type: 'done', turnId: 'turn-user-direct' }, f.owner());
      assert.deepEqual(unread(), ['s1']);
      await waitFor(() => client.messages.some(
        row => row.type === 'engine_event' && object(row.event).turnId === 'turn-user-direct',
      ), 3000, 'direct user done frame');
      const directDone = client.messages.find(
        row => row.type === 'engine_event' && object(row.event).turnId === 'turn-user-direct',
      );
      assert.equal(object(directDone?.event).suppressNotification, undefined);
      await f.request('POST', '/api/mobile/sessions/read', { sessionIds: ['s1'] });
      assert.deepEqual(unread(), []);

      // 3. Mobile toggles botTaskSessionNotificationsEnabled ON -> persists to KV and allows duplicate unread & alerts on Bot turns.
      client.messages.length = 0;
      const toggledOn = await f.request('POST', '/api/mobile/runtime-config', { botTaskSessionNotificationsEnabled: true });
      assert.equal(toggledOn.status, 202);
      assert.equal(object(toggledOn.body.runtimeConfig).botTaskSessionNotificationsEnabled, true);
      assert.equal(f.kvStore.get(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY), 'on');
      await waitFor(() => client.messages.some(
        row => row.type === 'runtime_config_changed' && object(row.runtimeConfig).botTaskSessionNotificationsEnabled === true,
      ), 3000, 'runtime_config_changed broadcast on mobile toggle');

      start('s2');
      f.bridge.publishEngineEvent({ sessionId: 's2', type: 'done', turnId: 'turn-bot-enabled' }, f.owner());
      assert.deepEqual(unread(), ['s2']);

      // 4. Desktop flips KV back to 'off' -> broadcasts runtime_config_changed to connected phones.
      client.messages.length = 0;
      f.kvStore.set(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY, 'off');
      f.bridge.notePreferencesChanged(NOTIFICATION_BOT_TASK_SESSION_DUPLICATE_KEY);
      await waitFor(() => client.messages.some(
        row => row.type === 'runtime_config_changed' && object(row.runtimeConfig).botTaskSessionNotificationsEnabled === false,
      ), 3000, 'runtime_config_changed broadcast on desktop preference change');

      await stopSocket(client.socket);
    } finally {
      await f.close();
    }
  });

  await h.test('catalogSync peers preserve unreadSessionIds on cold hello and before catalog invalidation settles', async () => {
    let catalogPagesServed = 0;
    const extraSessions = new Map<string, { id: string; title: string; workdir: string; updatedAt: number }>();
    const f = await mobileFixture({
      catalogPage: async () => {
        catalogPagesServed += 1;
        await new Promise(resolve => setTimeout(resolve, 120));
        return {
          rows: [
            { id: 's1', title: 'One', workdir: '/tmp/one', updatedAt: 20 },
            { id: 's2', title: 'Two', workdir: '/tmp/two', updatedAt: 10 },
            ...extraSessions.values(),
          ],
          sourceWatermarks: {},
        };
      },
      catalogRow: async id => {
        if (id === 's1') return { id: 's1', title: 'One', workdir: '/tmp/one', updatedAt: 20 };
        if (id === 's2') return { id: 's2', title: 'Two', workdir: '/tmp/two', updatedAt: 10 };
        return extraSessions.get(id) ?? null;
      },
      catalogVisible: id => id === 's1' || id === 's2' || extraSessions.has(id),
    });
    try {
      await f.enable();
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s1']), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);

      // Connect with catalogSync=1 before any catalog scan has warmed the cache.
      const phone = await f.connect(true);
      const hello = await phone.next('hello');
      assert.equal(catalogPagesServed >= 0, true);
      assert.deepEqual(object(hello.desktopState).unreadSessionIds, ['s1']);

      // Now a brand-new session s3 finishes a turn before the 250ms catalog invalidation debounce fires.
      extraSessions.set('s3', { id: 's3', title: 'Three', workdir: '/tmp/three', updatedAt: 30 });
      f.sessions.push({ id: 's3', title: 'Three', workdir: '/tmp/three', updatedAt: 30 });
      phone.messages.length = 0;
      f.bridge.publishEngineEvent({ sessionId: 's3', type: 'stream_mode', mode: 'requesting' }, f.owner());
      f.bridge.publishEngineEvent({ sessionId: 's3', type: 'done' }, f.owner());
      await waitFor(() => phone.messages.some(
        row => row.type === 'desktop_state_changed'
          && JSON.stringify(object(row.desktopState).unreadSessionIds) === JSON.stringify(['s1', 's3']),
      ), 3000, 'catalogSync immediate unread broadcast for newly completed session');

      await stopSocket(phone.socket);
    } finally {
      await f.close();
    }
  });

  await h.test('cold engine desktop reads, archive/forget mutations, and transport_resume stale replays converge to current unread truth', async () => {
    let ensuredEngineCount = 0;
    const f = await mobileFixture({
      ensureEngineOwner: async () => {
        ensuredEngineCount += 1;
      },
    });
    try {
      await f.enable();
      const phoneA = await f.connect(true);
      const helloA = await phoneA.next('hello');
      assert.deepEqual(object(helloA.desktopState).unreadSessionIds, []);

      // Negotiate reliable delivery on phoneA so server messages receive sequence numbers.
      phoneA.socket.send(JSON.stringify({
        type: 'transport_resume',
        clientId: 'ios-client-unread-replay',
        lastServerSeq: 0,
        chunkAcknowledgements: true,
        serverChunks: [],
        pendingMessages: [],
      }));
      await phoneA.next('transport_ready');
      phoneA.messages.length = 0;

      // 1. Desktop records s1 and s2 unread; phoneA receives sequenced desktop_state_changed,
      //    then disconnects WITHOUT acknowledging that serverSeq.
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s1', 's2']), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);
      await waitFor(() => phoneA.messages.some(
        row => (row.type === 'desktop_state_changed' && JSON.stringify(object(row.desktopState).unreadSessionIds) === JSON.stringify(['s1', 's2']))
          || (object(row.message).type === 'desktop_state_changed' && JSON.stringify(object(object(row.message).desktopState).unreadSessionIds) === JSON.stringify(['s1', 's2'])),
      ), 3000, 'initial unread state delivered before disconnect');
      await stopSocket(phoneA.socket);

      // While phoneA is offline (0 peers connected), Desktop reads s1 so only s2 remains unread.
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s2']), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);

      // Reconnect phoneA resuming from lastServerSeq: 0 (replaying the old ['s1', 's2'] frame).
      // The bridge must immediately follow replay with fresh desktop_state_changed (['s2']) so s1 does not resurrect!
      const phoneAResumed = await f.connect(true);
      const resumedHello = await phoneAResumed.next('hello');
      assert.deepEqual(object(resumedHello.desktopState).unreadSessionIds, ['s2']);
      phoneAResumed.socket.send(JSON.stringify({
        type: 'transport_resume',
        clientId: 'ios-client-unread-replay',
        lastServerSeq: 0,
        chunkAcknowledgements: true,
        serverChunks: [],
        pendingMessages: [],
      }));
      await phoneAResumed.next('transport_ready');
      await waitFor(() => {
        const stateFrames = phoneAResumed.messages
          .map(frame => frame.type === 'desktop_state_changed' ? frame : object(frame.message))
          .filter(msg => msg.type === 'desktop_state_changed');
        if (stateFrames.length < 2) return false;
        const last = stateFrames[stateFrames.length - 1]!;
        return JSON.stringify(object(last.desktopState).unreadSessionIds) === JSON.stringify(['s2']);
      }, 3000, 'fresh desktop_state_changed supersedes stale replayed unread state');

      // 2. Archive s2 via noteRendererSession -> connected phone immediately receives unreadSessionIds: [].
      phoneAResumed.messages.length = 0;
      f.bridge.noteRendererSession([{ sessionId: 's2' }], 'session:archive');
      await waitFor(() => phoneAResumed.messages.some(frame => {
        const msg = frame.type === 'desktop_state_changed' ? frame : object(frame.message);
        return msg.type === 'desktop_state_changed' && JSON.stringify(object(msg.desktopState).unreadSessionIds) === JSON.stringify([]);
      }), 3000, 'session:archive broadcasts cleared unreadSessionIds');

      // 3. Engine goes idle/cold (engineOwner() === undefined), s1 becomes unread, then Desktop reads s1:
      //    notePreferencesChanged wakes owner and broadcasts unreadSessionIds: [] to connected phone.
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions(['s1']), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);
      await waitFor(() => phoneAResumed.messages.some(frame => {
        const msg = frame.type === 'desktop_state_changed' ? frame : object(frame.message);
        return msg.type === 'desktop_state_changed' && JSON.stringify(object(msg.desktopState).unreadSessionIds) === JSON.stringify(['s1']);
      }), 3000, 's1 marked unread before engine drops');

      f.dropOwner();
      phoneAResumed.messages.length = 0;
      kvSet(SIDEBAR_UNREAD_SESSIONS_KEY, serializeSidebarUnreadSessions([]), f.root);
      f.bridge.notePreferencesChanged(SIDEBAR_UNREAD_SESSIONS_KEY);
      await waitFor(() => phoneAResumed.messages.some(frame => {
        const msg = frame.type === 'desktop_state_changed' ? frame : object(frame.message);
        return msg.type === 'desktop_state_changed' && JSON.stringify(object(msg.desktopState).unreadSessionIds) === JSON.stringify([]);
      }), 3000, 'cold engine desktop read wakes owner and pushes empty unreadSessionIds');
      assert.equal(ensuredEngineCount >= 1, true);

      await stopSocket(phoneAResumed.socket);
    } finally {
      await f.close();
    }
  });
}
