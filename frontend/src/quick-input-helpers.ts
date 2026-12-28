// Pure, testable helpers for Quick Input command history, live audio waveform
// metering, gentle voice cues, and turn-completion receipt formatting.

export const QUICK_INPUT_HISTORY_LIMIT = 20;
const HISTORY_KEY_PREFIX = 'klaus:quick-input-history:v1:';
const SOUND_MUTE_KEY = 'klaus:quick-input-sound-muted:v1';

export interface QuickInputReceiptStep {
  toolName: string;
  targetSummary?: string;
  status: string;
  durationMs: number;
}

export interface QuickInputTurnReceipt {
  sessionId: string;
  completedAt: string;
  stepCount: number;
  totalDurationMs: number;
  appName?: string;
  summaryText?: string;
  canUndo?: boolean;
  steps: QuickInputReceiptStep[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

/**
 * Bounded per-scope command history (default 20 entries) with ArrowUp / ArrowDown
 * browsing that preserves an unsent draft when returning past the newest entry.
 */
export class QuickInputHistory {
  private readonly storageKey: string;
  private entries: string[] = [];
  private cursor = -1;
  private savedDraft = '';

  constructor(
    scopeId = 'default',
    private readonly storage?: StorageLike,
    private readonly maxEntries = QUICK_INPUT_HISTORY_LIMIT,
  ) {
    const safeScope = scopeId.replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 64) || 'default';
    this.storageKey = `${HISTORY_KEY_PREFIX}${safeScope}`;
    this.load();
  }

  private load(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.entries = parsed
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .slice(0, this.maxEntries);
      }
    } catch {
      this.entries = [];
    }
  }

  private save(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.entries));
    } catch {
      // Storage quota or private mode failures must not block submission.
    }
  }

  list(): string[] {
    return this.entries.slice();
  }

  record(raw: string): void {
    const text = raw.trim();
    if (!text) return;
    this.entries = [text, ...this.entries.filter(item => item !== text)].slice(0, this.maxEntries);
    this.resetCursor();
    this.save();
  }

  resetCursor(): void {
    this.cursor = -1;
    this.savedDraft = '';
  }

  /** Step backward (older) through history; returns replacement input text or null when unchanged. */
  previous(currentDraft: string): string | null {
    if (!this.entries.length) return null;
    if (this.cursor === -1) {
      this.savedDraft = currentDraft;
      this.cursor = 0;
      return this.entries[0] ?? null;
    }
    if (this.cursor + 1 < this.entries.length) {
      this.cursor += 1;
      return this.entries[this.cursor] ?? null;
    }
    return this.entries[this.cursor] ?? null;
  }

  /** Step forward (newer) through history, restoring the original draft past index 0. */
  next(): string | null {
    if (this.cursor === -1) return null;
    if (this.cursor > 0) {
      this.cursor -= 1;
      return this.entries[this.cursor] ?? '';
    }
    const restored = this.savedDraft;
    this.resetCursor();
    return restored;
  }

  clear(): void {
    this.entries = [];
    this.resetCursor();
    try { this.storage?.removeItem?.(this.storageKey); } catch { /* ignore */ }
  }
}

/**
 * Convert `AnalyserNode.getByteTimeDomainData` (128-centered unsigned bytes)
 * into normalized 0.14..1.0 bar heights for a live microphone waveform.
 */
export function computeWaveformBars(timeDomainBytes: ArrayLike<number>, barCount = 12): number[] {
  const count = Math.max(4, Math.min(32, Math.floor(barCount)));
  const len = timeDomainBytes.length;
  if (!len) return Array.from({ length: count }, () => 0.14);
  const slice = Math.max(1, Math.floor(len / count));
  const bars: number[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * slice;
    const end = i === count - 1 ? len : Math.min(len, start + slice);
    let peak = 0;
    for (let j = start; j < end; j++) {
      const centered = Math.abs((Number(timeDomainBytes[j]) || 128) - 128) / 128;
      if (centered > peak) peak = centered;
    }
    const boosted = Math.min(1, Math.pow(peak * 2.4, 0.72));
    bars.push(Math.round(Math.max(0.14, boosted) * 100) / 100);
  }
  return bars;
}

