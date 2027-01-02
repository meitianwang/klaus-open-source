import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HELD_MODIFIER_WIRE_NAMES,
  type ScreenCommandExecuteResult,
} from '../main/app/screen-commands';
import {
  ScreenMicrophoneActivityTracker,
  schedulePostActionFrameRefresh,
  type ScreenRealtimeSession,
} from '../main/app/screen-realtime-session';
import { ScreenRtc } from '../main/app/screen-rtc';
import {
  SCREEN_TOOL_DECLARATIONS,
  createScreenCommandsWithToolBridge,
  denormalizeScreenPoint,
  formatGeminiLiveScreenFunctionDeclarations,
  formatGeminiToolResponse,
  formatOpenAiRealtimeScreenTools,
  formatQwenFunctionCallOutputs,
  translateScreenToolCallToCommand,
} from '../main/app/screen-tool-bridge';
import { VoiceReview } from '../main/app/screen-voice-review';
import {
  resolveSameSourceRealtimeProvider,
  resolveScreenRealtimeTier0Route,
  type ScreenRealtimeTier0Protocol,
} from '../main/pets/realtime-source';
import type { CompactDslActionDescriptor } from '../main/services/computer-use/streaming-dsl-executor';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const ALL_TIER0_ENABLED: readonly ScreenRealtimeTier0Protocol[] = [
  'screen-rtc',
  'gemini-live',
  'qwen-omni-realtime',
];

function createLoudPcm16Buffer(samples = 320, amplitude = 12_000): Buffer {
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    buf.writeInt16LE(amplitude, i * 2);
  }
  return buf;
}

