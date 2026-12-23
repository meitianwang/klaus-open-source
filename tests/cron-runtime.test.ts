import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '../main/ipc/contract';
import { IpcHandlerError } from '../main/ipc/registry';
import { object, string, type JsonObject } from '../main/services/service-types';
import { deleteCronTaskWithSessions } from '../main/services/cron-cleanup';
import { CronStore } from '../main/services/cron-store';
import { BotsService } from '../main/services/bots';
import { DesktopNotifications } from '../main/services/notifications';
import type { DelegationDeliveryRequest } from '../main/sessions/service';
import { HOST_VERIFIED_SCHEDULED_BOT_HEADER } from '../contracts/thread-delegation';
import { effectiveCronRunStatus } from '../contracts/cron-runs';
import { CronRuntime, nextScheduledSlot, type CronRuntimeDeps } from '../main/services/cron-runtime';
import { CRON_TOOL_SPECS, cronToolResultText, cronToolScheduleLabel, executeCronTool } from '../main/services/cron-tools';
import { backfillCronAutomationSessionMetadata } from '../main/services/cron-metadata';
import { kvGet, withSettingsDb, withSettingsTransaction } from '../main/services/settings';
import { vectorPath } from '../main/paths';
import { DynamicTools } from '../main/sessions/dynamic-tools';
import { assert, assertEqual, assertDeepEqual, assertRejects, Harness, waitFor } from './harness';

const h = new Harness(), roots: string[] = [];
function fixture(extra: Partial<CronRuntimeDeps> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'klaus-cron-')); roots.push(root);
  const store = new CronStore(root), sent: string[] = [], interrupted: string[] = [], pushes: Json[] = [];
  let count = 0, now = Date.now();
  const runtime = new CronRuntime({ store, now: () => now, newSession: async () => ({ id: `session-${++count}` }),
    send: async id => { sent.push(id); }, interrupt: async id => { interrupted.push(id); }, rendererId: id => id,
    push: (_channel, value) => { pushes.push(value); }, log: () => {}, ...extra });
  const add = (id: string, props: JsonObject = {}) => store.upsertTask({ id, name: id, schedule: '* * * * *', prompt: 'Task', enabled: true, createdAt: now - 60_000, ...props });
  return { root, runtime, store, sent, interrupted, pushes, add, advance: (ms: number) => { now += ms; runtime.tick(); }, now: () => now };
}
const reports = JSON.parse(readFileSync(vectorPath('scheduled-bot-reports.json'), 'utf8')) as {
  cases: Array<[string, string, boolean, string[]]>;
};
for (const reuseSession of [false, true]) {
  for (const [notificationPolicy, outcome, duplicate, targets] of reports.cases) {
    h.test(`scheduled Bot report ${notificationPolicy} ${outcome} duplicate=${duplicate} reuse=${reuseSession}`, async () => {
      const deliveries: DelegationDeliveryRequest[] = [];
      const notices: string[] = [], sounds: string[] = [], unread: string[] = [];
      const notifications = new DesktopNotifications({
        focused: () => false, setting: () => undefined, rendererId: id => id,
        isBackground: id => id === 'run', isPrivate: () => false,
        show: notice => notices.push(notice.sessionId!), sound: kind => sounds.push(kind), log() {},
      });
      const f = fixture({
        newSession: async () => ({ id: reuseSession ? 'unexpected' : 'run' }),
        resolveReusableSession: async () => 'available',
        resolveBot: id => bots.get(id),
        duplicateBotNotifications: () => duplicate,
        notifyOutcome: value => notifications.cronOutcome(value),
        onBotRunStarted: (id, run) => bots.onAutomationRunStarted(id, run),
        onBotRunSettled: (id, run) => {
          bots.onAutomationRunSettled(id, run);
          bots.onAutomationRunSettled(id, run);
        },
      });
      const bots = new BotsService({
        configRoot: f.root, cronStore: f.store, cronRuntime: f.runtime,
        sessions: {
          newSession: async () => ({ id: 'home' }), rename: async () => null,
          async deliverDelegation(target, request) {
            assertEqual(target, 'home', 'report targets the owner');
            deliveries.push(request);
            return { ok: true, route: 'turn', archived: false, overridesApplied: false };
          },
        },
      });
      try {
        const { bot } = await bots.create({ name: 'Patrol', glyph: 'terminal', tone: 'forest' });
        f.add('patrol', { botId: bot.id, notificationPolicy, reuseSession });
        if (reuseSession) f.store.setTaskSession('patrol', 'run');
        const run = await f.runtime.runNow('patrol');
        assertEqual(run.ok, true, 'run admitted');
        const started = { type: 'productEvent' as const, method: 'turn/started', params: {
          sessionId: 'run', submissionId: 'request', detail: { turnId: 'execution' },
        } };
        f.runtime.observeEngine(started);
        notifications.observeEngine(started);
        const item = bots.listItems(bot.id)[0]!;
        assertEqual(item.status, 'working', 'running on the board');
        assertDeepEqual(item.linkedSessionIds, ['run'], 'links the real session');
        assertDeepEqual(item.linkedAutomationIds, ['patrol'], 'links the task');
        f.runtime.observeEngine({ type: 'productEvent', method: 'item/completed', params: {
          sessionId: 'run', item: outcome === 'soft' ? { type: 'tool_call', error: 'offline' } : { type: 'agent_message', text: 'Report body' },
        } });
        const failed = outcome === 'failed';
        notifications.observeEngine({ type: 'turnCompleted', params: { sessionId: 'run', turnId: 'request',
          result: { stopReason: failed ? 'failed' : 'completed', finalText: 'Report body' } } });
        f.runtime.observeChat([{ type: failed ? 'api_error' : 'done', terminal: true, error: 'offline', sessionId: 'run', turnId: 'execution' }]);
        if (!f.runtime.suppressCompletion('run', failed, 'execution')) unread.push('run');
        await waitFor(() => !(f.runtime.status().running as Json[]).length, 2000, 'run settled');
        assertEqual(bots.listItems(bot.id).length, 1, 'duplicate receipts do not create items');
        assertEqual(bots.listItems(bot.id)[0]?.status, outcome === 'success' ? 'done' : 'needs_you', 'settled state');
        assertEqual(deliveries.length, Number(targets.includes('home')), 'one wakeup when eligible');
        if (deliveries.length) {
          const request = deliveries[0]!;
          assertEqual(request.reportSessionId, 'run', 'source preserved for navigation');
          assert(request.botWorkerWakeup && request.systemReminders?.[0]?.startsWith(HOST_VERIFIED_SCHEDULED_BOT_HEADER), 'trusted unattended reminder');
          assert(request.systemReminders?.some(text => text.includes('::created-thread{threadId="run"}')), 'direct session link');
          const turnId = `delegation-report-${request.reportRunId}`;
          const homeStart = { type: 'productEvent' as const, method: 'turn/started', params: {
            sessionId: 'home', submissionId: turnId, detail: { turnId: 'summary' },
          } };
          bots.observeReportEvent(homeStart, id => id);
          notifications.observeEngine(homeStart);
          const terminal = { type: 'turnCompleted' as const, params: { sessionId: 'home', turnId: 'summary',
            result: { stopReason: 'completed', finalText: 'Result summary' } } };
          bots.observeReportEvent(terminal, id => id);
          notifications.observeEngine(terminal);
          notifications.observeEngine(terminal);
          if (!f.runtime.suppressCompletion('home', false)) unread.push('home');
        }
        assertDeepEqual(notices, targets, 'desktop targets');
        assertDeepEqual(unread, targets, 'unread recipients');
        assertEqual(sounds.length, targets.length, 'sounds');
        assertEqual(f.pushes.length, Number(outcome !== 'success' && duplicate), 'failure toasts');
        assertEqual(f.store.pendingBotReports().length, 0, 'receipt committed');
      } finally {
        await f.runtime.close();
        await bots.close();
        notifications.close();
      }
    });
  }
}
h.test('a busy or paused Bot queues reports, isolates decisions across reuse and ignores late receipts', async () => {
  const deliveries: DelegationDeliveryRequest[] = [];
  let busy = true, attempts = 0;
  const f = fixture({
    resolveBot: id => bots.get(id),
    onBotRunStarted: (id, run) => bots.onAutomationRunStarted(id, run),
    onBotRunSettled: (id, run) => bots.onAutomationRunSettled(id, run),
  });
  const bots = new BotsService({
    configRoot: f.root, cronStore: f.store, cronRuntime: f.runtime, wakeupRetryBackoffMs: [5],
    sessions: {
      newSession: async () => ({ id: 'home' }), rename: async () => null,
      isSessionWorking: () => busy,
      async deliverDelegation(target, request) {
        assertEqual(target, 'home', 'no rerouting');
        if (++attempts === 1) return { ok: false, error: 'temporary outage' };
        deliveries.push(request);
        return { ok: true, route: 'turn', archived: false, overridesApplied: false };
      },
    },
  });
  try {
    const { bot } = await bots.create({ name: 'Ops' });
    f.add('daily', { botId: bot.id, notificationPolicy: 'all_runs', reuseSession: true });
    await bots.update({ id: bot.id, paused: true });
    f.advance(120000);
    assertEqual(f.store.listRuns().length, 0, 'automatic slots respect pause');
    const sessionId = string((await f.runtime.runNow('daily')).sessionId);
    const complete = (turnId: string) => f.runtime.observeChat([{ sessionId, type: 'done', turnId }]);
    const report = (id: number, text: string) => bots.observeReportEvent({ type: 'turnCompleted',
      params: { sessionId: 'home', turnId: `delegation-report-${id}`, result: { stopReason: 'completed', finalText: text } } }, id => id);
    complete('turn-1');
    await waitFor(() => f.store.pendingBotReports().length === 1, 1000, 'paused report stored');
    assertEqual(attempts, 0, 'no paused wakeup');
    await bots.update({ id: bot.id, paused: false });
    await waitFor(() => !!bots.get(bot.id)?.homeSessionId, 1000, 'home available');
    await new Promise(resolve => setImmediate(resolve));
    assertEqual(attempts, 0, 'no steer');
    busy = false;
    bots.observeChatEvents([{ type: 'done', sessionId: 'home' }]);
    await waitFor(() => deliveries.length === 1, 3000, 'rejected delivery retried');
    assertEqual(attempts, 2, 'single retry');
    report(1, 'Decision needed: Which region?');
    const decision = bots.listItems(bot.id)[0]!;
    assertEqual(decision.purpose, 'decision', 'uses the decision lifecycle');
    assertEqual(decision.question, 'Which region?', 'question extracted');
    assertEqual((await f.runtime.runNow('daily')).sessionId, sessionId, 'same chat');
    complete('turn-1');
    assertEqual(f.runtime.suppressCompletion(String(sessionId), false, 'turn-1'), true, 'late terminal keeps its original policy');
    await new Promise(resolve => setImmediate(resolve));
    assertEqual(f.store.listRuns()[0]?.status, 'running', 'old receipt cannot settle current run');
    complete('turn-2');
    await waitFor(() => deliveries.length === 2, 1000, 'new report');
    report(1, 'Result');
    assertEqual(f.store.pendingBotReports().length, 1, 'old report cannot acknowledge current one');
    report(2, 'Clean');
    assertEqual(bots.listItems(bot.id).find(i => i.id === decision.id)?.status, 'needs_you', 'prior decision retained');
    bots.upsertItem({ id: decision.id, botId: bot.id, status: 'done', note: 'West', noteRole: 'user', expectedUpdatedAt: decision.updatedAt });
    report(1, 'Decision needed: Which region?');
    assertEqual(bots.listItems(bot.id).filter(i => i.status === 'needs_you').length, 0, 'answered decision stays closed');
    assertEqual(f.store.listRuns().length, 2, 'reports never schedule a run');
  } finally {
    await f.runtime.close();
    await bots.close();
  }
});

