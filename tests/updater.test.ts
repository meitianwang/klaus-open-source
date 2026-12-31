import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelRegistry } from '../main/ipc/registry';
import { registerUpdaterHandlers, UPDATER_CHANNELS } from '../main/ipc/handlers/updater';
import { PendingUpdateInstallConfirmations } from '../main/updater/confirm-requests';
import {
  DEFAULT_CHECK_INTERVAL_MS,
  DOWNLOADED_CHECK_INTERVAL_MAX_MS,
  DOWNLOADED_CHECK_INTERVAL_MIN_MS,
  UpdateService,
  type PendingUpdate,
  type UpdateStatus,
} from '../main/updater/service';
import { parseReleaseEnvelope } from '../main/updater/policy';
import { serveVerifiedMacUpdate } from '../main/updater/platform';
import { Harness } from './harness';
import { transferTests } from './updater-transfer-tests';
import { updateFixture } from './updater-fixture';
import { DynamicTools } from '../main/sessions/dynamic-tools';

const h = new Harness();
async function cleanDirectory(directory: string): Promise<void> {
  const cacheRoot = join(directory, 'cache');
  const entries = await readdir(cacheRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const sub = join(cacheRoot, entry.name);
    await chmod(sub, 0o700).catch(() => {});
    const inner = await readdir(sub, { withFileTypes: true }).catch(() => []);
    for (const file of inner) {
      if (!file.isSymbolicLink()) await chmod(join(sub, file.name), 0o600).catch(() => {});
    }
  }
  await rm(directory, { recursive: true, force: true });
}
async function setup(options: { slow?: boolean; badBytes?: boolean; redirect?: boolean; installError?: string; timeout?: number; autoDownload?: () => boolean; prepare?: () => Promise<void> } = {}) {
  const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-service-'));
  const transitions: UpdateStatus[] = [], installs: PendingUpdate[] = [];
  let current = f.release(), withdrawn = false, checks = 0, downloaded = 0, response: ServerResponse | undefined;
  let currentInstallError = options.installError;
  const server = createServer((req, res) => {
    if (req.url === '/feed') { checks++; if (withdrawn) { res.writeHead(204).end(); return; } res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(f.envelope(current))); return; }
    if (req.url === '/update.zip') {
      downloaded++;
      if (options.redirect) { res.writeHead(302, { Location: 'https://example.invalid/untrusted.zip' }).end(); return; }
      if (options.slow) { response = res; res.writeHead(200); res.flushHeaders(); return; }
      res.end(options.badBytes ? Buffer.alloc(f.artifact.length) : f.artifact); return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('No fixture port');
  const origin = `http://127.0.0.1:${address.port}`;
  current.artifact.url = `${origin}/update.zip`;
  const policy = { ...f.policy, feedUrl: `${origin}/feed`, fixtureOrigin: origin };
  const service = new UpdateService({ currentVersion: policy.currentVersion, cacheRoot: join(directory, 'cache'), policy, downloadTimeoutMs: options.timeout ?? 5_000, autoDownload: options.autoDownload, emit: value => transitions.push(value), installer: { install: async update => { installs.push(update); await options.prepare?.(); if (currentInstallError) throw new Error(currentInstallError); }, dispose: async () => {} } });
  const wait = async (state: UpdateStatus['state']) => {
    const deadline = Date.now() + 5_000;
    while (service.snapshot().state !== state) { if (Date.now() > deadline) throw new Error(`Expected ${state}, got ${JSON.stringify(service.snapshot())}`); await new Promise(resolveWait => setTimeout(resolveWait, 5)); }
  };
  return { f, service, transitions, installs, directory, wait, policy, setInstallError: (next?: string) => { currentInstallError = next; }, get current() { return current; }, set current(value) { current = value; }, get checks() { return checks; }, get downloaded() { return downloaded; }, withdraw: () => { withdrawn = true; }, close: async () => { await service.dispose(); response?.destroy(); await new Promise<void>(resolveClose => { server.close(() => resolveClose()); server.closeAllConnections(); }); await cleanDirectory(directory); } };
}

void (async () => {
  await h.test('three existing IPC channels carry the full status and verified download pushes', async () => {
    const f = await setup();
    try {
      const registry = new ChannelRegistry(); registerUpdaterHandlers(registry, f.service);
      deepEqual(registry.channels(), [...UPDATER_CHANNELS].sort());
      const call = (channel: string, args: unknown[] = []) => registry.lookup(channel)!({ channel, role: 'main', senderId: 1, args: args as never });
      deepEqual(await call('updater:status'), {
        supported: true, state: 'idle', currentVersion: '1.0.0', availableVersion: null,
        error: null, errorKind: null, explicit: false, progress: null,
      });
      equal((await call('updater:check', [{ explicit: true }]) as { state: string }).state, 'downloading');
      await f.wait('downloaded');
      // The download announces its total before the first byte and its finished
      // transfer once; the terminal push clears the counters again.
      deepEqual(f.transitions.map(value => value.state), ['checking', 'downloading', 'downloading', 'downloaded']);
      equal(f.transitions[1]!.explicit, true);
      deepEqual(f.transitions[1]!.progress, { percent: 0, bytesPerSecond: 0, transferred: 0, total: f.f.artifact.length, installing: false });
      equal(f.transitions.at(-1)!.progress, null);
      equal(f.installs.length, 0);
      deepEqual(await call('updater:install'), { ok: true, started: true });
      equal(f.checks, 2); equal(f.installs.length, 1);
      equal((await f.service.install()).ok, false);
    } finally { await f.close(); }
  });
  await h.test('transfer progress is throttled, smoothed and spans the download share of the bar', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-progress-'));
    const pushes: UpdateStatus[] = [];
    // Many small chunks with a clock that advances per reading: the cadence, not
    // the chunk count, must decide how many events reach the renderer. The bytes
    // are really signed so the transfer completes through verification.
    const chunk = 1024, chunks = 64, total = chunk * chunks;
    const bytes = Buffer.alloc(total, 7);
    const base = f.release();
    const release = { ...base, artifact: { ...base.artifact, size: total, sha256: createHash('sha256').update(bytes).digest('hex'), sha512: createHash('sha512').update(bytes).digest('base64'), signature: f.signed(bytes) } };
    let clock = 1_000;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < chunks; index++) controller.enqueue(new Uint8Array(bytes.subarray(index * chunk, (index + 1) * chunk)));
        controller.close();
      },
    });
    const service = new UpdateService({
      currentVersion: '1.0.0', cacheRoot: join(directory, 'cache'), policy: f.policy,
      now: () => (clock += 40), progressIntervalMs: 200, emit: value => pushes.push(value),
      fetch: async (input) => {
        const url = String(input);
        if (url === f.policy.feedUrl) return new Response(JSON.stringify(f.envelope(release)), { status: 200 });
        return new Response(body, { status: 200, headers: { 'content-length': String(total) } });
      },
      installer: { install: async () => {}, dispose: async () => {} },
    });
    try {
      await service.check();
      const deadline = Date.now() + 5_000;
      while (service.snapshot().state !== 'downloaded') {
        if (Date.now() > deadline) throw new Error(`stalled: ${JSON.stringify(service.snapshot())}`);
        await new Promise(resolveWait => setTimeout(resolveWait, 1));
      }
      const progress = pushes.filter(value => value.state === 'downloading' && value.progress);
      ok(progress.length >= 3, `expected several throttled progress pushes, got ${progress.length}`);
      ok(progress.length < chunks, `a chunk-per-event flood must not reach the renderer, got ${progress.length} for ${chunks} chunks`);
      const last = progress.at(-1)!.progress!;
      equal(last.transferred, total); equal(last.total, total);
      equal(last.percent, 60, 'a finished download owns 0-60 of the bar, leaving the rest to installation');
      ok(progress.every(value => value.progress!.percent <= 60), 'no download push may claim the installation range');
      ok(progress.every((value, index) => index === 0 || value.progress!.transferred >= progress[index - 1]!.progress!.transferred), 'transferred never goes backwards');
      ok(last.bytesPerSecond > 0, 'a moving transfer reports a smoothed speed');
      // 1 KiB per 40 ms is 25 KiB/s; smoothing must stay in that neighbourhood
      // rather than reporting either zero or an unbounded instantaneous spike.
      ok(last.bytesPerSecond > 20_000 && last.bytesPerSecond < 32_000, `smoothed speed out of range: ${last.bytesPerSecond}`);
      equal(pushes.at(-1)!.progress, null, 'the terminal push clears the transfer counters');
    } finally { await service.dispose(); await rm(directory, { recursive: true, force: true }); }
  });
  await h.test('installation reports its own phases inside the upper share of the bar', async () => {
    const f = await setup({ prepare: async () => { await new Promise(resolveWait => setTimeout(resolveWait, 5)); } });
    try {
      const registry = new ChannelRegistry(); registerUpdaterHandlers(registry, f.service);
      await f.service.check(); await f.wait('downloaded');
      const before = f.transitions.length;
      const result = await f.service.install();
      equal(result.ok, true);
      const installing = f.transitions.slice(before).filter(value => value.state === 'installing');
      ok(installing.length >= 1, 'installation publishes at least its preparing phase');
      ok(installing.every(value => value.progress!.installing === true), 'installation pushes are marked as installing');
      ok(installing.every(value => value.progress!.percent > 60 && value.progress!.percent < 100), 'installation stays inside its own range and never claims completion');
      ok(installing.every(value => value.explicit === true), 'installation is always a person-initiated attempt');
    } finally { await f.close(); }
  });
  await h.test('failures keep the phase that produced them instead of reading as unsupported', async () => {
    const rejected = await setup({ badBytes: true });
    try {
      await rejected.service.check(); await rejected.wait('error');
      equal(rejected.service.snapshot().errorKind, 'download-failed');
      ok(/checksum/.test(rejected.service.snapshot().error ?? ''), 'the real diagnostic is preserved for logs');
    } finally { await rejected.close(); }
    const unreachable = await setup();
    try {
      unreachable.current = { ...unreachable.current, version: '0.0.1' };
      await unreachable.service.check(); await unreachable.wait('error');
      equal(unreachable.service.snapshot().errorKind, 'check-rejected', 'a feed that answered but failed its checks is a rejected offer');
    } finally { await unreachable.close(); }
    const failedInstall = await setup({ installError: 'fixture native installation failure' });
    try {
      await failedInstall.service.check(); await failedInstall.wait('downloaded');
      await failedInstall.service.install();
      equal(failedInstall.service.snapshot().errorKind, 'install-failed');
    } finally { await failedInstall.close(); }
    const unsupported = new UpdateService({ currentVersion: '1.0.0', cacheRoot: 'unused', unavailableReason: 'development build', emit: () => {}, installer: { install: async () => {}, dispose: async () => {} } });
    equal(unsupported.snapshot().errorKind, 'unsupported');
    await unsupported.dispose();
  });
  await h.test('only a person-initiated check is marked explicit', async () => {
    const f = await setup();
    try {
      await f.service.check(); await f.wait('downloaded');
      equal(f.transitions.every(value => value.explicit === false), true, 'the background cadence stays silent');
      f.withdraw();
      await f.service.check({ explicit: true });
      equal(f.service.snapshot().explicit, true);
      equal(f.service.snapshot().state, 'idle');
    } finally { await f.close(); }
  });
  await h.test('a control update receipt completes before installation drains its own dynamic caller', async () => {
    let dynamic!: DynamicTools, installed = false;
    const f = await setup({ prepare: async () => { await dynamic.close(); installed = true; } });
    const responses: unknown[] = [];
    dynamic = new DynamicTools({ request: async (_method, params) => { responses.push(params.response); }, knownSession: () => true, log: () => {} });
    dynamic.register({ name: 'control_install' }, (_args, _sessionId, signal) => f.service.requestInstall(signal));
    try {
      await f.service.check(); await f.wait('downloaded');
      dynamic.receive({ type: 'rawSessionEvent', params: { sessionId: 'owned-task', event: { dynamicToolCall: { callId: 'install', tool: 'control_install', arguments: {} } } } });
      const deadline = Date.now() + 5000;
      while (!installed) { if (Date.now() > deadline) throw new Error('Control update waited on its own caller'); await new Promise(resolveWait => setTimeout(resolveWait, 5)); }
      deepEqual(responses, [{ ok: true, accepted: true, phase: 'verification-pending' }]);
      equal(f.checks, 2); equal(f.installs.length, 1);
    } finally { await dynamic.close(); await f.close(); }
  });
  await h.test('a queued control update can be cancelled before verification or native installation starts', async () => {
    const f = await setup();
    try {
      await f.service.check(); await f.wait('downloaded');
      equal(f.service.requestInstall().accepted, true);
      deepEqual(f.service.requestInstall(), { ok: false, error: 'update_operation_in_progress' });
      await f.service.cancel(); await new Promise(resolveWait => setImmediate(resolveWait));
      equal(f.checks, 1); equal(f.installs.length, 0);
    } finally { await f.close(); }
  });
  await h.test('cancelling a model request before handoff prevents its queued update from starting', async () => {
    const f = await setup(), controller = new AbortController();
    try {
      await f.service.check(); await f.wait('downloaded');
      equal(f.service.requestInstall(controller.signal).accepted, true);
      controller.abort(); await new Promise(resolveWait => setImmediate(resolveWait));
      equal(f.checks, 1); equal(f.installs.length, 0);
      deepEqual(f.service.requestInstall(controller.signal), { ok: false, error: 'update_request_cancelled' });
      equal(f.service.snapshot().state, 'downloaded');
    } finally { await f.close(); }
  });
  await h.test('a failed accepted update publishes its actual later error while keeping a verified cache for retry', async () => {
    const f = await setup({ installError: 'fixture native installation failure' });
    try {
      await f.service.check(); await f.wait('downloaded'); equal(f.service.requestInstall().accepted, true);
      await f.wait('error'); equal(f.service.snapshot().error, 'fixture native installation failure');
      equal((await readdir(join(f.directory, 'cache'))).filter(name => name.startsWith('download-')).length, 1, 'runtime handoff error preserves the verified artifact');
      f.setInstallError(undefined);
      deepEqual(await f.service.install(), { ok: true, started: true });
      equal(f.downloaded, 1, 'retrying installation reuses the verified cache without downloading twice');
      equal(f.installs.length, 2);
    } finally { await f.close(); }
  });
  await h.test('concurrent timer and renderer checks share one whole download operation', async () => {
    const f = await setup({ slow: true });
    try {
      await Promise.all(Array.from({ length: 8 }, () => f.service.check()));
      while (!f.downloaded) await new Promise(resolveWait => setTimeout(resolveWait, 5));
      equal(f.checks, 1); equal(f.downloaded, 1);
      deepEqual(await f.service.install(), { ok: false, error: 'update_operation_in_progress' });
      await f.service.cancel(); equal(f.service.snapshot().state, 'error'); equal(f.installs.length, 0);
      deepEqual(await readdir(join(f.directory, 'cache')), []);
    } finally { await f.close(); }
  });
  await h.test('a later unchanged feed check verifies the cache without downloading the installer twice', async () => {
    const f = await setup();
    try {
      await f.service.check(); await f.wait('downloaded');
      equal((await f.service.check()).state, 'downloaded');
      equal(f.checks, 2); equal(f.downloaded, 1); equal(f.installs.length, 0);
    } finally { await f.close(); }
  });
  await h.test('a bad artifact never reaches downloaded or the platform installer', async () => {
    const f = await setup({ badBytes: true });
    try { await f.service.check(); await f.wait('error'); equal(f.service.snapshot().availableVersion, '1.1.0'); ok(/checksum/.test(f.service.snapshot().error ?? '')); ok(!f.transitions.some(value => value.state === 'downloaded')); equal((await f.service.install()).ok, false); equal(f.installs.length, 0); }
    finally { await f.close(); }
  });
  await h.test('redirect and stalled download fail closed and remove partial artifacts', async () => {
    for (const options of [{ redirect: true }, { slow: true, timeout: 35 }]) {
      const f = await setup(options);
      try { await f.service.check(); await f.wait('error'); equal(f.installs.length, 0); deepEqual(await readdir(join(f.directory, 'cache')), []); }
      finally { await f.close(); }
    }
  });
  await h.test('a withdrawn or changed release cannot install an already downloaded cache', async () => {
    for (const mutate of ['withdraw', 'change']) {
      const f = await setup();
      try {
        await f.service.check(); await f.wait('downloaded');
        if (mutate === 'withdraw') f.withdraw(); else f.current = { ...f.current, version: '1.2.0' };
        equal((await f.service.install()).ok, false); equal(f.installs.length, 0); equal(f.service.snapshot().state, 'error');
      } finally { await f.close(); }
    }
  });
  await h.test('tampering with a completed cache is detected again immediately before install', async () => {
    const f = await setup();
    try {
      await f.service.check(); await f.wait('downloaded');
      const folders = await readdir(join(f.directory, 'cache'));
      const file = join(f.directory, 'cache', folders[0]!, 'update.zip');
      await chmod(file, 0o600); await writeFile(file, Buffer.alloc(f.f.artifact.length));
      equal((await f.service.install()).ok, false); equal(f.installs.length, 0); ok(/checksum/.test(f.service.snapshot().error ?? ''));
    } finally { await f.close(); }
  });
  await h.test('platform rejection remains an error with the available version and clears an untrusted cache', async () => {
    const f = await setup({ installError: 'Invalid Authenticode signature' });
    try {
      await f.service.check(); await f.wait('downloaded');
      deepEqual(await f.service.install(), { ok: false, error: 'Invalid Authenticode signature' });
      equal(f.service.snapshot().state, 'error');
      equal(f.service.snapshot().availableVersion, '1.1.0');
      deepEqual(await readdir(join(f.directory, 'cache')), []);
    } finally { await f.close(); }
  });
  await h.test('fresh check retires a withdrawn banner and ordinary shutdown does not install', async () => {
    const f = await setup();
    try {
      await f.service.check(); await f.wait('downloaded'); f.withdraw(); await f.service.check();
      equal(f.service.snapshot().state, 'idle'); equal(f.service.snapshot().availableVersion, null);
      await f.service.dispose(); equal(f.installs.length, 0); deepEqual(await readdir(join(f.directory, 'cache')), []);
    } finally { await f.close(); }
  });
  await h.test('dispose aborts active work without allowing late downloaded notifications', async () => {
    const f = await setup({ slow: true });
    try { await f.service.check(); await f.service.dispose(); ok(!f.transitions.some(value => value.state === 'downloaded')); equal(f.installs.length, 0); }
    finally { await f.close(); }
  });
  await h.test('disabling automatic downloads announces available updates without transferring until requested', async () => {
    let autoDownload = false;
    const f = await setup({ autoDownload: () => autoDownload });
    try {
      const registry = new ChannelRegistry(); registerUpdaterHandlers(registry, f.service);
      const call = (channel: string, args: unknown[] = []) => registry.lookup(channel)!({ channel, role: 'main', senderId: 1, args: args as never });
      const checked = await call('updater:check', [{ explicit: true }]) as unknown as UpdateStatus;
      equal(checked.state, 'available');
      equal(checked.availableVersion, '1.1.0');
      equal(f.downloaded, 0, 'the artifact is not downloaded when automatic downloads are off');
      deepEqual(f.transitions.map(value => value.state), ['checking', 'available']);

      // Background rechecks keep the same available offer quiet without blinking checking.
      const beforeRecheck = f.transitions.length;
      const rechecked = await f.service.check();
      equal(rechecked.state, 'available');
      equal(f.downloaded, 0);
      equal(f.transitions.length, beforeRecheck);

      // Explicitly requesting download transfers and verifies the release.
      equal((await call('updater:check', [{ explicit: true, download: true }]) as unknown as UpdateStatus).state, 'downloading');
      await f.wait('downloaded');
      equal(f.downloaded, 1);

      // Keeping autoDownload off after the cache is ready preserves the verified cache.
      equal((await f.service.check()).state, 'downloaded');
      equal(f.downloaded, 1);

      // A withdrawn offer while autoDownload is off still retires to idle.
      f.withdraw();
      equal((await f.service.check()).state, 'idle');
      equal(f.service.snapshot().availableVersion, null);
    } finally { await f.close(); }
  });
  await h.test('checks prune leftover download-* directories with read-only artifacts while keeping non-download files', async () => {
    const f = await setup();
    try {
      const cacheRoot = join(f.directory, 'cache');
      const staleDir = join(cacheRoot, 'download-stale01');
      const staleReadOnlyZip = join(staleDir, 'update.zip');
      const unrelatedMarker = join(cacheRoot, 'keep-notes.txt');
      await rm(cacheRoot, { recursive: true, force: true });
      await writeFile(unrelatedMarker, 'keep').catch(async () => {
        const { mkdir } = await import('node:fs/promises');
        await mkdir(staleDir, { recursive: true, mode: 0o700 });
        await writeFile(staleReadOnlyZip, 'old-installer');
        await chmod(staleReadOnlyZip, 0o400);
        await writeFile(unrelatedMarker, 'keep');
      });
      await f.service.check();
      await f.wait('downloaded');
      const afterDownload = (await readdir(cacheRoot)).sort();
      equal(afterDownload.includes('download-stale01'), false, 'leftover read-only download folder from a previous run is removed');
      equal(afterDownload.includes('keep-notes.txt'), true, 'non-download entries in cacheRoot stay untouched');
      equal(afterDownload.filter(name => name.startsWith('download-')).length, 1, 'only the active verified download remains');

      // Also verify 204 No Content (post-upgrade startup check) prunes stale download-* directories.
      const staleAfterUpgrade = join(cacheRoot, 'download-stale02');
      const { mkdir } = await import('node:fs/promises');
      await mkdir(staleAfterUpgrade, { recursive: true, mode: 0o700 });
      await writeFile(join(staleAfterUpgrade, 'update.zip'), 'older-installer');
      await chmod(join(staleAfterUpgrade, 'update.zip'), 0o400);
      f.withdraw();
      equal((await f.service.check()).state, 'idle');
      deepEqual(await readdir(cacheRoot), ['keep-notes.txt']);
    } finally { await f.close(); }
  });
  await h.test('background feed outages preserve idle, available and downloaded states while manual checks report check-unavailable', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-offline-'));
    const transitions: UpdateStatus[] = [];
    let offlineMode: 'none' | 'throw' | '503' = 'throw';
    let autoDownload = true;
    let downloads = 0;
    const base = f.release();
    const service = new UpdateService({
      currentVersion: f.policy.currentVersion,
      cacheRoot: join(directory, 'cache'),
      policy: f.policy,
      autoDownload: () => autoDownload,
      emit: value => transitions.push(value),
      fetch: async input => {
        const url = String(input);
        if (url === f.policy.feedUrl) {
          if (offlineMode === 'throw') throw new TypeError('fetch failed');
          if (offlineMode === '503') return new Response('unavailable', { status: 503 });
          return new Response(JSON.stringify(f.envelope(base)), { status: 200 });
        }
        downloads++;
        return new Response(new Uint8Array(f.artifact), { status: 200 });
      },
      installer: { install: async () => {}, dispose: async () => {} },
    });
    try {
      // Waking from sleep offline on a background cadence must stay idle without blinking checking or error.
      const first = await service.check();
      equal(first.state, 'idle');
      equal(first.error, null);
      equal(first.errorKind, null);
      equal(transitions.length, 0);

      offlineMode = '503';
      const second = await service.check();
      equal(second.state, 'idle');
      equal(second.errorKind, null);
      equal(transitions.length, 0);

      // A manual check against the same unreachable feed surfaces check-unavailable.
      const manual = await service.check({ explicit: true });
      equal(manual.state, 'error');
      equal(manual.errorKind, 'check-unavailable');
      equal(manual.explicit, true);

      // Once online with autoDownload off, the offer becomes available and survives later offline polls.
      autoDownload = false;
      offlineMode = 'none';
      equal((await service.check()).state, 'available');
      offlineMode = 'throw';
      const offlineAvailable = await service.check();
      equal(offlineAvailable.state, 'available');
      equal(offlineAvailable.availableVersion, '1.1.0');
      equal(offlineAvailable.error, null);

      // Once downloaded, a background offline poll keeps the verified installer cache intact.
      autoDownload = true;
      offlineMode = 'none';
      await service.check();
      const deadline = Date.now() + 5_000;
      while (service.snapshot().state !== 'downloaded') {
        if (Date.now() > deadline) throw new Error(`Expected downloaded, got ${JSON.stringify(service.snapshot())}`);
        await new Promise(resolveWait => setTimeout(resolveWait, 5));
      }
      equal(downloads, 1);
      const cachedBefore = await readdir(join(directory, 'cache'));
      equal(cachedBefore.filter(name => name.startsWith('download-')).length, 1);

      offlineMode = 'throw';
      const transitionsBeforeOffline = transitions.length;
      const offlineDownloaded = await service.check();
      equal(offlineDownloaded.state, 'downloaded');
      equal(offlineDownloaded.availableVersion, '1.1.0');
      equal(offlineDownloaded.error, null);
      equal(transitions.length, transitionsBeforeOffline);
      deepEqual(await readdir(join(directory, 'cache')), cachedBefore);

      // Coming back online re-verifies the preserved cache instead of downloading again.
      offlineMode = 'none';
      equal((await service.check()).state, 'downloaded');
      equal(downloads, 1);
    } finally {
      await service.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await h.test('unsigned development instances expose status without networking or installation', async () => {
    let network = 0;
    const service = new UpdateService({ currentVersion: '1.0.0', cacheRoot: 'unused', emit: () => {}, fetch: async () => { network++; throw new Error('unexpected fetch'); }, installer: { install: async () => { throw new Error('unexpected install'); }, dispose: async () => {} } });
    service.start(); equal((await service.check()).supported, false); equal((await service.install()).ok, false); equal(network, 0); await service.dispose();
  });
  await h.test('Squirrel handoff serves only the authorized feed and exact verified ZIP, then closes', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-update-handoff-'));
    const file = join(directory, 'verified.zip'); await writeFile(file, f.artifact);
    const proof = parseReleaseEnvelope(f.envelope(f.release()), f.policy);
    const bridge = await serveVerifiedMacUpdate({ proof, file });
    try {
      const response = await fetch(bridge.url), data = await response.json() as { url: string };
      equal(response.status, 200); deepEqual(Buffer.from(await (await fetch(data.url)).arrayBuffer()), f.artifact);
      equal((await fetch(new URL('/feed', bridge.url))).status, 404);
      equal((await fetch(bridge.url, { headers: { Origin: 'klaus://app' } })).status, 403);
      equal((await fetch(bridge.url, { method: 'POST' })).status, 403);
      equal((await fetch(`${data.url}?other`)).status, 404);
    } finally { await bridge.close(); await rm(directory, { recursive: true, force: true }); }
    await rejects(fetch(bridge.url));
  });
  await h.test('background preparation runs before downloaded is published and clears when pending cache is retired', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-prepare-'));
    const events: string[] = [];
    const base = f.release();
    const service = new UpdateService({
      currentVersion: f.policy.currentVersion,
      cacheRoot: join(directory, 'cache'),
      policy: f.policy,
      emit: value => events.push(`status:${value.state}`),
      fetch: async input => {
        const url = String(input);
        if (url === f.policy.feedUrl) return new Response(JSON.stringify(f.envelope(base)), { status: 200 });
        return new Response(new Uint8Array(f.artifact), { status: 200 });
      },
      installer: {
        prepare: async () => { events.push('installer:prepare'); },
        clearPrepared: () => { events.push('installer:clearPrepared'); },
        install: async () => { events.push('installer:install'); },
        dispose: async () => {},
      },
    });
    try {
      await service.check();
      const deadline = Date.now() + 5_000;
      while (service.snapshot().state !== 'downloaded') {
        if (Date.now() > deadline) throw new Error(`Expected downloaded, got ${JSON.stringify(service.snapshot())}`);
        await new Promise(resolveWait => setTimeout(resolveWait, 5));
      }
      const prepareIdx = events.indexOf('installer:prepare');
      const downloadedIdx = events.indexOf('status:downloaded');
      ok(prepareIdx !== -1 && prepareIdx < downloadedIdx, `prepare must run before downloaded is announced: ${events.join(',')}`);
      await service.install();
      ok(events.includes('installer:install'));
    } finally {
      await service.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await h.test('declining pre-install confirmation leaves downloaded cache intact and emits no error', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-confirm-'));
    const transitions: UpdateStatus[] = [];
    let allowConfirm = false;
    let confirmCalls = 0;
    let installs = 0;
    const base = f.release();
    const service = new UpdateService({
      currentVersion: f.policy.currentVersion,
      cacheRoot: join(directory, 'cache'),
      policy: f.policy,
      confirmInstall: async () => { confirmCalls++; return allowConfirm; },
      emit: value => transitions.push(value),
      fetch: async input => {
        const url = String(input);
        if (url === f.policy.feedUrl) return new Response(JSON.stringify(f.envelope(base)), { status: 200 });
        return new Response(new Uint8Array(f.artifact), { status: 200 });
      },
      installer: { install: async () => { installs++; }, dispose: async () => {} },
    });
    try {
      await service.check();
      const deadline = Date.now() + 5_000;
      while (service.snapshot().state !== 'downloaded') {
        if (Date.now() > deadline) throw new Error('download timed out');
        await new Promise(resolveWait => setTimeout(resolveWait, 5));
      }
      const beforeCancel = transitions.length;
      deepEqual(await service.install(), { ok: false, cancelled: true });
      equal(confirmCalls, 1);
      equal(installs, 0);
      equal(service.snapshot().state, 'downloaded');
      equal(transitions.length, beforeCancel, 'cancelling confirmation emits no status churn or error');

      // Model-queued requestInstall also respects confirmation cancellation without publishing an error.
      equal(service.requestInstall().accepted, true);
      await new Promise(resolveWait => setTimeout(resolveWait, 20));
      equal(confirmCalls, 2);
      equal(service.snapshot().state, 'downloaded');

      // Once confirmed, the preserved download installs without re-downloading.
      allowConfirm = true;
      deepEqual(await service.install(), { ok: true, started: true });
      equal(installs, 1);
    } finally {
      await service.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await h.test('offline installation proceeds when the cached release is verified and unexpired, and rejects expired caches', async () => {
    for (const expired of [false, true]) {
      const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-offline-install-'));
      let offline = false;
      let installs = 0;
      let nowMs = Date.now();
      const base = f.release();
      const service = new UpdateService({
        currentVersion: f.policy.currentVersion,
        cacheRoot: join(directory, 'cache'),
        policy: f.policy,
        installCheckTimeoutMs: 100,
        now: () => nowMs,
        emit: () => {},
        fetch: async input => {
          const url = String(input);
          if (url === f.policy.feedUrl) {
            if (offline) throw new TypeError('fetch failed');
            return new Response(JSON.stringify(f.envelope(base)), { status: 200 });
          }
          return new Response(new Uint8Array(f.artifact), { status: 200 });
        },
        installer: { install: async () => { installs++; }, dispose: async () => {} },
      });
      try {
        await service.check();
        const deadline = Date.now() + 5_000;
        while (service.snapshot().state !== 'downloaded') {
          if (Date.now() > deadline) throw new Error('download timed out');
          await new Promise(resolveWait => setTimeout(resolveWait, 5));
        }
        offline = true;
        if (expired) nowMs = Date.parse(base.expiresAt) + 1_000;
        const outcome = await service.install();
        if (!expired) {
          deepEqual(outcome, { ok: true, started: true });
          equal(installs, 1);
        } else {
          equal(outcome.ok, false);
          ok(/expired/i.test(outcome.error ?? ''));
          equal(installs, 0);
        }
      } finally {
        await service.dispose();
        await cleanDirectory(directory);
      }
    }
  });
  await h.test('verified downloads survive normal shutdown and are adopted across online, offline, and post-upgrade restarts without re-downloading', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-persist-'));
    const cacheRoot = join(directory, 'cache');
    const base = f.release();
    let offline = false;
    let downloads = 0;
    let prepares = 0;
    let installs = 0;
    const makeService = (currentVersion = f.policy.currentVersion) => new UpdateService({
      currentVersion,
      cacheRoot,
      policy: { ...f.policy, currentVersion },
      installCheckTimeoutMs: 100,
      emit: () => {},
      fetch: async input => {
        const url = String(input);
        if (url === f.policy.feedUrl) {
          if (offline) throw new TypeError('fetch failed');
          return new Response(JSON.stringify(f.envelope(base)), { status: 200 });
        }
        downloads++;
        return new Response(new Uint8Array(f.artifact), { status: 200 });
      },
      installer: {
        prepare: async () => { prepares++; },
        install: async () => { installs++; },
        dispose: async () => {},
      },
    });
    try {
      // Session 1: downloads once, then exits normally without installing.
      const first = makeService();
      await first.check();
      const deadline = Date.now() + 5_000;
      while (first.snapshot().state !== 'downloaded') {
        if (Date.now() > deadline) throw new Error('download timed out');
        await new Promise(resolveWait => setTimeout(resolveWait, 5));
      }
      equal(downloads, 1);
      equal(prepares, 1);
      await first.dispose();
      const preserved = (await readdir(cacheRoot)).filter(name => name.startsWith('download-'));
      equal(preserved.length, 1, 'ordinary shutdown preserves the completed verified cache on disk');

      // Session 2 (online): adopts and prepares the disk cache with zero artifact downloads.
      // Even a manual offline check afterwards keeps the verified cache intact.
      const second = makeService();
      const onlineRecovered = await second.check();
      equal(onlineRecovered.state, 'downloaded');
      equal(onlineRecovered.availableVersion, '1.1.0');
      equal(downloads, 1, 'online startup reuses the verified disk cache instead of downloading again');
      equal(prepares, 2);

      offline = true;
      const manualOffline = await second.check({ explicit: true });
      equal(manualOffline.state, 'error');
      equal(manualOffline.errorKind, 'check-unavailable');
      await second.dispose();
      equal((await readdir(cacheRoot)).filter(name => name.startsWith('download-')).length, 1, 'manual check-unavailable does not delete the verified disk cache');

      // Session 3 (offline cold start): adopts signed envelope.json + update.zip offline and installs.
      const third = makeService();
      const offlineRecovered = await third.check();
      equal(offlineRecovered.state, 'downloaded');
      equal(offlineRecovered.availableVersion, '1.1.0');
      equal(downloads, 1);
      equal(prepares, 3);
      deepEqual(await third.install(), { ok: true, started: true });
      equal(installs, 1);
      await third.dispose();

      // Session 4 (offline after upgrading to 1.1.0): prunes the already-installed 1.1.0 cache automatically.
      const upgraded = makeService('1.1.0');
      const afterUpgrade = await upgraded.check();
      equal(afterUpgrade.state, 'idle');
      deepEqual(await readdir(cacheRoot), []);
      await upgraded.dispose();
    } finally {
      await cleanDirectory(directory);
    }
  });
  await h.test('in-app pre-install confirmation channel settles parked confirmations once and respects abort/clear', async () => {
    const f = await setup();
    try {
      const settledIds: string[] = [];
      const confirmations = new PendingUpdateInstallConfirmations(id => { settledIds.push(id); });
      const registry = new ChannelRegistry();
      registerUpdaterHandlers(registry, f.service, confirmations);
      const call = (channel: string, args: unknown[] = []) => registry.lookup(channel)!({ channel, role: 'main', senderId: 1, args: args as never });

      const first = confirmations.request({ version: '1.1.0', activeSessionCount: 1 });
      equal(confirmations.size(), 1);
      deepEqual(await call('updater:answer-install-confirm', [{ requestId: first.requestId, confirmed: true }]), { ok: true, settled: true });
      equal(await first.confirmed, true);
      equal(confirmations.size(), 0);
      deepEqual(await call('updater:answer-install-confirm', [{ requestId: first.requestId, confirmed: false }]), { ok: true, settled: false });

      const second = confirmations.request({ version: '1.1.0', activeSessionCount: 2 });
      deepEqual(await call('updater:answer-install-confirm', [{ requestId: second.requestId, confirmed: false }]), { ok: true, settled: true });
      equal(await second.confirmed, false);

      const controller = new AbortController();
      const aborted = confirmations.request({ version: '1.1.0', activeSessionCount: 1 }, controller.signal);
      controller.abort();
      equal(await aborted.confirmed, false);

      const cleared = confirmations.request({ version: '1.1.0', activeSessionCount: 3 });
      confirmations.clear();
      equal(await cleared.confirmed, false);
      equal(confirmations.size(), 0);
      deepEqual(settledIds, [first.requestId, second.requestId, aborted.requestId, cleared.requestId]);
    } finally {
      await f.close();
    }
  });
  await h.test('signed dual-region feeds route checks by active region, reset cached availability on region switch, and verify transitional cross-application envelopes', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-dual-feed-'));
    const domesticUrl = 'https://updates.example.invalid/releases/unified/electron/domestic.json';
    const internationalUrl = 'https://updates.example.invalid/releases/unified/electron/international.json';
    const requestedFeeds: string[] = [];
    const domesticRelease = { ...f.release(), version: '1.1.0' };
    const internationalRelease = { ...f.release(), version: '1.2.0', application: 'ai.klaus.desktop' };
    const policy = {
      ...f.policy,
      application: 'ai.klaus.desktop.international',
      acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
      feedUrl: domesticUrl,
      feeds: {
        domestic: domesticUrl,
        international: internationalUrl,
      },
    };
    const service = new UpdateService({
      currentVersion: '1.0.0',
      cacheRoot: join(directory, 'cache'),
      policy,
      initialRegion: 'domestic',
      autoDownload: () => false,
      emit: () => {},
      fetch: async input => {
        const url = String(input);
        requestedFeeds.push(url);
        if (url === domesticUrl) return new Response(JSON.stringify(f.envelope(domesticRelease)), { status: 200 });
        if (url === internationalUrl) return new Response(JSON.stringify(f.envelope(internationalRelease)), { status: 200 });
        throw new Error(`Unexpected URL: ${url}`);
      },
      installer: { install: async () => {}, dispose: async () => {} },
    });
    try {
      equal(service.currentFeedUrl(), domesticUrl);
      const first = await service.check();
      equal(first.state, 'available');
      equal(first.availableVersion, '1.1.0');

      // Switching active region updates the active feed endpoint and resets the cached offer.
      service.setRegion('international');
      equal(service.currentFeedUrl(), internationalUrl);
      equal(service.snapshot().state, 'idle');
      equal(service.snapshot().availableVersion, null);

      const second = await service.check();
      equal(second.state, 'available');
      equal(second.availableVersion, '1.2.0');
      deepEqual(requestedFeeds, [domesticUrl, internationalUrl]);
    } finally {
      await service.dispose();
      await cleanDirectory(directory);
    }
  });
  await h.test('downloaded state persists downloadedAt, throttles background polling to 4–6h, and gates quit-time auto-install with cooldown', async () => {
    const f = updateFixture(), directory = await mkdtemp(join(tmpdir(), 'klaus-updater-quit-throttle-'));
    const cacheRoot = join(directory, 'cache');
    let clock = Date.parse('2026-12-31T00:00:00Z');
    let quitInstalls = 0;
    let feedHits = 0;
    const artifactUrl = 'https://updates.example.invalid/Klaus-1.1.0-arm64.zip';
    const release = {
      ...f.release(),
      version: '1.1.0',
      expiresAt: '2027-01-20T00:00:00Z',
      artifact: { ...f.release().artifact, url: artifactUrl },
    };
    const envelope = f.envelope(release);
    const makeService = (onQuitInstall: () => Promise<void> = async () => { quitInstalls++; }) => new UpdateService({
      currentVersion: '1.0.0',
      cacheRoot,
      policy: { ...f.policy, feedUrl: 'https://updates.example.invalid/feed.json' },
      autoDownload: () => true,
      now: () => clock,
      random: () => 0.5,
      firstCheckDelayMs: 60_000,
      emit: () => {},
      fetch: async input => {
        const url = String(input);
        if (url === 'https://updates.example.invalid/feed.json') {
          feedHits++;
          return new Response(JSON.stringify(envelope), { status: 200 });
        }
        if (url === artifactUrl) {
          return new Response(new Uint8Array(f.artifact), { status: 200 });
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
      installer: {
        install: async () => {},
        installOnQuit: async () => { await onQuitInstall(); },
        dispose: async () => {},
      },
    });

    const first = makeService();
    try {
      first.start();
      await first.check({ explicit: true });
      await new Promise(resolveWait => setTimeout(resolveWait, 40));
      const snap = first.snapshot();
      equal(snap.state, 'downloaded');
      equal(snap.downloadedAt, clock);
      equal(snap.installOnQuit, true);

      // Once downloaded, scheduled cadence shifts from 15m into the 4–6h window.
      // Clear first-timer semantics by checking next delay directly.
      const firstAfterStart = new UpdateService({
        currentVersion: '1.0.0',
        cacheRoot,
        policy: { ...f.policy, feedUrl: 'https://updates.example.invalid/feed.json' },
        autoDownload: () => false,
        now: () => clock,
        random: () => 0.5,
        firstCheckDelayMs: 5,
        emit: () => {},
        fetch: async input => {
          const url = String(input);
          if (url === 'https://updates.example.invalid/feed.json') {
            return new Response(JSON.stringify(envelope), { status: 200 });
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
        installer: { install: async () => {}, installOnQuit: async () => {}, dispose: async () => {} },
      });
      try {
        firstAfterStart.start();
        await new Promise(resolveWait => setTimeout(resolveWait, 60));
        // Adopted disk cache preserves original downloadedAt timestamp and schedules 4–6h cadence.
        equal(firstAfterStart.snapshot().state, 'downloaded');
        equal(firstAfterStart.snapshot().downloadedAt, clock);
        const delay = firstAfterStart.getScheduledCheckDelayMs();
        ok(delay !== null && delay >= DOWNLOADED_CHECK_INTERVAL_MIN_MS && delay <= DOWNLOADED_CHECK_INTERVAL_MAX_MS, `expected 4-6h delay, got ${delay}`);
        // Switching out of downloaded (e.g. via no-update 204) returns to 15m cadence.
      } finally {
        await firstAfterStart.dispose();
      }

      // Quit-time auto-install verifies locally without hitting the feed again.
      const hitsBeforeQuit = feedHits;
      await first.pauseForQuitInstall();
      equal(first.hasPendingUpdateForQuit(), true);
      const outcome = await first.installOnQuit();
      equal(outcome.ok, true);
      equal(outcome.started, true);
      equal(quitInstalls, 1);
      equal(feedHits, hitsBeforeQuit, 'quit-time auto-install must not block on network feed checks');
      // Second call in the same process is guarded against loops.
      const duplicate = await first.installOnQuit();
      equal(duplicate.ok, false);
    } finally {
      await first.dispose();
    }

    // A subsequent process adopting the same digest inside the 24h cooldown skips quit-install to avoid popup storms.
    clock += 10 * 60_000;
    const second = makeService();
    try {
      await second.check();
      await new Promise(resolveWait => setTimeout(resolveWait, 40));
      equal(second.snapshot().state, 'downloaded');
      const skipped = await second.installOnQuit();
      equal(skipped.ok, false);
      equal(skipped.error, 'quit_install_cooldown');
      equal(quitInstalls, 1);
    } finally {
      await second.dispose();
    }

    // Also verify idle cadence stays at 15 minutes when no update is downloaded.
    const idleService = new UpdateService({
      currentVersion: '1.0.0',
      cacheRoot: join(directory, 'cache-idle'),
      policy: { ...f.policy, feedUrl: 'https://updates.example.invalid/feed.json' },
      now: () => clock,
      firstCheckDelayMs: 5,
      emit: () => {},
      fetch: async () => new Response(null, { status: 204 }),
      installer: { install: async () => {}, dispose: async () => {} },
    });
    try {
      idleService.start();
      await new Promise(resolveWait => setTimeout(resolveWait, 50));
      equal(idleService.snapshot().state, 'idle');
      equal(idleService.getScheduledCheckDelayMs(), DEFAULT_CHECK_INTERVAL_MS);
    } finally {
      await idleService.dispose();
      await cleanDirectory(directory);
    }
  });
  await transferTests(h);
  process.exitCode = await h.finish(join(__dirname, 'updater.result.json'), 'updater');
})();
