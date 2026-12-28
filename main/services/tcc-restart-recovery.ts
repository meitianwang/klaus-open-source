import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ensurePrivateDirectory, ensurePrivateFileMode } from './computer-use/private-file';

export const AFTER_TCC_RESTART_FLAG = '--after-tcc-restart';
export const TCC_RESTART_STATE_FILE = 'tcc-restart-recovery.json';
export const TCC_RESTART_TTL_MS = 5 * 60 * 1000;

export interface TccRestartRecoveryState {
  sessionId?: string;
  pendingPermissions: string[];
  createdAt: number;
}

export function hasAfterTccRestartFlag(argv: readonly string[]): boolean {
  return argv.includes(AFTER_TCC_RESTART_FLAG);
}

/** Build relaunch args including `--after-tcc-restart` without duplicating flags or protocol URLs. */
export function buildTccRelaunchArgs(argv: readonly string[], protocolPrefix?: string): string[] {
  const filtered = argv.slice(1).filter(arg => {
    if (arg === AFTER_TCC_RESTART_FLAG) return false;
    if (protocolPrefix && arg.startsWith(`${protocolPrefix}:`)) return false;
    return true;
  });
  filtered.push(AFTER_TCC_RESTART_FLAG);
  return filtered;
}

/** Persist pre-restart TCC context so the next launch restores the session and notifies readiness. */
export function saveTccRestartState(
  configRoot: string,
  state: { sessionId?: string; pendingPermissions?: readonly string[]; now?: number },
): void {
  const filePath = join(configRoot, TCC_RESTART_STATE_FILE);
  ensurePrivateDirectory(dirname(filePath));
  const payload: TccRestartRecoveryState = {
    ...(typeof state.sessionId === 'string' && state.sessionId.trim() ? { sessionId: state.sessionId.trim() } : {}),
    pendingPermissions: Array.isArray(state.pendingPermissions)
      ? [...new Set(state.pendingPermissions.filter((p): p is string => typeof p === 'string' && p.trim().length > 0))]
      : [],
    createdAt: state.now ?? Date.now(),
  };
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  ensurePrivateFileMode(tmp);
  renameSync(tmp, filePath);
  ensurePrivateFileMode(filePath);
}

/** Consume and delete the saved TCC restart state once, rejecting expired entries. */
export function consumeTccRestartState(configRoot: string, now = Date.now()): TccRestartRecoveryState | undefined {
  const filePath = join(configRoot, TCC_RESTART_STATE_FILE);
  if (!existsSync(filePath)) return undefined;
  let raw = '';
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  } finally {
    try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<TccRestartRecoveryState>;
    const createdAt = typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt) ? parsed.createdAt : 0;
    if (!createdAt || now - createdAt > TCC_RESTART_TTL_MS || createdAt - now > 60_000) {
      return undefined;
    }
    return {
      ...(typeof parsed.sessionId === 'string' && parsed.sessionId.trim() ? { sessionId: parsed.sessionId.trim() } : {}),
      pendingPermissions: Array.isArray(parsed.pendingPermissions)
        ? parsed.pendingPermissions.filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
        : [],
      createdAt,
    };
  } catch {
    return undefined;
  }
}