export function readSoundMuted(storage?: StorageLike): boolean {
  try { return storage?.getItem(SOUND_MUTE_KEY) === '1'; } catch { return false; }
}

export function writeSoundMuted(muted: boolean, storage?: StorageLike): void {
  try { storage?.setItem(SOUND_MUTE_KEY, muted ? '1' : '0'); } catch { /* ignore */ }
}

export interface VoiceEndpointOptions {
  /** Normalized peak amplitude threshold (0..1) above which audio counts as speech. */
  speechThreshold?: number;
  /** Trailing silence duration in ms after speech before auto-stopping (1.2–1.5s). */
  silenceStopMs?: number;
  /** Maximum initial silence duration in ms before gently stopping with no speech. */
  noSpeechTimeoutMs?: number;
  /** Minimum cumulative speech duration in ms before trailing silence triggers stop. */
  minSpeechMs?: number;
}

export type VoiceEndpointDecision = 'continue' | 'stop-speech' | 'stop-no-speech';

/**
 * Lightweight client-side energy/silence endpoint detector (VAD) for hands-free
 * voice capture. Auto-stops after ~1.35s of trailing silence once speech is heard,
 * or gently cancels if no speech arrives within the initial timeout.
 */
export class VoiceEndpointDetector {
  private readonly speechThreshold: number;
  private readonly silenceStopMs: number;
  private readonly noSpeechTimeoutMs: number;
  private readonly minSpeechMs: number;
  private startedAtMs = 0;
  private lastSampleMs = 0;
  private speechMs = 0;
  private heardSpeech = false;
  private silenceSinceMs: number | null = null;

  constructor(options: VoiceEndpointOptions = {}) {
    this.speechThreshold = options.speechThreshold ?? 0.045;
    this.silenceStopMs = options.silenceStopMs ?? 1350;
    this.noSpeechTimeoutMs = options.noSpeechTimeoutMs ?? 5500;
    this.minSpeechMs = options.minSpeechMs ?? 180;
  }

  reset(nowMs: number): void {
    this.startedAtMs = nowMs;
    this.lastSampleMs = nowMs;
    this.speechMs = 0;
    this.heardSpeech = false;
    this.silenceSinceMs = null;
  }

  sample(timeDomainBytes: ArrayLike<number>, nowMs: number, hasTranscript = false): VoiceEndpointDecision {
    if (this.startedAtMs === 0) this.reset(nowMs);
    const dt = Math.max(0, Math.min(250, nowMs - this.lastSampleMs));
    this.lastSampleMs = nowMs;

    let peak = 0;
    for (let i = 0; i < timeDomainBytes.length; i++) {
      const amp = Math.abs((Number(timeDomainBytes[i]) || 128) - 128) / 128;
      if (amp > peak) peak = amp;
    }

    if (peak >= this.speechThreshold) {
      this.speechMs += dt > 0 ? dt : 16;
      if (this.speechMs >= this.minSpeechMs || hasTranscript) {
        this.heardSpeech = true;
      }
      this.silenceSinceMs = null;
      return 'continue';
    }

    if (hasTranscript && !this.heardSpeech) {
      this.heardSpeech = true;
    }

    if (this.heardSpeech) {
      if (this.silenceSinceMs === null) {
        this.silenceSinceMs = nowMs;
      } else if (nowMs - this.silenceSinceMs >= this.silenceStopMs) {
        return 'stop-speech';
      }
      return 'continue';
    }

    if (nowMs - this.startedAtMs >= this.noSpeechTimeoutMs) {
      return 'stop-no-speech';
    }
    return 'continue';
  }
}

