import { deepEqual, equal, ok } from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UpdateService } from '../main/updater/service';
import { artifactId } from '../main/updater/transfer';
import { updateFixture } from './updater-fixture';
import { type Harness, waitFor } from './harness';

export async function transferTests(h: Harness): Promise<void> {
  await h.test('shutdown preserves only written bytes and the next process verifies the exact reconstructed archive', async () => {
    const f = updateFixture(), release = f.release();
    const cacheRoot = await mkdtemp(join(tmpdir(), 'resume-'));
    const ranges: Array<string | undefined> = [];
    const cut = 23;
    let sent = 0, held: ServerResponse | undefined;
    const server = createServer((req, res) => {
      if (req.url === '/feed') { res.end(JSON.stringify(f.envelope(release))); return; }
      ranges.push(req.headers.range);
      if (ranges.length === 1) {
        held = res;
        res.writeHead(200, { 'Content-Length': f.artifact.length });
        res.write(f.artifact.subarray(0, cut));
        sent += cut;
      } else {
        const total = f.artifact.length;
        res.writeHead(206, { 'Content-Range': `bytes ${cut}-${total - 1}/${total}`, 'Content-Length': total - cut });
        res.end(f.artifact.subarray(cut));
        sent += total - cut;
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    ok(address && typeof address !== 'string');
    const origin = `http://127.0.0.1:${address.port}`;
    release.artifact.url = origin + '/app.zip';
    let prepared = 0;
    const make = () => new UpdateService({
      currentVersion: '1.0.0', cacheRoot, policy: { ...f.policy, fixtureOrigin: origin, feedUrl: origin + '/feed' },
      emit: () => {}, installer: {
        prepare: async update => { deepEqual(await readFile(update.file), f.artifact); prepared++; },
        install: async () => {}, dispose: async () => {},
      },
    });
    let service = make();
    try {
      await service.check({ download: true });
      await waitFor(() => service.snapshot().progress?.transferred === cut, 2000, 'written prefix');
      await service.dispose();
      equal(prepared, 0);
      service = make();
      service.start();
      await Promise.all([service.check(), service.check({ explicit: true, download: true })]);
      await waitFor(() => service.snapshot().state === 'downloaded', 2000, 'verified archive');
      deepEqual(ranges, [undefined, `bytes=${cut}-`]);
      equal(sent, f.artifact.length);
      equal(prepared, 1);
      release.artifact.url = origin + '/renewed.zip';
      equal((await service.check({ explicit: true, download: true })).state, 'downloaded');
      equal(ranges.length, 2, 'a renewed envelope revalidates the same completed bytes locally');
      console.log({ cut, sent, ranges, restartWithoutResume: cut + sent });
    } finally {
      await service.dispose();
      held?.destroy();
      server.closeAllConnections();
      server.close();
      await rm(cacheRoot, { recursive: true, force: true });
    }
  });

  await h.test('signed artifact identity, truncation, range validation and bounded fallback on both installer formats', async () => {
    const f = updateFixture();
    for (const scenario of ['ignored', '416', 'wrong start', 'wrong total', 'wrong end', 'wrong length', 'truncated', 'corrupt', 'replacement', 'repeat 416', 'redirect', 'encoded', 'windows']) {
      const cacheRoot = await mkdtemp(join(tmpdir(), 'range-'));
      const release = f.release(), policy = { ...f.policy };
      const windows = scenario === 'windows';
      if (windows) {
        policy.platform = release.platform = 'win32';
        policy.arch = release.arch = 'x64';
        release.artifact.kind = 'nsis';
      }
      release.artifact.url = 'https://dl.klaus-ai.cn/releases/test.' + (windows ? 'exe' : 'zip');
      const cut = 11, total = f.artifact.length;
      const part = join(cacheRoot, `partial-${artifactId(release)}`);
      await writeFile(part, scenario === 'corrupt' ? Buffer.alloc(cut) : f.artifact.subarray(0, cut));
      if (scenario === 'replacement') release.version = '1.2.0';
      const requests: Array<string | null> = [];
      let prepared = false;
      const service = new UpdateService({
        cacheRoot, currentVersion: '1.0.0', policy, emit: () => {},
        installer: { prepare: async () => { prepared = true; }, install: async () => {}, dispose: async () => {} },
        fetch: async (url, init) => {
          if (url === policy.feedUrl) return Response.json(f.envelope(release));
          equal(url, release.artifact.url);
          equal(init?.redirect, 'manual');
          const request = new Headers(init?.headers);
          equal(request.get('accept-encoding'), 'identity');
          const range = request.get('range');
          requests.push(range);
          if (scenario === 'repeat 416') return new Response(null, { status: 416 });
          if (!range || scenario === 'ignored') return new Response(new Uint8Array(f.artifact));
          if (scenario === '416') return new Response(null, { status: 416 });
          if (scenario === 'redirect') return Response.redirect('https://example.invalid/other.zip', 302);
          const start = scenario === 'wrong start' ? 0 : cut;
          const end = scenario === 'wrong end' ? total : total - 1;
          const size = scenario === 'wrong total' ? total + 1 : total;
          const headers = new Headers({ 'Content-Range': `bytes ${start}-${end}/${size}` });
          if (scenario === 'wrong length') headers.set('Content-Length', '2');
          if (scenario === 'encoded') headers.set('Content-Encoding', 'gzip');
          const bytes = f.artifact.subarray(cut, scenario === 'truncated' ? cut + 3 : total);
          return new Response(new Uint8Array(bytes), { status: 206, headers });
        },
      });
      try {
        await service.check({ download: true });
        await waitFor(() => service.snapshot().state !== 'downloading', 2000, scenario);
        const rejected = ['corrupt', 'truncated', 'repeat 416', 'redirect', 'encoded'].includes(scenario);
        equal(service.snapshot().state, rejected ? 'error' : 'downloaded', scenario);
        equal(prepared, !rejected, scenario);
        const fallback = scenario.startsWith('wrong') || scenario.includes('416');
        deepEqual(requests, scenario === 'replacement' ? [null] : [`bytes=${cut}-`, ...(fallback ? [null] : [])], scenario);
        if (scenario === 'truncated') deepEqual(await readFile(part), f.artifact.subarray(0, cut + 3));
        if (!rejected || scenario === 'corrupt') ok(!(await readdir(cacheRoot)).includes(`partial-${artifactId(release)}`));
        await service.cancel();
        ok(!(await readdir(cacheRoot)).some(name => name.startsWith('partial-')));
      } finally { await service.dispose(); await rm(cacheRoot, { recursive: true, force: true }); }
    }
  });

  await h.test('disabling automatic downloads discards a partial and leaves a manual offer', async () => {
    const f = updateFixture(), release = f.release();
    const cacheRoot = await mkdtemp(join(tmpdir(), 'disable-'));
    let enabled = true;
    const service = new UpdateService({
      cacheRoot, currentVersion: '1.0.0', policy: f.policy, autoDownload: () => enabled,
      emit: () => {}, installer: { install: async () => {}, dispose: async () => {} },
      fetch: async (url, init) => {
        if (url === f.policy.feedUrl) return Response.json(f.envelope(release));
        if (!enabled) return new Response(new Uint8Array(f.artifact));
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(f.artifact.subarray(0, 7));
          init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason));
        } }));
      },
    });
    try {
      service.start();
      equal((await service.check()).state, 'available');
      await service.check({ automaticNow: true });
      await waitFor(() => service.snapshot().progress?.transferred === 7, 2000, 'automatic progress');
      enabled = false;
      await service.disableAutomaticDownload();
      equal(service.snapshot().state, 'available');
      deepEqual(await readdir(cacheRoot), []);
      await service.check({ explicit: true, download: true });
      await waitFor(() => service.snapshot().state === 'downloaded', 2000, 'explicit transfer');
    } finally { await service.dispose(); await rm(cacheRoot, { recursive: true, force: true }); }
  });

  await h.test('a server that repeatedly truncates full responses cannot cause unlimited background redownloads', async () => {
    const f = updateFixture(), release = f.release();
    release.critical = true;
    const cacheRoot = await mkdtemp(join(tmpdir(), 'truncation-'));
    let now = Date.now(), complete = false;
    const ranges: Array<string | null> = [];
    const service = new UpdateService({
      cacheRoot, currentVersion: '1.0.0', policy: f.policy, now: () => now, emit: () => {},
      installer: { install: async () => {}, dispose: async () => {} },
      fetch: async (url, init) => {
        if (url === f.policy.feedUrl) return Response.json(f.envelope(release));
        ranges.push(new Headers(init?.headers).get('range'));
        return new Response(new Uint8Array(complete ? f.artifact : f.artifact.subarray(0, 11)));
      },
    });
    try {
      service.start();
      for (let i = 0; i < 8; i++) {
        await service.check();
        await waitFor(() => service.snapshot().state !== 'downloading', 2000, 'truncated response');
        now += 3_600_000;
      }
      deepEqual(ranges, [null, 'bytes=11-', 'bytes=11-', 'bytes=11-']);
      complete = true;
      await service.check({ download: true });
      await waitFor(() => service.snapshot().state === 'downloaded', 2000, 'manual recovery');
      equal(ranges.length, 5);
    } finally { await service.dispose(); await rm(cacheRoot, { recursive: true, force: true }); }
  });

  await h.test('background polls coalesce releases across restarts, honor manual intent and cap repeated bad transfers', async () => {
    const f = updateFixture(), release = f.release();
    const cacheRoot = await mkdtemp(join(tmpdir(), 'schedule-'));
    const requested: string[] = [];
    let now = Date.now(), offline = false, damaged = false, enabled = true;
    const make = (random: number) => {
      const service = new UpdateService({
        cacheRoot, currentVersion: '1.0.0', policy: f.policy, now: () => now, random: () => random,
        autoDownload: () => enabled, emit: () => {}, installer: { install: async () => {}, dispose: async () => {} },
        fetch: async url => {
          if (offline) throw new Error('offline');
          if (url === f.policy.feedUrl) return Response.json(f.envelope(release));
          requested.push(release.version);
          return new Response(new Uint8Array(damaged ? Buffer.alloc(f.artifact.length) : f.artifact));
        },
      });
      service.start();
      return service;
    };
    let service = make(0.5);
    const settle = () => waitFor(() => service.snapshot().state !== 'downloading', 2000, 'settled transfer');
    try {
      equal((await service.check()).state, 'available');
      for (let hour = 1; hour <= 8; hour++) {
        now += 3_600_000;
        release.version = `1.${hour + 1}.0`;
        equal((await service.check()).state, 'available');
      }
      await service.dispose();
      service = make(0.99);
      now += 3_600_000;
      offline = true;
      await service.check();
      deepEqual(requested, []);
      offline = false;
      await service.check(); await settle();
      deepEqual(requested, ['1.9.0']);
      release.version = '1.10.0';
      release.critical = true;
      enabled = false;
      equal((await service.check()).state, 'available');
      damaged = true;
      await Promise.all([service.check(), service.check({ download: true, explicit: true })]); await settle();
      enabled = true;
      for (let i = 0; i < 8; i++) { now += 3_600_000; await service.check(); await settle(); }
      equal(requested.length, 4);
      damaged = false;
      await service.check({ explicit: true }); await settle();
      equal(service.snapshot().state, 'downloaded');
      equal(requested.length, 5);
    } finally { await service.dispose(); await rm(cacheRoot, { recursive: true, force: true }); }
  });
}
