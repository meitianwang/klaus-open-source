import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import {
  absorbPipeErrors,
  HEADLESS_BROWSER_FLAG,
  headlessBrowserRequested,
  isLauncherParentAlive,
  isProcessPidAlive,
  normalizeHeadlessBrowserArgs,
  safePipeWrite,
} from '../main/browser/headless-browser-protocol';
import { Harness } from './harness';

const h = new Harness();

/**
 * Run a child that waits for a go signal on stdin, after the parent has
 * already destroyed the read end of the child's stderr pipe, then writes to
 * stderr the way the headless browser reports its startup result.
 */
function writeToClosedStderr(guarded: boolean): Promise<{ code: number | null; stdout: string }> {
  const protocolModule = join(__dirname, '../main/browser/headless-browser-protocol.js');
  const script = `
    const { absorbPipeErrors, safePipeWrite } = require(${JSON.stringify(protocolModule)});
    const guarded = process.argv[1] === 'guarded';
    if (guarded) absorbPipeErrors(process.stderr);
    process.stdin.once('data', () => {
      for (let i = 0; i < 8; i += 1) {
        const line = 'headless browser startup failed: closed pipe ' + i + '\\n';
        if (guarded) safePipeWrite(process.stderr, line); else process.stderr.write(line);
      }
      setTimeout(() => { process.stdout.write('survived\\n'); process.exit(0); }, 200);
    });
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', script, guarded ? 'guarded' : 'unguarded'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('exit', code => resolve({ code, stdout }));
    // Close the reader first, exactly like a launcher that went away.
    child.stderr.destroy();
    setTimeout(() => child.stdin.write('go\n'), 100);
  });
}

h.test('an unguarded write to a stderr pipe whose reader closed crashes the writer with EPIPE', async () => {
  const result = await writeToClosedStderr(false);
  assert.notEqual(result.code, 0, 'the unguarded child must die from the unhandled EPIPE');
  assert.equal(result.stdout.includes('survived'), false);
});

h.test('guarded stderr writes survive a closed reader without an uncaught exception', async () => {
  const result = await writeToClosedStderr(true);
  assert.equal(result.code, 0, 'the guarded child exits normally');
  assert.equal(result.stdout.trim(), 'survived');
});

h.test('safePipeWrite skips destroyed or ended streams and absorbPipeErrors is idempotent', () => {
  let writes = 0;
  const listeners: Array<(error: NodeJS.ErrnoException) => void> = [];
  const stream = {
    destroyed: false,
    writableEnded: false,
    writable: true,
    on: (_event: 'error', listener: (error: NodeJS.ErrnoException) => void) => { listeners.push(listener); },
    write: () => { writes += 1; return true; },
  };
  assert.equal(safePipeWrite(stream, 'a'), true);
  absorbPipeErrors(stream);
  assert.equal(listeners.length, 1, 'only one default listener is attached');
  stream.destroyed = true;
  assert.equal(safePipeWrite(stream, 'b'), false);
  stream.destroyed = false; stream.writableEnded = true;
  assert.equal(safePipeWrite(stream, 'c'), false);
  assert.equal(safePipeWrite(undefined, 'd'), false);
  assert.equal(writes, 1);
});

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
