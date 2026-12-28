// The `window.klausQuickInput` surface for the Quick Input mini window.
//
// Deliberately NOT the full klaus API: the mini window only submits a line of
// text, hides itself, and records voice. Giving it the whole surface would hand a
// global-hotkey window every host capability for no reason.
//
// Voice reuses the main voice:* channels — the shell routes them per channel
// name, not per window.
import { call, subscribe, expose } from './ipc.js'

expose('klausQuickInput', {
  submit: (text: string) => call('quick-input:submit', { text }),
  hide: (activationId?: string) => call('quick-input:hide', { activationId }),
  setForm: (payload: { form?: 'orb' | 'collapsed' | 'expanded'; hasNotice?: boolean; hasReceipt?: boolean }) => call('quick-input:set-form', payload),
  getLanguage: () => call('quick-input:language'),
  fastCommand: (text: string, sessionId?: string) => call('computer-use:fast-command', { text, ...(sessionId ? { sessionId } : {}) }),
  resumeTurn: (sessionId?: string) => call('computer-use:resume-turn', sessionId ? { sessionId } : {}),
  stopTurn: (sessionId?: string) => call('computer-use:stop-turn', sessionId ? { sessionId } : {}),
  controlState: (sessionId?: string) => call('computer-use:control-state', sessionId ? { sessionId } : {}),
  setPointerSpeed: (pointerSpeed: 'slow' | 'medium' | 'fast') => call('computer-use:set-pointer-speed', { pointerSpeed }),
  onState: (cb: (state: {
    mode: 'new-conversation' | 'control-companion';
    sessionId?: string;
    status?: 'controlling' | 'guiding' | 'paused';
    guideCount: number;
    appName?: string;
    activeStepLabel?: string;
    pointerSpeed?: 'slow' | 'medium' | 'fast';
    keepActiveOnHide?: boolean;
    companionEnabled?: boolean;
    companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
    companionDefaultInput?: 'voice' | 'text';
    companionAutoVoice?: boolean;
    companionSoundCue?: boolean;
    companionTtsSummary?: boolean;
    companionFocusLock?: boolean;
    summonShortcut?: string;
    stopShortcut?: string;
    preferredForm?: 'orb' | 'collapsed' | 'expanded';
    notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>;
    lastReceipt?: {
      sessionId: string;
      completedAt: string;
      stepCount: number;
      totalDurationMs: number;
      appName?: string;
      summaryText?: string;
      canUndo?: boolean;
      steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
    };
  }) => void) => {
    subscribe('quick-input:state', (state: {
      mode: 'new-conversation' | 'control-companion';
      sessionId?: string;
      status?: 'controlling' | 'guiding' | 'paused';
      guideCount: number;
      appName?: string;
      activeStepLabel?: string;
      pointerSpeed?: 'slow' | 'medium' | 'fast';
      keepActiveOnHide?: boolean;
      companionEnabled?: boolean;
      companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
      companionDefaultInput?: 'voice' | 'text';
      companionAutoVoice?: boolean;
      companionSoundCue?: boolean;
      companionTtsSummary?: boolean;
      companionFocusLock?: boolean;
      summonShortcut?: string;
      stopShortcut?: string;
      preferredForm?: 'orb' | 'collapsed' | 'expanded';
      notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>;
      lastReceipt?: {
        sessionId: string;
        completedAt: string;
        stepCount: number;
        totalDurationMs: number;
        appName?: string;
        summaryText?: string;
        canUndo?: boolean;
        steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
      };
    }) => cb(state))
  },
  onFocus: (cb: (payload: {
    language: 'zh' | 'en';
    activationId?: string;
    preserveDraft?: boolean;
    companion?: {
      mode: 'new-conversation' | 'control-companion';
      sessionId?: string;
      status?: 'controlling' | 'guiding' | 'paused';
      guideCount: number;
      appName?: string;
      activeStepLabel?: string;
      pointerSpeed?: 'slow' | 'medium' | 'fast';
      keepActiveOnHide?: boolean;
      companionEnabled?: boolean;
      companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
      companionDefaultInput?: 'voice' | 'text';
      companionAutoVoice?: boolean;
      companionSoundCue?: boolean;
      companionTtsSummary?: boolean;
      companionFocusLock?: boolean;
      summonShortcut?: string;
      stopShortcut?: string;
      preferredForm?: 'orb' | 'collapsed' | 'expanded';
      notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>;
      lastReceipt?: {
        sessionId: string;
        completedAt: string;
        stepCount: number;
        totalDurationMs: number;
        appName?: string;
        summaryText?: string;
        canUndo?: boolean;
        steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
      };
    };
  }) => void) => {
    subscribe('quick-input:focus', (payload: {
      language: 'zh' | 'en';
      activationId?: string;
      preserveDraft?: boolean;
      companion?: {
        mode: 'new-conversation' | 'control-companion';
        sessionId?: string;
        status?: 'controlling' | 'guiding' | 'paused';
        guideCount: number;
        appName?: string;
        activeStepLabel?: string;
        pointerSpeed?: 'slow' | 'medium' | 'fast';
        keepActiveOnHide?: boolean;
        companionEnabled?: boolean;
        companionModelSpeed?: 'fast' | 'balanced' | 'deliberate';
        companionDefaultInput?: 'voice' | 'text';
        companionAutoVoice?: boolean;
        companionSoundCue?: boolean;
        companionTtsSummary?: boolean;
        companionFocusLock?: boolean;
        summonShortcut?: string;
        stopShortcut?: string;
        preferredForm?: 'orb' | 'collapsed' | 'expanded';
        notes?: Array<{ id: string; title: string; preview: string; updatedAt: string }>;
        lastReceipt?: {
          sessionId: string;
          completedAt: string;
          stepCount: number;
          totalDurationMs: number;
          appName?: string;
          summaryText?: string;
          canUndo?: boolean;
          steps: Array<{ toolName: string; targetSummary?: string; status: string; durationMs: number }>;
        };
      };
    }) => cb(payload))
  },
  // Voice remains scoped to this attached renderer and its operation ids.
  voiceConfig: (operationId?: string) => call('voice:config:get', { operationId }),
  micPermission: (operationId?: string) => call('voice:mic-permission', { operationId }),
  transcribe: (data: ArrayBuffer, mimeType?: string, operationId?: string, options?: { source: string; context?: string; durationMs?: number; partial?: boolean; segmentIds?: string[] }) =>
    call('voice:transcribe', { data, mimeType, operationId, ...options }),
  sessionStart: (options: { operationId: string; context?: string; source?: string }) => call('voice:session:start', options),
  sessionAudio: (sessionId: string, data: ArrayBuffer, seq: number) => call('voice:session:audio', { sessionId, data, seq }),
  sessionStop: (sessionId: string) => call('voice:session:stop', { sessionId }),
  sessionCancel: (sessionId: string) => call('voice:session:cancel', { sessionId }),
  onSessionEvent: (cb: (event: unknown) => void) => subscribe('voice:session:event', cb),
  // Full-duplex realtime voice channels for continuous Screen Companion voice sessions.
  realtimeAvailability: () => call('screen-companion:realtime-availability'),
  realtimeState: () => call('screen-companion:realtime-state'),
  negotiateRealtime: (payload: { requestId: string; offerSdp?: string; targetSessionId?: string; microphoneMuted: boolean; speakerMuted: boolean }) =>
    call('screen-companion:negotiate-realtime', payload),
  endRealtime: (payload: { requestId: string; generation?: number }) =>
    call('screen-companion:end-realtime', payload),
  realtimeControl: (payload: { requestId: string; generation: number; action: 'connected' | 'microphone' | 'speaker' | 'interrupt'; muted?: boolean }) =>
    call('screen-companion:realtime-control', payload),
  realtimeAudio: (payload: { requestId: string; generation: number; audio: string }) =>
    call('screen-companion:realtime-audio', payload),
  appendReviewAudio: (payload: { sessionId?: string; pcm16Base64: string; sampleRate: number; channels: number; direction?: 'uplink' | 'downlink' }) =>
    call('screen-companion:append-review-audio', payload),
  onRealtimeEvent: (cb: (event: unknown) => void) => subscribe('screen-companion:realtime-event', cb),
  onRealtimeSessionUpdate: (cb: (payload: { session: Record<string, unknown> }) => void) =>
    subscribe('screen-companion:realtime-session-update', cb),
  // Soft-yield user-busy signaling and background virtual keystroke routing while focus-locked.
  setUserBusy: (payload: { composing?: boolean; menuOpen?: boolean }) =>
    call('screen-companion:set-user-busy', payload),
  onVirtualKey: (cb: (event: { keyCode: number; text: string; modifiers: string[]; isRepeat: boolean; atMs: number }) => void) =>
    subscribe('quick-input:virtual-key', cb),
  onCompanionGesture: (cb: (event: { gesture: 'ptt-start' | 'ptt-end' | 'double-tap'; atMs: number }) => void) =>
    subscribe('quick-input:companion-gesture', cb),
})
