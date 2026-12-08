import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  HEADLESS_BROWSER_FLAG,
  headlessBrowserRequested,
  isLauncherParentAlive,
  isProcessPidAlive,
  normalizeHeadlessBrowserArgs,
} from '../main/browser/headless-browser-protocol';
import { Harness } from './harness';

const h = new Harness();

h.test('headless browser parent liveness watchdog detects reparenting and exited callers across platforms', () => {
  assert.equal(isProcessPidAlive(0), false);
  assert.equal(isProcessPidAlive(1), false);
  assert.equal(isProcessPidAlive(process.pid), true);

  assert.equal(headlessBrowserRequested(['node', 'entry.js']), false);
  assert.equal(headlessBrowserRequested(['node', HEADLESS_BROWSER_FLAG]), true);
  assert.deepEqual(normalizeHeadlessBrowserArgs(['--headless=new', '--remote-debugging-port', '9222']), {
    pipeMode: false,
    userDataDir: undefined,
    electronArgs: ['--remote-debugging-port=9222'],
  });

  // Already orphaned at startup (PPID <= 1).
  assert.equal(isLauncherParentAlive({
    platform: 'darwin',
    initialParentPid: 1,
    currentParentPid: () => 1,
    isPidAlive: () => true,
  }), false);

  // POSIX reparenting detects caller death even if the old PID was reused.
  assert.equal(isLauncherParentAlive({
    platform: 'darwin',
    initialParentPid: 4242,
    currentParentPid: () => 1,
    isPidAlive: () => true,
  }), false);

  // POSIX live caller (same PPID and alive).
  assert.equal(isLauncherParentAlive({
    platform: 'linux',
    initialParentPid: 4242,
    currentParentPid: () => 4242,
    isPidAlive: pid => pid === 4242,
  }), true);

  // Windows keeps creation-time PPID, so kill(pid, 0) liveness decides.
  assert.equal(isLauncherParentAlive({
    platform: 'win32',
    initialParentPid: 4242,
    currentParentPid: () => 4242,
    isPidAlive: () => true,
  }), true);
  assert.equal(isLauncherParentAlive({
    platform: 'win32',
    initialParentPid: 4242,
    currentParentPid: () => 4242,
    isPidAlive: () => false,
  }), false);
});

void h.finish(join(__dirname, 'headless-browser-protocol-result.json'), 'headless-browser-protocol').then(code => {
  process.exitCode = code;
});
