import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ResumeLedger } from '../main/sessions/resume-ledger';
import { ActiveTurnRecoveryStore, ACTIVE_TURN_MAX_AGE_MS, UPDATE_RESUME_TTL_MS } from '../main/sessions/active-turn-store';
import {
  StartupRecoveryCoordinator,
  historyHasUnsettledTail,
  inspectUnsettledTail,
  isExcludedSessionSummary,
  runStartupResumeRecovery,
} from '../main/sessions/resume-recovery';
import { withSettingsTransaction } from '../main/services/settings';
import { Harness } from './harness';

const h = new Harness();
const vectorsPath = join(__dirname, '../../contracts/vectors/session-recovery-vectors.json');
const ledgerVectors = JSON.parse(readFileSync(existsSync(vectorsPath) ? vectorsPath : join(__dirname, '../contracts/vectors/session-recovery-vectors.json'), 'utf8')).resumeLedger as {
  afterEmptyStartupNewRun: string[];
  duringRecovery: string[];
  afterSuccessfulRecovery: string[];
  afterFailedRecovery: string[];
};

const root = (): string => mkdtempSync(join(tmpdir(), 'klaus-resume-ledger-'));

h.test('the ledger records running sessions atomically and clears when nothing runs', async () => {
  const directory = root();
  try {
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    ledger.set(['b', 'a', 'a']);
    await ledger.flush();
    const stored = JSON.parse(readFileSync(join(directory, 'resume-ledger.json'), 'utf8'));
    assert.deepEqual(stored, { version: 1, sessionIds: ['a', 'b'] });
    ledger.set([]);
    await ledger.flush();
    assert.equal(existsSync(join(directory, 'resume-ledger.json')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test("a fresh instance reads the previous run's ledger and recovery consumes it", async () => {
  const directory = root();
  try {
    const writer = new ResumeLedger(join(directory, 'resume-ledger.json'));
    writer.set(['session-1']);
    await writer.flush();
    const reader = new ResumeLedger(join(directory, 'resume-ledger.json'));
    assert.deepEqual(await reader.load(), ['session-1']);
    const continued: string[] = [];
    const resumed = await runStartupResumeRecovery(reader, {
      history: async () => ({ messages: [{ type: 'assistant', turnId: 't1', text: 'partial' }], turnStatuses: { t1: 'interrupted' } }),
      continueTurn: async sessionId => { continued.push(sessionId); return { ok: true }; },
      isRecoverable: () => true,
      log: () => {},
    });
    assert.deepEqual(resumed, ['session-1']);
    assert.deepEqual(continued, ['session-1']);
    assert.deepEqual(await reader.load(), []);
    // A second pass on a consumed ledger is a no-op.
    assert.deepEqual(await runStartupResumeRecovery(reader, {
      history: async () => ({}), continueTurn: async () => ({ ok: true }), isRecoverable: () => true, log: () => {},
    }), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('an empty startup still records new running turns for the next launch', async () => {
  const directory = root();
  try {
    const path = join(directory, 'resume-ledger.json');
    const ledger = new ResumeLedger(path);
    await ledger.initialize();
    assert.deepEqual(await runStartupResumeRecovery(ledger, {
      history: async () => ({}), continueTurn: async () => ({}), isRecoverable: () => true, log: () => {},
    }), []);
    ledger.set(['new']);
    await ledger.flush();
    assert.deepEqual(await new ResumeLedger(path).load(), ledgerVectors.afterEmptyStartupNewRun);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('recovery keeps tracking new turns across consecutive restarts', async () => {
  const directory = root();
  try {
    const path = join(directory, 'resume-ledger.json');
    const first = new ResumeLedger(path);
    first.set(['old']);
    await first.flush();

    const second = new ResumeLedger(path);
    await second.initialize();
    second.set(['new']);
    await second.flush();
    assert.deepEqual(await second.load(), ledgerVectors.duringRecovery);
    const resumed = await runStartupResumeRecovery(second, {
      history: async () => ({ turnStartedAtMs: { t: 100 }, turnStatuses: { t: 'interrupted' } }),
      continueTurn: async () => ({ ok: true }),
      isRecoverable: () => true,
      log: () => {},
    });
    assert.deepEqual(resumed, ['old']);
    assert.deepEqual(await second.load(), ledgerVectors.afterSuccessfulRecovery);
    second.set(['later']);
    await second.flush();
    assert.deepEqual(await second.load(), ['later']);

    const third = new ResumeLedger(path);
    await third.initialize();
    assert.deepEqual(await runStartupResumeRecovery(third, {
      history: async () => ({ turnStartedAtMs: { t: 200 }, turnStatuses: { t: 'interrupted' } }),
      continueTurn: async () => ({ ok: true }),
      isRecoverable: () => true,
      log: () => {},
    }), ['later']);
    assert.deepEqual(await third.load(), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test("the unsettled-tail rule mirrors the renderer's Continue entry", () => {
  // Interrupted tail turn: recover.
  assert.equal(historyHasUnsettledTail({
    messages: [{ type: 'user', text: 'go' }, { type: 'assistant', turnId: 't1', text: 'partial' }],
    turnStatuses: { t1: 'interrupted' },
  }), true);
  // Failed tail turn: recover.
  assert.equal(historyHasUnsettledTail({
    messages: [{ type: 'assistant', turnId: 't2', text: 'x' }],
    turnStatuses: { t2: 'failed' },
  }), true);
  // Started but never finished (killed before first row): recover.
  assert.equal(historyHasUnsettledTail({
    messages: [{ type: 'assistant', turnId: 'older', text: 'done' }],
    turnStatuses: { older: 'completed' },
    turnStartedAtMs: { older: 100, newer: 200 },
    turnFinishedAtMs: { older: 150 },
  }), true);
  // Completed tail turn: never recover.
  assert.equal(historyHasUnsettledTail({
    messages: [{ type: 'assistant', turnId: 't3', text: 'done', isFinalReply: true }],
    turnStatuses: { t3: 'completed' },
    turnStartedAtMs: { t3: 100 },
    turnFinishedAtMs: { t3: 150 },
  }), false);
  // Empty or malformed history: never recover.
  assert.equal(historyHasUnsettledTail({}), false);
  assert.equal(historyHasUnsettledTail({ messages: [] }), false);
});

h.test('recovery skips private or internal ids and contains per-session failures', async () => {
  const directory = root();
  try {
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    ledger.set(['__boot', 'channel-cron-1', 'good', 'broken']);
    await ledger.flush();
    const reader = new ResumeLedger(join(directory, 'resume-ledger.json'));
    const continued: string[] = [];
    const logs: string[] = [];
    const resumed = await runStartupResumeRecovery(reader, {
      history: async sessionId => {
        if (sessionId === 'broken') throw new Error('engine unavailable');
        return { messages: [{ type: 'assistant', turnId: 't', text: 'x' }], turnStatuses: { t: 'interrupted' } };
      },
      continueTurn: async sessionId => { continued.push(sessionId); return { ok: true }; },
      isRecoverable: sessionId => !sessionId.startsWith('__') && !sessionId.startsWith('channel-'),
      log: (kind, message) => logs.push(`${kind}: ${message}`),
    });
    assert.deepEqual(resumed, ['good']);
    assert.deepEqual(continued, ['good']);
    assert.ok(logs.some(line => line.includes('broken')));
    assert.ok(logs.some(line => line.includes('skip')));
    assert.deepEqual(await reader.load(), ledgerVectors.afterFailedRecovery);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('a settled tail or unopenable thread is skipped without continuing', async () => {
  const directory = root();
  try {
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    ledger.set(['settled', 'deleted']);
    await ledger.flush();
    const reader = new ResumeLedger(join(directory, 'resume-ledger.json'));
    const continued: string[] = [];
    const resumed = await runStartupResumeRecovery(reader, {
      history: async sessionId => {
        if (sessionId === 'deleted') throw new Error('no rollout');
        return { messages: [{ type: 'assistant', turnId: 't', text: 'done' }], turnStatuses: { t: 'completed' } };
      },
      continueTurn: async sessionId => { continued.push(sessionId); return { ok: true }; },
      isRecoverable: () => true,
      log: () => {},
    });
    assert.deepEqual(resumed, []);
    assert.deepEqual(continued, []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('SQLite active-turn store recovers update snapshots within 15m and crash turns within 24h while pruning stale entries', async () => {
  const directory = root();
  try {
    let clock = 1_000_000;
    const firstLaunch = new ActiveTurnRecoveryStore(directory, { launchId: 'launch-1', now: () => clock });
    firstLaunch.syncRunningSessions(['live-a', 'live-b']);
    firstLaunch.saveForInstall(['live-a']);
    // Shutdown turn terminations while frozen must not erase the saved update snapshot.
    firstLaunch.syncRunningSessions([]);

    clock += 5 * 60_000;
    const secondLaunch = new ActiveTurnRecoveryStore(directory, { launchId: 'launch-2', now: () => clock });
    const recovered = secondLaunch.takeStartupCandidates();
    assert.deepEqual(recovered.updateIds, ['live-a']);
    assert.deepEqual(recovered.allIds, ['live-a']);
    assert.deepEqual(secondLaunch.takeStartupCandidates().allIds, [], 'consumed once per startup');

    // Simulate an aborted install: clearAfterAbort removes the update snapshot and unfreezes live tracking.
    secondLaunch.saveForInstall(['aborted-turn']);
    assert.equal(secondLaunch.clearAfterAbort(['still-running']), true);

    // Simulate an abrupt watchdog kill (TerminateProcess / _exit) with no saveForInstall call.
    clock += 1_000;
    const thirdLaunch = new ActiveTurnRecoveryStore(directory, { launchId: 'launch-3', now: () => clock });
    const afterWatchdog = thirdLaunch.takeStartupCandidates();
    assert.deepEqual(afterWatchdog.updateIds, []);
    assert.deepEqual(afterWatchdog.interruptedIds, ['still-running']);
    assert.deepEqual(afterWatchdog.allIds, ['still-running']);

    // Rows older than 24h and update snapshots older than 15m are discarded on startup.
    thirdLaunch.saveForInstall(['ancient-turn']);
    clock += ACTIVE_TURN_MAX_AGE_MS + UPDATE_RESUME_TTL_MS + 5_000;
    const fourthLaunch = new ActiveTurnRecoveryStore(directory, { launchId: 'launch-4', now: () => clock });
    assert.deepEqual(
      (() => {
        const res = fourthLaunch.takeStartupCandidates();
        return { updateIds: res.updateIds, interruptedIds: res.interruptedIds, allIds: res.allIds };
      })(),
      { updateIds: [], interruptedIds: [], allIds: [] },
    );
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('ResumeLedger discards stale ledger files older than maxAgeMs and seeds SQLite-recovered startup ids', async () => {
  const directory = root();
  try {
    const file = join(directory, 'resume-ledger.json');
    let clock = Date.now();
    const writer = new ResumeLedger(file, () => {}, { maxAgeMs: 60_000, now: () => clock });
    writer.set(['stale-session']);
    await writer.flush();

    clock += 120_000;
    const staleReader = new ResumeLedger(file, () => {}, { maxAgeMs: 60_000, now: () => clock });
    assert.deepEqual(await staleReader.initialize(), []);

    const freshReader = new ResumeLedger(file, () => {}, { maxAgeMs: 60_000, now: () => Date.now() });
    await freshReader.initialize();
    await freshReader.seedStartupIds(['sqlite-recovered']);
    assert.deepEqual(await freshReader.takeStartupIds(), ['sqlite-recovered']);
    // Until completeRecovery runs, seeded ids stay durable on disk across restarts.
    assert.deepEqual(await new ResumeLedger(file).load(), ['sqlite-recovered']);
    await freshReader.completeRecovery('sqlite-recovered');
    assert.deepEqual(await new ResumeLedger(file).load(), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('StartupRecoveryCoordinator scans update, quit, restart, and crash candidates without auto-resuming', async () => {
  const directory = root();
  try {
    let clock = 10_000_000_000;
    const launch1 = new ActiveTurnRecoveryStore(directory, { launchId: 'l1', now: () => clock });
    launch1.syncRunningSessions(['crash-s', 'remote-s', 'archived-s', 'completed-s', 'stopped-s']);
    launch1.markUserStopped('stopped-s');

    // Simulate an abrupt crash for crash-s while another launch saves quit and update snapshots.
    const launchQuit = new ActiveTurnRecoveryStore(directory, { launchId: 'l-quit', now: () => clock + 1_000 });
    launchQuit.saveForQuit(['quit-s'], 'quit');
    launchQuit.syncRunningSessions([]); // frozen: must not erase quit-s

    const launchRestart = new ActiveTurnRecoveryStore(directory, { launchId: 'l-restart', now: () => clock + 2_000 });
    launchRestart.saveForQuit(['restart-s'], 'restart');
    launchRestart.syncRunningSessions([]);

    const launchUpdate = new ActiveTurnRecoveryStore(directory, { launchId: 'l-update', now: () => clock + 3_000 });
    launchUpdate.saveForInstall(['update-s']);
    launchUpdate.syncRunningSessions([]);

    // Also plant an old (>24h) crash row that must be excluded.
    const launchOld = new ActiveTurnRecoveryStore(directory, { launchId: 'l-old', now: () => clock - ACTIVE_TURN_MAX_AGE_MS - 10_000 });
    launchOld.syncRunningSessions(['old-s']);

    clock += 60_000;
    const currentStore = new ActiveTurnRecoveryStore(directory, { launchId: 'l-next', now: () => clock });
    const candidates = currentStore.takeStartupCandidates();
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    await ledger.initialize();
    await ledger.seedStartupIds(candidates.allIds);

    const continued: string[] = [];
    const activated: string[] = [];
    const summaries: Record<string, Record<string, unknown>> = {
      'update-s': { id: 'update-s', title: 'Upgrade task', cwd: '/repo/klaus', hostId: 'local' },
      'restart-s': { id: 'restart-s', title: 'Restart task', cwd: '/repo/desktop', hostId: 'local' },
      'quit-s': { id: 'quit-s', title: 'Quit task', cwd: '/repo/engine', hostId: 'local' },
      'crash-s': { id: 'crash-s', title: 'Crash task', cwd: '/repo/app', hostId: 'local' },
      'remote-s': { id: 'remote-s', title: 'Remote task', hostId: 'remote-host-1', isRemote: true },
      'archived-s': { id: 'archived-s', title: 'Archived task', archived: true },
      'completed-s': { id: 'completed-s', title: 'Done task', hostId: 'local' },
      'stopped-s': { id: 'stopped-s', title: 'Stopped task', hostId: 'local' },
      'old-s': { id: 'old-s', title: 'Ancient task', hostId: 'local' },
    };
    const histories: Record<string, Record<string, unknown>> = {
      'update-s': { turnStartedAtMs: { 't-upd': clock - 60_000 }, turnStatuses: { 't-upd': 'interrupted' } },
      'restart-s': { turnStartedAtMs: { 't-rst': clock - 60_000 }, turnStatuses: { 't-rst': 'interrupted' } },
      'quit-s': { turnStartedAtMs: { 't-qt': clock - 60_000 } }, // unfinished tail
      'crash-s': { turnStartedAtMs: { 't-cr': clock - 60_000 }, turnStatuses: { 't-cr': 'failed' } },
      'completed-s': { turnStartedAtMs: { 't-done': clock - 60_000 }, turnStatuses: { 't-done': 'completed' } },
      'stopped-s': { turnStartedAtMs: { 't-stop': clock - 60_000 }, turnStatuses: { 't-stop': 'interrupted' } },
      'remote-s': { turnStartedAtMs: { 't-rm': clock - 60_000 }, turnStatuses: { 't-rm': 'interrupted' } },
      'archived-s': { turnStartedAtMs: { 't-ar': clock - 60_000 }, turnStatuses: { 't-ar': 'interrupted' } },
      'old-s': { turnStartedAtMs: { 't-old': clock - ACTIVE_TURN_MAX_AGE_MS - 10_000 }, turnStatuses: { 't-old': 'interrupted' } },
    };

    const resolvedEvents: Array<{ id: string; disposition: string }> = [];
    const coordinator = new StartupRecoveryCoordinator({
      activeTurnStore: currentStore,
      resumeLedger: ledger,
      readSummary: async id => (summaries[id] ?? null) as never,
      readHistory: async id => (histories[id] ?? {}) as never,
      activateHistory: async id => { activated.push(id); return (histories[id] ?? {}) as never; },
      continueTurn: async id => { continued.push(id); return { ok: true }; },
      isRecoverable: id => !id.startsWith('__'),
      isWorking: () => false,
      onPendingResolved: (id, disposition) => resolvedEvents.push({ id, disposition }),
      log: () => {},
      now: () => clock,
    });

    const items = await coordinator.scanStartup(candidates.records);
    assert.deepEqual(
      items.map(item => ({ id: item.sessionId, reason: item.reason, status: item.tailStatus, project: item.projectName })),
      [
        { id: 'update-s', reason: 'update', status: 'interrupted', project: 'klaus' },
        { id: 'restart-s', reason: 'restart', status: 'interrupted', project: 'desktop' },
        { id: 'quit-s', reason: 'quit', status: 'unfinished', project: 'engine' },
        { id: 'crash-s', reason: 'crash', status: 'failed', project: 'app' },
      ],
    );
    // Nothing runs until explicit confirmation.
    assert.deepEqual(continued, []);
    assert.deepEqual(activated, []);
    assert.equal(coordinator.hasPending('update-s'), true);

    // Confirm resume for update-s and quit-s; leave restart-s and crash-s paused.
    const result = await coordinator.resolve({ action: 'resume', resumeIds: ['update-s', 'quit-s'] });
    assert.deepEqual(result.resumedIds.sort(), ['quit-s', 'update-s']);
    assert.deepEqual(result.pausedIds.sort(), ['crash-s', 'restart-s']);
    assert.deepEqual(result.failed, []);
    assert.deepEqual(continued.sort(), ['quit-s', 'update-s']);
    assert.deepEqual(activated.sort(), ['quit-s', 'update-s']);
    assert.equal(coordinator.snapshot().visible, false);
    assert.deepEqual(
      resolvedEvents.map(event => `${event.id}:${event.disposition}`).sort(),
      ['crash-s:paused', 'quit-s:resumed', 'restart-s:paused', 'update-s:resumed'],
    );

    // Next restart with the exact same interrupted turns must NOT re-prompt.
    clock += 10_000;
    const nextStore = new ActiveTurnRecoveryStore(directory, { launchId: 'l-after', now: () => clock });
    const nextCoordinator = new StartupRecoveryCoordinator({
      activeTurnStore: nextStore,
      resumeLedger: ledger,
      readSummary: async id => (summaries[id] ?? null) as never,
      readHistory: async id => (histories[id] ?? {}) as never,
      activateHistory: async id => (histories[id] ?? {}) as never,
      continueTurn: async () => ({ ok: true }),
      isRecoverable: () => true,
      isWorking: () => false,
      log: () => {},
      now: () => clock,
    });
    assert.deepEqual(
      await nextCoordinator.scanStartup([
        { sessionId: 'update-s', reason: 'crash', interruptedAtMs: clock - 10_000 },
        { sessionId: 'crash-s', reason: 'crash', interruptedAtMs: clock - 10_000 },
      ]),
      [],
    );

    // A brand-new interrupted turn on a previously paused session IS eligible again.
    histories['crash-s'] = { turnStartedAtMs: { 't-cr-2': clock }, turnStatuses: { 't-cr-2': 'interrupted' } };
    const thirdStore = new ActiveTurnRecoveryStore(directory, { launchId: 'l-new-turn', now: () => clock + 5_000 });
    const thirdCoordinator = new StartupRecoveryCoordinator({
      activeTurnStore: thirdStore,
      resumeLedger: ledger,
      readSummary: async id => (summaries[id] ?? null) as never,
      readHistory: async id => (histories[id] ?? {}) as never,
      activateHistory: async id => (histories[id] ?? {}) as never,
      continueTurn: async () => ({ ok: true }),
      isRecoverable: () => true,
      isWorking: () => false,
      log: () => {},
      now: () => clock + 5_000,
    });
    const rePrompted = await thirdCoordinator.scanStartup([
      { sessionId: 'crash-s', reason: 'crash', interruptedAtMs: clock },
    ]);
    assert.equal(rePrompted.length, 1);
    assert.equal(rePrompted[0]?.tailTurnId, 't-cr-2');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('StartupRecoveryCoordinator preserves pending prompts across restart, deduplicates TURN_IN_PROGRESS, and retains failures', async () => {
  const directory = root();
  try {
    let clock = 20_000_000_000;
    const store1 = new ActiveTurnRecoveryStore(directory, { launchId: 'p1', now: () => clock });
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    await ledger.initialize();

    const makeCoordinator = (store: ActiveTurnRecoveryStore, continueTurn: (id: string) => Promise<Record<string, unknown>>) => new StartupRecoveryCoordinator({
      activeTurnStore: store,
      resumeLedger: ledger,
      readSummary: async id => ({ id, title: `Chat ${id}`, hostId: 'local' }),
      readHistory: async id => ({ turnStartedAtMs: { [`t-${id}`]: clock - 1_000 }, turnStatuses: { [`t-${id}`]: 'interrupted' } }),
      activateHistory: async id => ({ turnStartedAtMs: { [`t-${id}`]: clock - 1_000 }, turnStatuses: { [`t-${id}`]: 'interrupted' } }),
      continueTurn: async id => continueTurn(id) as never,
      isRecoverable: () => true,
      isWorking: () => false,
      log: () => {},
      now: () => clock,
    });

    // First launch discovers s-busy and s-fail, user closes app before clicking.
    const c1 = makeCoordinator(store1, async () => ({ ok: true }));
    const firstItems = await c1.scanStartup([
      { sessionId: 's-busy', reason: 'update', interruptedAtMs: clock - 1_000 },
      { sessionId: 's-fail', reason: 'quit', interruptedAtMs: clock - 2_000 },
    ]);
    assert.equal(firstItems.length, 2);

    // Second launch reloads pending records with original reasons intact.
    clock += 30_000;
    const store2 = new ActiveTurnRecoveryStore(directory, { launchId: 'p2', now: () => clock });
    const c2 = makeCoordinator(store2, async id => {
      if (id === 's-busy') throw Object.assign(new Error('already running'), { code: 'TURN_IN_PROGRESS' });
      return { ok: false, error: 'Engine unavailable' };
    });
    const reloaded = await c2.scanStartup([]);
    assert.deepEqual(reloaded.map(i => ({ id: i.sessionId, reason: i.reason })), [
      { id: 's-busy', reason: 'update' },
      { id: 's-fail', reason: 'quit' },
    ]);

    const resolveResult = await c2.resolve({ action: 'resume', resumeIds: ['s-busy', 's-fail'] });
    assert.deepEqual(resolveResult.resumedIds, ['s-busy']);
    assert.equal(resolveResult.failed.length, 1);
    assert.equal(resolveResult.failed[0]?.sessionId, 's-fail');
    assert.deepEqual(c2.snapshot().items.map(i => i.sessionId), ['s-fail']);
    assert.equal(c2.snapshot().items[0]?.error, 'Engine unavailable');

    // User then chooses Keep paused for the remaining failed item.
    const paused = await c2.resolve({ action: 'pause-all' });
    assert.deepEqual(paused.pausedIds, ['s-fail']);
    assert.equal(c2.snapshot().visible, false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

h.test('ActiveTurnRecoveryStore migrates legacy active_chat_turns schema and filters legacy ledger >24h', async () => {
  const directory = root();
  try {
    // Seed a legacy schema without the `reason` column.
    withSettingsTransaction(directory, db => {
      db.exec(`CREATE TABLE active_chat_turns (
        session_id TEXT NOT NULL,
        launch_id TEXT NOT NULL,
        observed_at_ms INTEGER NOT NULL,
        PRIMARY KEY (launch_id, session_id)
      )`);
      db.prepare('INSERT INTO active_chat_turns (session_id, launch_id, observed_at_ms) VALUES (?, ?, ?)')
        .run('legacy-s', 'old-launch', 1_000_000);
    });
    const store = new ActiveTurnRecoveryStore(directory, { launchId: 'new-launch', now: () => 1_060_000 });
    const recovered = store.takeStartupCandidates();
    assert.deepEqual(recovered.records, [{ sessionId: 'legacy-s', reason: 'crash', interruptedAtMs: 1_000_000 }]);

    // Verify user-stop guard re-arms after clearUserStopped.
    store.markUserStopped('toggle-s');
    store.syncRunningSessions(['toggle-s']);
    store.clearUserStopped('toggle-s');
    store.syncRunningSessions(['toggle-s']);
    const nextStore = new ActiveTurnRecoveryStore(directory, { launchId: 'after-rearm', now: () => 1_070_000 });
    assert.deepEqual(nextStore.takeStartupCandidates().interruptedIds, ['toggle-s']);

    // Verify summary exclusion rules cover remote/archived/side-task/automation rows.
    assert.equal(isExcludedSessionSummary({ id: 'a', hostId: 'local' }), false);
    assert.equal(isExcludedSessionSummary({ id: 'a', hostId: 'remote-1' }), true);
    assert.equal(isExcludedSessionSummary({ id: 'a', isRemote: true }), true);
    assert.equal(isExcludedSessionSummary({ id: 'a', role: 'side_task' }), true);
    assert.equal(isExcludedSessionSummary({ id: 'a', hostMetadata: { threadSource: 'automation' } }), true);
    assert.equal(inspectUnsettledTail({ turnStartedAtMs: { t1: 100 }, turnStatuses: { t1: 'completed' } }).unsettled, false);

    // Legacy ledger entries older than 24h are dropped by tail timestamp inspection.
    const ledger = new ResumeLedger(join(directory, 'resume-ledger.json'));
    await ledger.initialize();
    await ledger.seedStartupIds(['expired-legacy']);
    const coordinator = new StartupRecoveryCoordinator({
      activeTurnStore: nextStore,
      resumeLedger: ledger,
      readSummary: async id => ({ id, title: 'Old legacy', hostId: 'local' }),
      readHistory: async () => ({ turnStartedAtMs: { t0: 1_000 }, turnStatuses: { t0: 'interrupted' } }),
      activateHistory: async () => ({}),
      continueTurn: async () => ({ ok: true }),
      isRecoverable: () => true,
      isWorking: () => false,
      log: () => {},
      now: () => 1_000 + ACTIVE_TURN_MAX_AGE_MS + 60_000,
    });
    assert.deepEqual(await coordinator.scanStartup([]), []);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

void h.finish(join(__dirname, 'resume-recovery-result.json'), 'resume-recovery').then(code => { process.exitCode = code; });
