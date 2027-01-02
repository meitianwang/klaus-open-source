import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { ScreenCommandExecuteResult } from '../main/app/screen-commands';
import {
  createEngineGeminiLiveTransport,
  DEFAULT_GEMINI_DEVELOPER_LIVE_MODEL,
  FALLBACK_GEMINI_LIVE_MODEL,
  hasLocalVertexAdcOrOAuth,
  ScreenGeminiLive,
  VERTEX_GEMINI_LIVE_MODEL,
  type EngineRpcClientLike,
  type ScreenVideoFramePacket,
} from '../main/app/screen-gemini-live';
import type { VoiceChannel } from '../main/app/native-companion-voice';
import type { NativeCompanionVoiceTelemetry } from '../main/app/quick-input';
import { VoiceReview } from '../main/app/screen-voice-review';
import {
  resolveScreenRealtimeTier0Route,
  type ScreenRealtimeTier0Protocol,
  type ScreenRealtimeTier0Route,
} from '../main/pets/realtime-source';
import type { CompactDslActionDescriptor } from '../main/services/computer-use/streaming-dsl-executor';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const ENABLED_PROTOCOLS: readonly ScreenRealtimeTier0Protocol[] = [
  'screen-rtc',
  'gemini-live',
];

function createLoudPcm16Buffer(samples = 320, amplitude = 12_000): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const val = i % 2 === 0 ? amplitude : -amplitude;
    buf.writeInt16LE(val, i * 2);
  }
  return buf;
}

interface FakePeerRig {
  sent: Array<Record<string, unknown>>;
  closed: boolean;
  emitPeerRow: (row: Record<string, unknown>) => void;
  failPeer: (err: Error) => void;
  openChannel: (
    receive: (row: Record<string, unknown>) => void,
    failed: (error: Error) => void,
  ) => VoiceChannel;
}

function createFakePeerRig(): FakePeerRig {
  const sent: Array<Record<string, unknown>> = [];
  let closed = false;
  let onReceive: ((row: Record<string, unknown>) => void) | undefined;
  let onFailed: ((err: Error) => void) | undefined;

  return {
    sent,
    get closed() {
      return closed;
    },
    emitPeerRow(row) {
      onReceive?.(row);
    },
    failPeer(err) {
      onFailed?.(err);
    },
    openChannel(receive, failed) {
      closed = false;
      onReceive = receive;
      onFailed = failed;
      return {
        send(row: Record<string, unknown>) {
          sent.push(row);
          if (row.action === 'activate') {
            queueMicrotask(() => {
              receive({ type: 'active', voiceProcessing: false });
            });
          }
        },
        close() {
          closed = true;
        },
      };
    },
  };
}

interface RpcCallRecord {
  method: string;
  params: Record<string, unknown>;
}