h.test('a prolonged report outage leaves a review card until delivery, without retrying execution', async () => {
  let attempts = 0;
  const f = fixture({
    resolveBot: id => bots.get(id),
    onBotRunStarted: (id, run) => bots.onAutomationRunStarted(id, run),
    onBotRunSettled: (id, run) => bots.onAutomationRunSettled(id, run),
  });
  const bots = new BotsService({
    configRoot: f.root, cronStore: f.store, cronRuntime: f.runtime, wakeupRetryBackoffMs: [5],
    sessions: {
      newSession: async () => ({ id: 'home' }), rename: async () => null,
      async deliverDelegation() {
        if (++attempts <= 3) throw new Error('Offline');
        return { ok: true, route: 'turn', archived: false, overridesApplied: false };
      },
    },
  });
  try {
    const { bot } = await bots.create({ name: 'Ops' });
    f.add('patrol', { botId: bot.id, notificationPolicy: 'all_runs' });
    const { sessionId } = await f.runtime.runNow('patrol');
    f.runtime.observeChat([{ type: 'done', sessionId: string(sessionId) }]);
    await waitFor(() => attempts === 4, 1500, 'retry admitted');
    assertEqual(bots.listItems(bot.id)[0]?.status, 'needs_you', 'outage is visible until a receipt arrives');
    assertEqual(f.store.pendingBotReports().length, 1, 'admission alone is not a receipt');
    bots.observeReportEvent({ type: 'turnCompleted', params: { sessionId: 'home', turnId: 'delegation-report-1',
      result: { stopReason: 'completed', finalText: '需要你确认：是否继续？' } } }, id => id);
    const items = bots.listItems(bot.id);
    assertEqual(items.length, 1, 'same ledger row');
    assertEqual(items[0]?.question, '是否继续？', 'the actual decision replaces the temporary alert');
    assertEqual(f.store.pendingBotReports().length, 0, 'receipt recorded');
    assertEqual(f.sent.length, 1, 'only one scheduled execution');
  } finally {
    await f.runtime.close();
    await bots.close();
  }
});

h.test('restart recovers the original owner, skips acknowledged history and reports startup failures without fabricated links', async () => {
  const deliveries: DelegationDeliveryRequest[] = [];
  const f = fixture({
    newSession: async () => { throw new Error('Workspace unavailable'); },
    resolveBot: id => bots.get(id),
    onBotRunSettled: (id, run) => bots.onAutomationRunSettled(id, run),
  });
  const bots = new BotsService({
    configRoot: f.root, cronStore: f.store, cronRuntime: f.runtime,
    sessions: {
      newSession: async () => ({ id: 'original-home' }), rename: async () => null,
      readStoredHistory: async (): Promise<Json> => ({ messages: [
        { role: 'user', turnId: 'saved', localRender: { reportRunId: 1, reportOnly: true, botWorkerWakeup: true } },
        { role: 'assistant', turnId: 'saved', isFinalReply: true, text: 'Summary already delivered' },
      ] }),
      async deliverDelegation(target, request) {
        assertEqual(target, 'original-home', 'delivered to original owner');
        deliveries.push(request);
        return { ok: true, route: 'turn', archived: false, overridesApplied: false };
      },
    },
  });
  try {
    const { bot } = await bots.create({ name: 'Original' });
    const other = (await bots.create({ name: 'New owner' })).bot;
    f.add('daily', { botId: bot.id, reuseSession: true });
    const oldTask = f.store.getTask('daily')!;
    const first = f.store.createRun('daily', 'Before', 'scheduled', bot.id, 'all_runs');
    f.store.bindSession(first.runId, 'shared');
    f.store.finishRun(first.runId, 'success', 90, null, 'Saved result');
    const second = f.store.createRun('daily', 'Before', 'scheduled', bot.id);
    f.store.bindSession(second.runId, 'shared');
    f.add('daily', { botId: other.id, reuseSession: true });
    f.store.setTaskSession('daily', 'shared', oldTask);
    assertEqual(f.store.getTask('daily')?.sessionId, null, 'late bind rejected after owner change');
    f.runtime.start();
    await waitFor(() => deliveries.length > 0, 1000, 'restart delivery');
    assertEqual(deliveries[0]?.reportRunId, second.runId, 'stored answer not redelivered');
    assertEqual(bots.listItems(other.id).length, 0, 'no cross-owner item');
    assertEqual((await bots.activity({ id: other.id })).automations[0]?.lastRun, null, 'no cross-owner history');
    assertDeepEqual(f.store.listRuns({}, other.id), [], 'no prior media candidates for the new owner');
    assertEqual(bots.listItems(bot.id).find(item => item.id === `run-${second.runId}`)?.needsYouReason, 'automation_failed', 'interrupted run needs attention');
    bots.observeReportEvent({ type: 'turnCompleted', params: { sessionId: 'original-home', turnId: 'delegation-report-2',
      result: { stopReason: 'completed', finalText: 'Interrupted' } } }, id => id);
    assertEqual(f.store.pendingBotReports().length, 0, 'restart queue drained');
    f.add('offline', { botId: bot.id });
    assertEqual((await f.runtime.runNow('offline')).ok, false, 'caller sees startup failure');
    await waitFor(() => deliveries.length === 2, 1000, 'startup failure delivered');
    assertDeepEqual(bots.listItems(bot.id).find(i => i.id === 'run-3')?.linkedSessionIds, [], 'no placeholder');
    assert(!deliveries[1]?.systemReminders?.some(row => row.includes('::created-thread')), 'no placeholder link');
  } finally {
    await f.runtime.close();
    await bots.close();
  }
});

