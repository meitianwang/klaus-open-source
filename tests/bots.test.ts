import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotsService } from '../main/services/bots';
import { BotLookAroundService } from '../main/services/bot-look-around';
import { BotGroupsService } from '../main/services/bot-groups';
import { ChannelTurns } from '../main/services/channels/turns';
import { kvSet } from '../main/services/settings';
import { SIDEBAR_PROMOTE_ON_REPLY_KEY } from '../shared/sidebar-preferences';
import {
  BOT_GROUP_MAX_MEMBER_TURNS,
  computeBotAvatarCropGeometry,
  computeDueLookAroundSlot,
  computeNextLookAroundSlot,
  resolveBotGroupInitialAudience,
  type BotGroupPushEvent,
} from '../shared/bots';
import type { DelegationDeliveryRequest } from '../main/sessions/service';

function withTempEnv(run: (configRoot: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-bots-service-'));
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

test('BotsService seeds one default peer Bot once and never resurrects it after full deletion', async () => {
  await withTempEnv(async configRoot => {
    const createdSessions: Array<{ id: string; localWorkdir?: string; title?: string; hostMetadata?: Record<string, unknown> }> = [];
    const renamedSessions: Array<{ id: string; title: string }> = [];
    const retiredSessions: string[] = [];
    const deliveries: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
    let seq = 0;

    const createService = () => new BotsService({
      configRoot,
      sessions: {
        async newSession(options) {
          const id = `bot-home-${++seq}`;
          createdSessions.push({ id, ...options });
          return { id };
        },
        async rename(id, title) {
          renamedSessions.push({ id, title });
          return null;
        },
        async retireSession(id) {
          retiredSessions.push(id);
          return null;
        },
        async deliverDelegation(targetId, request) {
          deliveries.push({ targetId, request });
          return { ok: true, route: 'turn', archived: false, overridesApplied: false };
        },
      },
    });

    const service = createService();
    const initial = service.list();
    assert.equal(initial.bots.length, 1);
    assert.equal(initial.bots[0]?.id, 'default');
    assert.equal(initial.bots[0]?.tone, 'slate');

    // Create specialist peer Bots, reorder them, verify localWorkdir isolation, and check unrestricted attribution.
    const { bot: devBot } = await service.create({
      name: 'Dev Bot',
      description: 'Coordinates repository implementation and verification chats.',
      tone: 'cobalt',
      glyph: 'code',
      soulMarkdown: '# Dev Bot\nCoordinate repository tasks cleanly.',
      skills: ['push-code'],
      autonomy: 'ask',
      templateId: 'dev',
    });
    assert.ok(devBot.homeSessionId);
    assert.equal(createdSessions[0]?.localWorkdir, join(configRoot, 'bots', devBot.id));
    assert.equal(createdSessions[0]?.hostMetadata?.threadSource, 'bot');

    const { bot: videoBot } = await service.create({
      name: 'Video Bot',
      description: 'Coordinates editing and voiceover sessions.',
      tone: 'coral',
      glyph: 'film',
      soulMarkdown: '# Video Bot\nCoordinate timeline and script chats.',
      skills: ['video-editing'],
      autonomy: 'auto',
      templateId: 'video',
    });

    const reordered = service.reorder({ order: [videoBot.id, devBot.id, 'default'] });
    assert.deepEqual(reordered.bots.map(b => b.id), [videoBot.id, devBot.id, 'default']);

    // Attribution carries peer Bot identity without any project allowlist barrier.
    const attribution = service.attributionForCaller(devBot.homeSessionId!);
    assert.deepEqual(attribution, {
      botId: devBot.id,
      botName: 'Dev Bot',
      botTone: 'cobalt',
      botGlyph: 'code',
    });

    // Isolated Bot MEMORY.md read/write and context note injection.
    service.writeMemory({
      id: devBot.id,
      memoryMarkdown: '- Prefer isolated git worktrees for parallel tasks.',
    });
    const memSnap = service.readMemory({ id: devBot.id });
    assert.match(memSnap.memoryMarkdown, /Prefer isolated git worktrees/);

    const note = service.contextNoteForSession(devBot.homeSessionId!);
    assert.ok(note);
    assert.match(note, /Dev Bot/);
    assert.match(note, /Video Bot/);

    // Pure filesystem home-session lookup resolves both sessionId and botDir without SQLite.
    assert.deepEqual(service.resolveHomeSession(devBot.homeSessionId!, null), { botId: devBot.id });
    assert.deepEqual(service.resolveHomeSession('unindexed-session', videoBot.botDir), { botId: videoBot.id });
    assert.equal(service.resolveHomeSession('regular-project-session', '/Users/example/workspace/app'), null);

    // Peer-to-peer single-hop collaboration routes to target Bot's home session.
    const toolRes = await service.executeSendMessageToBot(
      {
        botId: videoBot.id,
        prompt: 'Please cut the demo clip for the new release.',
      },
      devBot.homeSessionId!,
      () => {},
    );
    assert.equal((toolRes as { success?: boolean }).success, true);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]?.targetId, videoBot.homeSessionId);

    // Renaming updates both Bot config and home session title.
    const { bot: updated } = await service.update({ id: devBot.id, name: 'Engineering Bot' });
    assert.equal(updated.name, 'Engineering Bot');
    assert.ok(renamedSessions.some(item => item.id === devBot.homeSessionId && item.title === 'Engineering Bot'));

    // Deleting every Bot leaves an empty list and a second service boot does NOT re-seed default.
    for (const item of [...service.list().bots]) {
      await service.delete({ id: item.id });
      assert.equal(existsSync(join(configRoot, 'bots', item.id)), false);
    }
    assert.equal(service.list().bots.length, 0);

    const rebooted = createService();
    assert.equal(rebooted.list().bots.length, 0);
  });
});

