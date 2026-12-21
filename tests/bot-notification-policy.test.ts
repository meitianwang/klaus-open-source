import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotsService } from '../main/services/bots';
import {
  BotNotificationDeduplicator,
  botItemNeedsYouIncidentKey,
  botWorkerIncidentKey,
  classifyBotItemTransitionUrgency,
  evaluateBotNotificationRoute,
  formatBotExternalAlertMessage,
  imNotificationSurface,
  stripExternalAlertDirectives,
} from '../main/services/bots/notification-policy';
import { ChannelService } from '../main/services/channels/service';
import { ChannelSettingsStore } from '../main/services/channels/settings-store';
import type { ChannelAdapter } from '../main/services/channels/types';
import { DesktopNotifications, type DesktopNotice } from '../main/services/notifications';
import type { Json } from '../main/ipc/contract';
import type { JsonObject } from '../main/services/service-types';
import type { DelegationDeliveryRequest, DelegationDeliveryResult } from '../main/sessions/service';
import { DEFAULT_BOT_NOTIFICATION_POLICY, normalizeBotNotificationPolicy, type BotItem } from '../shared/bots';

function withTempRoot(run: (configRoot: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-bot-notify-policy-'));
  const prevConfig = process.env.KLAUS_CONFIG_DIR;
  process.env.KLAUS_CONFIG_DIR = dir;
  return Promise.resolve()
    .then(() => run(dir))
    .finally(() => {
      if (prevConfig === undefined) delete process.env.KLAUS_CONFIG_DIR;
      else process.env.KLAUS_CONFIG_DIR = prevConfig;
      rmSync(dir, { recursive: true, force: true });
    });
}

function makeBotItem(overrides: Partial<BotItem> = {}): BotItem {
  return {
    id: 'item-1',
    botId: 'bot-1',
    title: 'Deploy migration',
    summary: 'Preparing schema changes',
    status: 'working',
    question: null,
    snoozedUntil: null,
    linkedSessionIds: [],
    linkedAutomationIds: [],
    notes: [],
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

interface HarnessRig {
  bots: BotsService;
  desktopBanners: DesktopNotice[];
  urgentDesktopAlerts: Array<{ botId: string; sessionId?: string; title: string; subtitle?: string; body: string }>;
  urgentMobileAlerts: Array<{ botId: string; sessionId: string; incidentKey: string; failed: boolean; title?: string; previewText?: string }>;
  boundChannelAlerts: Array<{ channelId: string; content: string }>;
  originChannelReplies: Array<{ channelId: string; targetId: string; content: string }>;
  unreadMarked: string[];
  delegations: Array<{ targetId: string; request: DelegationDeliveryRequest }>;
  notifications: DesktopNotifications;
  setDeliveryFailure: (error: string | null) => void;
  setChannelContext: (sessionId: string, binding: JsonObject | undefined) => void;
}

function createHarness(configRoot: string, options?: {
  locale?: 'en' | 'zh';
  remoteReadSnapshot?: (hostId: string, threadId: string) => { thread?: Record<string, unknown>; turns?: Json[] };
}): HarnessRig {
  let seq = 0;
  let deliveryError: string | null = null;
  const workingSessions = new Set<string>();
  const channelContexts = new Map<string, JsonObject>();
  const desktopBanners: DesktopNotice[] = [];
  const urgentDesktopAlerts: HarnessRig['urgentDesktopAlerts'] = [];
  const urgentMobileAlerts: HarnessRig['urgentMobileAlerts'] = [];
  const boundChannelAlerts: HarnessRig['boundChannelAlerts'] = [];
  const originChannelReplies: HarnessRig['originChannelReplies'] = [];
  const unreadMarked: string[] = [];
  const delegations: HarnessRig['delegations'] = [];

  process.env.LANG = options?.locale === 'zh' ? 'zh_CN.UTF-8' : 'en_US.UTF-8';

  let bots!: BotsService;
  const notifications = new DesktopNotifications({
    focused: () => false,
    setting: key => (key === 'language' ? (options?.locale ?? 'en') : undefined),
    rendererId: id => id,
    isBackground: id => bots.isCatalogHiddenSession(id),
    isPrivate: () => false,
    suppressOutcome: (id, turnId, failed) => bots.shouldSuppressDesktopOutcome(id, turnId, Boolean(failed)),
    show: notice => desktopBanners.push(notice),
    sound: () => {},
    log: () => {},
  });

  bots = new BotsService({
    configRoot,
    wakeupRetryBackoffMs: [50, 100],
    sessions: {
      newSession: async () => ({ id: `sess-${++seq}`, title: `Session ${seq}` }),
      rename: async () => null,
      retireSession: async () => null,
      isSessionWorking: id => workingSessions.has(id),
      deliverDelegation: async (targetId, request): Promise<DelegationDeliveryResult> => {
        delegations.push({ targetId, request });
        if (deliveryError) {
          return { ok: false, error: deliveryError };
        }
        return { ok: true, route: 'turn', archived: false, overridesApplied: true };
      },
    },
    channels: () => [
      { id: 'feishu', name: 'Feishu', enabled: true, connected: true },
      { id: 'dingtalk', name: 'DingTalk', enabled: true, connected: true },
      { id: 'discord', name: 'Discord', enabled: true, connected: true },
    ],
    channelContextForSession: id => channelContexts.get(id),
    deliverChannelMessage: async (binding, content) => {
      originChannelReplies.push({
        channelId: String(binding.channelId ?? ''),
        targetId: String(binding.targetId ?? ''),
        content,
      });
    },
    deliverBoundChannelAlert: async (channelId, content) => {
      boundChannelAlerts.push({ channelId, content });
      return true;
    },
    notifyUrgentDesktop: notice => {
      urgentDesktopAlerts.push(notice);
      notifications.botUrgentAlert({
        ...(notice.sessionId ? { sessionId: notice.sessionId } : {}),
        title: notice.title,
        ...(notice.subtitle ? { subtitle: notice.subtitle } : {}),
        body: notice.body,
      });
    },
    notifyUrgentMobile: notice => {
      urgentMobileAlerts.push(notice);
    },
    markSessionUnread: sessionId => {
      if (!unreadMarked.includes(sessionId)) unreadMarked.push(sessionId);
    },
    ...(options?.remoteReadSnapshot
      ? {
          remoteWorkers: {
            hostStatus: () => 'online' as const,
            knownHostName: hostId => `Host-${hostId}`,
            readThread: async (hostId, threadId) => options.remoteReadSnapshot!(hostId, threadId) as unknown as JsonObject,
          },
        }
      : {}),
  });

  return {
    bots,
    desktopBanners,
    urgentDesktopAlerts,
    urgentMobileAlerts,
    boundChannelAlerts,
    originChannelReplies,
    unreadMarked,
    delegations,
    notifications,
    setDeliveryFailure: err => {
      deliveryError = err;
    },
    setChannelContext: (sessionId, binding) => {
      if (binding) channelContexts.set(sessionId, binding);
      else channelContexts.delete(sessionId);
    },
  };
}

test('pure policy evaluator, item transition classifier, deduplicator, and directive scrubber satisfy routing contracts', () => {
  assert.equal(DEFAULT_BOT_NOTIFICATION_POLICY, 'urgent_only');
  assert.equal(normalizeBotNotificationPolicy(undefined), 'urgent_only');
  assert.equal(normalizeBotNotificationPolicy('unknown-value'), 'urgent_only');
  assert.equal(normalizeBotNotificationPolicy('all'), 'all');
  assert.equal(normalizeBotNotificationPolicy('desktop_only'), 'desktop_only');

  const urgentOnlyRoutine = evaluateBotNotificationRoute({
    policy: 'urgent_only',
    urgency: 'routine',
    boundChannels: ['feishu', 'dingtalk'],
  });
  assert.equal(urgentOnlyRoutine.allowDesktop, true);
  assert.equal(urgentOnlyRoutine.allowMobilePush, false);
  assert.equal(urgentOnlyRoutine.allowProactiveBoundChannels, false);
  assert.equal(urgentOnlyRoutine.allowOriginChannelReply, true);
  assert.equal(urgentOnlyRoutine.bypassRoutineQuietFlags, false);
  assert.deepEqual(urgentOnlyRoutine.targetChannelIds, []);

  const urgentOnlyUrgent = evaluateBotNotificationRoute({
    policy: 'urgent_only',
    urgency: 'urgent',
    boundChannels: ['feishu', 'dingtalk', 'feishu'],
  });
  assert.equal(urgentOnlyUrgent.allowDesktop, true);
  assert.equal(urgentOnlyUrgent.allowMobilePush, true);
  assert.equal(urgentOnlyUrgent.allowProactiveBoundChannels, true);
  assert.equal(urgentOnlyUrgent.bypassRoutineQuietFlags, true);
  assert.deepEqual(urgentOnlyUrgent.targetChannelIds, ['feishu', 'dingtalk']);

  const allRoutine = evaluateBotNotificationRoute({
    policy: 'all',
    urgency: 'routine',
    boundChannels: ['wechat'],
  });
  assert.equal(allRoutine.allowMobilePush, true);
  assert.equal(allRoutine.allowProactiveBoundChannels, true);
  assert.deepEqual(allRoutine.targetChannelIds, ['wechat']);

  const desktopOnlyUrgent = evaluateBotNotificationRoute({
    policy: 'desktop_only',
    urgency: 'urgent',
    boundChannels: ['feishu'],
  });
  assert.equal(desktopOnlyUrgent.allowDesktop, true);
  assert.equal(desktopOnlyUrgent.allowMobilePush, false);
  assert.equal(desktopOnlyUrgent.allowProactiveBoundChannels, false);
  assert.equal(desktopOnlyUrgent.allowOriginChannelReply, false);
  assert.deepEqual(desktopOnlyUrgent.targetChannelIds, []);

  const working = makeBotItem({ status: 'working' });
  const needsYou = makeBotItem({ status: 'needs_you', question: 'Approve production migration?', needsYouReason: 'decision' });
  const entered = classifyBotItemTransitionUrgency(working, needsYou, 2_000);
  assert.equal(entered.actionable, true);
  assert.equal(entered.urgency, 'urgent');

  const noteOnlyNext = makeBotItem({
    status: 'needs_you',
    question: 'Approve production migration?',
    needsYouReason: 'decision',
    notes: [{ id: 'n1', role: 'bot', text: 'Added context', at: 2_100 }],
    updatedAt: 2_100,
  });
  const noteOnly = classifyBotItemTransitionUrgency(needsYou, noteOnlyNext, 2_100);
  assert.equal(noteOnly.actionable, false);

  const refinedNext = makeBotItem({
    status: 'needs_you',
    question: 'Approve rollback instead?',
    needsYouReason: 'decision',
    updatedAt: 2_200,
  });
  const refinedQuestion = classifyBotItemTransitionUrgency(needsYou, refinedNext, 2_200);
  assert.equal(refinedQuestion.actionable, true);

  const snoozedNext = makeBotItem({
    status: 'needs_you',
    question: 'Approve production migration?',
    needsYouReason: 'decision',
    snoozedUntil: 9_000,
  });
  const snoozed = classifyBotItemTransitionUrgency(working, snoozedNext, 2_000);
  assert.equal(snoozed.actionable, false);

  const resolvedNext = makeBotItem({ status: 'done', question: null });
  const resolved = classifyBotItemTransitionUrgency(needsYou, resolvedNext, 3_000);
  assert.equal(resolved.resetDeduplication, true);

  const dedup = new BotNotificationDeduplicator();
  const workerKey = botWorkerIncidentKey('bot-1', 'worker-1', 1, 'needs_input');
  const itemKey = botItemNeedsYouIncidentKey('bot-1', 'item-1');
  dedup.link(workerKey, itemKey, 1_000);
  assert.equal(dedup.claim(workerKey, imNotificationSurface('feishu'), 1_000), true);
  assert.equal(dedup.claim(itemKey, imNotificationSurface('feishu'), 1_005), false);
  assert.equal(dedup.claim(workerKey, 'mobile', 1_000, 'turn-token-1'), true);
  assert.equal(dedup.claim(itemKey, 'mobile', 1_005, 'turn-token-1'), true);
  assert.equal(dedup.claim(itemKey, 'mobile', 1_006, 'other-token'), false);
  dedup.resetItem('bot-1', 'item-1');
  assert.equal(dedup.claim(itemKey, imNotificationSurface('feishu'), 2_000), true);

  const scrubbed = stripExternalAlertDirectives(
    'Deployment paused for confirmation.\n::created-thread{threadId="sess-42"}\n::klaus-inline-vis{path="/tmp/a.html"}',
  );
  assert.equal(scrubbed, 'Deployment paused for confirmation.');
  const formatted = formatBotExternalAlertMessage({
    botName: 'Ops Bot',
    urgency: 'urgent',
    isChinese: false,
    reason: 'decision',
    title: 'Database upgrade',
    question: 'Proceed with blue-green cutover?',
    options: [{ label: 'Proceed (Recommended)' }, { label: 'Hold' }],
  });
  assert.match(formatted, /\[Ops Bot · Decision needed\]/);
  assert.match(formatted, /Proceed with blue-green cutover\?/);
  assert.match(formatted, /1\. Proceed \(Recommended\)/);
  assert.match(formatted, /2\. Hold/);
});

test('bot notificationPolicy persists across create, update, and legacy bot.json hydration', async () => {
  await withTempRoot(async configRoot => {
    const rig = createHarness(configRoot);
    const createdDefault = await rig.bots.create({ name: 'Release Bot' });
    assert.equal(createdDefault.bot.notificationPolicy, 'urgent_only');

    const updatedAll = await rig.bots.update({ id: createdDefault.bot.id, notificationPolicy: 'all' });
    assert.equal(updatedAll.bot.notificationPolicy, 'all');

    const botJsonPath = join(configRoot, 'bots', createdDefault.bot.id, 'bot.json');
    const raw = JSON.parse(readFileSync(botJsonPath, 'utf8')) as Record<string, unknown>;
    assert.equal(raw.notificationPolicy, 'all');
    delete raw.notificationPolicy;
    writeFileSync(botJsonPath, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

    const reloaded = rig.bots.get(createdDefault.bot.id);
    assert.equal(reloaded?.notificationPolicy, 'urgent_only');

    const createdDesktopOnly = await rig.bots.create({
      name: 'Local Quiet Bot',
      notificationPolicy: 'desktop_only',
    });
    assert.equal(createdDesktopOnly.bot.notificationPolicy, 'desktop_only');
    await rig.bots.close();
  });
});

test('ChannelService.deliverProactiveToOwner delivers to claimed owner across IM adapters including Discord DM targetId', async () => {
  await withTempRoot(async configRoot => {
    const sent: Array<{ channel: string; targetId: string; text: string }> = [];
    const store = new ChannelSettingsStore(configRoot);
    mkdirSync(configRoot, { recursive: true });
    store.saveConfiguration('feishu', { app_id: 'cli_1', app_secret: 'sec_1' });
    store.claimOwner('feishu', 'ou_owner_feishu');
    store.saveConfiguration('discord', { bot_token: 'disc_tok_1' });
    store.claimOwner('discord', 'discord_user_99', 'discord_dm_channel_777');

    const makeAdapter = async (channel: string, signal: AbortSignal): Promise<ChannelAdapter> => {
      const done = new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return {
        done,
        status: () => ({ connected: true }),
        send: async params => {
          sent.push({ channel, targetId: params.targetId, text: params.text ?? '' });
          return { ok: true };
        },
        close: async () => {},
      };
    };

    const service = new ChannelService({
      configRoot,
      store,
      factories: {
        feishu: (_cfg, ctx) => makeAdapter('feishu', ctx.signal),
        discord: (_cfg, ctx) => makeAdapter('discord', ctx.signal),
      },
      runTurn: async () => ({ reply: 'ok' }),
    });

    await service.startConfigured();
    assert.equal(await service.deliverProactiveToOwner('feishu', 'Urgent Feishu alert'), true);
    assert.equal(await service.deliverProactiveToOwner('discord', 'Urgent Discord alert'), true);
    assert.equal(await service.deliverProactiveToOwner('dingtalk', 'Unconfigured channel'), false);

    assert.deepEqual(sent, [
      { channel: 'feishu', targetId: 'ou_owner_feishu', text: 'Urgent Feishu alert' },
      { channel: 'discord', targetId: 'discord_dm_channel_777', text: 'Urgent Discord alert' },
    ]);
    await service.close();
  });
});

test('three-tier routing: urgent_only keeps routine background progress on desktop while pushing failures and needs_you externally', async () => {
  await withTempRoot(async configRoot => {
    const rig = createHarness(configRoot);
    const { bot } = await rig.bots.create({
      name: 'Infra Bot',
      notificationPolicy: 'urgent_only',
    });
    await rig.bots.update({ id: bot.id, boundChannels: ['feishu', 'dingtalk'] });
    const homeSessionId = bot.homeSessionId!;

    // 1. Routine Worker completion wakes coordinator -> routine coordinator summary finishes.
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-routine',
      title: 'Nightly index refresh',
      prompt: 'Refresh search index',
    });
    rig.bots.observeChatEvents([
      { sessionId: 'worker-routine', type: 'message_complete', text: 'Index refreshed cleanly.' },
      { sessionId: 'worker-routine', type: 'done', turnId: 'w-turn-1' },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rig.delegations.length, 1);

    rig.bots.noteEngineTurnStarted(homeSessionId, ['coord-routine-turn']);
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'done', { turnId: 'coord-routine-turn' }),
      true,
    );
    rig.notifications.observeEngine({
      type: 'turnCompleted',
      params: {
        sessionId: homeSessionId,
        turnId: 'coord-routine-turn',
        result: { stopReason: 'completed', finalText: 'Nightly index refresh finished without issues.' },
      },
    });
    rig.bots.observeChatEvents([
      { sessionId: homeSessionId, type: 'message_complete', turnId: 'coord-routine-turn', text: 'Nightly index refresh finished without issues.' },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-routine-turn' },
    ]);

    assert.equal(rig.desktopBanners.length, 1);
    assert.equal(rig.boundChannelAlerts.length, 0);

    // 2. Urgent Worker failure wakes coordinator -> external bound IM + mobile + desktop allowed!
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-fail',
      title: 'Production deploy',
      prompt: 'Deploy release canary',
    });
    rig.bots.upsertItem({
      botId: bot.id,
      id: 'item-deploy',
      title: 'Production deploy',
      status: 'working',
      linkedSessionIds: ['worker-fail'],
    });
    rig.bots.observeChatEvents([
      { sessionId: 'worker-fail', type: 'api_error', terminal: true, turnId: 'w-fail-1', error: 'Healthcheck HTTP 502 on canary' },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(rig.delegations.length, 2);

    rig.bots.noteEngineTurnStarted(homeSessionId, ['coord-fail-turn']);
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'done', { turnId: 'coord-fail-turn' }),
      false,
    );
    rig.notifications.observeEngine({
      type: 'turnCompleted',
      params: {
        sessionId: homeSessionId,
        turnId: 'coord-fail-turn',
        result: { stopReason: 'completed', finalText: 'Canary failed with HTTP 502. Rollback or retry?' },
      },
    });
    rig.bots.observeChatEvents([
      { sessionId: homeSessionId, type: 'message_complete', turnId: 'coord-fail-turn', text: 'Canary failed with HTTP 502. Rollback or retry?' },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-fail-turn' },
    ]);

    assert.equal(rig.boundChannelAlerts.length, 2);
    assert.deepEqual(rig.boundChannelAlerts.map(a => a.channelId), ['feishu', 'dingtalk']);
    assert.match(rig.boundChannelAlerts[0]!.content, /Canary failed with HTTP 502/);
    assert.equal(rig.desktopBanners.length, 2);

    // 3. Switching policy to 'all' pushes routine completions to bound IM channels + mobile;
    //    switching to 'desktop_only' blocks all mobile + IM external alerts even for urgent items.
    await rig.bots.update({ id: bot.id, notificationPolicy: 'all' });
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-routine-all',
      title: 'Cache warmup',
      prompt: 'Warm cache',
    });
    rig.bots.observeChatEvents([
      { sessionId: 'worker-routine-all', type: 'message_complete', text: 'Warmup done.' },
      { sessionId: 'worker-routine-all', type: 'done', turnId: 'w-all-1' },
    ]);
    await new Promise(resolve => setImmediate(resolve));
    rig.bots.noteEngineTurnStarted(homeSessionId, ['coord-all-turn']);
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'done', { turnId: 'coord-all-turn' }),
      false,
    );
    rig.bots.observeChatEvents([
      { sessionId: homeSessionId, type: 'message_complete', turnId: 'coord-all-turn', text: 'Cache warmup finished.' },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-all-turn' },
    ]);
    assert.equal(rig.boundChannelAlerts.length, 4);

    await rig.bots.update({ id: bot.id, notificationPolicy: 'desktop_only' });
    rig.bots.upsertItem({
      botId: bot.id,
      id: 'item-desktop-only',
      title: 'Rotate staging key',
      status: 'needs_you',
      question: 'Confirm key rotation?',
      needsYouReason: 'decision',
    });
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'permission'),
      true,
    );
    assert.equal(rig.boundChannelAlerts.length, 4);
    assert.equal(rig.urgentMobileAlerts.length, 0);
    assert.equal(rig.urgentDesktopAlerts.length, 1);

    await rig.bots.close();
  });
});

