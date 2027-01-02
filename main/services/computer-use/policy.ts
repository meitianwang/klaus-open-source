import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { isAbsolute, win32 } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { DatabaseSync } from 'node:sqlite';
import { withSettingsDb } from '../settings';
import { currentDesktopEdition, loadedDesktopEditions } from '../desktop-edition';
import type { DesktopEdition } from '../../../shared/desktop-edition';
import { IpcHandlerError } from '../../ipc/registry';
import { qualifiedModelReference } from '../model-features';
import { MANAGED_COMPUTER_USE_UNREADABLE, type ManagedPolicySnapshot } from './managed-policy';
import { COMPUTER_USE_TELEMETRY_EVENTS, type ComputerUseTelemetrySink } from './telemetry';
import type { QuotaGuardPolicySnapshot } from './quota-guard';
import { evaluatePrivacyProtection } from './privacy-guard';
import { sanitizeCompanionVoiceName } from './local-voices';

export { sanitizeCompanionVoiceName };

const ENABLED = 'computer_use.enabled';
const ALLOWED = 'computer_use.allowed_apps';
const DENIED = 'computer_use.denied_apps';
const AUTO_UNLOCK = 'computer_use.auto_unlock';
const POINTER_SPEED = 'computer_use.pointer_speed';
const YIELD_ON_INPUT = 'computer_use.yield_on_input';
const FAST_MODEL = 'feature_models.computer_use_fast';
const FALLBACK_QUEUE_ENABLED = 'computer_use.fallback_queue_enabled';
const FALLBACK_QUEUE = 'computer_use.fallback_queue';
const QUOTA_GUARD_ENABLED = 'computer_use.quota_guard_enabled';
const QUOTA_PAUSE_PERCENT = 'computer_use.quota_pause_percent';
const SESSION_BUDGET_MINUTES = 'computer_use.session_budget_minutes';
const CUSTOM_RULES = 'computer_use.custom_rules';
const CUSTOM_RULES_REVISION = 'computer_use.custom_rules_revision';
const SYMBOLIC_HOTKEYS = 'computer_use.symbolic_hotkeys_enabled';
const TEXT_EVENT_DELAY_MS = 'computer_use.text_event_delay_ms';
const COMPANION_ENABLED = 'computer_use.companion_enabled';
const KEEP_ACTIVE_ON_HIDE = 'computer_use.keep_active_on_hide';
const REVIEW_RECORDING_ENABLED = 'computer_use.review_recording_enabled';
const REVIEW_RECORDING_DIR = 'computer_use.review_recording_dir';
const REVIEW_RECORDING_RETENTION_MIN = 'computer_use.review_recording_retention_min';
const REVIEW_RECORDING_MAX_MB = 'computer_use.review_recording_max_mb';
const DIAGNOSTICS_HUD_ENABLED = 'computer_use.diagnostics_hud_enabled';
const DRAWING_TRACE_ENABLED = 'computer_use.drawing_trace_enabled';
const COMPANION_MODEL_SPEED = 'computer_use.companion_model_speed';
const COMPANION_DEFAULT_INPUT = 'computer_use.companion_default_input';
const COMPANION_VOICE_REPLY = 'computer_use.companion_voice_reply';
const COMPANION_AUTO_VOICE = 'computer_use.companion_auto_voice';
const COMPANION_SOUND_CUE = 'computer_use.companion_sound_cue';
const COMPANION_TTS_SUMMARY = 'computer_use.companion_tts_summary';
const COMPANION_FOCUS_LOCK = 'computer_use.companion_focus_lock';
const COMPANION_CURSOR_STYLE = 'computer_use.companion_cursor_style';
const SOFT_YIELD_POINTER_MS = 'computer_use.soft_yield_pointer_ms';
const SOFT_YIELD_KEYBOARD_MS = 'computer_use.soft_yield_keyboard_ms';
const SOFT_YIELD_CLICK_MS = 'computer_use.soft_yield_click_ms';
const COMPANION_DISPLAY_ID = 'computer_use.companion_display_id';
const COMPANION_CAPTURE_QUALITY = 'computer_use.companion_capture_quality';
const COMPANION_WAVEFORM_PRESET = 'computer_use.companion_waveform_preset';
const COMPANION_VOICE_SPEED = 'computer_use.companion_voice_speed';
const COMPANION_VOICE_NAME = 'computer_use.companion_voice_name';
const COMPANION_NOTES_ALWAYS_ON_TOP = 'computer_use.companion_notes_always_on_top';
const COMPANION_ONBOARDING_COMPLETED = 'computer_use.companion_onboarding_completed';
const COMPANION_ALLOW_MODEL_SEE_UI = 'computer_use.companion_allow_model_see_ui';
const COMPANION_HALO_BRIGHTEN_MS = 'computer_use.companion_halo_brighten_ms';
const COMPANION_HALO_DIM_MS = 'computer_use.companion_halo_dim_ms';
const COMPANION_WAVEFORM_FALL_SPEED = 'computer_use.companion_waveform_fall_speed';
const COMPANION_CAPTURE_FPS = 'computer_use.companion_capture_fps';

export type CompanionModelSpeed = 'fast' | 'balanced' | 'deliberate';
export const DEFAULT_COMPANION_MODEL_SPEED: CompanionModelSpeed = 'fast';
export type CompanionDefaultInput = 'voice' | 'text';
export const DEFAULT_COMPANION_DEFAULT_INPUT: CompanionDefaultInput = 'voice';
export type CompanionCursorStyleSetting = 'companion' | 'system' | 'black' | 'cua' | 'clickEffects';
export type CompanionCaptureQualitySetting = 'fast' | 'balanced' | 'high';
export type CompanionWaveformPresetSetting = 'calm' | 'balanced' | 'reactive' | 'vivid';
const COMPANION_MODEL_SPEEDS = new Set<CompanionModelSpeed>(['fast', 'balanced', 'deliberate']);
const COMPANION_DEFAULT_INPUTS = new Set<CompanionDefaultInput>(['voice', 'text']);
const COMPANION_CURSOR_STYLES = new Set<CompanionCursorStyleSetting>(['companion', 'system', 'black', 'cua', 'clickEffects']);
const COMPANION_CAPTURE_QUALITIES = new Set<CompanionCaptureQualitySetting>(['fast', 'balanced', 'high']);
const COMPANION_WAVEFORM_PRESETS = new Set<CompanionWaveformPresetSetting>(['calm', 'balanced', 'reactive', 'vivid']);

export const DEFAULT_COMPUTER_USE_TEXT_EVENT_DELAY_MS = 0.25;
export const MAX_COMPUTER_USE_TEXT_EVENT_DELAY_MS = 50;

export const DEFAULT_COMPUTER_USE_ALLOWED_APP = 'app:self';
export type ComputerUsePointerSpeed = 'slow' | 'medium' | 'fast';
export const DEFAULT_COMPUTER_USE_POINTER_SPEED: ComputerUsePointerSpeed = 'fast';
export type ComputerUseQuotaPausePercent = 0 | 30 | 50 | 70;
export const DEFAULT_COMPUTER_USE_QUOTA_PAUSE_PERCENT: ComputerUseQuotaPausePercent = 50;
export const DEFAULT_COMPUTER_USE_SESSION_BUDGET_MINUTES = 30;
export const COMPUTER_USE_FALLBACK_QUEUE_MAX = 5;
export const COMPUTER_USE_CUSTOM_RULES_MAX_BYTES = 32 * 1024;
const POINTER_SPEEDS = new Set<ComputerUsePointerSpeed>(['slow', 'medium', 'fast']);
const QUOTA_PAUSE_PERCENTS = new Set<ComputerUseQuotaPausePercent>([0, 30, 50, 70]);
type ObjectValue = Record<string, unknown>;

