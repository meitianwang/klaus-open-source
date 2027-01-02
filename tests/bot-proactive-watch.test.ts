import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  BOT_PROACTIVE_WATCH_LIMITS,
  DEFAULT_BOT_PROACTIVE_WATCH,
  buildProactiveWatchDedupeKeys,
  computeDueProactiveWatchSlot,
  extractCandidateWatchTopics,
  extractGitHubRepoRef,
  isBotProactiveWatchActive,
  isConnectorAuthorizedForProactiveWatch,
  isOpaqueWatchIdentifier,
  matchesTopicFingerprints,
  normalizeBotProactiveWatch,
  normalizeBotProactiveWatchTopic,
  normalizeWatchUrl,
  patchBotProactiveWatch,
  sanitizeProactiveWatchText,
  type BotProactiveWatchTopic,
} from '../shared/bot-proactive-watch';
import {
  BOT_MUTE_PROACTIVE_WATCH_TOOL_SPEC,
  BOT_REPORT_PROACTIVE_WATCH_TOOL_SPEC,
  BotProactiveWatchService,
  PROACTIVE_WATCH_MUTE_TOOL_NAME,
  formatProactiveWatchFindingsMarkdown,
  type ProactiveWatchProbeCandidate,
} from '../main/services/bots/proactive-watch';
import {
  BOT_TOOL_SPECS,
  BotsService,
  withBotToolsGate,
} from '../main/services/bots';
import {
  ensureWorkerStandingGuardScript,
} from '../main/services/bots/standing-rules';
import { isBotInternalSessionRow } from '../main/services/mobile/projection';
import type { BotDetail } from '../shared/bots';
import type { Json } from '../main/ipc/contract';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeBotDetail(botDir: string, overrides?: Partial<BotDetail>): BotDetail {
  mkdirSync(botDir, { recursive: true });
  return {
    id: 'bot-alpha',
    name: 'Release Assistant',
    glyph: 'radar',
    tone: 'cobalt',
    description: 'Tracks open-source desktop releases and community feedback.',
    skills: [],
    autonomy: 'ask',
    notificationPolicy: 'urgent_only',
    paused: false,
    boundChannels: [],
    disabledConnectors: [],
    lookAround: { on: false, every: 'mornings', weekdaysOnly: true, focus: '' },
    tidyUp: { on: false, every: 'night' },
    proactiveWatch: normalizeBotProactiveWatch(DEFAULT_BOT_PROACTIVE_WATCH),
    homeSessionId: 'home-alpha',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    soulMarkdown: '# Role\nWatch desktop releases and issues.',
    botDir,
    memoryPath: join(botDir, 'MEMORY.md'),
    ...overrides,
  };
}

function sampleGitHubTopic(): BotProactiveWatchTopic {
  return {
    id: 'topic-gh',
    title: 'acme/desktop open issues',
    kind: 'github_repo',
    query: 'acme/desktop open issues',
    fingerprints: {
      repos: ['acme/desktop'],
      domains: [],
      keywords: ['acme/desktop'],
    },
    enabled: true,
  };
}

function sampleMentionTopic(): BotProactiveWatchTopic {
  return {
    id: 'topic-mention',
    title: 'NovaApp coverage',
    kind: 'product_mention',
    query: '"NovaApp" novaapp.dev',
    fingerprints: {
      repos: ['acme/novaapp'],
      domains: ['novaapp.dev'],
      keywords: ['desktop agent', 'novaapp.dev'],
      excludeKeywords: ['novaapp cosmetics'],
    },
    enabled: true,
  };
}

function runReadOnlyGuard(args: {
  guardScriptPath: string;
  botsRoot: string;
  botJsonPath: string;
  approvalsPath: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  cwd: string;
}): { blocked: boolean; reason: string } {
  const payload = JSON.stringify({
    tool_name: args.toolName,
    tool_input: args.toolInput,
    cwd: args.cwd,
    session_id: 'pw-session-1',
  });
  const stdout = execFileSync(process.execPath, [args.guardScriptPath], {
    input: payload,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      KLAUS_BOT_ID: 'bot-alpha',
      KLAUS_BOT_NAME: 'Release Assistant',
      KLAUS_BOTS_ROOT: args.botsRoot,
      KLAUS_BOT_JSON_PATH: args.botJsonPath,
      KLAUS_BOT_APPROVALS_PATH: args.approvalsPath,
      KLAUS_BOT_AUTONOMY: 'auto',
      KLAUS_BOT_UNATTENDED: '1',
      KLAUS_BOT_READ_ONLY_WATCH: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    encoding: 'utf8',
  }).trim();
  if (!stdout) return { blocked: false, reason: '' };
  const parsed = JSON.parse(stdout) as { decision?: string; reason?: string };
  return {
    blocked: parsed.decision === 'block',
    reason: String(parsed.reason ?? ''),
  };
}

