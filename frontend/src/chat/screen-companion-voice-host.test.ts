import { describe, expect, test } from 'bun:test';
import type { PetLiveVoiceState, PetVoiceEvent } from '../../../contracts/desktop-pet-voice';
import {
  ScreenCompanionVoiceHost,
  type CompanionVoiceCommand,
  type CompanionVoiceTelemetry,
  type ScreenCompanionVoiceBridge,
} from './screen-companion-voice-host';

test('barge-in requires sustained microphone energy and can qualify after speech onset', async () => {
  let now = 1000;
  const h = createHarness({ now: () => now });
  await h.host.handleCommand({ action: 'start' });
  const hooks = h.getRealtimeHooks()!;
  expect(hooks.enablePeerReservation).toBe(true);
  hooks.level!(0.1);
  now += 50;
  hooks.level!(0.02);
  expect(hooks.acceptBargeIn!()).toBe(false);
  for (let i = 0; i < 3; i++) {
    now += 60;
    hooks.level!(0.035);
  }
  expect(h.realtimeCalls).not.toContain('interrupt');
  now += 60;
  hooks.level!(0.035);
  hooks.level!(0.04);
  expect(h.realtimeCalls.filter(c => c === 'interrupt')).toHaveLength(1);
  await h.host.dispose();
});

function createHarness(options?: { now?: () => number; tier1Available?: boolean; tier1FailStart?: boolean }) {
  let realtimeEventCb: ((event: PetVoiceEvent) => void) | undefined;
  let sessionUpdateCb: ((payload: Record<string, unknown>) => void) | undefined;
  let commandCb: ((cmd: CompanionVoiceCommand) => void) | undefined;
  const telemetry: CompanionVoiceTelemetry[] = [];
  const realtimeCalls: string[] = [];
  const dictationCalls: string[] = [];
  let realtimeState: PetLiveVoiceState = {
    generation: 1,
    available: options?.tier1Available ?? true,
    phase: 'inactive',
    activity: 'inactive',
    microphoneMuted: false,
    speakerMuted: false,
    transcript: [],
  };
  let realtimeHooks: {
    state: (s: PetLiveVoiceState) => void;
    level?: (v: number) => void;
    inputBins?: (b: Uint8Array) => void;
    acceptBargeIn?(): boolean;
    enablePeerReservation?: boolean;
    error: (e: Error) => void;
  } | undefined;
  let dictationHooks: {
    partial?: (t: string) => void;
    final: (r: { text: string }) => void;
    empty?: () => void;
    error?: (c: string) => void;
  } | undefined;
  let createdRealtimeCount = 0;
  let createdDictationCount = 0;
  let trackStopped = 0;

  const bridge: ScreenCompanionVoiceBridge = {
    realtimeAvailability: async () => ({ available: options?.tier1Available ?? true }),
    realtimeState: async () => realtimeState,
    negotiateRealtime: async () => ({ generation: 1, requestId: 'r1', sessionId: 'sess-1', transport: 'webrtc', answerSdp: 'v=0' }),
    endRealtime: async () => realtimeState,
    realtimeControl: async () => realtimeState,
    sendTelemetry: async payload => { telemetry.push(payload); },
    onRealtimeEvent: cb => { realtimeEventCb = cb; return () => { realtimeEventCb = undefined; }; },
    onRealtimeSessionUpdate: cb => { sessionUpdateCb = cb as (p: Record<string, unknown>) => void; return () => { sessionUpdateCb = undefined; }; },
    onCommand: cb => { commandCb = cb; return () => { commandCb = undefined; }; },
  };

  const host = new ScreenCompanionVoiceHost({
    bridge,
    telemetryIntervalMs: 0,
    dictation: {
      config: async () => ({ source: 'system', enabled: true }),
      micPermission: async () => ({ granted: true, status: 'granted' }),
      transcribe: async () => ({ ok: true, text: 'fallback text' }),
      cancel: async () => { dictationCalls.push('cancel'); },
    },
    requestMediaStream: async () => ({
      getTracks: () => [{ stop: () => { trackStopped += 1; } }],
    }) as unknown as MediaStream,
    now: options?.now,
    createRealtimeClient: opts => {
      createdRealtimeCount += 1;
      realtimeHooks = opts;
      return {
        snapshot: () => realtimeState,
        reservePeer: () => { realtimeCalls.push('reserve'); return true; },
        start: async sid => {
          realtimeCalls.push(`start:${sid ?? ''}`);
          if (options?.tier1FailStart) throw new Error('realtime connect failed');
          realtimeState = { ...realtimeState, phase: 'active', activity: 'listening', microphoneMuted: false };
          opts.state(realtimeState);
          return realtimeState;
        },
        stop: async terminate => {
          realtimeCalls.push(`stop:${Boolean(terminate)}`);
          realtimeState = { ...realtimeState, phase: 'inactive', activity: 'inactive', microphoneMuted: false };
          opts.state(realtimeState);
          return realtimeState;
        },
        microphone: async muted => {
          realtimeCalls.push(`microphone:${muted}`);
          realtimeState = {
            ...realtimeState,
            microphoneMuted: muted,
            activity: muted ? 'muted' : 'listening',
          };
          opts.state(realtimeState);
          return realtimeState;
        },
        interrupt: async () => { realtimeCalls.push('interrupt'); },
        dispose: async () => { realtimeCalls.push('dispose'); },
        applyState: next => { realtimeCalls.push('applyState'); realtimeState = next; opts.state(next); },
        audio: () => { realtimeCalls.push('audio'); },
        speechStarted: () => { realtimeCalls.push('speechStarted'); },
        sendSessionUpdate: () => { realtimeCalls.push('sendSessionUpdate'); return true; },
      };
    },
    createDictationPipeline: opts => {
      createdDictationCount += 1;
      dictationHooks = opts.hooks as unknown as typeof dictationHooks;
      return {
        start: async () => { dictationCalls.push('start'); },
        stop: async () => {
          dictationCalls.push('stop');
          dictationHooks?.final({ text: '打开系统设置' });
        },
        cancel: async () => { dictationCalls.push('cancel'); },
      };
    },
  });

  return {
    host,
    telemetry,
    realtimeCalls,
    dictationCalls,
    emitCommand: (cmd: CompanionVoiceCommand) => commandCb?.(cmd),
    emitRealtimeEvent: (ev: PetVoiceEvent) => realtimeEventCb?.(ev),
    emitSessionUpdate: (patch: Record<string, unknown>) => sessionUpdateCb?.(patch),
    getRealtimeHooks: () => realtimeHooks,
    getDictationHooks: () => dictationHooks,
    getCounts: () => ({ createdRealtimeCount, createdDictationCount, trackStopped }),
  };
}