export function shouldAutoSubmitVoiceTranscript(options: {
  inputWasEmptyAtStart: boolean;
  currentInputText: string;
}): boolean {
  return options.inputWasEmptyAtStart && options.currentInputText.trim().length === 0;
}

export interface AutoVoiceStartPolicy {
  companionEnabled: boolean;
  preferTextMode: boolean;
  hasDraftText: boolean;
  voiceState: 'idle' | 'starting' | 'recording' | 'transcribing';
  autoVoiceSuppressed: boolean;
}

/**
 * Determine whether summoning the Screen Companion floating bar should enter
 * hands-free voice listening immediately instead of requiring a manual click.
 */
export function shouldAutoStartCompanionVoice(params: AutoVoiceStartPolicy): boolean {
  return (
    params.companionEnabled
    && !params.preferTextMode
    && !params.hasDraftText
    && params.voiceState === 'idle'
    && !params.autoVoiceSuppressed
  );
}

export interface KeydownLike {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
}

/**
 * Return true when a keydown event represents direct text entry (or IME start)
 * that should silently cancel active auto-listening without swallowing input.
 */
export function shouldCancelVoiceOnKeydown(event: KeydownLike): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.isComposing || event.key === 'Process') return true;
  if (event.key === 'Backspace' || event.key === 'Delete') return true;
  return event.key.length === 1;
}

/**
 * Decide how to surface a voice unavailability fallback without nagging:
 * manual attempts always notify as an error, whereas auto-start falls back
 * silently to typing with at most one gentle warning notice per session.
 */
export function resolveAutoVoiceFallback(options: {
  autoStarted: boolean;
  alreadyNotified: boolean;
}): { suppressFutureAutoStart: boolean; showNotice: boolean; tone: 'warn' | 'error' } {
  if (!options.autoStarted) {
    return { suppressFutureAutoStart: false, showNotice: true, tone: 'error' };
  }
  return {
    suppressFutureAutoStart: true,
    showNotice: !options.alreadyNotified,
    tone: 'warn',
  };
}

export type IslandGlassForm = 'orb' | 'collapsed' | 'expanded';
export type CompanionInputMode = 'text' | 'voice' | 'voiceWithEditor';

const INPUT_MODE_KEY = 'klaus:screen-companion-input-mode:v1';

export function readCompanionInputMode(storage?: StorageLike): CompanionInputMode {
  try {
    const raw = storage?.getItem(INPUT_MODE_KEY);
    if (raw === 'text' || raw === 'voice' || raw === 'voiceWithEditor') return raw;
  } catch { /* ignore */ }
  return 'voiceWithEditor';
}

export function writeCompanionInputMode(mode: CompanionInputMode, storage?: StorageLike): void {
  try {
    storage?.setItem(INPUT_MODE_KEY, mode);
  } catch { /* ignore */ }
}

/**
 * Track double-Esc presses within a short window (default 450ms) so users can
 * trigger an immediate emergency stop even when a single Esc only cancels voice
 * or collapses the expanded editor.
 */
export class DoubleEscapeTracker {
  private lastEscAtMs = 0;
  constructor(private readonly windowMs = 450) {}

  reset(): void {
    this.lastEscAtMs = 0;
  }

  press(nowMs: number): 'single' | 'double' {
    if (this.lastEscAtMs > 0 && nowMs - this.lastEscAtMs <= this.windowMs) {
      this.lastEscAtMs = 0;
      return 'double';
    }
    this.lastEscAtMs = nowMs;
    return 'single';
  }
}