test('Guardrail #1: defaults OFF, activates immediately on toggle with zero-config inference, and migrates legacy pendingConfirmation', async () => {
  const normalized = normalizeBotProactiveWatch(undefined);
  assert.equal(normalized.on, false);
  assert.equal(normalized.cadence, 'daily');
  assert.equal(normalized.confirmedAt, null);
  assert.equal(normalized.sources.emailReadOnly, false);
  assert.deepEqual(normalized.sources.privateConnectors, []);
  assert.equal(isBotProactiveWatchActive(normalized), false);

  const topics = extractCandidateWatchTopics({
    botName: 'Dev Coordinator',
    memoryMarkdown: [
      'Maintaining https://github.com/acme/nova-desktop and https://github.com/acme/nova-engine.',
      'Official portal: https://nova-desktop.io — latest release v1.4.2.',
    ].join('\n'),
    projects: [
      { name: 'nova-desktop', path: '/tmp/nova-desktop', remoteUrl: 'git@github.com:acme/nova-desktop.git' },
    ],
    activeItemTitles: ['Fix macOS tray startup delay'],
    recentSessionTitles: ['Investigate Electron GPU flicker'],
    isChinese: true,
  });

  assert.ok(topics.length >= BOT_PROACTIVE_WATCH_LIMITS.minSuggestedTopics, `expected >= 3 topics, got ${topics.length}`);
  assert.ok(topics.length <= BOT_PROACTIVE_WATCH_LIMITS.maxSuggestedTopics, `expected <= 5 topics, got ${topics.length}`);
  const ghTopic = topics.find(t => t.kind === 'github_repo');
  assert.ok(ghTopic);
  assert.ok(ghTopic.fingerprints.repos.includes('acme/nova-desktop'));
  const mentionTopic = topics.find(t => t.kind === 'product_mention');
  assert.ok(mentionTopic);
  assert.ok(mentionTopic.fingerprints.domains.includes('nova-desktop.io'));

  // Zero-config one-click toggle activates immediately even with empty `topics: []`.
  const enabledAt = new Date(2026, 11, 30, 8, 0, 0).getTime();
  const enabled = patchBotProactiveWatch(normalized, { on: true }, enabledAt);
  assert.equal(isBotProactiveWatchActive(enabled), true);
  assert.equal(enabled.since, enabledAt);
  assert.equal(enabled.confirmedAt, enabledAt);
  assert.ok(computeDueProactiveWatchSlot(enabled, new Date(2026, 11, 31, 10, 0, 0).getTime()) !== null);

  // Legacy persisted pendingConfirmation (`{ on: true, confirmedAt: null }`) migrates seamlessly.
  const legacyPending = normalizeBotProactiveWatch({ on: true, confirmedAt: null, cadence: 'daily', topics: [] });
  assert.equal(isBotProactiveWatchActive(legacyPending), true);
  assert.ok(computeDueProactiveWatchSlot(legacyPending, new Date(2026, 11, 31, 10, 0, 0).getTime()) !== null);

  // Autonomous runtime infers topics dynamically when `config.topics` is empty (and merges custom extras & respects mutes).
  const root = makeTempDir('klaus-pw-zeroconfig-');
  try {
    const bot = makeBotDetail(root, {
      proactiveWatch: {
        on: true,
        cadence: 'daily',
        confirmedAt: enabledAt,
        topics: [
          {
            id: 'topic-custom-1',
            title: 'WebGPU shader regressions',
            kind: 'custom',
            query: 'WebGPU shader regressions',
            fingerprints: { repos: [], domains: [], keywords: ['WebGPU'] },
            enabled: true,
          },
        ],
        sources: { publicWeb: true, githubReadOnly: true, emailReadOnly: false, privateConnectors: [] },
      },
    });
    let probedTopicIds: string[] = [];
    const service = new BotProactiveWatchService({
      listBots: () => [bot],
      getBot: id => (id === bot.id ? bot : null),
      readBotMemory: () => 'Shipping https://github.com/acme/nova-desktop on https://nova-desktop.io',
      listProjects: () => [
        { name: 'nova-desktop', path: '/tmp/nova-desktop', remoteUrl: 'git@github.com:acme/nova-desktop.git' },
      ],
      listRecentSessionTitles: () => ['macOS menu bar refresh'],
      disableProactiveWatch: () => {},
      notifyAutoDisabled: () => {},
      deliverFindingsToHome: async () => {},
      sessions: {
        newSession: async () => ({ id: 'pw-zc-1' }),
      },
      cheapProbe: async ctx => {
        probedTopicIds = ctx.enabledTopics.map(t => t.id);
        return { candidates: [], requiresSessionSearch: false };
      },
    });

    // Mute one inferred topic to verify negative feedback filters it out automatically.
    service.muteForBot(bot.id, { kind: 'topic', value: 'topic-release-feedback', label: 'Release feedback' });

    const res = await service.runNow(bot.id);
    assert.equal(res.ok, true);
    assert.equal(res.started, true);
    assert.ok(probedTopicIds.includes('topic-github-issues'), 'inferred GitHub topic should be probed automatically');
    assert.ok(probedTopicIds.includes('topic-custom-1'), 'optional user custom keyword should be merged');
    assert.equal(probedTopicIds.includes('topic-release-feedback'), false, 'muted topic must be skipped');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Anti-false-positive fingerprinting rejects unrelated namesake collisions and respects excludeKeywords', () => {
  const ghTopic = sampleGitHubTopic();
  assert.equal(
    matchesTopicFingerprints({
      title: 'Crash on Windows launch',
      url: 'https://github.com/acme/desktop/issues/91',
      repoRef: 'acme/desktop#91',
    }, ghTopic),
    true,
  );
  // Different repo with similar issue title must be rejected.
  assert.equal(
    matchesTopicFingerprints({
      title: 'Crash on Windows launch',
      url: 'https://github.com/otherorg/desktop/issues/91',
      repoRef: 'otherorg/desktop#91',
    }, ghTopic),
    false,
  );

  const mentionTopic = sampleMentionTopic();
  assert.equal(
    matchesTopicFingerprints({
      title: 'Review of NovaApp desktop agent',
      snippet: 'Tested NovaApp from novaapp.dev on macOS.',
      url: 'https://news.example.org/review-nova',
    }, mentionTopic),
    true,
  );
  // Namesake collision without repo/domain/context keyword must be rejected.
  assert.equal(
    matchesTopicFingerprints({
      title: 'NovaApp restaurant opens downtown',
      snippet: 'A new bistro called NovaApp opened.',
      url: 'https://foodblog.example.org/nova',
    }, mentionTopic),
    false,
  );
  // Excluded keyword must disqualify even if other terms appear.
  assert.equal(
    matchesTopicFingerprints({
      title: 'NovaApp Cosmetics launches desktop agent promo',
      snippet: 'novaapp.dev lookalike',
      url: 'https://shop.example.org/promo',
    }, mentionTopic),
    false,
  );
});

test('Authorization isolation: email and private connectors are blocked by default and require explicit opt-in', async () => {
  assert.equal(isConnectorAuthorizedForProactiveWatch('github', undefined), true);
  assert.equal(isConnectorAuthorizedForProactiveWatch('email', undefined), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-gmail', undefined), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('macos-mail', undefined), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-calendar', undefined), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('dingtalk-docs', undefined), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('macos-notes', undefined), false);

  // Separate explicit opt-in enables ONLY the opted-in sources.
  const emailOnlySources = {
    publicWeb: true,
    githubReadOnly: true,
    emailReadOnly: true,
    privateConnectors: [],
  };
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-gmail', emailOnlySources), true);
  assert.equal(isConnectorAuthorizedForProactiveWatch('email', emailOnlySources), true);
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-calendar', emailOnlySources), false);

  const calendarOptIn = {
    publicWeb: true,
    githubReadOnly: false,
    emailReadOnly: false,
    privateConnectors: ['google-calendar'],
  };
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-calendar', calendarOptIn), true);
  assert.equal(isConnectorAuthorizedForProactiveWatch('dingtalk-docs', calendarOptIn), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('google-gmail', calendarOptIn), false);
  assert.equal(isConnectorAuthorizedForProactiveWatch('github', calendarOptIn), false);

  // End-to-end check via BotsService.isConnectorAllowedForSession during an active watch session.
  const configRoot = makeTempDir('klaus-pw-conn-');
  try {
    let sessionCounter = 0;
    let observedSessionId: string | null = null;
    let releaseTurn: (() => void) | undefined;
    const bots = new BotsService({
      configRoot,
      sessions: {
        newSession: async opts => {
          const isWatch = opts.hostMetadata?.botRole === 'proactive-watch';
          const id = isWatch ? `pw-sess-conn-${++sessionCounter}` : `home-sess-${++sessionCounter}`;
          opts.beforeInit?.(id);
          if (isWatch) observedSessionId = id;
          return { id };
        },
        rename: async () => null,
        deliverDelegation: async () => ({ ok: true, route: 'turn', archived: false, overridesApplied: false }),
        send: async () => {
          await new Promise<void>(resolve => {
            releaseTurn = resolve;
          });
          return {};
        },
      },
      proactiveWatch: {
        cheapProbe: async () => ({
          candidates: [
            {
              topicId: 'topic-gh',
              title: 'Unanswered issue #5',
              url: 'https://github.com/acme/desktop/issues/5',
              repoRef: 'acme/desktop#5',
              sourceKind: 'github',
            },
          ],
        }),
      },
    });
    const created = await bots.create({
      name: 'Conn Bot',
      proactiveWatch: {
        on: true,
        confirmedAt: Date.now() - 10_000,
        topics: [sampleGitHubTopic()],
        sources: {
          publicWeb: true,
          githubReadOnly: true,
          emailReadOnly: false,
          privateConnectors: ['google-calendar'],
        },
      },
    });

    const runPromise = bots.runProactiveWatchNow({ botId: created.bot.id });
    for (let i = 0; i < 40 && !observedSessionId; i++) {
      await new Promise(r => setTimeout(r, 10));
    }
    assert.ok(observedSessionId);
    assert.equal(bots.isProactiveWatchSession(observedSessionId), true);
    assert.equal(bots.isCatalogHiddenSession(observedSessionId), true);
    assert.equal(bots.isConnectorAllowedForSession(observedSessionId, 'github'), true);
    assert.equal(bots.isConnectorAllowedForSession(observedSessionId, 'google-calendar'), true);
    assert.equal(bots.isConnectorAllowedForSession(observedSessionId, 'google-gmail'), false);
    assert.equal(bots.isConnectorAllowedForSession(observedSessionId, 'dingtalk-docs'), false);

    // Finish session cleanly.
    bots.observeChatEvents([{ type: 'done', sessionId: observedSessionId }]);
    (releaseTurn as (() => void) | undefined)?.();
    await runPromise;
    await bots.close();
  } finally {
    rmSync(configRoot, { recursive: true, force: true });
  }
});