function createFakeEngineRig(options?: {
  onStart?: (
    params: Record<string, unknown>,
    attempt: number,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}) {
  const calls: RpcCallRecord[] = [];
  let startAttempts = 0;
  const client: EngineRpcClientLike = {
    async requestWithTimeout(method, rawParams) {
      const params =
        rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
          ? (rawParams as Record<string, unknown>)
          : {};
      calls.push({ method, params });
      if (method === 'session/realtimeStart') {
        startAttempts += 1;
        if (options?.onStart) {
          return await options.onStart(params, startAttempts);
        }
        return {
          callId: `rtc_gemini_${startAttempts}`,
          protocol: 'gemini-live',
          transcriptSource: 'engine',
          voices: [],
        };
      }
      if (method === 'session/realtimePrewarm') {
        return { ok: true };
      }
      return {};
    },
  };

  return {
    calls,
    get startAttempts() {
      return startAttempts;
    },
    client,
  };
}

function createTestSessionHarness(options?: {
  route?: ScreenRealtimeTier0Route;
  onStart?: (
    params: Record<string, unknown>,
    attempt: number,
  ) => Promise<Record<string, unknown>> | Record<string, unknown>;
  executeImpl?: (
    sessionId: string,
    action: CompactDslActionDescriptor,
    signal: AbortSignal,
  ) => Promise<ScreenCommandExecuteResult>;
}) {
  const peerRig = createFakePeerRig();
  const engineRig = createFakeEngineRig({ onStart: options?.onStart });
  const executedActions: CompactDslActionDescriptor[] = [];
  const labels: string[] = [];
  const assistantReplies: Array<{ sessionId: string; text: string }> = [];
  const telemetryLog: NativeCompanionVoiceTelemetry[] = [];
  const traces: Array<{ name: string; values?: Record<string, string | number | boolean> }> = [];
  const interruptedSessions: string[] = [];
  const endedCalls: Array<{ sessionId: string; failed: boolean; wasActive: boolean }> = [];

  let activeFrameListener: ((frame: ScreenVideoFramePacket) => Promise<boolean>) | undefined;
  let subscribeCount = 0;
  let unsubscribeCount = 0;
  let refreshCount = 0;
  let revision = 1;
  let micGranted = true;
  let currentActive = true;

  let currentRoute: ScreenRealtimeTier0Route =
    options?.route
    ?? resolveScreenRealtimeTier0Route({
      activeAuthSource: 'gemini',
      nativePanelAvailable: true,
      geminiSource: { configured: true },
      enabledProtocols: ENABLED_PROTOCOLS,
    });

  const transport = createEngineGeminiLiveTransport({
    followHistory: async () => {},
    resolveEngineSessionId: sid => `eng_${sid}`,
    isCompanionSession: () => true,
    client: async () => engineRig.client,
  });

  const session = new ScreenGeminiLive({
    openChannel: peerRig.openChannel,
    current: () => currentActive,
    resolveRoute: () => currentRoute,
    buildScreenContext: sid => `Screen context for ${sid}`,
    reasoningEffort: () => 'low',
    transport,
    subscribeFrames: (_sid, send) => {
      subscribeCount += 1;
      activeFrameListener = send;
      return () => {
        unsubscribeCount += 1;
        if (activeFrameListener === send) {
          activeFrameListener = undefined;
        }
      };
    },
    refreshVideo: async () => {
      refreshCount += 1;
    },
    execute: async (sid, action, signal) => {
      executedActions.push(action);
      if (options?.executeImpl) {
        return await options.executeImpl(sid, action, signal);
      }
      return { ok: true };
    },
    microphone: async () => micGranted,
    review: () =>
      new VoiceReview(
        '/nonexistent/klaus-speech-helper',
        'en-US',
        () => false,
        () => {},
        () => {},
      ),
    label: text => labels.push(text),
    onAssistantReply: (sessionId, text) => assistantReplies.push({ sessionId, text }),
    contextRevision: () => revision,
    telemetry: value => telemetryLog.push(value),
    trace: (name, values) => traces.push({ name, values }),
    onInterrupted: sid => interruptedSessions.push(sid),
    onCallEnded: (sessionId, failed, wasActive) =>
      endedCalls.push({ sessionId, failed, wasActive }),
  });

  const emitRealtimeEvent = (
    sessionId: string,
    requestId: string,
    event: Record<string, unknown>,
  ) => {
    session.observeEngine({
      type: 'productEvent',
      method: 'session/realtimeEvent',
      params: {
        sessionId: `eng_${sessionId}`,
        requestId,
        event,
      },
    });
  };

  return {
    session,
    peerRig,
    engineRig,
    executedActions,
    labels,
    assistantReplies,
    telemetryLog,
    traces,
    interruptedSessions,
    endedCalls,
    emitRealtimeEvent,
    setRoute(next: ScreenRealtimeTier0Route) {
      currentRoute = next;
    },
    setRevision(next: number) {
      revision = next;
    },
    setMicGranted(next: boolean) {
      micGranted = next;
    },
    setCurrentActive(next: boolean) {
      currentActive = next;
    },
    get subscribeCount() {
      return subscribeCount;
    },
    get unsubscribeCount() {
      return unsubscribeCount;
    },
    get refreshCount() {
      return refreshCount;
    },
    get hasActiveFrameSubscription() {
      return Boolean(activeFrameListener);
    },
    async pushFrame(frame: Partial<ScreenVideoFramePacket> = {}): Promise<boolean> {
      if (!activeFrameListener) return false;
      return await activeFrameListener({
        streamId: frame.streamId ?? 'display-main',
        seq: frame.seq ?? 1,
        width: frame.width ?? 1440,
        height: frame.height ?? 900,
        capturedAtMs: frame.capturedAtMs ?? Date.now(),
        mimeType: 'image/jpeg',
        imageBase64: frame.imageBase64 ?? '/9j/4AAQSkZJRgABAQAAAQABAAD/',
        keyframe: frame.keyframe ?? true,
      });
    },
  };
}

h.test('setup handshake registers 5 Gemini screen tools, defaults to gemini-4-live, and bridges 16kHz/24kHz audio + captions', async () => {
  const rig = createTestSessionHarness();
  rig.session.setSpeaker(true);

  rig.session.reserve('comp-1');
  assertEqual(rig.session.hasValidReservation('comp-1'), true, 'reservation becomes valid');
  await sleep(10);
  const prewarmCall = rig.engineRig.calls.find(c => c.method === 'session/realtimePrewarm');
  assert(Boolean(prewarmCall), 'reserve triggers session/realtimePrewarm');
  assertEqual(prewarmCall?.params.protocol, 'gemini-live', 'prewarm targets gemini-live');
  assertEqual(prewarmCall?.params.authMode, 'gemini', 'prewarm passes authMode=gemini');

  // Context revision bump invalidates stale reservation cleanly.
  rig.setRevision(2);
  rig.session.updateContext('comp-1');
  assertEqual(rig.session.hasValidReservation('comp-1'), false, 'stale context clears reservation');

  await rig.session.command('comp-1', { action: 'setMuted', muted: false });
  const startCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeStart');
  assert(Boolean(startCall), 'activating mic starts Gemini Live session');
  assertEqual(startCall?.params.protocol, 'gemini-live', 'protocol is gemini-live');
  assertEqual(startCall?.params.authMode, 'gemini', 'authMode is gemini');

  const requestId = String(startCall?.params.requestId ?? '');
  const parsedInstructions = JSON.parse(String(startCall?.params.instructions ?? '{}')) as {
    klausGeminiLiveSetup?: {
      model: string;
      fallbackModel?: string;
      systemInstruction: string;
      tools: Array<{ functionDeclarations: Array<{ name: string; behavior: string }> }>;
    };
  };
  const setup = parsedInstructions.klausGeminiLiveSetup!;
  assertEqual(setup.model, DEFAULT_GEMINI_DEVELOPER_LIVE_MODEL, 'defaults to gemini-4-live');
  assertEqual(setup.fallbackModel, FALLBACK_GEMINI_LIVE_MODEL, 'declares gemini-3.8-live fallback');
  assert(
    setup.systemInstruction.includes('Screen context for comp-1')
      && setup.systemInstruction.includes('[0, 1000]'),
    'systemInstruction embeds screen context and [0, 1000] coordinate contract',
  );
  const declNames = setup.tools[0]?.functionDeclarations.map(d => d.name) ?? [];
  assertEqual(
    declNames.join(','),
    'screen_pointer,screen_keyboard,screen_annotate,screen_confirm,screen_session',
    'setup registers all 5 Gemini Live screen function declarations',
  );

  // Verify VoicePeer was activated in socket mode (16kHz uplink / 24kHz downlink).
  const activateCmd = rig.peerRig.sent.find(cmd => cmd.action === 'activate');
  assertEqual(activateCmd?.socket, true, 'VoicePeer runs in socket=true PCM mode');
  assertEqual(activateCmd?.speakerMuted, false, 'VoicePeer speaker unmuted when speaker=true');

  // Uplink 16kHz PCM chunk forwards to session/realtimeAppendAudio.
  const uplinkBase64 = createLoudPcm16Buffer().toString('base64');
  rig.peerRig.emitPeerRow({
    type: 'audio',
    direction: 'uplink',
    audio: uplinkBase64,
  });
  await sleep(15);
  const audioCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeAppendAudio');
  assertEqual(audioCall?.params.audio, uplinkBase64, 'forwards 16kHz uplink PCM to engine');

  // Downlink 24kHz PCM chunk plays through VoicePeer, and muting speaker silences playback.
  rig.emitRealtimeEvent('comp-1', requestId, {
    type: 'started',
    model: 'gemini-4-live',
    fallbackUsed: false,
  });
  assertEqual(rig.session.currentModel, 'gemini-4-live', 'records negotiated model');

  rig.emitRealtimeEvent('comp-1', requestId, {
    type: 'response.audio.delta',
    delta: 'AAECAw==',
    sampleRate: 24000,
  });
  const playCmd = rig.peerRig.sent.find(cmd => cmd.action === 'play');
  assertEqual(playCmd?.audio, 'AAECAw==', 'plays 24kHz downlink PCM through VoicePeer');

  rig.session.setSpeaker(false);
  assert(
    rig.peerRig.sent.some(cmd => cmd.action === 'silence' && cmd.value === true),
    'muting speaker sends silence=true immediately',
  );

  // Streaming captions + turnComplete commit assistant reply.
  rig.emitRealtimeEvent('comp-1', requestId, {
    type: 'response.output_audio_transcript.delta',
    delta: 'Click the ',
  });
  rig.emitRealtimeEvent('comp-1', requestId, {
    type: 'response.output_audio_transcript.delta',
    delta: 'Export button.',
  });
  rig.emitRealtimeEvent('comp-1', requestId, {
    type: 'gemini.turn_complete',
    transcript: 'Click the Export button.',
  });
  assertEqual(
    rig.assistantReplies[0]?.text,
    'Click the Export button.',
    'commits final assistant reply on turn_complete',
  );

  rig.session.stop();
});

h.test('automatic model fallback switches from gemini-4-live to gemini-3.8-live without retrying 401 auth errors', async () => {
  // Case A: Host-level fallback when primary `gemini-4-live` start rejects with model-not-found.
  const fallbackRig = createTestSessionHarness({
    onStart: (params, attempt) => {
      const setup = (JSON.parse(String(params.instructions)) as {
        klausGeminiLiveSetup: { model: string };
      }).klausGeminiLiveSetup;
      if (attempt === 1) {
        assertEqual(setup.model, 'gemini-4-live', 'first attempt uses gemini-4-live');
        throw new Error('Gemini Live setup rejected: models/gemini-4-live is not found (404)');
      }
      assertEqual(setup.model, 'gemini-3.8-live', 'second attempt falls back to gemini-3.8-live');
      return {
        callId: 'rtc_fallback_ok',
        protocol: 'gemini-live',
      };
    },
  });

  await fallbackRig.session.activate('comp-fb');
  assertEqual(fallbackRig.engineRig.startAttempts, 2, 'retried once with fallback model');
  assertEqual(fallbackRig.session.currentModel, 'gemini-3.8-live', 'active model is gemini-3.8-live');
  assertEqual(fallbackRig.session.usedModelFallback, true, 'marks fallbackUsed=true');
  fallbackRig.session.stop();

  // Case B: Engine-level fallback reported via `started` event (`fallbackUsed: true`).
  const engineFallbackRig = createTestSessionHarness();
  await engineFallbackRig.session.activate('comp-eng-fb');
  const startCall = engineFallbackRig.engineRig.calls.find(
    c => c.method === 'session/realtimeStart',
  )!;
  engineFallbackRig.emitRealtimeEvent('comp-eng-fb', String(startCall.params.requestId), {
    type: 'started',
    model: 'gemini-3.8-live',
    fallbackUsed: true,
  });
  assertEqual(engineFallbackRig.session.currentModel, 'gemini-3.8-live', 'adopts engine fallback model');
  assertEqual(engineFallbackRig.session.usedModelFallback, true, 'records engine fallbackUsed');
  engineFallbackRig.session.stop();

  // Case C: 401 invalid API key fails fast without wasting a fallback attempt.
  const authFailRig = createTestSessionHarness({
    onStart: () => {
      throw new Error('401 UNAUTHENTICATED: API key not valid (API_KEY_INVALID)');
    },
  });
  let threw = false;
  try {
    await authFailRig.session.activate('comp-auth-err');
  } catch {
    threw = true;
  }
  assertEqual(threw, true, 'invalid API key rejects activation');
  assertEqual(authFailRig.engineRig.startAttempts, 1, '401 does not trigger model fallback');
});

h.test('regional Vertex AI uses gemini-3.8-live while global Vertex, reverse proxies, and antigravity fall back cleanly', async () => {
  // Cross-platform local ADC detection helper checks win32 APPDATA and POSIX ~/.config/gcloud.
  assertEqual(
    hasLocalVertexAdcOrOAuth(undefined, {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      fileExists: p => p === '/Users/alice/.config/gcloud/application_default_credentials.json',
    }),
    true,
    'detects POSIX gcloud ADC file',
  );
  assertEqual(
    hasLocalVertexAdcOrOAuth(undefined, {
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      platform: 'win32',
      fileExists: p => p.includes('gcloud') && p.endsWith('application_default_credentials.json'),
    }),
    true,
    'detects Windows APPDATA gcloud ADC file',
  );
  assertEqual(
    hasLocalVertexAdcOrOAuth(undefined, {
      env: {},
      platform: 'darwin',
      homeDir: '/Users/alice',
      fileExists: () => false,
    }),
    false,
    'returns false when no ADC or bearer token exists',
  );

  // Regional Vertex AI (`us-central1` + projectId + ADC) activates `gemini-live` with `gemini-3.8-live`.
  const vertexRoute = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:vtx-regional',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'vtx-regional',
        provider: 'vertex',
        baseUrl:
          'https://us-central1-aiplatform.googleapis.com/v1/projects/klaus-prod-01/locations/us-central1',
        hasCredential: true,
        hasVertexOAuthOrAdc: true,
      },
    ],
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(vertexRoute.active, true, 'regional Vertex route is active');
  assertEqual(vertexRoute.variant, 'vertex-ai', 'route variant is vertex-ai');
  assertEqual(vertexRoute.recommendedModel, VERTEX_GEMINI_LIVE_MODEL, 'Vertex selects gemini-3.8-live');

  const vertexRig = createTestSessionHarness({ route: vertexRoute });
  await vertexRig.session.activate('comp-vtx');
  const startCall = vertexRig.engineRig.calls.find(c => c.method === 'session/realtimeStart')!;
  assertEqual(startCall.params.modelProviderId, 'vtx-regional', 'passes custom modelProviderId');
  const vertexSetup = (JSON.parse(String(startCall.params.instructions)) as {
    klausGeminiLiveSetup: { model: string; fallbackModel?: string };
  }).klausGeminiLiveSetup;
  assertEqual(vertexSetup.model, 'gemini-3.8-live', 'Vertex starts directly on gemini-3.8-live');
  assertEqual(vertexSetup.fallbackModel, undefined, 'Vertex has no secondary fallback model');
  vertexRig.session.stop();

  // `global` Vertex, unofficial proxy, and `antigravity` OAuth must stay inactive (`active: false`).
  const blockedRoutes = [
    resolveScreenRealtimeTier0Route({
      activeAuthSource: 'custom',
      activeModelSelection: 'custom:vtx-global',
      nativePanelAvailable: true,
      customProviders: [
        {
          id: 'vtx-global',
          provider: 'vertex',
          baseUrl: 'https://aiplatform.googleapis.com/v1/projects/klaus-prod-01/locations/global',
          hasVertexOAuthOrAdc: true,
        },
      ],
      enabledProtocols: ENABLED_PROTOCOLS,
    }),
    resolveScreenRealtimeTier0Route({
      activeAuthSource: 'gemini',
      nativePanelAvailable: true,
      geminiSource: {
        configured: true,
        apiBase: 'https://gemini-proxy.thirdparty.example/v1beta',
      },
      enabledProtocols: ENABLED_PROTOCOLS,
    }),
    resolveScreenRealtimeTier0Route({
      activeAuthSource: 'antigravity',
      nativePanelAvailable: true,
      enabledProtocols: ENABLED_PROTOCOLS,
    }),
  ];

  for (const blocked of blockedRoutes) {
    assertEqual(blocked.active, false, `blocked route falls back (${blocked.fallbackReason})`);
    const blockedRig = createTestSessionHarness({ route: blocked });
    blockedRig.session.reserve('comp-blocked');
    assertEqual(blockedRig.session.hasValidReservation('comp-blocked'), false, 'reserve skips inactive route');
    let rejected = false;
    try {
      await blockedRig.session.activate('comp-blocked');
    } catch {
      rejected = true;
    }
    assertEqual(rejected, true, 'activate rejects inactive non-Tier-0 route');
    assertEqual(blockedRig.engineRig.startAttempts, 0, 'never opens engine WS for blocked route');
  }
});

