import { deepEqual, equal, ok, rejects } from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess, SpawnOptions, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { App, AutoUpdater } from 'electron';
import { PlatformUpdateInstaller, type FileIdentitySnapshot } from '../main/updater/platform';
import { parseReleaseEnvelope } from '../main/updater/policy';
import {
  armProcessExitWatchdog,
  runOrderedUpdateDrain,
  stopWindowsGitFsMonitors,
  UpdateQuitState,
  waitForCronBeforeUpdate,
  withShutdownDeadline,
} from '../main/updater/quit-state';
import { Harness } from './harness';
import { updateFixture } from './updater-fixture';

const h = new Harness();
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** OS signature and installer boundaries are simulated; the private HTTP handoff is real. */
async function fixture(platform: 'darwin' | 'win32', faults: { signature?: boolean; preparation?: boolean; launch?: boolean; quit?: boolean; staging?: boolean } = {}) {
  const signed = updateFixture(), release = signed.release();
  release.platform = platform;
  if (platform === 'win32') { release.artifact.kind = 'nsis'; release.artifact.url = release.artifact.url.replace(/\.zip$/, '.exe'); }
  const proof = parseReleaseEnvelope(signed.envelope(release), { ...signed.policy, platform });
  const directory = await mkdtemp(join(tmpdir(), 'klaus-updater-handoff-'));
  const file = join(directory, platform === 'darwin' ? 'update.zip' : 'update.exe');
  await writeFile(file, signed.artifact);
  const order: string[] = [], failures: Array<{ message: string; staged: boolean }> = [];
  const entered = deferred(), allowClose = deferred();
  let feed = '', argumentsUsed: readonly string[] = [], spawnOptions: SpawnOptions | undefined;
  const executable = platform === 'darwin' ? join(directory, 'Klaus.app/Contents/MacOS/Klaus') : join(directory, 'Klaus Update Target/Klaus.exe');
  const native = Object.assign(new EventEmitter(), {
    setFeedURL: (options: { url: string }) => { feed = options.url; order.push('feed'); },
    checkForUpdates: () => { order.push('stage'); queueMicrotask(() => native.emit(faults.staging ? 'error' : 'update-downloaded', faults.staging ? new Error('staging refused') : undefined)); },
    quitAndInstall: () => { order.push('quit-and-install'); if (faults.quit) throw new Error('native handoff refused'); },
  }) as unknown as AutoUpdater;
  const app = Object.assign(new EventEmitter(), { quit: () => { order.push('quit'); } }) as unknown as Pick<App, 'quit' | 'once'>;
  const installer = new PlatformUpdateInstaller({
    identity: { platform, executable, teamId: '5TMKAXN7M6', publisher: 'CN=Fixture' }, app, autoUpdater: native, timeoutMs: 5_000,
    log: message => order.push(`log:${message}`),
    prepareToQuit: async () => { order.push('prepare'); entered.resolve(); await allowClose.promise; if (faults.preparation) throw new Error('delivery did not drain'); order.push('drained'); },
    installationFailedAfterPrepare: (error, staged) => failures.push({ message: String(error), staged }),
  }, {
    verifySignature: async path => { order.push(path === file ? 'verify-artifact' : 'verify-installed'); if (faults.signature) throw new Error('signature refused'); },
    spawnInstaller: ((_file: string, args: readonly string[], options: SpawnOptions) => {
      order.push('spawn'); argumentsUsed = args; spawnOptions = options;
      const child = Object.assign(new EventEmitter(), { unref: () => { order.push('unref'); } }) as unknown as ChildProcess;
      queueMicrotask(() => child.emit(faults.launch ? 'error' : 'spawn', faults.launch ? new Error('installer refused') : undefined));
      return child;
    }) as typeof spawn,
  });
  return { installer, update: { proof, file }, order, failures, entered, allowClose, executable, get feed() { return feed; }, get argumentsUsed() { return argumentsUsed; }, get spawnOptions() { return spawnOptions; }, close: async () => { allowClose.resolve(); await installer.dispose(); (app as unknown as EventEmitter).emit('quit'); await rm(directory, { recursive: true, force: true }); } };
}