h.test('cron slots honor timezone and precision without replaying the boundary', async () => {
  const after = Date.parse('2026-09-08T00:00:00Z');
  assertEqual(nextScheduledSlot('0 9 * * *', 'Asia/Shanghai', after), Date.parse('2026-09-08T01:00:00Z'), 'named timezone');
  assertEqual(nextScheduledSlot('* * * * * *', 'UTC', after), after + 1000, 'six-field precision');
  assertEqual(nextScheduledSlot('0 0 * * *', 'UTC', after), after + 86400_000, 'strictly after boundary');
  assertEqual(nextScheduledSlot('invalid', 'UTC', after), null, 'invalid schedule');
  assert(nextScheduledSlot('* * * * *', 'Not/AZone', after) !== null, 'old invalid timezone falls back to local');
});
h.test('scheduler skips busy, disabled and past slots, including a backwards clock', async () => {
  const f = fixture(); f.add('scheduled'); f.add('disabled', { enabled: false });
  f.advance(120_000);
  await waitFor(() => f.sent.length === 1, 1000, 'first scheduled turn');
  f.advance(120_000);
  assertEqual(f.sent.length, 1, 'busy task did not queue a second run');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'settled');
  f.advance(-120_000); f.advance(120_000);
  assertEqual(f.sent.length, 1, 'backwards clock did not replay a completed slot');
  await f.runtime.close();
});
h.test('scheduled runs stamp the trigger message with its automation provenance', async () => {
  const stamps: Json[] = [];
  const f = fixture({ send: async (_id, _prompt, display) => { stamps.push(display as Json); } });
  f.add('stamped', { enabled: false });
  void f.runtime.runNow('stamped');
  await waitFor(() => stamps.length === 1, 1000, 'trigger message sent with its display snapshot');
  assertDeepEqual(stamps[0], { origin: 'automation', taskId: 'stamped', taskName: 'stamped', runId: 1, triggerType: 'manual' } as Json,
    'the send carries the snapshot the live frame and replayed history render as provenance');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'settled');
  await f.runtime.close();
});
h.test('manual runs return the actual session, reserve synchronously and persist soft tool failures', async () => {
  const f = fixture(); f.add('manual', { enabled: false, deleteAfterRun: true });
  const first = f.runtime.runNow('manual');
  assertEqual((await f.runtime.runNow('manual')).ok, false, 'duplicate manual launch refused before session startup');
  assertEqual((await first).sessionId, 'session-1', 'no placeholder session is exposed to the UI');
  f.runtime.observeEngine({ type: 'productEvent', method: 'item/completed', params: { sessionId: 'session-1', item: { type: 'tool_call', toolName: 'Bash', status: 'failed', error: 'Exit failed\nDetails' } } });
  f.runtime.observeChat([{ type: 'done', sessionId: 'another' }, { type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => f.store.listRuns()[0]?.status === 'success', 1000, 'run finalized');
  assertEqual(f.store.listRuns()[0]?.error, 'Bash: Exit failed', 'tool failure retained alongside success');
  assertEqual(f.store.getTask('manual')?.enabled, false, 'one-shot disabled');
  assertEqual(object(f.pushes[0]).soft, true, 'soft failure announced');
  await f.runtime.close();
});
h.test('scheduled runs freeze the stored model pick and project directory onto the new session', async () => {
  const sessions: Array<Record<string, unknown>> = [];
  const f = fixture({ newSession: async options => { sessions.push(options as Record<string, unknown>); return { id: `session-${sessions.length}` }; } });
  f.add('bound', { enabled: false, model: 'codex:fixture', thinking: 'high', workdir: '/tmp/proj' });
  f.add('plain', { enabled: false });
  f.add('workspace', { enabled: false, workspaceId: 'workspace-1', permissionPreset: 'default' });
  await f.runtime.runNow('bound');
  await f.runtime.runNow('plain');
  await f.runtime.runNow('workspace');
  const bound = object(sessions[0]), plain = object(sessions[1]);
  const workspace = object(sessions[2]);
  const boundAutomation = object(object(bound.hostMetadata).automation);
  assertEqual(string(boundAutomation.model), 'codex:fixture', 'model frozen into run metadata');
  assertEqual(string(boundAutomation.thinking), 'high', 'thinking frozen into run metadata');
  assertEqual(string(bound.workdir), '/tmp/proj', 'project directory handed to session creation');
  assertEqual(string(bound.projectRoot), '/tmp/proj', 'project membership follows the scheduled project directory');
  assertDeepEqual(object(bound.runtimePolicyOverride), { approvalPolicy: 'never', sandboxMode: 'danger-full-access', approvalsReviewer: 'user', sandboxNetworkAllowed: true }, 'legacy task keeps unrestricted execution');
  assert(!Object.hasOwn(plain, 'workdir'), 'projectless task creates a scratch session');
  assert(!Object.hasOwn(plain, 'workspaceId'), 'projectless task does not bind a workspace');
  assertDeepEqual(object(workspace.runtimePolicyOverride), { approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer: 'user', sandboxNetworkAllowed: false }, 'workspace task initializes from its saved preset');
  assertEqual(string(workspace.workspaceId), 'workspace-1', 'workspace handed to session creation');
  assert(!Object.hasOwn(workspace, 'workdir'), 'workspace task does not also bind one project directory');
  await f.runtime.close();
});
h.test('scheduled runs initialize each saved permission preset through the ordinary policy mapping', async () => {
  const sessions: Array<Record<string, unknown>> = [];
  const f = fixture({ newSession: async options => { sessions.push(options as Record<string, unknown>); return { id: `session-${sessions.length}` }; } });
  f.add('default', { enabled: false, permissionPreset: 'default' });
  f.add('auto', { enabled: false, permissionPreset: 'auto' });
  f.add('bypass', { enabled: false, permissionPreset: 'bypassPermissions' });
  await f.runtime.runNow('default');
  await f.runtime.runNow('auto');
  await f.runtime.runNow('bypass');
  assertDeepEqual(object(sessions[0]).runtimePolicyOverride, { approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer: 'user', sandboxNetworkAllowed: false }, 'default asks for approval in the workspace');
  assertDeepEqual(object(sessions[1]).runtimePolicyOverride, { approvalPolicy: 'on-request', sandboxMode: 'workspace-write', approvalsReviewer: 'auto_review', sandboxNetworkAllowed: false }, 'automatic approval keeps the workspace sandbox');
  assertDeepEqual(object(sessions[2]).runtimePolicyOverride, { approvalPolicy: 'never', sandboxMode: 'danger-full-access', approvalsReviewer: 'user', sandboxNetworkAllowed: true }, 'bypass removes ordinary approval prompts');
  await f.runtime.close();
});
h.test('scheduled sessions receive the saved execution mode and both overrides', async () => {
  const sessions: Parameters<CronRuntimeDeps['newSession']>[0][] = [];
  const f = fixture({ newSession: async options => { sessions.push(options); return { id: `mode-${sessions.length}` }; } });
  const modes = ['default', 'orchestrate', 'parallel'];
  for (const executionMode of modes) {
    f.add(executionMode, { enabled: false, executionMode });
    assertEqual(f.store.getTask(executionMode)?.executionMode, executionMode, 'mode persists');
    await f.runtime.runNow(executionMode);
  }
  assertDeepEqual(sessions.map(options => [options.orchestrationModeOverride, options.ultraModeOverride,
    object(options.hostMetadata.automation).executionMode]),
  [[false, false, 'default'], [true, false, 'orchestrate'], [false, true, 'parallel']], 'exact startup overrides and metadata');
  await assertRejects(() => Promise.resolve(f.add('invalid', { executionMode: 'invalid' })), 'invalid input mode is rejected');
  withSettingsTransaction(f.store.configRoot, db => db.exec("UPDATE cron_tasks SET execution_mode='invalid' WHERE id='default'"));
  await assertRejects(() => Promise.resolve(f.store.getTask('default')), 'invalid stored mode is rejected');
  await f.runtime.close();
});
h.test('scheduled tasks can add, switch, retain and clear their delivery binding', async () => {
  const f = fixture();
  f.add('binding');
  assertEqual(f.store.getTask('binding')?.channelBinding, null, 'starts unbound');
  for (const channelId of ['first', 'second']) {
    const channelBinding = { channelId, targetId: 'chat' };
    f.add('binding', { channelBinding });
    assertDeepEqual(f.store.getTask('binding')?.channelBinding, channelBinding, 'binding updates');
  }
  f.add('binding');
  assertDeepEqual(f.store.getTask('binding')?.channelBinding, { channelId: 'second', targetId: 'chat' }, 'omission retains binding');
  for (const channelBinding of [[], {}, { channelId: 'second', targetId: ' ' }] as Json[]) {
    await assertRejects(() => Promise.resolve(f.add('binding', { channelBinding })), 'invalid binding is rejected');
  }
  f.add('binding', { channelBinding: null });
  assertEqual(f.store.getTask('binding')?.channelBinding, null, 'null clears binding');
  await f.runtime.close();
});
h.test('task location and permission fields are persisted and validated', async () => {
  const f = fixture();
  f.add('project', { workdir: '/tmp/project', permissionPreset: 'auto' });
  f.add('workspace', { workspaceId: 'workspace-1', permissionPreset: 'default' });
  assertDeepEqual(f.store.getTask('project'), {
    id: 'project', name: 'project', description: null, schedule: '* * * * *', prompt: 'Task', enabled: true,
    thinking: null, deleteAfterRun: false, timezone: null, channelBinding: null,
    createdBy: 'manual', notificationPolicy: 'failed_runs_only', model: null, workdir: '/tmp/project',
    workspaceId: null, permissionPreset: 'auto', executionMode: 'default', botId: null,
    reuseSession: false, sessionId: null, createdAt: f.store.getTask('project')!.createdAt,
    updatedAt: f.store.getTask('project')!.updatedAt,
  }, 'project location and permission persist');
  f.add('bot-owned', { botId: 'dev-bot', permissionPreset: 'auto' });
  assertEqual(f.store.getTask('bot-owned')?.botId, 'dev-bot', 'bot ownership persists');
  assertEqual(f.store.getTask('workspace')?.workspaceId, 'workspace-1', 'workspace identity persists');
  assertEqual(f.store.getTask('workspace')?.workdir, null, 'workspace task stores no project directory');
  assertEqual(f.store.getTask('workspace')?.permissionPreset, 'default', 'explicit default preset persists');
  await assertRejects(() => Promise.resolve(f.add('both', { workdir: '/tmp/project', workspaceId: 'workspace-1' })), 'location choices are mutually exclusive');
  await assertRejects(() => Promise.resolve(f.add('bad-preset', { permissionPreset: 'always' })), 'unknown permission presets are rejected');
  await assertRejects(() => Promise.resolve(f.add('bad-workspace', { workspaceId: 42 })), 'non-string workspace ids are rejected');
  assertEqual(f.store.getTask('both'), null, 'invalid task is not stored');
  await f.runtime.close();
});
h.test('legacy task rows gain unrestricted permission during migration', async () => {
  const f = fixture();
  f.add('legacy', { workdir: '/tmp/legacy' });
  withSettingsTransaction(f.store.configRoot, db => {
    db.exec('ALTER TABLE cron_tasks DROP COLUMN permission_preset');
    db.exec('ALTER TABLE cron_tasks DROP COLUMN workspace_id');
    db.exec('ALTER TABLE cron_tasks DROP COLUMN execution_mode');
  });
  const migrated = f.store.getTask('legacy')!;
  assertEqual(migrated.executionMode, 'default', 'pre-mode task defaults to ordinary execution');
  assertEqual(migrated.permissionPreset, 'bypassPermissions', 'pre-policy task keeps its previous unrestricted behavior');
  assertEqual(migrated.workdir, '/tmp/legacy', 'legacy project binding is retained');
  assertEqual(migrated.workspaceId, null, 'legacy task is not silently bound to a workspace');
  await f.runtime.close();
});
h.test('corrupted persisted permission presets are rejected instead of being promoted to full access', async () => {
  const f = fixture();
  f.add('corrupt', { workdir: '/tmp/corrupt' });
  withSettingsTransaction(f.store.configRoot, db => {
    db.prepare("UPDATE cron_tasks SET permission_preset='dangerous' WHERE id='corrupt'").run();
  });
  const error = await assertRejects(() => Promise.resolve(f.store.getTask('corrupt')), 'corrupted stored preset is refused');
  assert(typeof error === 'object' && error != null && String((error as Error).message).includes('invalid stored permission preset'), 'the refusal explains the bad preset');
  const runNow = await f.runtime.runNow('corrupt');
  assertEqual(runNow.ok, false, 'a corrupted task cannot start');
  assert(typeof runNow.error === 'string' && runNow.error.includes('invalid stored permission preset'), 'the run failure surfaces the same explanation');
  await f.runtime.close();
});
h.test('invalid runtime permission snapshots settle failed runs without starting a session', async () => {
  let starts = 0;
  const f = fixture({ newSession: async () => { starts++; return { id: 'unexpected' }; } });
  f.add('invalid-snapshot');
  const task = f.store.getTask('invalid-snapshot')!;
  f.store.getTask = () => ({ ...task, permissionPreset: 'unsupported' });
  const result = await f.runtime.runNow('invalid-snapshot');
  assertEqual(result.ok, false, 'the run reports its invalid initialization policy');
  await waitFor(() => f.store.listRuns()[0]?.status === 'failed', 1000, 'invalid startup is finalized');
  assertEqual(starts, 0, 'no execution session is created');
  assertDeepEqual(f.runtime.status().running, [], 'the failed run releases scheduler ownership');
  await f.runtime.close();
});
h.test('startup cancellation cannot start a late engine turn and shutdown waits for ownership', async () => {
  let release!: (value: Json) => void;
  const starting = new Promise<Json>(resolve => { release = resolve; });
  const f = fixture({ newSession: () => starting }); f.add('late');
  const launch = f.runtime.runNow('late');
  let closed = false;
  const stopping = f.runtime.close().then(() => { closed = true; });
  await Promise.resolve(); assertEqual(closed, false, 'shutdown still owns the pending startup');
  release({ id: 'late-session' });
  await stopping;
  assertEqual((await launch).ok, false, 'cancelled startup is not success');
  assertEqual(f.sent.length, 0, 'no late turn after shutdown');
  assertEqual(f.store.listRuns()[0]?.status, 'stopped', 'cancelled run is neutral and terminal');
  assertEqual(f.store.listRuns()[0]?.error, null, 'shutdown does not persist an error');
  assertEqual(f.pushes.length, 0, 'shutdown does not announce a failure');
});
h.test('manual stops discard soft errors without failure notices or channel delivery', async () => {
  const notices: unknown[] = [], deliveries: string[] = [];
  const f = fixture({ notifyOutcome: value => { notices.push(value); }, deliver: async (_binding, text) => { deliveries.push(text); } });
  f.add('stop', { channelBinding: { channelId: 'test', targetId: 'test' }, notificationPolicy: 'all_runs' });
  await f.runtime.runNow('stop');
  f.runtime.observeEngine({ type: 'productEvent', method: 'item/completed', params: { sessionId: 'session-1', item: { type: 'tool_call', toolName: 'Bash', status: 'failed', error: 'Partial tool error' } } });
  f.runtime.observeEngine({ type: 'productEvent', method: 'item/completed', params: { sessionId: 'session-1', item: { type: 'agent_message', text: 'Partial response' } } });
  f.runtime.observeChat([{ type: 'interrupted', sessionId: 'session-1' }, { type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'stopped run finalized');
  assertEqual(f.store.listRuns()[0]?.status, 'stopped', 'manual stop is terminal without success or failure');
  assertEqual(f.store.listRuns()[0]?.error, null, 'soft errors do not turn the stop into a failure');
  assertEqual(f.store.listRuns({ status: 'failed' }).length, 0, 'stopped run is absent from failures');
  assertEqual(f.store.listRuns({ status: 'success' }).length, 0, 'stopped run is absent from successes');
  assertEqual(f.store.listRuns({ status: 'stopped' }).length, 1, 'stopped run remains in history');
  assertDeepEqual([f.pushes.length, notices.length, deliveries.length], [0, 0, 0], 'intentional stops are silent on every outcome surface');
  await f.runtime.close();
});
h.test('shutdown remains stopped when an in-flight send rejects during interruption', async () => {
  let rejectSend!: (error: Error) => void;
  const sending = new Promise<void>((_resolve, reject) => { rejectSend = reject; });
  const f = fixture({ send: () => sending, interrupt: async () => { rejectSend(new Error('Turn interrupted')); return { ok: true }; } });
  f.add('shutdown');
  await f.runtime.runNow('shutdown');
  await f.runtime.close();
  assertEqual(f.store.listRuns()[0]?.status, 'stopped', 'send rejection cannot overwrite the settled stop');
  assertEqual(f.store.listRuns()[0]?.error, null, 'cancellation rejection is not an execution error');
  assertEqual(f.pushes.length, 0, 'no failure event');
});
h.test('shutdown remains stopped when pending session startup rejects', async () => {
  let rejectStartup!: (error: Error) => void;
  const startup = new Promise<Json>((_resolve, reject) => { rejectStartup = reject; });
  const f = fixture({ newSession: () => startup }); f.add('startup');
  const launch = f.runtime.runNow('startup');
  const closing = f.runtime.close();
  rejectStartup(new Error('Host closing'));
  await closing;
  assertEqual((await launch).ok, false, 'startup did not run');
  assertEqual(f.store.listRuns()[0]?.status, 'stopped', 'startup rejection preserves intentional shutdown');
  assertEqual(f.pushes.length, 0, 'no failure event');
});
h.test('terminal execution errors, authentication errors and engine exits remain failures', async () => {
  const f = fixture(); f.add('error'); f.add('auth'); f.add('exit');
  await f.runtime.runNow('error');
  f.runtime.observeChat([{ type: 'api_error', terminal: true, sessionId: 'session-1', error: 'Provider unavailable' }, { type: 'interrupted', sessionId: 'session-1' }]);
  await waitFor(() => f.store.listRuns({ taskId: 'error' })[0]?.status === 'failed', 1000, 'terminal API failure');
  assertEqual(f.store.listRuns({ taskId: 'error' })[0]?.error, 'Provider unavailable', 'later interruption cannot hide the failure');
  await f.runtime.runNow('auth');
  f.runtime.observeChat([{ type: 'auth_required', sessionId: 'session-2', reason: 'Token expired' }, { type: 'interrupted', sessionId: 'session-2' }]);
  await waitFor(() => f.store.listRuns({ taskId: 'auth' })[0]?.status === 'failed', 1000, 'authentication failure');
  assertEqual(f.store.listRuns({ taskId: 'auth' })[0]?.error, 'Token expired', 'authentication interruption remains a failure');
  await f.runtime.runNow('exit');
  f.runtime.observeEngine({ type: 'streamClosed' });
  await waitFor(() => f.store.listRuns({ taskId: 'exit' })[0]?.status === 'failed', 1000, 'engine failure');
  assertEqual(f.store.listRuns({ taskId: 'exit' })[0]?.error, 'Engine process exited mid-run', 'engine error retained');
  assertEqual(f.pushes.length, 3, 'actual failures still announce their errors');
  await f.runtime.close();
});
h.test('manual startup failure reports through runNow without pushing a duplicate cron:failed toast', async () => {
  const f = fixture({ newSession: async () => { throw new Error('OAuth token refresh failed'); } });
  f.add('manual-fail', { enabled: false });
  const manual = await f.runtime.runNow('manual-fail');
  assertEqual(manual.ok, false, 'runNow returns startup failure directly');
  assertEqual(manual.error, 'OAuth token refresh failed', 'runNow carries the startup error message');
  await waitFor(() => f.store.listRuns({ taskId: 'manual-fail' })[0]?.status === 'failed', 1000, 'manual startup failure persisted');
  assertEqual(f.pushes.length, 0, 'manual startup failure does not push a duplicate cron:failed event');

  f.add('scheduled-fail', { enabled: true });
  f.advance(120_000);
  await waitFor(() => f.store.listRuns({ taskId: 'scheduled-fail' })[0]?.status === 'failed', 1000, 'scheduled startup failure persisted');
  assertEqual(f.pushes.length, 1, 'background scheduled startup failure still pushes cron:failed');
  assertEqual(object(f.pushes[0]).taskId, 'scheduled-fail', 'background failure push identifies the scheduled task');
  await f.runtime.close();
});
h.test('restart recovery marks all abandoned running rows without changing completed history', async () => {
  const f = fixture(); f.add('task');
  const completed = f.store.createRun('task', 'task', 'manual'); f.store.finishRun(completed.runId, 'success', 12);
  f.store.createRun('task', 'task', 'manual');
  f.runtime.start();
  assertEqual(f.store.listRuns().filter(row => row.status === 'running').length, 0, 'recent crashed runs recovered too');
  assertEqual(f.store.listRuns().filter(row => row.status === 'success').length, 1, 'completed history unchanged');
  assertEqual(f.store.listRuns({ status: 'failed' })[0]?.error, 'interrupted (app restart)', 'unclean restart remains a failure');
  await f.runtime.close();
});
h.test('historical intentional stops migrate without changing genuine failures or run identity', async () => {
  const f = fixture(); f.add('history');
  const vector = JSON.parse(readFileSync(vectorPath('cron-run-status-vectors.json'), 'utf8')) as { cases: Array<{ status: string; error?: string; expected: string }> };
  for (const item of vector.cases) assertEqual(effectiveCronRunStatus(item), item.expected, 'shared run status vector');
  const rows = vector.cases.map(item => {
    const created = f.store.createRun('history', 'History', 'manual');
    f.store.bindSession(created.runId, `history-${created.runId}`);
    f.store.finishRun(created.runId, item.status, 123, item.error ?? null);
    return { ...item, id: created.runId };
  });
  withSettingsTransaction(f.store.configRoot, db => {
    db.prepare('DELETE FROM settings WHERE key=?').run('migrated.cron_stopped_runs_v1');
  });
  const migrated = f.store.listRuns();
  for (const item of rows) {
    const row = migrated.find(row => row.id === item.id)!;
    assertEqual(effectiveCronRunStatus({ status: String(row.status), error: typeof row.error === 'string' ? row.error : null }), item.expected, 'history status matches shared contract');
    assertEqual(row.sessionId, `history-${item.id}`, 'session navigation identity retained');
    assertEqual(row.durationMs, 123, 'duration retained');
    if (item.expected === 'stopped') {
      assertEqual(row.status, 'stopped', 'stop classification persisted');
      assertEqual(row.error, null, 'legacy stop error cleared');
    }
  }
  assertEqual(f.store.listRuns({ status: 'failed' }).length, rows.filter(row => row.expected === 'failed').length, 'failure filter uses migrated statuses');
  assertEqual(f.store.listRuns({ status: 'stopped' }).length, rows.filter(row => row.expected === 'stopped').length, 'stopped filter includes migrated rows');
  assertEqual(withSettingsDb(f.store.configRoot, db => Number(db.prepare("SELECT COUNT(*) AS count FROM cron_runs WHERE status='stopped' AND error IS NULL").get()!.count)), 4, 'migration is stored in SQLite');
  assertDeepEqual(f.store.listRuns(), migrated, 'migration is idempotent');
  await f.runtime.close();
});
h.test('Cron tools preserve the boundary between manual rows and tool-owned tasks', async () => {
  const f = fixture(); f.add('manual');
  const vector = JSON.parse(readFileSync(vectorPath('cron-tools-vectors.json'), 'utf8')) as Record<string, Json>;
  assertDeepEqual(CRON_TOOL_SPECS, vector.specs, 'model-visible definitions stay pinned');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {})), String(vector.missingCreateArguments), 'field validation is actionable');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', { cron: 'invalid', prompt: 'bad' })), String(vector.invalidExpression), 'invalid cron is explained');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', { cron: '0 0 31 2 *', prompt: 'bad' })), String(vector.unreachableExpression), 'impossible date is rejected promptly');
  assertEqual(cronToolScheduleLabel('0 9 * * 1-5'), String(vector.weekdayLabel), 'weekday schedule label');
  const created = executeCronTool(f.store, 'CronCreate', { cron: '0 9 * * 1-5', prompt: 'Reminder', recurring: false });
  assertEqual(created.success, true, 'created');
  const task = f.store.toolTasks()[0]!;
  assert(new RegExp(String(vector.idPattern)).test(String(task.id)), 'created id follows the public format');
  assertEqual(task.executionMode, 'default', 'omitted execution mode defaults');
  assertEqual(task.deleteAfterRun, true, 'one-shot persisted');
  assertEqual(task.permissionPreset, 'bypassPermissions', 'omitted permission keeps the unrestricted scheduled-task default');
  assert(cronToolResultText(executeCronTool(f.store, 'CronList', {})).includes('Weekdays at 9:00 AM（一次性）：Reminder'), 'list is human readable');
  const run = f.store.createRun(String(task.id), String(task.name), 'manual');
  f.store.finishRun(run.runId, 'success', 12);
  assertEqual(executeCronTool(f.store, 'CronDelete', { id: 'manual' }).success, false, 'model cannot delete a GUI task');
  assertEqual(executeCronTool(f.store, 'CronDelete', { id: task.id }).success, true, 'model can cancel its own task');
  assertEqual(f.store.listRuns({ taskId: String(task.id) }).length, 0, 'cancelling a tool task removes its run history');
  assertEqual(f.store.listTasks().length, 1, 'manual task remains intact');
  await f.runtime.close();
});
h.test('isRunSession stays true after a cron run settles and notifies hasChannelBinding accurately', async () => {
  const outcomes: Array<{ sessionId: string; status: string; hasChannelBinding?: boolean }> = [];
  const f = fixture({
    newSession: async () => ({ id: 'cron-run-session-1' }),
    notifyOutcome: value => { outcomes.push({ sessionId: value.sessionId, status: value.status, hasChannelBinding: value.hasChannelBinding }); },
    deliver: async () => {},
  });
  f.add('bound', { channelBinding: { channelId: 'fixture', targetId: 'chat' } });
  const launched = await f.runtime.runNow('bound');
  assertEqual(launched.ok, true, 'scheduled run started');
  f.runtime.observeChat([{ type: 'text_delta', sessionId: 'cron-run-session-1', delta: 'Done' }, { type: 'done', sessionId: 'cron-run-session-1' }]);
  await waitFor(() => outcomes.length === 1, 1000, 'cron outcome delivered');
  assertEqual(f.runtime.isRunSession('cron-run-session-1'), true, 'finished cron run session stays recognized after running map cleanup');
  assertEqual(f.store.hasRunSession('cron-run-session-1'), true, 'sqlite store recognizes persisted cron run session');
  assertEqual(outcomes[0]?.hasChannelBinding, true, 'notifyOutcome receives hasChannelBinding');
  await f.runtime.close();
});
h.test('CronCreate carries project, workspace and permission choices without losing strict validation', async () => {
  const f = fixture();
  const vector = JSON.parse(readFileSync(vectorPath('cron-tools-vectors.json'), 'utf8')) as Record<string, string>;
  const project = executeCronTool(f.store, 'CronCreate', {
    cron: '0 9 * * *', prompt: 'Project task', executionMode: 'orchestrate', workdir: '/tmp/project', permissionPreset: 'auto',
  });
  const workspace = executeCronTool(f.store, 'CronCreate', {
    cron: '0 10 * * *', prompt: 'Workspace task', executionMode: 'parallel', workspaceId: 'workspace-1', permissionPreset: 'default',
  });
  assertEqual(project.success, true, 'project task created');
  assertEqual(workspace.success, true, 'workspace task created');
  const tasks = f.store.toolTasks();
  assertDeepEqual(tasks.map(task => task.executionMode), ['orchestrate', 'parallel'], 'tool modes persist');
  for (const executionMode of ['', 'invalid']) {
    assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {
      cron: '0 12 * * *', prompt: 'Invalid', executionMode,
    })), vector.invalidExecutionMode, 'invalid execution mode rejected');
  }
  assertEqual(tasks[0]?.workdir, '/tmp/project', 'project directory retained');
  assertEqual(tasks[0]?.workspaceId, null, 'project task has no workspace');
  assertEqual(tasks[0]?.permissionPreset, 'auto', 'project task permission retained');
  assertEqual(tasks[1]?.workspaceId, 'workspace-1', 'workspace retained');
  assertEqual(tasks[1]?.workdir, null, 'workspace task has no project directory');
  assertEqual(tasks[1]?.permissionPreset, 'default', 'workspace task permission retained');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {
    cron: '0 11 * * *', prompt: 'Invalid', workdir: '/tmp/project', workspaceId: 'workspace-1',
  })), vector.mutuallyExclusiveLocation, 'mutually exclusive locations rejected');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {
    cron: '0 12 * * *', prompt: 'Invalid', permissionPreset: 'always',
  })), vector.invalidPermissionPreset, 'invalid permission preset rejected');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {
    cron: '0 12 * * *', prompt: 'Invalid', permissionPreset: '',
  })), vector.invalidPermissionPreset, 'empty permission preset rejected');
  assertEqual(cronToolResultText(executeCronTool(f.store, 'CronCreate', {
    cron: '0 13 * * *', prompt: 'Invalid', workdir: 42,
  })), 'Invalid arguments: workdir: Invalid input: expected string, received number', 'wrong field types rejected');
  assertEqual(f.store.toolTasks().length, 2, 'invalid create calls do not persist tasks');
  await f.runtime.close();
});
h.test('historical cron conversations receive automation metadata once', async () => {
  const f = fixture(); f.add('task');
  const run = f.store.createRun('task', 'Task', 'schedule'); f.store.bindSession(run.runId, 'history');
  const writes: Array<{ sessionId: string; automation: Record<string, Json> }> = [];
  const result = await backfillCronAutomationSessionMetadata(f.store, {
    backfillAutomationSessionMetadata: async (sessionId, automation) => { writes.push({ sessionId, automation }); },
  });
  assertDeepEqual(result, { skipped: false, updated: 1, missing: 0, retryNeeded: false }, 'first pass completes');
  assertDeepEqual(writes, [{ sessionId: 'history', automation: { taskId: 'task', taskName: 'Task', runId: run.runId, triggerType: 'schedule' } }], 'source metadata projected');
  assertEqual(kvGet('migrated.cron_automation_metadata_v1', f.store.configRoot), '1', 'completion marker persisted');
  assertEqual((await backfillCronAutomationSessionMetadata(f.store, { backfillAutomationSessionMetadata: async () => { throw new Error('must not run'); } })).skipped, true, 'completed migration does not repeat');
  await f.runtime.close();
});
h.test('automation metadata backfill distinguishes missing history from transient failures', async () => {
  const missing = fixture(); missing.add('task');
  const missingRun = missing.store.createRun('task', 'Task', 'manual'); missing.store.bindSession(missingRun.runId, 'gone');
  const missingResult = await backfillCronAutomationSessionMetadata(missing.store, {
    backfillAutomationSessionMetadata: async () => { throw new IpcHandlerError('SESSION_NOT_FOUND', 'gone'); },
  });
  assertDeepEqual(missingResult, { skipped: false, updated: 0, missing: 1, retryNeeded: false }, 'deleted history is terminal');
  assertEqual(kvGet('migrated.cron_automation_metadata_v1', missing.store.configRoot), '1', 'missing history still completes migration');

  const transient = fixture(); transient.add('task');
  const transientRun = transient.store.createRun('task', 'Task', 'manual'); transient.store.bindSession(transientRun.runId, 'retry');
  const transientResult = await backfillCronAutomationSessionMetadata(transient.store, {
    backfillAutomationSessionMetadata: async () => { throw new IpcHandlerError('ENGINE_REQUEST_FAILED', 'offline'); },
  });
  assertEqual(transientResult.retryNeeded, true, 'transient failure remains retryable');
  assertEqual(kvGet('migrated.cron_automation_metadata_v1', transient.store.configRoot), null, 'retryable migration is not marked complete');
  await missing.runtime.close(); await transient.runtime.close();
});
h.test('dynamic call outcomes are deduplicated, scoped and cancelled before shutdown', async () => {
  const replies: JsonObject[] = []; let executions = 0, cancelled = false;
  const tools = new DynamicTools({ request: async (_method, params) => { replies.push(params); }, knownSession: id => id === 'engine', log: () => {} });
  tools.register({ name: 'wait' }, (_args, _id, signal) => { executions++; return new Promise<Json>(resolve => {
    signal.addEventListener('abort', () => { cancelled = true; resolve({ success: false }); }, { once: true });
  }); });
  const call = (callId: string, tool = 'wait', sessionId = 'engine') => tools.receive({ type: 'rawSessionEvent', params: { sessionId, event: { dynamicToolCall: { callId, tool, arguments: {} } } } });
  call('ignored', 'wait', 'foreign'); call('one'); call('one'); call('missing', 'unknown');
  await Promise.resolve();
  await tools.close();
  assertEqual(executions, 1, 'known-session call executed once');
  assertEqual(cancelled, true, 'handler receives shutdown cancellation');
  assertEqual(replies.length, 2, 'unknown and cancelled calls both receive outcomes');
  assert(replies.every(reply => object(reply.response).success === false), 'failures cannot become empty success');
});
h.test('provider call IDs are deduplicated within one turn and may repeat in the next turn', async () => {
  const replies: JsonObject[] = [], identities: Array<[string, string]> = [];
  const tools = new DynamicTools({ request: async (_method, params) => { replies.push(params); }, knownSession: () => true, log: message => { throw new Error(message); } });
  tools.register({ name: 'capture' }, (_args, _id, _signal, callId, turnId) => { identities.push([callId, turnId]); return { success: true }; });
  const call = (turnId: string) => tools.receive({ type: 'rawSessionEvent', params: { sessionId: 'engine', event: { submissionId: turnId, dynamicToolCall: { callId: 'provider:0', tool: 'capture', arguments: {} } } } });
  call('first-turn'); call('first-turn');
  await waitFor(() => replies.length === 1, 1000, 'First turn response');
  call('first-turn'); call('second-turn');
  await waitFor(() => replies.length === 2, 1000, 'Repeated provider ID in a new turn');
  assertDeepEqual(identities, [['provider:0', 'first-turn'], ['provider:0', 'second-turn']], 'trusted turn identity prevents cross-turn delivery collisions');
  await tools.close();
});
h.test('dynamic cancellation sends an outcome while shutdown waits for actual handler cleanup', async () => {
  const replies: JsonObject[] = []; let started = false, aborted = false, finish!: (value: Json) => void;
  const tools = new DynamicTools({ request: async (_method, params) => { replies.push(params); }, knownSession: () => true, log: () => {} });
  tools.register({ name: 'slow-cleanup' }, (_args, _id, signal) => {
    started = true; signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    return new Promise<Json>(resolve => { finish = resolve; });
  });
  tools.receive({ type: 'rawSessionEvent', params: { sessionId: 'engine', event: { dynamicToolCall: { callId: 'one', tool: 'slow-cleanup' } } } });
  await waitFor(() => started, 1000, 'handler started');
  let closed = false; const closing = tools.close().then(() => { closed = true; });
  await waitFor(() => replies.length === 1, 1000, 'bounded cancellation outcome');
  assert(aborted && !closed, 'actual cleanup remains owned after the cancellation response');
  finish({ success: false }); await closing;
  assert(closed, 'shutdown completes after the underlying handler');
});
h.test('a replacement engine may reuse a call id without receiving an old outcome', async () => {
  const replies: JsonObject[] = []; let started = false, finish!: (value: Json) => void;
  const tools = new DynamicTools({ request: async (_method, params) => { replies.push(params); }, knownSession: () => true, log: () => {} });
  tools.register({ name: 'owned' }, args => {
    if (object(args).replacement) return { success: true, owner: 'new' };
    started = true; return new Promise<Json>(resolve => { finish = resolve; });
  });
  const event = (replacement: boolean) => ({ type: 'rawSessionEvent' as const, params: { sessionId: 'same-session', event: { dynamicToolCall: { callId: 'same-call', tool: 'owned', arguments: { replacement } } } } });
  tools.receive(event(false), 1); await waitFor(() => started, 1000, 'old handler started');
  tools.receive(event(true), 2);
  await waitFor(() => replies.length === 1, 1000, 'replacement call answered');
  finish({ success: true, owner: 'old' }); await tools.close();
  assertEqual(replies.length, 1, 'no reply crosses engine generations');
  assertEqual(object(replies[0]!.response).owner, 'new', 'the reused call id executed for its new owner');
});
h.test('a stalled dynamic handler makes the close deadline fail explicitly', async () => {
  let finish!: (value: Json) => void, started = false;
  const tools = new DynamicTools({ request: async () => undefined, knownSession: () => true, log: () => {} });
  tools.register({ name: 'stalled' }, () => { started = true; return new Promise<Json>(resolve => { finish = resolve; }); });
  tools.receive({ type: 'rawSessionEvent', params: { sessionId: 'engine', event: { dynamicToolCall: { callId: 'one', tool: 'stalled' } } } });
  await waitFor(() => started, 1000, 'stalled handler started');
  try { await assertRejects(() => tools.close(20), 'stalled work cannot report complete shutdown'); }
  finally { finish({ success: false }); }
});
for (const stage of ['newSession', 'send'] as const) {
  h.test(`cancelTask waits for ${stage} and suppresses run outcomes`, async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let sendStarted = false, settled = false, notices = 0, deliveries = 0;
    const f = fixture({
      newSession: async () => { if (stage === 'newSession') await gate; return { id: 'late-session' }; },
      send: async () => { sendStarted = true; await gate; },
      interrupt: async () => ({ ok: true }),
      notifyOutcome: () => { notices++; }, deliver: async () => { deliveries++; },
    });
    f.add('cancel', { channelBinding: { channelId: 'fixture', targetId: 'chat' } });
    const launch = f.runtime.runNow('cancel');
    if (stage === 'send') await launch;
    const cancel = f.runtime.cancelTask('cancel').then(id => { settled = true; return id; });
    await Promise.resolve();
    assert(!settled, 'cancellation waits for the run driver');
    release();
    assertEqual(await cancel, 'late-session', 'returns the bound conversation');
    assertEqual((await launch).ok, stage === 'send', 'startup result reflects cancellation timing');
    assertEqual(sendStarted, stage === 'send', 'cancelled startup does not send');
    assertEqual(f.store.listRuns()[0]?.status, 'stopped', 'run finalized before cancellation returns');
    assertDeepEqual([notices, deliveries, f.pushes.length], [0, 0, 0], 'no outcome published');
    assertEqual(await f.runtime.cancelTask('cancel'), null, 'no remaining run');
    await f.runtime.close();
  });
}
h.test('tool task deletion cleans up recorded and pruned runs without touching settings tasks', async () => {
  const f = fixture();
  f.add('tool', { userId: 'desktop' }); f.add('gui', { userId: 'local' });
  for (const id of ['tool', 'gui']) f.store.bindSession(f.store.createRun(id, id, 'manual').runId, `${id}-recorded`);
  const calls: string[] = [];
  const deps = {
    cancelTask: async (id: string) => { calls.push(`cancel:${id}`); return null; },
    automationThreadIds: async (id: string) => [`${id}-pruned`, `${id}-recorded`, 'cron-run-placeholder'],
    deleteSession: async (id: string) => { calls.push(id); },
    onChanged: () => { calls.push('changed'); },
  };
  assertEqual((await deleteCronTaskWithSessions(f.store, 'gui', 'tool', deps)).deleted, false, 'settings task refused');
  assertDeepEqual(calls, [], 'settings task untouched');
  assertDeepEqual((await deleteCronTaskWithSessions(f.store, 'tool', 'tool', deps)).deletedSessionIds,
    ['tool-recorded', 'tool-pruned'], 'both historical sources are included once');
  assertDeepEqual(calls, ['cancel:tool', 'tool-recorded', 'tool-pruned', 'changed'], 'cleanup and refresh order');
  assertDeepEqual(f.store.taskSessionIds('gui'), ['gui-recorded'], 'settings history preserved');
  await f.runtime.close();
});
h.test('background session cleanup returns immediately while hiding and draining run conversations concurrently', async () => {
  const f = fixture();
  f.add('heavy', { userId: 'local' });
  for (let i = 1; i <= 6; i++) f.store.bindSession(f.store.createRun('heavy', 'heavy', 'scheduled').runId, `run-${i}`);
  let releaseDeletes!: () => void;
  const deleteGate = new Promise<void>(resolve => { releaseDeletes = resolve; });
  const hidden: string[][] = [], published: string[][] = [], deleted: string[] = [];
  let inFlight = 0, maxInFlight = 0, changed = 0;
  let tracked: Promise<void> | undefined;
  const result = await deleteCronTaskWithSessions(f.store, 'heavy', 'settings', {
    cancelTask: async () => 'run-active',
    cachedAutomationThreadIds: () => ['run-cached', 'run-1'],
    automationThreadIds: async () => ['run-pruned', 'run-cached', 'run-1'],
    hideSessions: ids => { hidden.push(ids); },
    onSessionsDeleted: ids => { published.push(ids); },
    deleteSession: async id => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await deleteGate;
      deleted.push(id);
      inFlight--;
    },
    onChanged: () => { changed++; },
    backgroundSessionCleanup: true,
    trackCleanup: job => { tracked = job; },
  });
  assertEqual(result.deleted, true, 'task deletion returns immediately without waiting for slow session deletes');
  assertEqual(changed, 1, 'UI refresh fired before background session deletes finish');
  assertEqual(f.store.listTasks().length, 0, 'task already removed from sqlite');
  assertEqual(deleted.length, 0, 'session deletions have not blocked the return');
  assertDeepEqual(hidden[0], ['run-active', 'run-6', 'run-5', 'run-4', 'run-3', 'run-2', 'run-1', 'run-cached'], 'known sessions hidden immediately');
  assertDeepEqual(published[0], hidden[0], 'known sessions removed from sidebar immediately');
  assert(Boolean(tracked), 'background cleanup promise tracked for shutdown');
  await waitFor(() => hidden.length === 2, 1000, 'pruned run discovered and hidden in background');
  assertDeepEqual(hidden[1], ['run-pruned'], 'newly discovered pruned run hidden immediately');
  assertDeepEqual(published[1], ['run-pruned'], 'newly discovered pruned run published immediately');
  await waitFor(() => maxInFlight === 4, 1000, 'bounded concurrency starts up to 4 session deletes at once');
  assertEqual(maxInFlight, 4, 'concurrency capped at 4');
  releaseDeletes();
  await tracked;
  assertEqual(deleted.length, 9, 'all 9 run conversations drained in background');
  await f.runtime.close();
});
h.test('background session cleanup stops scheduling new deletes once host is closing', async () => {
  const f = fixture();
  f.add('closing', { userId: 'local' });
  for (let i = 1; i <= 6; i++) f.store.bindSession(f.store.createRun('closing', 'closing', 'scheduled').runId, `close-${i}`);
  let closing = false;
  const started: string[] = [];
  let tracked: Promise<void> | undefined;
  await deleteCronTaskWithSessions(f.store, 'closing', 'settings', {
    deleteSession: async id => {
      started.push(id);
      closing = true;
      await Promise.resolve();
    },
    onChanged: () => {},
    backgroundSessionCleanup: true,
    isClosing: () => closing,
    trackCleanup: job => { tracked = job; },
  });
  await tracked;
  assert(started.length < 6, 'shutdown stops queuing remaining session deletes');
  await f.runtime.close();
});
h.test('reused scheduled tasks keep one conversation across runs, sync config and survive run pruning', async () => {
  const newSessionCalls: Json[] = [];
  const prepared: Array<{ id: string; config: Json }> = [];
  const stamps: Json[] = [];
  const f = fixture({
    newSession: async options => { newSessionCalls.push(options as unknown as Json); return { id: `session-${newSessionCalls.length}` }; },
    resolveReusableSession: async () => 'available',
    prepareReusedSession: (id, config) => { prepared.push({ id, config: config as unknown as Json }); },
    send: async (id, _prompt, display) => { f.sent.push(id); stamps.push(display as Json); },
  });
  f.add('daily-reuse', { enabled: true, reuseSession: true, model: 'codex:model-a', thinking: 'medium' });

  // Run 1 (scheduled): creates session-1 and persists it on the task.
  f.advance(120_000);
  await waitFor(() => f.sent.length === 1, 1000, 'first run sent');
  assertEqual(newSessionCalls.length, 1, 'first run creates a conversation');
  assertEqual(prepared.length, 0, 'first run uses newSession rather than prepareReusedSession');
  assertEqual(f.store.getTask('daily-reuse')?.sessionId, 'session-1', 'task persists bound session');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'run 1 settled');

  // Edit prompt and model without changing location: bound session stays intact.
  f.add('daily-reuse', { enabled: true, reuseSession: true, prompt: 'Updated', model: 'codex:model-b', thinking: 'high', executionMode: 'parallel' });
  assertEqual(f.store.getTask('daily-reuse')?.sessionId, 'session-1', 'editing prompt/model retains bound session');

  // Run 2 (manual) & Run 3 (scheduled): both reuse session-1 with refreshed config.
  const run2 = await f.runtime.runNow('daily-reuse');
  assertEqual(run2.ok, true, 'manual run accepted');
  assertEqual(run2.sessionId, 'session-1', 'manual run reuses bound session');
  assertEqual(newSessionCalls.length, 1, 'no new session created on run 2');
  assertEqual(prepared.length, 1, 'prepareReusedSession called before reused run');
  assertEqual(prepared[0]?.id, 'session-1', 'prepare targets reused session');
  assertEqual(object(prepared[0]?.config).model, 'codex:model-b', 'updated model propagated');
  assertEqual(object(prepared[0]?.config).ultraModeOverride, true, 'updated execution mode propagated');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'run 2 settled');

  f.advance(120_000);
  await waitFor(() => f.sent.length === 3, 1000, 'third run sent');
  assertEqual(newSessionCalls.length, 1, 'still only one session created across 3 runs');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'run 3 settled');

  const runs = f.store.listRuns({ taskId: 'daily-reuse' });
  assertEqual(runs.length, 3, 'each run records its own cron_runs row');
  assertDeepEqual(runs.map(row => row.sessionId), ['session-1', 'session-1', 'session-1'], 'all runs point to the reused session');
  assertDeepEqual(stamps.map(stamp => object(stamp).runId), [1, 2, 3], 'each trigger message carries its own runId');

  // Pruning finished runs does not forget the task's bound session.
  f.store.pruneRuns({ taskId: 'daily-reuse', before: f.now() + 10_000 });
  assertEqual(f.store.listRuns({ taskId: 'daily-reuse' }).length, 0, 'runs pruned');
  assertEqual(f.store.getTask('daily-reuse')?.sessionId, 'session-1', 'bound session survives pruneRuns');
  assertEqual(f.store.hasRunSession('session-1'), true, 'hasRunSession recognizes bound task session after prune');
  assertDeepEqual(f.store.taskSessionIds('daily-reuse'), ['session-1'], 'taskSessionIds includes bound session after prune');

  f.advance(120_000);
  await waitFor(() => f.sent.length === 4, 1000, 'fourth run after prune still reuses session');
  assertEqual(newSessionCalls.length, 1, 'no new session after pruneRuns');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'run 4 settled');
  await f.runtime.close();
});
h.test('reused task skips scheduled tick and refuses manual run when bound session is busy with another turn', async () => {
  let busy = false;
  const f = fixture({
    resolveReusableSession: async () => 'available',
    isSessionBusy: () => busy,
  });
  f.add('busy-guard', { enabled: true, reuseSession: true });
  const first = await f.runtime.runNow('busy-guard');
  assertEqual(first.sessionId, 'session-1', 'first run binds session-1');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'first run settled');

  busy = true;
  f.advance(120_000);
  assertEqual(f.sent.length, 1, 'scheduled tick skipped while bound session is busy');
  assertEqual(f.store.listRuns({ taskId: 'busy-guard' }).length, 1, 'skipped tick writes no false failed run');

  const refused = await f.runtime.runNow('busy-guard');
  assertEqual(refused.ok, false, 'manual run refused while bound session is busy');
  assert(string(refused.error).includes('busy'), 'refusal error explains busy conversation');
  assertEqual(f.store.listRuns({ taskId: 'busy-guard' }).length, 1, 'refused manual run writes no failed run');

  busy = false;
  f.advance(120_000);
  await waitFor(() => f.sent.length === 2, 1000, 'next scheduled slot runs once session is idle');
  assertEqual(f.sent[1], 'session-1', 'resumes in the same bound session');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'second run settled');
  await f.runtime.close();
});
h.test('reused task rotates cleanly when bound session is deleted, archived or target changes, without dropping binding on transient errors', async () => {
  let probe: 'available' | 'missing' | 'archived' | 'error' = 'available';
  let createdCount = 0;
  const f = fixture({
    newSession: async () => ({ id: `session-${++createdCount}` }),
    resolveReusableSession: async () => {
      if (probe === 'error') throw new Error('temporary engine timeout');
      return probe;
    },
  });
  f.add('rotate', { enabled: false, reuseSession: true });

  const r1 = await f.runtime.runNow('rotate');
  assertEqual(r1.sessionId, 'session-1', 'initial session');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'r1 settled');

  // Transient probe error fails the run without erasing the bound session.
  probe = 'error';
  const rErr = await f.runtime.runNow('rotate');
  assertEqual(rErr.ok, false, 'transient error fails run');
  assertEqual(f.store.getTask('rotate')?.sessionId, 'session-1', 'transient error preserves bound session');

  // Deleted session triggers automatic rotation to a fresh conversation.
  probe = 'missing';
  const r2 = await f.runtime.runNow('rotate');
  assertEqual(r2.sessionId, 'session-2', 'missing session rotates to session-2');
  assertEqual(f.store.getTask('rotate')?.sessionId, 'session-2', 'new session persisted');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-2' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'r2 settled');

  // Archived session also rotates to a fresh conversation.
  probe = 'archived';
  const r3 = await f.runtime.runNow('rotate');
  assertEqual(r3.sessionId, 'session-3', 'archived session rotates to session-3');
  assertEqual(f.store.getTask('rotate')?.sessionId, 'session-3', 'session-3 persisted');
  f.runtime.observeChat([{ type: 'done', sessionId: 'session-3' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'r3 settled');

  // Direct deletion callback clears the bound session immediately.
  f.store.clearBoundSession('session-3');
  assertEqual(f.store.getTask('rotate')?.sessionId, null, 'clearBoundSession clears pointer');

  // Changing workdir or disabling reuseSession clears the bound session.
  f.store.setTaskSession('rotate', 'session-4');
  assertEqual(f.store.getTask('rotate')?.sessionId, 'session-4', 'rebound');
  f.add('rotate', { enabled: false, reuseSession: true, workdir: '/tmp/new-project' });
  assertEqual(f.store.getTask('rotate')?.sessionId, null, 'changing workdir clears bound session');

  f.store.setTaskSession('rotate', 'session-5');
  f.add('rotate', { enabled: false, reuseSession: false, workdir: '/tmp/new-project' });
  assertEqual(f.store.getTask('rotate')?.sessionId, null, 'disabling reuseSession clears bound session');
  await f.runtime.close();
});
h.test('startup recovery identifies interrupted cron sessions without losing reuse binding and deduplicates task deletion', async () => {
  const f = fixture();
  f.add('restart-task', { enabled: true, reuseSession: true });
  const run1 = f.store.createRun('restart-task', 'restart-task', 'scheduled');
  f.store.bindSession(run1.runId, 'session-interrupted');
  f.store.setTaskSession('restart-task', 'session-interrupted');
  f.add('idle-task', { enabled: true, reuseSession: true });
  const run2 = f.store.createRun('idle-task', 'idle-task', 'scheduled');
  f.store.bindSession(run2.runId, 'session-idle');
  f.store.finishRun(run2.runId, 'success', 500, null);
  f.store.setTaskSession('idle-task', 'session-idle');

  f.runtime.start();
  assertEqual(f.runtime.wasInterruptedAtStartup('session-interrupted'), true, 'interrupted cron session excluded from startup auto-resume');
  assertEqual(f.runtime.wasInterruptedAtStartup('session-idle'), false, 'idle reused session is not flagged');
  assertEqual(f.runtime.wasInterruptedAtStartup('ordinary-chat'), false, 'ordinary chat is not flagged');
  assertEqual(f.store.getTask('restart-task')?.sessionId, 'session-interrupted', 'reuse binding survives restart recovery');

  // Multiple runs sharing one session count as one unique conversation on delete.
  f.store.bindSession(f.store.createRun('idle-task', 'idle-task', 'scheduled').runId, 'session-idle');
  f.store.bindSession(f.store.createRun('idle-task', 'idle-task', 'scheduled').runId, 'session-idle');
  const deletedResult = object(f.store.deleteTask('idle-task'));
  assertEqual(deletedResult.deleted, true, 'task deleted');
  assertEqual(deletedResult.sessionCount, 1, 'sessionCount deduplicates reused conversation');

  // Deleting a task after pruning all runs still deletes the bound session.
  f.store.pruneRuns({ taskId: 'restart-task', before: Date.now() + 10_000 });
  const deletedIds: string[] = [];
  await deleteCronTaskWithSessions(f.store, 'restart-task', 'settings', {
    deleteSession: async id => { deletedIds.push(id); },
    onChanged: () => {},
  });
  assertDeepEqual(deletedIds, ['session-interrupted'], 'bound session cleaned up even after pruneRuns');
  await f.runtime.close();
});
h.test('CronCreate tool persists reuseSession for recurring tasks and disables it for one-shot tasks', async () => {
  const f = fixture();
  const recurring = executeCronTool(f.store, 'CronCreate', {
    cron: '*/15 * * * *',
    prompt: 'Check build status',
    reuseSession: true,
  });
  assertEqual(recurring.success, true, 'recurring CronCreate with reuseSession succeeds');
  const oneShot = executeCronTool(f.store, 'CronCreate', {
    cron: '0 9 1 1 *',
    prompt: 'One-time reminder',
    recurring: false,
    reuseSession: true,
  });
  assertEqual(oneShot.success, true, 'one-shot CronCreate succeeds');
  const invalid = executeCronTool(f.store, 'CronCreate', {
    cron: '*/15 * * * *',
    prompt: 'Invalid flag',
    reuseSession: 'yes',
  });
  assertEqual(invalid.success, false, 'non-boolean reuseSession rejected');
  const tasks = f.store.toolTasks();
  assertEqual(tasks.length, 2, 'two tool tasks stored');
  assertEqual(tasks[0]?.reuseSession, true, 'recurring task stores reuseSession=true');
  assertEqual(tasks[1]?.reuseSession, false, 'one-shot task forces reuseSession=false');
  await f.runtime.close();
});
h.test('self-archived monitoring run archives conversation after turn completion and suppresses quiet success notifications while preserving failure alerts', async () => {
  const archivedIds: string[] = [];
  const outcomes: Array<{ sessionId: string; status: string; error: string | null }> = [];
  let deliveries = 0;
  let seq = 0;
  const f = fixture({
    newSession: async () => ({ id: `patrol-sess-${++seq}` }),
    archiveSession: async id => { archivedIds.push(id); },
    notifyOutcome: value => { outcomes.push({ sessionId: value.sessionId, status: value.status, error: value.error }); },
    deliver: async () => { deliveries++; },
  });
  f.add('health-patrol', {
    notificationPolicy: 'all_runs',
    channelBinding: { channelId: 'fixture', targetId: 'ops' },
  });

  // 1. Healthy run requests self-archive mid-turn -> archived on turn `done`, zero notifications or channel noise.
  const r1 = await f.runtime.runNow('health-patrol');
  assertEqual(r1.ok, true, 'healthy patrol started');
  assertEqual(f.runtime.requestSelfArchive('patrol-sess-1', true), true, 'active cron run accepts deferred self-archive');
  f.runtime.observeChat([{ type: 'done', sessionId: 'patrol-sess-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'healthy patrol settled');
  assertDeepEqual(archivedIds, ['patrol-sess-1'], 'session archived after turn settled');
  assertEqual(outcomes.length, 0, 'self-archived healthy monitoring run suppresses completion notification');
  assertEqual(deliveries, 0, 'self-archived healthy monitoring run suppresses channel message');

  // 2. Failed run that previously requested self-archive does NOT hide the failure or archive the diagnostic transcript.
  const r2 = await f.runtime.runNow('health-patrol');
  assertEqual(r2.ok, true, 'failing patrol started');
  assertEqual(f.runtime.requestSelfArchive('patrol-sess-2', true), true, 'self-archive requested before failure');
  f.runtime.observeChat([{ type: 'api_error', terminal: true, error: 'SSH timeout', sessionId: 'patrol-sess-2' }]);
  await waitFor(() => outcomes.length === 1, 1000, 'failure outcome delivered');
  assertDeepEqual(archivedIds, ['patrol-sess-1'], 'failed run is kept unarchived for inspection');
  assertEqual(outcomes[0]?.status, 'failed', 'failure notification still delivered');
  assertEqual(deliveries, 1, 'failure channel alert still delivered');
  await f.runtime.close();
});
h.test('onBotRunStarted fires before send so immediate send failures settle after run-start state transitions', async () => {
  const events: string[] = [];
  const f = fixture({
    resolveBot: botId => ({ id: botId, name: 'Ops Bot', tone: 'moss', glyph: 'ops', paused: false, botDir: '/tmp/ops' }),
    newSession: async () => ({ id: 'bot-retry-sess-1' }),
    send: async () => {
      events.push('send');
      throw new Error('antigravity_verification_required');
    },
    onBotRunStarted: (botId, run) => {
      events.push(`started:${botId}:${run.taskId}:${run.sessionId}:${run.triggerType}`);
    },
    onBotRunSettled: (botId, outcome) => {
      events.push(`settled:${botId}:${outcome.taskId}:${outcome.status}`);
    },
  });
  f.add('ops-health', { botId: 'bot-ops' });
  const launched = await f.runtime.runNow('ops-health');
  assertEqual(launched.ok, true, 'runNow resolves once session is bound');
  await waitFor(() => events.some(e => e.startsWith('settled:')), 1000, 'immediate send failure settled');
  assertDeepEqual(events, [
    'started:bot-ops:ops-health:bot-retry-sess-1:manual',
    'send',
    'settled:bot-ops:ops-health:failed',
  ], 'onBotRunStarted runs before send and before onBotRunSettled');
  await f.runtime.close();
});
h.test('Bot-bound tasks omit botCoordinatorId from hostMetadata, preserve executionMode on reuse, and resolve botIdForSession', async () => {
  const newSessionMetadata: JsonObject[] = [];
  const newSessionModes: Array<{ orchestration: boolean; ultra: boolean }> = [];
  const reusedConfigs: Array<{ id: string; orchestration: boolean; ultra: boolean; ownerBotId: string | null | undefined }> = [];
  const f = fixture({
    resolveBot: botId => ({ id: botId, name: 'Ops Bot', tone: 'moss', glyph: 'ops', paused: false, botDir: '/tmp/ops-bot' }),
    newSession: async options => {
      newSessionMetadata.push(options.hostMetadata);
      newSessionModes.push({
        orchestration: Boolean(options.orchestrationModeOverride),
        ultra: Boolean(options.ultraModeOverride),
      });
      return { id: 'bot-reuse-sess-1' };
    },
    resolveReusableSession: async () => 'available',
    prepareReusedSession: (id, config) => {
      reusedConfigs.push({
        id,
        orchestration: config.orchestrationModeOverride,
        ultra: config.ultraModeOverride,
        ownerBotId: config.ownerBotId,
      });
    },
  });
  f.add('bot-patrol', { botId: 'bot-ops', reuseSession: true, executionMode: 'orchestrate' });
  const r1 = await f.runtime.runNow('bot-patrol');
  assertEqual(r1.ok, true, 'first bot run succeeds');
  assertEqual('botCoordinatorId' in newSessionMetadata[0]!, false, 'automation hostMetadata omits botCoordinatorId');
  assertEqual(newSessionMetadata[0]!.initiatedByBotId, 'bot-ops', 'automation hostMetadata preserves initiatedByBotId');
  assertEqual(object(newSessionMetadata[0]!.automation).botId, 'bot-ops', 'automation payload preserves botId');
  assertDeepEqual(newSessionModes[0], { orchestration: true, ultra: false }, 'first run passes orchestrate mode');
  assertEqual(f.store.botIdForSession('bot-reuse-sess-1'), 'bot-ops', 'CronStore.botIdForSession resolves bound bot task');
  assertEqual(f.store.botIdForSession('unknown-session'), null, 'CronStore.botIdForSession returns null for unknown session');

  f.runtime.observeChat([{ type: 'done', sessionId: 'bot-reuse-sess-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'first bot run settled');

  f.add('bot-patrol', { botId: 'bot-ops', reuseSession: true, executionMode: 'parallel' });
  const r2 = await f.runtime.runNow('bot-patrol');
  assertEqual(r2.ok, true, 'reused bot run succeeds');
  assertDeepEqual(reusedConfigs, [
    { id: 'bot-reuse-sess-1', orchestration: false, ultra: true, ownerBotId: 'bot-ops' },
  ], 'reused bot run preserves parallel mode and ownerBotId');

  f.runtime.observeChat([{ type: 'done', sessionId: 'bot-reuse-sess-1' }]);
  await waitFor(() => (f.runtime.status().running as Json[]).length === 0, 1000, 'second bot run settled');
  await f.runtime.close();
});
h.test('CronRuntime suppresses transient dark-wake misfires, tracks sleepMs on runs, and supports bounded waitForIdle', async () => {
  const power = new EventEmitter();
  const root = mkdtempSync(join(tmpdir(), 'klaus-cron-sleep-')); roots.push(root);
  const store = new CronStore(root);
  const sent: string[] = [];
  const reports: Array<{ sleepMs?: number; status: string }> = [];
  let now = Date.UTC(2026, 11, 23, 1, 0, 0);
  let seq = 0;
  const runtime = new CronRuntime({
    store,
    powerMonitor: power,
    wakeSettleMs: 20_000,
    sleepJumpThresholdMs: 30_000,
    now: () => now,
    newSession: async () => ({ id: `sleep-sess-${++seq}` }),
    send: async id => { sent.push(id); },
    interrupt: async () => {},
    rendererId: id => id,
    push: () => {},
    log: () => {},
    onBotRunSettled: (_botId, report) => { reports.push({ sleepMs: report.sleepMs, status: report.status }); },
  });
  store.upsertTask({
    id: 'sleep-patrol',
    name: 'Sleep patrol',
    schedule: '*/5 * * * *',
    prompt: 'Check status',
    enabled: true,
    botId: 'bot-ops',
    createdAt: now - 60_000,
  });

  // 1. Enter system sleep and wake briefly for 14s (transient dark wake), then sleep again.
  power.emit('suspend');
  now += 10 * 60_000; // 01:10:00 (missed 01:05 and 01:10)
  power.emit('resume');
  for (let sec = 1; sec <= 14; sec++) {
    now += 1_000;
    runtime.tick({ timerDriven: true });
  }
  assertEqual(sent.length, 0, 'transient 14s wake inside 20s settle window does not launch scheduled tasks');

  power.emit('suspend');
  now += 60 * 60_000; // 02:10:14
  power.emit('resume');
  // Stay awake 15s (still settling) -> still zero launches.
  for (let sec = 1; sec <= 15; sec++) {
    now += 1_000;
    runtime.tick({ timerDriven: true });
  }
  assertEqual(sent.length, 0, 'task waits until full wake settle window passes');

  // Pass the 20s settle window -> triggers once cleanly.
  now += 6_000;
  runtime.tick({ timerDriven: true });
  await waitFor(() => sent.length === 1, 1000, 'stable wake triggers scheduled task once');
  assertEqual(runtime.runningCount(), 1, 'runningCount reports active cron run');
  assertDeepEqual(runtime.runningSessionIds(), ['sleep-sess-1'], 'runningSessionIds exposes active bound session');

  // 2. While the run is active, computer sleeps for 2 hours and resumes.
  power.emit('suspend');
  now += 2 * 60 * 60_000;
  power.emit('resume');
  now += 5_000;

  // Bounded waitForIdle times out cleanly while the run is still active.
  const timedOut = await runtime.waitForIdle(20);
  assertEqual(timedOut.drained, false, 'waitForIdle returns drained=false on timeout');
  assertEqual(timedOut.remaining, 1, 'remaining count reflects still-active run');

  // Natural completion resolves waitForIdle and records sleepMs in cron_runs and BotRunReport.
  const waiting = runtime.waitForIdle(1_000);
  runtime.observeChat([{ type: 'done', sessionId: 'sleep-sess-1' }]);
  const drained = await waiting;
  assertEqual(drained.drained, true, 'waitForIdle resolves drained=true once active run completes');
  assertEqual(drained.remaining, 0, 'no active runs remain');

  const recordedRun = store.listRuns({ taskId: 'sleep-patrol', limit: 1 })[0]!;
  assertEqual(recordedRun.sleepMs, 2 * 60 * 60_000, 'cron_runs persists exact sleepMs pause duration');
  assertEqual(reports[0]?.sleepMs, 2 * 60 * 60_000, 'BotRunReport forwards sleepMs');

  // 3. Unannounced timer-driven clock jump (without OS suspend event) also settles before launching.
  now += 10 * 60_000; // jump 10 minutes
  runtime.tick({ timerDriven: true });
  assertEqual(sent.length, 1, 'unannounced clock jump enters settle window without immediate launch');
  now += 10_000;
  runtime.tick({ timerDriven: true });
  assertEqual(sent.length, 1, 'still settling 10s after clock jump');
  runtime.pauseScheduling();
  now += 15_000;
  runtime.tick({ timerDriven: true });
  assertEqual(sent.length, 1, 'pauseScheduling blocks triggers during update handoff');
  runtime.resumeScheduling();
  now += 1_000;
  runtime.tick({ timerDriven: true });
  await waitFor(() => sent.length === 2, 1000, 'resuming scheduling dispatches deferred run after settle window');
  runtime.observeChat([{ type: 'done', sessionId: 'sleep-sess-2' }]);
  await waitFor(() => runtime.runningCount() === 0, 1000, 'second run settled');

  await runtime.close();
  assertEqual(power.listenerCount('suspend'), 0, 'close detaches suspend listener');
  assertEqual(power.listenerCount('resume'), 0, 'close detaches resume listener');
});
void (async () => {
  const failed = await h.finish(join(__dirname, 'cron-runtime-result.json'), 'cron-runtime');
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  process.exit(failed);
})();
