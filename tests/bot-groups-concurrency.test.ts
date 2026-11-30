import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotsService } from '../main/services/bots';
import { BotGroupsService } from '../main/services/bot-groups';
import {
  defaultBotGroupReplyMode,
  resolveBotGroupInitialAudience,
  type BotGroupPushEvent,
} from '../shared/bots';

function withTempEnv(run: (configRoot: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-bot-groups-concurrency-'));
  const prevConfig = process.env.KLAUS_CONFIG_DIR;
  const prevTest = process.env.KLAUS_TEST;
  process.env.KLAUS_CONFIG_DIR = dir;
  process.env.KLAUS_TEST = '1';
  return run(dir).finally(() => {
    if (prevConfig === undefined) delete process.env.KLAUS_CONFIG_DIR;
    else process.env.KLAUS_CONFIG_DIR = prevConfig;
    if (prevTest === undefined) delete process.env.KLAUS_TEST;
    else process.env.KLAUS_TEST = prevTest;
    rmSync(dir, { recursive: true, force: true });
  });
}

test('defaultBotGroupReplyMode and resolveBotGroupInitialAudience preserve member order for parallel wave execution', () => {
  assert.deepEqual(defaultBotGroupReplyMode(['bot-a', 'bot-b']), { kind: 'bot', botId: 'bot-a' });
  assert.deepEqual(defaultBotGroupReplyMode([]), { kind: 'all' });

  const meta = [
    { id: 'bot-a', name: 'Alpha' },
    { id: 'bot-b', name: 'Beta' },
    { id: 'bot-c', name: 'Gamma' },
  ];
  const allGroup = {
    members: meta.map(m => ({ botId: m.id, sessionId: `s-${m.id}`, joinedAt: 1 })),
    replyMode: { kind: 'all' as const },
  };
  assert.deepEqual(resolveBotGroupInitialAudience('Sync status', allGroup, meta, 2), ['bot-a', 'bot-b', 'bot-c']);
  assert.deepEqual(resolveBotGroupInitialAudience('@everyone Sync status', allGroup, meta, 5), ['bot-a', 'bot-b', 'bot-c']);
});

test('BotGroupsService defaults new groups to first Bot lead, streams wave turns concurrently without wiping sibling live text, supports per-Bot Stop, hides (pass), and quotes concurrent Wave-0 peers on follow-up turns', async () => {
  await withTempEnv(async configRoot => {
    let seq = 0;
    let fakeNow = 1_770_000_000_000;
    const pushedEvents: BotGroupPushEvent[] = [];
    const sentBySession = new Map<string, string[]>();
    let onSendHook: (sessionId: string, prompt: string) => void = () => {};

    const bots = new BotsService({
      configRoot,
      sessions: {
        async newSession() { return { id: `home-c-${++seq}` }; },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
      },
    });

    const { bot: leadBot } = await bots.create({ name: 'Lead Bot', tone: 'cobalt', glyph: 'bot' });
    const { bot: devBot } = await bots.create({ name: 'Dev Bot', tone: 'aurora', glyph: 'code', templateId: 'dev' });
    const { bot: videoBot } = await bots.create({ name: 'Video Bot', tone: 'ember', glyph: 'video', templateId: 'video' });

    let groups!: BotGroupsService;
    groups = new BotGroupsService({
      configRoot,
      now: () => (fakeNow += 100),
      listBots: () => bots.list().bots,
      getBot: id => bots.get(id),
      registerCoordinatorSession: (sessionId, botId) => bots.registerCoordinatorSession(sessionId, botId),
      async newSession() {
        return { id: `grp-conc-sess-${++seq}` };
      },
      async send(sessionId, prompt) {
        const list = sentBySession.get(sessionId) ?? [];
        list.push(prompt);
        sentBySession.set(sessionId, list);
        onSendHook(sessionId, prompt);
        return { ok: true };
      },
      async interrupt(sessionId) {
        queueMicrotask(() => {
          groups.observeChatEvents([{ sessionId, type: 'interrupted' }]);
        });
        return { ok: true };
      },
      async retireSession() { return { ok: true }; },
      isChineseLocale: () => true,
      isViewingGroup: () => true,
      emitGroupEvent: ev => pushedEvents.push(ev),
    });

    // 1. Omitting `replyMode` defaults to `{ kind: 'bot', botId: firstMember }` (first Bot leads).
    const { group: defaultLeadGroup } = await groups.create({
      name: 'Product Squad',
      botIds: [leadBot.id, devBot.id, videoBot.id],
    });
    assert.deepEqual(defaultLeadGroup.replyMode, { kind: 'bot', botId: leadBot.id });

    const roomMeta = groups.getRoom({ id: defaultLeadGroup.id }).group;
    const sessForBot = (botId: string) => roomMeta.members.find(m => m.botId === botId)!.sessionId;
    const leadSess = sessForBot(leadBot.id);
    const devSess = sessForBot(devBot.id);
    const videoSess = sessForBot(videoBot.id);

    // Unaddressed message wakes ONLY Lead Bot in Wave 0; when Lead Bot @mentions both Dev Bot and Video Bot,
    // Wave 1 launches BOTH specialists concurrently in parallel before either finishes!
    const wave1ConcurrentSessions: string[] = [];
    let releaseWave1: () => void = () => {};
    const wave1BothStarted = new Promise<void>(resolve => {
      releaseWave1 = () => {
        groups.observeChatEvents([
          { sessionId: devSess, type: 'message_complete', messageId: 'w1-dev', text: 'API contract ready.' },
          { sessionId: devSess, type: 'done' },
          { sessionId: videoSess, type: 'message_complete', messageId: 'w1-vid', text: 'Demo cut exported.' },
          { sessionId: videoSess, type: 'done' },
        ]);
      };
      onSendHook = sessionId => {
        if (sessionId === leadSess) {
          queueMicrotask(() => {
            groups.observeChatEvents([
              { sessionId: leadSess, type: 'message_complete', messageId: 'w0-lead', text: 'Splitting tasks: @Dev Bot check API and @Video Bot export demo.' },
              { sessionId: leadSess, type: 'done' },
            ]);
          });
          return;
        }
        wave1ConcurrentSessions.push(sessionId);
        if (wave1ConcurrentSessions.length === 2) {
          resolve();
        }
      };
    });

    await groups.sendMessage({ groupId: defaultLeadGroup.id, text: 'Prepare launch assets' });
    await wave1BothStarted;
    assert.deepEqual([...wave1ConcurrentSessions].sort(), [devSess, videoSess].sort());
    assert.deepEqual([...groups.getRoom({ id: defaultLeadGroup.id }).group.workingBotIds].sort(), [devBot.id, videoBot.id].sort());
    releaseWave1();
    await new Promise(resolve => setTimeout(resolve, 40));

    const msgAfterLeadRelay = groups.getRoom({ id: defaultLeadGroup.id }).messages[0]!;
    assert.equal(msgAfterLeadRelay.turns.length, 3);
    assert.ok(msgAfterLeadRelay.turns.every(t => t.status === 'done'));

    // 2. `@everyone` (3 Bots in Wave 0):
    //    - All 3 `send` calls fire concurrently;
    //    - Video Bot streams `(pa` -> `(pass)` and finishes FIRST while Dev Bot is mid-stream -> Dev Bot's live text stays intact in `room-updated` & `getRoom`;
    //    - Per-Bot `stop({ groupId, botId: leadBot.id })` stops ONLY Lead Bot (keeping its partial text) while Dev Bot finishes cleanly!
    const wave0Started: string[] = [];
    const allThreeStarted = new Promise<void>(resolve => {
      onSendHook = sessionId => {
        wave0Started.push(sessionId);
        if (wave0Started.length === 3) resolve();
      };
    });

    pushedEvents.length = 0;
    const broadcastRes = await groups.sendMessage({
      groupId: defaultLeadGroup.id,
      text: '@everyone Share your live status',
    });
    await allThreeStarted;
    assert.equal(wave0Started.length, 3);
    assert.deepEqual(
      [...groups.getRoom({ id: defaultLeadGroup.id }).group.workingBotIds].sort(),
      [leadBot.id, devBot.id, videoBot.id].sort(),
    );

    groups.observeChatEvents([
      { sessionId: devSess, type: 'text_delta', messageId: 'd1', text: 'Streaming live benchmark numbers: ' },
      { sessionId: leadSess, type: 'text_delta', messageId: 'l1', text: 'Drafting release checklist...' },
      { sessionId: videoSess, type: 'text_delta', messageId: 'v1', text: '(pa' },
    ]);

    const videoDeltas = pushedEvents.filter(
      (ev): ev is Extract<BotGroupPushEvent, { type: 'turn-delta' }> => ev.type === 'turn-delta' && ev.botId === videoBot.id,
    );
    assert.equal(videoDeltas.at(-1)?.text, '');

    pushedEvents.length = 0;
    groups.observeChatEvents([
      { sessionId: videoSess, type: 'text_delta', messageId: 'v1', text: 'ss)' },
      { sessionId: videoSess, type: 'done' },
    ]);
    await new Promise(resolve => setTimeout(resolve, 25));

    const roomUpdatedAfterPass = pushedEvents.find(
      (ev): ev is Extract<BotGroupPushEvent, { type: 'room-updated' }> =>
        ev.type === 'room-updated' && ev.message?.id === broadcastRes.message.id,
    );
    assert.ok(roomUpdatedAfterPass, 'expected room-updated when Video Bot settled as passed');
    assert.equal(
      roomUpdatedAfterPass!.message!.turns.find(t => t.botId === videoBot.id)?.status,
      'passed',
    );
    assert.equal(
      roomUpdatedAfterPass!.message!.turns.find(t => t.botId === devBot.id)?.text,
      'Streaming live benchmark numbers:',
    );
    assert.equal(
      groups.getRoom({ id: defaultLeadGroup.id }).messages
        .find(m => m.id === broadcastRes.message.id)!
        .turns.find(t => t.botId === devBot.id)?.text,
      'Streaming live benchmark numbers:',
    );

    await groups.stop({ groupId: defaultLeadGroup.id, botId: leadBot.id });
    const midRoom = groups.getRoom({ id: defaultLeadGroup.id }).messages.find(m => m.id === broadcastRes.message.id)!;
    assert.equal(midRoom.turns.find(t => t.botId === leadBot.id)?.status, 'stopped');
    assert.equal(midRoom.turns.find(t => t.botId === leadBot.id)?.text, 'Drafting release checklist...');
    assert.equal(midRoom.turns.find(t => t.botId === devBot.id)?.status, 'streaming');
    assert.equal(midRoom.turns.find(t => t.botId === devBot.id)?.text, 'Streaming live benchmark numbers:');

    groups.observeChatEvents([
      { sessionId: devSess, type: 'text_delta', messageId: 'd1', text: 'p95 = 18ms.' },
      { sessionId: devSess, type: 'done' },
    ]);
    await new Promise(resolve => setTimeout(resolve, 30));

    const settledBroadcast = groups.getRoom({ id: defaultLeadGroup.id }).messages.find(m => m.id === broadcastRes.message.id)!;
    assert.equal(settledBroadcast.turns.find(t => t.botId === videoBot.id)?.status, 'passed');
    assert.equal(settledBroadcast.turns.find(t => t.botId === leadBot.id)?.status, 'stopped');
    assert.equal(settledBroadcast.turns.find(t => t.botId === devBot.id)?.status, 'done');
    assert.equal(settledBroadcast.turns.find(t => t.botId === devBot.id)?.text, 'Streaming live benchmark numbers: p95 = 18ms.');

    // 3. Concurrent Wave-0 peers (`@Lead Bot @Dev Bot`) quote each other's parallel Wave-0 answer on the NEXT message
    //    without re-quoting the earlier owner prompt!
    onSendHook = sessionId => {
      queueMicrotask(() => {
        if (sessionId === leadSess) {
          groups.observeChatEvents([
            { sessionId, type: 'message_complete', messageId: 'p-lead', text: 'CONCURRENT_WAVE0_LEAD_PROPOSAL_42' },
            { sessionId, type: 'done' },
          ]);
        } else if (sessionId === devSess) {
          groups.observeChatEvents([
            { sessionId, type: 'message_complete', messageId: 'p-dev', text: 'CONCURRENT_WAVE0_DEV_SCHEMA_99' },
            { sessionId, type: 'done' },
          ]);
        }
      });
    };

    await groups.sendMessage({
      groupId: defaultLeadGroup.id,
      text: '@Lead Bot @Dev Bot propose v2 architecture',
    });
    await new Promise(resolve => setTimeout(resolve, 40));

    onSendHook = sessionId => {
      queueMicrotask(() => {
        groups.observeChatEvents([
          { sessionId, type: 'message_complete', messageId: 'followup', text: 'Merged proposal 42 into schema.' },
          { sessionId, type: 'done' },
        ]);
      });
    };

    await groups.sendMessage({
      groupId: defaultLeadGroup.id,
      text: '@Dev Bot integrate Lead Bot proposal now',
    });
    await new Promise(resolve => setTimeout(resolve, 40));

    const latestDevPrompt = sentBySession.get(devSess)!.at(-1)!;
    assert.match(latestDevPrompt, /CONCURRENT_WAVE0_LEAD_PROPOSAL_42/);
    assert.doesNotMatch(latestDevPrompt, /propose v2 architecture/);

    await groups.close();
    await bots.close();
  });
});