void (async () => {
  await h.test('Mac stages a verified update but keeps the renderer alive until its owner has drained', async () => {
    const f = await fixture('darwin');
    try {
      const install = f.installer.install(f.update, new AbortController().signal);
      await f.entered.promise;
      deepEqual(f.order, ['verify-installed', 'feed', 'stage', 'prepare']);
      equal((await fetch(f.feed)).status, 200);
      f.allowClose.resolve(); await install; await turn();
      deepEqual(f.order, ['verify-installed', 'feed', 'stage', 'prepare', 'drained', 'quit-and-install']);
      deepEqual(f.failures, []); await rejects(fetch(f.feed));
    } finally { await f.close(); }
  });
  await h.test('Windows verifies both signatures before draining and only then launches into the current install directory', async () => {
    const f = await fixture('win32');
    try {
      const install = f.installer.install(f.update, new AbortController().signal);
      await f.entered.promise;
      deepEqual(f.order, ['verify-installed', 'verify-artifact', 'prepare']);
      f.allowClose.resolve(); await install; await turn();
      deepEqual(f.order, ['verify-installed', 'verify-artifact', 'prepare', 'drained', 'spawn', 'unref', 'quit']);
      deepEqual(f.argumentsUsed, ['--updated', '--force-run', `/D=${dirname(f.executable)}`]);
      ok(dirname(f.executable).includes(' '), 'the actual installation target contains spaces');
      deepEqual(f.spawnOptions, { detached: true, stdio: 'ignore', windowsHide: false, windowsVerbatimArguments: true });
      deepEqual(f.failures, []);
    } finally { await f.close(); }
  });
  for (const platform of ['darwin', 'win32'] as const) {
    await h.test(`${platform} reports incomplete preparation without handing off or claiming a staged Mac update was cancelled`, async () => {
      const f = await fixture(platform, { preparation: true });
      try {
        f.allowClose.resolve(); await rejects(f.installer.install(f.update, new AbortController().signal), /delivery did not drain/);
        equal(f.failures.length, 1); equal(f.failures[0]!.staged, platform === 'darwin');
        ok(!f.order.some(step => ['spawn', 'quit', 'quit-and-install'].includes(step)));
      } finally { await f.close(); }
    });
    await h.test(`${platform} cancellation while draining never starts the installer`, async () => {
      const f = await fixture(platform), signal = new AbortController();
      try {
        const install = f.installer.install(f.update, signal.signal);
        await f.entered.promise; signal.abort(new Error('owner closed')); f.allowClose.resolve();
        await rejects(install, /owner closed/); equal(f.failures.length, 1);
        equal(f.failures[0]!.staged, platform === 'darwin');
        ok(!f.order.some(step => ['spawn', 'quit', 'quit-and-install'].includes(step)));
      } finally { await f.close(); }
    });
  }
  await h.test('a signature rejection keeps normal application work running and never prepares shutdown', async () => {
    const f = await fixture('darwin', { signature: true });
    try { await rejects(f.installer.install(f.update, new AbortController().signal), /signature refused/); deepEqual(f.order, ['verify-installed', 'log:Update installation failed: signature refused']); deepEqual(f.failures, []); }
    finally { await f.close(); }
  });
  await h.test('a native staging failure closes the loopback feed without draining the application', async () => {
    const f = await fixture('darwin', { staging: true });
    try {
      await rejects(f.installer.install(f.update, new AbortController().signal), /staging refused/);
      ok(!f.order.includes('prepare')); deepEqual(f.failures, []); await rejects(fetch(f.feed));
    } finally { await f.close(); }
  });
  await h.test('a native quit failure after successful preparation is reported instead of becoming an uncaught exception', async () => {
    const f = await fixture('darwin', { quit: true });
    try {
      f.allowClose.resolve(); await f.installer.install(f.update, new AbortController().signal); await turn();
      equal(f.failures.length, 1); equal(f.failures[0]!.staged, true); ok(f.failures[0]!.message.includes('native handoff refused'));
    } finally { await f.close(); }
  });
  await h.test('Windows launch failure after preparation reports an unstaged installation failure', async () => {
    const f = await fixture('win32', { launch: true });
    try {
      f.allowClose.resolve(); await rejects(f.installer.install(f.update, new AbortController().signal), /installer refused/);
      equal(f.failures.length, 1); equal(f.failures[0]!.staged, false); ok(!f.order.includes('quit'));
    } finally { await f.close(); }
  });
  for (const platform of ['darwin', 'win32'] as const) {
    await h.test(`${platform} background prepare stages once so install hands off immediately without re-staging`, async () => {
      const f = await fixture(platform);
      try {
        await f.installer.prepare(f.update, new AbortController().signal);
        if (platform === 'darwin') {
          deepEqual(f.order, ['verify-installed', 'feed', 'stage']);
          await rejects(fetch(f.feed), 'the loopback feed closes as soon as background staging completes');
        } else {
          deepEqual(f.order, ['verify-installed', 'verify-artifact']);
        }
        f.order.length = 0;
        f.allowClose.resolve();
        await f.installer.install(f.update, new AbortController().signal);
        await turn();
        if (platform === 'darwin') {
          deepEqual(f.order, ['prepare', 'drained', 'quit-and-install']);
        } else {
          deepEqual(f.order, ['prepare', 'drained', 'spawn', 'unref', 'quit']);
        }
      } finally { await f.close(); }
    });
  }
  await h.test('modifying a pre-staged artifact on disk invalidates prepared state and forces full re-verification', async () => {
    const f = await fixture('win32');
    try {
      await f.installer.prepare(f.update, new AbortController().signal);
      f.order.length = 0;
      await writeFile(f.update.file, Buffer.concat([Buffer.from('changed'), Buffer.alloc(16)]));
      f.allowClose.resolve();
      await f.installer.install(f.update, new AbortController().signal);
      await turn();
      deepEqual(f.order, ['verify-installed', 'verify-artifact', 'prepare', 'drained', 'spawn', 'unref', 'quit']);
    } finally { await f.close(); }
  });
  await h.test('Mac detects an already-replaced bundle executable on disk and relaunches directly after signature check', async () => {
    const signed = updateFixture(), release = signed.release();
    const proof = parseReleaseEnvelope(signed.envelope(release), signed.policy);
    const directory = await mkdtemp(join(tmpdir(), 'klaus-updater-replaced-'));
    const file = join(directory, 'update.zip');
    await writeFile(file, signed.artifact);
    const executable = join(directory, 'Klaus.app/Contents/MacOS/Klaus');
    let currentIno = 101;
    const order: string[] = [];
    let relaunchedExec = '';
    const native = Object.assign(new EventEmitter(), {
      setFeedURL: () => { order.push('feed'); },
      checkForUpdates: () => { order.push('stage'); },
      quitAndInstall: () => { order.push('quit-and-install'); },
    }) as unknown as AutoUpdater;
    const app = Object.assign(new EventEmitter(), {
      relaunch: (opts?: { execPath?: string }) => { relaunchedExec = opts?.execPath ?? ''; order.push('relaunch'); },
      quit: () => { order.push('quit'); },
    }) as unknown as Pick<App, 'quit' | 'once' | 'relaunch'>;
    const statFile = (target: string): FileIdentitySnapshot | null => {
      if (target === executable) return { dev: 1, ino: currentIno, size: 1024, mtimeMs: 100 };
      return { dev: 1, ino: 202, size: signed.artifact.length, mtimeMs: 100 };
    };
    const installer = new PlatformUpdateInstaller({
      identity: { platform: 'darwin', executable, teamId: '5TMKAXN7M6' },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => { order.push('prepare'); },
      installationFailedAfterPrepare: () => { order.push('failed'); },
    }, {
      verifySignature: async () => { order.push('verify-replaced-bundle'); },
      spawnInstaller: (() => { throw new Error('unexpected spawn'); }) as unknown as typeof spawn,
      statFile,
    });
    try {
      currentIno = 999; // Simulate /Applications/Klaus.app replaced on disk while running.
      await installer.install({ proof, file }, new AbortController().signal);
      await turn();
      deepEqual(order, ['verify-replaced-bundle', 'prepare', 'relaunch', 'quit']);
      equal(relaunchedExec, executable);
    } finally {
      await installer.dispose();
      (app as unknown as EventEmitter).emit('quit');
      await rm(directory, { recursive: true, force: true });
    }
  });
  await h.test('quit state lease, bounded shutdown deadline, exit watchdog and Windows git fsmonitor cleanup stay fail-open', async () => {
    let clock = 1_000;
    const quitState = new UpdateQuitState(() => clock);
    equal(quitState.shouldAllowWithoutPrompt(), false);
    quitState.allowQuitTemporarily({ leaseMs: 5_000 });
    equal(quitState.shouldAllowWithoutPrompt(), true);
    equal(quitState.shouldSkipDrainBeforeQuit(), true);
    clock += 5_001;
    equal(quitState.shouldAllowWithoutPrompt(), false);
    equal(quitState.shouldSkipDrainBeforeQuit(), false);

    const timedOut = await withShutdownDeadline(() => new Promise<void>(() => {}), 25);
    deepEqual(timedOut, { completed: false });
    const caughtErrors: string[] = [];
    const recovered = await withShutdownDeadline(async () => { throw new Error('subsystem boom'); }, 200, err => caughtErrors.push(String(err)));
    equal(recovered.completed, true);
    equal(caughtErrors.length, 1);

    let nativeDelay = 0;
    const armed = armProcessExitWatchdog(10_000, {
      nativeArm: delayMs => { nativeDelay = delayMs; return true; },
      fallbackExit: () => {},
    });
    equal(armed.nativeArmed, true);
    equal(nativeDelay, 10_000);

    const gitCalls: Array<{ cwd: string; args: readonly string[] }> = [];
    const statusCount = new Map<string, number>();
    const fsmonitor = await stopWindowsGitFsMonitors(['C:\\repo\\main'], {
      platform: 'win32',
      runGit: async (cwd, args) => {
        gitCalls.push({ cwd, args });
        if (args[0] === 'worktree') {
          return { code: 0, stdout: 'worktree C:\\repo\\main\0HEAD abc\0\0worktree C:\\repo\\wt-1\0HEAD def\0' };
        }
        if (args[1] === 'status') {
          const seen = (statusCount.get(cwd) ?? 0) + 1;
          statusCount.set(cwd, seen);
          if (cwd.endsWith('wt-1')) return { code: seen === 1 ? 0 : 1, stdout: '' };
          return { code: 1, stdout: '' };
        }
        return { code: 0, stdout: '' };
      },
    });
    equal(fsmonitor.checked, 2);
    equal(fsmonitor.stopped, 1);
    deepEqual(fsmonitor.stillListening, []);
    ok(gitCalls.some(call => call.cwd.endsWith('wt-1') && call.args[1] === 'stop'));
    deepEqual(await stopWindowsGitFsMonitors(['/repo/main'], { platform: 'darwin' }), { checked: 0, stopped: 0, stillListening: [] });
  });
  await h.test('cross-application transitional bridge replaces Klaus International.app with Klaus.app on macOS and omits /D on Windows', async () => {
    const signed = updateFixture();
    const macRelease = { ...signed.release(), application: 'ai.klaus.desktop' };
    const macProof = parseReleaseEnvelope(signed.envelope(macRelease), {
      ...signed.policy,
      application: 'ai.klaus.desktop.international',
      acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
    });
    const directory = await mkdtemp(join(tmpdir(), 'klaus-updater-cross-app-'));
    const zipFile = join(directory, 'update.zip');
    await writeFile(zipFile, signed.artifact);
    const macExec = join(directory, 'Applications/Klaus International.app/Contents/MacOS/Klaus International');
    const verifiedTargets: Array<{ path: string; accepted: readonly string[] | undefined }> = [];
    let spawnedFile = '';
    let spawnedArgs: readonly string[] = [];
    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    const order: string[] = [];
    const native = Object.assign(new EventEmitter(), {
      setFeedURL: () => { order.push('unexpected-squirrel-feed'); },
      checkForUpdates: () => { order.push('unexpected-squirrel-stage'); },
      quitAndInstall: () => { order.push('unexpected-squirrel-quit'); },
    }) as unknown as AutoUpdater;
    const app = Object.assign(new EventEmitter(), { quit: () => { order.push('quit'); } }) as unknown as Pick<App, 'quit' | 'once'>;
    const macInstaller = new PlatformUpdateInstaller({
      identity: {
        platform: 'darwin',
        executable: macExec,
        application: 'ai.klaus.desktop.international',
        acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
        teamId: '5TMKAXN7M6',
      },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => { order.push('prepare'); },
      installationFailedAfterPrepare: () => { order.push('failed'); },
    }, {
      verifySignature: async (targetPath, id) => {
        verifiedTargets.push({ path: targetPath, accepted: id.acceptedApplications });
      },
      extractMacZip: async (_zipPath, destinationDir) => {
        const { mkdir } = await import('node:fs/promises');
        await mkdir(join(destinationDir, 'Klaus.app/Contents/MacOS'), { recursive: true });
      },
      spawnInstaller: ((file: string, args: readonly string[], options: SpawnOptions) => {
        spawnedFile = file;
        spawnedArgs = args;
        spawnedEnv = options.env;
        order.push('spawn-swap-script');
        const child = Object.assign(new EventEmitter(), { unref: () => { order.push('unref'); } }) as unknown as ChildProcess;
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as typeof spawn,
    });

    // Also verify Windows cross-application upgrade omits `/D=` so NSIS lands in canonical `Klaus` directory.
    const winRelease = {
      ...signed.release(),
      platform: 'win32' as const,
      application: 'ai.klaus.desktop',
      artifact: { ...signed.release().artifact, kind: 'nsis' as const, url: 'https://updates.example.invalid/Klaus-Setup-1.1.0-x64.exe' },
    };
    const winProof = parseReleaseEnvelope(signed.envelope(winRelease), {
      ...signed.policy,
      platform: 'win32',
      application: 'ai.klaus.desktop.international',
      acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
    });
    const exeFile = join(directory, 'update.exe');
    await writeFile(exeFile, signed.artifact);
    let winSpawnArgs: readonly string[] = [];
    const winInstaller = new PlatformUpdateInstaller({
      identity: {
        platform: 'win32',
        executable: join(directory, 'Programs/Klaus International/Klaus International.exe'),
        application: 'ai.klaus.desktop.international',
        acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
        publisher: 'CN=Fixture',
      },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => {},
      installationFailedAfterPrepare: () => {},
    }, {
      verifySignature: async () => {},
      spawnInstaller: ((_file: string, args: readonly string[]) => {
        winSpawnArgs = args;
        const child = Object.assign(new EventEmitter(), { unref: () => {} }) as unknown as ChildProcess;
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as typeof spawn,
    });

    try {
      await macInstaller.prepare({ proof: macProof, file: zipFile }, new AbortController().signal);
      await macInstaller.install({ proof: macProof, file: zipFile }, new AbortController().signal);
      await turn();
      equal(spawnedFile, '/bin/sh');
      equal(spawnedArgs[0], '-c');
      equal(spawnedEnv?.KLAUS_OLD_APP, join(directory, 'Applications/Klaus International.app'));
      equal(spawnedEnv?.KLAUS_TARGET_APP, join(directory, 'Applications/Klaus.app'));
      ok(verifiedTargets.some(item => item.path.endsWith('Klaus.app') && item.accepted?.includes('ai.klaus.desktop')));
      deepEqual(order, ['prepare', 'spawn-swap-script', 'unref', 'quit']);

      await winInstaller.install({ proof: winProof, file: exeFile }, new AbortController().signal);
      await turn();
      deepEqual(winSpawnArgs, ['--updated', '--force-run']);
    } finally {
      await macInstaller.dispose();
      await winInstaller.dispose();
      (app as unknown as EventEmitter).emit('quit');
      await rm(directory, { recursive: true, force: true });
    }
  });
  await h.test('waitForCronBeforeUpdate grants bounded grace to active cron runs and runOrderedUpdateDrain enforces shutdown ordering', async () => {
    // 1. Idle cron skips waiting immediately.
    let paused = false;
    const idle = await waitForCronBeforeUpdate({
      runningCount: () => 0,
      pauseScheduling: () => { paused = true; },
      waitForIdle: async () => { throw new Error('should not wait when idle'); },
    });
    equal(paused, true);
    deepEqual(idle, { waited: false, drained: true, remaining: 0, waitedMs: 0 });

    // 2. Active cron gets bounded grace window and reports natural completion.
    const logs: string[] = [];
    let receivedGrace = 0;
    const drained = await waitForCronBeforeUpdate({
      runningCount: () => 2,
      pauseScheduling: () => {},
      waitForIdle: async ms => {
        receivedGrace = ms;
        return { drained: true, remaining: 0, waitedMs: 120 };
      },
    }, { graceMs: 5_000, log: message => logs.push(message) });
    equal(receivedGrace, 5_000);
    deepEqual(drained, { waited: true, drained: true, remaining: 0, waitedMs: 120 });
    equal(logs.length, 2);

    // 3. Strict shutdown ordering: engine owners finish before sessions.shutdown, which finishes before engine fallback.
    const sequence: string[] = [];
    const ownerGate = deferred();
    const sessionGate = deferred();
    const errors: unknown[] = [];
    const drainPromise = runOrderedUpdateDrain({
      engineOwners: [
        async () => {
          sequence.push('cron:start');
          await ownerGate.promise;
          sequence.push('cron:end');
        },
        async () => {
          sequence.push('tools:end');
        },
      ],
      shutdownSessions: async () => {
        sequence.push('sessions:start');
        await sessionGate.promise;
        sequence.push('sessions:end');
      },
      shutdownEngineFallback: async () => {
        sequence.push('engine:fallback');
      },
      independentOwners: [
        async () => { sequence.push('independent'); },
      ],
      onError: error => errors.push(error),
    });
    await turn();
    ok(!sequence.includes('sessions:start'), 'sessions.shutdown waits for engine owners');
    ok(!sequence.includes('engine:fallback'), 'engine fallback never runs before sessions.shutdown');
    ownerGate.resolve();
    await turn();
    ok(sequence.includes('sessions:start'), 'sessions.shutdown starts once engine owners finish');
    ok(!sequence.includes('engine:fallback'), 'engine fallback still waits for sessions.shutdown');
    sessionGate.resolve();
    await drainPromise;
    equal(errors.length, 0);
    ok(sequence.indexOf('cron:end') < sequence.indexOf('sessions:start'));
    ok(sequence.indexOf('sessions:end') < sequence.indexOf('engine:fallback'));
  });
  await h.test('PlatformUpdateInstaller.installOnQuit uses silent non-relaunching handoff on Windows and macOS', async () => {
    const signed = updateFixture();
    const directory = await mkdtemp(join(tmpdir(), 'klaus-updater-quit-platform-'));
    const exeFile = join(directory, 'update.exe');
    const zipFile = join(directory, 'update.zip');
    await writeFile(exeFile, signed.artifact);
    await writeFile(zipFile, signed.artifact);
    const app = Object.assign(new EventEmitter(), { quit: () => {} }) as unknown as Pick<App, 'quit' | 'once'>;
    let quitAndInstallCalled = 0;
    const native = Object.assign(new EventEmitter(), {
      setFeedURL: () => {},
      checkForUpdates: () => { queueMicrotask(() => native.emit('update-downloaded')); },
      quitAndInstall: () => { quitAndInstallCalled++; },
    }) as unknown as AutoUpdater;

    // 1. Windows same-app with windowsAuthenticode='not-configured': spawns `/S --updated /D=...` hidden without `--force-run`.
    const winRelease = {
      ...signed.release(),
      platform: 'win32' as const,
      artifact: { ...signed.release().artifact, kind: 'nsis' as const, url: 'https://updates.example.invalid/Klaus-Setup-1.1.0-x64.exe' },
    };
    const winProof = parseReleaseEnvelope(signed.envelope(winRelease), {
      ...signed.policy,
      platform: 'win32',
    });
    let winArgs: readonly string[] = [];
    let winOptions: SpawnOptions | undefined;
    const winInstaller = new PlatformUpdateInstaller({
      identity: {
        platform: 'win32',
        executable: join(directory, 'Programs/Klaus/Klaus.exe'),
        windowsAuthenticode: 'not-configured',
      },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => { throw new Error('installOnQuit must not call prepareToQuit again'); },
      installationFailedAfterPrepare: () => { throw new Error('installOnQuit must not open modal failure dialogs'); },
    }, {
      verifySignature: async () => {},
      spawnInstaller: ((_file: string, args: readonly string[], options: SpawnOptions) => {
        winArgs = args;
        winOptions = options;
        const child = Object.assign(new EventEmitter(), { unref: () => {} }) as unknown as ChildProcess;
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as typeof spawn,
    });

    // 2. macOS same-app staged via prepare(): relies on Squirrel termination without calling quitAndInstall().
    const macProof = parseReleaseEnvelope(signed.envelope(signed.release()), signed.policy);
    const macInstaller = new PlatformUpdateInstaller({
      identity: {
        platform: 'darwin',
        executable: join(directory, 'Applications/Klaus.app/Contents/MacOS/Klaus'),
        teamId: '5TMKAXN7M6',
      },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => {},
      installationFailedAfterPrepare: () => {},
    }, {
      verifySignature: async () => {},
      spawnInstaller: (() => { throw new Error('same-app macOS quit handoff should not spawn a shell installer'); }) as typeof spawn,
    });

    // 3. macOS cross-app staged via prepare(): spawns swap script with KLAUS_NO_RELAUNCH=1.
    const crossProof = parseReleaseEnvelope(signed.envelope({ ...signed.release(), application: 'ai.klaus.desktop' }), {
      ...signed.policy,
      application: 'ai.klaus.desktop.international',
      acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
    });
    let crossEnv: NodeJS.ProcessEnv | undefined;
    const crossInstaller = new PlatformUpdateInstaller({
      identity: {
        platform: 'darwin',
        executable: join(directory, 'Applications/Klaus International.app/Contents/MacOS/Klaus International'),
        application: 'ai.klaus.desktop.international',
        acceptedApplications: ['ai.klaus.desktop.international', 'ai.klaus.desktop'],
        teamId: '5TMKAXN7M6',
      },
      app,
      autoUpdater: native,
      log: () => {},
      prepareToQuit: async () => {},
      installationFailedAfterPrepare: () => {},
    }, {
      verifySignature: async () => {},
      extractMacZip: async (_zipPath, destinationDir) => {
        const { mkdir } = await import('node:fs/promises');
        await mkdir(join(destinationDir, 'Klaus.app/Contents/MacOS'), { recursive: true });
      },
      spawnInstaller: ((_file: string, _args: readonly string[], options: SpawnOptions) => {
        crossEnv = options.env;
        const child = Object.assign(new EventEmitter(), { unref: () => {} }) as unknown as ChildProcess;
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as typeof spawn,
    });

    try {
      await winInstaller.installOnQuit({ proof: winProof, file: exeFile }, new AbortController().signal);
      deepEqual(winArgs, ['/S', '--updated', `/D=${join(directory, 'Programs/Klaus')}`]);
      equal(winOptions?.windowsHide, true);
      equal(winOptions?.detached, true);

      await macInstaller.prepare({ proof: macProof, file: zipFile }, new AbortController().signal);
      await macInstaller.installOnQuit({ proof: macProof, file: zipFile }, new AbortController().signal);
      equal(quitAndInstallCalled, 0, 'quit-time macOS handoff lets Squirrel apply on app.quit() without relaunch');

      await crossInstaller.prepare({ proof: crossProof, file: zipFile }, new AbortController().signal);
      await crossInstaller.installOnQuit({ proof: crossProof, file: zipFile }, new AbortController().signal);
      equal(crossEnv?.KLAUS_NO_RELAUNCH, '1');
    } finally {
      await winInstaller.dispose();
      await macInstaller.dispose();
      await crossInstaller.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });
  process.exitCode = await h.finish(join(__dirname, 'updater-handoff.result.json'), 'updater-handoff');
})();
