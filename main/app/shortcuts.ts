import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const SHORTCUTS = {
  main: { setting: 'global_shortcut', default: 'CommandOrControl+Shift+K', does: 'summon or hide the main Klaus window from any app' },
  quickInput: { setting: 'quick_input_shortcut', default: 'CommandOrControl+Shift+Space', does: 'open the Quick Input card and send a new conversation' },
  screenCompanion: { setting: 'screen_companion_shortcut', default: 'Alt+Space', does: 'show or hide the top-center Screen Companion island from any app' },
  screenCompanionStop: { setting: 'screen_companion_stop_shortcut', default: 'CommandOrControl+Shift+.', does: 'emergency stop active Screen Companion control from any app' },
  desktopPet: { setting: 'desktop_pet_shortcut', default: process.platform === 'darwin' ? 'Alt+Shift+Space' : 'Super+Alt+P', does: 'show or hide the floating companion from any app' },
  voiceChat: { setting: 'voice_chat_shortcut', default: '', does: 'start or end live voice from any app' },
} as const;
export type ShortcutSlot = keyof typeof SHORTCUTS;
export type ShortcutConflictSource = 'spotlight' | 'input_source' | 'system_reserved' | 'internal_slot' | 'raycast' | 'alfred' | 'claude' | 'unknown';
export interface ShortcutConflictInfo {
  source: ShortcutConflictSource;
  occupiedSlot?: ShortcutSlot;
  detectedLaunchers?: string[];
  reasonEn: string;
  reasonZh: string;
  suggestions: string[];
}

export type ShortcutBorrowSource = 'raycast' | 'alfred' | 'spotlight' | 'claude';

export interface BorrowedShortcutRecord {
  source: ShortcutBorrowSource;
  domain: string;
  key: string;
  previousValue: string | null;
  borrowedAtMs: number;
  symbolicId?: number;
  pid?: number;
}

const borrowedShortcuts = new Map<ShortcutBorrowSource, BorrowedShortcutRecord>();
const LEDGER_FILENAME = 'borrowed-symbolic-hotkeys.json';
let borrowedLedgerDir: string | null = null;

export function setBorrowedShortcutLedgerDir(dir: string | null): void {
  borrowedLedgerDir = dir;
}

function ledgerFilePath(overrideDir?: string | null): string | null {
  const dir = overrideDir !== undefined ? overrideDir : borrowedLedgerDir;
  return dir ? join(dir, LEDGER_FILENAME) : null;
}

function readLedgerEntries(overrideDir?: string | null): BorrowedShortcutRecord[] {
  const filePath = ledgerFilePath(overrideDir);
  if (!filePath || !existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is BorrowedShortcutRecord => Boolean(row && typeof row === 'object' && typeof row.source === 'string'));
  } catch {
    return [];
  }
}