test('cross-pipeline deduplication: local & remote Worker incidents, BotItem updates, and origin IM bindings never emit duplicate alerts', async () => {
  await withTempRoot(async configRoot => {
    let remoteStatus = 'failed';
    const rig = createHarness(configRoot, {
      remoteReadSnapshot: (_hostId, threadId) => ({
        thread: { id: threadId, status: remoteStatus, lastError: 'Remote disk full' },
        turns: [{ id: 'rem-turn-1', status: 'failed', error: 'Remote disk full' }],
      }),
    });
    const { bot } = await rig.bots.create({
      name: 'Coordinator Bot',
      notificationPolicy: 'urgent_only',
    });
    await rig.bots.update({ id: bot.id, boundChannels: ['feishu'] });
    const homeSessionId = bot.homeSessionId!;

    // Case A: Local Worker permission request dispatched from an inbound Feishu session.
    rig.setChannelContext(homeSessionId, {
      channelId: 'feishu',
      accountId: 'default',
      targetId: 'ou_1',
      chatType: 'direct',
    });
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-perm',
      title: 'Run database migration',
      prompt: 'Execute migration SQL',
    });
    rig.setChannelContext(homeSessionId, undefined);
    const { item: createdPermItem } = rig.bots.upsertItem({
      botId: bot.id,
      title: 'Run database migration',
      status: 'working',
      linkedSessionIds: ['worker-perm'],
    });
    rig.bots.observePushChannel('permission:request', {
      sessionId: 'worker-perm',
      requestId: 'perm-req-1',
      toolName: 'bash',
      description: 'Execute migration SQL',
    });
    await new Promise(resolve => setImmediate(resolve));

    rig.bots.noteEngineTurnStarted(homeSessionId, ['coord-perm-turn']);
    rig.bots.upsertItem({
      botId: bot.id,
      id: createdPermItem.id,
      status: 'needs_you',
      question: 'Allow executing migration SQL on staging?',
      needsYouReason: 'worker_needs_input',
    });

    assert.equal(rig.bots.shouldSuppressDesktopOutcome(homeSessionId, 'coord-perm-turn', false), true);
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'done', { turnId: 'coord-perm-turn' }),
      true,
    );

    rig.bots.observeChatEvents([
      { sessionId: homeSessionId, type: 'message_complete', turnId: 'coord-perm-turn', text: 'Migration paused waiting for your approval to run SQL.' },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-perm-turn' },
    ]);
    await new Promise(resolve => setImmediate(resolve));

    const totalFeishu = rig.originChannelReplies.filter(m => m.channelId === 'feishu').length
      + rig.boundChannelAlerts.filter(m => m.channelId === 'feishu').length;
    assert.equal(totalFeishu, 1);
    assert.equal(rig.urgentDesktopAlerts.length, 0);
    assert.equal(rig.urgentMobileAlerts.length, 0);

    // Case B: Remote Worker failure observed via BOTH remote-desktop:event AND reconcileRemoteWorkers ->
    // only 1 wakeup and 1 alert per surface!
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'rem-worker-1',
      hostId: 'host-mac-studio',
      hostName: 'Mac Studio',
      title: 'Render video export',
      prompt: 'Export final video',
    });
    const delegationsBeforeRemote = rig.delegations.length;
    rig.bots.observePushChannel('remote-desktop:event', {
      hostId: 'host-mac-studio',
      channel: 'chat:event',
      payload: {
        sessionId: 'rem-worker-1',
        type: 'api_error',
        terminal: true,
        turnId: 'rem-turn-1',
        error: 'Remote disk full',
      },
    });
    await rig.bots.reconcileRemoteWorkers({ hostId: 'host-mac-studio', reason: 'test' });
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(rig.delegations.length - delegationsBeforeRemote, 1);
    rig.bots.noteEngineTurnStarted(homeSessionId, ['coord-rem-turn']);
    rig.notifications.observeEngine({
      type: 'turnCompleted',
      params: {
        sessionId: homeSessionId,
        turnId: 'coord-rem-turn',
        result: { stopReason: 'completed', finalText: 'Remote export failed because Mac Studio disk is full.' },
      },
    });
    rig.bots.observeChatEvents([
      { sessionId: homeSessionId, type: 'message_complete', turnId: 'coord-rem-turn', text: 'Remote export failed because Mac Studio disk is full.' },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-rem-turn' },
    ]);

    assert.equal(rig.boundChannelAlerts.filter(m => m.channelId === 'feishu').length, 1);
    assert.equal(rig.desktopBanners.length, 1);
    assert.equal(rig.urgentMobileAlerts.length, 1);
    remoteStatus = 'idle';

    await rig.bots.close();
  });
});

