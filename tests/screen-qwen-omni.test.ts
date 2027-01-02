import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  MAX_QWEN_OMNI_IMAGE_BASE64_BYTES,
  ScreenQwenOmni,
  assertValidQwenOmniRoute,
  fitQwenOmniFrameBudget,
  type QwenOmniEngineStartRequest,
  type QwenOmniRealtimeEngineMethod,
} from '../main/app/screen-qwen-omni';
import type { ScreenCommandExecuteResult } from '../main/app/screen-commands';
import type {
  ScreenRealtimeSession,
  ScreenVideoFramePacket,
} from '../main/app/screen-realtime-session';
import { VoiceReview } from '../main/app/screen-voice-review';
import type { ClientEvent } from '../main/engine/protocol';
import {
  classifyQwenOmniEndpoint,
  resolveScreenRealtimeTier0Route,
  type ScreenRealtimeTier0Protocol,
  type ScreenRealtimeTier0Route,
} from '../main/pets/realtime-source';
import type { CompactDslActionDescriptor } from '../main/services/computer-use/streaming-dsl-executor';
import { EngineSettings } from '../main/services/engine-settings';
import type { JsonObject } from '../main/services/service-types';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const ENABLED_PROTOCOLS: readonly ScreenRealtimeTier0Protocol[] = [
  'screen-rtc',
  'qwen-omni-realtime',
];

function createJpegBuffer(payloadBytes: number): Buffer {
  const total = Math.max(8, payloadBytes);
  const buf = Buffer.alloc(total, 0x42);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xe0;
  buf[total - 2] = 0xff;
  buf[total - 1] = 0xd9;
  return buf;
}

function createFramePacket(
  seq: number,
  jpegBytes: Buffer,
  width = 1600,
  height = 1000,
): ScreenVideoFramePacket {
  return {
    streamId: 'screen',
    seq,
    capturedAtMs: 1000 + seq * 100,
    mimeType: 'image/jpeg',
    keyframe: true,
    width,
    height,
    imageBase64: jpegBytes.toString('base64'),
  };
}

function createLoudPcm16Buffer(samples = 320, amplitude = 12_000): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return buf;
}

interface MockQwenHarnessOptions {
  route?: ScreenRealtimeTier0Route;
  holdFirstAudio?: { promise: Promise<void> };
  reencodeJpeg?: (
    jpegBytes: Buffer,
    step: { scale: number; quality: number; width: number; height: number },
  ) => Buffer | null;
  executeAction?: (
    sessionId: string,
    action: CompactDslActionDescriptor,
    signal: AbortSignal,
  ) => Promise<ScreenCommandExecuteResult>;
}

