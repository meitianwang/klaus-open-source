// Shared constants and pure argument normalization for the bundled headless
// Chromium browser surface exposed through KLAUS_BROWSER_EXECUTABLE.

export const HEADLESS_BROWSER_FLAG = '--klaus-headless-browser';
export const HEADLESS_DEVTOOLS_PREFIX = 'KLAUS_OUTER_DEVTOOLS=';

const VALUE_SWITCHES = new Set(['--user-data-dir', '--remote-debugging-port']);
const IGNORED_SWITCHES = new Set(['--headless', '--remote-debugging-pipe', '--no-zygote', '--single-process']);

export interface NormalizedHeadlessArgs {
  pipeMode: boolean;
  electronArgs: string[];
  userDataDir?: string;
}

/** Whether the current Electron process was started as an isolated headless browser. */
export function headlessBrowserRequested(argv: readonly string[] = process.argv): boolean {
  return argv.includes(HEADLESS_BROWSER_FLAG);
}

/**
 * Translate standard Chromium automation arguments (Puppeteer, Remotion,
 * Playwright) into switches compatible with an isolated hidden Electron
 * browser instance.
 */
export function normalizeHeadlessBrowserArgs(rawArgs: readonly string[]): NormalizedHeadlessArgs {
  const pipeMode = rawArgs.includes('--remote-debugging-pipe');
  const electronArgs: string[] = [];
  let userDataDir: string | undefined;
  let hasDebuggingPort = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]!;
    if (!arg.startsWith('--')) continue;
    if (IGNORED_SWITCHES.has(arg) || arg.startsWith('--headless=')) continue;
    if (arg === HEADLESS_BROWSER_FLAG) continue;

    if (VALUE_SWITCHES.has(arg)) {
      const next = rawArgs[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        i += 1;
        if (arg === '--user-data-dir') userDataDir = next;
        if (arg === '--remote-debugging-port') hasDebuggingPort = true;
        electronArgs.push(`${arg}=${next}`);
      }
      continue;
    }

    if (arg.startsWith('--user-data-dir=')) {
      userDataDir = arg.slice('--user-data-dir='.length);
    } else if (arg.startsWith('--remote-debugging-port=')) {
      hasDebuggingPort = true;
    }
    electronArgs.push(arg);
  }

  if (!hasDebuggingPort) electronArgs.push('--remote-debugging-port=0');
  return { pipeMode, electronArgs, userDataDir };
}

export interface ParentLivenessProbe {
  platform: NodeJS.Platform;
  initialParentPid: number;
  currentParentPid: () => number;
  isPidAlive?: (pid: number) => boolean;
}

export function isProcessPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

/**
 * Whether the caller process that launched `headless-browser-launcher` is still
 * alive. Automation clients in `--remote-debugging-port` mode often spawn the
 * browser with `detached: true`; watching the launcher's parent PID ensures the
 * hidden Electron browser tears down cleanly if the caller crashes or is killed
 * with SIGKILL without sending `Browser.close`.
 */
export function isLauncherParentAlive(probe: ParentLivenessProbe): boolean {
  const { platform, initialParentPid, currentParentPid, isPidAlive = isProcessPidAlive } = probe;
  if (!Number.isInteger(initialParentPid) || initialParentPid <= 1) {
    return false;
  }
  if (platform !== 'win32' && currentParentPid() !== initialParentPid) {
    return false;
  }
  return isPidAlive(initialParentPid);
}

export interface PipeWritableLike {
  readonly destroyed?: boolean;
  readonly writable?: boolean;
  readonly writableEnded?: boolean;
  on?(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
  write(chunk: string | Uint8Array, callback?: (error?: Error | null) => void): boolean;
}

const guardedPipeStreams = new WeakSet<object>();

/**
 * Attach an idempotent `'error'` listener so an asynchronous `EPIPE` or
 * `ECONNRESET` on a closed parent or child pipe never surfaces as an unhandled
 * main-process exception.
 */
export function absorbPipeErrors(
  stream: { on?(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown } | null | undefined,
  onError?: (error: NodeJS.ErrnoException) => void,
): void {
  if (!stream || typeof stream.on !== 'function') return;
  if (!onError) {
    if (guardedPipeStreams.has(stream)) return;
    guardedPipeStreams.add(stream);
    stream.on('error', () => {});
    return;
  }
  stream.on('error', onError);
}

/**
 * Best-effort write to a stdio or debugging pipe whose peer may close
 * asynchronously during startup or teardown.
 */
export function safePipeWrite(stream: PipeWritableLike | null | undefined, chunk: string | Uint8Array): boolean {
  if (!stream || stream.destroyed || stream.writableEnded || stream.writable === false) {
    return false;
  }
  absorbPipeErrors(stream);
  try {
    stream.write(chunk, () => {});
    return true;
  } catch {
    return false;
  }
}