export function formatShortcutBadge(accelerator: string | undefined, isMac: boolean): string {
  if (!accelerator) return '';
  const parts = accelerator.split('+').map(part => part.trim()).filter(Boolean);
  if (!isMac) {
    return parts.map(part => {
      const lower = part.toLowerCase();
      if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'control' || lower === 'ctrl') return 'Ctrl';
      if (lower === 'alt' || lower === 'option') return 'Alt';
      if (lower === 'shift') return 'Shift';
      if (lower === 'space') return 'Space';
      return part.length === 1 ? part.toUpperCase() : part;
    }).join('+');
  }
  return parts.map(part => {
    const lower = part.toLowerCase();
    if (lower === 'commandorcontrol' || lower === 'cmdorctrl' || lower === 'command' || lower === 'cmd' || lower === 'meta' || lower === 'super') return '⌘';
    if (lower === 'control' || lower === 'ctrl') return '⌃';
    if (lower === 'alt' || lower === 'option') return '⌥';
    if (lower === 'shift') return '⇧';
    if (lower === 'space') return 'Space';
    if (lower === 'escape' || lower === 'esc') return 'Esc';
    return part.length === 1 ? part.toUpperCase() : part;
  }).join('');
}

export function shouldHideOnBlur(options: {
  form: IslandGlassForm;
  isCompanionActive: boolean;
  hasReceipt: boolean;
  isRealtimeActive?: boolean;
}): boolean {
  return options.form === 'expanded' && !options.isCompanionActive && !options.hasReceipt && !options.isRealtimeActive;
}

/** Fast silence endpointing window (ms) for Tier 2 continuous fallback loop. */
export const TIER2_CONTINUOUS_SILENCE_MS = 700;

/**
 * Determine whether an incoming voice activity or turn start should automatically
 * collapse a visible completion receipt so multi-turn hands-free conversation flows
 * cleanly without requiring a click.
 */
export function shouldDismissReceiptOnVoiceActivity(options: {
  hasReceipt: boolean;
  speechStarted?: boolean;
  userTranscriptDelta?: boolean;
  isControlling?: boolean;
}): boolean {
  if (!options.hasReceipt) return false;
  return options.speechStarted === true || options.userTranscriptDelta === true || options.isControlling === true;
}

/**
 * Decide whether Tier 2 continuous fallback (used only when no full-duplex realtime
 * voice source is available) should automatically re-arm listening after a turn.
 */
export function shouldAutoRelistenTier2(options: {
  tier2ContinuousActive: boolean;
  preferTextMode: boolean;
  autoVoiceSuppressed: boolean;
  islandVisible: boolean;
}): boolean {
  return options.tier2ContinuousActive && !options.preferTextMode && !options.autoVoiceSuppressed && options.islandVisible;
}

/**
 * Browser `speechSynthesis` is a fallback-only readout: suppress it whenever
 * full-duplex realtime voice is active so the user never hears duplicate audio.
 */
export function shouldSpeakBrowserTtsSummary(options: {
  ttsEnabled: boolean;
  hasSummary: boolean;
  isRealtimeActive: boolean;
}): boolean {
  return options.ttsEnabled && options.hasSummary && !options.isRealtimeActive;
}

export type CompanionWaveformPreset = 'calm' | 'balanced' | 'reactive' | 'vivid';

const WAVEFORM_PRESET_TUNING: Record<CompanionWaveformPreset, { gain: number; smooth: number; floorBias: number }> = {
  calm: { gain: 1.05, smooth: 0.72, floorBias: 0.14 },
  balanced: { gain: 1.35, smooth: 0.52, floorBias: 0.1 },
  reactive: { gain: 1.75, smooth: 0.34, floorBias: 0.08 },
  vivid: { gain: 2.15, smooth: 0.22, floorBias: 0.06 },
};

/**
 * Compute 12 logarithmically spaced spectrum bands (0.14..1.0) from raw FFT
 * magnitude bytes (`Uint8Array` 0..255) with adaptive noise-floor subtraction,
 * soft AGC normalization, and temporal smoothing across 4 visual presets.
 */