function createMockQwenHarness(options: MockQwenHarnessOptions = {}) {
  let currentRoute: ScreenRealtimeTier0Route =
    options.route
    ?? ({
      tier: 'tier0',
      active: true,
      protocol: 'qwen-omni-realtime',
      source: 'custom',
      modelProviderId: 'dash-cn-ws',
      variant: 'dashscope-cn',
      workspaceId: 'ws-prod-01',
      recommendedModel: 'qwen3.8-omni-flash-realtime',
    } satisfies ScreenRealtimeTier0Route);

  let peerReceive: ((row: Record<string, unknown>) => void) | undefined;
  const peerSent: Array<Record<string, unknown>> = [];
  let frameSender: ((frame: ScreenVideoFramePacket) => Promise<boolean>) | undefined;
  let frameUnsubscribed = 0;
  const startCalls: QwenOmniEngineStartRequest[] = [];
  const engineRequests: Array<{
    method: QwenOmniRealtimeEngineMethod;
    params: Record<string, unknown>;
  }> = [];
  const executedActions: CompactDslActionDescriptor[] = [];
  const labels: string[] = [];
  const assistantReplies: Array<{ sessionId: string; text: string }> = [];
  const userTranscripts: Array<{ sessionId: string; text: string }> = [];
  const telemetryLog: Array<Record<string, unknown>> = [];
  const traces: Array<{ name: string; data?: Record<string, unknown> }> = [];
  const refreshCalls: string[] = [];
  let interruptedCount = 0;
  const callEndedLog: Array<{ sessionId: string; failed: boolean; wasActive: boolean }> = [];
  let revision = 1;
  let audioCallIndex = 0;

  const session: ScreenQwenOmni = new ScreenQwenOmni({
    openChannel: receive => {
      peerReceive = receive;
      return {
        send(payload: Record<string, unknown>) {
          peerSent.push(payload);
          if (payload.action === 'activate') {
            queueMicrotask(() => {
              receive({ type: 'active', socket: payload.socket });
            });
          }
        },
        close() {
          peerSent.push({ action: '__closed__' });
        },
      };
    },
    current: () => true,
    resolveRoute: () => currentRoute,
    buildInstructions: sid => `Screen context for ${sid} rev=${revision}`,
    startEngineSession: async req => {
      startCalls.push(req);
      return {
        engineSessionId: `eng-${req.sessionId}`,
        callId: 'qwen-call-1',
        protocol: 'qwen-omni-realtime',
      };
    },
    requestEngine: async (method, params) => {
      engineRequests.push({ method, params });
      if (method === 'session/realtimeAppendAudio') {
        audioCallIndex += 1;
        if (audioCallIndex === 1 && options.holdFirstAudio) {
          await options.holdFirstAudio.promise;
        }
      }
      return { ok: true };
    },
    subscribeFrames: (_sid, send) => {
      frameSender = send;
      return () => {
        frameUnsubscribed += 1;
        if (frameSender === send) frameSender = undefined;
      };
    },
    refreshVideo: async sid => {
      refreshCalls.push(sid);
    },
    reencodeJpeg: options.reencodeJpeg,
    execute: async (sid, action, signal) => {
      executedActions.push(action);
      if (options.executeAction) {
        return await options.executeAction(sid, action, signal);
      }
      return { ok: true };
    },
    microphone: async () => true,
    review: () =>
      new VoiceReview(
        '/nonexistent-speech-helper',
        'en-US',
        () => false,
        () => {},
        () => {},
      ),
    label: text => {
      labels.push(text);
    },
    onAssistantReply: (sessionId, text) => {
      assistantReplies.push({ sessionId, text });
    },
    onUserTranscript: (sessionId, text) => {
      userTranscripts.push({ sessionId, text });
    },
    contextRevision: () => revision,
    telemetry: value => {
      telemetryLog.push(value as unknown as Record<string, unknown>);
    },
    trace: (name, data) => {
      traces.push({ name, data });
    },
    onInterrupted: () => {
      interruptedCount += 1;
    },
    onCallEnded: (sessionId, failed, wasActive) => {
      callEndedLog.push({ sessionId, failed, wasActive });
    },
  });

  function emitRealtimeEvent(sessionId: string, event: Record<string, unknown>): void {
    const startReq = startCalls[startCalls.length - 1];
    assert(Boolean(startReq), 'expected active engine start request before emitting event');
    const clientEvent: ClientEvent = {
      type: 'productEvent',
      method: 'session/realtimeEvent',
      params: {
        sessionId: `eng-${sessionId}`,
        requestId: startReq!.requestId,
        event: event as unknown as JsonObject,
      },
    };
    session.observeEngine(clientEvent);
  }

  return {
    session,
    setRoute(next: ScreenRealtimeTier0Route) {
      currentRoute = next;
    },
    bumpRevision() {
      revision += 1;
    },
    emitPeerRow(row: Record<string, unknown>) {
      peerReceive?.(row);
    },
    async pushFrame(frame: ScreenVideoFramePacket): Promise<boolean> {
      assert(Boolean(frameSender), 'expected active frame subscription');
      return await frameSender!(frame);
    },
    hasFrameSubscription: () => Boolean(frameSender),
    getFrameUnsubscribed: () => frameUnsubscribed,
    emitRealtimeEvent,
    peerSent,
    startCalls,
    engineRequests,
    executedActions,
    labels,
    assistantReplies,
    userTranscripts,
    telemetryLog,
    traces,
    refreshCalls,
    getInterruptedCount: () => interruptedCount,
    callEndedLog,
  };
}