export interface ComputerUseSettings {
  enabled: boolean;
  availableOnThisPlatform: boolean;
  allowedApps: string[];
  deniedApps: string[];
  /** True while an admin-provisioned managed policy blocks Computer Use entirely. */
  managedDisabled: boolean;
  /** Cursor movement and drag pacing preset for pointer actions. */
  pointerSpeed: ComputerUsePointerSpeed;
  /** Pause unlocked screen control when physical keyboard or mouse input is detected. */
  yieldOnInput: boolean;
  /** Optional source-qualified fast-track model (`source:modelId`), or `''` for main model. */
  fastModel: string;
  /** Explicit opt-in for automatic cross-model fallback when the active source hits quota limits. */
  fallbackQueueEnabled: boolean;
  /** Ordered list of user-approved fallback models (`source:modelId`, max 5). */
  fallbackQueue: string[];
  /** Enable periodic quota monitoring and protection prompts during Computer Use. */
  quotaGuardEnabled: boolean;
  /** First-crossing pause threshold (`0` disables auto-pause, keeping notices only). */
  quotaPausePercent: ComputerUseQuotaPausePercent;
  /** Local elapsed-minutes budget used for API sources that do not expose live quota windows. */
  sessionBudgetMinutes: number;
  /** User-authored Computer Use custom rules injected once per session or revision. */
  customRules: string;
  /** UTF-8 byte length of `customRules` (capped at 32 KiB). */
  customRulesBytes: number;
  /** Monotonic revision incremented on every custom rules update or reset. */
  customRulesRevision: number;
  /** Independent Screen Companion toggle (floating companion bar & read-only screen guide). */
  companionEnabled: boolean;
  /** Keep active Computer Use turns running when the floating Quick Input bar hides (default true). */
  keepActiveOnHide: boolean;
  /** Opt-in session review recording archive (default false). */
  reviewRecordingEnabled: boolean;
  /** Optional custom directory for session review archives (empty uses default under configRoot). */
  reviewRecordingDir: string;
  /** Rolling age retention in minutes for completed review archives (10..1440). */
  reviewRecordingRetentionMinutes: number;
  /** Rolling disk budget in MiB for review archives (25..2048). */
  reviewRecordingMaxMb: number;
  /** Developer toggle for the click-through floating diagnostics HUD (default false). */
  diagnosticsHudEnabled: boolean;
  /** Developer toggle for persisting screen guide drawing traces to disk (default false). */
  drawingTraceEnabled: boolean;
  /** Dedicated Screen Companion model reasoning speed tier within the current source (default fast). */
  companionModelSpeed: CompanionModelSpeed;
  /** Default Screen Companion input mode when summoned (default voice). */
  companionDefaultInput: CompanionDefaultInput;
  /** Speak Screen Companion replies aloud by default (default false). */
  companionVoiceReply: boolean;
  /** Auto-start microphone listening when Screen Companion opens in voice mode (default true). */
  companionAutoVoice: boolean;
  /** Play subtle audio cue tones for listening/completion states (default true). */
  companionSoundCue: boolean;
  /** Speak a brief completion summary aloud after Screen Companion finishes (default false). */
  companionTtsSummary: boolean;
  /** Keep foreground target app focused during passive island background updates (default true). */
  companionFocusLock: boolean;
  /** Independent AI visual cursor treatment (default companion). */
  companionCursorStyle: CompanionCursorStyleSetting;
  /** Soft-yield quiet period in ms for physical pointer movement (0..5000, default 0). */
  softYieldPointerMs: number;
  /** Soft-yield quiet period in ms for physical keyboard input (0..6000, default 0). */
  softYieldKeyboardMs: number;
  /** Soft-yield quiet period in ms for physical mouse clicks (0..6000, default 0). */
  softYieldClickMs: number;
  /** Preferred target display ID (`'auto'` follows pointer display). */
  companionDisplayId: string;
  /** Observation screenshot capture quality preset (default fast). */
  companionCaptureQuality: CompanionCaptureQualitySetting;
  /** Realtime 12-band FFT waveform responsiveness preset (default balanced). */
  companionWaveformPreset: CompanionWaveformPresetSetting;
  /** Spoken response cadence multiplier (0.8..1.5, default 1.0). */
  companionVoiceSpeed: number;
  /** Local system speech synthesis voice name (`""` follows system default). */
  companionVoiceName: string;
  /** Pin the standalone Screen Companion notes window always on top (default true). */
  companionNotesAlwaysOnTop: boolean;
  /** Whether the 4-step interactive Screen Companion onboarding practice has been completed. */
  companionOnboardingCompleted: boolean;
  /** Opt-in: allow model observation screenshots to include companion overlay UI (default false). */
  companionAllowModelSeeUi: boolean;
  /** Island ambient halo brighten ramp duration in ms (50..1000, default 220). */
  companionHaloBrightenMs: number;
  /** Island ambient halo dim ramp duration in ms (100..2000, default 480). */
  companionHaloDimMs: number;
  /** 12-band FFT waveform fall/decay speed (0.05..1.0, default 0.32). */
  companionWaveformFallSpeed: number;
  /** Target capture / review frame rate in FPS (1..60, default 30). */
  companionCaptureFps: number;
}
export interface ComputerUseApp {
  input: string;
  name?: string;
  bundleId?: string;
  path?: string;
  pid?: number;
  windowTitle?: string;
}
export interface ComputerUseApprovalContext {
  /** The host authenticates this identity before invoking a connector tool. */
  sessionId: string;
  signal: AbortSignal;
  /** The tool whose call triggered the approval question; recorded in the usage ledger. */
  toolName?: string;
  elicit(request: ObjectValue, signal: AbortSignal): Promise<unknown>;
}
export interface ComputerUseOperation {
  readonly resourceId: string;
  readonly operationId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly app: Readonly<ComputerUseApp>;
  readonly signal: AbortSignal;
}
export interface ComputerUsePolicyDependencies {
  configRoot: string;
  /** Report the actual loaded backend; platform names alone do not prove availability. */
  availability(): { available: boolean; error?: string };
  /** Reconcile the host-managed MCP server after a durable enabled-state write. */
  enabledChanged(enabled: boolean, signal: AbortSignal): Promise<void>;
  loginPassword?: ComputerUsePasswordStore;
  taskScope?(sessionId: string): ComputerUseTaskScope | undefined;
  /** Admin-provisioned enterprise policy; absent means no organization management. */
  managedPolicy?(): ManagedPolicySnapshot;
  /** Local usage ledger; approvals are recorded through this sink when present. */
  telemetry?: ComputerUseTelemetrySink;
}
export interface ComputerUseTaskScope { active: boolean; apps: string[] }
export interface ComputerUsePasswordStore {
  available(): boolean;
  hasPassword(signal: AbortSignal): Promise<boolean>;
  prompt(signal: AbortSignal): Promise<{ cancelled: boolean; created: boolean; discard(): Promise<void> }>;
  remove(signal: AbortSignal): Promise<void>;
}
interface Owner {
  resourceId: string;
  generation: number;
  closing: boolean;
  policy: string;
  approvals: Set<string>;
  controllers: Set<AbortController>;
  pending: Set<Promise<unknown>>;
  leases: Set<ComputerUseOperation>;
  taskRestricted: boolean;
}
interface LeaseState {
  owner: Owner;
  controller: AbortController;
  policy: string;
  taskScope: string;
  dispose(): void;
}

/**
 * System UI and authentication surfaces that are never operated, plus the
 * native helper itself. These are platform facts about macOS system processes.
 */