test('BotsService enforces pause gates, work item lifecycle, channel preemption, and per-Bot connector isolation', async () => {
  await withTempEnv(async configRoot => {
    const deliveries: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
    let seq = 0;

    const service = new BotsService({
      configRoot,
      sessions: {
        async newSession() {
          return { id: `bot-home-${++seq}` };
        },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation(targetId: string, request: DelegationDeliveryRequest) {
          deliveries.push({ targetId, request });
          return { ok: true, route: 'turn', archived: false, overridesApplied: false };
        },
      },
    });

    const { bot: opsBot } = await service.create({
      name: 'Ops Bot',
      tone: 'forest',
      glyph: 'terminal',
      templateId: 'ops',
    });
    const { bot: devBot } = await service.create({
      name: 'Dev Bot',
      tone: 'cobalt',
      glyph: 'code',
      templateId: 'dev',
    });

    // 1. Channel binding enforces single-Bot ownership and preempts previous owner.
    await service.update({ id: opsBot.id, boundChannels: ['feishu', 'telegram'] });
    assert.equal(service.botByBoundChannel('feishu')?.id, opsBot.id);
    await service.update({ id: devBot.id, boundChannels: ['feishu'] });
    assert.equal(service.botByBoundChannel('feishu')?.id, devBot.id);
    assert.deepEqual(service.get(opsBot.id)?.boundChannels, ['telegram']);

    // 2. Dispatched threads auto-create tracked work items and inherit per-Bot connector restrictions.
    service.recordDispatchedThread(opsBot.id, {
      threadId: 'dispatched-ops-1',
      title: 'Check cluster logs',
      prompt: 'Inspect recent error spikes',
    });
    const tracked = service.listItems(opsBot.id)[0];
    assert.equal(tracked?.status, 'working');
    assert.deepEqual(tracked?.linkedSessionIds, ['dispatched-ops-1']);

    assert.equal(service.isConnectorAllowedForSession(opsBot.homeSessionId!, 'apple_calendar'), true);
    await service.setConnectorForBot({ botId: opsBot.id, connectorId: 'apple_calendar', enabled: false });
    assert.equal(service.isConnectorAllowedForSession(opsBot.homeSessionId!, 'apple_calendar'), false);
    assert.equal(service.isConnectorAllowedForSession('dispatched-ops-1', 'apple_calendar'), false);
    assert.equal(service.isConnectorAllowedForSession(devBot.homeSessionId!, 'apple_calendar'), true);
    assert.equal(service.isConnectorAllowedForSession('regular-chat-1', 'apple_calendar'), true);

    // 3. Worker chat events transition tracked work items on terminal error and completion.
    service.observeChatEvents([
      { sessionId: 'dispatched-ops-1', type: 'api_error', terminal: true, error: 'SSH gateway timed out' },
    ]);
    assert.equal(service.listItems(opsBot.id)[0]?.status, 'needs_you');
    assert.match(service.listItems(opsBot.id)[0]?.question ?? '', /SSH gateway timed out/);

    service.upsertItem({ botId: opsBot.id, id: tracked!.id, status: 'working' });
    service.observeChatEvents([
      { sessionId: 'dispatched-ops-1', type: 'done' },
    ]);
    assert.equal(service.listItems(opsBot.id)[0]?.status, 'done');

    // 4. Bot-managed item tool (`bot_manage_item`) lets the Bot raise and update `needs_you` items.
    const manageRes = await service.executeManageItemTool(
      {
        action: 'upsert',
        title: 'Approve staging deploy',
        status: 'needs_you',
        question: 'Deploy v0.7.31 to staging now?',
      },
      opsBot.homeSessionId!,
      () => {},
    );
    assert.equal((manageRes as { success?: boolean }).success, true);
    const itemsAfterTool = service.listItems(opsBot.id);
    assert.ok(itemsAfterTool.some(i => i.title === 'Approve staging deploy' && i.status === 'needs_you'));
    const promptNote = service.contextNoteForSession(opsBot.homeSessionId!) ?? '';
    assert.match(promptNote, /Approve staging deploy/);

    // 5. Failed scheduled runs raise a `needs_you` item; succeeded runs resolve it.
    service.onAutomationRunSettled(opsBot.id, {
      taskId: 'cron-nightly',
      taskName: 'Nightly health check',
      sessionId: 'cron-session-1',
      status: 'failed',
      error: 'Disk usage exceeded 92%',
    });
    const cronItem = service.listItems(opsBot.id).find(i => i.linkedAutomationIds.includes('cron-nightly'));
    assert.equal(cronItem?.status, 'needs_you');

    service.onAutomationRunSettled(opsBot.id, {
      taskId: 'cron-nightly',
      taskName: 'Nightly health check',
      sessionId: 'cron-session-2',
      status: 'success',
      error: null,
    });
    assert.equal(
      service.listItems(opsBot.id).find(i => i.linkedAutomationIds.includes('cron-nightly'))?.status,
      'done',
    );

    // 6. Pausing a Bot rejects peer Bot wakeups (`send_message_to_bot`) until resumed.
    await service.update({ id: opsBot.id, paused: true });
    assert.equal(service.get(opsBot.id)?.paused, true);
    const blockedRes = await service.executeSendMessageToBot(
      { botId: opsBot.id, prompt: 'Check staging logs please.' },
      devBot.homeSessionId!,
      () => {},
    );
    assert.equal((blockedRes as { success?: boolean }).success, false);
    assert.equal(deliveries.length, 0);

    await service.update({ id: opsBot.id, paused: false });
    const resumedRes = await service.executeSendMessageToBot(
      { botId: opsBot.id, prompt: 'Check staging logs please.' },
      devBot.homeSessionId!,
      () => {},
    );
    assert.equal((resumedRes as { success?: boolean }).success, true);
    assert.equal(deliveries.length, 1);

    // 7. Reply-driven promotion (`sidebar.promote_on_reply`) promotes the replying Bot when on,
    //    and preserves Bot order while still advancing `updatedAt` when off.
    service.reorder({ order: ['default', opsBot.id, devBot.id] });
    assert.deepEqual(service.list().order, ['default', opsBot.id, devBot.id]);

    const t1 = Date.now() + 10_000;
    assert.equal(service.onSessionReplyCompleted(devBot.homeSessionId!, t1), true);
    assert.deepEqual(service.list().order, [devBot.id, 'default', opsBot.id]);
    assert.equal(service.get(devBot.id)?.updatedAt, t1);

    kvSet(SIDEBAR_PROMOTE_ON_REPLY_KEY, 'off', configRoot);
    const t2 = t1 + 10_000;
    assert.equal(service.onSessionReplyCompleted(opsBot.homeSessionId!, t2), false);
    assert.deepEqual(service.list().order, [devBot.id, 'default', opsBot.id]);
    assert.equal(service.get(opsBot.id)?.updatedAt, t2);

    kvSet(SIDEBAR_PROMOTE_ON_REPLY_KEY, 'on', configRoot);
    const t3 = t2 + 10_000;
    assert.equal(service.onSessionReplyCompleted(opsBot.homeSessionId!, t3), true);
    assert.deepEqual(service.list().order, [opsBot.id, devBot.id, 'default']);
  });
});