h.test('Qwen-Omni routing + optional WorkspaceId + EngineSettings workspaceId and sk-sp-* prefix persistence', async () => {
  // 1. Domestic DashScope without WorkspaceId -> qwen3.5-omni-plus-realtime
  const cnDefault = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:dash-cn',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'dash-cn',
        provider: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        hasCredential: true,
      },
    ],
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(cnDefault.active, true, 'domestic DashScope without WorkspaceId activates Tier 0');
  assertEqual(cnDefault.protocol, 'qwen-omni-realtime', 'routes to qwen-omni-realtime');
  assertEqual(cnDefault.workspaceId, undefined, 'omits WorkspaceId when not configured');
  assertEqual(cnDefault.recommendedModel, 'qwen3.5-omni-plus-realtime', 'selects qwen3.5 without WorkspaceId');

  // 2. Domestic DashScope with optional WorkspaceId -> qwen3.8-omni-flash-realtime
  const cnWithWs = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:dash-cn-ws',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'dash-cn-ws',
        provider: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        workspaceId: 'ws-alpha-09',
        hasCredential: true,
      },
    ],
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(cnWithWs.active, true, 'domestic DashScope with WorkspaceId activates Tier 0');
  assertEqual(cnWithWs.workspaceId, 'ws-alpha-09', 'propagates optional WorkspaceId');
  assertEqual(cnWithWs.recommendedModel, 'qwen3.8-omni-flash-realtime', 'upgrades to qwen3.8 with WorkspaceId');

  // 3. MaaS workspace subdomain extracts WorkspaceId and selects qwen3.8
  const maasSubdomain = classifyQwenOmniEndpoint({
    provider: 'openai',
    baseUrl: 'https://ws-sub-88.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  });
  assertEqual(maasSubdomain.matched && maasSubdomain.ok, true, 'MaaS subdomain matches');
  if (maasSubdomain.matched && maasSubdomain.ok) {
    assertEqual(maasSubdomain.workspaceId, 'ws-sub-88', 'extracts WorkspaceId from MaaS subdomain');
    assertEqual(maasSubdomain.recommendedModel, 'qwen3.8-omni-flash-realtime', 'MaaS workspace uses qwen3.8');
  }

  // 4. International QwenCloud uses qwen3.8 without needing WorkspaceId
  const qwenCloud = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:qwencloud-intl',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'qwencloud-intl',
        provider: 'openai',
        baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/v1',
        hasCredential: true,
      },
    ],
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(qwenCloud.active, true, 'QwenCloud international activates Tier 0');
  assertEqual(qwenCloud.variant, 'qwencloud', 'identifies qwencloud variant');
  assertEqual(qwenCloud.workspaceId, undefined, 'no WorkspaceId required on QwenCloud');
  assertEqual(qwenCloud.recommendedModel, 'qwen3.8-omni-flash-realtime', 'QwenCloud selects qwen3.8 directly');

  // 5. EngineSettings persists optional workspaceId and non-sensitive 'sk-sp-' prefix marker
  const configState: { modelProviders: Record<string, JsonObject> } = { modelProviders: {} };
  const credentials = new Map<string, string>();
  const settings = new EngineSettings(async (method, rawParams) => {
    const params = (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
      ? rawParams
      : {}) as Record<string, unknown>;
    if (method === 'config/read') {
      return { values: { modelProviders: { ...configState.modelProviders } } };
    }
    if (method === 'config/batchWrite') {
      const edits = (params.edits as Array<Record<string, unknown>>) ?? [];
      for (const item of edits) {
        const keyPath = String(item.keyPath ?? '');
        const match = keyPath.match(/^modelProviders\."(.+)"$/);
        if (match) {
          configState.modelProviders[match[1]!] = (item.value as JsonObject) ?? {};
        }
      }
      return { version: 'v1' };
    }
    if (method === 'model/credential/write') {
      credentials.set(String(params.id), String(params.apiKey));
      return { ok: true };
    }
    if (method === 'model/credential/list') {
      return { ids: [...credentials.keys()] };
    }
    return {};
  });

  await settings.upsertModel({
    id: 'dash-payg',
    name: 'DashScope PayG',
    provider: 'openai',
    model: 'qwen-max',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    workspaceId: '  ws-team-42  ',
    apiKey: 'sk-regular-payg-secret',
  });
  let models = (await settings.listModels()) as Array<Record<string, unknown>>;
  const paygModel = models.find(m => m.id === 'dash-payg')!;
  assertEqual(paygModel.workspaceId, 'ws-team-42', 'trims and stores valid optional workspaceId');
  assertEqual(paygModel.apiKeyPrefix, undefined, 'never stores raw key prefix for regular pay-as-you-go keys');

  // Partial update without workspaceId preserves existing workspaceId
  await settings.upsertModel({
    id: 'dash-payg',
    name: 'DashScope PayG Renamed',
    provider: 'openai',
    model: 'qwen-max',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  });
  models = (await settings.listModels()) as Array<Record<string, unknown>>;
  assertEqual(
    models.find(m => m.id === 'dash-payg')?.workspaceId,
    'ws-team-42',
    'preserves workspaceId when omitted during partial update',
  );

  // Explicit blank workspaceId clears it cleanly
  await settings.upsertModel({
    id: 'dash-payg',
    name: 'DashScope PayG Default',
    provider: 'openai',
    model: 'qwen-max',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    workspaceId: '   ',
  });
  models = (await settings.listModels()) as Array<Record<string, unknown>>;
  assertEqual(
    models.find(m => m.id === 'dash-payg')?.workspaceId,
    undefined,
    'clears optional workspaceId when blank string is saved',
  );

  // Token Plan key (`sk-sp-*`) stores only constant `'sk-sp-'` marker, never raw secret suffix
  await settings.upsertModel({
    id: 'dash-token-plan',
    name: 'Bailian Coding Plan',
    provider: 'openai',
    model: 'qwen3-coder-plus',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    workspaceId: 'token-plan',
    apiKey: 'sk-sp-top-secret-value-999',
  });
  models = (await settings.listModels()) as Array<Record<string, unknown>>;
  const spModel = models.find(m => m.id === 'dash-token-plan')!;
  assertEqual(spModel.workspaceId, undefined, 'rejects reserved token-plan pseudo workspaceId');
  assertEqual(spModel.apiKeyPrefix, 'sk-sp-', 'stores non-sensitive sk-sp- marker without secret characters');
});

