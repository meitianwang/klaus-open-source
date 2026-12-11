// CLI wrapper executed under ELECTRON_RUN_AS_NODE=1 via the runtime-bin
// `klaus-headless-browser` shim. Spawns an isolated hidden Electron instance,
// suppresses the unbridged inner DevTools stderr banner, and exposes either
// `--remote-debugging-port` (stderr WebSocket URL) or `--remote-debugging-pipe`
// (fd 3 / fd 4 NUL-framed CDP) to standard automation libraries.

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { appRoot } from '../paths';
import {
  absorbPipeErrors,
  HEADLESS_BROWSER_FLAG,
  HEADLESS_DEVTOOLS_PREFIX,
  isLauncherParentAlive,
  normalizeHeadlessBrowserArgs,
  safePipeWrite,
} from './headless-browser-protocol';

const PARENT_WATCH_INTERVAL_MS = 500;
const CHILD_EXIT_GRACE_MS = 1_000;

function isPackagedRoot(root: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { klausDesktopLayoutVersion?: number };
    return pkg.klausDesktopLayoutVersion === 1;
  } catch {
    return false;
  }
}

function main(): void {
  // The automation caller owns the read ends of these pipes and may exit first.
  absorbPipeErrors(process.stderr);
  absorbPipeErrors(process.stdout);

  const initialParentPid = process.ppid;
  const root = appRoot();
  const packaged = isPackagedRoot(root);
  const { pipeMode, electronArgs, userDataDir } = normalizeHeadlessBrowserArgs(process.argv.slice(2));
  const ownedProfileDir = userDataDir ? undefined : mkdtempSync(join(tmpdir(), 'klaus-headless-browser-'));
  const effectiveElectronArgs = ownedProfileDir
    ? [`--user-data-dir=${ownedProfileDir}`, ...electronArgs]
    : electronArgs;
  const childArgs = packaged
    ? [HEADLESS_BROWSER_FLAG, ...effectiveElectronArgs]
    : [root, HEADLESS_BROWSER_FLAG, ...effectiveElectronArgs];

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  let profileCleaned = false;
  const cleanupOwnedProfile = (): void => {
    if (profileCleaned || !ownedProfileDir) return;
    profileCleaned = true;
    try {
      rmSync(ownedProfileDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 30 });
    } catch {
      // Best-effort scratch cleanup.
    }
  };

  // Explicitly ignore fd 3 and fd 4 in the child so Playwright's debugging
  // pipes are never inherited by Electron or its Crashpad/GPU helpers.
  const child = spawn(process.execPath, childArgs, {
    env: childEnv,
    stdio: ['pipe', 'ignore', 'pipe', 'ignore', 'ignore'],
    windowsHide: true,
  });
  absorbPipeErrors(child.stdin);
  absorbPipeErrors(child.stderr);

  let shuttingDown = false;
  let parentWatchTimer: NodeJS.Timeout | undefined;

  const finishAndExit = (code: number): never => {
    cleanupOwnedProfile();
    process.exit(code);
  };

  const terminateChildAndExit = (code = 0): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (parentWatchTimer) clearInterval(parentWatchTimer);
    if (child.exitCode !== null || child.signalCode !== null) {
      finishAndExit(code);
      return;
    }
    // Close stdin and deliver SIGTERM first so `runHeadlessBrowser` exits
    // cooperatively before escalating to SIGKILL and removing scratch data.
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) {
      try { child.stdin.end(); } catch { /* Pipe may already be closed. */ }
    }
    try { child.kill('SIGTERM'); } catch { /* Child may already be exiting. */ }
    const forceKillTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* Best-effort hard kill. */ }
      setTimeout(() => finishAndExit(code), 40).unref();
    }, CHILD_EXIT_GRACE_MS);
    forceKillTimer.unref();
    child.once('exit', () => {
      clearTimeout(forceKillTimer);
      finishAndExit(code);
    });
  };

  const checkParentAlive = (): void => {
    if (!isLauncherParentAlive({
      platform: process.platform,
      initialParentPid,
      currentParentPid: () => process.ppid,
    })) {
      terminateChildAndExit(0);
    }
  };
  parentWatchTimer = setInterval(checkParentAlive, PARENT_WATCH_INTERVAL_MS);
  parentWatchTimer.unref();
  checkParentAlive();

  let bridged = false;
  let stderrRemainder = '';

  const bridgePipeTransport = (wsUrl: string): void => {
    let pipeIn: Socket;
    let pipeOut: Socket;
    try {
      pipeIn = new Socket({ fd: 3, readable: true, writable: false });
      pipeOut = new Socket({ fd: 4, readable: false, writable: true });
    } catch {
      terminateChildAndExit(0);
      return;
    }
    const ws = new WebSocket(wsUrl);
    let pipeBuffer = '';
    const pendingFrames: string[] = [];
    let wsOpen = false;
    let closed = false;

    const shutdown = (code = 0): void => {
      if (closed) return;
      closed = true;
      pipeIn.destroy();
      pipeOut.destroy();
      try { ws.close(); } catch { /* Socket may already be closing. */ }
      terminateChildAndExit(code);
    };

    absorbPipeErrors(pipeIn, () => shutdown(0));
    absorbPipeErrors(pipeOut, () => shutdown(0));

    ws.on('open', () => {
      wsOpen = true;
      for (const frame of pendingFrames.splice(0)) ws.send(frame);
    });
    ws.on('message', data => {
      if (!closed) safePipeWrite(pipeOut, data.toString('utf8') + '\0');
    });
    ws.on('close', () => shutdown(0));
    ws.on('error', () => shutdown(1));

    pipeIn.setEncoding('utf8');
    pipeIn.on('data', chunk => {
      pipeBuffer += chunk;
      let nulIndex = pipeBuffer.indexOf('\0');
      while (nulIndex >= 0) {
        const frame = pipeBuffer.slice(0, nulIndex);
        pipeBuffer = pipeBuffer.slice(nulIndex + 1);
        if (frame.length > 0) {
          if (wsOpen) ws.send(frame);
          else pendingFrames.push(frame);
        }
        nulIndex = pipeBuffer.indexOf('\0');
      }
    });
    pipeIn.on('end', () => shutdown(0));
  };

  const handleStderrLine = (line: string): void => {
    if (!line) return;
    if (line.startsWith(HEADLESS_DEVTOOLS_PREFIX)) {
      const devtoolsLine = line.slice(HEADLESS_DEVTOOLS_PREFIX.length);
      if (pipeMode && !bridged) {
        const match = devtoolsLine.match(/ws:\/\/[^\s]+/);
        if (match) {
          bridged = true;
          bridgePipeTransport(match[0]);
        }
      } else if (!pipeMode) {
        safePipeWrite(process.stderr, devtoolsLine + '\n');
      }
      return;
    }
    if (!line.includes('DevTools listening on ws://')) {
      safePipeWrite(process.stderr, line + '\n');
    }
  };

  child.stderr?.on('data', (chunk: Buffer) => {
    stderrRemainder += chunk.toString('utf8');
    let newlineIndex = stderrRemainder.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = stderrRemainder.slice(0, newlineIndex).replace(/\r$/, '');
      stderrRemainder = stderrRemainder.slice(newlineIndex + 1);
      handleStderrLine(line);
      newlineIndex = stderrRemainder.indexOf('\n');
    }
  });

  child.stderr?.on('end', () => {
    if (stderrRemainder.length > 0) {
      handleStderrLine(stderrRemainder.replace(/\r$/, ''));
      stderrRemainder = '';
    }
  });

  process.on('SIGTERM', () => terminateChildAndExit(0));
  process.on('SIGINT', () => terminateChildAndExit(0));
  if (process.platform !== 'win32') {
    process.on('SIGHUP', () => terminateChildAndExit(0));
  }

  child.on('error', error => {
    if (parentWatchTimer) clearInterval(parentWatchTimer);
    safePipeWrite(process.stderr, `headless browser launch error: ${error.message}\n`);
    finishAndExit(1);
  });
  child.on('exit', code => {
    if (parentWatchTimer) clearInterval(parentWatchTimer);
    if (!shuttingDown) {
      finishAndExit(code ?? 0);
    }
  });
}

if (require.main === module) {
  main();
}