describe('ScreenCompanionVoiceHost (D2-FIX-01)', () => {
  test('prewarming only reserves a peer and hiding releases it even before a call', async () => {
    const h = createHarness({ tier1Available: true });
    await h.host.handleCommand({ action: 'prewarm' });
    expect(h.realtimeCalls).toEqual(['reserve']);
    expect(h.getCounts().createdDictationCount).toBe(0);
    await h.host.handleCommand({ action: 'stop' });
    await new Promise(resolve => setTimeout(resolve, 320));
    expect(h.realtimeCalls).toEqual(['reserve', 'stop:true']);
    await h.host.handleCommand({ action: 'start', sessionId: 'after-hide' });
    expect(h.realtimeCalls).toContain('start:after-hide');
    await h.host.dispose();
  });

  test('only the call owner rewarms after hangup and a later hide cancels pending rewarm', async () => {
    const h = createHarness({ tier1Available: true });
    await h.host.handleCommand({ action: 'start' });
    await h.host.handleCommand({ action: 'stop', reserveAfterStop: true });
    await new Promise(resolve => setTimeout(resolve, 320));
    expect(h.realtimeCalls.at(-1)).toBe('reserve');
    await h.host.handleCommand({ action: 'start' });
    await h.host.handleCommand({ action: 'stop', reserveAfterStop: true });
    await h.host.handleCommand({ action: 'stop' });
    await new Promise(resolve => setTimeout(resolve, 320));
    expect(h.realtimeCalls.filter(name => name === 'reserve')).toHaveLength(1);
    await h.host.dispose();
  });

  test('lazily allocates zero voice resources while idle and wires real WebRTC start/mute/PTT/stop', async () => {
    const h = createHarness({ tier1Available: true });
    expect(h.getCounts().createdRealtimeCount).toBe(0);
    expect(h.getCounts().createdDictationCount).toBe(0);

    await h.host.handleCommand({ action: 'start', sessionId: 'sess-1' });
    expect(h.getCounts().createdRealtimeCount).toBe(1);
    expect(h.realtimeCalls).toContain('start:sess-1');
    expect(h.host.snapshot().phase).toBe('active');
    expect(h.host.snapshot().muted).toBe(false);

    // Real toggleMute calls PetRealtimeClient.microphone(true) -> false (no fake boolean flip).
    await h.host.handleCommand({ action: 'toggleMute' });
    expect(h.realtimeCalls).toContain('microphone:true');
    expect(h.host.snapshot().muted).toBe(true);
    expect(h.telemetry[h.telemetry.length - 1]?.muted).toBe(true);

    // PTT hold unmutes active muted realtime session and PTT release re-mutes it.
    await h.host.handleCommand({ action: 'pttStart' });
    expect(h.host.snapshot().muted).toBe(false);
    await h.host.handleCommand({ action: 'pttEnd' });
    expect(h.host.snapshot().muted).toBe(true);

    // Audio levels and 12-band spectrum telemetry flow to main process.
    h.getRealtimeHooks()?.level?.(0.64);
    const bins = new Uint8Array(64);
    bins.fill(140);
    h.getRealtimeHooks()?.inputBins?.(bins);
    const lastTel = h.telemetry[h.telemetry.length - 1]!;
    expect(lastTel.audioLevel).toBeGreaterThan(0.5);
    expect(lastTel.bars?.length).toBe(12);

    // Session update and realtime events route cleanly to PetRealtimeClient.
    h.emitSessionUpdate({ session: { speed: 1.2 } });
    h.emitRealtimeEvent({ type: 'speech_started', generation: 1 });
    expect(h.realtimeCalls).toContain('sendSessionUpdate');
    expect(h.realtimeCalls).toContain('speechStarted');

    // Stop tears down realtime cleanly and resets audio levels.
    await h.host.handleCommand({ action: 'stop' });
    expect(h.realtimeCalls).toContain('stop:true');
    expect(h.host.snapshot().phase).toBe('inactive');

    await h.host.dispose();
    expect(h.realtimeCalls).toContain('dispose');
  });

  test('falls back to Tier-2 DictationPipeline when realtime is unavailable and releases mic tracks on pttEnd', async () => {
    const h = createHarness({ tier1Available: false });
    await h.host.handleCommand({ action: 'pttStart', sessionId: 'sess-dict' });
    expect(h.getCounts().createdRealtimeCount).toBe(0);
    expect(h.getCounts().createdDictationCount).toBe(1);
    expect(h.host.snapshot().phase).toBe('dictating');
    expect(h.host.snapshot().muted).toBe(false);

    h.getDictationHooks()?.partial?.('打开系统');
    expect(h.telemetry.some(t => t.transcript === '打开系统')).toBe(true);

    await h.host.handleCommand({ action: 'pttEnd' });
    expect(h.dictationCalls).toContain('stop');
    expect(h.getCounts().trackStopped).toBe(1);
    expect(h.host.snapshot().phase).toBe('inactive');
    expect(h.telemetry.some(t => t.dictationText === '打开系统设置')).toBe(true);

    await h.host.dispose();
  });

  test('pttEnd or stop arriving while getUserMedia is pending releases late microphone stream without starting dictation', async () => {
    let resolveStream!: (stream: MediaStream) => void;
    let markStreamRequested!: () => void;
    const streamRequested = new Promise<void>(resolve => { markStreamRequested = resolve; });
    let lateTracksStopped = 0;
    let pipelineStarted = 0;

    const host = new ScreenCompanionVoiceHost({
      bridge: {
        realtimeAvailability: async () => ({ available: false, reason: 'unavailable' }),
        realtimeState: async () => ({
          generation: 1,
          available: false,
          phase: 'inactive',
          activity: 'inactive',
          microphoneMuted: false,
          speakerMuted: false,
          transcript: [],
        }),
        negotiateRealtime: async () => { throw new Error('unused'); },
        endRealtime: async () => ({
          generation: 1,
          available: false,
          phase: 'inactive',
          activity: 'inactive',
          microphoneMuted: false,
          speakerMuted: false,
          transcript: [],
        }),
        realtimeControl: async () => ({
          generation: 1,
          available: false,
          phase: 'inactive',
          activity: 'inactive',
          microphoneMuted: false,
          speakerMuted: false,
          transcript: [],
        }),
        sendTelemetry: async () => ({ ok: true }),
        onRealtimeEvent: () => () => {},
        onRealtimeSessionUpdate: () => () => {},
        onCommand: () => () => {},
      },
      dictation: {
        config: async () => ({ source: 'system', enabled: true }),
        micPermission: async () => ({ granted: true, status: 'granted' }),
        transcribe: async () => ({ text: 'should never run' }),
        cancel: async () => ({ ok: true }),
      },
      requestMediaStream: () => {
        markStreamRequested();
        return new Promise<MediaStream>(resolve => { resolveStream = resolve; });
      },
      createDictationPipeline: () => ({
        start: async () => { pipelineStarted += 1; },
        stop: async () => {},
        cancel: async () => {},
      }),
    });

    const pttStartPromise = host.handleCommand({ action: 'pttStart' });
    await streamRequested;

    // User releases PTT before getUserMedia resolves.
    await host.handleCommand({ action: 'pttEnd' });

    // Now getUserMedia resolves late — its tracks MUST be stopped immediately and pipeline never started.
    resolveStream({
      getTracks: () => [{ stop: () => { lateTracksStopped += 1; } }],
    } as unknown as MediaStream);
    await pttStartPromise;

    expect(lateTracksStopped).toBe(1);
    expect(pipelineStarted).toBe(0);
    expect(host.snapshot().dictationActive).toBe(false);
    await host.dispose();
  });
});