h.test('sk-sp-* Token Plan and qwenwork OAuth strictly refuse qwen-omni-realtime connection', async () => {
  const tokenPlanRoute = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:sp-model',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'sp-model',
        provider: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKeyPrefix: 'sk-sp-',
        hasCredential: true,
      },
    ],
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(tokenPlanRoute.active, false, 'sk-sp-* route is inactive for Tier 0');
  assertEqual(tokenPlanRoute.fallbackReason, 'bailian-token-plan-tier1-reserved', 'sk-sp-* fallback reason');

  const qwenworkRoute = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'qwenwork',
    nativePanelAvailable: true,
    enabledProtocols: ENABLED_PROTOCOLS,
  });
  assertEqual(qwenworkRoute.active, false, 'qwenwork OAuth route is inactive for Tier 0');
  assertEqual(qwenworkRoute.fallbackReason, 'qwenwork-oauth-unsupported', 'qwenwork OAuth fallback reason');

  const mock = createMockQwenHarness({ route: tokenPlanRoute });
  const asContract: ScreenRealtimeSession = mock.session;
  asContract.reserve('sess-blocked');
  assertEqual(asContract.hasValidReservation('sess-blocked'), false, 'reserve does not arm blocked sk-sp-* route');

  let threwBlocked = false;
  try {
    await mock.session.activate('sess-blocked');
  } catch (err) {
    threwBlocked = String(err).includes('bailian-token-plan-tier1-reserved');
  }
  assertEqual(threwBlocked, true, 'activate refuses blocked sk-sp-* Token Plan route');
  assertEqual(mock.startCalls.length, 0, 'never invokes engine realtimeStart for sk-sp-*');

  let threwSyntheticSp = false;
  try {
    assertValidQwenOmniRoute({
      tier: 'tier0',
      active: true,
      protocol: 'qwen-omni-realtime',
      source: 'custom',
      modelProviderId: 'bad-ws',
      workspaceId: 'sk-sp-leaked',
    });
  } catch {
    threwSyntheticSp = true;
  }
  assertEqual(threwSyntheticSp, true, 'assertValidQwenOmniRoute blocks sk-sp-* workspace token');
});