h.test('tool calls execute with [0,1000] denormalization, reject out-of-bounds & input_held, and report annotation notices', async () => {
  const rig = createTestSessionHarness();
  await rig.session.command('comp-tools', { action: 'setMuted', muted: false });
  const startCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeStart')!;
  const requestId = String(startCall.params.requestId);

  // Deliver a 1440 x 900 JPEG screen frame so `[0, 1000]` coordinates denormalize against 1440x900.
  const frameAccepted = await rig.pushFrame({ seq: 1, width: 1440, height: 900 });
  assertEqual(frameAccepted, true, 'forwards subscribed JPEG frame');
  const videoCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeAppendVideo');
  assertEqual(videoCall?.params.width, 1440, 'appendVideo carries frame width');
  assertEqual(videoCall?.params.height, 900, 'appendVideo carries frame height');

  const refreshBeforeClick = rig.refreshCount;

  // 1) Valid click at (500, 250) -> denormalizes to (720, 225) + triggers post-action refresh.
  rig.emitRealtimeEvent('comp-tools', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_click_1',
        name: 'screen_pointer',
        args: { action: 'click', x: 500, y: 250 },
      },
    ],
  });
  await sleep(30);

  const clickAction = rig.executedActions.find(a => a.kind === 'click');
  assert(Boolean(clickAction), 'executes click action');
  assertEqual(clickAction?.payload.x, 720, 'denormalizes x=500 -> 720');
  assertEqual(clickAction?.payload.y, 225, 'denormalizes y=250 -> 225');
  assert(rig.refreshCount > refreshBeforeClick, 'triggers immediate 0ms post-action frame refresh');

  const toolUpdates = () =>
    rig.engineRig.calls.filter(c => c.method === 'session/realtimeUpdate');
  assertEqual(toolUpdates().length, 1, 'sends toolResponse via session/realtimeUpdate');
  const firstResp = (
    toolUpdates()[0]!.params.session as {
      toolResponse: {
        functionResponses: Array<{ id: string; name: string; response: Record<string, unknown> }>;
      };
    }
  ).toolResponse.functionResponses[0]!;
  assertEqual(firstResp.id, 'call_click_1', 'preserves functionCall id');
  assertEqual(firstResp.response.ok, true, 'click receipt ok=true');
  assertEqual(firstResp.response.status, 'succeeded', 'click receipt status=succeeded');

  // 2) Out-of-bounds `[0, 1000]` coordinate (x: 1200, y: 300) -> rejected with `invalid_coordinates`.
  const actionsBeforeOob = rig.executedActions.length;
  rig.emitRealtimeEvent('comp-tools', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_oob_1',
        name: 'screen_pointer',
        args: { action: 'click', x: 1200, y: 300 },
      },
    ],
  });
  await sleep(25);
  assertEqual(rig.executedActions.length, actionsBeforeOob, 'out-of-bounds click never reaches OS executor');
  const oobResp = (
    toolUpdates()[1]!.params.session as {
      toolResponse: {
        functionResponses: Array<{ id: string; response: Record<string, unknown> }>;
      };
    }
  ).toolResponse.functionResponses[0]!;
  assertEqual(oobResp.response.ok, false, 'out-of-bounds ok=false');
  assertEqual(oobResp.response.code, 'invalid_coordinates', 'reports invalid_coordinates');

  // 3) `input_held`: holding `cmd` blocks `screen_app` (`open_app`) with `code: 'input_held'` until released!
  rig.emitRealtimeEvent('comp-tools', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_hold_cmd',
        name: 'screen_keyboard',
        args: { action: 'hold', key: 'cmd' },
      },
      {
        id: 'call_hotkey_while_held',
        name: 'screen_keyboard',
        args: { action: 'hotkey', key: 'cmd+w' },
      },
      {
        id: 'call_release_cmd',
        name: 'screen_keyboard',
        args: { action: 'release', key: 'cmd' },
      },
    ],
  });
  await sleep(40);
  const heldBatchResponses = (
    toolUpdates()[2]!.params.session as {
      toolResponse: {
        functionResponses: Array<{ id: string; response: Record<string, unknown> }>;
      };
    }
  ).toolResponse.functionResponses;
  assertEqual(heldBatchResponses.length, 3, 'batches all 3 tool receipts in order');
  assertEqual(heldBatchResponses[0]!.response.ok, true, 'hold cmd succeeds');
  assertEqual(
    (heldBatchResponses[0]!.response.held_modifiers as string[]).join(','),
    'cmd',
    'hold receipt reports held_modifiers=["cmd"]',
  );
  assertEqual(heldBatchResponses[1]!.response.ok, false, 'open_app blocked while modifier held');
  assertEqual(heldBatchResponses[1]!.response.code, 'input_held', 'reports code=input_held');
  assertEqual(heldBatchResponses[2]!.response.ok, true, 'release cmd succeeds');
  assertEqual(
    (heldBatchResponses[2]!.response.held_modifiers as string[]).length,
    0,
    'release clears held_modifiers',
  );

  // 4) Annotation dismiss notice surfaces in subsequent Gemini `toolResponse`.
  rig.emitRealtimeEvent('comp-tools', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_label_1',
        name: 'screen_annotate',
        args: { action: 'label', id: 'guide-export', text: 'Export', x: 500, y: 250 },
      },
    ],
  });
  await sleep(25);
  rig.session.noteAnnotationDismissed('call_label_1');
  rig.emitRealtimeEvent('comp-tools', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_inspect_after_dismiss',
        name: 'screen_session',
        args: { action: 'inspect' },
      },
    ],
  });
  await sleep(25);
  const noticeResp = (
    toolUpdates()[4]!.params.session as {
      toolResponse: {
        functionResponses: Array<{ id: string; response: Record<string, unknown> }>;
      };
    }
  ).toolResponse.functionResponses[0]!;
  assertEqual(
    String(noticeResp.response.annotation_notice ?? '').trim(),
    'Dismissed annotation.',
    'surfaces annotation dismissal notice in next toolResponse',
  );

  rig.session.stop();
});

