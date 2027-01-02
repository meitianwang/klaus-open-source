import type { ComputerUseSettings } from '../services/computer-use/policy';

export interface CompanionVoiceSpeakerTarget {
  speaker: boolean;
  setSpeaker(value: boolean): void;
  setVoiceSpeed?(speed: number): void;
}

export interface CompanionNativeVoiceTarget {
  readonly speakerEnabled: boolean;
  setSpeakerEnabled(enabled: boolean): void;
}

export interface CompanionVoicePolicyStore {
  get(): Pick<ComputerUseSettings, 'companionVoiceReply' | 'companionVoiceSpeed'>;
  setWorkspaceOptions(payload: { companionVoiceReply: boolean }): Promise<{
    ok: boolean;
    settings: Pick<ComputerUseSettings, 'companionVoiceReply' | 'companionVoiceSpeed'>;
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
 * Push persisted `companionVoiceReply` and `companionVoiceSpeed` preferences into
 * both active voice engines (`ScreenRtc` and `NativeCompanionVoice`) so startup,
 * Settings toggles, and `klaus_action` updates stay aligned across transports.
 */
export function applyCompanionVoiceSettingsToTargets(
  settings: Pick<ComputerUseSettings, 'companionVoiceReply' | 'companionVoiceSpeed'>,
  targets: Pick<CompanionVoiceSyncTargets, 'screenRtc' | 'nativeVoice'>,
): void {
  const voiceReply = settings.companionVoiceReply === true;
  if (targets.screenRtc) {
    if (targets.screenRtc.speaker !== voiceReply) targets.screenRtc.setSpeaker(voiceReply);
    targets.screenRtc.setVoiceSpeed?.(settings.companionVoiceSpeed);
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
 * action: flip both voice engines immediately for zero-latency menu feedback and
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
