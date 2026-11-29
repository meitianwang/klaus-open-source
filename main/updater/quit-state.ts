import { execFile } from 'node:child_process';
import { normalize } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const DEFAULT_QUIT_LEASE_MS = 60_000;
export const DEFAULT_FORCED_EXIT_MS = 10_000;
export const DEFAULT_UPDATE_DRAIN_DEADLINE_MS = 5_000;
export const DEFAULT_UPDATE_EDITOR_FLUSH_MS = 2_500;
export const DEFAULT_WINDOWS_GIT_CLEANUP_MS = 2_500;

export interface AllowQuitOptions {
  allowWithoutPrompt?: boolean;
  skipDrainBeforeQuit?: boolean;
  leaseMs?: number;
}

/**
 * Time-bounded lease allowing update and explicit relaunch flows to bypass
 * interactive quit barriers and slow non-essential shutdown drains.
 */
export class UpdateQuitState {
  private expiresAtMs = 0;
  private allowWithoutPrompt = false;
  private skipDrain = false;

  constructor(private readonly now: () => number = () => Date.now()) {}

  allowQuitTemporarily(options: AllowQuitOptions = {}): void {
    const allowWithoutPrompt = options.allowWithoutPrompt ?? true;
    const skipDrainBeforeQuit = options.skipDrainBeforeQuit ?? true;
    if (!allowWithoutPrompt && !skipDrainBeforeQuit) {
      this.reset();
      return;
    }
    const leaseMs = Math.max(1, options.leaseMs ?? DEFAULT_QUIT_LEASE_MS);
    this.allowWithoutPrompt = allowWithoutPrompt;
    this.skipDrain = skipDrainBeforeQuit;
    this.expiresAtMs = this.now() + leaseMs;
  }

  reset(): void {
    this.expiresAtMs = 0;
    this.allowWithoutPrompt = false;
    this.skipDrain = false;
  }

  private active(): boolean {
    if (this.expiresAtMs <= this.now()) {
      this.reset();
      return false;
    }
    return true;
  }

  shouldAllowWithoutPrompt(): boolean {
    return this.active() && this.allowWithoutPrompt;
  }

  shouldSkipDrainBeforeQuit(): boolean {
    return this.active() && this.skipDrain;
  }
}

export type DeadlineOutcome<T> =
  | { completed: true; value: T }
  | { completed: false };

/**
 * Races an async shutdown step against a hard wall-clock ceiling so no hung
 * subsystem can ever block an application update or quit handoff indefinitely.
 */
