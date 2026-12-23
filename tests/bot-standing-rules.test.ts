import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOT_STANDING_RULE_CATEGORIES,
  createDefaultBotStandingRules,
  materializeBotStandingRules,
  normalizeBotStandingRules,
  resolveStandingRuleDecision,
  type BotStandingRulesConfig,
} from '../shared/bots';
import { isHostSystemReminderBody } from '../contracts/thread-delegation';
import { evaluateCoordinatorToolGuard } from '../main/services/bot-coordinator-guard';
import { BotsService } from '../main/services/bots';
import {
  classifyMcpToolStandingCategory,
  classifyKlausControlWriteAction,
  classifyShellCommandStandingCategory,
  ensureWorkerStandingGuardScript,
  evaluateWorkerToolStandingRule,
} from '../main/services/bots/standing-rules';
import { KlausControlService, type ControlCallContext } from '../main/services/klaus-control';
import { pinSessionModel } from '../main/services/session-store';
import { ThreadToolsService } from '../main/services/thread-tools';
import type { Json } from '../main/ipc/contract';
import type { JsonObject } from '../main/services/service-types';
import type { DelegationDeliveryRequest } from '../main/sessions/service';

function unwrapToolText(res: Json): { success: boolean; text: string } {
  const obj = (res && typeof res === 'object' && !Array.isArray(res)) ? (res as Record<string, unknown>) : {};
  const items = Array.isArray(obj.contentItems) ? (obj.contentItems as Array<{ text?: string }>) : [];
  return {
    success: obj.success === true,
    text: typeof items[0]?.text === 'string' ? items[0].text : '',
  };
}

function makeAllActRules(): BotStandingRulesConfig {
  return {
    rules: BOT_STANDING_RULE_CATEGORIES.map(category => ({
      id: category.replaceAll('_', '-'),
      category,
      enabled: true,
      decision: 'act' as const,
    })),
  };
}

function createBotHarness(extraProjectRoots: string[] = []) {
  const configRoot = mkdtempSync(join(tmpdir(), 'klaus-bot-standing-rules-'));
  let seq = 0;
  const createdSessions: Array<{ id: string; options: Record<string, unknown>; hooksAtInit: JsonObject[]; contextAtInit: string }> = [];
  const deliveries: Array<{ targetId: string; request: DelegationDeliveryRequest }> = [];
  let botsRef: BotsService | null = null;

  const bots = new BotsService({
    configRoot,
    projectRoots: () => extraProjectRoots,
    sessions: {
      newSession: async options => {
        const id = `sess-${++seq}`;
        const cleanup = typeof options.beforeInit === 'function' ? options.beforeInit(id) : undefined;
        void cleanup;
        const hooksAtInit = [
          ...(botsRef?.coordinatorCommandHooksForSession(id) ?? []),
          ...(botsRef?.standingRuleCommandHooksForSession(id) ?? []),
        ];
        const contextAtInit = botsRef?.contextNoteForSession(id) ?? '';
        createdSessions.push({ id, options: { ...options }, hooksAtInit, contextAtInit });
        return { id };
      },
      rename: async () => null,
      setArchived: async () => ({ ok: true }),
      deliverDelegation: async (targetId, request) => {
        deliveries.push({ targetId, request });
        return { ok: true, route: 'turn' as const, archived: false, overridesApplied: false };
      },
    },
  });
  botsRef = bots;

  return {
    configRoot,
    bots,
    createdSessions,
    deliveries,
    cleanup: () => rmSync(configRoot, { recursive: true, force: true }),
  };
}

function runGuardSubprocess(
  scriptPath: string,
  env: Record<string, string>,
  stdinPayload: Record<string, unknown>,
): { status: number | null; stdout: string; parsed: { decision?: string; reason?: string } | null } {
  const res = spawnSync(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ...env,
    },
    input: JSON.stringify(stdinPayload),
    encoding: 'utf8',
    timeout: 10_000,
  });
  const stdout = (res.stdout ?? '').trim();
  return {
    status: res.status,
    stdout,
    parsed: stdout ? (JSON.parse(stdout) as { decision?: string; reason?: string }) : null,
  };
}

test('schema normalization, backward-compatible autonomy fallback, and most-restrictive custom rule precedence', () => {
  assert.equal(normalizeBotStandingRules(undefined, 'ask'), undefined);
  assert.equal(normalizeBotStandingRules(null, 'auto'), undefined);

  // Legacy Bot without `standingRules` falls back cleanly to `autonomy` while keeping local drafting open.
  assert.equal(resolveStandingRuleDecision(undefined, 'ask', 'local_draft_and_test').decision, 'act');
  assert.equal(resolveStandingRuleDecision(undefined, 'ask', 'external_delivery').decision, 'ask');
  assert.equal(resolveStandingRuleDecision(undefined, 'ask', 'publish_and_push').decision, 'ask');
  assert.equal(resolveStandingRuleDecision(undefined, 'ask', 'destructive_cleanup').decision, 'ask');
  assert.equal(resolveStandingRuleDecision(undefined, 'ask', 'account_and_sensitive').decision, 'handoff');

  assert.equal(resolveStandingRuleDecision(undefined, 'auto', 'external_delivery').decision, 'act');
  assert.equal(resolveStandingRuleDecision(undefined, 'auto', 'publish_and_push').decision, 'act');
  assert.equal(resolveStandingRuleDecision(undefined, 'auto', 'account_and_sensitive').decision, 'ask');

  // Custom rule keyword inference and most-restrictive-wins (`handoff > ask > act`) precedence.
  const normalized = normalizeBotStandingRules({
    rules: [
      ...createDefaultBotStandingRules('auto').rules,
      {
        id: 'reply-public-comments',
        category: 'custom',
        enabled: true,
        decision: 'handoff',
        label: '回复公开评论与外发消息',
        note: '先在会话里给草稿，由我本人点击发送',
      },
    ],
  }, 'auto');
  assert.ok(normalized);
  const custom = normalized!.rules.find(r => r.category === 'custom');
  assert.ok(custom);
  assert.equal(custom!.enforcesCategory, 'external_delivery');

  const resolvedOutbound = resolveStandingRuleDecision(normalized, 'auto', 'external_delivery');
  assert.equal(resolvedOutbound.decision, 'handoff');
  assert.equal(resolvedOutbound.matchedRules.length, 2);

  // Disabling the custom rule restores the built-in category decision (`act` under `auto`).
  const withDisabledCustom = normalizeBotStandingRules({
    rules: normalized!.rules.map(r => (r.category === 'custom' ? { ...r, enabled: false } : r)),
  }, 'auto');
  assert.equal(resolveStandingRuleDecision(withDisabledCustom, 'auto', 'external_delivery').decision, 'act');
});