export const COMPUTER_USE_SAFETY_FORBIDDEN_BUNDLE_IDS: readonly string[] = [
  'com.klaus.computer-use-helper',
  'com.apple.WindowManager',
  'com.apple.controlcenter',
  'com.apple.dock',
  'com.apple.notificationcenterui',
  'com.apple.UserNotificationCenter',
  'com.apple.LocalAuthentication.UIAgent',
  'com.apple.LocalAuthenticationRemoteService',
  'com.apple.SecurityAgent',
];
/** Governance refusal wording; pinned by the governance contract vectors. */
export const COMPUTER_USE_GOVERNANCE_MESSAGES = {
  organizationDisabled: "Computer Use is blocked by your organization's policy.",
  organizationBlockedApp: (app: string) => `Computer Use is blocked from using the app '${app}' by your organization's policy.`,
  safetyForbiddenApp: (app: string) => `Computer Use is not allowed to use the app '${app}' for safety reasons.`,
};
/** Safety refusal matches bundle identities, including an explicit `bundle:` selector. */
export function computerUseSafetyForbidden(app: { input: string; bundleId?: string }): boolean {
  const targets = [app.bundleId, app.input.replace(/^bundle:/i, '')]
    .filter((value): value is string => !!value).map(normalizeComputerUseApp);
  return COMPUTER_USE_SAFETY_FORBIDDEN_BUNDLE_IDS.some(id => targets.includes(normalizeComputerUseApp(id)));
}
function record(value: unknown): ObjectValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Computer Use arguments must be an object');
  return value as ObjectValue;
}
function appString(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || value.includes('\0')) throw new Error(`${label} must be a non-empty app name or identifier`);
  return value.trim();
}
export function normalizeComputerUseApp(value: string): string {
  return value.trim().replace(/[\\/]+$/, '').toLowerCase();
}
function sameSelfPath(actual: string, expected: string, platform: NodeJS.Platform): boolean {
  const normalize = (value: string) => {
    const path = value.replace(/[\\/]+$/, '');
    return platform === 'win32' ? path.replace(/^\\\\\?\\/, '').toLowerCase() : path;
  };
  return normalize(actual) === normalize(expected);
}
export function computerUseSelfAppMatches(app: ComputerUseApp, executable: string, platform: NodeJS.Platform, edition: Pick<DesktopEdition, 'application' | 'productName'> = currentDesktopEdition()): boolean {
  const ownPath = platform === 'darwin' ? executable.replace(/\/Contents\/MacOS\/[^/]+$/, '') : executable;
  return !!app.path && sameSelfPath(app.path, ownPath, platform)
    && (platform === 'darwin' ? app.bundleId === edition.application : app.name === edition.productName);
}
export function computerUseAppMatches(app: ComputerUseApp, entries: readonly string[]): boolean {
  const targets = [app.input, app.name, app.bundleId, app.path].filter((value): value is string => !!value).map(normalizeComputerUseApp).filter(Boolean);
  return entries.some(entry => {
    const rule = entry.trim().toLowerCase();
    if (rule === DEFAULT_COMPUTER_USE_ALLOWED_APP)
      return computerUseSelfAppMatches(app, realpathSync.native(process.execPath), process.platform);
    if (rule.startsWith('bundle:')) return !!app.bundleId && normalizeComputerUseApp(app.bundleId) === normalizeComputerUseApp(entry.slice(7));
    if (rule.startsWith('path:')) return !!app.path && exactPath(app.path, entry.slice(5));
    if (rule.startsWith('name:')) return !!app.name && normalizeComputerUseApp(app.name) === normalizeComputerUseApp(entry.slice(5));
    const needle = normalizeComputerUseApp(entry);
    return !!needle && targets.some(target => target.includes(needle));
  });
}
function exactPath(actual: string, expected: string): boolean {
  const canonical = (value: string) => { try { return realpathSync.native(value); } catch { return value; } };
  return sameSelfPath(canonical(actual), expected, process.platform);
}
/** Task grants use only complete bundle identifiers or canonical paths, never broad names. */
export function computerUseTaskAppMatches(app: ComputerUseApp, entries: readonly string[]): boolean {
  return entries.some(entry => entry.startsWith('bundle:')
    ? !!app.bundleId && app.bundleId.toLowerCase() === entry.slice(7).toLowerCase()
    : entry.startsWith('path:') && !!app.path && exactPath(app.path, entry.slice(5)));
}
/** Klaus itself in any loaded edition, its helpers, or this exact process; friend tasks may never operate it. */
export function isHostProductApp(app: ComputerUseApp): boolean {
  const executable = realpathSync.native(process.execPath);
  const application = process.platform === 'darwin' ? executable.replace(/\/Contents\/MacOS\/[^/]+$/, '') : executable;
  const bundle = app.bundleId?.toLowerCase(), input = app.input.toLowerCase();
  // Every loaded edition, its helpers and its nested bundles are the host product.
  const editions = Object.values(loadedDesktopEditions());
  return app.pid === process.pid
    || editions.some(edition => {
      const application = edition.application.toLowerCase();
      return bundle === application || bundle?.startsWith(application + '.') === true || bundle === edition.helperApplication.toLowerCase()
        || input === edition.productName.toLowerCase() || input === edition.executableName.toLowerCase() || input === application;
    })
    || !!app.path && (exactPath(app.path, application) || exactPath(app.path, executable))
    || (isAbsolute(app.input) || win32.isAbsolute(app.input)) && (exactPath(app.input, application) || exactPath(app.input, executable));
}
function list(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error(`${label} must be an array of app names`);
  if (value.length > 4096) throw new Error(`${label} exceeds the app policy limit`);
  const result: string[] = [];
  for (const item of value as string[]) {
    if (item.length > 4096 || item.includes('\0')) throw new Error(`${label} contains an invalid app name`);
    const text = item.trim();
    if (text && !result.includes(text)) result.push(text);
  }
  return result;
}
function read(db: DatabaseSync, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return undefined;
  if (typeof row.value !== 'string') throw new Error(`Computer Use setting ${key} is not readable text`);
  return row.value;
}
function readList(db: DatabaseSync, key: string): string[] {
  const raw = read(db, key);
  if (raw === undefined) return [];
  try { return list(JSON.parse(raw), key); }
  catch { throw new Error(`Computer Use policy ${key} is unreadable; app access is blocked until it is repaired`); }
}
export function parseComputerUsePointerSpeed(raw: unknown): ComputerUsePointerSpeed {
  if (typeof raw === 'string') {
    const normalized = raw.trim().toLowerCase() as ComputerUsePointerSpeed;
    if (POINTER_SPEEDS.has(normalized)) return normalized;
  }
  return DEFAULT_COMPUTER_USE_POINTER_SPEED;
}
function readPointerSpeed(db: DatabaseSync): ComputerUsePointerSpeed {
  try { return parseComputerUsePointerSpeed(read(db, POINTER_SPEED)); }
  catch { return DEFAULT_COMPUTER_USE_POINTER_SPEED; }
}
function readCompanionModelSpeed(db: DatabaseSync): CompanionModelSpeed {
  try {
    const raw = (read(db, COMPANION_MODEL_SPEED) ?? '').trim().toLowerCase() as CompanionModelSpeed;
    return COMPANION_MODEL_SPEEDS.has(raw) ? raw : DEFAULT_COMPANION_MODEL_SPEED;
  } catch { return DEFAULT_COMPANION_MODEL_SPEED; }
}
function readCompanionDefaultInput(db: DatabaseSync): CompanionDefaultInput {
  try {
    const raw = (read(db, COMPANION_DEFAULT_INPUT) ?? '').trim().toLowerCase() as CompanionDefaultInput;
    return COMPANION_DEFAULT_INPUTS.has(raw) ? raw : DEFAULT_COMPANION_DEFAULT_INPUT;
  } catch { return DEFAULT_COMPANION_DEFAULT_INPUT; }
}
function readYieldOnInput(db: DatabaseSync): boolean {
  try { return read(db, YIELD_ON_INPUT) !== '0'; }
  catch { return true; }
}
function readFastModel(db: DatabaseSync): string {
  try {
    const raw = (read(db, FAST_MODEL) ?? '').trim();
    if (!raw || raw === 'off' || raw === 'unset') return '';
    const ref = qualifiedModelReference(raw);
    return ref ? `${ref.source}:${ref.modelId}` : '';
  } catch {
    return '';
  }
}
function readFallbackQueueEnabled(db: DatabaseSync): boolean {
  try { return read(db, FALLBACK_QUEUE_ENABLED) === '1'; }
  catch { return false; }
}
function readFallbackQueue(db: DatabaseSync): string[] {
  try {
    const raw = read(db, FALLBACK_QUEUE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const out: string[] = [];
    for (const item of parsed) {
      if (typeof item !== 'string') continue;
      const ref = qualifiedModelReference(item.trim());
      if (!ref) continue;
      const canonical = `${ref.source}:${ref.modelId}`;
      if (!out.includes(canonical)) out.push(canonical);
      if (out.length >= COMPUTER_USE_FALLBACK_QUEUE_MAX) break;
    }
    return out;
  } catch {
    return [];
  }
}
function readQuotaGuardEnabled(db: DatabaseSync): boolean {
  try { return read(db, QUOTA_GUARD_ENABLED) !== '0'; }
  catch { return true; }
}
function hasExplicitQuotaGuardConfig(db: DatabaseSync): boolean {
  try {
    return read(db, QUOTA_GUARD_ENABLED) !== undefined
      || read(db, QUOTA_PAUSE_PERCENT) !== undefined
      || read(db, SESSION_BUDGET_MINUTES) !== undefined;
  } catch {
    return false;
  }
}
function readQuotaPausePercent(db: DatabaseSync): ComputerUseQuotaPausePercent {
  try {
    const parsed = Number(read(db, QUOTA_PAUSE_PERCENT));
    if (Number.isInteger(parsed) && QUOTA_PAUSE_PERCENTS.has(parsed as ComputerUseQuotaPausePercent)) {
      return parsed as ComputerUseQuotaPausePercent;
    }
  } catch { /* fall through */ }
  return DEFAULT_COMPUTER_USE_QUOTA_PAUSE_PERCENT;
}
function readSessionBudgetMinutes(db: DatabaseSync): number {
  try {
    const parsed = Number(read(db, SESSION_BUDGET_MINUTES));
    if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 240) return parsed;
  } catch { /* fall through */ }
  return DEFAULT_COMPUTER_USE_SESSION_BUDGET_MINUTES;
}
function readCustomRules(db: DatabaseSync): string {
  try {
    const raw = read(db, CUSTOM_RULES) ?? '';
    return Buffer.byteLength(raw, 'utf8') <= COMPUTER_USE_CUSTOM_RULES_MAX_BYTES ? raw : '';
  } catch {
    return '';
  }
}
function readCustomRulesRevision(db: DatabaseSync): number {
  try {
    const parsed = Number(read(db, CUSTOM_RULES_REVISION));
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
  } catch {
    return 0;
  }
}
function readBoolFlag(db: DatabaseSync, key: string, defaultValue: boolean): boolean {
  try {
    const raw = read(db, key);
    if (raw === '1' || raw === 'true') return true;
    if (raw === '0' || raw === 'false') return false;
    return defaultValue;
  } catch {
    return defaultValue;
  }
}
function readClampedInt(db: DatabaseSync, key: string, fallback: number, min: number, max: number): number {
  try {
    const parsed = Number(read(db, key));
    return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.round(parsed))) : fallback;
  } catch {
    return fallback;
  }
}
function validateFallbackQueue(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('fallbackQueue must be an array of source:model references');
  if (value.length > COMPUTER_USE_FALLBACK_QUEUE_MAX) {
    throw new Error(`fallbackQueue accepts at most ${COMPUTER_USE_FALLBACK_QUEUE_MAX} models`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') throw new Error('Each fallbackQueue entry must be a source:model string');
    const ref = qualifiedModelReference(item.trim());
    if (!ref) throw new Error(`Invalid fallback model reference: ${item}`);
    const canonical = `${ref.source}:${ref.modelId}`;
    if (!result.includes(canonical)) result.push(canonical);
  }
  return result;
}
function write(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try { const result = operation(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function policyIdentity(settings: ComputerUseSettings): string {
  return JSON.stringify([settings.enabled, settings.allowedApps, settings.deniedApps, settings.managedDisabled]);
}
function identity(app: ComputerUseApp): string {
  if (app.bundleId) return `bundle:${normalizeComputerUseApp(app.bundleId)}`;
  if (app.path) return `path:${normalizeComputerUseApp(app.path)}`;
  if (app.pid) return `pid:${app.pid}`;
  return `input:${normalizeComputerUseApp(app.input)}`;
}
function validatedApp(input: ComputerUseApp): ComputerUseApp {
  const app: ComputerUseApp = { input: appString(input.input, 'app') };
  for (const key of ['name', 'bundleId', 'path'] as const) if (input[key] !== undefined) app[key] = appString(input[key], key);
  if (typeof input.windowTitle === 'string' && input.windowTitle.trim()) {
    app.windowTitle = input.windowTitle.slice(0, 1024);
  }
  if (input.pid !== undefined) {
    if (!Number.isSafeInteger(input.pid) || input.pid <= 0 || input.pid > 0x7fffffff) throw new Error('Invalid Computer Use process identity');
    app.pid = input.pid;
  }
  return app;
}

/** Standing policy and approval ownership only; this module never activates or inspects an app. */
export class ComputerUsePolicyService {
  private readonly owners = new Map<string, Owner>();
  private readonly companionSessions = new Set<string>();
  private readonly leases = new WeakMap<ComputerUseOperation, LeaseState>();
  private readonly mutations = new Set<Promise<unknown>>();
  private readonly mutationControllers = new Set<AbortController>();
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private generation = 0;
  private passwordController?: AbortController;
  private passwordRevision = 0;
  private closed = false;
  constructor(private readonly deps: ComputerUsePolicyDependencies) {}
  markCompanionSession(sessionId: string): void {
    if (sessionId) this.companionSessions.add(sessionId);
  }
  unmarkCompanionSession(sessionId: string): void {
    this.companionSessions.delete(sessionId);
  }
  isCompanionSession(sessionId: string): boolean {
    return this.companionSessions.has(sessionId);
  }

  /** Foreground hints can arrive before a turn has a session owner. */
  canShareForeground(app: ComputerUseApp): boolean {
    if (this.closed || computerUseSafetyForbidden(app) || evaluatePrivacyProtection(app)) return false;
    const managed = this.managed();
    if (this.managedBlocksEverything(managed) ||
        (managed.status === 'active' && computerUseAppMatches(app, managed.policy.blockedApps))) return false;
    try {
      return withSettingsDb(this.deps.configRoot, db => !computerUseAppMatches(app, readList(db, DENIED)));
    } catch { return false; }
  }

  private managed(): ManagedPolicySnapshot {
    try { return this.deps.managedPolicy?.() ?? { status: 'absent' }; }
    catch { return { status: 'unreadable', error: MANAGED_COMPUTER_USE_UNREADABLE }; }
  }
  private managedBlocksEverything(managed: ManagedPolicySnapshot): boolean {
    return managed.status === 'unreadable' || (managed.status === 'active' && !managed.policy.computerUseEnabled);
  }
  /** The organization-policy refusal wording for the current managed snapshot, if it blocks. */
  private managedRefusal(managed: ManagedPolicySnapshot): string | undefined {
    if (managed.status === 'unreadable') return managed.error;
    if (managed.status === 'active' && !managed.policy.computerUseEnabled) return COMPUTER_USE_GOVERNANCE_MESSAGES.organizationDisabled;
    return undefined;
  }
  private settings(db: DatabaseSync): ComputerUseSettings {
    const enabled = read(db, ENABLED);
    // Saved entries waive the app question; they never restrict other local apps.
    const allowedApps = readList(db, ALLOWED);
    const managed = this.managed();
    const managedDisabled = this.managedBlocksEverything(managed);
    const customRules = readCustomRules(db);
    const cuEnabled = enabled !== '0' && !managedDisabled;
    const rawCompanion = read(db, COMPANION_ENABLED);
    // When Screen Companion has not been toggled explicitly, default it to follow
    // the Computer Use toggle so legacy profiles and existing disable semantics
    // stay intact; once written explicitly it is fully independent.
    const companionEnabled = managedDisabled
      ? false
      : rawCompanion === undefined
        ? cuEnabled
        : (rawCompanion === '1' || rawCompanion === 'true');
    return {
      enabled: cuEnabled,
      availableOnThisPlatform: this.deps.availability().available,
      allowedApps,
      deniedApps: readList(db, DENIED),
      managedDisabled,
      pointerSpeed: readPointerSpeed(db),
      yieldOnInput: readYieldOnInput(db),
      fastModel: readFastModel(db),
      fallbackQueueEnabled: readFallbackQueueEnabled(db),
      fallbackQueue: readFallbackQueue(db),
      quotaGuardEnabled: readQuotaGuardEnabled(db),
      quotaPausePercent: readQuotaPausePercent(db),
      sessionBudgetMinutes: readSessionBudgetMinutes(db),
      customRules,
      customRulesBytes: Buffer.byteLength(customRules, 'utf8'),
      customRulesRevision: readCustomRulesRevision(db),
      companionEnabled,
      keepActiveOnHide: readBoolFlag(db, KEEP_ACTIVE_ON_HIDE, true),
      reviewRecordingEnabled: readBoolFlag(db, REVIEW_RECORDING_ENABLED, false),
      reviewRecordingDir: (read(db, REVIEW_RECORDING_DIR) ?? '').trim(),
      reviewRecordingRetentionMinutes: readClampedInt(db, REVIEW_RECORDING_RETENTION_MIN, 60, 10, 1440),
      reviewRecordingMaxMb: readClampedInt(db, REVIEW_RECORDING_MAX_MB, 250, 25, 2048),
      diagnosticsHudEnabled: readBoolFlag(db, DIAGNOSTICS_HUD_ENABLED, false),
      drawingTraceEnabled: readBoolFlag(db, DRAWING_TRACE_ENABLED, false),
      companionModelSpeed: readCompanionModelSpeed(db),
      companionDefaultInput: readCompanionDefaultInput(db),
      companionVoiceReply: readBoolFlag(db, COMPANION_VOICE_REPLY, false),
      companionAutoVoice: readBoolFlag(db, COMPANION_AUTO_VOICE, true),
      companionSoundCue: readBoolFlag(db, COMPANION_SOUND_CUE, true),
      companionTtsSummary: readBoolFlag(db, COMPANION_TTS_SUMMARY, false),
      companionFocusLock: readBoolFlag(db, COMPANION_FOCUS_LOCK, true),
      companionCursorStyle: (() => {
        const raw = read(db, COMPANION_CURSOR_STYLE);
        return raw && COMPANION_CURSOR_STYLES.has(raw as CompanionCursorStyleSetting) ? raw as CompanionCursorStyleSetting : 'companion';
      })(),
      softYieldPointerMs: readClampedInt(db, SOFT_YIELD_POINTER_MS, 0, 0, 5000),
      softYieldKeyboardMs: readClampedInt(db, SOFT_YIELD_KEYBOARD_MS, 0, 0, 6000),
      softYieldClickMs: readClampedInt(db, SOFT_YIELD_CLICK_MS, 0, 0, 6000),
      companionDisplayId: (read(db, COMPANION_DISPLAY_ID) ?? 'auto').trim() || 'auto',
      companionCaptureQuality: (() => {
        const raw = read(db, COMPANION_CAPTURE_QUALITY);
        return raw && COMPANION_CAPTURE_QUALITIES.has(raw as CompanionCaptureQualitySetting) ? raw as CompanionCaptureQualitySetting : 'fast';
      })(),
      companionWaveformPreset: (() => {
        const raw = read(db, COMPANION_WAVEFORM_PRESET);
        return raw && COMPANION_WAVEFORM_PRESETS.has(raw as CompanionWaveformPresetSetting) ? raw as CompanionWaveformPresetSetting : 'balanced';
      })(),
      companionVoiceSpeed: (() => {
        const parsed = Number(read(db, COMPANION_VOICE_SPEED));
        return Number.isFinite(parsed) ? Math.max(0.8, Math.min(1.5, Math.round(parsed * 20) / 20)) : 1.0;
      })(),
      companionVoiceName: sanitizeCompanionVoiceName(read(db, COMPANION_VOICE_NAME)),
      companionNotesAlwaysOnTop: readBoolFlag(db, COMPANION_NOTES_ALWAYS_ON_TOP, true),
      companionOnboardingCompleted: readBoolFlag(db, COMPANION_ONBOARDING_COMPLETED, false),
      companionAllowModelSeeUi: readBoolFlag(db, COMPANION_ALLOW_MODEL_SEE_UI, false),
      companionHaloBrightenMs: readClampedInt(db, COMPANION_HALO_BRIGHTEN_MS, 220, 50, 1000),
      companionHaloDimMs: readClampedInt(db, COMPANION_HALO_DIM_MS, 480, 100, 2000),
      companionWaveformFallSpeed: (() => {
        const raw = read(db, COMPANION_WAVEFORM_FALL_SPEED);
        const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
        return Number.isFinite(parsed) ? Math.max(0.05, Math.min(1.0, Math.round(parsed * 100) / 100)) : 0.32;
      })(),
      companionCaptureFps: readClampedInt(db, COMPANION_CAPTURE_FPS, 30, 1, 60),
    };
  }
  get(): ComputerUseSettings { return withSettingsDb(this.deps.configRoot, db => this.settings(db)); }
  pointerSpeed(): ComputerUsePointerSpeed {
    if (this.closed) return DEFAULT_COMPUTER_USE_POINTER_SPEED;
    return withSettingsDb(this.deps.configRoot, db => readPointerSpeed(db));
  }
  yieldOnInputEnabled(): boolean {
    if (this.closed) return true;
    return withSettingsDb(this.deps.configRoot, db => readYieldOnInput(db));
  }
  customRulesSnapshot(): { text: string; bytes: number; revision: number } {
    if (this.closed) return { text: '', bytes: 0, revision: 0 };
    return withSettingsDb(this.deps.configRoot, db => {
      const text = readCustomRules(db);
      return { text, bytes: Buffer.byteLength(text, 'utf8'), revision: readCustomRulesRevision(db) };
    });
  }
  quotaGuardSnapshot(options?: { companionSession?: boolean }): QuotaGuardPolicySnapshot {
    const companionSession = options?.companionSession === true;
    if (this.closed) {
      return {
        quotaGuardEnabled: !companionSession,
        quotaPausePercent: DEFAULT_COMPUTER_USE_QUOTA_PAUSE_PERCENT,
        sessionBudgetMinutes: DEFAULT_COMPUTER_USE_SESSION_BUDGET_MINUTES,
        fallbackQueueEnabled: false,
        fallbackQueue: [],
      };
    }
    return withSettingsDb(this.deps.configRoot, db => ({
      quotaGuardEnabled: companionSession
        ? (hasExplicitQuotaGuardConfig(db) && readQuotaGuardEnabled(db))
        : readQuotaGuardEnabled(db),
      quotaPausePercent: readQuotaPausePercent(db),
      sessionBudgetMinutes: readSessionBudgetMinutes(db),
      fallbackQueueEnabled: readFallbackQueueEnabled(db),
      fallbackQueue: readFallbackQueue(db),
    }));
  }
  taskScope(sessionId: string): ComputerUseTaskScope | undefined {
    const owner = this.owners.get(sessionId);
    const invalid = (error: unknown): never => {
      if (owner) {
        owner.taskRestricted = true; owner.approvals.clear();
        for (const controller of owner.controllers) controller.abort(new Error('Computer Use task authorization is invalid'));
      }
      throw error;
    };
    let scope: ComputerUseTaskScope | undefined;
    try { scope = this.deps.taskScope?.(sessionId); } catch (error) { return invalid(error); }
    if (scope === undefined) return owner?.taskRestricted ? { active: false, apps: [] } : undefined;
    if (owner) owner.taskRestricted = true;
    try {
      if (!scope || typeof scope.active !== 'boolean' || !Array.isArray(scope.apps) || scope.apps.length > 4096) throw new Error('Computer Use task scope is invalid');
      const apps = [...new Set(scope.apps.map(app => {
        const value = appString(app, 'Task application selector');
        if (value.startsWith('bundle:') && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value.slice(7))) return value;
        if (value.startsWith('path:') && (isAbsolute(value.slice(5)) || win32.isAbsolute(value.slice(5)))) return value;
        throw new Error('Computer Use task apps require exact bundle or path selectors');
      }))].sort();
      return { active: scope.active, apps };
    } catch (error) { return invalid(error); }
  }
  taskScopeIdentity(sessionId: string): string { return JSON.stringify(this.taskScope(sessionId) ?? null); }
  sessionSettings(sessionId: string): ComputerUseSettings {
    const scope = this.taskScope(sessionId);
    if (!scope) return this.get();
    return withSettingsDb(this.deps.configRoot, db => {
      const managedDisabled = this.managedBlocksEverything(this.managed());
      const customRules = readCustomRules(db);
      return {
        enabled: scope.active && scope.apps.length > 0 && !managedDisabled,
        availableOnThisPlatform: this.deps.availability().available,
        allowedApps: scope.apps,
        deniedApps: readList(db, DENIED),
        managedDisabled,
        pointerSpeed: readPointerSpeed(db),
        yieldOnInput: readYieldOnInput(db),
        fastModel: readFastModel(db),
        fallbackQueueEnabled: readFallbackQueueEnabled(db),
        fallbackQueue: readFallbackQueue(db),
        quotaGuardEnabled: readQuotaGuardEnabled(db),
        quotaPausePercent: readQuotaPausePercent(db),
        sessionBudgetMinutes: readSessionBudgetMinutes(db),
        customRules,
        customRulesBytes: Buffer.byteLength(customRules, 'utf8'),
        customRulesRevision: readCustomRulesRevision(db),
        companionEnabled: false,
        keepActiveOnHide: readBoolFlag(db, KEEP_ACTIVE_ON_HIDE, true),
        reviewRecordingEnabled: readBoolFlag(db, REVIEW_RECORDING_ENABLED, false),
        reviewRecordingDir: (read(db, REVIEW_RECORDING_DIR) ?? '').trim(),
        reviewRecordingRetentionMinutes: readClampedInt(db, REVIEW_RECORDING_RETENTION_MIN, 60, 10, 1440),
        reviewRecordingMaxMb: readClampedInt(db, REVIEW_RECORDING_MAX_MB, 250, 25, 2048),
        diagnosticsHudEnabled: readBoolFlag(db, DIAGNOSTICS_HUD_ENABLED, false),
        drawingTraceEnabled: readBoolFlag(db, DRAWING_TRACE_ENABLED, false),
        companionModelSpeed: readCompanionModelSpeed(db),
        companionDefaultInput: readCompanionDefaultInput(db),
        companionVoiceReply: readBoolFlag(db, COMPANION_VOICE_REPLY, false),
        companionAutoVoice: readBoolFlag(db, COMPANION_AUTO_VOICE, true),
        companionSoundCue: readBoolFlag(db, COMPANION_SOUND_CUE, true),
        companionTtsSummary: readBoolFlag(db, COMPANION_TTS_SUMMARY, false),
        companionFocusLock: readBoolFlag(db, COMPANION_FOCUS_LOCK, true),
        companionCursorStyle: (() => {
          const raw = read(db, COMPANION_CURSOR_STYLE);
          return raw && COMPANION_CURSOR_STYLES.has(raw as CompanionCursorStyleSetting) ? raw as CompanionCursorStyleSetting : 'companion';
        })(),
        softYieldPointerMs: readClampedInt(db, SOFT_YIELD_POINTER_MS, 0, 0, 5000),
        softYieldKeyboardMs: readClampedInt(db, SOFT_YIELD_KEYBOARD_MS, 0, 0, 6000),
        softYieldClickMs: readClampedInt(db, SOFT_YIELD_CLICK_MS, 0, 0, 6000),
        companionDisplayId: (read(db, COMPANION_DISPLAY_ID) ?? 'auto').trim() || 'auto',
        companionCaptureQuality: (() => {
          const raw = read(db, COMPANION_CAPTURE_QUALITY);
          return raw && COMPANION_CAPTURE_QUALITIES.has(raw as CompanionCaptureQualitySetting) ? raw as CompanionCaptureQualitySetting : 'fast';
        })(),
        companionWaveformPreset: (() => {
          const raw = read(db, COMPANION_WAVEFORM_PRESET);
          return raw && COMPANION_WAVEFORM_PRESETS.has(raw as CompanionWaveformPresetSetting) ? raw as CompanionWaveformPresetSetting : 'balanced';
        })(),
        companionVoiceSpeed: (() => {
          const parsed = Number(read(db, COMPANION_VOICE_SPEED));
          return Number.isFinite(parsed) ? Math.max(0.8, Math.min(1.5, Math.round(parsed * 20) / 20)) : 1.0;
        })(),
        companionVoiceName: sanitizeCompanionVoiceName(read(db, COMPANION_VOICE_NAME)),
        companionNotesAlwaysOnTop: readBoolFlag(db, COMPANION_NOTES_ALWAYS_ON_TOP, true),
        companionOnboardingCompleted: readBoolFlag(db, COMPANION_ONBOARDING_COMPLETED, false),
        companionAllowModelSeeUi: readBoolFlag(db, COMPANION_ALLOW_MODEL_SEE_UI, false),
        companionHaloBrightenMs: readClampedInt(db, COMPANION_HALO_BRIGHTEN_MS, 220, 50, 1000),
        companionHaloDimMs: readClampedInt(db, COMPANION_HALO_DIM_MS, 480, 100, 2000),
        companionWaveformFallSpeed: (() => {
          const raw = read(db, COMPANION_WAVEFORM_FALL_SPEED);
          const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
          return Number.isFinite(parsed) ? Math.max(0.05, Math.min(1.0, Math.round(parsed * 100) / 100)) : 0.32;
        })(),
        companionCaptureFps: readClampedInt(db, COMPANION_CAPTURE_FPS, 30, 1, 60),
      };
    });
  }
  guardSession(sessionId: string): ComputerUseSettings { this.owner(sessionId); return this.availableSettings(sessionId); }
  /**
   * Read-only Screen Companion session guard: allows desktop observation and
   * screen guides when either Computer Use or Screen Companion is enabled, while
   * still enforcing organization kill switches and platform availability.
   */
  guardCompanionSession(sessionId: string): ComputerUseSettings {
    this.owner(sessionId);
    const settings = this.sessionSettings(sessionId);
    const refusal = this.managedRefusal(this.managed());
    if (refusal) throw new Error(refusal);
    if (!settings.enabled && !settings.companionEnabled) {
      throw new Error(this.taskScope(sessionId) ? 'Computer Use task authorization is inactive or has no approved applications' : 'Screen Companion and Computer Use are disabled');
    }
    if (!settings.availableOnThisPlatform) throw new Error(this.deps.availability().error ?? 'Computer Use is unavailable on this platform');
    return settings;
  }
  assertTaskScopeCurrent(sessionId: string, expected: string): void {
    const owner = this.owner(sessionId);
    if (this.taskScopeIdentity(sessionId) !== expected) {
      owner.approvals.clear();
      for (const controller of owner.controllers) controller.abort(new Error('Computer Use task authorization changed'));
      throw new Error('Computer Use task authorization changed');
    }
    if (owner.taskRestricted) this.guardSession(sessionId);
  }
  guardResolvedApp(sessionId: string, app: ComputerUseApp): void { this.enforce(validatedApp(app), this.guardSession(sessionId), sessionId); }
  async describeSessionPolicy(sessionId: string, signal: AbortSignal): Promise<string> {
    const scope = this.taskScope(sessionId);
    if (!scope) return this.describePolicy(signal);
    signal.throwIfAborted(); this.guardSession(sessionId);
    return `Task-authorized applications: ${scope.apps.join(', ')}\nAccess is limited to this task. Lock-screen auto-unlock: disabled.`;
  }
  autoUnlockEnabled(): boolean { return !this.closed && withSettingsDb(this.deps.configRoot, db => read(db, AUTO_UNLOCK) === '1'); }
  symbolicHotkeysEnabled(): boolean {
    if (this.closed) return false;
    return withSettingsDb(this.deps.configRoot, db => read(db, SYMBOLIC_HOTKEYS) === '1');
  }
  setSymbolicHotkeysEnabled(payload: unknown): Promise<{ ok: true; enabled: boolean }> {
    const enabled = record(payload).enabled;
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        write(db, SYMBOLIC_HOTKEYS, enabled ? '1' : '0');
      }));
      return { ok: true as const, enabled };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  textEventDelayMs(): number {
    if (this.closed) return DEFAULT_COMPUTER_USE_TEXT_EVENT_DELAY_MS;
    return withSettingsDb(this.deps.configRoot, db => {
      const raw = read(db, TEXT_EVENT_DELAY_MS);
      if (raw === undefined) return DEFAULT_COMPUTER_USE_TEXT_EVENT_DELAY_MS;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_COMPUTER_USE_TEXT_EVENT_DELAY_MS) {
        return DEFAULT_COMPUTER_USE_TEXT_EVENT_DELAY_MS;
      }
      return parsed;
    });
  }
  setTextEventDelayMs(payload: unknown): Promise<{ ok: true; textEventDelayMs: number }> {
    const value = record(payload).textEventDelayMs;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > MAX_COMPUTER_USE_TEXT_EVENT_DELAY_MS) {
      throw new Error(`textEventDelayMs must be a finite number between 0 and ${MAX_COMPUTER_USE_TEXT_EVENT_DELAY_MS}`);
    }
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        write(db, TEXT_EVENT_DELAY_MS, String(value));
      }));
      return { ok: true as const, textEventDelayMs: value };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setEnabled(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const enabled = record(payload).enabled;
    if (typeof enabled !== 'boolean') throw new Error('enabled must be a boolean');
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (!enabled) { this.passwordRevision++; this.passwordController?.abort(new Error('Computer Use was disabled')); }
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(async () => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      // An organization policy wins over the local preference: enabling is refused outright.
      const managed = this.managed(), refusal = enabled ? this.managedRefusal(managed) : undefined;
      if (refusal) return { ok: false, settings: this.get(), error: refusal };
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        write(db, ENABLED, enabled ? '1' : '0'); return this.settings(db);
      }));
      this.invalidateApprovals(settings);
      const controller = new AbortController(); this.mutationControllers.add(controller);
      try {
        await this.deps.enabledChanged(enabled, controller.signal);
        if (controller.signal.aborted) throw new Error('Computer Use runtime update was cancelled');
        return { ok: true, settings };
      } catch (error) {
        return { ok: false, settings, error: `Computer Use preference was saved, but runtime synchronization failed: ${String(error)}` };
      } finally { this.mutationControllers.delete(controller); }
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setPointerSpeed(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const raw = record(payload).pointerSpeed;
    if (typeof raw !== 'string' || !POINTER_SPEEDS.has(raw as ComputerUsePointerSpeed)) {
      throw new Error('pointerSpeed must be slow, medium, or fast');
    }
    const speed = raw as ComputerUsePointerSpeed;
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        write(db, POINTER_SPEED, speed);
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setYieldOnInput(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const enabled = record(payload).yieldOnInput;
    if (typeof enabled !== 'boolean') throw new Error('yieldOnInput must be a boolean');
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        write(db, YIELD_ON_INPUT, enabled ? '1' : '0');
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setRouting(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const value = record(payload);
    if (this.closed) throw new Error('Computer Use policy service is closed');
    let nextFastModel: string | undefined;
    if (value.fastModel !== undefined) {
      if (typeof value.fastModel !== 'string') throw new Error('fastModel must be a string');
      const trimmed = value.fastModel.trim();
      if (!trimmed || trimmed === 'off' || trimmed === 'unset') {
        nextFastModel = '';
      } else {
        const ref = qualifiedModelReference(trimmed);
        if (!ref) throw new Error(`Invalid fast-track model reference: ${trimmed}`);
        nextFastModel = `${ref.source}:${ref.modelId}`;
      }
    }
    let nextQueueEnabled: boolean | undefined;
    if (value.fallbackQueueEnabled !== undefined) {
      if (typeof value.fallbackQueueEnabled !== 'boolean') throw new Error('fallbackQueueEnabled must be a boolean');
      nextQueueEnabled = value.fallbackQueueEnabled;
    }
    let nextQueue: string[] | undefined;
    if (value.fallbackQueue !== undefined) {
      nextQueue = validateFallbackQueue(value.fallbackQueue);
    }
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        if (nextFastModel !== undefined) write(db, FAST_MODEL, nextFastModel);
        if (nextQueueEnabled !== undefined) write(db, FALLBACK_QUEUE_ENABLED, nextQueueEnabled ? '1' : '0');
        if (nextQueue !== undefined) write(db, FALLBACK_QUEUE, JSON.stringify(nextQueue));
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setQuotaGuard(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const value = record(payload);
    if (this.closed) throw new Error('Computer Use policy service is closed');
    let nextEnabled: boolean | undefined;
    if (value.enabled !== undefined) {
      if (typeof value.enabled !== 'boolean') throw new Error('enabled must be a boolean');
      nextEnabled = value.enabled;
    }
    let nextPausePercent: ComputerUseQuotaPausePercent | undefined;
    if (value.pausePercent !== undefined) {
      const parsed = Number(value.pausePercent);
      if (!Number.isInteger(parsed) || !QUOTA_PAUSE_PERCENTS.has(parsed as ComputerUseQuotaPausePercent)) {
        throw new Error('pausePercent must be 0, 30, 50, or 70');
      }
      nextPausePercent = parsed as ComputerUseQuotaPausePercent;
    }
    let nextBudgetMinutes: number | undefined;
    if (value.sessionBudgetMinutes !== undefined) {
      const parsed = Number(value.sessionBudgetMinutes);
      if (!Number.isInteger(parsed) || parsed < 5 || parsed > 240) {
        throw new Error('sessionBudgetMinutes must be an integer between 5 and 240');
      }
      nextBudgetMinutes = parsed;
    }
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        if (nextEnabled !== undefined) write(db, QUOTA_GUARD_ENABLED, nextEnabled ? '1' : '0');
        if (nextPausePercent !== undefined) write(db, QUOTA_PAUSE_PERCENT, String(nextPausePercent));
        if (nextBudgetMinutes !== undefined) write(db, SESSION_BUDGET_MINUTES, String(nextBudgetMinutes));
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setCustomRules(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    const value = record(payload);
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (typeof value.text !== 'string') throw new Error('text must be a string');
    const bytes = Buffer.byteLength(value.text, 'utf8');
    if (bytes > COMPUTER_USE_CUSTOM_RULES_MAX_BYTES) {
      throw new IpcHandlerError(
        'CUSTOM_RULES_TOO_LARGE',
        `Custom Computer Use rules exceed the ${COMPUTER_USE_CUSTOM_RULES_MAX_BYTES}-byte limit (${bytes} bytes)`,
      );
    }
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const text = value.text;
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        const nextRevision = readCustomRulesRevision(db) + 1;
        write(db, CUSTOM_RULES, text);
        write(db, CUSTOM_RULES_REVISION, String(nextRevision));
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  resetCustomRules(): Promise<{ ok: boolean; settings: ComputerUseSettings; error?: string }> {
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        const nextRevision = readCustomRulesRevision(db) + 1;
        write(db, CUSTOM_RULES, '');
        write(db, CUSTOM_RULES_REVISION, String(nextRevision));
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  setWorkspaceOptions(payload: unknown): Promise<{ ok: boolean; settings: ComputerUseSettings }> {
    const value = record(payload);
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const task = this.mutationQueue.then(() => {
      if (this.closed) throw new Error('Computer Use policy service is closed');
      const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        if (typeof value.companionEnabled === 'boolean') write(db, COMPANION_ENABLED, value.companionEnabled ? '1' : '0');
        if (typeof value.keepActiveOnHide === 'boolean') write(db, KEEP_ACTIVE_ON_HIDE, value.keepActiveOnHide ? '1' : '0');
        if (typeof value.reviewRecordingEnabled === 'boolean') write(db, REVIEW_RECORDING_ENABLED, value.reviewRecordingEnabled ? '1' : '0');
        if (typeof value.reviewRecordingDir === 'string') write(db, REVIEW_RECORDING_DIR, value.reviewRecordingDir.trim().slice(0, 1024));
        if (typeof value.reviewRecordingRetentionMinutes === 'number' && Number.isFinite(value.reviewRecordingRetentionMinutes)) {
          write(db, REVIEW_RECORDING_RETENTION_MIN, String(Math.max(10, Math.min(1440, Math.round(value.reviewRecordingRetentionMinutes)))));
        }
        if (typeof value.reviewRecordingMaxMb === 'number' && Number.isFinite(value.reviewRecordingMaxMb)) {
          write(db, REVIEW_RECORDING_MAX_MB, String(Math.max(25, Math.min(2048, Math.round(value.reviewRecordingMaxMb)))));
        }
        if (typeof value.diagnosticsHudEnabled === 'boolean') write(db, DIAGNOSTICS_HUD_ENABLED, value.diagnosticsHudEnabled ? '1' : '0');
        if (typeof value.drawingTraceEnabled === 'boolean') write(db, DRAWING_TRACE_ENABLED, value.drawingTraceEnabled ? '1' : '0');
        if (typeof value.companionModelSpeed === 'string' && COMPANION_MODEL_SPEEDS.has(value.companionModelSpeed as CompanionModelSpeed)) {
          write(db, COMPANION_MODEL_SPEED, value.companionModelSpeed);
        }
        if (typeof value.companionDefaultInput === 'string' && COMPANION_DEFAULT_INPUTS.has(value.companionDefaultInput as CompanionDefaultInput)) {
          write(db, COMPANION_DEFAULT_INPUT, value.companionDefaultInput);
        } else if (typeof value.companionAutoVoice === 'boolean') {
          write(db, COMPANION_DEFAULT_INPUT, value.companionAutoVoice ? 'voice' : 'text');
        }
        if (typeof value.companionVoiceReply === 'boolean') write(db, COMPANION_VOICE_REPLY, value.companionVoiceReply ? '1' : '0');
        if (typeof value.companionAutoVoice === 'boolean') write(db, COMPANION_AUTO_VOICE, value.companionAutoVoice ? '1' : '0');
        if (typeof value.companionSoundCue === 'boolean') write(db, COMPANION_SOUND_CUE, value.companionSoundCue ? '1' : '0');
        if (typeof value.companionTtsSummary === 'boolean') write(db, COMPANION_TTS_SUMMARY, value.companionTtsSummary ? '1' : '0');
        if (typeof value.companionFocusLock === 'boolean') write(db, COMPANION_FOCUS_LOCK, value.companionFocusLock ? '1' : '0');
        if (typeof value.companionCursorStyle === 'string' && COMPANION_CURSOR_STYLES.has(value.companionCursorStyle as CompanionCursorStyleSetting)) {
          write(db, COMPANION_CURSOR_STYLE, value.companionCursorStyle);
        }
        if (typeof value.softYieldPointerMs === 'number' && Number.isFinite(value.softYieldPointerMs)) {
          write(db, SOFT_YIELD_POINTER_MS, String(Math.max(0, Math.min(5000, Math.round(value.softYieldPointerMs)))));
        }
        if (typeof value.softYieldKeyboardMs === 'number' && Number.isFinite(value.softYieldKeyboardMs)) {
          write(db, SOFT_YIELD_KEYBOARD_MS, String(Math.max(0, Math.min(6000, Math.round(value.softYieldKeyboardMs)))));
        }
        if (typeof value.softYieldClickMs === 'number' && Number.isFinite(value.softYieldClickMs)) {
          write(db, SOFT_YIELD_CLICK_MS, String(Math.max(0, Math.min(6000, Math.round(value.softYieldClickMs)))));
        }
        if (typeof value.companionDisplayId === 'string') {
          write(db, COMPANION_DISPLAY_ID, value.companionDisplayId.trim().slice(0, 64) || 'auto');
        }
        if (typeof value.companionCaptureQuality === 'string' && COMPANION_CAPTURE_QUALITIES.has(value.companionCaptureQuality as CompanionCaptureQualitySetting)) {
          write(db, COMPANION_CAPTURE_QUALITY, value.companionCaptureQuality);
        }
        if (typeof value.companionWaveformPreset === 'string' && COMPANION_WAVEFORM_PRESETS.has(value.companionWaveformPreset as CompanionWaveformPresetSetting)) {
          write(db, COMPANION_WAVEFORM_PRESET, value.companionWaveformPreset);
        }
        if (typeof value.companionVoiceSpeed === 'number' && Number.isFinite(value.companionVoiceSpeed)) {
          write(db, COMPANION_VOICE_SPEED, String(Math.max(0.8, Math.min(1.5, Math.round(value.companionVoiceSpeed * 20) / 20))));
        }
        if (typeof value.companionVoiceName === 'string') {
          write(db, COMPANION_VOICE_NAME, sanitizeCompanionVoiceName(value.companionVoiceName));
        }
        if (typeof value.companionNotesAlwaysOnTop === 'boolean') write(db, COMPANION_NOTES_ALWAYS_ON_TOP, value.companionNotesAlwaysOnTop ? '1' : '0');
        if (typeof value.companionOnboardingCompleted === 'boolean') write(db, COMPANION_ONBOARDING_COMPLETED, value.companionOnboardingCompleted ? '1' : '0');
        if (typeof value.companionAllowModelSeeUi === 'boolean') write(db, COMPANION_ALLOW_MODEL_SEE_UI, value.companionAllowModelSeeUi ? '1' : '0');
        if (typeof value.companionHaloBrightenMs === 'number' && Number.isFinite(value.companionHaloBrightenMs)) {
          write(db, COMPANION_HALO_BRIGHTEN_MS, String(Math.max(50, Math.min(1000, Math.round(value.companionHaloBrightenMs)))));
        }
        if (typeof value.companionHaloDimMs === 'number' && Number.isFinite(value.companionHaloDimMs)) {
          write(db, COMPANION_HALO_DIM_MS, String(Math.max(100, Math.min(2000, Math.round(value.companionHaloDimMs)))));
        }
        if (typeof value.companionWaveformFallSpeed === 'number' && Number.isFinite(value.companionWaveformFallSpeed)) {
          write(db, COMPANION_WAVEFORM_FALL_SPEED, String(Math.max(0.05, Math.min(1.0, Math.round(value.companionWaveformFallSpeed * 100) / 100))));
        }
        if (typeof value.companionCaptureFps === 'number' && Number.isFinite(value.companionCaptureFps)) {
          write(db, COMPANION_CAPTURE_FPS, String(Math.max(1, Math.min(60, Math.round(value.companionCaptureFps)))));
        }
        return this.settings(db);
      }));
      return { ok: true, settings };
    });
    this.mutationQueue = task.catch(() => {});
    this.mutations.add(task);
    void task.finally(() => this.mutations.delete(task)).catch(() => {});
    return task;
  }
  addAllowedApp(payload: unknown): { ok: true; settings: ComputerUseSettings } {
    if (this.closed) throw new Error('Computer Use policy service is closed');
    const app = appString(record(payload).app, 'app');
    if (computerUseSafetyForbidden({ input: app })) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.safetyForbiddenApp(app));
    const privacy = evaluatePrivacyProtection({ input: app });
    if (privacy) throw new Error(privacy.reason);
    const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
      const current = this.settings(db);
      if (!current.allowedApps.includes(app)) current.allowedApps.push(app);
      if (current.allowedApps.length > 4096) throw new Error('Computer Use app policy limit exceeded');
      write(db, ALLOWED, JSON.stringify(current.allowedApps)); return this.settings(db);
    }));
    this.invalidateApprovals(settings); return { ok: true, settings };
  }
  removeAllowedApp(payload: unknown): { ok: true; settings: ComputerUseSettings } {
    if (this.closed) throw new Error('Computer Use policy service is closed');
    const app = appString(record(payload).app, 'app');
    const settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
      const current = this.settings(db);
      write(db, ALLOWED, JSON.stringify(current.allowedApps.filter(entry => entry !== app)));
      return this.settings(db);
    }));
    this.invalidateApprovals(settings);
    return { ok: true, settings };
  }
  /** The connector policy tool passes snake_case fields; omitted/null fields leave lists alone. */
  setAppPolicy(payload: unknown, signal: AbortSignal = new AbortController().signal): Promise<{ ok: true; settings: ComputerUseSettings; notes: string[] }> {
    if (this.closed) throw new Error('Computer Use policy service is closed');
    const value = record(payload);
    for (const key of Object.keys(value)) if (!['blocked_apps', 'always_allowed_apps', 'restricted_to_apps', 'auto_unlock'].includes(key)) throw new Error(`Unknown Computer Use policy field: ${key}`);
    if (value.always_allowed_apps != null && value.restricted_to_apps != null) throw new Error('Supply only one saved app list');
    const unlock = value.auto_unlock == null ? undefined : value.auto_unlock;
    if (unlock !== undefined && typeof unlock !== 'boolean') throw new Error('auto_unlock must be true or false');
    if (unlock !== undefined && !this.deps.loginPassword?.available()) throw new Error('Lock-screen auto-unlock is macOS-only and requires the current native helper');
    const blocked = value.blocked_apps == null ? undefined : list(value.blocked_apps, 'blocked_apps');
    // Accept the old wire member for in-flight sessions; saved entries now waive approval.
    const rawAllowed = value.always_allowed_apps ?? value.restricted_to_apps;
    const allowed = rawAllowed == null ? undefined : list(rawAllowed, 'always_allowed_apps');
    if (allowed !== undefined) {
      for (const entry of allowed) {
        if (computerUseSafetyForbidden({ input: entry })) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.safetyForbiddenApp(entry));
        const privacy = evaluatePrivacyProtection({ input: entry });
        if (privacy) throw new Error(privacy.reason);
      }
    }
    signal.throwIfAborted();
    if (this.mutations.size >= 32) throw new Error('Computer Use settings update queue is full');
    const revision = unlock === undefined ? undefined : ++this.passwordRevision;
    if (unlock !== undefined) this.passwordController?.abort(new Error(unlock ? 'Auto-unlock configuration changed' : 'Auto-unlock was disarmed'));
    const controller = new AbortController(), abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
    this.mutationControllers.add(controller);
    const check = () => {
      controller.signal.throwIfAborted(); if (this.closed) throw new Error('Computer Use policy service is closed');
      if (revision !== undefined && revision !== this.passwordRevision) throw new Error('Auto-unlock update was superseded');
    };
    const task = this.mutationQueue.then(async () => {
      check(); const notes: string[] = [];
      let settings = withSettingsDb(this.deps.configRoot, db => transaction(db, () => {
        if (blocked !== undefined) write(db, DENIED, JSON.stringify(blocked));
        if (allowed !== undefined) write(db, ALLOWED, JSON.stringify(allowed));
        return this.settings(db);
      }));
      if (blocked !== undefined || allowed !== undefined) { this.invalidateApprovals(settings); notes.push('App policy updated.'); }
      if (unlock !== undefined) {
        const store = this.deps.loginPassword!; this.passwordController = controller;
        if (!unlock) {
          check(); withSettingsDb(this.deps.configRoot, db => write(db, AUTO_UNLOCK, '0'));
          this.invalidateApprovals(settings, true);
          await store.remove(controller.signal); check();
          notes.push('Auto-unlock disarmed, and the stored login password was deleted.');
        } else {
          const existing = await store.hasPassword(controller.signal); check();
          const receipt = existing ? undefined : await store.prompt(controller.signal);
          let armed = false;
          try {
            check();
            if (receipt?.cancelled) notes.push('The user cancelled the password dialog, so the auto-unlock preference was left unchanged.');
            else {
              withSettingsDb(this.deps.configRoot, db => write(db, AUTO_UNLOCK, '1')); armed = true;
              this.invalidateApprovals(settings, true);
              notes.push(existing || !receipt?.created ? 'Auto-unlock armed with the password already in the keychain.'
                : 'Auto-unlock armed; the user typed the login password into a native dialog and it went straight to the keychain.');
            }
          } finally { if (!armed && receipt?.created) await receipt.discard(); }
        }
      }
      check(); settings = this.get(); if (!notes.length) notes.push('Nothing to change; the policy is unchanged.');
      return { ok: true as const, settings, notes };
    }).finally(() => {
      if (this.passwordController === controller) this.passwordController = undefined;
      signal.removeEventListener('abort', abort); this.mutationControllers.delete(controller); this.mutations.delete(task);
    });
    this.mutationQueue = task.catch(() => {}); this.mutations.add(task); return task;
  }
  async describePolicy(signal: AbortSignal = new AbortController().signal): Promise<string> {
    signal.throwIfAborted();
    const store = this.deps.loginPassword;
    const hasPassword = store?.available() ? await store.hasPassword(signal).catch(() => undefined) : undefined;
    signal.throwIfAborted();
    return withSettingsDb(this.deps.configRoot, db => {
      const settings = this.settings(db);
      const armed = read(db, AUTO_UNLOCK) === '1';
      const managed = this.managed();
      const organization = managed.status === 'unreadable' ? `Organization policy: ${managed.error}`
        : managed.status === 'active' && !managed.policy.computerUseEnabled ? `Organization policy: ${COMPUTER_USE_GOVERNANCE_MESSAGES.organizationDisabled}`
          : managed.status === 'active' && managed.policy.blockedApps.length ? `Organization-blocked apps (never operated): ${managed.policy.blockedApps.join(', ')}` : '';
      const unlock = !store?.available() ? 'unavailable on this platform or with this native helper'
        : !armed ? 'off' : hasPassword === true ? 'armed, login password stored in the keychain'
          : hasPassword === false ? 'armed but no login password is stored, so a locked screen still asks the user'
            : 'armed but login password presence could not be confirmed, so a locked screen may still ask the user';
      return `${organization ? `${organization}\n` : ''}Blocked apps (never operated): ${settings.deniedApps.join(', ') || 'none'}\n` +
        `Always-allowed apps (skip the app question): ${settings.allowedApps.join(', ') || 'none'}\n` +
        `Other local apps may be used after approval. Saved app entries do not restrict access to other apps.\n` +
        `Pointer speed: ${settings.pointerSpeed}\n` +
        `Pause on user input: ${settings.yieldOnInput ? 'enabled' : 'disabled'}\n` +
        `Lock-screen auto-unlock: ${unlock}`;
    });
  }
  private invalidateApprovals(settings: ComputerUseSettings, force = false): void {
    for (const [sessionId, owner] of this.owners) {
      let policy: string;
      try { policy = policyIdentity(owner.taskRestricted ? this.sessionSettings(sessionId) : settings); }
      catch { policy = 'invalid'; }
      owner.approvals.clear(); owner.policy = '';
      for (const lease of owner.leases) {
        const state = this.leases.get(lease);
        if (state && (force && !owner.taskRestricted || state.policy !== policy)) state.controller.abort(new Error('Computer Use policy changed'));
      }
    }
  }
  attachSession(sessionId: string): void {
    appString(sessionId, 'sessionId');
    if (this.closed) throw new Error('Computer Use policy service is closed');
    if (this.owners.has(sessionId)) throw new Error('Previous Computer Use session owner must finish detaching');
    if (this.owners.size >= 256) throw new Error('Computer Use session capacity exceeded');
    this.owners.set(sessionId, { resourceId: randomUUID(), generation: ++this.generation, closing: false,
      approvals: new Set(), policy: '', controllers: new Set(), pending: new Set(), leases: new Set(), taskRestricted: this.taskScope(sessionId) !== undefined });
  }
  /** This preflight precedes even a non-activating native metadata lookup. */
  guardInput(sessionId: string, input: string): void {
    this.owner(sessionId);
    const app = { input: appString(input, 'app') };
    const settings = this.isCompanionSession(sessionId)
      ? this.guardCompanionSession(sessionId)
      : this.availableSettings(sessionId);
    if (computerUseSafetyForbidden(app)) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.safetyForbiddenApp(app.input));
    const managed = this.managed();
    if (managed.status === 'active' && computerUseAppMatches(app, managed.policy.blockedApps)) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.organizationBlockedApp(app.input));
    if (this.taskScope(sessionId) && isHostProductApp(app)) throw new Error('Friend tasks cannot operate Klaus or the host process');
    if (computerUseAppMatches(app, settings.deniedApps)) throw new Error(`Computer Use is blocked for app: ${app.input}`);
    const privacy = evaluatePrivacyProtection(app);
    if (privacy) throw new Error(privacy.reason);
  }
  private owner(sessionId: string): Owner {
    const owner = this.owners.get(sessionId);
    if (this.closed || !owner || owner.closing) throw new Error('Computer Use session owner is unavailable');
    return owner;
  }
  private availableSettings(sessionId: string): ComputerUseSettings {
    const settings = this.sessionSettings(sessionId);
    const refusal = this.managedRefusal(this.managed());
    if (refusal) throw new Error(refusal);
    if (!settings.enabled) throw new Error(this.taskScope(sessionId) ? 'Computer Use task authorization is inactive or has no approved applications' : 'Computer Use is disabled');
    if (!settings.availableOnThisPlatform) throw new Error(this.deps.availability().error ?? 'Computer Use is unavailable on this platform');
    return settings;
  }
  private enforce(app: ComputerUseApp, settings: ComputerUseSettings, sessionId: string): void {
    const label = app.name || app.input;
    if (computerUseSafetyForbidden(app)) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.safetyForbiddenApp(label));
    const managed = this.managed();
    if (managed.status === 'active' && computerUseAppMatches(app, managed.policy.blockedApps)) throw new Error(COMPUTER_USE_GOVERNANCE_MESSAGES.organizationBlockedApp(label));
    if (computerUseAppMatches(app, settings.deniedApps)) throw new Error(`Computer Use is blocked for app: ${label}`);
    const privacy = evaluatePrivacyProtection(app);
    if (privacy) throw new Error(privacy.reason);
    const scoped = this.taskScope(sessionId) !== undefined;
    if (scoped && isHostProductApp(app)) throw new Error('Friend tasks cannot operate Klaus or the host process');
    if (scoped && !computerUseTaskAppMatches(app, settings.allowedApps)) throw new Error(`Computer Use is only allowed for configured apps. Blocked app: ${label}`);
  }
  /** Resolve metadata without activation first, then approve the exact resolved app. */
  approve(input: ComputerUseApp, context: ComputerUseApprovalContext): Promise<ComputerUseOperation> {
    const app = validatedApp(input), owner = this.owner(context.sessionId);
    const taskScope = this.taskScopeIdentity(context.sessionId);
    if (context.signal.aborted) return Promise.reject(new Error('Computer Use operation was cancelled'));
    if (owner.controllers.size >= 32 || [...this.owners.values()].reduce((sum, value) => sum + value.controllers.size, 0) >= 256) throw new Error('Computer Use operation capacity exceeded');
    const controller = new AbortController(); owner.controllers.add(controller);
    const abort = () => controller.abort(context.signal.reason); context.signal.addEventListener('abort', abort, { once: true });
    const dispose = () => { context.signal.removeEventListener('abort', abort); owner.controllers.delete(controller); };
    let retained = false;
    const task = Promise.resolve().then(async () => {
      const check = () => {
        if (controller.signal.aborted || this.owner(context.sessionId) !== owner) throw new Error('Computer Use operation was cancelled');
        this.assertTaskScopeCurrent(context.sessionId, taskScope);
        const settings = this.availableSettings(context.sessionId); this.enforce(app, settings, context.sessionId);
        const key = policyIdentity(settings);
        if (owner.policy !== key) { owner.policy = key; owner.approvals.clear(); }
        return settings;
      };
      let settings = check();
      const key = identity(app);
      const isCompanion = this.companionSessions.has(context.sessionId);
      if (!owner.taskRestricted && !isCompanion && !owner.approvals.has(key) && !computerUseAppMatches(app, settings.allowedApps)) {
        const approval = { app: app.input, ...(app.bundleId ? { bundleIdentifier: app.bundleId } : {}),
          ...(context.toolName ? { toolName: context.toolName } : {}), sessionId: context.sessionId };
        this.deps.telemetry?.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.appApprovalRequested, ...approval });
        let response: ObjectValue;
        try {
          response = record(await context.elicit({
            _meta: { persist: ['always'], klaus: { computerUseApp: app.input } },
            message: `Allow Klaus to use ${app.input}?`, requestedSchema: { properties: {}, type: 'object' },
          }, controller.signal));
        } catch (error) {
          this.deps.telemetry?.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.appApprovalResolved, approvalResult: 'cancelled', ...approval });
          throw error;
        }
        const accepted = response.action === 'accept';
        this.deps.telemetry?.record({ event: COMPUTER_USE_TELEMETRY_EVENTS.appApprovalResolved,
          approvalResult: accepted ? 'accepted' : typeof response.action === 'string' && response.action ? response.action : 'declined', ...approval });
        settings = check();
        if (!accepted) throw new Error(`Computer Use access to ${app.input} was ${typeof response.action === 'string' ? response.action : 'cancelled'}`);
      }
      settings = check();
      owner.approvals.add(key);
      if (owner.approvals.size > 256) owner.approvals.delete(owner.approvals.values().next().value!);
      const lease: ComputerUseOperation = Object.freeze({ resourceId: owner.resourceId, operationId: randomUUID(),
        sessionId: context.sessionId, generation: owner.generation, app: Object.freeze(app), signal: controller.signal });
      this.leases.set(lease, { owner, controller, policy: policyIdentity(settings), taskScope, dispose });
      owner.leases.add(lease); retained = true;
      return lease;
    }).finally(() => { owner.pending.delete(task); if (!retained) dispose(); });
    owner.pending.add(task); return task;
  }
  /** Check immediately before each native action and again after every awaited native result. */
  assertCurrent(lease: ComputerUseOperation): void {
    const state = this.leases.get(lease);
    if (!state || state.controller.signal.aborted || this.owner(lease.sessionId) !== state.owner) throw new Error('Computer Use operation lease is unavailable');
    this.assertTaskScopeCurrent(lease.sessionId, state.taskScope);
    const settings = this.availableSettings(lease.sessionId); this.enforce(lease.app, settings, lease.sessionId);
    if (policyIdentity(settings) !== state.policy) throw new Error('Computer Use policy changed; request fresh app state before continuing');
  }
  /** Only release after the actual native work and any entered callbacks have settled. */
  release(lease: ComputerUseOperation): void {
    const state = this.leases.get(lease); if (!state) return;
    this.leases.delete(lease); state.owner.leases.delete(lease); state.dispose();
  }
  async detachSession(sessionId: string, deadlineMs = 5000): Promise<{ complete: boolean }> {
    const owner = this.owners.get(sessionId); if (!owner) return { complete: true };
    owner.closing = true; owner.approvals.clear();
    for (const controller of owner.controllers) controller.abort(new Error('Computer Use session detached'));
    const deadline = performance.now() + Math.max(0, Math.min(30_000, Number.isFinite(deadlineMs) ? deadlineMs : 5000));
    while ((owner.pending.size || owner.leases.size) && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    const complete = !owner.pending.size && !owner.leases.size;
    if (complete && this.owners.get(sessionId) === owner) this.owners.delete(sessionId);
    return { complete };
  }
  async close(deadlineMs = 5000): Promise<{ complete: boolean }> {
    this.closed = true;
    const duration = Math.max(0, Math.min(30_000, Number.isFinite(deadlineMs) ? deadlineMs : 5000)), deadline = performance.now() + duration;
    for (const controller of this.mutationControllers) controller.abort(new Error('Computer Use policy service closed'));
    const owners = await Promise.all([...this.owners.keys()].map(session => this.detachSession(session, duration)));
    while (this.mutations.size && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5));
    return { complete: owners.every(owner => owner.complete) && this.mutations.size === 0 };
  }
}