function writeLedgerEntries(entries: BorrowedShortcutRecord[], overrideDir?: string | null): void {
  const filePath = ledgerFilePath(overrideDir);
  if (!filePath) return;
  try {
    if (entries.length === 0) {
      if (existsSync(filePath)) unlinkSync(filePath);
      return;
    }
    const dir = overrideDir !== undefined ? overrideDir : borrowedLedgerDir;
    if (dir && !existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(entries, null, 2), 'utf8');
    renameSync(tmp, filePath);
  } catch {
    // Best-effort ledger persistence; never block shortcut cleanup.
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function listBorrowedShortcuts(): BorrowedShortcutRecord[] {
  return [...borrowedShortcuts.values()];
}

const BORROW_TARGETS: Record<ShortcutBorrowSource, { domain: string; key: string; disableArgs: string[]; symbolicId?: number }> = {
  raycast: { domain: 'com.raycast.macos', key: 'raycastGlobalHotkey', disableArgs: ['-string', ''] },
  alfred: { domain: 'com.runningwithcrayons.Alfred-Preferences', key: 'hotkey.default', disableArgs: ['-string', ''] },
  spotlight: { domain: 'com.apple.symbolichotkeys', key: 'AppleSymbolicHotKeys', disableArgs: [], symbolicId: 64 },
  claude: { domain: 'com.anthropic.claudefordesktop', key: 'quickEntryShortcut', disableArgs: ['-string', ''] },
};

export interface NativeSymbolicHotKeyResult {
  ok: boolean;
  wasEnabled?: boolean;
  isNowEnabled?: boolean;
  error?: string;
}

export type NativeSymbolicHotKeyHandler = (
  action: 'borrow' | 'restore',
  symbolicId: number,
  enabled?: boolean,
) => Promise<NativeSymbolicHotKeyResult> | NativeSymbolicHotKeyResult;

let nativeSymbolicHotKeyHandler: NativeSymbolicHotKeyHandler | null = null;

/**
 * Registers a native WindowServer CoreGraphics symbolic-hotkey toggle callback
 * (CGSSetSymbolicHotKeyEnabled) so macOS applies Spotlight/system hotkey borrows
 * immediately without waiting for plist reloads.
 */
export function setNativeSymbolicHotKeyHandler(handler: NativeSymbolicHotKeyHandler | null): void {
  nativeSymbolicHotKeyHandler = handler;
}

function notifySymbolicHotKeysChanged(): void {
  try {
    execFileSync('/System/Library/PrivateFrameworks/SystemAdministration.framework/Resources/activateSettings', ['-u'], {
      timeout: 500,
      stdio: 'ignore',
    });
  } catch {
    // Best-effort notification for fallback plist updates.
  }
}

/**
 * Temporarily borrow a conflicting macOS launcher hotkey while Screen Companion
 * holds it, saving the prior preference (and persisting a crash-recovery ledger)
 * so it can be restored cleanly on exit or after an unexpected crash.
 */
export async function borrowConflictingShortcut(
  source: ShortcutBorrowSource,
  options?: { platform?: NodeJS.Platform; dryRun?: boolean; ledgerDir?: string | null },
): Promise<{ ok: boolean; record?: BorrowedShortcutRecord; error?: string }> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') {
    return { ok: false, error: 'Shortcut borrowing is only supported on macOS.' };
  }
  const target = BORROW_TARGETS[source];
  if (!target) return { ok: false, error: `Unknown shortcut source: ${source}` };
  let previousValue: string | null = null;
  if (!options?.dryRun) {
    if (source === 'spotlight' && nativeSymbolicHotKeyHandler) {
      let nativeRes: NativeSymbolicHotKeyResult;
      try {
        nativeRes = await nativeSymbolicHotKeyHandler('borrow', target.symbolicId ?? 64);
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
      if (!nativeRes || nativeRes.ok !== true) {
        return { ok: false, error: nativeRes?.error || 'Native symbolic hotkey borrow failed.' };
      }
      previousValue = nativeRes.wasEnabled === false ? 'cgs:false' : 'cgs:true';
    } else {
      try {
        previousValue = execFileSync('defaults', ['read', target.domain, target.key], {
          timeout: 400,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
      } catch {
        previousValue = null;
      }
      try {
        if (source === 'spotlight') {
          execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Set :AppleSymbolicHotKeys:64:enabled false', `${process.env.HOME ?? ''}/Library/Preferences/com.apple.symbolichotkeys.plist`], {
            timeout: 400,
            stdio: 'ignore',
          });
          notifySymbolicHotKeysChanged();
        } else if (target.disableArgs.length > 0) {
          execFileSync('defaults', ['write', target.domain, target.key, ...target.disableArgs], {
            timeout: 400,
            stdio: 'ignore',
          });
        }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }
  const record: BorrowedShortcutRecord = {
    source,
    domain: target.domain,
    key: target.key,
    previousValue,
    borrowedAtMs: Date.now(),
    ...(target.symbolicId ? { symbolicId: target.symbolicId } : {}),
    pid: process.pid,
  };
  borrowedShortcuts.set(source, record);
  const existingLedger = readLedgerEntries(options?.ledgerDir).filter(e => !(e.source === source && e.pid === process.pid));
  writeLedgerEntries([...existingLedger, record], options?.ledgerDir);
  return { ok: true, record };
}

async function restoreSingleRecord(
  rec: BorrowedShortcutRecord,
  options?: { platform?: NodeJS.Platform; dryRun?: boolean },
): Promise<{ ok: boolean; error?: string }> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin' || options?.dryRun) {
    return { ok: true };
  }
  try {
    if (rec.source === 'spotlight' && (rec.previousValue === 'cgs:true' || rec.previousValue === 'cgs:false')) {
      const restoreEnabled = rec.previousValue === 'cgs:true';
      if (nativeSymbolicHotKeyHandler) {
        const res = await nativeSymbolicHotKeyHandler('restore', rec.symbolicId ?? 64, restoreEnabled);
        if (!res || res.ok !== true) {
          return { ok: false, error: res?.error || 'Native symbolic hotkey restore failed.' };
        }
        return { ok: true };
      }
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :AppleSymbolicHotKeys:64:enabled ${restoreEnabled ? 'true' : 'false'}`, `${process.env.HOME ?? ''}/Library/Preferences/com.apple.symbolichotkeys.plist`], {
        timeout: 400,
        stdio: 'ignore',
      });
      notifySymbolicHotKeysChanged();
      return { ok: true };
    }
    if (rec.source === 'spotlight') {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Set :AppleSymbolicHotKeys:64:enabled true', `${process.env.HOME ?? ''}/Library/Preferences/com.apple.symbolichotkeys.plist`], {
        timeout: 400,
        stdio: 'ignore',
      });
      notifySymbolicHotKeysChanged();
    } else if (rec.previousValue !== null) {
      execFileSync('defaults', ['write', rec.domain, rec.key, '-string', rec.previousValue], {
        timeout: 400,
        stdio: 'ignore',
      });
    } else {
      execFileSync('defaults', ['delete', rec.domain, rec.key], {
        timeout: 400,
        stdio: 'ignore',
      });
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Restore one or all borrowed conflicting shortcuts back to their prior values.
 */
export async function restoreBorrowedShortcuts(
  source?: ShortcutBorrowSource,
  options?: { platform?: NodeJS.Platform; dryRun?: boolean; ledgerDir?: string | null },
): Promise<{ ok: boolean; restored: ShortcutBorrowSource[]; errors?: string[] }> {
  const targets = source ? [borrowedShortcuts.get(source)].filter((r): r is BorrowedShortcutRecord => Boolean(r)) : [...borrowedShortcuts.values()];
  const restored: ShortcutBorrowSource[] = [];
  const errors: string[] = [];
  for (const rec of targets) {
    const res = await restoreSingleRecord(rec, options);
    if (res.ok) {
      borrowedShortcuts.delete(rec.source);
      restored.push(rec.source);
    } else if (res.error) {
      errors.push(`${rec.source}: ${res.error}`);
    }
  }
  const restoredSet = new Set(restored);
  const remainingLedger = readLedgerEntries(options?.ledgerDir).filter(e => !(e.pid === process.pid && restoredSet.has(e.source)));
  writeLedgerEntries(remainingLedger, options?.ledgerDir);
  return { ok: errors.length === 0, restored, ...(errors.length ? { errors } : {}) };
}

/**
 * Recover and restore any borrowed symbolic hotkeys left behind by a previously crashed
 * process (identified by a non-running PID in the crash-recovery ledger).
 */
export async function recoverStaleBorrowedShortcuts(
  options?: { ledgerDir?: string | null; isPidAlive?: (pid: number) => boolean; platform?: NodeJS.Platform; dryRun?: boolean },
): Promise<{ recovered: ShortcutBorrowSource[]; failed: string[] }> {
  const entries = readLedgerEntries(options?.ledgerDir);
  if (entries.length === 0) return { recovered: [], failed: [] };
  const checkAlive = options?.isPidAlive ?? isProcessAlive;
  const recovered: ShortcutBorrowSource[] = [];
  const failed: string[] = [];
  const keep: BorrowedShortcutRecord[] = [];
  for (const entry of entries) {
    const ownerPid = entry.pid ?? 0;
    if (ownerPid === process.pid || (ownerPid > 0 && checkAlive(ownerPid))) {
      keep.push(entry);
      continue;
    }
    const res = await restoreSingleRecord(entry, options);
    if (res.ok) {
      recovered.push(entry.source);
    } else {
      failed.push(`${entry.source}: ${res.error ?? 'restore failed'}`);
      keep.push(entry);
    }
  }
  writeLedgerEntries(keep, options?.ledgerDir);
  return { recovered, failed };
}

export function detectRunningConflictingLaunchers(platform: NodeJS.Platform = process.platform): string[] {
  if (platform !== 'darwin') return [];
  const candidates: Array<{ name: string; pattern: string }> = [
    { name: 'Raycast', pattern: 'Raycast' },
    { name: 'Alfred', pattern: 'Alfred' },
    { name: 'Claude', pattern: 'Claude' },
    { name: 'Spotlight', pattern: 'Spotlight' },
  ];
  const found: string[] = [];
  for (const item of candidates) {
    try {
      execFileSync('pgrep', ['-x', item.pattern], { timeout: 120, stdio: 'ignore' });
      found.push(item.name);
    } catch {
      // Launcher is not running.
    }
  }
  return found;
}
export interface ShortcutState {
  slot: ShortcutSlot; setting: string; default: string; does: string;
  stored: string | null; effective: string | null; active: string | null; error?: string;
  conflict?: ShortcutConflictInfo;
}

function normalizeAcceleratorKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '');
}

const SAFE_ALTERNATIVES_BY_SLOT: Record<ShortcutSlot, readonly string[]> = {
  quickInput: ['CommandOrControl+Shift+Space', 'CommandOrControl+Alt+Space', 'CommandOrControl+Shift+J'],
  screenCompanion: ['CommandOrControl+Alt+Space', 'CommandOrControl+Shift+L', 'Control+Shift+Space'],
  screenCompanionStop: ['CommandOrControl+Shift+.', 'CommandOrControl+Alt+.', 'CommandOrControl+Shift+Escape'],
  main: ['CommandOrControl+Shift+K', 'CommandOrControl+Alt+K', 'CommandOrControl+Shift+M'],
  desktopPet: ['CommandOrControl+Shift+P', 'CommandOrControl+Alt+P', 'CommandOrControl+Shift+O'],
  voiceChat: ['CommandOrControl+Shift+V', 'CommandOrControl+Alt+V', 'CommandOrControl+Shift+U'],
};

/**
 * Identify the likely system or internal conflict source when registering a
 * global hotkey fails, and propose non-conflicting fallback accelerators
 * without modifying system preference files.
 */
export function diagnoseShortcutConflict(
  accelerator: string,
  slot: ShortcutSlot,
  options?: { platform?: NodeJS.Platform; occupiedSlot?: ShortcutSlot; usedAccelerators?: readonly string[] },
): ShortcutConflictInfo {
  const platform = options?.platform ?? process.platform;
  const norm = normalizeAcceleratorKey(accelerator);
  const used = new Set((options?.usedAccelerators ?? []).map(normalizeAcceleratorKey));
  used.add(norm);
  const suggestions = SAFE_ALTERNATIVES_BY_SLOT[slot].filter(candidate => !used.has(normalizeAcceleratorKey(candidate)));

  if (options?.occupiedSlot) {
    return {
      source: 'internal_slot',
      occupiedSlot: options.occupiedSlot,
      reasonEn: `Already assigned to another Klaus shortcut (${options.occupiedSlot}).`,
      reasonZh: `已被另一个 Klaus 快捷键（${options.occupiedSlot}）占用。`,
      suggestions,
    };
  }
  if (platform === 'darwin') {
    if (norm === 'command+space' || norm === 'commandorcontrol+space' || norm === 'super+space' || norm === 'meta+space') {
      return {
        source: 'spotlight',
        reasonEn: 'Conflicts with macOS Spotlight Search (⌘Space). Choose a safe alternative below.',
        reasonZh: '与 macOS 聚焦搜索（Spotlight，⌘Space）冲突，可一键切换下方安全组合。',
        suggestions,
      };
    }
    if (norm === 'control+space' || norm === 'ctrl+space' || norm === 'alt+space' || norm === 'option+space' || norm === 'control+alt+space') {
      const isOptionSpace = norm === 'alt+space' || norm === 'option+space';
      const detectedLaunchers = isOptionSpace ? detectRunningConflictingLaunchers(platform) : [];
      const firstLauncherLower = (detectedLaunchers[0] ?? '').toLowerCase();
      const detectedSource: ShortcutConflictSource =
        firstLauncherLower === 'raycast' || firstLauncherLower === 'alfred' || firstLauncherLower === 'claude'
          ? firstLauncherLower
          : 'input_source';
      const launcherTag = detectedLaunchers.length
        ? `${detectedLaunchers.join(' / ')} (e.g. Raycast / Alfred)`
        : 'Raycast / Alfred';
      return {
        source: detectedSource,
        ...(detectedLaunchers.length ? { detectedLaunchers } : {}),
        reasonEn: isOptionSpace
          ? `Conflicts with macOS input source switching or running launcher (${launcherTag}) on ⌥Space. Choose a safe alternative below.`
          : 'Conflicts with macOS input source switching (⌃Space / ⌥Space). Choose a safe alternative below.',
        reasonZh: isOptionSpace
          ? `⌥Space 与 macOS 输入法切换或第三方启动器（${launcherTag}）冲突，可一键切换下方安全组合。`
          : '与 macOS 输入法切换快捷键（⌃Space / ⌥Space）冲突，可一键切换下方安全组合。',
        suggestions,
      };
    }
    if (norm === 'command+shift+space' || norm === 'commandorcontrol+shift+space') {
      return {
        source: 'spotlight',
        reasonEn: 'May conflict with macOS Finder Search / Spotlight window (⌘⇧Space) or launcher apps. Choose a safe alternative below.',
        reasonZh: '可能与 macOS 访达搜索（⌘⇧Space）或快捷启动器冲突，可一键切换下方安全组合。',
        suggestions,
      };
    }
    if (norm === 'command+tab' || norm === 'command+h' || norm === 'command+q' || norm === 'commandorcontrol+tab') {
      return {
        source: 'system_reserved',
        reasonEn: 'Reserved by macOS window management. Choose a safe alternative below.',
        reasonZh: '属于 macOS 系统保留快捷键，请切换下方安全组合。',
        suggestions,
      };
    }
  } else if (platform === 'win32') {
    if (norm === 'super+space' || norm === 'alt+shift' || norm === 'control+shift') {
      return {
        source: 'input_source',
        reasonEn: 'Conflicts with Windows input language switching. Choose a safe alternative below.',
        reasonZh: '与 Windows 输入法切换快捷键冲突，可一键切换下方安全组合。',
        suggestions,
      };
    }
    if (norm === 'super+l' || norm === 'alt+tab' || norm === 'alt+f4') {
      return {
        source: 'system_reserved',
        reasonEn: 'Reserved by Windows system shortcuts. Choose a safe alternative below.',
        reasonZh: '属于 Windows 系统保留快捷键，请切换下方安全组合。',
        suggestions,
      };
    }
  }
  return {
    source: 'unknown',
    reasonEn: 'This shortcut is currently claimed by another app or the OS. Choose a safe alternative below.',
    reasonZh: '该快捷键已被系统或其他应用占用，可一键切换下方安全组合。',
    suggestions,
  };
}

/** A failed registration is reported separately from the user's configured accelerator. */
export class DesktopShortcuts {
  private readonly states = new Map<ShortcutSlot, ShortcutState>();
  private closing = false;
  /** Reference count for shortcut-capture suppression. While it is
   *  above zero no global hotkey is registered and `apply` only updates
   *  bookkeeping, so re-recording the very key that is currently registered
   *  reaches the capture field instead of being swallowed by the OS. */
  private suppressionDepth = 0;
  constructor(private readonly deps: {
    shortcuts: Pick<Electron.GlobalShortcut, 'register' | 'unregister'>;
    read(setting: string): string | undefined;
    toggleMain(): void | Promise<unknown>;
    toggleQuickInput(): void | Promise<unknown>;
    toggleScreenCompanion?(): void | Promise<unknown>;
    stopScreenCompanion?(): void | Promise<unknown>;
    toggleDesktopPet?(): void | Promise<unknown>;
    toggleVoiceChat?(): void | Promise<unknown>;
    log(message: string): void;
  }) {}
  apply(slot: ShortcutSlot): ShortcutState {
    if (this.closing) throw new Error('shortcuts-closed');
    const definition = SHORTCUTS[slot], stored = this.deps.read(definition.setting) ?? null;
    const value = stored === null ? definition.default : stored.trim();
    const effective = !value || value === 'off' ? null : value;
    const previous = this.states.get(slot);
    if (previous?.active && previous.active !== effective) this.deps.shortcuts.unregister(previous.active);
    const state: ShortcutState = { slot, ...definition, stored, effective, active: previous?.active === effective && this.suppressionDepth === 0 ? effective : null };
    if (effective && !state.active) {
      if (this.suppressionDepth > 0) {
        // Recording the configured key for this slot right now: keep the state so
        // releasing the suppression registers whatever was saved, but do not
        // claim the key from the OS in the meantime.
        this.states.set(slot, state);
        return { ...state };
      }
      try {
        const occupiedEntry = [...this.states].find(([other, item]) => other !== slot && item.active?.toLowerCase() === effective.toLowerCase());
        const occupied = Boolean(occupiedEntry);
        const accepted = !occupied && this.deps.shortcuts.register(effective, () => {
          if (this.closing) return;
          if (slot === 'desktopPet') this.deps.log('desktopPet: triggered');
          const action = slot === 'main'
            ? this.deps.toggleMain()
            : slot === 'screenCompanion'
              ? this.deps.toggleScreenCompanion?.()
              : slot === 'screenCompanionStop'
                ? this.deps.stopScreenCompanion?.()
                : slot === 'desktopPet'
                  ? this.deps.toggleDesktopPet?.()
                  : slot === 'voiceChat'
                    ? this.deps.toggleVoiceChat?.()
                    : this.deps.toggleQuickInput();
          try { void Promise.resolve(action).catch(error => this.deps.log(String(error))); }
          catch (error) { this.deps.log(String(error)); }
        });
        if (accepted) state.active = effective;
        else {
          state.error = 'shortcut-unavailable';
          const used = [...this.states.values()].map(item => item.active).filter((item): item is string => Boolean(item));
          state.conflict = diagnoseShortcutConflict(effective, slot, {
            ...(occupiedEntry ? { occupiedSlot: occupiedEntry[0] } : {}),
            usedAccelerators: used,
          });
        }
      } catch { state.error = 'shortcut-invalid'; }
    }
    this.states.set(slot, state);
    if (state.error) this.deps.log(`${slot}: ${state.error}`);
    return { ...state };
  }
  start(): ShortcutState[] {
    return [
      this.apply('main'),
      this.apply('quickInput'),
      ...(this.deps.toggleScreenCompanion ? [this.apply('screenCompanion')] : []),
      ...(this.deps.stopScreenCompanion ? [this.apply('screenCompanionStop')] : []),
      ...(this.deps.toggleDesktopPet ? [this.apply('desktopPet')] : []),
      ...(this.deps.toggleVoiceChat ? [this.apply('voiceChat')] : []),
    ];
  }
  state(slot: ShortcutSlot): ShortcutState | undefined { const state = this.states.get(slot); return state && { ...state }; }
  /**
   * Temporarily release every registered global hotkey so a capture field can
   * record one of them. Needed because the OS resolves a registered global
   * accelerator before the window ever sees
   * the keydown, so without this, re-recording ⌘⇧K would toggle the main window
   * instead of reaching the input.
   *
   * Reference-counted, returning a disposer that is idempotent — two overlapping
   * captures must not re-register between them, and a double cleanup must not
   * leave the count negative.
   */
  suppress(): () => void {
    if (this.closing) return () => {};
    this.suppressionDepth += 1;
    if (this.suppressionDepth === 1) {
      for (const state of this.states.values()) {
        if (state.active) this.deps.shortcuts.unregister(state.active);
        state.active = null;
      }
    }
    let released = false;
    return () => {
      if (released || this.closing) return;
      released = true;
      this.suppressionDepth = Math.max(0, this.suppressionDepth - 1);
      if (this.suppressionDepth === 0) this.start();
    };
  }
  /** Whether global hotkeys are currently released for a capture. */
  suppressed(): boolean { return this.suppressionDepth > 0; }
  close(): void {
    this.closing = true;
    for (const state of this.states.values()) { if (state.active) this.deps.shortcuts.unregister(state.active); state.active = null; }
  }
}