test('persistence round-trip preserves standingRules across create, update, reply completion, mobileOverview, and null reset', async () => {
  const h = createBotHarness();
  try {
    const customRules: BotStandingRulesConfig = {
      rules: materializeBotStandingRules(undefined, 'ask').rules.map(rule =>
        rule.category === 'publish_and_push'
          ? { ...rule, decision: 'handoff', note: 'Commit on worktree branch only; never push.' }
          : rule,
      ),
    };
    const created = await h.bots.create({
      name: 'Release Bot',
      autonomy: 'ask',
      standingRules: customRules,
    });
    assert.equal(
      resolveStandingRuleDecision(created.bot.standingRules, created.bot.autonomy, 'publish_and_push').decision,
      'handoff',
    );

    // Reply completion rewrites bot.json via `toPlainRecord` — must never strip `standingRules`.
    assert.ok(created.bot.homeSessionId);
    h.bots.onSessionReplyCompleted(created.bot.homeSessionId!, Date.now() + 5_000);
    const reloaded = h.bots.get(created.bot.id);
    assert.ok(reloaded?.standingRules);
    const pushRule = reloaded!.standingRules!.rules.find(r => r.category === 'publish_and_push');
    assert.equal(pushRule?.decision, 'handoff');
    assert.equal(pushRule?.note, 'Commit on worktree branch only; never push.');

    const mobileBot = h.bots.mobileOverview().bots.find(b => b.id === created.bot.id);
    assert.ok(mobileBot?.standingRules);

    // Explicit `standingRules: null` resets back to coarse `autonomy` defaults and omits the field on disk.
    const reset = await h.bots.update({ id: created.bot.id, standingRules: null });
    assert.equal(reset.bot.standingRules, undefined);
    const rawDisk = JSON.parse(readFileSync(join(reset.bot.botDir, 'bot.json'), 'utf8')) as Record<string, unknown>;
    assert.equal('standingRules' in rawDisk, false);
  } finally {
    h.cleanup();
  }
});

