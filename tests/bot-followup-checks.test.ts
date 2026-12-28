import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  BOT_TOOL_SPECS,
  BotsService,
  withBotToolsGate,
  type BotsServiceDeps,
} from '../main/services/bots';
import {
  BOT_FOLLOWUP_CHECK_TOOL_SPEC,
  BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC,
} from '../main/services/bots/followup-checks';
import { BOT_FOLLOWUP_CHECK_LIMITS } from '../shared/bot-followup-checks';
import type { Json } from '../main/ipc/contract';
import type { DelegationDeliveryRequest } from '../main/sessions/service';

function withTempEnv(run: (configRoot: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-bot-followup-checks-'));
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

function parseToolPayload(raw: Json): Record<string, any> {
  const res = raw as { success: boolean; contentItems?: Array<{ text?: string }> };
  const text = res.contentItems?.[0]?.text ?? '{}';
  return { __toolSuccess: res.success, ...JSON.parse(text) };
}

interface FollowupHarnessOptions {
  initialNow?: number;
  followupLimits?: Partial<{
    maxPendingPerBot: number;
    maxPendingGlobal: number;
    maxChecks: number;
    minIntervalMs: number;
    maxTtlMs: number;
    maxConsecutiveFailures: number;
    maxRecentHistoryPerBot: number;
  }>;
  onFollowupSend?: (args: {
    sessionId: string;
    prompt: string;
    service: BotsService;
    attemptIndex: number;
  }) => Promise<void> | void;
}

let globalSessionSeq = 0;

function createFollowupHarness(configRoot: string, opts: FollowupHarnessOptions = {}) {
  let currentNow = opts.initialNow ?? Date.UTC(2026, 11, 21, 10, 0, 0);
  let sendAttempt = 0;
  const createdSessions = new Map<string, Record<string, any>>();
  const retiredSessions: string[] = [];
  const interruptedSessions: string[] = [];
  const workingSessions = new Set<string>();
  const delegations: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
  const logs: string[] = [];

  let serviceRef!: BotsService;

  const deps: BotsServiceDeps = {
    configRoot,
    now: () => currentNow,
    log: message => {
      logs.push(message);
    },
    followupChecks: {
      tickIntervalMs: 60_000,
      checkRunTimeoutMs: 5_000,
      limits: opts.followupLimits,
    },
    sessions: {
      newSession: async options => {
        const id = `sess-${++globalSessionSeq}`;
        createdSessions.set(id, options);
        options.beforeInit?.(id);
        return { id };
      },
      rename: async () => null,
      retireSession: async id => {
        retiredSessions.push(id);
        return null;
      },
      interrupt: async id => {
        interruptedSessions.push(id);
        return null;
      },
      isSessionWorking: id => workingSessions.has(id),
      deliverDelegation: async (targetId, request) => {
        delegations.push({ targetId, request });
        return {
          ok: true,
          route: 'turn',
          archived: false,
          overridesApplied: false,
        };
      },
      send: async (id, prompt) => {
        sendAttempt += 1;
        if (opts.onFollowupSend) {
          await opts.onFollowupSend({
            sessionId: id,
            prompt,
            service: serviceRef,
            attemptIndex: sendAttempt,
          });
        } else {
          queueMicrotask(() => {
            serviceRef.observeChatEvents([{ type: 'done', sessionId: id }]);
          });
        }
        return { ok: true };
      },
    },
  };

  serviceRef = new BotsService(deps);
  return {
    service: serviceRef,
    advanceTime: (deltaMs: number) => {
      currentNow += deltaMs;
      return currentNow;
    },
    setTime: (ms: number) => {
      currentNow = ms;
    },
    now: () => currentNow,
    createdSessions,
    retiredSessions,
    interruptedSessions,
    workingSessions,
    delegations,
    logs,
     limitsDefaults: BOT_FOLLOWUP_CHECK_LIMITS,
  };
}

test('BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC is declared readOnly so unattended never-approval follow-up runs auto-allow verdict reporting', () => {
  assert.equal(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC.name, 'bot_report_followup_check');
  assert.equal(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC.readOnly, true);
});

test('withBotToolsGate scopes bot_followup_check to coordinator sessions and bot_report_followup_check to follow-up check sessions', () => {
  const allSpecs = [
    ...BOT_TOOL_SPECS,
    { name: 'ordinary_tool', description: 'ordinary' },
  ] as unknown as Json[];

  const coordinatorNames = withBotToolsGate(allSpecs, true, true, false, true, false).map(
    item => (item as any).name,
  );
  assert(coordinatorNames.includes(String(BOT_FOLLOWUP_CHECK_TOOL_SPEC.name)));
  assert(!coordinatorNames.includes(String(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC.name)));

  const workerNames = withBotToolsGate(allSpecs, true, false, false, true, false).map(
    item => (item as any).name,
  );
  assert(!workerNames.includes(String(BOT_FOLLOWUP_CHECK_TOOL_SPEC.name)));
  assert(!workerNames.includes(String(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC.name)));

  const followupNames = withBotToolsGate(allSpecs, true, false, false, true, true).map(
    item => (item as any).name,
  );
  assert.deepEqual(followupNames, [
    String(BOT_REPORT_FOLLOWUP_CHECK_TOOL_SPEC.name),
    'ordinary_tool',
  ]);
});

test('Gate 1 & Gate 3: enforces mandatory TTL deadline, per-Bot concurrent cap, global cap, and frees slots when stale checks expire', async () => {
  await withTempEnv(async configRoot => {
    const h = createFollowupHarness(configRoot, {
      followupLimits: {
        maxPendingPerBot: 2,
        maxPendingGlobal: 3,
      },
    });
    try {
      const botA = (await h.service.create({ name: 'Release Watcher' })).bot;
      const botB = (await h.service.create({ name: 'PR Reviewer' })).bot;
      const homeA = (await h.service.ensureHomeSession(botA.id)).sessionId;
      const homeB = (await h.service.ensureHomeSession(botB.id)).sessionId;

      // Missing deadline (neither expiresAt nor ttlMinutes) -> hard rejected
      const missingDeadline = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'No deadline check',
            checkPrompt: 'Check status',
            delayMinutes: 10,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(missingDeadline.ok, false);
      assert.equal(missingDeadline.code, 'FOLLOWUP_CHECK_DEADLINE_REQUIRED');

      // Exceeding 72h max TTL -> hard rejected
      const overTtl = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Too long TTL',
            checkPrompt: 'Check status',
            delayMinutes: 10,
            ttlMinutes: 60 * 73,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(overTtl.ok, false);
      assert.equal(overTtl.code, 'FOLLOWUP_CHECK_TTL_EXCEEDED');

      // Schedule 2 valid checks for Bot A (hits per-Bot cap = 2)
      const c1 = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'macOS notarization ticket 1',
            checkPrompt: 'Verify notary receipt status',
            delayMinutes: 15,
            maxChecks: 3,
            ttlMinutes: 30,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(c1.ok, true);

      const c2 = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Windows code-sign pipeline',
            checkPrompt: 'Verify signing job outcome',
            delayMinutes: 20,
            maxChecks: 3,
            ttlMinutes: 120,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(c2.ok, true);

      // 3rd check on Bot A -> blocked by per-Bot limit
      const overBotCap = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Extra check on Bot A',
            checkPrompt: 'Check status',
            delayMinutes: 15,
            ttlMinutes: 60,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(overBotCap.ok, false);
      assert.equal(overBotCap.code, 'FOLLOWUP_CHECK_BOT_LIMIT_REACHED');

      // Bot B schedules 1 check -> total active across all Bots = 3 (hits global cap = 3)
      const b1 = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Upstream PR CI checks',
            checkPrompt: 'Inspect CI check suite',
            delayMinutes: 10,
            ttlMinutes: 90,
          },
          homeB,
          () => {},
        ),
      );
      assert.equal(b1.ok, true);

      // Bot B tries 2nd check -> blocked by global limit
      const overGlobalCap = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Second PR check',
            checkPrompt: 'Inspect second PR',
            delayMinutes: 10,
            ttlMinutes: 90,
          },
          homeB,
          () => {},
        ),
      );
      assert.equal(overGlobalCap.ok, false);
      assert.equal(overGlobalCap.code, 'FOLLOWUP_CHECK_GLOBAL_LIMIT_REACHED');

      // Advance past c1's 30-minute TTL deadline: c1 auto-expires and frees capacity!
      h.advanceTime(31 * 60_000);
      await h.service.followupChecks.tickNow();

      const actA = await h.service.activity({ id: botA.id });
      const snapA = actA.followupChecks!;
      assert.equal(snapA.pending.length, 1);
      assert.equal(snapA.pending[0]!.id, c2.check.id);
      const expiredRecord = snapA.recent.find(r => r.id === c1.check.id);
      assert.equal(expiredRecord?.status, 'expired');
      assert.equal(expiredRecord?.terminalReason, 'expired');

      // Clear unattended wakeup mark from c1 expiration report turn so attended schedule can proceed
      h.service.observeChatEvents([{ type: 'done', sessionId: homeA }]);

      // Now Bot A has 1 free slot (and global has 1 free slot), so scheduling succeeds
      const c3 = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'CDN rollout check',
            checkPrompt: 'Verify manifest version on CDN',
            delayMinutes: 10,
            ttlMinutes: 60,
          },
          homeA,
          () => {},
        ),
      );
      assert.equal(c3.ok, true);
    } finally {
      await h.service.close();
    }
  });
});