export function extract12BandLogSpectrum(
  bins: ArrayLike<number>,
  options?: {
    preset?: CompanionWaveformPreset;
    prevBands?: readonly number[];
    noiseFloor?: number;
    fallSpeed?: number;
  },
): { bands: number[]; nextNoiseFloor: number } {
  const bandCount = 12;
  const preset = options?.preset ?? 'balanced';
  const tuning = WAVEFORM_PRESET_TUNING[preset] ?? WAVEFORM_PRESET_TUNING.balanced;
  const len = Math.max(1, bins.length);
  const prev = options?.prevBands;
  let floor = options?.noiseFloor ?? 12;

  const rawEnergies: number[] = [];
  let minBinEnergy = 255;
  for (let b = 0; b < bandCount; b++) {
    const t0 = b / bandCount;
    const t1 = (b + 1) / bandCount;
    // Logarithmic frequency mapping emphasizes voice formants (150 Hz – 4.5 kHz).
    const startIdx = Math.min(len - 1, Math.floor(Math.pow(len, t0) - 1));
    const endIdx = Math.max(startIdx + 1, Math.min(len, Math.ceil(Math.pow(len, t1))));
    let sum = 0;
    let count = 0;
    for (let i = startIdx; i < endIdx; i++) {
      const val = Number(bins[i] ?? 0);
      sum += val;
      count++;
    }
    const avg = count > 0 ? sum / count : 0;
    rawEnergies.push(avg);
    if (avg < minBinEnergy) minBinEnergy = avg;
  }

  // Slowly adapt noise floor toward the quietest band.
  floor = Math.max(4, Math.min(48, floor * 0.92 + minBinEnergy * 0.08));
  const peak = Math.max(40, ...rawEnergies);
  const agcScale = Math.min(2.2, 165 / peak);

  const bands: number[] = [];
  for (let b = 0; b < bandCount; b++) {
    const cleaned = Math.max(0, rawEnergies[b]! - floor * (1 + tuning.floorBias));
    const normalized = Math.min(1, (cleaned / 180) * agcScale * tuning.gain);
    const shaped = Math.pow(normalized, 0.85);
    const prior = prev && Number.isFinite(prev[b]) ? prev[b]! : 0.16;
    const fallAlpha = options?.fallSpeed !== undefined && Number.isFinite(options.fallSpeed)
      ? Math.max(0.05, Math.min(1, options.fallSpeed))
      : 1 - tuning.smooth;
    const smoothed = shaped >= prior
      ? prior * tuning.smooth + shaped * (1 - tuning.smooth)
      : Math.max(shaped, prior - fallAlpha * (prior - shaped));
    bands.push(Math.round(Math.max(0.14, Math.min(1, smoothed)) * 100) / 100);
  }
  return { bands, nextNoiseFloor: Math.round(floor * 10) / 10 };
}

/**
 * Derive compact normalized bar heights (0.18..1.0) for the collapsed capsule's
 * live audio waveform indicator from microphone level, output level, and multi-band data.
 */
export function formatPillWaveformLevels(
  micLevel: number,
  outputLevel: number,
  outputBands?: number[],
  barCount = 5,
): number[] {
  const count = Math.max(3, Math.min(12, Math.floor(barCount)));
  const energy = Math.max(0, Math.min(1, Math.max(micLevel * 1.9, outputLevel * 1.6)));
  const bands = outputBands && outputBands.length >= 4 ? outputBands : [energy * 0.8, energy, energy * 0.9, energy * 0.7];
  const result: number[] = [];
  for (let i = 0; i < count; i++) {
    const centerBias = 1 - Math.abs(i - (count - 1) / 2) / ((count + 1) / 2);
    const bandSample = bands[i % bands.length] ?? energy;
    const combined = Math.max(energy * (0.65 + 0.35 * centerBias), bandSample * 1.35);
    const clamped = Math.max(0.18, Math.min(1, combined));
    result.push(Math.round(clamped * 100) / 100);
  }
  return result;
}

/**
 * Format a submit error returned by the host for the inline floating-bar notice.
 * Preserves actionable host messages directly and never displays opaque codes.
 */
