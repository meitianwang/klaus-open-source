import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import {
  CompanionFallbackSpeechCoordinator,
  applyCompanionVoiceSettingsToTargets,
} from '../main/app/companion-voice-sync';
import { NativeCompanionVoice, NATIVE_VOICE_OWNER } from '../main/app/native-companion-voice';
import { ScreenRtc } from '../main/app/screen-rtc';
import { performance } from 'node:perf_hooks';
import { DesktopPetRealtime, registerCompanionRealtimeHandlers } from '../main/pets/realtime';
import { resolveSameSourceRealtimeProvider } from '../main/pets/realtime-source';
import { shouldCaptureCompanionFirstFrame } from '../main/services/computer-use/connector';
import {
  listLocalSpeechVoices,
  parseSayVoiceListOutput,
  sanitizeCompanionVoiceName,
} from '../main/services/computer-use/local-voices';
import { ChannelRegistry } from '../main/ipc/registry';
import type { Json } from '../main/ipc/contract';

async function run(): Promise<void> {
  // 1. Strict same-source priority: honor explicit preference, auto-map only matching active source, NEVER cross-source switch.
  assert.equal(resolveSameSourceRealtimeProvider('subscription:zhipu', 'codex'), 'subscription:zhipu');
  assert.equal(resolveSameSourceRealtimeProvider(undefined, 'codex'), 'subscription:codex');
  assert.equal(resolveSameSourceRealtimeProvider('', 'zhipu'), 'subscription:zhipu');
  assert.equal(resolveSameSourceRealtimeProvider('  ', 'qoder'), 'subscription:qoder');
  assert.equal(resolveSameSourceRealtimeProvider(undefined, 'anthropic'), undefined);
  assert.equal(resolveSameSourceRealtimeProvider(undefined, 'deepseek'), undefined);
  assert.equal(resolveSameSourceRealtimeProvider(undefined, 'openai'), undefined);
  assert.equal(resolveSameSourceRealtimeProvider(undefined, undefined), undefined);

  // 2. First-frame parallel pre-capture heuristic: skip pure app-launch commands, capture for visual/click/read commands.
  assert.equal(shouldCaptureCompanionFirstFrame('打开微信'), false);
  assert.equal(shouldCaptureCompanionFirstFrame('打开 Safari'), false);
  assert.equal(shouldCaptureCompanionFirstFrame('open Finder'), false);
  assert.equal(shouldCaptureCompanionFirstFrame('launch Slack'), false);
  assert.equal(shouldCaptureCompanionFirstFrame('帮我点一下右上角的发布按钮'), true);
  assert.equal(shouldCaptureCompanionFirstFrame('看看屏幕上这个报错怎么修'), true);
  assert.equal(shouldCaptureCompanionFirstFrame('打开微信并给张三发消息'), true);
  assert.equal(shouldCaptureCompanionFirstFrame('click the submit button'), true);

  // 3. Companion realtime registration, custom instructions forwarding, 3-way audio lease exclusivity,
  //    continuous multi-turn flow, barge-in preemption latency, and lock-screen releaseActive recovery.
  const requests: Array<{ method: string; params: Record<string, Json> }> = [];
  const emitted: Array<{ ownerId: number; event: unknown }> = [];
  const preempted: Array<{ kind: string; sessionId?: string; latencyMs: number }> = [];
  let peerReserved = false;

  const companionRealtime = new DesktopPetRealtime({
    owns: id => id === 42,
    visible: () => true,
    beforeStart: () => {
      if (peerReserved) throw new Error('VOICE_BUSY');
    },
    availability: async () => ({
      available: true,
      sourceId: 'subscription:codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voices: ['alloy', 'verse'],
      defaultVoice: 'verse',
      voice: 'verse',
    }),
    prepare: async () => ({
      sessionId: 'companion-session-1',
      engineId: 'engine-companion-1',
      authMode: 'codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voice: 'verse',
      instructions: 'Current foreground window: Notes — Draft.',
    }),
    request: async (method, params): Promise<Json> => {
      requests.push({ method, params });
      if (method === 'session/realtimeStart') {
        return {
          callId: 'call-companion-1',
          answerSdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
          protocol: 'frameless',
          transcriptSource: 'engine',
        };
      }
      return { ok: true };
    },
    emit: (ownerId, event) => {
      emitted.push({ ownerId, event });
    },
    onEngineEvent: event => {
      if (event.kind === 'input_audio_buffer.speech_started') {
        preempted.push({ kind: 'speech_started', sessionId: event.sessionId, latencyMs: 0 });
      }
    },
    onInterrupt: sessionId => {
      preempted.push({ kind: 'interrupt', sessionId, latencyMs: 0 });
    },
  });

  const registry = new ChannelRegistry();
  registerCompanionRealtimeHandlers(registry, companionRealtime);
  for (const ch of [
    'screen-companion:realtime-state',
    'screen-companion:negotiate-realtime',
    'screen-companion:end-realtime',
    'screen-companion:realtime-control',
    'screen-companion:realtime-audio',
  ]) {
    assert.ok(registry.lookup(ch), `channel ${ch} must be registered`);
  }

  // Audio lease exclusivity check: rejects synchronously when another voice surface holds the mic.
  peerReserved = true;
  assert.throws(
    () => companionRealtime.negotiate(42, {
      requestId: 'req-blocked',
      offerSdp: 'v=0\r\n',
      microphoneMuted: false,
      speakerMuted: false,
    }),
    /VOICE_BUSY/,
  );
  peerReserved = false;

  // Negotiate full-duplex companion realtime call and verify instructions forwarding.
  const answer = await companionRealtime.negotiate(42, {
    requestId: 'req-1',
    offerSdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    microphoneMuted: false,
    speakerMuted: false,
  });
  assert.equal(answer.sessionId, 'companion-session-1');
  assert.equal(answer.protocol, 'frameless');
  const startReq = requests.find(r => r.method === 'session/realtimeStart');
  assert.ok(startReq, 'session/realtimeStart must be sent');
  assert.equal(startReq!.params.authMode, 'codex');
  assert.equal(startReq!.params.instructions, 'Current foreground window: Notes — Draft.');

  // Engine confirms sideband ready before renderer signals WebRTC connected.
  const emitRealtimeEvent = (eventPayload: Record<string, Json>, requestId = 'req-1') => {
    companionRealtime.observeEngine({
      type: 'productEvent',
      method: 'session/realtimeEvent',
      params: {
        sessionId: 'engine-companion-1',
        requestId,
        event: eventPayload,
      },
    } as any);
  };
  emitRealtimeEvent({ type: 'started', callId: 'call-companion-1' });
  await companionRealtime.control(42, { requestId: 'req-1', generation: answer.generation, action: 'connected' });
  assert.equal(companionRealtime.snapshot().phase, 'active');
  assert.equal(companionRealtime.snapshot().activity, 'listening');

  // Continuous 3-turn hands-free conversation without ending/restarting the call.
  for (let turn = 1; turn <= 3; turn++) {
    const t0 = performance.now();
    emitRealtimeEvent({ type: 'input_audio_buffer.speech_started' });
    const speechPreemptMs = performance.now() - t0;
    assert.ok(speechPreemptMs < 50, `speech_started preemption should be < 50ms, got ${speechPreemptMs}`);

    emitRealtimeEvent({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: `u-${turn}`,
      transcript: `turn ${turn} request`,
    });
    emitRealtimeEvent({
      type: 'response.output_audio_transcript.done',
      item_id: `a-${turn}`,
      transcript: `turn ${turn} reply`,
    });
    emitRealtimeEvent({ type: 'response.done' });
    // After each turn completes, call stays active & mic returns to listening automatically!
    assert.equal(companionRealtime.snapshot().phase, 'active');
    assert.equal(companionRealtime.snapshot().activity, 'listening');
  }
  assert.equal(companionRealtime.snapshot().transcript.length, 6);

  // Explicit interrupt during an owned delegated task triggers immediate onInterrupt preemption.
  emitRealtimeEvent({ type: 'task.started', handoffId: 'h-1', turnId: 'turn-owned-1', owned: true });
  assert.equal(companionRealtime.snapshot().canInterrupt, true);
  const tInt = performance.now();
  await companionRealtime.control(42, { requestId: 'req-1', generation: answer.generation, action: 'interrupt' });
  const interruptMs = performance.now() - tInt;
  assert.ok(interruptMs < 50, `interrupt preemption should be < 50ms, got ${interruptMs}`);
  assert.equal(preempted.filter(p => p.kind === 'speech_started').length, 3);
  assert.equal(preempted.filter(p => p.kind === 'interrupt' && p.sessionId === 'companion-session-1').length, 1);

  // Lock-screen releaseActive stops the current call cleanly WITHOUT permanently closing the service.
  await companionRealtime.releaseActive();
  assert.equal(companionRealtime.snapshot().phase, 'inactive');

  // Verify a fresh call can still start after releaseActive (proving it was not permanently closed).
  const answer2 = await companionRealtime.negotiate(42, {
    requestId: 'req-2',
    offerSdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n',
    microphoneMuted: false,
    speakerMuted: false,
  });
  assert.equal(answer2.sessionId, 'companion-session-1');

  // 7. Frameless speaking barge-in (no active task) succeeds without VOICE_TASK_UNAVAILABLE,
  //    emits speech_started, and supports appendContext with preframe image payload.
  const emittedEvents: unknown[] = [];
  const engineRequests: Array<{ method: string; params: Record<string, unknown> }> = [];
  let failNextStop = false;
  const phaseTransitions: string[] = [];
  const inputs: string[] = [];
  const r8Realtime = new DesktopPetRealtime({
    onMicrophoneChange: message => inputs.push(message),
    owns: id => id === 77,
    visible: id => id === 77,
    availability: async () => ({
      available: true,
      sourceId: 'subscription:codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voices: ['juniper', 'maple', 'spruce', 'ember', 'vale', 'breeze', 'arbor', 'sol', 'cove'],
      defaultVoice: 'cove',
      voice: 'cove',
    }),
    prepare: async () => ({
      sessionId: 'companion-r8',
      engineId: 'engine-r8',
      authMode: 'codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voice: 'cove',
    }),
    request: async (method, params): Promise<Json> => {
      engineRequests.push({ method, params: params as Record<string, unknown> });
      if (method === 'session/realtimeStart') {
        return { callId: 'call-r8-1', protocol: 'frameless', transcriptSource: 'engine', answerSdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' };
      }
      if (method === 'session/realtimeStop' && failNextStop) {
        failNextStop = false;
        throw new Error('engine-process-gone');
      }
      return {};
    },
    emit: (_id, event) => { emittedEvents.push(event); },
    onPhaseChange: phase => { phaseTransitions.push(phase); },
  });
  await r8Realtime.state(77);
  const ansA = await r8Realtime.negotiate(77, {
    requestId: 'req-r8-1',
    offerSdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n',
    microphoneMuted: false,
    speakerMuted: false,
  });
  r8Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-r8', requestId: 'req-r8-1', event: { type: 'started', connectTimings: { sdpPostMs: 107, sidebandConnectMs: 38 } } },
  } as never);
  await r8Realtime.control(77, { requestId: 'req-r8-1', generation: ansA.generation, action: 'connected' });
  assert.ok(phaseTransitions.includes('active'), 'onPhaseChange observes active transition');
  assert.deepEqual(r8Realtime.connectionTimingsFor(77, 'req-r8-1'), { sdpPostMs: 107, sidebandConnectMs: 38 });
  assert.equal(r8Realtime.connectionTimingsFor(78, 'req-r8-1'), undefined);
  for (const muted of [true, true, false]) {
    await r8Realtime.control(77, { requestId: 'req-r8-1', generation: ansA.generation, action: 'microphone', muted });
  }
  assert.deepEqual(inputs, ['Audio input inactive.', 'Audio input active.']);

  // Engine enters speaking state (no delegated task): frameless interrupt must succeed.
  r8Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-r8', requestId: 'req-r8-1', event: { type: 'response.output_audio.delta', delta: 'AA==' } },
  } as never);
  assert.equal(r8Realtime.snapshot().activity, 'speaking');
  const interruptedSnap = await r8Realtime.control(77, {
    requestId: 'req-r8-1',
    generation: ansA.generation,
    action: 'interrupt',
  });
  assert.equal(interruptedSnap.activity, 'listening', 'frameless speaking interrupt transitions immediately to listening');
  assert.ok(engineRequests.some(r => r.method === 'session/realtimeInterrupt'));

  // Authoritative engine speech_started emits explicit speech_started event for renderer barge-in.
  r8Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-r8', requestId: 'req-r8-1', event: { type: 'input_audio_buffer.speech_started' } },
  } as never);
  assert.ok(
    emittedEvents.some(e => (e as { type?: string }).type === 'speech_started'),
    'observeEngine emits speech_started event to renderer',
  );

  // appendContext forwards live screen preframe payload to session/realtimeAppendText.
  const appended = await r8Realtime.appendContext('<screen_preframe>1024x640</screen_preframe>', {
    role: 'system',
    imageBase64: 'AAAA',
    imageMimeType: 'image/jpeg',
  });
  assert.equal(appended, true);
  const appendReq = engineRequests.find(r => r.method === 'session/realtimeAppendText');
  assert.equal(appendReq?.params.imageBase64, 'AAAA');
  assert.equal(appendReq?.params.imageMimeType, 'image/jpeg');

  // 8. Fault-injection: failed realtimeStop during releaseActive must still release audio lease (no VOICE_BUSY).
  failNextStop = true;
  await r8Realtime.releaseActive().catch(() => {});
  assert.equal(r8Realtime.reserved(), false, 'failed non-resumable teardown still releases audio lease');
  assert.equal(r8Realtime.snapshot().phase, 'inactive');
  const ansB = await r8Realtime.negotiate(77, {
    requestId: 'req-r8-2',
    offerSdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n',
    microphoneMuted: false,
    speakerMuted: false,
  });
  assert.equal(ansB.sessionId, 'companion-r8', 'subsequent call acquires lease cleanly without VOICE_BUSY');
  await r8Realtime.close();

  // 9. SoftYieldController voice soft-yield pauses briefly without escalating single ambient noises to hard pause.
  const { SoftYieldController } = await import('../main/services/computer-use/soft-yield');
  let hardPaused = 0;
  let nowMs = 1000;
  const sy = new SoftYieldController({
    onEscalateHardPause: () => { hardPaused += 1; },
    now: () => nowMs,
  });
  const y1 = sy.recordVoiceYield('s-voice', 't1', 1500);
  assert.equal(y1.outcome, 'soft_yield');
  assert.equal(sy.snapshot('s-voice').active, true);
  assert.equal(hardPaused, 0);
  nowMs += 1600;
  assert.equal(sy.snapshot('s-voice').active, false, 'voice soft-yield auto-resumes after quiet period');
  assert.equal(hardPaused, 0, 'ambient speech onset does not hard-pause batch');

  // 10. Frameless assistantDelta sets activity to speaking and speech_started -> interrupt avoids VOICE_TASK_UNAVAILABLE race.
  const r9Requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const r9Emitted: unknown[] = [];
  const r9Realtime = new DesktopPetRealtime({
    owns: id => id === 88,
    visible: () => true,
    availability: async () => ({
      available: true,
      sourceId: 'subscription:codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voices: ['cove'],
      defaultVoice: 'cove',
      voice: 'cove',
    }),
    prepare: async () => ({
      sessionId: 'companion-r9',
      engineId: 'engine-r9',
      authMode: 'codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voice: 'cove',
    }),
    request: async (method, params): Promise<Json> => {
      r9Requests.push({ method, params: params as Record<string, unknown> });
      if (method === 'session/realtimeStart') {
        return { callId: 'call-r9-1', protocol: 'frameless', transcriptSource: 'engine', answerSdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n' };
      }
      return {};
    },
    emit: (_id, event) => { r9Emitted.push(event); },
  });
  const ansR9 = await r9Realtime.negotiate(88, {
    requestId: 'req-r9-1',
    offerSdp: 'v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\n',
    microphoneMuted: false,
    speakerMuted: false,
  });
  r9Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-r9', requestId: 'req-r9-1', event: { type: 'started' } },
  } as never);
  await r9Realtime.control(88, { requestId: 'req-r9-1', generation: ansR9.generation, action: 'connected' });
  // Idle interrupt with no task and no speech still fails closed with VOICE_TASK_UNAVAILABLE.
  await assert.rejects(
    () => r9Realtime.control(88, { requestId: 'req-r9-1', generation: ansR9.generation, action: 'interrupt' }),
    /VOICE_TASK_UNAVAILABLE|No task owned/,
  );
  // assistantDelta (Codex Frameless sideband transcript) transitions activity to speaking.
  r9Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: {
      sessionId: 'engine-r9',
      requestId: 'req-r9-1',
      event: { type: 'response.audio_transcript.delta', item_id: 'a-1', delta: '好的，我来帮你' },
    },
  } as never);
  assert.equal(r9Realtime.snapshot().activity, 'speaking', 'assistantDelta sets Frameless activity to speaking');
  // User interrupts mid-speech: observeEngine flips activity to listening and emits speech_started,
  // and the renderer follow-up interrupt() succeeds without VOICE_TASK_UNAVAILABLE.
  r9Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-r9', requestId: 'req-r9-1', event: { type: 'input_audio_buffer.speech_started' } },
  } as never);
  assert.equal(r9Realtime.snapshot().activity, 'listening');
  assert.ok(r9Emitted.some(e => (e as { type?: string }).type === 'speech_started'));
  await r9Realtime.control(88, { requestId: 'req-r9-1', generation: ansR9.generation, action: 'interrupt' });
  assert.ok(
    r9Requests.some(r => r.method === 'session/realtimeInterrupt'),
    'interrupt immediately after speech_started reaches session/realtimeInterrupt without VOICE_TASK_UNAVAILABLE',
  );
  await r9Realtime.close();

  // 11. Pre-frame gating: non-visual launch utterances skip pre-frame capture while visual actions request it,
  //     and task.queued never bypasses the visual gate with an unconditional late pre-frame.
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  assert.equal(shouldCaptureCompanionFirstFrame('打开微信'), false, 'non-visual app launch skips pre-frame capture');
  assert.equal(shouldCaptureCompanionFirstFrame('open Safari'), false, 'English app launch skips pre-frame capture');
  assert.equal(shouldCaptureCompanionFirstFrame('帮我点击右上角的发送按钮'), true, 'visual click instruction requests pre-frame capture');
  const runtimeSrc = readFileSync(join(__dirname, '../../main/app/runtime.ts'), 'utf8');
  const taskQueuedIdx = runtimeSrc.indexOf("event.kind === 'task.queued'");
  const taskStartedIdx = runtimeSrc.indexOf("event.kind === 'task.started'", taskQueuedIdx);
  const taskSupersededIdx = runtimeSrc.indexOf("event.kind === 'task.superseded'", taskStartedIdx);
  assert.ok(taskQueuedIdx > 0 && taskStartedIdx > taskQueuedIdx && taskSupersededIdx > taskStartedIdx,
    'located the queued and started handlers in runtime.ts');
  const taskQueuedSlice = runtimeSrc.slice(taskQueuedIdx, taskSupersededIdx);
  assert.equal(
    taskQueuedSlice.includes('primeRealtimePreFrame'),
    false,
    'task.queued must not unconditionally capture a stale post-delegation pre-frame',
  );
  assert.equal(
    taskQueuedSlice.includes('preemptPendingActions'),
    false,
    'task.queued must not invoke preemptPendingActions (which sends session/realtimeInterrupt and kills the newly queued delegation)',
  );
  const windowsSrc = readFileSync(join(__dirname, '../../main/app/windows.ts'), 'utf8');
  const quickInputWinIdx = windowsSrc.indexOf('export function createQuickInputWindow');
  assert.ok(quickInputWinIdx > 0, 'located createQuickInputWindow in windows.ts');
  const quickInputWinSlice = windowsSrc.slice(quickInputWinIdx, quickInputWinIdx + 550);
  assert.equal(
    quickInputWinSlice.includes("vibrancy: 'hud'"),
    false,
    'createQuickInputWindow must not attach full-frame macOS vibrancy:hud (causes rectangular grey border outside rounded corners)',
  );

  await companionRealtime.close();
  assert.equal(companionRealtime.snapshot().phase, 'inactive');

  // 12. B2-MVP event-driven connected waiter: late `started` wakes immediately without 20ms poll;
  //     early `error`/`closed` fails fast without 15s wait and releases call lease; availability reuse skips duplicate probe.
  let b2AvailabilityCalls = 0;
  const b2Realtime = new DesktopPetRealtime({
    owns: id => id === 99,
    visible: id => id === 99,
    availability: async () => {
      b2AvailabilityCalls += 1;
      return {
        available: true,
        sourceId: 'subscription:codex',
        protocol: 'frameless',
        transcriptSource: 'engine',
        targetSessionId: 'comp-b2',
      };
    },
    prepare: async () => ({
      sessionId: 'comp-b2',
      engineId: 'engine-b2',
      authMode: 'codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
    }),
    request: async (method): Promise<import('../main/ipc/contract').Json> => {
      if (method === 'session/realtimeStart') {
        return { answerSdp: 'v=0\r\ns=b2-early', callId: 'call-b2', protocol: 'frameless', transcriptSource: 'engine' };
      }
      return { ok: true };
    },
    emit: () => {},
  });

  // Prime availability via state(), then negotiate() reuses cached availability without calling availability() again.
  await b2Realtime.state(99);
  assert.equal(b2AvailabilityCalls, 1, 'initial state() fetches availability once');
  const ansLate = await b2Realtime.negotiate(99, {
    requestId: 'req-b2-late',
    offerSdp: 'v=0\r\ns=offer-b2',
    targetSessionId: 'comp-b2',
    microphoneMuted: false,
    speakerMuted: false,
  });
  assert.equal(b2AvailabilityCalls, 1, 'negotiate() reuses fresh availability for matching session');

  // Start control('connected') BEFORE `started` arrives; wake immediately when late `started` arrives.
  const lateConnectedPromise = b2Realtime.control(99, {
    requestId: 'req-b2-late',
    generation: ansLate.generation,
    action: 'connected',
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  const wakeStart = Date.now();
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-b2', requestId: 'req-b2-late', event: { type: 'started', callId: 'call-b2' } },
  } as never);
  const lateState = await lateConnectedPromise;
  const wakeElapsedMs = Date.now() - wakeStart;
  assert.equal(lateState.phase, 'active', 'late started transitions control(connected) to active');
  assert.ok(wakeElapsedMs < 50, `event-driven connected waiter resolved promptly (${wakeElapsedMs}ms)`);
  await b2Realtime.end(99, { requestId: 'req-b2-late', generation: ansLate.generation });

  // Early engine error + closed before `started` must fail fast (< 500ms, never 15s timeout) and release lease.
  const ansFailFast = await b2Realtime.negotiate(99, {
    requestId: 'req-b2-fail',
    offerSdp: 'v=0\r\ns=offer-b2-fail',
    targetSessionId: 'comp-b2',
    microphoneMuted: false,
    speakerMuted: false,
  });
  const failStart = Date.now();
  const failFastPromise = b2Realtime.control(99, {
    requestId: 'req-b2-fail',
    generation: ansFailFast.generation,
    action: 'connected',
  });
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: {
      sessionId: 'engine-b2',
      requestId: 'req-b2-fail',
      event: { type: 'error', error: { message: 'Sideband handshake refused (503)' } },
    },
  } as never);
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: {
      sessionId: 'engine-b2',
      requestId: 'req-b2-fail',
      event: { type: 'closed', reason: 'sideband-failed', finalizationComplete: true },
    },
  } as never);
  let failMessage = '';
  try {
    await failFastPromise;
  } catch (error) {
    failMessage = error instanceof Error ? error.message : String(error);
  }
  const failElapsedMs = Date.now() - failStart;
  assert.ok(failMessage.includes('Sideband handshake refused (503)'), `fail-fast propagated engine error: ${failMessage}`);
  assert.ok(failElapsedMs < 500, `control(connected) failed fast (${failElapsedMs}ms) instead of waiting 15s`);
  assert.equal(b2Realtime.snapshot().phase, 'inactive', 'failed call released lease cleanly');

  // Verify subsequent negotiate succeeds (no VOICE_BUSY leak) and refreshes availability after failure.
  // Also verify Frameless response.audio_transcript.done (from turn.done) transitions speaking -> listening cleanly.
  const ansDone = await b2Realtime.negotiate(99, {
    requestId: 'req-b2-done',
    offerSdp: 'v=0\r\ns=offer-b2-done',
    targetSessionId: 'comp-b2',
    microphoneMuted: false,
    speakerMuted: false,
  });
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: { sessionId: 'engine-b2', requestId: 'req-b2-done', event: { type: 'started', callId: 'call-b2-done' } },
  } as never);
  await b2Realtime.control(99, { requestId: 'req-b2-done', generation: ansDone.generation, action: 'connected' });
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: {
      sessionId: 'engine-b2',
      requestId: 'req-b2-done',
      event: { type: 'response.audio_transcript.delta', item_id: 'a-done-1', delta: '今天是12月29日' },
    },
  } as never);
  assert.equal(b2Realtime.snapshot().activity, 'speaking', 'assistant transcript delta sets speaking');
  b2Realtime.observeEngine({
    type: 'productEvent',
    method: 'session/realtimeEvent',
    params: {
      sessionId: 'engine-b2',
      requestId: 'req-b2-done',
      event: { type: 'response.audio_transcript.done', item_id: 'a-done-1', transcript: '今天是12月29日' },
    },
  } as never);
  assert.equal(b2Realtime.snapshot().activity, 'listening', 'Frameless response.audio_transcript.done resets speaking to listening');
  await b2Realtime.end(99, { requestId: 'req-b2-done', generation: ansDone.generation });

  // Verify subsequent negotiate succeeds (no VOICE_BUSY leak) and refreshes availability after failure.
  const ansRecovered = await b2Realtime.negotiate(99, {
    requestId: 'req-b2-recover',
    offerSdp: 'v=0\r\ns=offer-b2-recover',
    targetSessionId: 'comp-b2',
    microphoneMuted: false,
    speakerMuted: false,
  });
  assert.ok(ansRecovered.generation > ansFailFast.generation, 'subsequent call succeeds without VOICE_BUSY');
  await b2Realtime.close();

  // A native peer can deliver subtitles but cannot take ownership of tasks or the engine handshake.
  const received: string[] = [];
  const native = new DesktopPetRealtime({
    owns: id => id === NATIVE_VOICE_OWNER, visible: () => true,
    availability: async () => ({ available: true, protocol: 'public' }),
    prepare: async () => ({ sessionId: 'native', engineId: 'media' }),
    request: async () => ({ callId: 'local', answerSdp: 'v=0\r\n' }),
    emit: () => {}, onEngineEvent: event => received.push(event.kind),
  });
  const owner = NATIVE_VOICE_OWNER;
  await native.negotiate(owner, { requestId: 'peer', microphoneMuted: false, speakerMuted: false, offerSdp: 'v=0\r\n' });
  const subtitle = { type: 'response.audio_transcript.delta', item_id: 's', delta: 'hello' };
  native.observePeer(77, 'peer', subtitle);
  native.observePeer(owner, 'expired', subtitle);
  native.observePeer(owner, 'peer', { type: 'started' });
  native.observePeer(owner, 'peer', { type: 'task.started', turnId: 'forged', owned: true });
  native.observePeer(owner, 'peer', subtitle);
  assert.deepEqual(received, [subtitle.type]);
  assert.equal(native.snapshot().transcript[0]?.text, 'hello');
  await native.release(owner);
  native.observePeer(owner, 'peer', subtitle);
  assert.equal(received.length, 1);

  const vector = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/desktop-pet-voice-vectors.json'), 'utf8')).screenVideo;
  const sentVideo: Array<Record<string, Json>> = [];
  let visible = true;
  const played: string[] = [];
  const socket = new DesktopPetRealtime({
    owns: id => id === owner, visible: () => visible,
    availability: async () => ({ available: true, protocol: vector.protocol, sourceId: 'local' }),
    prepare: async () => ({ sessionId: 'live', engineId: 'engine-live', protocol: vector.protocol, modelProviderId: 'local' }),
    request: async (method, params) => {
      if (method === vector.method) sentVideo.push(params);
      if (method === 'session/realtimeStart') assert.equal(params.offerSdp, undefined);
      return { callId: 'socket', protocol: vector.protocol, transcriptSource: 'engine' };
    },
    emit: (_, event) => { if (event.type === 'audio') played.push(event.audio); },
  });
  const frame = { imageBase64: '/9j/2Q==', seq: 1, capturedAtMs: Date.now(), streamId: 'stream', keyframe: true };
  for (const codec of ['unknown', vector.codec]) {
    const requestId = 'call-' + codec;
    const { generation } = await socket.negotiate(owner, { requestId, microphoneMuted: false, speakerMuted: true });
    assert.equal(socket.snapshot().transport, vector.transport);
    await socket.appendVideo('live', frame);
    socket.observeEngine({ type: 'productEvent', method: 'session/realtimeEvent',
      params: { sessionId: 'engine-live', requestId, event: { type: 'started', videoCodec: codec } } } as never);
    await socket.control(owner, { requestId, generation, action: 'connected' });
    const receive = (event: Record<string, string>) => socket.observeEngine({
      type: 'productEvent', method: 'session/realtimeEvent', params: { sessionId: 'engine-live', requestId, event },
    } as never);
    receive({ type: 'response.output_audio.delta', delta: 'AAAB' });
    receive({ type: 'response.output_text.done', text: '杭州 9°', item_id: 'weather' });
    assert.equal(socket.snapshot().transcript.at(-1)?.text, '杭州 9°');
    assert.deepEqual(played, []);
    await socket.control(owner, { requestId, generation, action: 'speaker', muted: false });
    receive({ type: 'response.output_audio.delta', delta: 'AAAC' });
    assert.deepEqual(played.splice(0), ['AAAC']);
    await socket.appendVideo('other', frame);
    visible = false;
    await socket.appendVideo('live', frame);
    visible = true;
    await socket.appendVideo('live', frame);
    await socket.release(owner);
    await socket.appendVideo('live', frame);
  }
  assert.deepEqual(sentVideo, [{ ...frame, requestId: 'call-' + vector.codec, sessionId: 'engine-live' }]);
  await socket.close();

  if (process.platform === 'darwin') {
    const events: string[] = [];
    let grant!: (value: {ok: boolean}) => void;
    const permission = new Promise<{ok: boolean}>(resolve => { grant = resolve; });
    const unexpected = async () => { throw new Error('Unexpected microphone input'); };
    const client = new NativeCompanionVoice({
      executable: join(__dirname, '../../native/artifacts/computer-use', 'darwin-' + process.arch, 'klaus-voice-peer'),
      realtime: native, visible: () => true, telemetry: state => events.push(state.phase),
      submit: assert.fail, review: assert.fail, timings: assert.fail, log: assert.fail,
      voice: {
        attachOwner: id => assert.equal(id, owner), microphone: async () => permission,
        cancel: async () => ({ ok: true }), config: unexpected, start: unexpected, audio: unexpected,
        stop: unexpected, transcribe: unexpected,
      },
    });
    client.command({ action: 'prewarm' });
    client.command({ action: 'pttStart' });
    await new Promise(resolve => setImmediate(resolve));
    client.command({ action: 'pttEnd' });
    grant({ ok: true });
    await client.stop();
    assert.equal(client.busy(), false);
    assert.equal(native.reserved(), false);
    assert.deepEqual(events, ['connecting', 'inactive']);
  }
  await native.close();

  // 14. Async local speech voice enumeration, command/flag injection sanitization,
  //     ScreenRtc -v forwarding, unavailable voice fallback, zero-reconnect live voice switch,
  //     Tier 2 fallback speech reader, and Tier 1 NativeCompanionVoice live cloud voice reconnect.
  assert.equal(sanitizeCompanionVoiceName(''), '');
  assert.equal(sanitizeCompanionVoiceName('  default '), '');
  assert.equal(sanitizeCompanionVoiceName(' Tingting '), 'Tingting');
  assert.equal(sanitizeCompanionVoiceName('Eddy (中文（中国大陆）)'), 'Eddy (中文（中国大陆）)');
  assert.equal(sanitizeCompanionVoiceName('-o /tmp/evil.aiff'), '');
  assert.equal(sanitizeCompanionVoiceName('--input-file=/etc/passwd'), '');
  assert.equal(sanitizeCompanionVoiceName('Tingting\n-o'), '');
  assert.equal(sanitizeCompanionVoiceName('Tingting; id'), '');
  assert.equal(sanitizeCompanionVoiceName('../Tingting'), '');

  const nonMacVoices = await listLocalSpeechVoices({
    platform: 'win32',
    execSay: async () => {
      throw new Error('should not execute say on non-macOS');
    },
  });
  assert.deepEqual(nonMacVoices, { supported: false, voices: [] });

  const sampleSayList = [
    'Samantha            en_US    # Hello! My name is Samantha.',
    'Kyoko               ja_JP    # こんにちは、私の名前はKyokoです。',
    'Tingting            zh_CN    # 你好！我叫婷婷。',
    'Eddy (中文（中国大陆）)     zh_CN    # 你好！我叫Eddy。',
    '-malicious          en_US    # should be dropped',
  ].join('\n');
  const parsedSay = parseSayVoiceListOutput(sampleSayList);
  assert.equal(parsedSay.allVoiceNames.has('Kyoko'), true);
  assert.equal(parsedSay.allVoiceNames.has('-malicious'), false);
  const macVoices = await listLocalSpeechVoices({
    platform: 'darwin',
    execSay: async (file, args) => {
      assert.equal(file, '/usr/bin/say');
      assert.deepEqual([...args], ['-v', '?']);
      return sampleSayList;
    },
  });
  assert.equal(macVoices.supported, true);
  assert.deepEqual(macVoices.voices, [
    { name: 'Eddy (中文（中国大陆）)', locale: 'zh_CN' },
    { name: 'Tingting', locale: 'zh_CN' },
    { name: 'Samantha', locale: 'en_US' },
  ]);

  // ScreenRtc: empty default -> no -v; non-empty -> -v <voice>; unavailable voice non-zero exit -> auto fallback without -v;
  // changing voiceName kills active say process WITHOUT disconnecting or invalidating ScreenRtc reservation/connection.
  const sayCalls: Array<{
    command: string;
    args: string[];
    text: string;
    killed: boolean;
    proc: EventEmitter;
  }> = [];
  let failVoiceOnce = 'MissingVoicePack';
  const mockSpawnSay = ((command: string, args: readonly string[]) => {
    const proc = new EventEmitter() as any;
    const record = { command, args: [...args], text: '', killed: false, proc };
    sayCalls.push(record);
    const stdin = new EventEmitter() as any;
    stdin.end = (chunk?: string) => {
      if (typeof chunk === 'string') record.text += chunk;
      const vIdx = record.args.indexOf('-v');
      if (vIdx >= 0 && record.args[vIdx + 1] === failVoiceOnce) {
        setImmediate(() => proc.emit('exit', 1, null));
      }
    };
    proc.stdin = stdin;
    proc.kill = () => {
      record.killed = true;
      return true;
    };
    return proc;
  }) as any;

  let rtcNegotiateCount = 0;
  let rtcChannelCloseCount = 0;
  const screenRtc = new ScreenRtc({
    openChannel: receive => ({
      send: row => {
        if (row.action === 'prepare') {
          setImmediate(() => receive({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' }));
        } else if (row.action === 'answer') {
          setImmediate(() => receive({ type: 'connected' }));
        } else if (row.action === 'activate') {
          setImmediate(() => receive({ type: 'active' }));
        }
      },
      close: () => {
        rtcChannelCloseCount += 1;
      },
    }),
    negotiate: async () => {
      rtcNegotiateCount += 1;
      return { sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n', cacheExpiresAtMs: Date.now() + 60_000 };
    },
    subscribe: () => () => {},
    execute: (async () => ({ status: 'ok' })) as any,
    microphone: async () => true,
    review: (() => ({ pending: () => false, available: true, audio: () => {}, close: () => {} })) as any,
    label: () => {},
    telemetry: () => {},
    current: () => true,
    trace: () => {},
    spawnSay: mockSpawnSay,
    isVoiceUnavailable: () => false,
  });

  screenRtc.reserve('comp-rtc-1');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(rtcNegotiateCount, 1);
  assert.equal(screenRtc.hasValidReservation('comp-rtc-1'), true);

  applyCompanionVoiceSettingsToTargets(
    { companionVoiceReply: true, companionVoiceSpeed: 1.0, companionVoiceName: '' },
    { screenRtc },
  );
  screenRtc.speakText('系统默认音色');
  assert.equal(sayCalls.length, 1);
  assert.equal(sayCalls[0]!.command, '/usr/bin/say');
  assert.deepEqual(sayCalls[0]!.args, ['-r', '180']);

  // Live voice switch while ScreenRtc connection is reserved/warm: kills active `say`, keeps RTC connection alive!
  applyCompanionVoiceSettingsToTargets(
    { companionVoiceReply: true, companionVoiceSpeed: 1.25, companionVoiceName: 'Tingting' },
    { screenRtc },
  );
  assert.equal(sayCalls[0]!.killed, true);
  assert.equal(rtcChannelCloseCount, 0);
  assert.equal(rtcNegotiateCount, 1);
  assert.equal(screenRtc.hasValidReservation('comp-rtc-1'), true);

  screenRtc.speakText('你好，我是婷婷');
  assert.equal(sayCalls.length, 2);
  assert.deepEqual(sayCalls[1]!.args, ['-v', 'Tingting', '-r', '225']);
  assert.equal(sayCalls[1]!.text, '你好，我是婷婷');

  // Unavailable voice automatically falls back to omitting -v without turning speaker off or dropping ScreenRtc
  screenRtc.setVoiceName(failVoiceOnce);
  assert.equal(sayCalls[1]!.killed, true);
  screenRtc.speakText('自动回退默认音色');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sayCalls.length, 4);
  assert.deepEqual(sayCalls[2]!.args, ['-v', 'MissingVoicePack', '-r', '225']);
  assert.deepEqual(sayCalls[3]!.args, ['-r', '225']);
  assert.equal(sayCalls[3]!.text, '自动回退默认音色');
  assert.equal(screenRtc.speaker, true);
  assert.equal(rtcChannelCloseCount, 0);
  assert.equal(screenRtc.hasValidReservation('comp-rtc-1'), true);
  screenRtc.stop();

  // Tier 2 fallback text replies reuse the same LocalSaySpeechReader when companionVoiceReply === true
  const tier2SayCalls: Array<{ args: string[]; text: string; killed: boolean }> = [];
  let tier0Active = false;
  let tier1Active = false;
  const fallbackCoordinator = new CompanionFallbackSpeechCoordinator(
    {
      isScreenRealtimeActive: () => tier0Active,
      isCloudRealtimeActive: () => tier1Active,
    },
    {
      spawnSay: ((_cmd: string, args: readonly string[]) => {
        const proc = new EventEmitter() as any;
        const entry = { args: [...args], text: '', killed: false };
        tier2SayCalls.push(entry);
        const stdin = new EventEmitter() as any;
        stdin.end = (chunk?: string) => {
          if (typeof chunk === 'string') entry.text += chunk;
        };
        proc.stdin = stdin;
        proc.kill = () => {
          entry.killed = true;
          return true;
        };
        return proc;
      }) as any,
      isVoiceUnavailable: () => false,
    },
  );
  applyCompanionVoiceSettingsToTargets(
    { companionVoiceReply: true, companionVoiceSpeed: 1.0, companionVoiceName: 'Samantha' },
    { screenRtc: fallbackCoordinator.reader },
  );
  // Deduplicates message_complete followed by done for the same reply
  fallbackCoordinator.onAssistantReply('comp-claude', 'Here is your summary.', false);
  fallbackCoordinator.onAssistantReply('comp-claude', 'Here is your summary.', true);
  assert.equal(tier2SayCalls.length, 1);
  assert.deepEqual(tier2SayCalls[0]!.args, ['-v', 'Samantha', '-r', '180']);
  assert.equal(tier2SayCalls[0]!.text, 'Here is your summary.');

  // Starting a new turn kills active Tier 2 speech immediately
  fallbackCoordinator.onTurnStarted('comp-claude');
  assert.equal(tier2SayCalls[0]!.killed, true);

  // Stays silent when Tier 0 or Tier 1 realtime audio is active
  tier1Active = true;
  fallbackCoordinator.onAssistantReply('comp-claude', 'Spoken by cloud realtime', true);
  assert.equal(tier2SayCalls.length, 1);
  tier1Active = false;

  // Tier 1 (NativeCompanionVoice): changing cloud realtime_voice during an active call releases and reconnects immediately
  let configuredCloudVoice = 'marin';
  const negotiatedVoices: string[] = [];
  let tier1PeerCreations = 0;
  let tier1PeerCloses = 0;
  const tier1Realtime = new DesktopPetRealtime({
    owns: id => id === NATIVE_VOICE_OWNER,
    visible: () => true,
    availability: async () => ({
      available: true,
      sourceId: 'subscription:codex',
      protocol: 'frameless',
      transport: 'webrtc',
      transcriptSource: 'engine',
      voices: ['marin', 'cedar'],
      defaultVoice: 'marin',
      voice: configuredCloudVoice,
    }),
    prepare: async () => ({
      sessionId: 'comp-tier1-session',
      engineId: 'engine-comp-tier1',
      authMode: 'codex',
      protocol: 'frameless',
      transcriptSource: 'engine',
      voice: configuredCloudVoice,
    }),
    request: async (method, params) => {
      if (method === 'session/realtimeStart') {
        negotiatedVoices.push(String(params.voice ?? ''));
        return {
          callId: 'call-tier1-' + negotiatedVoices.length,
          answerSdp: 'v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\n',
          protocol: 'frameless',
          transcriptSource: 'engine',
        };
      }
      return { ok: true };
    },
    emit: () => {},
  });
  const tier1NativeVoice = new NativeCompanionVoice({
    openChannel: receive => {
      tier1PeerCreations += 1;
      return {
        send: row => {
          if (row.action === 'prepare') setImmediate(() => receive({ type: 'offer', sdp: 'v=0\r\na=offer\r\n' }));
          else if (row.action === 'answer') setImmediate(() => receive({ type: 'connected' }));
          else if (row.action === 'activate') setImmediate(() => receive({ type: 'active' }));
        },
        close: () => {
          tier1PeerCloses += 1;
        },
      };
    },
    realtime: tier1Realtime,
    visible: () => true,
    telemetry: () => {},
    submit: async () => {},
    review: () => false,
    timings: () => {},
    log: () => {},
    voice: {
      attachOwner: () => {},
      microphone: async () => ({ ok: true }),
      cancel: async () => ({ ok: true }),
      config: async () => ({ sourceAvailable: true, streaming: false, source: 'test' }),
      start: async () => ({ ok: true }),
      audio: () => {},
      stop: async () => ({ ok: true, text: '' }),
      transcribe: async () => ({ ok: true, text: '' }),
    } as any,
  });

  tier1NativeVoice.command({ action: 'setMuted', muted: false, sessionId: 'comp-tier1-session' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(tier1NativeVoice.hasActiveRealtimeCall(), true);
  assert.deepEqual(negotiatedVoices, ['marin']);
  assert.equal(tier1PeerCreations, 1);

  configuredCloudVoice = 'cedar';
  await tier1Realtime.refreshAvailability();
  const reconnected = await tier1NativeVoice.reconnectForVoicePreferenceChange('comp-tier1-session');
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(reconnected, true);
  assert.equal(tier1PeerCloses, 1);
  assert.equal(tier1PeerCreations, 2);
  assert.deepEqual(negotiatedVoices, ['marin', 'cedar']);
  assert.equal(tier1NativeVoice.hasActiveRealtimeCall(), true);

  await tier1NativeVoice.stop();
  await tier1Realtime.close();
  console.log('screen-companion-realtime: 14 passed, 0 failed, 0 info');
  process.exitCode = 0;
}

run().catch(error => {
  console.error(error);
  process.exit(1);
});