h.test('Audio-priority gate coalesces video frames behind 16kHz uplink PCM and routes 24kHz downlink audio', async () => {
  let releaseFirstAudio!: () => void;
  const holdFirstAudio = {
    promise: new Promise<void>(resolve => {
      releaseFirstAudio = resolve;
    }),
  };
  const mock = createMockQwenHarness({ holdFirstAudio });

  await mock.session.command('sess-audio', { action: 'toggleMute' });
  assertEqual(mock.startCalls.length, 1, 'starts engine Qwen-Omni session');
  assertEqual(mock.startCalls[0]!.workspaceId, 'ws-prod-01', 'passes optional WorkspaceId to startEngineSession');
  assertEqual(
    mock.startCalls[0]!.recommendedModel,
    'qwen3.8-omni-flash-realtime',
    'passes recommended Qwen3.8 model',
  );
  assertEqual(mock.hasFrameSubscription(), true, 'subscribes to screen frames when microphone opens');

  // Before first uplink audio is sent, video frame waits behind the audio-first gate.
  const smallJpeg = createJpegBuffer(1200);
  await mock.pushFrame(createFramePacket(1, smallJpeg));
  assertEqual(
    mock.engineRequests.filter(r => r.method === 'session/realtimeAppendVideo').length,
    0,
    'holds video frame before first uplink audio is sent',
  );

  // Uplink 16kHz PCM chunk starts sending (held in-flight).
  const pcmChunk = Buffer.alloc(640, 2);
  mock.emitPeerRow({
    type: 'audio',
    direction: 'uplink',
    audio: pcmChunk.toString('base64'),
  });
  await sleep(10);
  assertEqual(
    mock.engineRequests.filter(r => r.method === 'session/realtimeAppendAudio').length,
    1,
    'dispatches 16kHz uplink audio immediately',
  );

  // Push seq=2 and seq=3 while uplink audio is still in-flight: single latest-only slot keeps seq=3.
  await mock.pushFrame(createFramePacket(2, smallJpeg));
  await mock.pushFrame(createFramePacket(3, smallJpeg));
  assertEqual(
    mock.engineRequests.filter(r => r.method === 'session/realtimeAppendVideo').length,
    0,
    'suppresses video frames while uplink audio is still draining',
  );

  // Release in-flight audio -> only latest frame (seq=3) flushes!
  releaseFirstAudio();
  await sleep(20);
  const sentVideos = mock.engineRequests.filter(r => r.method === 'session/realtimeAppendVideo');
  assertEqual(sentVideos.length, 1, 'flushes coalesced latest single frame once audio drains');
  assertEqual(sentVideos[0]!.params.seq, 3, 'delivers newest frame seq=3 and drops stale seq=1,2');

  // Downlink 24kHz audio delta plays through VoicePeer and respects speaker toggle.
  const downlinkAudio = Buffer.alloc(960, 5).toString('base64');
  mock.emitRealtimeEvent('sess-audio', {
    type: 'response.audio.delta',
    delta: downlinkAudio,
  });
  const playEvents = mock.peerSent.filter(p => p.action === 'play');
  assertEqual(playEvents.length, 1, 'forwards 24kHz downlink audio delta to VoicePeer');
  assertEqual(playEvents[0]!.audio, downlinkAudio, 'preserves downlink PCM base64');

  mock.session.setSpeaker(false);
  assert(
    mock.peerSent.some(p => p.action === 'silence' && p.value === true),
    'setSpeaker(false) silences native speaker output',
  );
  mock.emitRealtimeEvent('sess-audio', {
    type: 'response.audio.delta',
    delta: downlinkAudio,
  });
  assertEqual(
    mock.peerSent.filter(p => p.action === 'play').length,
    1,
    'suppresses downlink playback while speaker is muted',
  );

  mock.session.stop();
});