h.test('barge-in interruption, toolCallCancellation, typed submit, and frame subscription lifecycle clean up deterministically', async () => {
  let pendingAbortSignal: AbortSignal | undefined;
  let releaseSlowAction: (() => void) | undefined;

  const rig = createTestSessionHarness({
    executeImpl: async (_sid, action, signal) => {
      if (action.kind === 'click') {
        pendingAbortSignal = signal;
        await new Promise<void>(resolve => {
          releaseSlowAction = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) {
          return { ok: false, status: 'cancelled', reason: 'aborted' };
        }
      }
      return { ok: true };
    },
  });

  // Typed submit starts frame subscription, sends clientContent turn, and unsubscribes on turn_complete when mic is off.
  const ac = new AbortController();
  await rig.session.submit('comp-life', 'Where is the settings icon?', ac.signal);
  assertEqual(rig.hasActiveFrameSubscription, true, 'submit subscribes to screen frames');
  const appendTextCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeAppendText');
  assertEqual(
    appendTextCall?.params.text,
    'Where is the settings icon?',
    'forwards typed query via session/realtimeAppendText',
  );

  const startCall = rig.engineRig.calls.find(c => c.method === 'session/realtimeStart')!;
  const requestId = String(startCall.params.requestId);

  rig.emitRealtimeEvent('comp-life', requestId, {
    type: 'gemini.turn_complete',
    transcript: 'Top right gear icon.',
  });
  assertEqual(
    rig.hasActiveFrameSubscription,
    false,
    'unsubscribes screen frames after one-shot typed turn finishes with mic muted',
  );

  // Open microphone -> re-subscribes frames.
  await rig.session.command('comp-life', { action: 'setMuted', muted: false });
  assertEqual(rig.hasActiveFrameSubscription, true, 'opening microphone subscribes frames');

  // Start an in-flight click tool call and cancel it via `gemini.tool_call_cancellation`.
  rig.emitRealtimeEvent('comp-life', requestId, {
    type: 'gemini.tool_call',
    functionCalls: [
      {
        id: 'call_slow_click',
        name: 'screen_pointer',
        args: { action: 'click', x: 300, y: 300 },
      },
    ],
  });
  await sleep(20);
  assert(Boolean(pendingAbortSignal), 'slow click started execution');
  rig.emitRealtimeEvent('comp-life', requestId, {
    type: 'gemini.tool_call_cancellation',
    ids: ['call_slow_click'],
  });
  await sleep(25);
  assertEqual(pendingAbortSignal?.aborted, true, 'toolCallCancellation aborts in-flight executor signal');
  releaseSlowAction?.();

  // Client barge-in `interrupt` flushes VoicePeer playback, calls onInterrupted, and notifies engine.
  const silenceCountBefore = rig.peerRig.sent.filter(
    c => c.action === 'silence' && c.value === true,
  ).length;
  await rig.session.command('comp-life', { action: 'interrupt' });
  await sleep(15);
  const silenceCountAfter = rig.peerRig.sent.filter(
    c => c.action === 'silence' && c.value === true,
  ).length;
  assert(silenceCountAfter > silenceCountBefore, 'interrupt silences VoicePeer playback immediately');
  assert(
    rig.engineRig.calls.some(c => c.method === 'session/realtimeInterrupt'),
    'interrupt forwards session/realtimeInterrupt to engine',
  );
  assert(rig.interruptedSessions.includes('comp-life'), 'notifies host onInterrupted');

  // Muting microphone unsubscribes screen frames while session remains idle.
  await rig.session.command('comp-life', { action: 'setMuted', muted: true });
  assertEqual(rig.hasActiveFrameSubscription, false, 'muting microphone ends idle frame subscription');

  // Engine streamClosed tears down active session cleanly.
  rig.session.observeEngine({
    type: 'streamClosed',
    reason: 'EOF',
  });
  await sleep(15);
  assertEqual(rig.session.active, false, 'streamClosed tears down active Gemini Live session');
  assertEqual(rig.endedCalls[0]?.failed, true, 'streamClosed reports failed=true to onCallEnded');
});

void h
  .finish(join(__dirname, 'screen-gemini-live-results.json'), 'screen-gemini-live')
  .then(code => {
    process.exitCode = code;
  });