export function formatQuickInputSubmitError(
  rawError: string | undefined,
  lang: 'zh' | 'en',
  labels: { submitFailed: string; unconfirmed: string },
): string {
  const trimmed = (rawError ?? '').trim();
  if (!trimmed || trimmed === 'quick-input-failed') {
    return lang === 'zh'
      ? `${labels.submitFailed}，请检查模型配置或重试`
      : `${labels.submitFailed} — check model settings and retry`;
  }
  if (trimmed === 'quick-input-submission-unconfirmed') return labels.unconfirmed;
  if (trimmed === 'quick-input-submit-busy') {
    return lang === 'zh' ? '上一条消息仍在发送中，请稍候' : 'Previous message is still sending — please wait';
  }
  if (trimmed === 'quick-input-deadline') {
    return lang === 'zh' ? '发送超时，请稍后重试' : 'Send timed out — please retry';
  }
  // If the host already returned a clear localized sentence, avoid redundant prefixing.
  if (/[。！？]$/.test(trimmed) || (lang === 'zh' && /[\u4e00-\u9fff]{6,}/.test(trimmed))) {
    return trimmed;
  }
  if (lang === 'en' && /\s/.test(trimmed) && trimmed.length >= 24) {
    return trimmed;
  }
  return lang === 'zh' ? `${labels.submitFailed}：${trimmed}` : `${labels.submitFailed}: ${trimmed}`;
}

export type CompanionVoiceCueKind = 'start' | 'end' | 'confirm' | 'pause' | 'complete';
export type CompanionAudioAssetKey = CompanionVoiceCueKind | 'deadAir';

let sharedCueAudioCtx: AudioContext | null = null;
const registeredAudioAssetUrls = new Map<CompanionAudioAssetKey, string>();
const decodedAudioBuffers = new Map<CompanionAudioAssetKey, AudioBuffer>();
const decodingAudioPromises = new Map<CompanionAudioAssetKey, Promise<AudioBuffer | null>>();
let activeDeadAirSource: AudioBufferSourceNode | null = null;
let activeDeadAirGain: GainNode | null = null;

function getSharedCueAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  if (sharedCueAudioCtx && sharedCueAudioCtx.state !== 'closed') {
    if (sharedCueAudioCtx.state === 'suspended') {
      void sharedCueAudioCtx.resume().catch(() => {});
    }
    return sharedCueAudioCtx;
  }
  const AudioCtx = (window as unknown as { AudioContext?: typeof AudioContext; webkitAudioContext?: typeof AudioContext }).AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;
  try {
    sharedCueAudioCtx = new AudioCtx();
    return sharedCueAudioCtx;
  } catch {
    return null;
  }
}

function decodeDataUrlBytes(url: string): ArrayBuffer | null {
  const commaIdx = url.indexOf(',');
  if (commaIdx < 0) return null;
  const b64 = url.slice(commaIdx + 1);
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes.buffer;
  } catch {
    return null;
  }
}

async function decodeRegisteredAsset(ctx: AudioContext, key: CompanionAudioAssetKey): Promise<AudioBuffer | null> {
  const cached = decodedAudioBuffers.get(key);
  if (cached) return cached;
  const inflight = decodingAudioPromises.get(key);
  if (inflight) return inflight;
  const url = registeredAudioAssetUrls.get(key);
  if (!url || typeof ctx.decodeAudioData !== 'function') return null;
  const task = (async () => {
    try {
      const arrayBuf = url.startsWith('data:')
        ? decodeDataUrlBytes(url)
        : await fetch(url).then(res => res.arrayBuffer());
      if (!arrayBuf) return null;
      const decoded = await ctx.decodeAudioData(arrayBuf.slice(0));
      decodedAudioBuffers.set(key, decoded);
      return decoded;
    } catch {
      return null;
    } finally {
      decodingAudioPromises.delete(key);
    }
  })();
  decodingAudioPromises.set(key, task);
  return task;
}