h.test('Frame budget strictly enforces < 256 KB Base64 JPEG with progressive recompression and oversize drop', async () => {
  // 210 KB raw bytes -> ~280 KB Base64 (> 256 KB ceiling)
  const oversizedRaw = createJpegBuffer(210 * 1024);
  const oversizedFrame = createFramePacket(10, oversizedRaw, 1920, 1080);
  assert(
    oversizedFrame.imageBase64.length >= MAX_QWEN_OMNI_IMAGE_BASE64_BYTES,
    'fixture exceeds 256 KB Base64 budget',
  );

  // Without reencoder, fitQwenOmniFrameBudget rejects >= 256 KB frames.
  assertEqual(
    fitQwenOmniFrameBudget(oversizedFrame, MAX_QWEN_OMNI_IMAGE_BASE64_BYTES),
    null,
    'rejects >= 256 KB frame when no reencoder is supplied',
  );

  // With progressive reencoder that succeeds at scale=0.75, quality=56:
  const stepsTried: Array<{ scale: number; quality: number }> = [];
  const mock = createMockQwenHarness({
    reencodeJpeg: (_bytes, step) => {
      stepsTried.push({ scale: step.scale, quality: step.quality });
      if (step.scale === 1.0) {
        return createJpegBuffer(205 * 1024);
      }
      return createJpegBuffer(90 * 1024);
    },
  });

  await mock.session.command('sess-frame', { action: 'prewarm', primeFrame: true });
  const accepted = await mock.pushFrame(oversizedFrame);
  assertEqual(accepted, true, 'delivers recompressed frame after downscaling below 256 KB');
  assert(stepsTried.length >= 3, 'steps through quality/scale ladder until < 256 KB');

  const videoReqs = mock.engineRequests.filter(r => r.method === 'session/realtimeAppendVideo');
  assertEqual(videoReqs.length, 1, 'sends recompressed frame to engine');
  const sentBase64 = String(videoReqs[0]!.params.imageBase64);
  assert(
    sentBase64.length < MAX_QWEN_OMNI_IMAGE_BASE64_BYTES,
    'sent Base64 frame is strictly < 256 KB',
  );
  assert(
    mock.traces.some(t => t.name === 'frame-recompressed'),
    'records frame-recompressed telemetry trace',
  );

  // Uncompressible oversized frame is safely dropped and never reaches engine.
  const dropMock = createMockQwenHarness({
    reencodeJpeg: () => createJpegBuffer(220 * 1024),
  });
  await dropMock.session.command('sess-drop', { action: 'prewarm', primeFrame: true });
  const acceptedOversize = await dropMock.pushFrame(oversizedFrame);
  assertEqual(acceptedOversize, false, 'drops frame that remains >= 256 KB after all steps');
  assertEqual(
    dropMock.engineRequests.filter(r => r.method === 'session/realtimeAppendVideo').length,
    0,
    'never forwards >= 256 KB frame to engine',
  );
  assert(
    dropMock.traces.some(t => t.name === 'frame-oversize-dropped'),
    'records frame-oversize-dropped trace',
  );

  mock.session.stop();
  dropMock.session.stop();
});