export async function withShutdownDeadline<T>(
  work: () => Promise<T>,
  deadlineMs: number,
  onError?: (error: unknown) => void,
): Promise<DeadlineOutcome<T>> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<DeadlineOutcome<T>>(resolve => {
    timer = setTimeout(() => resolve({ completed: false }), Math.max(1, deadlineMs));
  });
  const task = Promise.resolve()
    .then(() => work())
    .then((value): DeadlineOutcome<T> => ({ completed: true, value }))
    .catch((error): DeadlineOutcome<T> => {
      onError?.(error);
      return { completed: true, value: undefined as T };
    });
  try {
    return await Promise.race([task, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Arms a process-level exit watchdog so lingering native handles or event-loop
 * stalls cannot hold file or instance locks past the update handoff window.
 */
export function armProcessExitWatchdog(
  delayMs = DEFAULT_FORCED_EXIT_MS,
  options: {
    nativeArm?: (delayMs: number) => boolean;
    fallbackExit?: (code: number) => void;
    log?: (message: string) => void;
  } = {},
): { nativeArmed: boolean } {
  const clamped = Math.max(1, Math.min(120_000, Math.trunc(delayMs)));
  let nativeArmed = false;
  if (options.nativeArm) {
    try {
      nativeArmed = options.nativeArm(clamped);
    } catch (error) {
      options.log?.(`Failed to arm native forced exit watchdog: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const fallbackExit = options.fallbackExit ?? (code => process.exit(code));
  const timer = setTimeout(() => {
    try { fallbackExit(0); } catch { /* Native watchdog owns stuck main-thread exits. */ }
  }, clamped);
  timer.unref();
  return { nativeArmed };
}

export interface GitCommandResult {
  code: number;
  stdout: string;
}

export type GitRunner = (cwd: string, args: readonly string[], timeoutMs: number) => Promise<GitCommandResult>;

const defaultGitRunner: GitRunner = async (cwd, args, timeoutMs) => {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 512 * 1024,
    });
    return { code: 0, stdout };
  } catch (error) {
    const code = typeof (error as { code?: unknown })?.code === 'number'
      ? ((error as { code: number }).code)
      : 1;
    const stdout = typeof (error as { stdout?: unknown })?.stdout === 'string'
      ? ((error as { stdout: string }).stdout)
      : '';
    return { code, stdout };
  }
};

/**
 * Stops background `git fsmonitor--daemon` listeners across registered project
 * roots and worktrees on Windows so repository directory handles do not interfere
 * with update replacement or post-restart worktree operations.
 */
export async function stopWindowsGitFsMonitors(
  projectRoots: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    commandTimeoutMs?: number;
    totalTimeoutMs?: number;
    runGit?: GitRunner;
    log?: (message: string) => void;
  } = {},
): Promise<{ checked: number; stopped: number; stillListening: string[] }> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32' || projectRoots.length === 0) {
    return { checked: 0, stopped: 0, stillListening: [] };
  }
  const commandTimeoutMs = Math.max(50, options.commandTimeoutMs ?? 2_000);
  const totalTimeoutMs = Math.max(100, options.totalTimeoutMs ?? DEFAULT_WINDOWS_GIT_CLEANUP_MS);
  const runGit = options.runGit ?? defaultGitRunner;

  const outcome = await withShutdownDeadline(async () => {
    const roots = new Map<string, string>();
    for (const raw of projectRoots) {
      const trimmed = raw?.trim();
      if (!trimmed) continue;
      const normalized = normalize(trimmed);
      roots.set(normalized.toLowerCase(), normalized);
    }

    await Promise.allSettled([...roots.values()].map(async root => {
      const listed = await runGit(root, ['worktree', 'list', '--porcelain', '-z'], commandTimeoutMs);
      if (listed.code !== 0 || !listed.stdout) return;
      for (const entry of listed.stdout.split('\0')) {
        if (!entry.startsWith('worktree ')) continue;
        const worktree = normalize(entry.slice('worktree '.length));
        if (worktree) roots.set(worktree.toLowerCase(), worktree);
      }
    }));

    let stopped = 0;
    const settled = await Promise.allSettled([...roots.values()].map(async root => {
      const initial = await runGit(root, ['fsmonitor--daemon', 'status'], commandTimeoutMs);
      if (initial.code !== 0) return null;
      await runGit(root, ['fsmonitor--daemon', 'stop'], commandTimeoutMs);
      const afterFirst = await runGit(root, ['fsmonitor--daemon', 'status'], commandTimeoutMs);
      if (afterFirst.code !== 0) {
        stopped += 1;
        return null;
      }
      await runGit(root, ['fsmonitor--daemon', 'stop'], commandTimeoutMs);
      const afterSecond = await runGit(root, ['fsmonitor--daemon', 'status'], commandTimeoutMs);
      if (afterSecond.code !== 0) {
        stopped += 1;
        return null;
      }
      return root;
    }));

    const stillListening = settled.flatMap(item =>
      item.status === 'fulfilled' && item.value ? [item.value] : [],
    );
    return { checked: roots.size, stopped, stillListening };
  }, totalTimeoutMs, error => {
    options.log?.(`Windows Git fsmonitor cleanup error: ${error instanceof Error ? error.message : String(error)}`);
  });

  if (!outcome.completed) {
    options.log?.('Windows Git fsmonitor cleanup timed out before shutdown deadline');
    return { checked: projectRoots.length, stopped: 0, stillListening: [] };
  }
  if (outcome.value.stillListening.length > 0) {
    options.log?.(`Git fsmonitor still listening in ${outcome.value.stillListening.length} worktree(s) before update`);
  }
  return outcome.value;
}