/** Register pre-bundled 48 kHz studio audio assets (earcons + dead-air ambient bed). */
export function registerCompanionAudioAssets(assets: Partial<Record<CompanionAudioAssetKey, string>>): void {
  for (const [key, url] of Object.entries(assets) as Array<[CompanionAudioAssetKey, string | undefined]>) {
    if (typeof url === 'string' && url.length > 0) {
      registeredAudioAssetUrls.set(key, url);
    }
  }
}

/** Start a soft, low-gain looping ambient bed during dead-air thinking/waiting gaps. */
export function startDeadAirAmbient(muted: boolean): boolean {
  if (muted) {
    stopDeadAirAmbient();
    return false;
  }
  if (activeDeadAirSource) return true;
  const ctx = getSharedCueAudioContext();
  if (!ctx) return false;
  const startWithBuffer = (buf: AudioBuffer) => {
    if (activeDeadAirSource) return;
    try {
      const src = ctx.createBufferSource();
      const gain = ctx.createGain();
      src.buffer = buf;
      src.loop = true;
      gain.gain.value = 0.035;
      src.connect(gain);
      gain.connect(ctx.destination);
      src.start();
      activeDeadAirSource = src;
      activeDeadAirGain = gain;
    } catch { /* ignore */ }
  };
  const ready = decodedAudioBuffers.get('deadAir');
  if (ready) {
    startWithBuffer(ready);
    return true;
  }
  void decodeRegisteredAsset(ctx, 'deadAir').then(buf => {
    if (buf) startWithBuffer(buf);
  });
  return registeredAudioAssetUrls.has('deadAir');
}

/** Stop any active dead-air ambient bed cleanly. */
export function stopDeadAirAmbient(): void {
  if (activeDeadAirSource) {
    try { activeDeadAirSource.stop(); } catch { /* ignore */ }
    try { activeDeadAirSource.disconnect(); } catch { /* ignore */ }
    activeDeadAirSource = null;
  }
  if (activeDeadAirGain) {
    try { activeDeadAirGain.disconnect(); } catch { /* ignore */ }
    activeDeadAirGain = null;
  }
}

/**
 * Play a 48 kHz studio audio earcon through one shared AudioContext, preferring
 * the pre-bundled .m4a asset and falling back to multi-harmonic synthesis when
 * running in a headless unit test environment without decodeAudioData.
 */