h.test('Streaming .delta pre-renders label/ink, executes normalized_1000 tools, refreshes 3 frames, and sends function_call_output receipt', async () => {
  const mock = createMockQwenHarness();
  await mock.session.command('sess-tools', { action: 'prewarm', primeFrame: true });
  await mock.pushFrame(createFramePacket(1, createJpegBuffer(1024), 1600, 1000));

  // Verify initial session/realtimeUpdate registers the 5 unified screen tools with enable_search: false
  const initialUpdate = mock.engineRequests.find(r => r.method === 'session/realtimeUpdate');
  assert(Boolean(initialUpdate), 'sends initial session/realtimeUpdate with tools');
  const sessionCfg = initialUpdate!.params.session as Record<string, unknown>;
  assertEqual(sessionCfg.enable_search, false, 'enforces enable_search: false');
  assert(
    Array.isArray(sessionCfg.tools) && sessionCfg.tools.length === 5,
    'registers all 5 unified screen tools',
  );

  // 1. Streaming screen_annotate (`action: "label"`) dispatches live preview BEFORE .done
  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.created',
  });
  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.output_item.added',
    item: {
      id: 'item_lbl_1',
      call_id: 'call_lbl_1',
      type: 'function_call',
      name: 'screen_annotate',
    },
  });
  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.function_call_arguments.delta',
    item_id: 'item_lbl_1',
    delta: '{"action":"label","x":100,"y":200,',
  });
  assertEqual(mock.executedActions.length, 0, 'buffers incomplete JSON delta without throwing');

  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.function_call_arguments.delta',
    item_id: 'item_lbl_1',
    delta: '"text":"Click Submit","text_style":"headline"}',
  });
  await sleep(25);
  assert(
    mock.executedActions.some(a => a.kind === 'guide'),
    'pre-renders positioned guide label from streaming .delta before .done',
  );
  const guidePreview = mock.executedActions.find(
    a => a.kind === 'guide' && Array.isArray(a.payload.items) && a.payload.items.length > 0,
  )!;
  const previewItem = (guidePreview.payload.items as Array<Record<string, unknown>>)[0]!;
  assertEqual(previewItem.x, 160, 'denormalizes streaming x=100 on 1600px width -> 160');
  assertEqual(previewItem.y, 200, 'denormalizes streaming y=200 on 1000px height -> 200');

  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.function_call_arguments.done',
    item_id: 'item_lbl_1',
    call_id: 'call_lbl_1',
    name: 'screen_annotate',
    arguments: '{"action":"label","x":100,"y":200,"text":"Click Submit","text_style":"headline"}',
  });
  await sleep(30);

  // 2. Non-visual action (`screen_pointer` click) triggers 0/220/620ms post-action frame refresh and sends Qwen receipt
  const refreshCountBeforeClick = mock.refreshCalls.length;
  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.output_item.added',
    item: {
      id: 'item_click_1',
      call_id: 'call_click_1',
      type: 'function_call',
      name: 'screen_pointer',
    },
  });
  mock.emitRealtimeEvent('sess-tools', {
    type: 'response.function_call_arguments.done',
    item_id: 'item_click_1',
    call_id: 'call_click_1',
    name: 'screen_pointer',
    arguments: '{"action":"click","x":500,"y":250,"button":"left","count":1}',
  });
  await sleep(660);

  const clickAction = mock.executedActions.find(a => a.kind === 'click');
  assert(Boolean(clickAction), 'executes screen_pointer click via ScreenCommands');
  assertEqual(clickAction!.payload.x, 800, 'denormalizes x=500 -> 800');
  assertEqual(clickAction!.payload.y, 250, 'denormalizes y=250 -> 250');
  assert(
    mock.refreshCalls.length - refreshCountBeforeClick >= 3,
    `expected 3 post-action frame refreshes (0/220/620ms), got ${mock.refreshCalls.length - refreshCountBeforeClick}`,
  );

  // Verify Qwen function_call_output + response.create envelope was sent back via session/realtimeUpdate
  const receiptUpdates = mock.engineRequests.filter(
    r =>
      r.method === 'session/realtimeUpdate'
      && Array.isArray((r.params.session as Record<string, unknown>)?.items),
  );
  assertEqual(receiptUpdates.length, 2, 'sends function_call_output receipts for both tool calls');
  const clickEnvelope = receiptUpdates[1]!.params.session as {
    items: Array<{ type: string; item: { type: string; call_id: string; output: string } }>;
    responseCreate?: { type: string };
  };
  assertEqual(clickEnvelope.items[0]!.type, 'conversation.item.create', 'uses conversation.item.create');
  assertEqual(clickEnvelope.items[0]!.item.type, 'function_call_output', 'item type is function_call_output');
  assertEqual(clickEnvelope.items[0]!.item.call_id, 'call_click_1', 'matches call_click_1');
  assertEqual(JSON.parse(clickEnvelope.items[0]!.item.output).ok, true, 'reports ok: true receipt');
  assertEqual(clickEnvelope.responseCreate?.type, 'response.create', 'triggers follow-up response.create');

  mock.session.stop();
});