test('Quiet continue_waiting stays silent without coordinator wakeups, isolated role bypasses coordinator command hooks, and goal_met auto-cleans + wakes coordinator once', async () => {
  await withTempEnv(async configRoot => {
    let observedIsHidden = false;
    let observedCoordinatorHooksEmpty = false;
    let observedConnectorBlocked = false;

    const h = createFollowupHarness(configRoot, {
      onFollowupSend: async ({ sessionId, service, attemptIndex }) => {
        // Verify isolated execution role during live check execution:
        observedIsHidden = service.isCatalogHiddenSession(sessionId);
        // Coordinator guard hooks must NOT be attached to the follow-up check session!
        observedCoordinatorHooksEmpty =
          service.coordinatorBotForSession(sessionId) === null &&
          service.coordinatorCommandHooksForSession(sessionId).length === 0;
        observedConnectorBlocked = !service.isConnectorAllowedForSession(sessionId, 'mail');

        if (attemptIndex === 1) {
          const rep = parseToolPayload(
            service.executeReportFollowupCheckTool(
              {
                disposition: 'continue_waiting',
                summary: 'Pipeline still running (2/5 jobs green).',
              },
              sessionId,
              () => {},
            ),
          );
          assert.equal(rep.ok, true);
        } else {
          const rep = parseToolPayload(
            service.executeReportFollowupCheckTool(
              {
                disposition: 'resolved',
                summary: 'All 5 CI jobs passed and release artifact is live.',
              },
              sessionId,
              () => {},
            ),
          );
          assert.equal(rep.ok, true);
        }
        queueMicrotask(() => {
          service.observeChatEvents([{ type: 'done', sessionId }]);
        });
      },
    });

    try {
      const bot = (await h.service.create({ name: 'Deploy Bot' })).bot;
      await h.service.update({ id: bot.id, disabledConnectors: ['mail'] });
      const homeId = (await h.service.ensureHomeSession(bot.id)).sessionId;
      assert(
        h.service.coordinatorCommandHooksForSession(homeId).length > 0,
        'coordinator home session carries command guard hooks',
      );
      const tracked = h.service.upsertItem({
        botId: bot.id,
        title: 'Monitor production release pipeline',
        status: 'working',
      }).item;

      const scheduled = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Production release CI',
            checkPrompt: 'Check release workflow status',
            delayMinutes: 10,
            maxChecks: 3,
            ttlMinutes: 120,
            linkedItemId: tracked.id,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(scheduled.ok, true);
      const checkId = scheduled.check.id as string;

      // Run #1: due after 10 minutes -> reports continue_waiting
      h.advanceTime(10 * 60_000);
      await h.service.followupChecks.tickNow();

      assert.equal(
        observedIsHidden,
        true,
        'ephemeral check session must be hidden from catalogs and unread/push notifications',
      );
      assert.equal(
        observedCoordinatorHooksEmpty,
        true,
        'check session must not trigger coordinator command guard deadlock',
      );
      assert.equal(
        observedConnectorBlocked,
        true,
        'check session must inherit owning Bot connector restrictions',
      );
      assert.equal(
        h.delegations.length,
        0,
        'continue_waiting must remain completely quiet with zero coordinator wakeups',
      );
      assert.equal(h.retiredSessions.length, 1, 'ephemeral check session must be retired after run');

      const midAct = await h.service.activity({ id: bot.id });
      const midSnap = midAct.followupChecks!;
      assert.equal(midSnap.pending.length, 1);
      assert.equal(midSnap.pending[0]!.completedChecks, 1);
      assert.equal(midSnap.pending[0]!.remainingChecks, 2);
      assert.equal(midSnap.pending[0]!.lastSummary, 'Pipeline still running (2/5 jobs green).');

      // Run #2: due after 10 minutes -> reports resolved (goal_met)
      h.advanceTime(10 * 60_000);
      await h.service.followupChecks.tickNow();

      const afterAct = await h.service.activity({ id: bot.id });
      const afterSnap = afterAct.followupChecks!;
      assert.equal(
        afterSnap.pending.length,
        0,
        'resolved check must be automatically cleared from pending schedule',
      );
      const doneCheck = afterSnap.recent.find(r => r.id === checkId);
      assert.equal(doneCheck?.status, 'completed');
      assert.equal(doneCheck?.terminalReason, 'resolved');

      const updatedBoardItem = afterAct.items.find(i => i.id === tracked.id);
      assert.equal(updatedBoardItem?.status, 'done');

      assert.equal(h.delegations.length, 1, 'goal_met wakes coordinator once to report outcome');
      assert.equal(h.delegations[0]!.targetId, homeId);

      // While coordinator is handling that unattended wakeup turn, self-renewing another follow-up check is strictly blocked!
      const renewalAttempt = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Self-renewed loop',
            checkPrompt: 'Should be blocked',
            delayMinutes: 5,
            ttlMinutes: 60,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(renewalAttempt.ok, false);
      assert.equal(renewalAttempt.code, 'FOLLOWUP_CHECK_UNATTENDED_RENEWAL_FORBIDDEN');

      // Once the coordinator wakeup turn finishes (`done`), attended turns can schedule normally again
      h.service.observeChatEvents([{ type: 'done', sessionId: homeId }]);
      const attendedSchedule = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'User-requested follow-up',
            checkPrompt: 'Allowed after wakeup turn ends',
            delayMinutes: 10,
            ttlMinutes: 60,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(attendedSchedule.ok, true);
    } finally {
      await h.service.close();
    }
  });
});