h.test('ScreenRealtimeSession: ScreenRtc implements contract and updateContext invalidates only stale idle reservations', async () => {
  let revision = 1;
  const traces: string[] = [];
  const rtc: ScreenRealtimeSession = new ScreenRtc({
    openChannel: (receive) => {
      const channel = {
        send(payload: Record<string, unknown>) {
          switch (payload.action) {
            case 'prepare':
              queueMicrotask(() => {
                receive({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' });
              });
              break;
            case 'answer':
              queueMicrotask(() => {
                receive({ type: 'connected' });
                receive({ type: 'peer', payload: { type: 'session.created' } });
              });
              break;
            case 'video':
              queueMicrotask(() => {
                receive({ type: 'frame', accepted: true });
              });
              break;
            case 'microphone':
              queueMicrotask(() => {
                receive({ type: 'microphone', enabled: payload.enabled });
              });
              break;
            case 'statistics':
              queueMicrotask(() => {
                receive({ type: 'statistics', videoPackets: 1, videoFrames: 1 });
              });
              break;
          }
          return true;
        },
        close() {},
      };
      return channel;
    },
    negotiate: async () => ({
      sdp: 'v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n',
      cacheExpiresAtMs: Date.now() + 60_000,
    }),
    subscribe: () => () => {},
    execute: async () => true,
    microphone: async () => true,
    review: () =>
      new VoiceReview('/nonexistent/helper', 'zh-CN', () => false, () => {}, () => {}),
    label: () => {},
    telemetry: () => {},
    current: () => true,
    trace: (name) => traces.push(name),
    contextRevision: () => revision,
  });

  assertEqual(rtc.protocol, 'screen-rtc', 'ScreenRtc reports screen-rtc protocol');
  rtc.reserve('sess-ctx');
  await sleep(25);
  assertEqual(rtc.hasValidReservation('sess-ctx'), true, 'fresh reservation is valid');

  // Unchanged revision keeps warm reservation intact.
  rtc.updateContext('sess-ctx');
  assertEqual(rtc.hasValidReservation('sess-ctx'), true, 'unchanged revision keeps warm reservation');

  // Bumping contextRevision invalidates the idle warm reservation on updateContext.
  revision = 2;
  rtc.updateContext('sess-ctx');
  assertEqual(rtc.hasValidReservation('sess-ctx'), false, 'stale idle reservation is invalidated');
  assert(
    traces.includes('reservation-context-invalidated'),
    'records reservation-context-invalidated trace',
  );

  // Active call is not torn down mid-call by updateContext.
  await rtc.activate('sess-ctx');
  assertEqual(rtc.active, true, 'call becomes active');
  revision = 3;
  rtc.updateContext('sess-ctx');
  assertEqual(rtc.active, true, 'active call stays connected across context revision bump');

  rtc.disconnect();
  assertEqual(rtc.active, false, 'disconnect stops active session');
});

h.test('ScreenMicrophoneActivityTracker & schedulePostActionFrameRefresh: speech gate unlock, keepalive refresh, and 0/220/620ms burst', async () => {
  let audioChunks = 0;
  let speechStarts = 0;
  let keepaliveRefreshes = 0;
  const telemetryBars: number[][] = [];

  const tracker = new ScreenMicrophoneActivityTracker({
    review: {
      audio: () => {
        audioChunks++;
      },
    },
    onSpeechStart: () => {
      speechStarts++;
    },
    telemetry: (val) => {
      if (val.bars) telemetryBars.push(val.bars);
    },
    refreshVideo: async () => {
      keepaliveRefreshes++;
    },
  });

  tracker.noteFrameDelivered(100);
  tracker.ingestPcm16(createLoudPcm16Buffer(), {
    submitted: false,
    current: true,
    nowMs: 1_000,
  });
  assertEqual(audioChunks, 1, 'forwards PCM16 chunk to VoiceReview');
  assertEqual(speechStarts, 1, 'fires speech start callback on initial voiced frame');
  assertEqual(keepaliveRefreshes, 1, 'requests keepalive frame refresh after >=650ms frame gap');
  assertEqual(telemetryBars.length, 1, 'emits 12-bar listening telemetry');
  assertEqual(telemetryBars[0]!.length, 12, 'telemetry carries 12 level bars');

  // Continuation within the 2200ms speech tail does not re-fire speech onset.
  tracker.noteFrameDelivered(1_050);
  tracker.ingestPcm16(createLoudPcm16Buffer(), {
    submitted: false,
    current: true,
    nowMs: 1_500,
  });
  assertEqual(speechStarts, 1, 'does not re-trigger speech onset inside active utterance tail');

  // Post-action 0 / 220 / 620ms refresh burst skips guide/canvas and fires 3 captures for input actions.
  const refreshStamps: number[] = [];
  const abort = new AbortController();
  const startedAt = Date.now();
  schedulePostActionFrameRefresh({
    sessionId: 'sess-burst',
    action: { kind: 'guide' },
    signal: abort.signal,
    refreshVideo: async () => {
      refreshStamps.push(Date.now() - startedAt);
    },
    isVideoActive: () => true,
    isCurrent: () => true,
  });
  assertEqual(refreshStamps.length, 0, 'guide annotation actions do not trigger 3-frame chase');

  schedulePostActionFrameRefresh({
    sessionId: 'sess-burst',
    action: { kind: 'click' },
    signal: abort.signal,
    refreshVideo: async () => {
      refreshStamps.push(Date.now() - startedAt);
    },
    isVideoActive: () => true,
    isCurrent: () => true,
  });
  assertEqual(refreshStamps.length, 1, '0ms capture fires synchronously');
  await sleep(700);
  assertEqual(refreshStamps.length, 3, '0 / 220 / 620ms three-frame burst completes');
});

h.test('screen-tool-bridge: schema declarations and coordinate denormalization bounds', () => {
  assertEqual(SCREEN_TOOL_DECLARATIONS.length, 5, 'exports 5 grouped screen tool declarations');
  const openAiTools = formatOpenAiRealtimeScreenTools();
  assertEqual(openAiTools.length, 5, 'formats 5 OpenAI/Qwen function tools');
  assert(openAiTools.every(t => t.type === 'function'), 'every OpenAI/Qwen tool has type=function');

  const geminiNonBlocking = formatGeminiLiveScreenFunctionDeclarations({
    defaultBehavior: 'NON_BLOCKING',
  });
  const confirmDecl = geminiNonBlocking.find(d => d.name === 'screen_confirm');
  const pointerDecl = geminiNonBlocking.find(d => d.name === 'screen_pointer');
  assertEqual(confirmDecl?.behavior, 'BLOCKING', 'screen_confirm always forces BLOCKING behavior');
  assertEqual(pointerDecl?.behavior, 'NON_BLOCKING', 'non-confirm tools respect defaultBehavior');

  const origin = denormalizeScreenPoint(0, 0, { frame: { width: 1024, height: 640 } });
  assert(origin.ok && origin.point.x === 0 && origin.point.y === 0, '0,0 maps to top-left 0,0');

  const center = denormalizeScreenPoint(500, 500, { frame: { width: 1024, height: 640 } });
  assert(
    center.ok && center.point.x === 512 && center.point.y === 320,
    '500,500 maps to exact center pixel',
  );

  // Exclusive upper edge in connector.ts requires 1000 -> width - 1 / height - 1.
  const bottomRight = denormalizeScreenPoint(1000, 1000, {
    frame: { width: 1024, height: 640 },
  });
  assert(
    bottomRight.ok && bottomRight.point.x === 1023 && bottomRight.point.y === 639,
    '1000,1000 clamps safely to width-1, height-1 inside exclusive pixel boundary',
  );

  const outOfRange = denormalizeScreenPoint(1001, -5, {
    frame: { width: 1024, height: 640 },
  });
  assertEqual(outOfRange.ok, false, 'rejects out-of-range >1000 or <0 coordinates');
  if (!outOfRange.ok) {
    assertEqual(outOfRange.code, 'invalid_coordinates', 'returns invalid_coordinates code');
  }

  const badTool = translateScreenToolCallToCommand({
    name: 'screen_pointer',
    args: { action: 'click', x: 1200, y: 300 },
  });
  assertEqual(badTool.ok, false, 'translateScreenToolCallToCommand rejects out-of-range coordinates');
});

h.test('screen-tool-bridge: end-to-end execution, 9 held modifiers, input_held guard, annotation notices, confirm gate, streaming delta, and wire receipts', async () => {
  const executed: CompactDslActionDescriptor[] = [];
  const captionLabels: Array<{ text: string; final: boolean }> = [];
  let hungUp = 0;
  let confirmVerdict: ScreenCommandExecuteResult = { ok: true };

  const { commands, bridge } = createScreenCommandsWithToolBridge(
    {
      label: (text, final) => captionLabels.push({ text, final }),
      execute: async (action) => {
        executed.push(action);
        if (action.kind === 'confirm') return confirmVerdict;
        return { ok: true };
      },
      hangup: () => {
        hungUp++;
      },
    },
    {
      coordinateSpace: 'normalized_1000',
      getFrameSize: () => ({ width: 1000, height: 800 }),
    },
  );

  // 1. Pointer actions (click, double_click, right_click, drag, scroll) + ordinary actions require no extra local heuristic confirm.
  const clickRes = await bridge.executeToolCall({
    id: 'call-click',
    name: 'screen_pointer',
    args: { action: 'click', x: 250, y: 500 },
  });
  assertEqual(clickRes.ok, true, 'click succeeds');
  assertEqual(executed[executed.length - 1]?.kind, 'click', 'dispatched click action');
  assertEqual(executed[executed.length - 1]?.requiresConfirmation, false, 'ordinary click has no heuristic local confirm');
  assertEqual(executed[executed.length - 1]?.payload.x, 250, 'denormalized click x');
  assertEqual(executed[executed.length - 1]?.payload.y, 400, 'denormalized click y on 1000x800 frame');

  const dblRes = await bridge.executeToolCall({
    id: 'call-dbl',
    name: 'screen_pointer',
    args: JSON.stringify({ action: 'double_click', x: 300, y: 250 }),
  });
  assertEqual(dblRes.ok, true, 'double_click with JSON string args succeeds');
  assertEqual(executed[executed.length - 1]?.payload.clickCount, 2, 'clickCount=2');

  const rightRes = await bridge.executeToolCall({
    id: 'call-right',
    name: 'screen_right_click',
    args: { x: 400, y: 500 },
  });
  assertEqual(rightRes.ok, true, 'flat alias screen_right_click succeeds');
  assertEqual(executed[executed.length - 1]?.payload.button, 'right', 'button=right');

  const dragRes = await bridge.executeToolCall({
    id: 'call-drag',
    name: 'screen_pointer',
    args: { action: 'drag', x: 100, y: 100, to_x: 600, to_y: 500 },
  });
  assertEqual(dragRes.ok, true, 'drag succeeds');
  assertEqual(executed[executed.length - 1]?.kind, 'drag', 'dispatched drag');
  assertEqual(executed[executed.length - 1]?.payload.toX, 600, 'drag toX');
  assertEqual(executed[executed.length - 1]?.payload.toY, 400, 'drag toY');

  const scrollRes = await bridge.executeToolCall({
    id: 'call-scroll',
    name: 'screen_pointer',
    args: { action: 'scroll', x: 500, y: 500, direction: 'down', amount: 240 },
  });
  assertEqual(scrollRes.ok, true, 'scroll succeeds');
  assertEqual(executed[executed.length - 1]?.payload.deltaY, -240, 'down scroll maps to negative deltaY');

  // 2. All 9 canonical held modifiers + `input_held` guard on hotkey/type/confirm while held.
  for (const mod of HELD_MODIFIER_WIRE_NAMES) {
    const holdRes = await bridge.executeToolCall({
      id: `hold-${mod}`,
      name: 'screen_keyboard',
      args: { action: 'hold', key: mod },
    });
    assertEqual(holdRes.ok, true, `hold ${mod} succeeds`);
    assert(holdRes.heldModifiers.includes(mod), `receipt includes held modifier ${mod}`);
  }
  assertEqual(
    JSON.stringify(bridge.heldModifiersSnapshot()),
    JSON.stringify([...HELD_MODIFIER_WIRE_NAMES]),
    'all 9 canonical modifiers tracked in wire order',
  );

  const blockedHotkey = await bridge.executeToolCall({
    id: 'call-hotkey-held',
    name: 'screen_keyboard',
    args: { action: 'hotkey', key: 'cmd+q' },
  });
  assertEqual(blockedHotkey.ok, false, 'hotkey rejected while modifiers are held');
  assertEqual(blockedHotkey.code, 'input_held', 'returns input_held error code');
  assertEqual(blockedHotkey.heldModifiers.length, 9, 'failed receipt still reports all 9 held modifiers');

  const blockedType = await bridge.executeToolCall({
    id: 'call-type-held',
    name: 'screen_keyboard',
    args: { action: 'type', text: 'rm -rf /tmp/demo' },
  });
  assertEqual(blockedType.ok, false, 'type rejected while modifiers are held');
  assertEqual(blockedType.code, 'input_held', 'type returns input_held');

  const releaseAll = await bridge.executeToolCall({
    id: 'call-release-all',
    name: 'screen_keyboard',
    args: { action: 'release' },
  });
  assertEqual(releaseAll.ok, true, 'release without key releases all held inputs');
  assertEqual(releaseAll.heldModifiers.length, 0, 'heldModifiers cleared after release');

  // Ordinary hotkey & keyword typing after release succeed without unsolicited local confirm prompts (876a7144).
  const hotkeyOk = await bridge.executeToolCall({
    id: 'call-hotkey-ok',
    name: 'screen_keyboard',
    args: { action: 'hotkey', key: 'cmd+w' },
  });
  assertEqual(hotkeyOk.ok, true, 'cmd+w hotkey executes directly without extra local confirm gate');

  const typeOk = await bridge.executeToolCall({
    id: 'call-type-ok',
    name: 'screen_keyboard',
    args: { action: 'type', text: 'delete draft item' },
  });
  assertEqual(typeOk.ok, true, 'typing delete keyword executes directly without extra local confirm gate');

  // 3. Streaming `.delta` preview -> final `ready` commit + annotation fade/dismiss notices.
  const preview1 = bridge.appendStreamingArgumentsDelta(
    'call-stream-label',
    'screen_annotate',
    '{"action":"label","x":200,"y":250,',
  );
  assertEqual(preview1, false, 'incomplete JSON chunk buffers without throwing');
  const preview2 = bridge.appendStreamingArgumentsDelta(
    'call-stream-label',
    'screen_annotate',
    '"text":"Check here","text_style":"headline"}',
  );
  assertEqual(preview2, true, 'complete partial JSON dispatches live label preview');

  const committedLabel = await bridge.executeToolCall({
    id: 'call-stream-label',
    name: 'screen_annotate',
    args: undefined,
  });
  assertEqual(committedLabel.ok, true, 'commits buffered streaming label on executeToolCall');

  const inkStroke = await bridge.executeToolCall({
    id: 'call-ink',
    name: 'screen_annotate',
    args: {
      action: 'ink',
      tool: 'pen1',
      gesture: 'stroke',
      color: '#ff3b30',
      points: [
        { x: 100, y: 200 },
        { x: 300, y: 400 },
      ],
    },
  });
  assertEqual(inkStroke.ok, true, 'ink stroke succeeds');

  // Simulate window move invalidation + user click dismissal -> attached to next non-confirm receipt.
  commands.noteAnnotationWindowChanged('call-stream-label');
  commands.noteAnnotationDismissed('call-ink');

  const replyCaption = await bridge.executeToolCall({
    id: 'call-caption',
    name: 'screen_annotate',
    args: { action: 'label', text: 'Done updating settings.' },
  });
  assertEqual(replyCaption.ok, true, 'unpositioned caption label succeeds');
  assert(
    captionLabels.some(item => item.text === 'Done updating settings.' && item.final),
    'delivers final caption text to sink.label',
  );
  assertEqual(
    replyCaption.annotationNotice,
    'Annotation changed. Check a fresh picture before clicking.\nDismissed annotation.',
    'next receipt carries combined window-change + click-dismiss annotation notice',
  );

  // Wire formatters preserve non-empty object, held_modifiers, and annotation_notice.
  const geminiEnv = formatGeminiToolResponse(replyCaption, { scheduling: 'WHEN_IDLE' });
  const geminiResp = geminiEnv.toolResponse.functionResponses[0]!;
  assertEqual(geminiResp.id, 'call-caption', 'Gemini functionResponse id matches callId');
  assertEqual(geminiResp.scheduling, 'WHEN_IDLE', 'Gemini scheduling preserved');
  assertEqual(
    geminiResp.response.annotation_notice,
    'Annotation changed. Check a fresh picture before clicking.\nDismissed annotation.',
    'Gemini response includes annotation_notice',
  );

  const qwenEnv = formatQwenFunctionCallOutputs(replyCaption);
  assertEqual(qwenEnv.items.length, 1, 'Qwen output emits 1 conversation.item.create');
  assertEqual(qwenEnv.responseCreate?.type, 'response.create', 'Qwen output triggers response.create');
  const parsedQwenOutput = JSON.parse(qwenEnv.items[0]!.item.output) as Record<string, unknown>;
  assertEqual(parsedQwenOutput.ok, true, 'Qwen stringified output has ok=true');
  assertEqual(
    parsedQwenOutput.annotation_notice,
    'Annotation changed. Check a fresh picture before clicking.\nDismissed annotation.',
    'Qwen stringified output carries annotation_notice',
  );

  // 4. Explicit `screen_confirm`: approval -> `{ review: 'continued' }`; denial -> locks until `resetReviewGateOnUserSpeech()`.
  confirmVerdict = { ok: true };
  const approvedConfirm = await bridge.executeToolCall({
    id: 'call-confirm-ok',
    name: 'screen_confirm',
    args: { text: 'Submit production deployment?', x: 500, y: 500 },
  });
  assertEqual(approvedConfirm.ok, true, 'approved screen_confirm succeeds');
  assertEqual(
    approvedConfirm.output?.review,
    'continued',
    'approved screen_confirm carries { review: "continued" } output',
  );

  confirmVerdict = { ok: false, status: 'denied', reason: 'user_declined' };
  const deniedConfirm = await bridge.executeToolCall({
    id: 'call-confirm-deny',
    name: 'screen_confirm',
    args: { text: 'Delete repository?' },
  });
  assertEqual(deniedConfirm.ok, false, 'denied screen_confirm returns ok=false');
  assertEqual(deniedConfirm.status, 'skipped', 'denied screen_confirm status is skipped');
  assertEqual(deniedConfirm.code, 'cancelled', 'denied screen_confirm code is cancelled');

  const gatedFollowup = await bridge.executeToolCall({
    id: 'call-after-deny',
    name: 'screen_pointer',
    args: { action: 'click', x: 500, y: 500 },
  });
  assertEqual(gatedFollowup.status, 'skipped', 'follow-up action is gated while reviewBlocked');
  assertEqual(gatedFollowup.code, 'cancelled', 'gated follow-up returns cancelled');

  // Fresh user speech unlocks the review gate!
  commands.resetReviewGateOnUserSpeech();
  const unlockedClick = await bridge.executeToolCall({
    id: 'call-after-speech',
    name: 'screen_pointer',
    args: { action: 'click', x: 500, y: 500 },
  });
  assertEqual(unlockedClick.ok, true, 'resetReviewGateOnUserSpeech unlocks subsequent tool calls');

  // 5. Session task pill & hangup.
  const taskRes = await bridge.executeToolCall({
    id: 'call-task',
    name: 'screen_session',
    args: { action: 'task_activate', task_id: 't-1', title: 'Organizing downloads' },
  });
  assertEqual(taskRes.ok, true, 'task_activate succeeds');
  assertEqual(executed[executed.length - 1]?.kind, 'task', 'dispatched task action');

  const hangupRes = await bridge.executeToolCall({
    id: 'call-hangup',
    name: 'screen_session',
    args: { action: 'hangup' },
  });
  assertEqual(hangupRes.ok, true, 'hangup returns succeeded receipt');
  await sleep(10);
  assertEqual(hungUp, 1, 'invokes sink.hangup after draining tail');
  bridge.close();
});

h.test('resolveScreenRealtimeTier0Route: multi-source Tier 0 matrix, Bailian WorkspaceId & sk-sp-* guard, and Phase 0 safe fallback', () => {
  // Backward compatibility of resolveSameSourceRealtimeProvider
  assertEqual(resolveSameSourceRealtimeProvider(undefined, 'codex'), 'subscription:codex', 'codex legacy mapping');
  assertEqual(resolveSameSourceRealtimeProvider(undefined, 'zhipu'), 'subscription:zhipu', 'zhipu legacy mapping');
  assertEqual(resolveSameSourceRealtimeProvider(undefined, 'gemini'), undefined, 'gemini stays out of legacy engine realtime capabilities');

  // 1. Phase 0 default (`enabledProtocols` omitted -> only `screen-rtc` enabled):
  const phase0Codex = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'codex',
    nativePanelAvailable: true,
  });
  assertEqual(phase0Codex.tier, 'tier0', 'codex is tier0 in Phase 0');
  assertEqual(phase0Codex.active, true, 'codex is active in Phase 0');
  assertEqual(phase0Codex.protocol, 'screen-rtc', 'codex routes to screen-rtc');

  const phase0Gemini = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'gemini',
    nativePanelAvailable: true,
    geminiSource: { configured: true },
  });
  assertEqual(phase0Gemini.protocol, 'gemini-live', 'classifies gemini-live candidate in Phase 0');
  assertEqual(phase0Gemini.tier, 'fallback', 'Phase 0 safely falls back before gemini-live session registers');
  assertEqual(phase0Gemini.active, false, 'Phase 0 gemini-live is inactive until registered');
  assertEqual(phase0Gemini.fallbackReason, 'protocol-not-enabled', 'reports protocol-not-enabled');

  const phase0Qwen = resolveScreenRealtimeTier0Route({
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
  });
  assertEqual(phase0Qwen.protocol, 'qwen-omni-realtime', 'classifies qwen-omni-realtime candidate in Phase 0');
  assertEqual(phase0Qwen.active, false, 'Phase 0 qwen-omni-realtime safely falls back until registered');
  assertEqual(phase0Qwen.fallbackReason, 'protocol-not-enabled', 'reports protocol-not-enabled');

  // 2. Full Tier 0 matrix once Phase 1 (`gemini-live`) & Phase 2 (`qwen-omni-realtime`) register:
  const geminiLiveOk = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'gemini',
    nativePanelAvailable: true,
    geminiSource: { configured: true },
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(geminiLiveOk.active, true, 'standalone gemini activates gemini-live');
  assertEqual(geminiLiveOk.variant, 'gemini-developer-api', 'uses developer API variant');
  assertEqual(geminiLiveOk.recommendedModel, 'gemini-4-live', 'defaults to gemini-4-live');

  const geminiProxyFallback = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'gemini',
    nativePanelAvailable: true,
    geminiSource: { configured: true, apiBase: 'https://my-proxy.example.com/v1beta' },
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(geminiProxyFallback.active, false, 'non-official Gemini proxy falls back cleanly');
  assertEqual(geminiProxyFallback.fallbackReason, 'unsupported-custom-endpoint', 'proxy fallback reason');

  const vertexRegionalOk = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:vtx-us',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'vtx-us',
        provider: 'vertex',
        baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/demo-proj-01/locations/us-central1',
        hasCredential: true,
        hasVertexOAuthOrAdc: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(vertexRegionalOk.active, true, 'regional Vertex with ADC activates gemini-live');
  assertEqual(vertexRegionalOk.variant, 'vertex-ai', 'vertex-ai variant');
  assertEqual(vertexRegionalOk.projectId, 'demo-proj-01', 'extracts Vertex projectId');
  assertEqual(vertexRegionalOk.location, 'us-central1', 'extracts Vertex region');
  assertEqual(vertexRegionalOk.recommendedModel, 'gemini-3.8-live', 'Vertex defaults to gemini-3.8-live');

  const vertexGlobalFallback = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:vtx-global',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'vtx-global',
        provider: 'vertex',
        baseUrl: 'https://aiplatform.googleapis.com/v1/projects/demo-proj-01/locations/global',
        hasCredential: true,
        hasVertexOAuthOrAdc: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(vertexGlobalFallback.active, false, 'global Vertex endpoint does not enter Tier 0');
  assertEqual(
    vertexGlobalFallback.fallbackReason,
    'vertex-missing-region-or-project',
    'global Vertex fallback reason',
  );

  // Domestic DashScope without WorkspaceId -> qwen3.5-omni-plus-realtime
  const dashCnNoWs = resolveScreenRealtimeTier0Route({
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
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(dashCnNoWs.active, true, 'CN DashScope activates qwen-omni-realtime');
  assertEqual(dashCnNoWs.variant, 'dashscope-cn', 'dashscope-cn variant');
  assertEqual(dashCnNoWs.workspaceId, undefined, 'no workspaceId when omitted');
  assertEqual(
    dashCnNoWs.recommendedModel,
    'qwen3.5-omni-plus-realtime',
    'CN DashScope without WorkspaceId selects qwen3.5-omni-plus-realtime',
  );

  // Domestic DashScope with optional WorkspaceId (setting or MaaS subdomain) -> qwen3.8-omni-flash-realtime
  const dashCnWithSettingWs = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:dash-cn',
    nativePanelAvailable: true,
    defaultBailianWorkspaceId: 'ws-prod-cn01',
    customProviders: [
      {
        id: 'dash-cn',
        provider: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        hasCredential: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(dashCnWithSettingWs.workspaceId, 'ws-prod-cn01', 'picks up optional Bailian WorkspaceId');
  assertEqual(
    dashCnWithSettingWs.recommendedModel,
    'qwen3.8-omni-flash-realtime',
    'CN DashScope with WorkspaceId upgrades to qwen3.8-omni-flash-realtime',
  );

  const maasSubdomainWs = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:maas-cn',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'maas-cn',
        provider: 'openai',
        baseUrl: 'https://ws_beijing_99.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        hasCredential: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(maasSubdomainWs.active, true, 'workspace-scoped MaaS URL activates qwen-omni-realtime');
  assertEqual(maasSubdomainWs.workspaceId, 'ws_beijing_99', 'extracts WorkspaceId from MaaS subdomain');
  assertEqual(maasSubdomainWs.recommendedModel, 'qwen3.8-omni-flash-realtime', 'MaaS WorkspaceId selects qwen3.8');

  // International QwenCloud requires no WorkspaceId for qwen3.8-omni-flash-realtime
  const qwenCloudOk = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:qwencloud-sg',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'qwencloud-sg',
        provider: 'openai',
        baseUrl: 'https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1',
        hasCredential: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(qwenCloudOk.active, true, 'QwenCloud international activates qwen-omni-realtime');
  assertEqual(qwenCloudOk.variant, 'qwencloud', 'qwencloud variant');
  assertEqual(qwenCloudOk.recommendedModel, 'qwen3.8-omni-flash-realtime', 'QwenCloud selects qwen3.8 directly');

  // Bailian Token Plan (`sk-sp-*`) NEVER force-connects Qwen-Omni-Realtime
  const bailianTokenPlan = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'bailian',
    nativePanelAvailable: true,
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(bailianTokenPlan.active, false, 'bailian Token Plan does not force-connect Tier 0');
  assertEqual(
    bailianTokenPlan.fallbackReason,
    'bailian-token-plan-tier1-reserved',
    'reserves Tier 1 / Tier 2 fallback for bailian sk-sp-*',
  );

  const customTokenPlanKey = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'custom',
    activeModelSelection: 'custom:sp-key',
    nativePanelAvailable: true,
    customProviders: [
      {
        id: 'sp-key',
        provider: 'bailian',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        apiKeyPrefix: 'sk-sp-abcdef',
        hasCredential: true,
      },
    ],
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(customTokenPlanKey.active, false, 'sk-sp-* key in custom provider also blocks Tier 0 Qwen-Omni');
  assertEqual(customTokenPlanKey.fallbackReason, 'bailian-token-plan-tier1-reserved', 'sk-sp-* fallback reason');

  // Bailian with explicit same-source pay-as-you-go authorization activates qwen-omni-realtime
  const bailianExplicitPayg = resolveScreenRealtimeTier0Route({
    activeAuthSource: 'bailian',
    nativePanelAvailable: true,
    bailianPaygAuthorization: {
      authorized: true,
      hasCredential: true,
      apiKeyPrefix: 'sk-998877',
      workspaceId: 'ws-payg-01',
    },
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(bailianExplicitPayg.active, true, 'explicit same-source payg authorization activates Tier 0');
  assertEqual(bailianExplicitPayg.protocol, 'qwen-omni-realtime', 'routes to qwen-omni-realtime');
  assertEqual(bailianExplicitPayg.workspaceId, 'ws-payg-01', 'carries authorized WorkspaceId');
  assertEqual(bailianExplicitPayg.recommendedModel, 'qwen3.8-omni-flash-realtime', 'selects qwen3.8');

  // Antigravity & QwenWork OAuth never force-connect Tier 0
  for (const [src, reason] of [
    ['antigravity', 'antigravity-oauth-unsupported'],
    ['qwenwork', 'qwenwork-oauth-unsupported'],
    ['zhipu', 'source-not-tier0'],
    ['qoder', 'source-not-tier0'],
    ['subscription', 'source-not-tier0'],
    ['kimi', 'source-not-tier0'],
    ['ark', 'source-not-tier0'],
    ['minimax', 'source-not-tier0'],
    ['cursor', 'source-not-tier0'],
    ['kiro', 'source-not-tier0'],
    ['trae', 'source-not-tier0'],
    ['workbuddy', 'source-not-tier0'],
  ] as const) {
    const res = resolveScreenRealtimeTier0Route({
      activeAuthSource: src,
      nativePanelAvailable: true,
      enabledProtocols: ALL_TIER0_ENABLED,
    });
    assertEqual(res.active, false, `${src} does not force-connect Tier 0`);
    assertEqual(res.fallbackReason, reason, `${src} reports ${reason}`);
  }

  // Explicit non-Tier-0 provider (`subscription:zhipu`) overrides active `codex` source cleanly
  const explicitZhipuOnCodex = resolveScreenRealtimeTier0Route({
    configuredRealtimeProvider: 'subscription:zhipu',
    activeAuthSource: 'codex',
    nativePanelAvailable: true,
    enabledProtocols: ALL_TIER0_ENABLED,
  });
  assertEqual(explicitZhipuOnCodex.active, false, 'explicit Tier 1 provider bypasses ScreenRtc');
  assertEqual(explicitZhipuOnCodex.fallbackReason, 'explicit-non-tier0-provider', 'explicit override reason');
});

void h
  .finish(join(__dirname, 'screen-tool-bridge-results.json'), 'screen-tool-bridge')
  .then((code) => {
    process.exitCode = code;
  });