h.test('Typed submit primes audio gate, barge-in / interrupt cancels active work, and stop cleans up lifecycle', async () => {
  let unblockSlowClick!: () => void;
  const mock = createMockQwenHarness({
    executeAction: async (_sid, action, signal) => {
      if (action.kind === 'click') {
        await new Promise<void>(resolve => {
          unblockSlowClick = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        if (signal.aborted) return { ok: false, status: 'cancelled', reason: 'interrupted' };
      }
      return { ok: true };
    },
  });

  // 1. Reservation + context revision tracking
  mock.session.reserve('sess-life');
  assertEqual(mock.session.hasValidReservation('sess-life'), true, 'holds valid idle reservation');
  mock.bumpRevision();
  mock.session.updateContext('sess-life');
  assertEqual(
    mock.session.hasValidReservation('sess-life'),
    false,
    'invalidates idle reservation when context revision changes',
  );

  // 2. Typed submit with muted mic primes silent 20ms PCM before sending text
  await mock.session.submit('sess-life', 'Open Wi-Fi settings', new AbortController().signal);
  assert(
    mock.engineRequests.some(r => r.method === 'session/realtimeAppendAudio'),
    'primes silent 16kHz audio packet before typed submission',
  );
  const textReq = mock.engineRequests.find(r => r.method === 'session/realtimeAppendText');
  assert(Boolean(textReq), 'sends typed prompt via session/realtimeAppendText');
  assertEqual(textReq!.params.text, 'Open Wi-Fi settings', 'preserves submitted text');

  // 3. Spoken audio transcript & user input transcription callbacks
  mock.emitRealtimeEvent('sess-life', {
    type: 'conversation.item.input_audio_transcription.completed',
    transcript: 'Turn on Bluetooth',
  });
  assertEqual(mock.userTranscripts.length, 1, 'records completed user audio transcript');
  assertEqual(mock.userTranscripts[0]!.text, 'Turn on Bluetooth', 'matches user transcript');

  mock.emitRealtimeEvent('sess-life', { type: 'response.created' });
  mock.emitRealtimeEvent('sess-life', {
    type: 'response.audio_transcript.delta',
    delta: 'Opening ',
  });
  mock.emitRealtimeEvent('sess-life', {
    type: 'response.audio_transcript.done',
    transcript: 'Opening Bluetooth settings.',
  });
  assertEqual(
    mock.assistantReplies[mock.assistantReplies.length - 1]?.text,
    'Opening Bluetooth settings.',
    'records spoken assistant reply when no tool label overrides it',
  );

  // 4. Start an in-flight tool call + downlink speaking, then trigger barge-in / interrupt
  mock.emitRealtimeEvent('sess-life', {
    type: 'response.audio.delta',
    delta: Buffer.alloc(480, 3).toString('base64'),
  });
  mock.emitRealtimeEvent('sess-life', {
    type: 'response.output_item.added',
    item: {
      id: 'item_slow_1',
      call_id: 'call_slow_1',
      type: 'function_call',
      name: 'screen_pointer',
    },
  });
  mock.emitRealtimeEvent('sess-life', {
    type: 'response.function_call_arguments.done',
    item_id: 'item_slow_1',
    call_id: 'call_slow_1',
    name: 'screen_pointer',
    arguments: '{"action":"click","x":300,"y":400}',
  });
  await sleep(20);

  // Enable mic and feed sustained loud speech (> 180ms) to verify automatic uplink barge-in
  await mock.session.command('sess-life', { action: 'toggleMute' });
  const loudBase64 = createLoudPcm16Buffer().toString('base64');
  mock.emitPeerRow({ type: 'audio', direction: 'uplink', audio: loudBase64 });
  await sleep(100);
  mock.emitPeerRow({ type: 'audio', direction: 'uplink', audio: loudBase64 });
  await sleep(110);
  mock.emitPeerRow({ type: 'audio', direction: 'uplink', audio: loudBase64 });
  await sleep(20);

  assert(mock.getInterruptedCount() >= 1, 'sustained uplink speech triggers barge-in interrupt');
  assert(
    mock.engineRequests.some(r => r.method === 'session/realtimeInterrupt'),
    'sends session/realtimeInterrupt to engine on barge-in',
  );
  unblockSlowClick?.();

  // 5. stopActive cleanly closes peer, unsubscribes frames, and sends session/realtimeStop
  mock.session.stopActive();
  assertEqual(mock.session.active, false, 'session is inactive after stopActive');
  assertEqual(mock.session.busy, false, 'session is not busy after stopActive');
  assert(mock.getFrameUnsubscribed() >= 1, 'unsubscribes screen frame stream');
  assert(
    mock.engineRequests.some(r => r.method === 'session/realtimeStop'),
    'sends session/realtimeStop on teardown',
  );
  assertEqual(mock.callEndedLog.length, 1, 'invokes onCallEnded callback');
  assertEqual(mock.callEndedLog[0]!.failed, false, 'clean stop reports failed=false');
});

void h
  .finish(join(__dirname, 'screen-qwen-omni-results.json'), 'screen-qwen-omni')
  .then(code => {
    process.exitCode = code;
  });