export function playVoiceCue(kind: CompanionVoiceCueKind, muted: boolean): boolean {
  if (muted || typeof window === 'undefined') return false;
  const ctx = getSharedCueAudioContext();
  if (!ctx) return false;
  const decoded = decodedAudioBuffers.get(kind);
  if (decoded) {
    try {
      const source = ctx.createBufferSource();
      const gain = ctx.createGain();
      gain.gain.value = 0.42;
      source.buffer = decoded;
      source.connect(gain);
      gain.connect(ctx.destination);
      source.start();
      return true;
    } catch { /* fall through to synth */ }
  }
  if (registeredAudioAssetUrls.has(kind)) {
    void decodeRegisteredAsset(ctx, kind).then(buf => {
      if (!buf) return;
      try {
        const source = ctx.createBufferSource();
        const gain = ctx.createGain();
        gain.gain.value = 0.42;
        source.buffer = buf;
        source.connect(gain);
        gain.connect(ctx.destination);
        source.start();
      } catch { /* ignore */ }
    });
    return true;
  }
  try {
    const sampleRate = Math.max(24000, Math.min(96000, ctx.sampleRate || 48000));
    const recipe: Record<CompanionVoiceCueKind, { freqs: number[]; durationSec: number; peak: number; glide?: number }> = {
      start: { freqs: [523.25, 659.25, 783.99], durationSec: 0.14, peak: 0.055, glide: 1.06 },
      end: { freqs: [659.25, 523.25], durationSec: 0.13, peak: 0.05, glide: 0.92 },
      confirm: { freqs: [587.33, 880], durationSec: 0.16, peak: 0.055, glide: 1.02 },
      pause: { freqs: [493.88, 392.0], durationSec: 0.14, peak: 0.048, glide: 0.96 },
      complete: { freqs: [523.25, 659.25, 1046.5], durationSec: 0.2, peak: 0.058, glide: 1.0 },
    };
    const spec = recipe[kind] ?? recipe.start;
    const frameCount = Math.max(1, Math.floor(sampleRate * spec.durationSec));
    const buffer = ctx.createBuffer(1, frameCount, sampleRate);
    const channel = buffer.getChannelData(0);
    const attackSamples = Math.max(1, Math.floor(sampleRate * 0.012));
    for (let i = 0; i < frameCount; i++) {
      const t = i / sampleRate;
      const progress = i / frameCount;
      const attack = i < attackSamples ? 0.5 * (1 - Math.cos((Math.PI * i) / attackSamples)) : 1;
      const decay = Math.exp(-progress * 4.2) * (1 - progress * 0.15);
      const env = attack * decay * spec.peak;
      let sample = 0;
      for (let fIdx = 0; fIdx < spec.freqs.length; fIdx++) {
        const baseFreq = spec.freqs[fIdx]!;
        const freq = baseFreq * (1 + ((spec.glide ?? 1) - 1) * progress);
        const weight = 1 / (fIdx + 1);
        sample += Math.sin(2 * Math.PI * freq * t) * weight;
      }
      channel[i] = sample * env;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(ctx.destination);
    source.start();
    return true;
  } catch {
    return false;
  }
}

export const REALTIME_RECONNECT_DELAYS_SEC = [3, 6, 12] as const;

/**
 * Deterministic countdown state machine for automatic realtime voice reconnect
 * (`3s → 6s → 12s`) with instant Esc cancellation (`D3-09`).
 */
export class RealtimeReconnectController {
  private attempt = 0;
  private remainingSec = 0;
  private timer?: ReturnType<typeof setInterval>;

  get active(): boolean {
    return this.timer !== undefined;
  }

  get countdownSec(): number {
    return this.remainingSec;
  }

  get currentAttempt(): number {
    return this.attempt;
  }

  schedule(callbacks: { onTick(remainingSec: number, attempt: number): void; onReconnect(): void; onExhausted?(): void }): boolean {
    this.cancel();
    if (this.attempt >= REALTIME_RECONNECT_DELAYS_SEC.length) {
      callbacks.onExhausted?.();
      return false;
    }
    const delaySec = REALTIME_RECONNECT_DELAYS_SEC[this.attempt]!;
    this.attempt++;
    this.remainingSec = delaySec;
    callbacks.onTick(this.remainingSec, this.attempt);
    this.timer = setInterval(() => {
      this.remainingSec = Math.max(0, this.remainingSec - 1);
      if (this.remainingSec <= 0) {
        this.cancel();
        callbacks.onReconnect();
      } else {
        callbacks.onTick(this.remainingSec, this.attempt);
      }
    }, 1000);
    return true;
  }

  reset(): void {
    this.cancel();
    this.attempt = 0;
  }

  cancel(): void {
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.remainingSec = 0;
  }
}

export function formatTurnReceiptSummary(receipt: QuickInputTurnReceipt, lang: 'zh' | 'en'): string {
  const secs = Math.max(0.1, Math.round(receipt.totalDurationMs / 100) / 10).toFixed(1);
  if (lang === 'zh') {
    const appPart = receipt.appName ? `${receipt.appName} · ` : '';
    return `${appPart}完成 ${receipt.stepCount} 步操作 · ${secs}s`;
  }
  const appPart = receipt.appName ? `${receipt.appName} · ` : '';
  return `${appPart}${receipt.stepCount} ${receipt.stepCount === 1 ? 'action' : 'actions'} · ${secs}s`;
}