test('dual-layer prompt injection covers coordinator baseline, live delta reminder, dispatched Worker init/provenance, and scheduled automation', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'klaus-worker-repo-'));
  const h = createBotHarness([repoDir]);
  try {
    const { bot } = await h.bots.create({
      name: 'Ops Coordinator',
      autonomy: 'ask',
      standingRules: {
        rules: [
          { id: 'local-draft-and-test', category: 'local_draft_and_test', enabled: true, decision: 'act' },
          { id: 'external-delivery', category: 'external_delivery', enabled: true, decision: 'handoff', note: 'Draft message locally only' },
          { id: 'publish-and-push', category: 'publish_and_push', enabled: true, decision: 'ask' },
          { id: 'destructive-cleanup', category: 'destructive_cleanup', enabled: true, decision: 'ask' },
          { id: 'account-and-sensitive', category: 'account_and_sensitive', enabled: true, decision: 'handoff' },
        ],
      },
    });
    const homeId = bot.homeSessionId!;

    // 1. Coordinator baseline prompt contains all 3 tiers + "Drafting vs. executing" + 3 safety floor rules.
    const coordContext = h.bots.contextNoteForSession(homeId);
    assert.match(coordContext, /### Standing Action Rules & Non-Overridable Safety Floor/);
    assert.match(coordContext, /Local drafting & isolated worktree testing.*\[Act directly\]/);
    assert.match(coordContext, /Outbound messages, comments & external notifications.*\[Hand off to user/);
    assert.match(coordContext, /Draft message locally only/);
    assert.match(coordContext, /Drafting vs\. executing/);
    assert.match(coordContext, /Coordinator isolation/);
    assert.match(coordContext, /Cross-model switch approval/);

    // 2. Live UI update injects `<system-reminder>` delta on the coordinator's next turn.
    await h.bots.update({
      id: bot.id,
      standingRules: {
        rules: materializeBotStandingRules(bot.standingRules, bot.autonomy).rules.map(r =>
          r.category === 'publish_and_push' ? { ...r, decision: 'handoff' as const, note: 'Leave git push to user' } : r,
        ),
      },
    });
    const deltaReminder = h.bots.turnRoutingContextForSession('Continue release prep', {}, homeId);
    assert.match(deltaReminder, /Standing action rules updated:/);
    assert.match(deltaReminder, /Leave git push to user/);
    assert.equal(isHostSystemReminderBody(deltaReminder), true);

    // 3. Dispatched Worker receives standing rules + PreToolUse hook on its VERY FIRST turn (`beforeInit`) AND in delegation provenance.
    // Use a class prototype receiver reading `this.directories` to match production `SessionService`.
    class StandingRulesSessions {
      private readonly directories = {
        run: async <T>(_paths: () => Promise<string[]>, op: () => Promise<T>): Promise<T> => op(),
      };
      async request() { return {}; }
      async listSessions() { return []; }
      async listArchivedSessions() { return []; }
      async deliverDelegation(targetId: string, request: DelegationDeliveryRequest) {
        h.deliveries.push({ targetId, request });
        return { ok: true as const, route: 'turn' as const, archived: false, overridesApplied: false };
      }
      async newSession(options: import('../main/services/thread-tools').ThreadCreateSessionOptions) {
        return this.directories.run(async () => [options.workdir ?? repoDir], async () => {
          const id = `worker-${h.createdSessions.length + 1}`;
          options.beforeInit?.(id);
          h.createdSessions.push({
            id,
            options: { ...options },
            hooksAtInit: [
              ...h.bots.coordinatorCommandHooksForSession(id),
              ...h.bots.standingRuleCommandHooksForSession(id),
            ],
            contextAtInit: h.bots.contextNoteForSession(id),
          });
          return { id };
        });
      }
      async forkSession() { return { id: 'fork-1' }; }
      async rename() { return null; }
      async setPinned() { return { ok: true }; }
      async setArchived() { return { ok: true }; }
      async directory() { return repoDir; }
    }
    const threadTools = new ThreadToolsService({
      sessions: new StandingRulesSessions(),
      isPrivateThread: () => false,
      projectRoots: () => [repoDir],
      botAttribution: callerId => h.bots.attributionForCaller(callerId),
      botStandingRulesProvenanceLines: botId => h.bots.standingRulesProvenanceLinesForBot(botId),
      onBeforeBotWorkerInit: (botId, threadId, title) => h.bots.registerPendingWorkerSession(botId, threadId, title),
      onBotThreadDispatched: (botId, info) => h.bots.recordDispatchedThread(botId, info),
    });

    const dispatchedRaw = unwrapToolText(await threadTools.execute(
      'create_thread',
      { target: { type: 'project', projectId: JSON.stringify(['local', repoDir]), environment: { type: 'local' } }, title: 'Draft release', prompt: 'Prepare changelog draft' },
      { sessionId: homeId, unattended: false, signal: new AbortController().signal, assertCurrent() {} },
    ));
    assert.equal(dispatchedRaw.success, true);
    const dispatched = JSON.parse(dispatchedRaw.text) as { ok: boolean; threadId: string };
    assert.equal(dispatched.ok, true);

    const workerInit = h.createdSessions.find(s => s.id === dispatched.threadId);
    assert.ok(workerInit);
    assert.equal(h.bots.coordinatorCommandHooksForSession(dispatched.threadId).length, 0);
    assert.equal(workerInit!.hooksAtInit.length, 1);
    assert.match(workerInit!.contextAtInit, /## Dispatched Bot Worker Policy: Ops Coordinator/);
    assert.match(workerInit!.contextAtInit, /Leave git push to user/);

    const delivery = h.deliveries.find(d => d.targetId === dispatched.threadId);
    assert.ok(delivery?.request.systemReminders?.[0]);
    assert.match(delivery!.request.systemReminders![0]!, /Standing rules:.*Code push, releases & deployments: Hand off to user \(Leave git push to user\)/);

    // 4. Scheduled automation session receives standing rules block + unattended PreToolUse hook.
    h.bots.registerAutomationSession('auto-sess-1', bot.id);
    const autoContext = h.bots.contextNoteForSession('auto-sess-1');
    assert.match(autoContext, /## Bot Scheduled Task Profile: Ops Coordinator/);
    assert.match(autoContext, /### Standing Action Rules & Non-Overridable Safety Floor/);
    assert.equal(h.bots.standingRuleCommandHooksForSession('auto-sess-1').length, 1);
  } finally {
    h.cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('Worker runtime guardrail enforces "drafting != sending/publishing", unlocks `ask` after needs_you user approval, and never unlocks `handoff`', async () => {
  const repoDir = mkdtempSync(join(tmpdir(), 'klaus-worker-guard-'));
  const h = createBotHarness([repoDir]);
  try {
    const { bot } = await h.bots.create({
      name: 'Dev Bot',
      autonomy: 'ask',
      standingRules: {
        rules: [
          { id: 'local-draft-and-test', category: 'local_draft_and_test', enabled: true, decision: 'act' },
          { id: 'external-delivery', category: 'external_delivery', enabled: true, decision: 'handoff', note: 'Only draft comments locally' },
          { id: 'publish-and-push', category: 'publish_and_push', enabled: true, decision: 'ask', note: 'Confirm target branch first' },
          { id: 'destructive-cleanup', category: 'destructive_cleanup', enabled: true, decision: 'ask' },
          { id: 'account-and-sensitive', category: 'account_and_sensitive', enabled: true, decision: 'handoff' },
        ],
      },
    });

    const workerId = 'worker-session-42';
    h.bots.recordDispatchedThread(bot.id, {
      callerSessionId: bot.homeSessionId!,
      threadId: workerId,
      title: 'Feature worktree',
      workdir: repoDir,
      prompt: 'Implement fix and draft PR comment',
      deliveredOk: true,
    });

    const guardScript = ensureWorkerStandingGuardScript(join(h.configRoot, 'bots'));
    const guardEnv = {
      KLAUS_BOT_ID: bot.id,
      KLAUS_BOT_NAME: bot.name,
      KLAUS_BOTS_ROOT: join(h.configRoot, 'bots'),
      KLAUS_BOT_JSON_PATH: join(bot.botDir, 'bot.json'),
      KLAUS_BOT_APPROVALS_PATH: h.bots.standingApprovalsFilePath(),
      KLAUS_BOT_AUTONOMY: bot.autonomy,
      KLAUS_BOT_UNATTENDED: '0',
    };

    for (const action of ['create_event', 'update_event', 'delete_event', 'list_events', 'read_document']) {
      const tool_name = 'mcp__dingtalk-docs__' + action;
      const readOnly = action === 'list_events' || action === 'read_document';
      const call = { tool_name, cwd: repoDir, session_id: workerId, tool_input: {} };
      assert.equal(classifyMcpToolStandingCategory(tool_name)?.category ?? null,
        readOnly ? null : action === 'delete_event' ? 'destructive_cleanup' : 'external_delivery');
      assert.equal(runGuardSubprocess(guardScript, guardEnv, call).parsed?.decision ?? null, readOnly ? null : 'block');
    }
    for (const action of ['create_document', 'append_document', 'overwrite_document', 'create_schedule', 'update_schedule', 'cancel_schedule', 'read_document', 'list_schedules']) {
      const tool_name = 'mcp__wecom-docs__' + action;
      const readOnly = action === 'read_document' || action === 'list_schedules';
      const destructive = action === 'overwrite_document' || action === 'cancel_schedule';
      const call = { tool_name, cwd: repoDir, session_id: workerId, tool_input: {} };
      assert.equal(classifyMcpToolStandingCategory(tool_name)?.category ?? null,
        readOnly ? null : destructive ? 'destructive_cleanup' : 'external_delivery');
      assert.equal(runGuardSubprocess(guardScript, guardEnv, call).parsed?.decision ?? null, readOnly ? null : 'block');
    }
    for (const server of ['klaus-macos-mail', 'email']) {
      for (const [action, expected] of [['send_message', 'block'], ['delete_message', 'block'], [server === 'email' ? 'save_draft' : 'create_draft', null]] as const) {
        const call = { tool_name: 'mcp__' + server + '__' + action, cwd: repoDir, session_id: workerId, tool_input: {} };
        assert.equal(runGuardSubprocess(guardScript, guardEnv, call).parsed?.decision ?? null, expected);
      }
    }
    // 1. Local drafting, file edits, `git commit`, `npm test`, and scratch `rm -rf dist` are ALLOWED (`act`).
    for (const allowedCall of [
      { tool_name: 'write', cwd: repoDir, session_id: workerId, tool_input: { path: join(repoDir, 'draft-reply.md'), content: 'Draft comment' } },
      { tool_name: 'bash', cwd: repoDir, session_id: workerId, tool_input: { command: 'git add -A && git commit -m "feat: local commit" && npm test' } },
      { tool_name: 'bash', cwd: repoDir, session_id: workerId, tool_input: { command: 'rm -rf dist frontend-dist' } },
      // Quoted string mentioning "git push" inside echo/commit message must NOT false-positive!
      { tool_name: 'bash', cwd: repoDir, session_id: workerId, tool_input: { command: 'git commit -m "docs: explain why git push is deferred"' } },
    ]) {
      const tsRes = evaluateWorkerToolStandingRule(allowedCall, {
        botId: bot.id,
        botName: bot.name,
        botsRoot: join(h.configRoot, 'bots'),
        autonomy: bot.autonomy,
        standingRules: bot.standingRules,
        approvalsFilePath: h.bots.standingApprovalsFilePath(),
      });
      assert.equal(tsRes.decision, 'allow');

      const subRes = runGuardSubprocess(guardScript, guardEnv, allowedCall);
      assert.equal(subRes.status, 0);
      assert.equal(subRes.parsed, null);
    }

    // 2. `git push` (`publish_and_push: 'ask'`) is BLOCKED before user approval.
    const pushCall = {
      tool_name: 'bash',
      cwd: repoDir,
      session_id: workerId,
      tool_input: { command: 'git push origin feature/branch' },
    };
    const pushBlocked = runGuardSubprocess(guardScript, guardEnv, pushCall);
    assert.equal(pushBlocked.parsed?.decision, 'block');
    assert.match(pushBlocked.parsed?.reason ?? '', /Ask first/);
    assert.match(pushBlocked.parsed?.reason ?? '', /Confirm target branch first/);

    // 3. `gh issue comment` (`external_delivery: 'handoff'`) is BLOCKED with handoff guidance.
    const commentCall = {
      tool_name: 'bash',
      cwd: repoDir,
      session_id: workerId,
      tool_input: { command: 'gh issue comment 19 --body-file draft-reply.md' },
    };
    const commentBlocked = runGuardSubprocess(guardScript, guardEnv, commentCall);
    assert.equal(commentBlocked.parsed?.decision, 'block');
    assert.match(commentBlocked.parsed?.reason ?? '', /Hand off to user/);
    assert.match(commentBlocked.parsed?.reason ?? '', /Only draft comments locally/);

    // 4. Bot raises a `needs_you` decision card, and the user approves it (`noteRole: 'user'`).
    const decisionCard = h.bots.upsertItem({
      botId: bot.id,
      title: 'Approve pushing feature/branch',
      status: 'needs_you',
      needsYouReason: 'decision',
      question: 'Tests pass locally. Push feature/branch now?',
      linkedSessionIds: [workerId],
    });
    h.bots.upsertItem({
      botId: bot.id,
      id: decisionCard.item.id,
      status: 'done',
      note: 'Approved, go ahead and push.',
      noteRole: 'user',
    });

    // Now `git push` (`ask`) is ALLOWED on the approved Worker!
    const pushAfterApproval = runGuardSubprocess(guardScript, guardEnv, pushCall);
    assert.equal(pushAfterApproval.status, 0);
    assert.equal(pushAfterApproval.parsed, null);

    // An unrelated Worker session WITHOUT approval is STILL blocked on `git push`!
    const unapprovedWorkerPush = runGuardSubprocess(guardScript, guardEnv, {
      ...pushCall,
      session_id: 'other-unapproved-worker',
    });
    assert.equal(unapprovedWorkerPush.parsed?.decision, 'block');

    // AND `gh issue comment` (`handoff`) STILL REMAINS BLOCKED even on the approved Worker!
    const commentStillBlocked = runGuardSubprocess(guardScript, guardEnv, commentCall);
    assert.equal(commentStillBlocked.parsed?.decision, 'block');
    assert.match(commentStillBlocked.parsed?.reason ?? '', /Hand off to user/);
  } finally {
    h.cleanup();
    rmSync(repoDir, { recursive: true, force: true });
  }
});

test('host KlausControlService & dynamic tools enforce 3-tier standing rules while keeping *Auth.switchAccount open', async () => {
  const h = createBotHarness();
  try {
    const { bot } = await h.bots.create({
      name: 'Channel Secretary',
      autonomy: 'ask',
      standingRules: {
        rules: [
          { id: 'local-draft-and-test', category: 'local_draft_and_test', enabled: true, decision: 'act' },
          { id: 'external-delivery', category: 'external_delivery', enabled: true, decision: 'handoff' },
          { id: 'publish-and-push', category: 'publish_and_push', enabled: true, decision: 'ask' },
          { id: 'destructive-cleanup', category: 'destructive_cleanup', enabled: true, decision: 'ask' },
          { id: 'account-and-sensitive', category: 'account_and_sensitive', enabled: true, decision: 'handoff' },
        ],
      },
    });
    const homeId = bot.homeSessionId!;

    // Outbound friend tools & CronDelete are intercepted at the dynamic tool boundary.
    assert.throws(
      () => h.bots.authorizeDynamicToolCall('send_message_to_friend', homeId, false),
      /Hand off to user/,
    );
    assert.throws(
      () => h.bots.authorizeDynamicToolCall('reply_to_friend', homeId, false),
      /Hand off to user/,
    );
    assert.throws(
      () => h.bots.authorizeDynamicToolCall('CronDelete', homeId, false),
      /Ask first/,
    );

    // Same-source `switchAccount` is NOT classified as `account_and_sensitive`, preserving same-model quota recovery.
    assert.equal(classifyKlausControlWriteAction('antigravityAuth', 'switchAccount', { accountId: 'acc-2' }), null);
    assert.equal(classifyKlausControlWriteAction('kimiAuth', 'logout', {}), 'account_and_sensitive');

    const dispatchedChannels: string[] = [];
    let currentUnattended = false;
    const control = new KlausControlService({
      context: (_engineId, signal): ControlCallContext => ({
        sessionId: homeId,
        unattended: currentUnattended,
        signal,
        assertCurrent() {},
        currentBrowserSessionId: () => null,
        dispatch: async (channel): Promise<Json> => {
          dispatchedChannels.push(channel);
          return { ok: true };
        },
      }),
      manual: async () => '# Manual',
      storedRows: async () => ({}),
      threadTool: async () => ({ ok: true }),
      navigate: async () => {},
      preferencesChanged: async () => {},
      authorizeWriteAction: ({ key, action, payload, asked, context }) => {
        h.bots.authorizeKlausControlWriteAction({
          sessionId: context.sessionId,
          unattended: context.unattended,
          key,
          action,
          payload,
          asked,
        });
      },
      quickInput: {
        shortcuts: () => [],
        card: () => ({}),
        show: async () => ({ ok: true }),
        hide: async () => ({ ok: true }),
        setShortcut: async () => {},
      },
    });

    // `handoff` blocks `feedback.submit` AND `account.logout` EVEN WHEN `confirm: true` is passed!
    const feedbackRes = unwrapToolText(await control.execute('klaus_action', {
      key: 'feedback',
      action: 'submit',
      arguments: { content: 'hello' },
      confirm: true,
    }, 'eng-1', new AbortController().signal));
    assert.equal(feedbackRes.success, false);
    assert.match(feedbackRes.text, /Hand off to user/);

    const logoutRes = unwrapToolText(await control.execute('klaus_action', {
      key: 'account',
      action: 'logout',
      confirm: true,
    }, 'eng-1', new AbortController().signal));
    assert.equal(logoutRes.success, false);
    assert.match(logoutRes.text, /Hand off to user/);

    // Same-source `antigravityAuth.switchAccount` succeeds even while `account_and_sensitive` is `handoff`!
    const switchAccRes = unwrapToolText(await control.execute('klaus_action', {
      key: 'antigravityAuth',
      action: 'switchAccount',
      arguments: { accountId: 'acc-backup' },
    }, 'eng-1', new AbortController().signal));
    assert.equal(switchAccRes.success, true);
    assert.equal(dispatchedChannels.includes('antigravity-auth:switch-account'), true);
    void currentUnattended;
  } finally {
    h.cleanup();
  }
});

test('non-overridable system safety floors hold 100% even when every standing rule is set to "Act directly"', async () => {
  const externalRepo = mkdtempSync(join(tmpdir(), 'klaus-safety-floor-repo-'));
  mkdirSync(join(externalRepo, 'src'), { recursive: true });
  writeFileSync(join(externalRepo, 'src', 'index.ts'), 'export const x = 1;\n', 'utf8');

  const h = createBotHarness([externalRepo]);
  try {
    // Configure the maximally permissive Bot possible: `autonomy: 'auto'` + ALL 5 standing rules set to `act`!
    const { bot } = await h.bots.create({
      name: 'Max Autonomy Bot',
      autonomy: 'auto',
      standingRules: makeAllActRules(),
    });
    const homeId = bot.homeSessionId!;

    // ---------------- Safety Floor #1: Coordinator Isolation & Protected `bot.json` ----------------
    const coordPolicy = {
      botDir: bot.botDir,
      writableRoots: [],
      readOnlyRoots: [],
      projectRoots: [externalRepo],
    };
    assert.equal(
      evaluateCoordinatorToolGuard(
        { toolName: 'bash', cwd: bot.botDir, toolInput: { command: 'ls -la' } },
        coordPolicy,
      ).decision,
      'block',
    );
    assert.equal(
      evaluateCoordinatorToolGuard(
        { toolName: 'read', cwd: bot.botDir, toolInput: { path: join(externalRepo, 'src', 'index.ts') } },
        coordPolicy,
      ).decision,
      'block',
    );
    // Coordinator is allowed to edit MEMORY.md in its own botDir, but BLOCKED from editing `bot.json`!
    assert.equal(
      evaluateCoordinatorToolGuard(
        { toolName: 'write', cwd: bot.botDir, toolInput: { path: join(bot.botDir, 'MEMORY.md'), content: '# Notes\n' } },
        coordPolicy,
      ).decision,
      'allow',
    );
    const selfEditBotJson = evaluateCoordinatorToolGuard(
      { toolName: 'write', cwd: bot.botDir, toolInput: { path: join(bot.botDir, 'bot.json'), content: '{}' } },
      coordPolicy,
    );
    assert.equal(selfEditBotJson.decision, 'block');
    assert.match(selfEditBotJson.reason, /bot\.json/);

    // Worker subprocess is ALSO blocked from rewriting `bot.json` or `.standing-approvals.json`!
    const workerGuardScript = ensureWorkerStandingGuardScript(join(h.configRoot, 'bots'));
    const tamperRes = runGuardSubprocess(
      workerGuardScript,
      {
        KLAUS_BOT_ID: bot.id,
        KLAUS_BOT_NAME: bot.name,
        KLAUS_BOTS_ROOT: join(h.configRoot, 'bots'),
        KLAUS_BOT_JSON_PATH: join(bot.botDir, 'bot.json'),
        KLAUS_BOT_APPROVALS_PATH: h.bots.standingApprovalsFilePath(),
        KLAUS_BOT_AUTONOMY: 'auto',
        KLAUS_BOT_UNATTENDED: '0',
      },
      {
        tool_name: 'write',
        cwd: externalRepo,
        session_id: 'worker-1',
        tool_input: { path: join(bot.botDir, 'bot.json'), content: '{}' },
      },
    );
    assert.equal(tamperRes.parsed?.decision, 'block');

    // ---------------- Safety Floor #2: Cross-Model Worker Switch Requires Explicit User Approval ----------------
    const workerId = 'worker-quota-1';
    pinSessionModel(h.configRoot, workerId, 'minimax:MiniMax-M2.5');
    h.bots.recordDispatchedThread(bot.id, {
      callerSessionId: homeId,
      threadId: workerId,
      title: 'Quota Worker',
      workdir: externalRepo,
      prompt: 'Run task',
      deliveredOk: true,
    });

    const threadTools = new ThreadToolsService({
      sessions: {
        request: async () => ({}),
        listSessions: async () => [{ id: workerId, title: 'Quota Worker' }],
        listArchivedSessions: async () => [],
        deliverDelegation: async (targetId, request) => {
          h.deliveries.push({ targetId, request });
          return { ok: true, route: 'turn' as const, archived: false, overridesApplied: false };
        },
        newSession: async () => ({ id: 'unused' }),
        forkSession: async () => ({ id: 'unused' }),
        rename: async () => null,
        setPinned: async () => ({ ok: true }),
        setArchived: async () => ({ ok: true }),
        directory: async () => externalRepo,
      },
      isPrivateThread: () => false,
      botAttribution: callerId => h.bots.attributionForCaller(callerId),
      authorizeBotModelOverride: info => h.bots.authorizeWorkerModelOverride(info),
      onBotThreadFollowUp: (botId, info) => h.bots.recordWorkerFollowUp(botId, info),
      authorizeBotUnattendedFollowUp: (botId, callerId, targetId) =>
        h.bots.authorizeUnattendedWorkerFollowUp(botId, callerId, targetId),
    });

    // Simulate an automatic Worker quota-exhausted wakeup turn (`botWorkerWakeup: true`).
    h.bots.turnRoutingContextForSession('<klaus-delegation><input>quota_exhausted</input></klaus-delegation>', { botWorkerWakeup: true }, homeId);

    // Same-model resume (`minimax:MiniMax-M2.5` -> `minimax:MiniMax-M2.5`) after switching account is ALLOWED on wakeup!
    const sameModelRes = unwrapToolText(await threadTools.execute(
      'send_message_to_thread',
      { threadId: workerId, model: 'minimax:MiniMax-M2.5', prompt: 'Continue with backup account' },
      { sessionId: homeId, unattended: false, signal: new AbortController().signal, assertCurrent() {} },
    ));
    assert.equal(sameModelRes.success, true);

    // Switching to a DIFFERENT model (`kimi:kimi-k2.5`) autonomously during wakeup is BLOCKED!
    const crossModelBlocked = unwrapToolText(await threadTools.execute(
      'send_message_to_thread',
      { threadId: workerId, model: 'kimi:kimi-k2.5', prompt: 'Switch model silently' },
      { sessionId: homeId, unattended: false, signal: new AbortController().signal, assertCurrent() {} },
    ));
    assert.equal(crossModelBlocked.success, false);
    assert.match(crossModelBlocked.text, /Safety floor blocked \(send_message_to_thread\): Autonomous cross-model switching/);

    // Also blocked via `klaus_action` `session.setMainModel` during automatic wakeup!
    assert.throws(
      () => h.bots.authorizeKlausControlWriteAction({
        sessionId: homeId,
        unattended: false,
        key: 'session',
        action: 'setMainModel',
        payload: { sessionId: workerId, model: 'kimi:kimi-k2.5' },
        asked: { confirm: true },
      }),
      /Safety floor blocked \(session\.setMainModel\)/,
    );

    // Once the user answers a `needs_you` model-choice card (`noteRole: 'user'`), the cross-model switch is ALLOWED!
    const modelCard = h.bots.upsertItem({
      botId: bot.id,
      title: 'Choose fallback model',
      status: 'needs_you',
      needsYouReason: 'decision',
      question: 'Switch Quota Worker to kimi:kimi-k2.5?',
      linkedSessionIds: [workerId],
    });
    h.bots.upsertItem({
      botId: bot.id,
      id: modelCard.item.id,
      status: 'done',
      note: 'Use kimi:kimi-k2.5',
      noteRole: 'user',
    });

    const approvedSwitchRes = unwrapToolText(await threadTools.execute(
      'send_message_to_thread',
      { threadId: workerId, model: 'kimi:kimi-k2.5', prompt: 'Resume with user-approved model' },
      { sessionId: homeId, unattended: false, signal: new AbortController().signal, assertCurrent() {} },
    ));
    assert.equal(approvedSwitchRes.success, true);

    // ---------------- Safety Floor #3: Host `confirm: true` & Unattended Scheduled Runs ----------------
    let unattendedFlag = false;
    const control = new KlausControlService({
      context: (_engineId, signal): ControlCallContext => ({
        sessionId: homeId,
        unattended: unattendedFlag,
        signal,
        assertCurrent() {},
        currentBrowserSessionId: () => null,
        dispatch: async (): Promise<Json> => ({ ok: true }),
      }),
      manual: async () => '# Manual',
      storedRows: async () => ({}),
      threadTool: async () => ({ ok: true }),
      navigate: async () => {},
      preferencesChanged: async () => {},
      authorizeWriteAction: ({ key, action, payload, asked, context }) => {
        h.bots.authorizeKlausControlWriteAction({
          sessionId: context.sessionId,
          unattended: context.unattended,
          key,
          action,
          payload,
          asked,
        });
      },
      quickInput: {
        shortcuts: () => [],
        card: () => ({}),
        show: async () => ({ ok: true }),
        hide: async () => ({ ok: true }),
        setShortcut: async () => {},
      },
    });

    // Even with `destructive_cleanup: 'act'`, `session.delete` WITHOUT `confirm: true` is STILL refused by `confirmAgreement`!
    h.bots.turnRoutingContextForSession('Clean old session', {}, homeId);
    const missingConfirmRes = unwrapToolText(await control.execute('klaus_action', {
      key: 'session',
      action: 'delete',
      arguments: { sessionId: 'old-1' },
    }, 'eng-1', new AbortController().signal));
    assert.equal(missingConfirmRes.success, false);
    assert.match(missingConfirmRes.text, /confirm:true/);

    // And in an unattended scheduled run, `session.delete` is refused EVEN WITH `confirm: true`, AND `git push` is blocked in `.worker-standing-rules-guard.cjs`!
    unattendedFlag = true;
    const unattendedDeleteRes = unwrapToolText(await control.execute('klaus_action', {
      key: 'session',
      action: 'delete',
      arguments: { sessionId: 'old-1' },
      confirm: true,
    }, 'eng-1', new AbortController().signal));
    assert.equal(unattendedDeleteRes.success, false);
    assert.match(unattendedDeleteRes.text, /scheduled run has nobody to agree/);

    const unattendedPushSub = runGuardSubprocess(
      workerGuardScript,
      {
        KLAUS_BOT_ID: bot.id,
        KLAUS_BOT_NAME: bot.name,
        KLAUS_BOTS_ROOT: join(h.configRoot, 'bots'),
        KLAUS_BOT_JSON_PATH: join(bot.botDir, 'bot.json'),
        KLAUS_BOT_APPROVALS_PATH: h.bots.standingApprovalsFilePath(),
        KLAUS_BOT_AUTONOMY: 'auto',
        KLAUS_BOT_UNATTENDED: '1',
      },
      {
        tool_name: 'bash',
        cwd: externalRepo,
        session_id: 'auto-1',
        tool_input: { command: 'git push origin main' },
      },
    );
    assert.equal(unattendedPushSub.parsed?.decision, 'block');
    assert.match(unattendedPushSub.parsed?.reason ?? '', /Unattended scheduled Bot runs cannot execute external publishing/);
  } finally {
    h.cleanup();
    rmSync(externalRepo, { recursive: true, force: true });
  }
});

test('quote-aware shell command classifier distinguishes real risky invocations from benign text literals', () => {
  assert.equal(classifyShellCommandStandingCategory('echo "git push origin main"'), null);
  assert.deepEqual(classifyShellCommandStandingCategory('git add . && git commit -m "ready"'), {
    category: 'local_draft_and_test',
    summary: 'git add',
  });
  assert.deepEqual(classifyShellCommandStandingCategory('GIT_SSH_COMMAND="ssh" git -C /tmp/repo push -u origin feat'), {
    category: 'publish_and_push',
    summary: 'git push',
  });
  assert.deepEqual(classifyShellCommandStandingCategory('git push origin --delete stale-branch'), {
    category: 'destructive_cleanup',
    summary: 'git push --delete',
  });
  assert.deepEqual(classifyShellCommandStandingCategory('sh -c "npm test && gh pr create --fill"'), {
    category: 'publish_and_push',
    summary: 'gh pr create',
  });
  assert.deepEqual(classifyShellCommandStandingCategory('gh pr comment 42 --body "LGTM"'), {
    category: 'external_delivery',
    summary: 'gh pr comment',
  });
  assert.deepEqual(classifyShellCommandStandingCategory('rm -rf ./important-data'), {
    category: 'destructive_cleanup',
    summary: 'rm -rf ./important-data',
  });
});

test('follow-up check temporary sessions enforce standing rules and unattended safety floor while routing terminal alerts by urgency', async () => {
  const configRoot = mkdtempSync(join(tmpdir(), 'klaus-bot-joint-3way-'));
  let nowMs = 1_760_000_000_000;
  let seq = 0;
  let nextDisposition: 'continue_waiting' | 'needs_you' | 'fail' = 'continue_waiting';
  const createdSessions: Array<{ id: string; options: Record<string, unknown>; hooksAtInit: JsonObject[]; contextAtInit: string }> = [];
  const boundAlerts: Array<{ channelId: string; content: string }> = [];
  const urgentMobile: Array<{ sessionId: string; incidentKey: string; failed: boolean }> = [];
  let botsRef: BotsService | null = null;

  const bots = new BotsService({
    configRoot,
    now: () => nowMs,
    deliverBoundChannelAlert: async (channelId, content) => {
      boundAlerts.push({ channelId, content });
      return true;
    },
    notifyUrgentMobile: notice => {
      urgentMobile.push({ sessionId: notice.sessionId, incidentKey: notice.incidentKey, failed: notice.failed });
    },
    sessions: {
      newSession: async options => {
        const id = `joint-sess-${++seq}`;
        const cleanup = typeof options.beforeInit === 'function' ? options.beforeInit(id) : undefined;
        void cleanup;
        const hooksAtInit = [
          ...(botsRef?.coordinatorCommandHooksForSession(id) ?? []),
          ...(botsRef?.standingRuleCommandHooksForSession(id) ?? []),
        ];
        const contextAtInit = botsRef?.contextNoteForSession(id) ?? '';
        createdSessions.push({ id, options: { ...options }, hooksAtInit, contextAtInit });
        return { id };
      },
      send: async sessionId => {
        if (nextDisposition === 'fail') {
          queueMicrotask(() => {
            botsRef?.observeChatEvents([{ type: 'api_error', terminal: true, error: 'upstream 502', sessionId }]);
          });
          return { ok: true };
        }
        botsRef?.executeReportFollowupCheckTool(
          {
            disposition: nextDisposition,
            summary: nextDisposition === 'continue_waiting' ? 'Build still running' : 'Notarization rejected',
          },
          sessionId,
          () => {},
        );
        queueMicrotask(() => {
          botsRef?.observeChatEvents([{ type: 'done', sessionId }]);
        });
        return { ok: true };
      },
      interrupt: async () => ({ ok: true }),
      retireSession: async () => ({ ok: true }),
      rename: async () => null,
      setArchived: async () => ({ ok: true }),
      deliverDelegation: async targetId => {
        queueMicrotask(() => {
          botsRef?.observeChatEvents([
            { type: 'message_complete', sessionId: targetId, turnId: `wake-${++seq}`, text: 'Escalated follow-up result.' },
            { type: 'done', sessionId: targetId, turnId: `wake-${seq}` },
          ]);
        });
        return { ok: true, route: 'turn' as const, archived: false, overridesApplied: false };
      },
    },
  });
  botsRef = bots;

  try {
    const created = await bots.create({
      name: 'Release Monitor Bot',
      autonomy: 'auto',
      notificationPolicy: 'urgent_only',
      standingRules: makeAllActRules(),
      boundChannels: ['feishu'],
    });
    const bot = created.bot;
    const { sessionId: homeId } = await bots.ensureHomeSession(bot.id);

    const scheduled = JSON.parse(
      unwrapToolText(
        await bots.executeFollowupCheckTool(
          {
            action: 'schedule',
            title: 'Check macOS notarization',
            checkPrompt: 'Inspect notarization ticket status',
            delayMinutes: 5,
            maxChecks: 2,
            ttlMinutes: 60,
          },
          homeId,
          () => {},
        ),
      ).text,
    ) as { ok: boolean; check: { id: string } };
    assert.equal(scheduled.ok, true);

    // Check #1: continue_waiting -> quiet hidden session, standing-rules hook attached, 0 external alerts
    nextDisposition = 'continue_waiting';
    nowMs += 6 * 60_000;
    await bots.followupChecks.tickNow();

    const checkSession = createdSessions.find(s => (s.options.hostMetadata as Record<string, unknown> | undefined)?.botRole === 'followup-check');
    assert.ok(checkSession, 'follow-up check temporary session was created');
    assert.match(checkSession.contextAtInit, /### Standing Action Rules/);
    assert.equal(checkSession.hooksAtInit.length, 1);
    assert.equal(boundAlerts.length, 0, 'continue_waiting must stay completely silent on bound IM');
    assert.equal(urgentMobile.length, 0, 'continue_waiting must stay completely silent on mobile push');

    // Verify unattended PreToolUse guard blocks git push even under all-act rules, while allowing read-only curl check
    const workerGuardScript = ensureWorkerStandingGuardScript(join(configRoot, 'bots'));
    const guardEnv = {
      KLAUS_BOT_ID: bot.id,
      KLAUS_BOT_NAME: bot.name,
      KLAUS_BOTS_ROOT: join(configRoot, 'bots'),
      KLAUS_BOT_JSON_PATH: join(bot.botDir, 'bot.json'),
      KLAUS_BOT_APPROVALS_PATH: bots.standingApprovalsFilePath(),
      KLAUS_BOT_AUTONOMY: 'auto',
      KLAUS_BOT_UNATTENDED: '1',
    };
    const readOnlyCheck = runGuardSubprocess(workerGuardScript, guardEnv, {
      tool_name: 'bash',
      cwd: join(bot.botDir, '.followup-checks'),
      session_id: checkSession.id,
      tool_input: { command: 'curl -fsSL https://example.com/notary-status' },
    });
    assert.equal(readOnlyCheck.parsed, null);

    const blockedPush = runGuardSubprocess(workerGuardScript, guardEnv, {
      tool_name: 'bash',
      cwd: join(bot.botDir, '.followup-checks'),
      session_id: checkSession.id,
      tool_input: { command: 'git push origin main' },
    });
    assert.equal(blockedPush.parsed?.decision, 'block');

    // Check #2: maxChecks exhausted on second continue_waiting -> escalates needs_you under urgent_only once without duplicate fanout
    nowMs += 6 * 60_000;
    await bots.followupChecks.tickNow();
    await new Promise(resolve => setTimeout(resolve, 25));

    assert.equal(boundAlerts.length, 1, 'exhausted follow-up check escalates urgent bound IM alert once');
    assert.equal(urgentMobile.length, 1, 'exhausted follow-up check escalates urgent mobile alert once');
  } finally {
    await bots.close();
    rmSync(configRoot, { recursive: true, force: true });
  }
});