test('ChannelTurns routes Bot direct messages to homeSessionId and isolates Bot group conversations', async () => {
  await withTempEnv(async configRoot => {
    const channelRows = new Map<string, { id: string; localWorkdir?: string; hostMetadata?: Record<string, any> }>();
    const sentPayloads = new Map<string, Record<string, any>>();
    const boundCoordinators: Array<{ sessionId: string; botId: string }> = [];
    let seq = 0;

    const service = new BotsService({
      configRoot,
      sessions: {
        async newSession() { return { id: `home-${++seq}` }; },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
      },
    });
    const { bot: opsBot } = await service.create({ name: 'Ops Bot', templateId: 'ops' });

    const turns = new ChannelTurns({
      sessions: {
        async channelThread(sessionKey) {
          return channelRows.get(sessionKey) as any;
        },
        async newSession(options) {
          const id = `ch-session-${++seq}`;
          const sourceKey = String((options?.hostMetadata as any)?.channel?.sourceSessionKey ?? '');
          const row = { id, localWorkdir: options?.localWorkdir, hostMetadata: options?.hostMetadata as Record<string, any> };
          if (sourceKey) channelRows.set(sourceKey, row);
          return row as any;
        },
        async setArchived() { return { ok: true }; },
        async sendAndWait(id, payload) {
          sentPayloads.set(id, payload as Record<string, any>);
          return { reply: `handled-by:${id}` };
        },
      },
      resolveBot: channelId => {
        const found = service.botByBoundChannel(channelId);
        return found ? { id: found.id, name: found.name, tone: found.tone, glyph: found.glyph, paused: found.paused, botDir: found.botDir } : null;
      },
      ensureBotHomeSession: async botId => (await service.ensureHomeSession(botId)).sessionId,
      onBotSessionBound: (sessionId, botId) => {
        boundCoordinators.push({ sessionId, botId });
        service.registerCoordinatorSession(sessionId, botId);
      },
    });

    const controller = new AbortController();
    const inboundDirect = {
      sessionKey: 'feishu:user-42',
      text: 'Status check',
      channelContext: { channelId: 'feishu', targetId: 'user-42', chatType: 'direct', senderLabel: 'User 42' },
    };
    const inboundGroup = {
      sessionKey: 'feishu:group-9',
      text: 'Team sync',
      channelContext: { channelId: 'feishu', targetId: 'group-9', chatType: 'group', senderLabel: 'Ops Group' },
    };

    // Default responder (unbound) uses raw sessionKey without Bot coordinator binding.
    const resDefault = await turns.run(inboundDirect, controller.signal);
    assert.equal(resDefault.reply, 'handled-by:ch-session-2');
    assert.equal(boundCoordinators.length, 0);

    // Assigning Feishu to Ops Bot routes direct messages straight into Ops Bot's homeSessionId,
    // while group conversations keep an isolated channel session attributed to Ops Bot.
    await service.update({ id: opsBot.id, boundChannels: ['feishu'] });
    const resOpsDirect = await turns.run(inboundDirect, controller.signal);
    const refreshedOps = service.get(opsBot.id)!;
    assert.ok(refreshedOps.homeSessionId);
    assert.equal(resOpsDirect.reply, `handled-by:${refreshedOps.homeSessionId}`);
    assert.equal(channelRows.has(`feishu:user-42#bot:${opsBot.id}`), false);
    assert.equal(sentPayloads.get(refreshedOps.homeSessionId!)?.preserveTitle, true);
    assert.equal(sentPayloads.get(refreshedOps.homeSessionId!)?.displayMetadata?.origin, 'channel');
    assert.equal(sentPayloads.get(refreshedOps.homeSessionId!)?.displayMetadata?.channelName, 'Feishu');
    assert.equal(service.coordinatorBotForSession(refreshedOps.homeSessionId)?.id, opsBot.id);

    const resOpsGroup = await turns.run(inboundGroup, controller.signal);
    assert.equal(resOpsGroup.reply, 'handled-by:ch-session-3');
    assert.equal(channelRows.get(`feishu:group-9#bot:${opsBot.id}`)?.localWorkdir, opsBot.botDir);
    assert.equal(service.coordinatorBotForSession('ch-session-3')?.id, opsBot.id);

    // Unbinding returns future turns to the default conversation without losing either history.
    await service.update({ id: opsBot.id, boundChannels: [] });
    const resBackToDefault = await turns.run(inboundDirect, controller.signal);
    assert.equal(resBackToDefault.reply, 'handled-by:ch-session-2');

    // @Bot reference expansion supplies send_message_to_bot operating notes and flags paused Bots.
    const activeNote = service.botReferenceContextBlock([{ name: 'Ops Bot', id: opsBot.id }], 'regular-session');
    assert.match(activeNote, /send_message_to_bot/);
    assert.match(activeNote, new RegExp(opsBot.id));
    await service.update({ id: opsBot.id, paused: true });
    const pausedNote = service.botReferenceContextBlock([{ name: 'Ops Bot', id: opsBot.id }], 'regular-session');
    assert.match(pausedNote, /currently paused by the user/);
    await turns.close();
  });
});

