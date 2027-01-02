import type { ComputerUseSettings } from '../services/computer-use/policy';
import { LocalSaySpeechReader, type LocalSaySpeechReaderOptions } from './screen-realtime-session';

export interface CompanionVoiceSpeakerTarget {
  speaker: boolean;
  setSpeaker(value: boolean): void;
  setVoiceSpeed?(speed: number): void;
  setVoiceName?(voiceName: string): void;
}

export interface CompanionNativeVoiceTarget {
  readonly speakerEnabled: boolean;
  setSpeakerEnabled(enabled: boolean): void;
}

export type CompanionVoicePreferenceSnapshot = Pick<
  ComputerUseSettings,
  'companionVoiceReply' | 'companionVoiceSpeed'
> & {
  companionVoiceName?: string;
};

export interface CompanionVoicePolicyStore {
  get(): CompanionVoicePreferenceSnapshot;
  setWorkspaceOptions(payload: { companionVoiceReply: boolean }): Promise<{
    ok: boolean;
    settings: CompanionVoicePreferenceSnapshot;
  }>;
}

export interface CompanionVoiceSyncTargets {
  policy: CompanionVoicePolicyStore;
  screenRtc?: CompanionVoiceSpeakerTarget;
  nativeVoice?: CompanionNativeVoiceTarget;
  useScreenRtc?: () => boolean;
  onImmediateUiRefresh?: () => void;
  onPersisted?: () => void;
}

/**
 * Push persisted `companionVoiceReply`, `companionVoiceSpeed`, and
 * `companionVoiceName` preferences into active voice engines (`ScreenRtc`,
 * Tier 2 fallback speech reader, and `NativeCompanionVoice`) so startup,
 * Settings updates, and `klaus_action` mutations stay synchronized across transports.
 */
export function applyCompanionVoiceSettingsToTargets(
  settings: CompanionVoicePreferenceSnapshot,
  targets: Pick<CompanionVoiceSyncTargets, 'screenRtc' | 'nativeVoice'>,
): void {
  const voiceReply = settings.companionVoiceReply === true;
  if (targets.screenRtc) {
    if (targets.screenRtc.speaker !== voiceReply) targets.screenRtc.setSpeaker(voiceReply);
    targets.screenRtc.setVoiceSpeed?.(settings.companionVoiceSpeed);
    targets.screenRtc.setVoiceName?.(settings.companionVoiceName ?? '');
  }
  if (targets.nativeVoice && targets.nativeVoice.speakerEnabled !== voiceReply) {
    targets.nativeVoice.setSpeakerEnabled(voiceReply);
  }
}

export function isCompanionVoiceReplyEnabled(
  targets: Pick<CompanionVoiceSyncTargets, 'policy' | 'screenRtc' | 'nativeVoice' | 'useScreenRtc'>,
): boolean {
  if (targets.useScreenRtc?.()) {
    return targets.screenRtc ? targets.screenRtc.speaker === true : targets.policy.get().companionVoiceReply === true;
  }
  return targets.nativeVoice ? targets.nativeVoice.speakerEnabled === true : targets.policy.get().companionVoiceReply === true;
}

/**
 * Handle the floating island context-menu "Read replies aloud" (`togglePlayback`)
 * action: flip voice engines immediately for zero-latency menu feedback and
 * persist `companionVoiceReply` to SQLite so restarts and Settings reflect it.
 */
export async function toggleCompanionVoiceReplyFromOverlay(targets: CompanionVoiceSyncTargets): Promise<boolean> {
  const next = !isCompanionVoiceReplyEnabled(targets);
  targets.screenRtc?.setSpeaker(next);
  targets.nativeVoice?.setSpeakerEnabled(next);
  targets.onImmediateUiRefresh?.();
  const persisted = await targets.policy.setWorkspaceOptions({ companionVoiceReply: next });
  applyCompanionVoiceSettingsToTargets(persisted.settings, targets);
  targets.onPersisted?.();
  return next;
}

export interface CompanionFallbackSpeechEligibility {
  isScreenRealtimeActive(): boolean;
  isCloudRealtimeActive(): boolean;
}

/**
 * Coordinates Tier 2 (non-screen text turns such as Claude, Gemini, or Bailian)
 * local read-aloud replies through the shared `LocalSaySpeechReader`,
 * deduplicating `message_complete` and `done` events for the same utterance
 * and cutting off active speech on barge-in, interruption, or turn stop.
 */
export class CompanionFallbackSpeechCoordinator {
  private readonly lastSpokenBySession = new Map<string, string>();
  readonly reader: LocalSaySpeechReader;

  constructor(
    private readonly eligibility: CompanionFallbackSpeechEligibility,
    readerOptions?: LocalSaySpeechReaderOptions,
  ) {
    this.reader = new LocalSaySpeechReader(readerOptions);
  }

  onTurnStarted(sessionId: string): void {
    this.lastSpokenBySession.delete(sessionId);
    this.reader.stopReading();
  }

  onTurnInterrupted(sessionId?: string): void {
    if (sessionId) this.lastSpokenBySession.delete(sessionId);
    else this.lastSpokenBySession.clear();
    this.reader.stopReading();
  }

  onAssistantReply(sessionId: string, text: string, finalTurnDone = false): void {
    const cleaned = text.trim();
    if (!cleaned) {
      if (finalTurnDone) this.lastSpokenBySession.delete(sessionId);
      return;
    }
    const alreadySpoken = this.lastSpokenBySession.get(sessionId) === cleaned;
    if (finalTurnDone) {
      this.lastSpokenBySession.delete(sessionId);
    }
    if (alreadySpoken) return;
    if (!this.reader.speaker) return;
    if (this.eligibility.isScreenRealtimeActive() || this.eligibility.isCloudRealtimeActive()) return;
    if (!finalTurnDone) {
      this.lastSpokenBySession.set(sessionId, cleaned);
    }
    this.reader.speak(cleaned);
  }

  stop(): void {
    this.lastSpokenBySession.clear();
    this.reader.stopReading();
  }
}