test('Gate 2: exhausting maxChecks terminates automatically, promotes needs_you board alert, and never runs again', async () => {
  await withTempEnv(async configRoot => {
    let runCount = 0;
    const h = createFollowupHarness(configRoot, {
      onFollowupSend: ({ sessionId, service }) => {
        runCount += 1;
        service.executeReportFollowupCheckTool(
          {
            disposition: 'continue_waiting',
            summary: `Attempt ${runCount}: external reviewer still has not replied.`,
          },
          sessionId,
          () => {},
        );
        queueMicrotask(() => {
          service.observeChatEvents([{ type: 'done', sessionId }]);
        });
      },
    });

    try {
      const bot = (await h.service.create({ name: 'Review Bot' })).bot;
      const homeId = (await h.service.ensureHomeSession(bot.id)).sessionId;

      const scheduled = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Wait for external vendor feedback',
            checkPrompt: 'Check vendor ticket response',
            delayMinutes: 5,
            maxChecks: 2,
            ttlMinutes: 120,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(scheduled.ok, true);
      const checkId = scheduled.check.id as string;

      // Attempt 1 -> remainingChecks = 1, still silent
      h.advanceTime(5 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(runCount, 1);
      assert.equal(h.delegations.length, 0);
      const midAct = await h.service.activity({ id: bot.id });
      assert.equal(midAct.followupChecks!.pending[0]!.remainingChecks, 1);

      // Attempt 2 -> hits maxChecks=2 without resolving -> exhausted!
      h.advanceTime(5 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(runCount, 2);

      const act = await h.service.activity({ id: bot.id });
      assert.equal(act.followupChecks!.pending.length, 0);
      const exhausted = act.followupChecks!.recent.find(r => r.id === checkId);
      assert.equal(exhausted?.status, 'exhausted');
      assert.equal(exhausted?.remainingChecks, 0);
      assert.equal(exhausted?.terminalReason, 'max_checks_exhausted');
      assert(exhausted?.linkedItemId, 'exhausted check links to created needs_you board item');

      const alertItem = act.items.find(i => i.id === exhausted?.linkedItemId);
      assert.equal(alertItem?.status, 'needs_you');
      assert.equal(h.delegations.length, 1);

      // Advancing time further never triggers a 3rd run
      h.advanceTime(30 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(runCount, 2);
    } finally {
      await h.service.close();
    }
  });
});

test('Consecutive failure circuit breaker stops retries at threshold, surfaces automation_failed needs_you item, and wakes coordinator', async () => {
  await withTempEnv(async configRoot => {
    let attempts = 0;
    const h = createFollowupHarness(configRoot, {
      followupLimits: {
        maxConsecutiveFailures: 3,
      },
      onFollowupSend: () => {
        attempts += 1;
        throw new Error('Upstream endpoint returned HTTP 502 Bad Gateway');
      },
    });

    try {
      const bot = (await h.service.create({ name: 'Ops Bot' })).bot;
      const homeId = (await h.service.ensureHomeSession(bot.id)).sessionId;

      const scheduled = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Health probe after migration',
            checkPrompt: 'Probe health endpoint',
            delayMinutes: 5,
            maxChecks: 10,
            ttlMinutes: 180,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(scheduled.ok, true);
      const checkId = scheduled.check.id as string;

      // Failure 1 -> consecutiveFailures=1, still pending
      h.advanceTime(5 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(attempts, 1);
      assert.equal(h.delegations.length, 0);
      assert.equal(
        (await h.service.activity({ id: bot.id })).followupChecks!.pending[0]!.consecutiveFailures,
        1,
      );

      // Failure 2 -> consecutiveFailures=2, still pending
      h.advanceTime(6 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(attempts, 2);
      assert.equal(h.delegations.length, 0);
      assert.equal(
        (await h.service.activity({ id: bot.id })).followupChecks!.pending[0]!.consecutiveFailures,
        2,
      );

      // Failure 3 -> trips circuit breaker immediately (even though 7 remainingChecks were left!)
      h.advanceTime(6 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(attempts, 3);

      const act = await h.service.activity({ id: bot.id });
      assert.equal(act.followupChecks!.pending.length, 0);
      const tripped = act.followupChecks!.recent.find(r => r.id === checkId);
      assert.equal(tripped?.status, 'failed');
      assert.equal(tripped?.terminalReason, 'circuit_breaker');
      assert.equal(tripped?.consecutiveFailures, 3);
      assert(tripped?.linkedItemId, 'circuit-breaker check links to created needs_you board item');

      const alertItem = act.items.find(i => i.id === tripped?.linkedItemId);
      assert.equal(alertItem?.status, 'needs_you');
      assert.equal(alertItem?.needsYouReason, 'automation_failed');
      assert.equal(h.delegations.length, 1);

      // Never runs a 4th time
      h.advanceTime(60 * 60_000);
      await h.service.followupChecks.tickNow();
      assert.equal(attempts, 3);
    } finally {
      await h.service.close();
    }
  });
});

test('Restart/sleep recovery reconciles orphaned running checks & expired deadlines, defers wakeup while coordinator is busy, and supports one-click UI cancel', async () => {
  await withTempEnv(async configRoot => {
    const baseTime = Date.UTC(2026, 11, 21, 12, 0, 0);
    const h1 = createFollowupHarness(configRoot, { initialNow: baseTime });
    let botId = '';
    let homeId = '';
    let surviveId = '';
    let expireDuringSleepId = '';

    try {
      const bot = (await h1.service.create({ name: 'Recovery Bot' })).bot;
      botId = bot.id;
      homeId = (await h1.service.ensureHomeSession(bot.id)).sessionId;

      const s1 = parseToolPayload(
        await h1.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Surviving orphaned check',
            checkPrompt: 'Verify staging deploy',
            delayMinutes: 10,
            maxChecks: 3,
            ttlMinutes: 180,
          },
          homeId,
          () => {},
        ),
      );
      surviveId = s1.check.id;

      const s2 = parseToolPayload(
        await h1.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Expires while laptop sleeps',
            checkPrompt: 'Verify short window',
            delayMinutes: 10,
            maxChecks: 3,
            ttlMinutes: 20,
          },
          homeId,
          () => {},
        ),
      );
      expireDuringSleepId = s2.check.id;
    } finally {
      await h1.service.close();
    }

    // Simulate process crash while `surviveId` was mid-flight (`status: "running"`)
    const storePath = join(configRoot, 'bot-followup-checks.json');
    const rawStore = JSON.parse(readFileSync(storePath, 'utf8'));
    for (const rec of rawStore.checks) {
      if (rec.id === surviveId) {
        rec.status = 'running';
        rec.activeSessionId = 'orphaned-crash-session';
      }
    }
    writeFileSync(storePath, JSON.stringify(rawStore, null, 2));

    // Restart 45 minutes later (past s2's 20m TTL, within s1's 180m TTL), while coordinator home session is busy!
    let resumedRuns = 0;
    const h2 = createFollowupHarness(configRoot, {
      initialNow: baseTime + 45 * 60_000,
      onFollowupSend: ({ sessionId, service }) => {
        resumedRuns += 1;
        service.executeReportFollowupCheckTool(
          {
            disposition: 'resolved',
            summary: 'Staging deploy verified healthy after restart.',
          },
          sessionId,
          () => {},
        );
        queueMicrotask(() => {
          service.observeChatEvents([{ type: 'done', sessionId }]);
        });
      },
    });

    try {
      // Mark coordinator busy BEFORE recovery runs so wakeup must defer safely instead of failing
      h2.workingSessions.add(homeId);
      h2.service.onSystemResume();
      await h2.service.followupChecks.tickNow();

      const snap = (await h2.service.activity({ id: botId })).followupChecks!;
      const expiredRec = snap.recent.find(r => r.id === expireDuringSleepId);
      assert.equal(expiredRec?.status, 'expired');
      assert.equal(expiredRec?.terminalReason, 'expired');

      // Surviving orphaned check was recovered and executed!
      assert.equal(resumedRuns, 1);
      const completedRec = snap.recent.find(r => r.id === surviveId);
      assert.equal(completedRec?.status, 'completed');

      // Because homeId was busy, coordinator wakeup is deferred (`0` delegations so far)
      assert.equal(h2.delegations.length, 0);

      // Once coordinator becomes idle and flushes held wakeups, deferred wakeups deliver cleanly!
      h2.workingSessions.delete(homeId);
      h2.service.flushHeldWakeupsForSession(homeId);
      await h2.service.followupChecks.flushPendingWakeups();
      assert(
        h2.delegations.length >= 1,
        'deferred wakeups deliver once coordinator becomes idle',
      );
      assert.equal(h2.delegations[0]!.targetId, homeId);

      // Verify one-click UI cancellation (`cancelFollowupCheck`)
      h2.service.observeChatEvents([{ type: 'done', sessionId: homeId }]);
      const beforeCancelDelegations = h2.delegations.length;
      const toCancel = parseToolPayload(
        await h2.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'User will cancel from panel',
            checkPrompt: 'Check build',
            delayMinutes: 15,
            maxChecks: 3,
            ttlMinutes: 120,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(toCancel.ok, true);
      assert.equal((await h2.service.activity({ id: botId })).followupChecks!.pending.length, 1);

      const cancelRes = await h2.service.cancelFollowupCheck({
        botId,
        checkId: toCancel.check.id,
      });
      assert.equal(cancelRes.canceled, true);
      assert.equal(cancelRes.followupChecks.pending.length, 0);
      const canceledRec = cancelRes.followupChecks.recent.find(r => r.id === toCancel.check.id);
      assert.equal(canceledRec?.status, 'canceled');
      assert.equal(canceledRec?.terminalReason, 'canceled');
      assert.equal(
        h2.delegations.length,
        beforeCancelDelegations,
        'UI cancel must not spam an extra coordinator wakeup',
      );
    } finally {
      await h2.service.close();
    }
  });
});

test('Missing verdict failure records the latest scrubbed and truncated tool error in lastError and host logs', async () => {
  await withTempEnv(async configRoot => {
    const leakedSecret = ['sk', 'syntheticExampleKey0123456789abcdef'].join('-');
    const longDetail = `${'x'.repeat(240)} trailing-detail`;
    const h = createFollowupHarness(configRoot, {
      onFollowupSend: ({ sessionId, service }) => {
        queueMicrotask(() => {
          service.observeChatEvents([
            {
              type: 'tool_end',
              sessionId,
              toolName: 'Bash',
              toolCallId: 'call-1',
              isError: true,
              content: 'Earlier transient failure',
            },
            {
              type: 'tool_end',
              sessionId,
              toolName: 'bot_report_followup_check',
              toolCallId: 'call-2',
              isError: true,
              content: `Authorization failed with token ${leakedSecret}\n${longDetail}`,
            },
            { type: 'done', sessionId },
          ]);
        });
      },
    });

    try {
      const bot = (await h.service.create({ name: 'Diagnostic Bot' })).bot;
      const homeId = (await h.service.ensureHomeSession(bot.id)).sessionId;

      const scheduled = parseToolPayload(
        await h.service.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Verify deployment status',
            checkPrompt: 'Inspect remote deployment status',
            delayMinutes: 5,
            maxChecks: 3,
            ttlMinutes: 60,
          },
          homeId,
          () => {},
        ),
      );
      assert.equal(scheduled.ok, true);

      h.advanceTime(5 * 60_000);
      await h.service.followupChecks.tickNow();

      const snap = (await h.service.activity({ id: bot.id })).followupChecks!;
      assert.equal(snap.pending.length, 1);
      const pending = snap.pending[0]!;
      assert.equal(pending.consecutiveFailures, 1);
      const lastError = pending.lastError ?? '';
      assert.match(lastError, /Follow-up check finished without reporting a structured verdict/);
      assert.match(lastError, /Last tool error: bot_report_followup_check:/);
      assert.match(lastError, /\[REDACTED\]/);
      assert(!lastError.includes(leakedSecret), 'raw secret must be scrubbed before storing lastError');
      assert(!lastError.includes('Earlier transient failure'), 'latest tool error should supersede earlier ones');

      const marker = 'Last tool error: ';
      const toolSummary = lastError.slice(lastError.indexOf(marker) + marker.length);
      assert(toolSummary.length <= 200, `tool error summary must be <= 200 chars, got ${toolSummary.length}`);
      assert(toolSummary.endsWith('…'), 'truncated tool error summary should end with ellipsis');

      const matchingLog = h.logs.find(entry => entry.includes(pending.id) && entry.includes('Last tool error:'));
      assert(matchingLog, 'host log should include the scrubbed tool error summary');
      assert(!matchingLog.includes(leakedSecret), 'host log must not leak raw secrets');
    } finally {
      await h.service.close();
    }
  });
});