test('BotLookAroundService enforces daytime slots, since-arming guard, read-only ephemeral sessions, 30-day dismissal dedupe, and home-session acceptance', async () => {
  await withTempEnv(async configRoot => {
    let seq = 0;
    let fakeNow = new Date(2026, 10, 23, 2, 30, 0, 0).getTime(); // Monday 02:30 local (overnight)
    const ephemeralSessions: Array<{ id: string; localWorkdir: string; sandboxMode: string; approvalPolicy: unknown }> = [];
    const retiredEphemeral: string[] = [];
    const homeSent: Array<{ sessionId: string; text: string }> = [];

    // 1. Pure slot math: never fires overnight (before 08:00 or after 20:00), skips weekends when weekdaysOnly=true,
    //    and arming at 13:30 does NOT catch up the 12:00 slot.
    assert.equal(
      computeDueLookAroundSlot(
        { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        fakeNow,
      ),
      null,
    );
    const saturdayNoon = new Date(2026, 10, 28, 12, 15, 0, 0).getTime(); // Saturday 12:15 local
    assert.equal(
      computeDueLookAroundSlot(
        { on: true, every: 'every-4h', weekdaysOnly: true, focus: '' },
        saturdayNoon,
      ),
      null,
    );
    const mondayArmedAt = new Date(2026, 10, 23, 13, 30, 0, 0).getTime(); // Monday 13:30
    const monday14 = new Date(2026, 10, 23, 14, 0, 0, 0).getTime();
    assert.equal(
      computeDueLookAroundSlot(
        { on: true, every: 'every-4h', weekdaysOnly: true, focus: '', since: mondayArmedAt },
        monday14,
      ),
      null,
    );
    const monday1605 = new Date(2026, 10, 23, 16, 5, 0, 0).getTime();
    assert.equal(
      computeDueLookAroundSlot(
        { on: true, every: 'every-4h', weekdaysOnly: true, focus: '', since: mondayArmedAt },
        monday1605,
      ),
      new Date(2026, 10, 23, 16, 0, 0, 0).getTime(),
    );
    const nextSlot = computeNextLookAroundSlot(
      { on: true, every: 'mornings', weekdaysOnly: true, focus: '' },
      saturdayNoon,
    );
    assert.ok(nextSlot !== null && nextSlot > saturdayNoon);

    const bots = new BotsService({
      configRoot,
      sessions: {
        async newSession() { return { id: `home-${++seq}` }; },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
      },
    });
    const { bot: devBot } = await bots.create({
      name: 'Dev Bot',
      templateId: 'dev',
      lookAround: { on: true, every: 'every-4h', weekdaysOnly: true, focus: 'Watch failing gates and stale PRs' },
    });

    let lookService!: BotLookAroundService;
    lookService = new BotLookAroundService({
      configRoot,
      now: () => fakeNow,
      listBots: () => bots.list().bots,
      getBot: id => bots.get(id),
      listBotItems: id => bots.listItems(id),
      readBotMemoryMarkdown: b => bots.readMemory({ id: b.id }).memoryMarkdown,
      autoDisableBotLookAround: async id => {
        await bots.update({ id, lookAround: { on: false } });
      },
      ensureBotHomeSession: id => bots.ensureHomeSession(id),
      async newSession(opts) {
        const id = `look-ephemeral-${++seq}`;
        ephemeralSessions.push({
          id,
          localWorkdir: opts.localWorkdir,
          sandboxMode: opts.runtimePolicyOverride.sandboxMode,
          approvalPolicy: opts.runtimePolicyOverride.approvalPolicy,
        });
        return { id };
      },
      async send(sessionId) {
        // Simulate the background read-only session invoking `bot_suggest_next_step` twice
        // (one duplicate of a dismissed suggestion, one fresh actionable suggestion) and finishing.
        queueMicrotask(() => {
          lookService.executeSuggestTool(
            {
              title: 'Re-run desktop packaging smoke check',
              why: 'Native addon changed since last verified build.',
              ask: 'Run the desktop packaging smoke check and summarize any errors.',
            },
            sessionId,
            () => {},
          );
          lookService.executeSuggestTool(
            {
              title: 'Clean up merged release branch',
              why: 'Branch release/0.7.29 was merged 4 days ago.',
              ask: 'Delete the stale release/0.7.29 branch after confirming HEAD is on main.',
            },
            sessionId,
            () => {},
          );
          lookService.observeChatEvents([{ sessionId, type: 'done' }]);
        });
        return { ok: true };
      },
      async interrupt() { return { ok: true }; },
      async retireSession(id) {
        retiredEphemeral.push(id);
        return { ok: true };
      },
      async sendToHomeSession(sessionId, text) {
        homeSent.push({ sessionId, text });
        return { ok: true };
      },
      isChineseLocale: () => true,
      emitChanged: () => {},
    });

    fakeNow = monday1605;
    const runningSnap = await lookService.lookNow(devBot.id);
    assert.equal(runningSnap.state.running, true);
    await new Promise(resolve => setTimeout(resolve, 25));
    const firstSnap = lookService.snapshotForBot(bots.get(devBot.id)!);
    assert.equal(ephemeralSessions.length, 1);
    assert.equal(ephemeralSessions[0]?.localWorkdir, devBot.botDir);
    assert.equal(ephemeralSessions[0]?.sandboxMode, 'read-only');
    assert.equal(ephemeralSessions[0]?.approvalPolicy, 'never');
    assert.equal(retiredEphemeral.length, 1);
    assert.equal(firstSnap.items.filter(i => i.status === 'open').length, 2);

    // Dismissing one suggestion records its 30-day fingerprint so the next run suppresses it.
    const toDismiss = firstSnap.items.find(i => i.title.includes('packaging smoke check'))!;
    const afterDismiss = lookService.dismissSuggestion(devBot.id, toDismiss.id);
    assert.equal(afterDismiss.items.filter(i => i.status === 'open').length, 1);

    fakeNow += 2 * 3600_000;
    await lookService.lookNow(devBot.id);
    await new Promise(resolve => setTimeout(resolve, 25));
    const secondSnap = lookService.snapshotForBot(bots.get(devBot.id)!);
    const openTitles = secondSnap.items.filter(i => i.status === 'open').map(i => i.title);
    assert.deepEqual(openTitles, ['Clean up merged release branch']);

    // Accepting ("Start") sends `ask` to the Bot's home session.
    const toStart = secondSnap.items.find(i => i.status === 'open')!;
    const startedRes = await lookService.startSuggestion(devBot.id, toStart.id);
    assert.equal(startedRes.sessionId, devBot.homeSessionId);
    assert.equal(homeSent.length, 1);
    assert.match(homeSent[0]!.text, /Delete the stale release\/0\.7\.29 branch/);

    await lookService.close();
  });
});

test('BotGroupsService runs isolated member sessions, incremental room quotes, code-safe @mentions, silent (pass), cross-Bot relay loop caps, atomic Stop, Bot deletion retention, and reply promotion', async () => {
  await withTempEnv(async configRoot => {
    let seq = 0;
    let fakeNow = 1_760_000_000_000;
    const createdMemberSessions: Array<{ id: string; localWorkdir: string; title: string; hostMetadata: Record<string, unknown> }> = [];
    const sentPrompts: Array<{ sessionId: string; prompt: string }> = [];
    const pushedEvents: BotGroupPushEvent[] = [];
    let scriptedTurnResponder: (sessionId: string, prompt: string) => void = () => {};

    const bots = new BotsService({
      configRoot,
      sessions: {
        async newSession() { return { id: `home-${++seq}` }; },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
      },
    });

    const { bot: devBot } = await bots.create({ name: 'Dev Bot', tone: 'cobalt', glyph: 'code', templateId: 'dev' });
    const { bot: videoBot } = await bots.create({ name: 'Video Bot', tone: 'ember', glyph: 'video', templateId: 'video' });
    const { bot: opsBot } = await bots.create({ name: 'Ops Bot', tone: 'moss', glyph: 'ops', templateId: 'ops' });

    // Code-block-aware @mention resolution ignores @mentions inside fenced/inline code.
    const audienceFromCodeFence = resolveBotGroupInitialAudience(
      'Check ```\n@Video Bot\n``` and `@Ops Bot`, then ask @Dev Bot to review.',
      {
        members: [
          { botId: devBot.id, sessionId: 's1', joinedAt: 1 },
          { botId: videoBot.id, sessionId: 's2', joinedAt: 1 },
          { botId: opsBot.id, sessionId: 's3', joinedAt: 1 },
        ],
        replyMode: { kind: 'all' },
      },
      [
        { id: devBot.id, name: devBot.name },
        { id: videoBot.id, name: videoBot.name },
        { id: opsBot.id, name: opsBot.name },
      ],
    );
    assert.deepEqual(audienceFromCodeFence, [devBot.id]);

    let groups!: BotGroupsService;
    groups = new BotGroupsService({
      configRoot,
      now: () => (fakeNow += 1000),
      listBots: () => bots.list().bots,
      getBot: id => bots.get(id),
      registerCoordinatorSession: (sessionId, botId) => bots.registerCoordinatorSession(sessionId, botId),
      async newSession(opts) {
        const id = `group-member-sess-${++seq}`;
        createdMemberSessions.push({
          id,
          localWorkdir: opts.localWorkdir,
          title: opts.title,
          hostMetadata: opts.hostMetadata,
        });
        return { id };
      },
      async send(sessionId, prompt) {
        sentPrompts.push({ sessionId, prompt });
        queueMicrotask(() => scriptedTurnResponder(sessionId, prompt));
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
      isViewingGroup: () => false,
      emitGroupEvent: ev => pushedEvents.push(ev),
    });

    const { group: trioGroup } = await groups.create({
      name: 'Launch War Room',
      botIds: [devBot.id, videoBot.id, opsBot.id],
      replyMode: { kind: 'all' },
    });
    const { group: secondGroup } = await groups.create({
      name: 'Design Sync',
      botIds: [devBot.id, videoBot.id],
      replyMode: { kind: 'mentions' },
    });

    // Reorder so Launch War Room sits second before testing reply-driven promotion.
    groups.reorder({ order: [secondGroup.id, trioGroup.id] });
    assert.deepEqual(groups.list().order, [secondGroup.id, trioGroup.id]);

    // 1. First room message: Dev Bot replies & @mentions Ops Bot for a relay; Video Bot replies `(pass)` silently;
    //    Ops Bot already ran in round 1 (returns `(pass)`) and then answers Dev Bot's @Ops Bot handoff in round 2!
    const sessionBotMap = () => {
      const m = new Map<string, string>();
      const detail = groups.getRoom({ id: trioGroup.id });
      for (const mem of detail.group.members) {
        if (mem.sessionId) m.set(mem.sessionId, mem.botId);
      }
      return m;
    };

    scriptedTurnResponder = (sessionId, prompt) => {
      const ownerId = sessionBotMap().get(sessionId);
      if (ownerId === devBot.id) {
        groups.observeChatEvents([
          { sessionId, type: 'text_delta', messageId: 'm1', text: 'API build is green; @Ops Bot please verify the canary.\n::created-thread{threadId="worker-thread-1"}' },
          { sessionId, type: 'done' },
        ]);
      } else if (ownerId === videoBot.id) {
        groups.observeChatEvents([
          { sessionId, type: 'message_complete', messageId: 'm1', text: '(pass)' },
          { sessionId, type: 'done' },
        ]);
      } else if (ownerId === opsBot.id) {
        const isRelay = prompt.includes('API build is green');
        groups.observeChatEvents([
          {
            sessionId,
            type: 'message_complete',
            messageId: 'm1',
            text: isRelay ? 'Canary health check passed at 99.98%.' : '(pass)',
          },
          { sessionId, type: 'done' },
        ]);
      }
    };

    await groups.sendMessage({ groupId: trioGroup.id, text: 'Status check before shipping v0.8?' });
    // Wait until background group queue settles all rounds.
    await new Promise(resolve => setTimeout(resolve, 60));

    // Each group provisions its own dedicated engine session per member (`3` in trioGroup + `2` in secondGroup),
    // each bound to that member Bot's own `botDir`!
    assert.equal(createdMemberSessions.length, 5);
    assert.deepEqual(
      createdMemberSessions.slice(0, 3).map(s => s.localWorkdir).sort(),
      [devBot.botDir, videoBot.botDir, opsBot.botDir].sort(),
    );

    // Reply completion promoted Launch War Room to index 0 while `sidebar.promote_on_reply` defaults to on,
    // and incremented unreadCount while the room was not open!
    assert.deepEqual(groups.list().order, [trioGroup.id, secondGroup.id]);
    assert.ok((groups.list().groups.find(g => g.id === trioGroup.id)?.unreadCount ?? 0) > 0);
    groups.markRead({ id: trioGroup.id });
    assert.equal(groups.list().groups.find(g => g.id === trioGroup.id)?.unreadCount, 0);

    const roomAfterFirst = groups.getRoom({ id: trioGroup.id });
    const msg1 = roomAfterFirst.messages[0]!;
    assert.equal(msg1.turns.find(t => t.botId === videoBot.id)?.status, 'passed');
    const devTurn1 = msg1.turns.find(t => t.botId === devBot.id && t.round === 0)!;
    assert.equal(devTurn1.status, 'done');
    assert.deepEqual(devTurn1.createdThreadIds, ['worker-thread-1']);
    // Depending on round-robin speaker rotation, Ops Bot either received Dev Bot's reply directly in round 0
    // or was scheduled as a round-1 handoff if Ops Bot spoke before Dev Bot in round 0!
    const opsDoneTurn = msg1.turns.find(t => t.botId === opsBot.id && t.status === 'done')!;
    assert.ok(opsDoneTurn);
    assert.match(opsDoneTurn.text, /Canary health check passed/);

    // 2. Incremental `<quoted_room_history>` only sends unseen entries since `lastSeenSequence`,
    //    and mutual `@` ping-pong halts deterministically at the hard loop ceiling!
    scriptedTurnResponder = sessionId => {
      const ownerId = sessionBotMap().get(sessionId);
      const reply = ownerId === devBot.id
        ? 'Handing back to @Ops Bot for another check.'
        : 'Bouncing back to @Dev Bot again.';
      groups.observeChatEvents([
        { sessionId, type: 'message_complete', messageId: 'loop', text: reply },
        { sessionId, type: 'done' },
      ]);
    };
    const promptCountBeforeLoop = sentPrompts.length;
    await groups.sendMessage({ groupId: trioGroup.id, text: '@Dev Bot start ping-pong check' });
    await new Promise(resolve => setTimeout(resolve, 80));

    const loopPrompts = sentPrompts.slice(promptCountBeforeLoop);
    assert.ok(loopPrompts.length <= BOT_GROUP_MAX_MEMBER_TURNS);
    // Second prompt for Dev Bot does NOT re-quote the first user message ("Status check before shipping v0.8?")
    // that Dev Bot already saw in sequence 1!
    assert.equal(loopPrompts[0]!.prompt.includes('Status check before shipping v0.8?'), false);
    const msg2 = groups.getRoom({ id: trioGroup.id }).messages[1]!;
    assert.ok(msg2.turns.some(t => t.botId === opsBot.id && t.round === 1 && t.handoffFromBotId === devBot.id));
    assert.ok(msg2.turns.every(t => t.round < 3));
    assert.ok(msg2.turns.length <= BOT_GROUP_MAX_MEMBER_TURNS);

    // 3. Atomic `Stop` interrupts in-flight member execution and prevents queued/relay turns from running.
    let releaseSlowTurn: unknown = null;
    scriptedTurnResponder = sessionId => {
      releaseSlowTurn = () => {
        groups.observeChatEvents([
          { sessionId, type: 'message_complete', messageId: 'slow', text: '@Ops Bot should never be relayed after stop' },
          { sessionId, type: 'done' },
        ]);
      };
    };
    await groups.sendMessage({ groupId: trioGroup.id, text: '@Dev Bot @Video Bot long task' });
    await new Promise(resolve => setTimeout(resolve, 15));
    await groups.stop({ groupId: trioGroup.id });
    if (typeof releaseSlowTurn === 'function') (releaseSlowTurn as () => void)();
    await new Promise(resolve => setTimeout(resolve, 40));

    const msg3 = groups.getRoom({ id: trioGroup.id }).messages[2]!;
    assert.ok(msg3.turns.some(t => t.status === 'stopped'));
    assert.equal(msg3.turns.some(t => t.botId === opsBot.id), false);

    // 4. Deleting a Bot removes it from active group members while preserving its historical speaker snapshot in past messages.
    await groups.removeBotFromAllGroups(opsBot.id);
    await bots.delete({ id: opsBot.id });
    const roomAfterDelete = groups.getRoom({ id: trioGroup.id });
    assert.equal(roomAfterDelete.group.members.some(m => m.botId === opsBot.id), false);
    const preservedHistoricalOpsTurn = roomAfterDelete.messages[0]!.turns.find(t => t.botId === opsBot.id);
    assert.equal(preservedHistoricalOpsTurn?.botName, 'Ops Bot');

    // 5. Turning `sidebar.promote_on_reply` off keeps manual group order unchanged on reply completion.
    groups.reorder({ order: [secondGroup.id, trioGroup.id] });
    kvSet(SIDEBAR_PROMOTE_ON_REPLY_KEY, 'off', configRoot);
    scriptedTurnResponder = sessionId => {
      groups.observeChatEvents([
        { sessionId, type: 'message_complete', messageId: 'quiet', text: 'Acknowledged.' },
        { sessionId, type: 'done' },
      ]);
    };
    await groups.sendMessage({ groupId: trioGroup.id, text: '@Dev Bot quick ack' });
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(groups.list().order, [secondGroup.id, trioGroup.id]);

    await groups.close();
  });
});

test('BotsService persists custom Bot avatars as isolated image files, validates magic bytes, keeps bot.json compact, and propagates avatar changes to Bot groups', async () => {
  await withTempEnv(async configRoot => {
    let seq = 0;
    const groupEvents: BotGroupPushEvent[] = [];
    const bots = new BotsService({
      configRoot,
      sessions: {
        async newSession() { return { id: `avatar-sess-${++seq}` }; },
        async rename() { return null; },
        async retireSession() { return null; },
        async deliverDelegation() { return { ok: true, route: 'turn', archived: false, overridesApplied: false }; },
      },
      emitGroupEvent: ev => groupEvents.push(ev),
    });

    // 1x1 transparent PNG
    const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const validPngDataUrl = `data:image/png;base64,${validPngBase64}`;

    // Minimal valid RIFF/WEBP container header + VP8L payload
    const webpBytes = Buffer.concat([
      Buffer.from('RIFF', 'ascii'),
      Buffer.from([0x14, 0x00, 0x00, 0x00]),
      Buffer.from('WEBP', 'ascii'),
      Buffer.from('VP8L', 'ascii'),
      Buffer.from([0x08, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x00, 0x07, 0x10, 0x11]),
    ]);
    const validWebpDataUrl = `data:image/webp;base64,${webpBytes.toString('base64')}`;

    // Reject spoofed/non-image payloads without creating stray bot folders.
    await assert.rejects(
      () => bots.create({ name: 'Spoof Bot', avatarDataUrl: 'data:image/png;base64,QUFBQUFBQUFB' }),
      /Invalid Bot avatar image content/,
    );
    await assert.rejects(
      () => bots.create({ name: 'Script Bot', avatarDataUrl: 'data:text/html;base64,PHNjcmlwdD4=' }),
      /Invalid Bot avatar image format/,
    );

    // Create Bot with custom PNG avatar.
    const { bot: designBot } = await bots.create({
      name: 'Design Bot',
      tone: 'aurora',
      glyph: 'pen',
      avatarDataUrl: validPngDataUrl,
    });
    const { bot: peerBot } = await bots.create({
      name: 'Peer Bot',
      tone: 'cobalt',
      glyph: 'code',
    });

    assert.equal(designBot.avatarFile, 'avatar.png');
    assert.equal(designBot.avatarDataUrl, validPngDataUrl);
    assert.equal(existsSync(join(designBot.botDir, 'avatar.png')), true);

    // bot.json only stores `avatarFile` filename, never raw base64 data.
    const rawBotJson = readFileSync(join(designBot.botDir, 'bot.json'), 'utf8');
    const parsedJson = JSON.parse(rawBotJson) as Record<string, unknown>;
    assert.equal(parsedJson.avatarFile, 'avatar.png');
    assert.equal('avatarDataUrl' in parsedJson, false);

    // Group snapshot carries member custom avatarDataUrl.
    const { group } = await bots.createGroup({
      name: 'Design Sync',
      botIds: [designBot.id, peerBot.id],
    });
    assert.equal(group.memberSnapshots.find(m => m.botId === designBot.id)?.avatarDataUrl, validPngDataUrl);
    assert.equal(group.memberSnapshots.find(m => m.botId === peerBot.id)?.avatarDataUrl, undefined);

    // Updating non-avatar fields preserves custom avatar.
    const { bot: afterDesc } = await bots.update({
      id: designBot.id,
      description: 'UI & brand visual specialist',
    });
    assert.equal(afterDesc.avatarDataUrl, validPngDataUrl);
    assert.equal(existsSync(join(designBot.botDir, 'avatar.png')), true);

    // Replacing PNG with WebP removes stale avatar.png and broadcasts updated group snapshot.
    groupEvents.length = 0;
    const { bot: afterWebp } = await bots.update({
      id: designBot.id,
      avatarDataUrl: validWebpDataUrl,
    });
    assert.equal(afterWebp.avatarFile, 'avatar.webp');
    assert.equal(afterWebp.avatarDataUrl, validWebpDataUrl);
    assert.equal(existsSync(join(designBot.botDir, 'avatar.webp')), true);
    assert.equal(existsSync(join(designBot.botDir, 'avatar.png')), false);
    const groupChangedEv = groupEvents.find(ev => ev.type === 'groups-changed');
    assert.ok(groupChangedEv && groupChangedEv.type === 'groups-changed');
    assert.equal(
      groupChangedEv.snapshot.groups[0]?.memberSnapshots.find(m => m.botId === designBot.id)?.avatarDataUrl,
      validWebpDataUrl,
    );

    // Clearing custom avatar (`avatarDataUrl: null`) deletes image file and omits `avatarFile` in bot.json.
    const { bot: afterClear } = await bots.update({
      id: designBot.id,
      avatarDataUrl: null,
    });
    assert.equal(afterClear.avatarDataUrl, null);
    assert.equal(afterClear.avatarFile, undefined);
    assert.equal(existsSync(join(designBot.botDir, 'avatar.webp')), false);
    const clearedJson = JSON.parse(readFileSync(join(designBot.botDir, 'bot.json'), 'utf8')) as Record<string, unknown>;
    assert.equal('avatarFile' in clearedJson, false);

    // Pure crop geometry clamps landscape & zoomed offsets accurately.
    const geoLandscape = computeBotAvatarCropGeometry(800, 400, 132, 1, { x: 999, y: -999 });
    assert.equal(geoLandscape.drawHeight, 132);
    assert.equal(geoLandscape.drawWidth, 264);
    assert.equal(geoLandscape.clampedOffset.x, 66);
    assert.equal(geoLandscape.clampedOffset.y, 0);

    await bots.close();
  });
});