test('Guardrail #2: max 2 runs/day, sleep/wake catches up ONLY 1 most recent slot, timeout, concurrency=1, and 3-failure auto-disable', async () => {
  const confirmedAt = new Date(2026, 11, 25, 8, 0, 0).getTime();
  const dailyConfig = patchBotProactiveWatch(
    DEFAULT_BOT_PROACTIVE_WATCH,
    { on: true, cadence: 'daily', confirmedAt, topics: [sampleGitHubTopic()] },
    confirmedAt,
  );

  // Simulate waking up on Dec 31 at 14:00 after missing Dec 26..30 (5 days of sleep).
  const wakeTime = new Date(2026, 11, 31, 14, 0, 0).getTime();
  const expectedSingleSlot = new Date(2026, 11, 31, 9, 30, 0).getTime();
  assert.equal(computeDueProactiveWatchSlot(dailyConfig, wakeTime), expectedSingleSlot);
  // Once that 1 slot ran at wakeTime, NO older missed slots are replayed.
  assert.equal(
    computeDueProactiveWatchSlot(dailyConfig, wakeTime + 60_000, {
      lastRunAt: wakeTime,
      runsToday: 1,
      todayKey: '2026-12-31',
    }),
    null,
  );

  // Twice-daily enforces hard maxRunsPerDay = 2.
  const twiceConfig = patchBotProactiveWatch(
    DEFAULT_BOT_PROACTIVE_WATCH,
    { on: true, cadence: 'twice-daily', confirmedAt, topics: [sampleGitHubTopic()] },
    confirmedAt,
  );
  assert.equal(
    computeDueProactiveWatchSlot(twiceConfig, new Date(2026, 11, 31, 20, 0, 0).getTime(), {
      lastRunAt: new Date(2026, 11, 31, 10, 0, 0).getTime(),
      runsToday: 2,
      todayKey: '2026-12-31',
    }),
    null,
  );

  // Live service verification: wake settle + single slot catchup + 3-failure circuit breaker + timeout + concurrency=1.
  const root = makeTempDir('klaus-pw-guard2-');
  try {
    let clock = wakeTime;
    const botA = makeBotDetail(join(root, 'bot-a'), {
      id: 'bot-a',
      proactiveWatch: dailyConfig,
    });
    const botB = makeBotDetail(join(root, 'bot-b'), {
      id: 'bot-b',
      proactiveWatch: dailyConfig,
    });
    const botsMap = new Map<string, BotDetail>([
      [botA.id, botA],
      [botB.id, botB],
    ]);

    let probeRuns = 0;
    let disabledCount = 0;
    let autoDisabledAlerts = 0;
    let interruptCount = 0;
    let shouldFailProbe = false;
    let hangSession = false;

    const service = new BotProactiveWatchService({
      listBots: () => [...botsMap.values()],
      getBot: id => botsMap.get(id) ?? null,
      readBotMemory: () => '',
      disableProactiveWatch: botId => {
        disabledCount++;
        const b = botsMap.get(botId);
        if (b && b.proactiveWatch) {
          b.proactiveWatch = { ...b.proactiveWatch, on: false };
        }
      },
      notifyAutoDisabled: () => {
        autoDisabledAlerts++;
      },
      deliverFindingsToHome: async () => {},
      sessions: {
        newSession: async () => ({ id: `sess-${Date.now()}` }),
        sendAndWait: async () => {
          if (hangSession) {
            await new Promise(r => setTimeout(r, 300));
            return { ok: false, error: 'timed out' };
          }
          return { ok: true };
        },
        interrupt: async () => {
          interruptCount++;
        },
      },
      cheapProbe: async () => {
        probeRuns++;
        if (shouldFailProbe) throw new Error('network unreachable');
        if (hangSession) {
          return {
            candidates: [
              {
                topicId: 'topic-gh',
                title: 'Hang test issue #999',
                url: 'https://github.com/acme/desktop/issues/999',
                repoRef: 'acme/desktop#999',
                sourceKind: 'github',
              },
            ],
          };
        }
        return { candidates: [] };
      },
      now: () => clock,
      wakeSettleMs: 50,
      runTimeoutMs: 60,
    });

    // Simulate system resume: during wake settle window, tickNow skips; right after settle, catches up ONLY 1 slot.
    service.onSystemResume();
    assert.equal(await service.tickNow(), false);
    clock += 60;
    assert.equal(await service.tickNow(), true); // bot-a runs once
    assert.equal(await service.tickNow(), true); // bot-b runs once
    assert.equal(await service.tickNow(), false); // NO extra missed slots replayed!
    assert.equal(probeRuns, 2);

    // Timeout & global concurrency=1 test: start a slow run on bot-a, attempt concurrent run on bot-b.
    hangSession = true;
    const slowRun = service.runNow(botA.id);
    await new Promise(r => setTimeout(r, 15));
    const concurrentResult = await service.runNow(botB.id);
    assert.equal(concurrentResult.ok, false);
    assert.equal(concurrentResult.reason, 'global_concurrency_busy');
    await slowRun;
    assert.ok(interruptCount >= 1, 'expected timeout to interrupt slow session');
    assert.equal(service.snapshotForBot(botA.id).consecutiveFailures, 1);

    // Trigger 2 more consecutive failures -> reaches 3 -> auto-disables bot-a and notifies owner once.
    hangSession = false;
    shouldFailProbe = true;
    await service.runNow(botA.id);
    assert.equal(service.snapshotForBot(botA.id).consecutiveFailures, 2);
    assert.equal(disabledCount, 0);

    await service.runNow(botA.id);
    assert.equal(service.snapshotForBot(botA.id).consecutiveFailures, 3);
    assert.equal(disabledCount, 1);
    assert.equal(autoDisabledAlerts, 1);
    assert.equal(botA.proactiveWatch?.on, false);
    assert.ok(service.snapshotForBot(botA.id).autoDisabledReason);

    service.stop();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Guardrail #3: cheap probe with 0 new items triggers 0 LLM analysis sessions and 0 main-Bot wakeups', async () => {
  const root = makeTempDir('klaus-pw-guard3-');
  try {
    const bot = makeBotDetail(join(root, 'bot-quiet'), {
      proactiveWatch: patchBotProactiveWatch(
        DEFAULT_BOT_PROACTIVE_WATCH,
        {
          on: true,
          confirmedAt: Date.now() - 10_000,
          topics: [sampleGitHubTopic(), sampleMentionTopic()],
        },
        Date.now() - 10_000,
      ),
    });

    let llmSessionsCreated = 0;
    let homeWakeups = 0;
    let probeCandidates: ProactiveWatchProbeCandidate[] = [
      // Unrelated namesake collision -> filtered out by fingerprint check!
      {
        topicId: 'topic-gh',
        title: 'Wrong repo issue',
        url: 'https://github.com/unrelated/desktop/issues/1',
        repoRef: 'unrelated/desktop#1',
        sourceKind: 'github',
      },
    ];

    const service = new BotProactiveWatchService({
      listBots: () => [bot],
      getBot: id => (id === bot.id ? bot : null),
      readBotMemory: () => '',
      disableProactiveWatch: () => {},
      notifyAutoDisabled: () => {},
      deliverFindingsToHome: async () => {
        homeWakeups++;
      },
      sessions: {
        newSession: async () => {
          llmSessionsCreated++;
          return { id: `pw-llm-${llmSessionsCreated}` };
        },
        sendAndWait: async () => {
          // Analysis session reports empty findings (below threshold)
          service.handleReportTool(`pw-llm-${llmSessionsCreated}`, {
            findings: [
              {
                topicId: 'topic-gh',
                category: 'fyi_good_news',
                title: 'Minor chore',
                summary: 'Low score noise',
                url: 'https://github.com/acme/desktop/issues/77',
                score: 3,
              },
            ],
          });
          return { ok: true };
        },
      },
      cheapProbe: async () => ({ candidates: probeCandidates, requiresSessionSearch: false }),
    });

    // Run 1: only namesake mismatch -> 0 LLM sessions, 0 main-Bot wakeups!
    await service.runNow(bot.id);
    assert.equal(llmSessionsCreated, 0);
    assert.equal(homeWakeups, 0);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'quiet_no_new_signals');

    // Run 2: novel candidate passes probe, but analysis scores < 6 -> 1 analysis session, STILL 0 main-Bot wakeups!
    probeCandidates = [
      {
        topicId: 'topic-gh',
        title: 'Minor typo in README',
        url: 'https://github.com/acme/desktop/issues/77',
        repoRef: 'acme/desktop#77',
        sourceKind: 'github',
      },
    ];
    await service.runNow(bot.id);
    assert.equal(llmSessionsCreated, 1);
    assert.equal(homeWakeups, 0);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'quiet_below_threshold');

    // Run 3: same issue #77 appears again in cheap probe -> already in 90-day ledger -> 0 LLM sessions, 0 wakeups!
    await service.runNow(bot.id);
    assert.equal(llmSessionsCreated, 1);
    assert.equal(homeWakeups, 0);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'quiet_no_new_signals');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Guardrail #4 & #5: 90-day URL/repo#num dedupe ledger, 30-day mute cooldown, and daily push caps (1 good news + 2 needs_action)', async () => {
  // Verify canonical URL & repo#num normalization
  assert.equal(
    normalizeWatchUrl('https://www.Example.com/post/42/?utm_source=twitter&fbclid=123&tab=1#comments'),
    normalizeWatchUrl('http://example.com/post/42?tab=1'),
  );
  assert.equal(extractGitHubRepoRef('https://github.com/Acme/Desktop/issues/42'), 'acme/desktop#42');
  assert.equal(extractGitHubRepoRef('Acme/Desktop#42'), 'acme/desktop#42');
  const keys = buildProactiveWatchDedupeKeys({
    url: 'https://github.com/Acme/Desktop/issues/42?utm_medium=social',
    title: 'Startup crash on ARM64',
  });
  assert.ok(keys.includes('repo:acme/desktop#42'));

  const root = makeTempDir('klaus-pw-guard45-');
  try {
    let clock = new Date(2026, 11, 31, 10, 0, 0).getTime();
    const bot = makeBotDetail(join(root, 'bot-caps'), {
      proactiveWatch: patchBotProactiveWatch(
        DEFAULT_BOT_PROACTIVE_WATCH,
        {
          on: true,
          confirmedAt: clock - 86_400_000,
          topics: [sampleGitHubTopic(), sampleMentionTopic()],
        },
        clock - 86_400_000,
      ),
    });

    const deliveries: Array<{ urgency: 'urgent' | 'routine'; needsActionCount: number; goodNewsCount: number; markdown: string }> = [];
    let reportedBatch: Json[] = [];
    let candidatesBatch: ProactiveWatchProbeCandidate[] = [];

    const service = new BotProactiveWatchService({
      listBots: () => [bot],
      getBot: id => (id === bot.id ? bot : null),
      readBotMemory: () => '',
      isChineseLocale: () => true,
      disableProactiveWatch: () => {},
      notifyAutoDisabled: () => {},
      deliverFindingsToHome: async payload => {
        deliveries.push({
          urgency: payload.urgency,
          needsActionCount: payload.needsActionCount,
          goodNewsCount: payload.goodNewsCount,
          markdown: payload.formattedMarkdown,
        });
      },
      sessions: {
        newSession: async () => ({ id: 'pw-cap-sess' }),
        sendAndWait: async sessionId => {
          service.handleReportTool(sessionId, { findings: reportedBatch });
          return { ok: true };
        },
      },
      cheapProbe: async () => ({ candidates: candidatesBatch }),
      now: () => clock,
    });

    // Submit 4 needs_action + 3 fyi_good_news -> daily cap MUST trim to 2 needs_action + 1 fyi_good_news!
    candidatesBatch = [
      { topicId: 'topic-gh', title: 'Issue 101', url: 'https://github.com/acme/desktop/issues/101', repoRef: 'acme/desktop#101', sourceKind: 'github' },
    ];
    reportedBatch = [
      { topicId: 'topic-gh', category: 'needs_action', title: 'Crash A', summary: 'User hit crash A', url: 'https://github.com/acme/desktop/issues/101', score: 9.5, draftReply: 'Thanks for reporting A, could you share logs?' },
      { topicId: 'topic-gh', category: 'needs_action', title: 'Crash B', summary: 'User hit crash B', url: 'https://github.com/acme/desktop/issues/102', score: 9.0, draftReply: 'Thanks for reporting B.' },
      { topicId: 'topic-gh', category: 'needs_action', title: 'Crash C', summary: 'User hit crash C', url: 'https://github.com/acme/desktop/issues/103', score: 8.5, draftReply: 'Thanks for reporting C.' },
      { topicId: 'topic-gh', category: 'needs_action', title: 'Crash D', summary: 'User hit crash D', url: 'https://github.com/acme/desktop/issues/104', score: 8.0 },
      { topicId: 'topic-mention', category: 'fyi_good_news', title: 'Positive review 1', summary: 'Great review of NovaApp desktop agent', url: 'https://novaapp.dev/press/1', score: 9.0 },
      { topicId: 'topic-mention', category: 'fyi_good_news', title: 'Positive review 2', summary: 'Another review of NovaApp desktop agent', url: 'https://novaapp.dev/press/2', score: 8.0 },
      { topicId: 'topic-mention', category: 'fyi_good_news', title: 'Positive review 3', summary: 'Third review of NovaApp desktop agent', url: 'https://novaapp.dev/press/3', score: 7.0 },
    ];

    await service.runNow(bot.id);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0]!.urgency, 'urgent');
    assert.equal(deliveries[0]!.needsActionCount, 2);
    assert.equal(deliveries[0]!.goodNewsCount, 1);
    assert.ok(deliveries[0]!.markdown.includes('> Thanks for reporting A'), 'expected blockquote copyable reply draft');
    assert.ok(deliveries[0]!.markdown.includes('未发送'), 'expected explicit non-sent notice on draft');

    // Second run same day -> daily cap exhausted -> skipped_budget, 0 extra deliveries!
    candidatesBatch = [
      { topicId: 'topic-gh', title: 'Issue 105', url: 'https://github.com/acme/desktop/issues/105', repoRef: 'acme/desktop#105', sourceKind: 'github' },
    ];
    await service.runNow(bot.id);
    assert.equal(deliveries.length, 1);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'skipped_budget');

    // Advance 1 day -> budget resets, but issue #101 is STILL deduplicated by 90-day ledger!
    clock += 24 * 60 * 60 * 1000;
    candidatesBatch = [
      { topicId: 'topic-gh', title: 'Issue 101 duplicate', url: 'https://github.com/acme/desktop/issues/101?utm_source=digest', sourceKind: 'github' },
    ];
    await service.runNow(bot.id);
    assert.equal(deliveries.length, 1);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'quiet_no_new_signals');

    // Good news ONLY -> urgency MUST be 'routine' (quiet in home chat, no mobile push under urgent_only)!
    candidatesBatch = [
      { topicId: 'topic-mention', title: 'NovaApp featured on blog', url: 'https://novaapp.dev/press/4', snippet: 'NovaApp desktop agent', sourceKind: 'public_web' },
    ];
    reportedBatch = [
      { topicId: 'topic-mention', category: 'fyi_good_news', title: 'NovaApp featured', summary: 'Featured on novaapp.dev blog', url: 'https://novaapp.dev/press/4', score: 8.5 },
    ];
    await service.runNow(bot.id);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[1]!.urgency, 'routine');
    assert.equal(deliveries[1]!.needsActionCount, 0);
    assert.equal(deliveries[1]!.goodNewsCount, 1);

    // 30-day mute cooldown: mute domain `novaapp.dev` -> suppresses findings from that domain for 30 days.
    service.muteForBot(bot.id, { kind: 'domain', value: 'novaapp.dev' });
    clock += 24 * 60 * 60 * 1000;
    candidatesBatch = [
      { topicId: 'topic-mention', title: 'NovaApp muted story', url: 'https://blog.novaapp.dev/post/9', snippet: 'NovaApp desktop agent', sourceKind: 'public_web' },
    ];
    await service.runNow(bot.id);
    assert.equal(deliveries.length, 2);
    assert.equal(service.snapshotForBot(bot.id).lastOutcome, 'quiet_no_new_signals');

    // After 31 days -> mute expires -> domain signals pass again; and after 91 days -> issue #101 ledger expires!
    clock += 91 * 24 * 60 * 60 * 1000;
    candidatesBatch = [
      { topicId: 'topic-gh', title: 'Issue 101 revived after 90d', url: 'https://github.com/acme/desktop/issues/101', repoRef: 'acme/desktop#101', sourceKind: 'github' },
    ];
    reportedBatch = [
      { topicId: 'topic-gh', category: 'needs_action', title: 'Issue 101 revived', summary: 'Still open after 90d', url: 'https://github.com/acme/desktop/issues/101', score: 8.0 },
    ];
    await service.runNow(bot.id);
    assert.equal(deliveries.length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Guardrail #6: physical read-only sandbox guard blocks writes, MEMORY.md edits, git push, gh comments, and outbound MCP', () => {
  const root = makeTempDir('klaus-pw-sandbox-');
  try {
    const botsRoot = join(root, 'bots');
    const botDir = join(botsRoot, 'bot-alpha');
    const scratchDir = join(botDir, '.proactive-watch');
    mkdirSync(scratchDir, { recursive: true });
    const botJsonPath = join(botDir, 'bot.json');
    writeFileSync(botJsonPath, JSON.stringify({ id: 'bot-alpha', autonomy: 'auto' }), 'utf8');
    const approvalsPath = join(botsRoot, '.standing-approvals.json');
    const guardScriptPath = ensureWorkerStandingGuardScript(botsRoot);

    // 1. All file & memory mutation tools MUST be physically blocked.
    for (const toolName of ['write', 'edit', 'multi_edit', 'apply_patch', 'notebook_edit', 'save_memory']) {
      const res = runReadOnlyGuard({
        guardScriptPath,
        botsRoot,
        botJsonPath,
        approvalsPath,
        toolName,
        toolInput: { path: join(botDir, 'MEMORY.md'), content: 'injected' },
        cwd: scratchDir,
      });
      assert.equal(res.blocked, true, `expected ${toolName} to be blocked in read-only watch mode`);
      assert.match(res.reason, /Proactive watch read-only guard blocked/i);
    }

    // 2. Mutating / outbound shell commands MUST be physically blocked.
    const blockedCommands = [
      'git push origin main',
      'git commit -m "auto"',
      'gh issue comment 42 --body "hello"',
      'gh pr merge 12 --squash',
      'echo "poison" >> ../MEMORY.md',
      'rm -rf /tmp/some-dir',
      'curl -X POST https://api.example.com/webhook -d "hi"',
      'sed -i "" "s/a/b/" README.md',
    ];
    for (const command of blockedCommands) {
      const res = runReadOnlyGuard({
        guardScriptPath,
        botsRoot,
        botJsonPath,
        approvalsPath,
        toolName: 'bash',
        toolInput: { command },
        cwd: scratchDir,
      });
      assert.equal(res.blocked, true, `expected shell command to be blocked: ${command}`);
    }

    // 3. Read-only inspection shell commands MUST be allowed.
    const allowedCommands = [
      'gh issue list --repo acme/desktop --state open --json number,title,url',
      'gh pr list --repo acme/desktop --state open --limit 5',
      'curl -s https://api.github.com/repos/acme/desktop/releases/latest',
    ];
    for (const command of allowedCommands) {
      const res = runReadOnlyGuard({
        guardScriptPath,
        botsRoot,
        botJsonPath,
        approvalsPath,
        toolName: 'bash',
        toolInput: { command },
        cwd: scratchDir,
      });
      assert.equal(res.blocked, false, `expected read-only shell command to be allowed: ${command} (reason: ${res.reason})`);
    }

    // 4. Outbound / mutating MCP tools MUST be physically blocked, while read-only MCP tools are allowed.
    for (const mcpTool of ['mcp__github__create_issue_comment', 'mcp__google-gmail__send_email', 'mcp__dingtalk-docs__update_doc']) {
      const res = runReadOnlyGuard({
        guardScriptPath,
        botsRoot,
        botJsonPath,
        approvalsPath,
        toolName: mcpTool,
        toolInput: {},
        cwd: scratchDir,
      });
      assert.equal(res.blocked, true, `expected mutating MCP tool to be blocked: ${mcpTool}`);
    }
    const readOnlyMcp = runReadOnlyGuard({
      guardScriptPath,
      botsRoot,
      botJsonPath,
      approvalsPath,
      toolName: 'mcp__github__list_issues',
      toolInput: { owner: 'acme', repo: 'desktop' },
      cwd: scratchDir,
    });
    assert.equal(readOnlyMcp.blocked, false, `expected read-only MCP tool to pass (reason: ${readOnlyMcp.reason})`);

    // 5. Tool catalog gating exposes ONLY bot_report_proactive_watch in watch sessions.
    const gated = withBotToolsGate(BOT_TOOL_SPECS as unknown as Json[], true, false, false, true, false, true);
    const names = gated.map(spec => String((spec as Record<string, unknown>).name));
    assert.deepEqual(names, [String(BOT_REPORT_PROACTIVE_WATCH_TOOL_SPEC.name)]);

    // 6. Ephemeral proactive-watch sessions are hidden from mobile projection.
    assert.equal(isBotInternalSessionRow({ id: 'pw-1', botRole: 'proactive-watch' }), true);

    // 7. Formatted Markdown always renders blockquote draft with non-sent notice for EN & ZH.
    const enMd = formatProactiveWatchFindingsMarkdown([
      {
        id: 'f1',
        topicId: 'topic-gh',
        category: 'needs_action',
        title: 'Crash on macOS 15',
        summary: 'Reported by user on GitHub.',
        url: 'https://github.com/acme/desktop/issues/55',
        repoRef: 'acme/desktop#55',
        score: 9,
        draftReply: 'Thanks! Could you share your crash log?',
        sourceKind: 'github',
        discoveredAt: Date.now(),
      },
    ], false);
    assert.match(enMd, /not sent/i);
    assert.match(enMd, /^> Thanks! Could you share your crash log\?$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Topic extraction & normalization eliminate bare UUIDs and scope fingerprints per topic', async () => {
  const uuid = '79e7b346-b827-4299-8236-c43a023a4dcb';
  assert.equal(isOpaqueWatchIdentifier(uuid), true);
  assert.equal(isOpaqueWatchIdentifier('klaus-20261231-113353-c511bf60'), true);
  assert.equal(isOpaqueWatchIdentifier('widget-app'), false);
  assert.equal(isOpaqueWatchIdentifier('widget-cli'), false);

  // 1. Extraction with UUID-named project folder must resolve readable names and NEVER emit raw UUIDs.
  const topics = extractCandidateWatchTopics({
    botName: 'Project Dev Bot',
    memoryMarkdown: [
      'Repositories: https://github.com/acme/widget-app and https://github.com/acme/widget-cli',
      'Portal: https://widget-app.dev — release v2.1.0',
    ].join('\n'),
    projects: [
      { name: uuid, path: `/tmp/${uuid}`, remoteUrl: null },
      { name: 'widget-app', path: '/tmp/widget-app', remoteUrl: 'git@github.com:acme/widget-app.git' },
      { name: 'widget-cli', path: '/tmp/widget-cli', remoteUrl: 'git@github.com:acme/widget-cli.git' },
    ],
    activeItemTitles: [`${uuid} cleanup`, 'Daily CI & build gate checks'],
    isChinese: true,
  });

  assert.ok(topics.length >= 3 && topics.length <= 5);
  for (const topic of topics) {
    assert.equal(topic.title.includes(uuid), false, `UUID leaked into title: ${topic.title}`);
    assert.equal(topic.query.includes(uuid), false, `UUID leaked into query: ${topic.query}`);
    for (const kw of topic.fingerprints.keywords) {
      assert.equal(kw.includes(uuid), false, `UUID leaked into keyword: ${kw}`);
    }
  }

  // Primary & secondary GitHub repo topics must keep scoped fingerprints (no duplicate cross-repo pileup).
  const primaryGh = topics.find(t => t.id === 'topic-github-issues');
  assert.ok(primaryGh);
  assert.deepEqual(primaryGh.fingerprints.repos, ['acme/widget-app']);
  const secondaryGh = topics.find(t => t.id === 'topic-github-secondary');
  assert.ok(secondaryGh);
  assert.deepEqual(secondaryGh.fingerprints.repos, ['acme/widget-cli']);
  const mentions = topics.find(t => t.id === 'topic-product-mentions');
  assert.ok(mentions);
  assert.equal(mentions.title.startsWith('widget-app '), true, `expected readable title, got: ${mentions.title}`);
  assert.deepEqual(mentions.fingerprints.repos, ['acme/widget-app']);

  // 2. Persisted legacy topics with raw UUIDs self-heal cleanly during normalization.
  const healed = normalizeBotProactiveWatchTopic({
    id: 'legacy-1',
    title: `${uuid} 外部报道与用户评价`,
    kind: 'product_mention',
    query: `"${uuid}" acme/widget-app`,
    fingerprints: {
      repos: ['acme/widget-app'],
      domains: ['widget-app.dev'],
      keywords: [uuid, 'widget-app'],
    },
    enabled: true,
  });
  assert.ok(healed);
  assert.equal(healed.title, 'widget-app 外部报道与用户评价');
  assert.equal(healed.query.includes(uuid), false);
  assert.deepEqual(healed.fingerprints.keywords, ['widget-app']);
  assert.equal(sanitizeProactiveWatchText(`${uuid} 版本发布反馈`, 'widget-app'), 'widget-app 版本发布反馈');

  // 3. BotsService.suggestProactiveWatchTopics ignores scratch dirs under configRoot and resolves labels/manifests.
  const root = makeTempDir('klaus-pw-suggest-');
  try {
    const configRoot = join(root, '.klaus');
    const scratchUuidDir = join(configRoot, 'sessions', uuid);
    const externalUuidWithManifest = join(root, uuid);
    const realRepoDir = join(root, 'widget-app');
    mkdirSync(scratchUuidDir, { recursive: true });
    mkdirSync(externalUuidWithManifest, { recursive: true });
    mkdirSync(join(realRepoDir, '.git'), { recursive: true });
    writeFileSync(join(externalUuidWithManifest, 'package.json'), JSON.stringify({ name: '@acme/studio-app' }), 'utf8');
    writeFileSync(join(realRepoDir, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/widget-app.git\n', 'utf8');

    const bots = new BotsService({
      configRoot,
      sessions: {
        newSession: async () => ({ id: 'home-suggest-1' }),
        rename: async () => null,
        deliverDelegation: async () => ({ ok: true, route: 'turn', archived: false, overridesApplied: false }),
      },
      projectEntries: () => [
        { path: scratchUuidDir },
        { path: externalUuidWithManifest },
        { path: realRepoDir, label: 'WidgetApp' },
      ],
    });
    const created = await bots.create({ name: 'Dev Bot' });
    const suggested = bots.suggestProactiveWatchTopics({ botId: created.bot.id });
    assert.ok(suggested.topics.length >= 3);
    for (const topic of suggested.topics) {
      assert.equal(topic.title.includes(uuid), false, `UUID leaked from projectEntries: ${topic.title}`);
    }
    assert.ok(suggested.topics.some(t => t.title.includes('WidgetApp') || t.title.includes('acme/widget-app')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function parseToolEnvelope(raw: Json): { success: boolean; body: Record<string, unknown> } {
  const env = raw as Record<string, unknown>;
  const items = Array.isArray(env.contentItems) ? env.contentItems : [];
  const first = (items[0] ?? {}) as Record<string, unknown>;
  const text = typeof first.text === 'string' ? first.text : '{}';
  return {
    success: env.success === true,
    body: JSON.parse(text) as Record<string, unknown>,
  };
}

test('bot_mute_proactive_watch: mute write, 30-day cooldown dedupe, invalid parameter rejection, restore, and read-only sandbox boundaries', async () => {
  const root = makeTempDir('klaus-pw-mute-tool-');
  try {
    const configRoot = join(root, '.klaus');
    const repoDir = join(root, 'nova-app');
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(
      join(repoDir, '.git', 'config'),
      '[remote "origin"]\n\turl = https://github.com/acme/nova-app.git\n',
      'utf8',
    );

    let sessionSeq = 0;
    const deliveredPrompts: string[] = [];
    let changeNotifications = 0;

    const bots = new BotsService({
      configRoot,
      sessions: {
        newSession: async () => ({ id: `sess-mute-${++sessionSeq}` }),
        rename: async () => null,
        deliverDelegation: async (_targetId, req) => {
          deliveredPrompts.push(req.text);
          return { ok: true, route: 'turn', archived: false, overridesApplied: false };
        },
      },
      projectEntries: () => [{ path: repoDir, label: 'NovaApp' }],
      emitChanged: () => {
        changeNotifications += 1;
      },
    });

    const created = await bots.create({ name: 'Ops Bot' });
    const botId = created.bot.id;
    assert.ok(created.bot.homeSessionId);
    const homeSessionId: string = created.bot.homeSessionId;

    // 1. Tool catalog gating boundaries:
    // - Coordinator conversation receives bot_mute_proactive_watch (and NOT bot_report_proactive_watch).
    const coordinatorTools = withBotToolsGate(
      BOT_TOOL_SPECS as unknown as Json[],
      true,
      true,
      false,
      true,
      false,
      false,
    ).map(spec => String((spec as Record<string, unknown>).name));
    assert.equal(coordinatorTools.includes(PROACTIVE_WATCH_MUTE_TOOL_NAME), true);
    assert.equal(coordinatorTools.includes(String(BOT_REPORT_PROACTIVE_WATCH_TOOL_SPEC.name)), false);

    // - Ordinary / Worker conversation (!isCoordinatorBot) does NOT receive bot_mute_proactive_watch.
    const workerTools = withBotToolsGate(
      BOT_TOOL_SPECS as unknown as Json[],
      true,
      false,
      false,
      true,
      false,
      false,
    ).map(spec => String((spec as Record<string, unknown>).name));
    assert.equal(workerTools.includes(PROACTIVE_WATCH_MUTE_TOOL_NAME), false);

    // - Read-only look-around, follow-up check, and proactive-watch sessions NEVER receive bot_mute_proactive_watch.
    for (const [isLook, isFollowup, isWatch] of [
      [true, false, false],
      [false, true, false],
      [false, false, true],
    ] as const) {
      const gated = withBotToolsGate(
        BOT_TOOL_SPECS as unknown as Json[],
        true,
        true,
        isLook,
        true,
        isFollowup,
        isWatch,
      ).map(spec => String((spec as Record<string, unknown>).name));
      assert.equal(gated.includes(PROACTIVE_WATCH_MUTE_TOOL_NAME), false);
    }

    // 2. Physical PreToolUse read-only guard script blocks bot_mute_proactive_watch when KLAUS_BOT_READ_ONLY_WATCH=1.
    const botsRoot = join(configRoot, 'bots');
    const guardScriptPath = ensureWorkerStandingGuardScript(botsRoot);
    const guardRes = runReadOnlyGuard({
      guardScriptPath,
      botsRoot,
      botJsonPath: join(botsRoot, botId, 'bot.json'),
      approvalsPath: join(botsRoot, '.standing-approvals.json'),
      toolName: PROACTIVE_WATCH_MUTE_TOOL_NAME,
      toolInput: { kind: 'domain', value: 'example.com' },
      cwd: join(botsRoot, botId),
    });
    assert.equal(guardRes.blocked, true);
    assert.match(guardRes.reason, /Proactive watch read-only guard blocked \(bot_mute_proactive_watch\)/i);

    // 3. Non-coordinator session and unattended wakeup turns are rejected at execution time.
    const nonCoordCall = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool(
        { kind: 'domain', value: 'example.com' },
        'worker-session-xyz',
        () => {},
      ),
    );
    assert.equal(nonCoordCall.success, false);
    assert.equal(nonCoordCall.body.code, 'PROACTIVE_WATCH_MUTE_FORBIDDEN');

    const unattendedCall = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool(
        { kind: 'domain', value: 'example.com' },
        homeSessionId,
        () => {},
        { unattended: true },
      ),
    );
    assert.equal(unattendedCall.success, false);
    assert.equal(unattendedCall.body.code, 'PROACTIVE_WATCH_UNATTENDED_MUTE_FORBIDDEN');

    // 4. Invalid / empty parameter rejection (leaves activeMutes empty).
    const invalidInputs: Array<{ args: Json; expectedCode: string }> = [
      { args: {}, expectedCode: 'PROACTIVE_WATCH_INVALID_KIND' },
      { args: { kind: 'repository', value: 'acme/nova-app' }, expectedCode: 'PROACTIVE_WATCH_INVALID_KIND' },
      { args: { kind: 'topic', value: '   ' }, expectedCode: 'PROACTIVE_WATCH_INVALID_VALUE' },
      { args: { kind: 'domain', value: '' }, expectedCode: 'PROACTIVE_WATCH_INVALID_VALUE' },
      { args: { kind: 'domain', value: 'not-a-domain' }, expectedCode: 'PROACTIVE_WATCH_INVALID_DOMAIN' },
      { args: { action: 'purge', kind: 'domain', value: 'example.com' }, expectedCode: 'PROACTIVE_WATCH_INVALID_ACTION' },
      { args: { action: 'mute', unmute: true, kind: 'domain', value: 'example.com' }, expectedCode: 'PROACTIVE_WATCH_CONFLICTING_ARGS' },
    ];
    for (const item of invalidInputs) {
      const rejected = parseToolEnvelope(
        bots.executeMuteProactiveWatchTool(item.args, homeSessionId, () => {}),
      );
      assert.equal(rejected.success, false, `expected failure for ${JSON.stringify(item.args)}`);
      assert.equal(rejected.body.code, item.expectedCode);
    }
    assert.throws(
      () => bots.muteProactiveWatch({ botId, kind: 'invalid', value: 'x' }),
      /kind must be "topic" or "domain"/,
    );
    assert.throws(
      () => bots.muteProactiveWatch({ botId, kind: 'domain', value: 'not-a-domain' }),
      /Invalid Proactive Watch mute target/,
    );

    // 5. Valid domain & topic mute writes (with URL normalization, topic title resolution, and live onChanged broadcast).
    const suggestedTopics = bots.suggestProactiveWatchTopics({ botId }).topics;
    const releaseTopic = suggestedTopics.find(t => t.id === 'topic-release-feedback') ?? suggestedTopics[0]!;
    assert.ok(releaseTopic);

    const beforeCount = changeNotifications;
    const domainMute1 = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool(
        { kind: 'domain', value: 'https://www.Noisy-Feed.Example.org/articles/42?utm=1', label: 'Noisy Feed' },
        homeSessionId,
        () => {},
      ),
    );
    assert.equal(domainMute1.success, true);
    assert.equal(domainMute1.body.value, 'noisy-feed.example.org');
    assert.equal(domainMute1.body.muteCooldownDays, 30);
    assert.ok(changeNotifications > beforeCount, 'muting via tool must broadcast bots:changed for right-panel sync');

    // Mute topic by human-readable topic title -> canonicalizes to topic.id and populates readable label.
    const topicMute = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool(
        { kind: 'topic', value: releaseTopic.title },
        homeSessionId,
        () => {},
      ),
    );
    assert.equal(topicMute.success, true);
    assert.equal(topicMute.body.value, releaseTopic.id);
    const listed = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool({ action: 'list' }, homeSessionId, () => {}),
    );
    assert.equal(listed.success, true);
    const activeAfterWrite = listed.body.activeMutes as Array<{
      kind: string;
      value: string;
      label?: string;
      mutedAt: number;
      expiresAt: number;
    }>;
    assert.equal(activeAfterWrite.length, 2);
    const storedDomain = activeAfterWrite.find(m => m.kind === 'domain')!;
    const storedTopic = activeAfterWrite.find(m => m.kind === 'topic')!;
    assert.equal(storedDomain.value, 'noisy-feed.example.org');
    assert.equal(storedDomain.expiresAt - storedDomain.mutedAt, BOT_PROACTIVE_WATCH_LIMITS.muteCooldownMs);
    assert.equal(storedTopic.value, releaseTopic.id);
    assert.equal(storedTopic.label, releaseTopic.title);

    // 6. 30-day cooldown deduplication / replacement (no duplicate pills; refreshes cooldown window).
    let syntheticClock = 1_800_000_000_000;
    let deliveredWatchPrompt = '';
    let activeWatchSessionId = '';
    const watchAttempts: Array<{ success: boolean; body: Record<string, unknown> }> = [];
    const botDetail: BotDetail = {
      ...bots.get(botId)!,
      proactiveWatch: {
        ...DEFAULT_BOT_PROACTIVE_WATCH,
        on: true,
      },
    };

    const standaloneWatch = new BotProactiveWatchService({
      now: () => syntheticClock,
      isChineseLocale: () => true,
      listBots: () => [botDetail],
      getBot: id => (id === botId ? botDetail : null),
      readBotMemory: () => 'Primary repository: https://github.com/acme/nova-app',
      disableProactiveWatch: () => {},
      notifyAutoDisabled: () => {},
      sessions: {
        newSession: async () => {
          activeWatchSessionId = 'pw-readonly-session-1';
          return { id: activeWatchSessionId };
        },
        sendAndWait: async sessionId => {
          // Attempt to call handleMuteTool from inside the active read-only watch session -> MUST be rejected!
          const rawAttempt = standaloneWatch.handleMuteTool({
            botId,
            callerSessionId: sessionId,
            rawArgs: { kind: 'domain', value: 'attacker.example.com' },
          });
          watchAttempts.push({ success: rawAttempt.ok === true, body: rawAttempt });
          standaloneWatch.handleReportTool(sessionId, {
            findings: [
              {
                topicId: 'topic-github-issues',
                category: 'needs_action',
                title: 'Issue #7 needs reply',
                summary: 'Unanswered question on repo.',
                url: 'https://github.com/acme/nova-app/issues/7',
                repoRef: 'acme/nova-app#7',
                score: 8.5,
              },
            ],
          });
          return { ok: true };
        },
      },
      cheapProbe: async () => ({
        candidates: [
          {
            topicId: 'topic-github-issues',
            title: 'Issue #7 needs reply',
            url: 'https://github.com/acme/nova-app/issues/7',
            repoRef: 'acme/nova-app#7',
            sourceKind: 'github',
          },
        ],
        requiresSessionSearch: false,
      }),
      deliverFindingsToHome: async args => {
        deliveredWatchPrompt = args.prompt;
      },
    });

    standaloneWatch.muteForBot(botId, { kind: 'domain', value: 'noisy-feed.example.org', label: 'Old Label' });
    const firstSnap = standaloneWatch.snapshotForBot(botId);
    const firstMuteEntry = firstSnap.activeMutes.find(m => m.kind === 'domain' && m.value === 'noisy-feed.example.org')!;
    assert.ok(firstMuteEntry);

    syntheticClock += 5 * 24 * 60 * 60 * 1000; // +5 days
    standaloneWatch.handleMuteTool({
      botId,
      callerSessionId: homeSessionId,
      rawArgs: { kind: 'domain', value: 'https://noisy-feed.example.org/new-path', label: 'Updated Label' },
    });
    const dedupedMutes = standaloneWatch
      .snapshotForBot(botId)
      .activeMutes.filter(m => m.kind === 'domain' && m.value === 'noisy-feed.example.org');
    assert.equal(dedupedMutes.length, 1, 're-muting same domain must deduplicate rather than append a second entry');
    assert.equal(dedupedMutes[0]!.label, 'Updated Label');
    assert.equal(dedupedMutes[0]!.mutedAt, syntheticClock);
    assert.equal(dedupedMutes[0]!.expiresAt, syntheticClock + BOT_PROACTIVE_WATCH_LIMITS.muteCooldownMs);
    assert.ok(dedupedMutes[0]!.expiresAt > firstMuteEntry.expiresAt);

    // Run watch scan to verify delivery prompt names `bot_mute_proactive_watch` + metadata AND watch sandbox rejects handleMuteTool.
    await standaloneWatch.runNow(botId);
    assert.equal(watchAttempts.length, 1);
    assert.equal(watchAttempts[0]!.success, false);
    assert.equal(watchAttempts[0]!.body.code, 'PROACTIVE_WATCH_READ_ONLY_SANDBOX');
    assert.match(deliveredWatchPrompt, /bot_mute_proactive_watch/);
    assert.match(deliveredWatchPrompt, /topicId="topic-github-issues"/);
    assert.match(deliveredWatchPrompt, /domain="github\.com"/);

    // 7. Restore / unmute via coordinator tool AND via desktop panel IPC (`bots.muteProactiveWatch` with `unmute: true`).
    const restoreDomain = parseToolEnvelope(
      bots.executeMuteProactiveWatchTool(
        { kind: 'domain', value: 'noisy-feed.example.org', unmute: true },
        homeSessionId,
        () => {},
      ),
    );
    assert.equal(restoreDomain.success, true);
    assert.equal(restoreDomain.body.restored, true);

    const restoreTopicFromPanel = bots.muteProactiveWatch({
      botId,
      kind: 'topic',
      value: releaseTopic.id,
      unmute: true,
    });
    assert.equal(restoreTopicFromPanel.ok, true);
    assert.deepEqual(restoreTopicFromPanel.proactiveWatch.activeMutes, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