test('anti-swallow guarantee: needs_you decisions, scheduled run faults, quota-blocked coordinator, and failed wakeups are never swallowed by quiet flags', async () => {
  await withTempRoot(async configRoot => {
    const rig = createHarness(configRoot);
    const { bot } = await rig.bots.create({
      name: 'Watchdog Bot',
      notificationPolicy: 'urgent_only',
    });
    await rig.bots.update({ id: bot.id, boundChannels: ['feishu'] });
    const homeSessionId = bot.homeSessionId!;

    // 1. Clean scheduled run (routine) whose coordinator summary raises "Decision needed: ..." ->
    //    must promote to needs_you, mark unread, allow mobile push, and alert Feishu!
    rig.bots.onAutomationRunStarted(bot.id, {
      runId: 101,
      taskId: 'cron-1',
      taskName: 'SSL certificate check',
      sessionId: 'cron-sess-101',
      startedAt: 1_700_000_000_000,
      triggerType: 'schedule',
    });
    rig.bots.onAutomationRunSettled(bot.id, {
      runId: 101,
      taskId: 'cron-1',
      taskName: 'SSL certificate check',
      botId: bot.id,
      sessionId: 'cron-sess-101',
      status: 'success',
      notificationPolicy: 'all_runs',
      startedAt: 1_700_000_000_000,
      reply: 'Certificate expires in 48 hours.',
      error: null,
    });
    await new Promise(resolve => setImmediate(resolve));

    const reportTurnAlias = 'delegation-report-101';
    rig.bots.observeReportEvent(
      {
        type: 'turnCompleted',
        params: {
          sessionId: homeSessionId,
          submissionId: reportTurnAlias,
          turnId: 'coord-cron-101',
          result: {
            stopReason: 'completed',
            finalText: 'SSL expires in 48h.\nDecision needed: Renew wildcard certificate now?',
          },
        },
      },
      id => id,
    );
    assert.equal(
      rig.bots.shouldSuppressMobilePushNotice(homeSessionId, 'done', { turnId: 'coord-cron-101' }),
      false,
    );
    assert.equal(
      rig.bots.shouldSuppressSessionUnread(homeSessionId, 'coord-cron-101', false),
      false,
    );
    rig.bots.observeChatEvents([
      {
        sessionId: homeSessionId,
        type: 'message_complete',
        turnId: 'coord-cron-101',
        text: 'SSL expires in 48h.\nDecision needed: Renew wildcard certificate now?',
      },
      { sessionId: homeSessionId, type: 'done', turnId: 'coord-cron-101' },
    ]);

    const cronItem = rig.bots.listItems(bot.id).find(i => i.id === 'run-101');
    assert.equal(cronItem?.status, 'needs_you');
    assert.equal(rig.boundChannelAlerts.length, 1);
    assert.match(rig.boundChannelAlerts[0]!.content, /Renew wildcard certificate now\?/);
    assert.ok(rig.unreadMarked.includes(homeSessionId));

    // 2. Coordinator session hits usage limit first, then Worker ALSO hits usage limit ->
    //    because coordinator is already quota-blocked and cannot self-heal, must NOT silently drop!
    rig.bots.observeChatEvents([
      {
        sessionId: homeSessionId,
        type: 'api_error',
        terminal: true,
        turnId: 'coord-quota-err',
        error: 'Usage limit exceeded; resets in 2 hours',
      },
    ]);
    const alertsAfterCoordErr = rig.boundChannelAlerts.length;
    assert.equal(alertsAfterCoordErr, 2);

    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-quota',
      title: 'Batch translation',
      prompt: 'Translate batch 42',
    });
    const { item: createdQuotaItem } = rig.bots.upsertItem({
      botId: bot.id,
      title: 'Batch translation',
      status: 'working',
      linkedSessionIds: ['worker-quota'],
    });
    rig.bots.observeChatEvents([
      {
        sessionId: 'worker-quota',
        type: 'api_error',
        terminal: true,
        turnId: 'w-quota-1',
        error: 'Usage limit reached until tomorrow',
      },
    ]);

    const quotaItem = rig.bots.listItems(bot.id).find(i => i.id === createdQuotaItem.id);
    assert.equal(quotaItem?.status, 'needs_you');
    assert.equal(rig.boundChannelAlerts.length, alertsAfterCoordErr + 1);
    assert.match(rig.boundChannelAlerts[rig.boundChannelAlerts.length - 1]!.content, /Usage limit reached/);

    // 3. Coordinator wakeup delivery fails when Worker crashes -> fallback urgent alert still fires!
    rig.bots.observeChatEvents([{ sessionId: homeSessionId, type: 'model_update' }]);
    rig.setDeliveryFailure('Engine session temporarily unavailable');
    rig.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeSessionId,
      threadId: 'worker-delivery-fail',
      title: 'Nightly backup',
      prompt: 'Upload archive',
    });
    const alertsBeforeDeliveryFail = rig.boundChannelAlerts.length;
    const desktopBeforeDeliveryFail = rig.urgentDesktopAlerts.length;
    rig.bots.observeChatEvents([
      {
        sessionId: 'worker-delivery-fail',
        type: 'api_error',
        terminal: true,
        turnId: 'w-df-1',
        error: 'S3 bucket credentials expired',
      },
    ]);
    await new Promise(resolve => setImmediate(resolve));

    assert.equal(rig.boundChannelAlerts.length, alertsBeforeDeliveryFail + 1);
    assert.equal(rig.urgentDesktopAlerts.length, desktopBeforeDeliveryFail + 1);
    assert.match(rig.boundChannelAlerts[rig.boundChannelAlerts.length - 1]!.content, /S3 bucket credentials expired/);

    await rig.bots.close();
  });
});
