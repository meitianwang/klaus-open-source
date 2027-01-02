import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NativeComputerUse,
  parseForegroundChangedLine,
  parseOverlayActionLine,
  type ForegroundChangedEvent,
} from '../main/native/computer-use';
import {
  CompanionTurnDslStream,
  stripCompanionActionDsl,
} from '../main/services/computer-use/companion-stream-dsl';
import { CompanionTurnLatencyTracker } from '../main/services/computer-use/companion-turn-latency';
import { DeltaFrameStreamController } from '../main/services/computer-use/delta-frame-stream';
import {
  StreamingDslExecutor,
  type CompactDslDispatchEnvelope,
} from '../main/services/computer-use/streaming-dsl-executor';
import {
  ComputerUseConnector,
  shouldCaptureCompanionFirstFrame,
} from '../main/services/computer-use/connector';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import { COMPANION_CORE_TOOLS, COMPUTER_USE_TOOLS } from '../main/services/computer-use/tools';
import type { ComputerUseBackend, NativeRequest } from '../main/services/computer-use/types';
import { buildMessageInput } from '../main/services/attachments';
import {
  SCREEN_COMPANION_BASE_PROMPT,
  buildCompanionRealtimeInstructions,
} from '../main/services/session-init';
import { ScreenCommands } from '../main/app/screen-commands';
import { ScreenRtc } from '../main/app/screen-rtc';
import { VoiceReview } from '../main/app/screen-voice-review';
import { QuickInputRuntime } from '../main/app/quick-input';
import { createComputerUseRuntime } from '../main/app/computer-use-runtime';
import { ChannelRegistry } from '../main/ipc/registry';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);

// Minimal valid 1280x800 SOF0 JPEG header bytes (SOI ... EOI) for deterministic in-memory frame tests.
const SAMPLE_JPEG_BYTES = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
  0x01, 0x01, 0x00, 0x48, 0x00, 0x48, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43,
  0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09,
  0x09, 0x08, 0x0a, 0x0c, 0x14, 0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12,
  0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a, 0x1c, 0x1c, 0x20,
  0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29,
  0x2c, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32,
  0x3c, 0x2e, 0x33, 0x34, 0x32, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x03, 0x20,
  0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14, 0x10, 0x01, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00,
  0x3f, 0x00, 0x7f, 0x00, 0xff, 0xd9,
]);
const SAMPLE_JPEG_BASE64 = SAMPLE_JPEG_BYTES.toString('base64');

function sleep(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

function makeFakeDesktopState() {
  return {
    app: {
      input: 'com.apple.TextEdit',
      name: 'TextEdit',
      path: '/System/Applications/TextEdit.app',
      bundleId: 'com.apple.TextEdit',
      pid: 4242,
      windowTitle: 'Notes.txt',
    },
    screenshot: {
      data: SAMPLE_JPEG_BASE64,
      mimeType: 'image/jpeg',
      width: 1280,
      height: 800,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
    },
    virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
    displays: [
      {
        id: 1,
        index: 0,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        width: 1440,
        height: 900,
        scaleFactor: 2,
        isPrimary: true,
        isPointerDisplay: true,
      },
    ],
    activeDisplayId: 1,
    pointerDisplayId: 1,
    sourceWidth: 1440,
    sourceHeight: 900,
    windowTitle: 'Notes.txt',
    foregroundWindowId: 901,
    foregroundWindowBounds: { x: 100, y: 120, width: 800, height: 600 },
    secureInputActive: false,
    secureDesktopActive: false,
  };
}

async function makeFakeConnector(opts?: {
  managedPolicy?: ConstructorParameters<typeof ComputerUsePolicyService>[0]['managedPolicy'];
  onActionStarted?: (sessionId: string, dsl: boolean) => (() => void) | undefined;
  onRequest?: (req: NativeRequest) => unknown;
  onSaveScreenshot?: () => void;
}) {
  const calls: NativeRequest[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'klaus-d3-policy-'));
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    async request(req) {
      calls.push(req);
      if (opts?.onRequest) {
        const custom = opts.onRequest(req);
        if (custom !== undefined) return custom;
      }
      if (req.method === 'resolve') {
        const input = String(req.args.input ?? 'Finder');
        return {
          input,
          name: input,
          path: `/Applications/${input}.app`,
          bundleId: `com.example.${input.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
          pid: 5151,
        };
      }
      if (req.method === 'activate') {
        return req.args.app ?? {
          input: 'TextEdit',
          name: 'TextEdit',
          path: '/Applications/TextEdit.app',
          bundleId: 'com.example.textedit',
          pid: 5151,
        };
      }
      if (req.method === 'windowFrame') {
        return {
          windowId: 901,
          pid: 5151,
          appName: 'TextEdit',
          bundleId: 'com.apple.TextEdit',
          bounds: {
            x: Number(req.args.x ?? 80),
            y: Number(req.args.y ?? 60),
            width: Number(req.args.width ?? 900),
            height: Number(req.args.height ?? 640),
          },
        };
      }
      if (req.method === 'foregroundWindow') {
        return {
          appName: 'TextEdit',
          bundleId: 'com.apple.TextEdit',
          windowTitle: 'Notes.txt',
          windowId: 901,
          pid: 4242,
        };
      }
      if (req.method === 'desktopState') {
        return makeFakeDesktopState();
      }
      if (req.method === 'desktopAction' || req.method === 'batchExecute') {
        return makeFakeDesktopState();
      }
      if (req.method === 'axState' || req.method === 'state') {
        return {
          app: {
            input: 'TextEdit',
            name: 'TextEdit',
            path: '/System/Applications/TextEdit.app',
            bundleId: 'com.apple.TextEdit',
            pid: 4242,
          },
          windowId: 901,
          bounds: { x: 100, y: 120, width: 800, height: 600 },
          elements: [
            {
              index: '1',
              path: '0/0',
              depth: 1,
              role: 'AXButton',
              name: 'Save',
              settable: false,
              enabled: true,
              actions: [{ raw: 'AXPress', description: 'press' }],
              bounds: { x: 140, y: 160, width: 80, height: 32 },
            },
          ],
          screenshot: makeFakeDesktopState().screenshot,
        };
      }
      return { ok: true };
    },
    async close() {
      return { complete: true };
    },
  };
  const policy = new ComputerUsePolicyService({
    configRoot: dir,
    availability: backend.availability,
    managedPolicy: opts?.managedPolicy,
    enabledChanged: async () => {},
  });
  await policy.setEnabled({ enabled: true });
  let saveCount = 0;
  const connector = new ComputerUseConnector({
    policy,
    backend,
    onActionStarted: opts?.onActionStarted,
    desktopAvailable: true,
    saveScreenshot: () => {
      saveCount += 1;
      opts?.onSaveScreenshot?.();
      return join(dir, `saved-${saveCount}.jpg`);
    },
  });
  return { connector, policy, calls, getSaveCount: () => saveCount };
}

h.test('SP-01 & PR-06: production CompanionTurnDslStream -> StreamingDslExecutor -> connector preempts >=300ms with 0 prose leak and full safety gates', async () => {
  const { connector, calls } = await makeFakeConnector();
  const sessionId = 'sess-d3-stream';
  connector.attachSession(sessionId);

  const deniedReasons: string[] = [];
  const executor = new StreamingDslExecutor({
    executeAction: async (envelope: CompactDslDispatchEnvelope, signal: AbortSignal) => {
      await connector.executeCompanionDslAction(sessionId, envelope.action, signal);
    },
    confirmAction: async () => false, // Deny any high-risk chord cleanly
    onStatusChange: ev => {
      if (ev.phase === 'denied' && ev.reason) deniedReasons.push(ev.reason);
    },
  });

  const proseChunks: string[] = [];
  const responseId = 'turn-d3-stream-1';
  const stream = new CompanionTurnDslStream({
    onProseDelta: delta => {
      proseChunks.push(delta);
    },
    onDslLine: line => {
      executor.handleEngineRealtimeEvent({
        type: 'response.output_text.delta',
        responseId,
        delta: `${line}\n`,
      });
    },
    onDslComplete: () => {
      executor.handleEngineRealtimeEvent({
        type: 'response.completed',
        responseId,
      });
    },
  });

  // Stream DSL block incrementally, including adversarial blocked entries and safe actions.
  stream.pushDelta('<<<ACTION_');
  stream.pushDelta('DSL\n');
  stream.pushDelta('focus_app Safari\n');
  stream.pushDelta('window_frame 120 80 960 680 Safari\n');
  stream.pushDelta('key cmd_l_r+q\n');
  stream.pushDelta('open_url https:///etc/passwd\n');
  stream.pushDelta('>>>\n');
  stream.pushDelta('已将 Safari 窗口移动到合适位置。');

  // Simulate model still generating tail explanation before `done` arrives (> 300ms lead).
  await sleep(340);
  const summary = stream.complete();
  const metrics = await executor.waitForResponse(responseId);

  assert(summary.dslLineCount >= 4, `expected >=4 DSL lines parsed, got ${summary.dslLineCount}`);
  assert(
    summary.dslDispatchedBeforeCompletionCount >= 4,
    `expected actions dispatched before completion, got ${summary.dslDispatchedBeforeCompletionCount}`,
  );
  assert(
    summary.preemptionLeadMs >= 300,
    `SP-01: expected stream preemptionLeadMs >= 300, got ${summary.preemptionLeadMs}`,
  );
  assert(
    metrics.preemptionLeadMs !== null && metrics.preemptionLeadMs >= 300,
    `SP-01: expected executor preemptionLeadMs >= 300, got ${String(metrics.preemptionLeadMs)}`,
  );
  assertEqual(metrics.executedCount, 2, 'only the 2 safe actions (focus_app, window_frame) must execute');
  assert(
    calls.some(c => c.method === 'activate'),
    'focus_app must invoke resolve -> activate via connector',
  );
  const wfCall = calls.find(c => c.method === 'windowFrame');
  assert(Boolean(wfCall), 'window_frame must invoke native windowFrame RPC');
  assertEqual(wfCall?.args.x, 120, 'windowFrame x must match DSL');
  assertEqual(wfCall?.args.width, 960, 'windowFrame width must match DSL');
  assert(
    !calls.some(c => c.method === 'desktopAction' && c.args.name === 'desktop_press_key'),
    'malformed high-risk chord cmd_l_r+q must NEVER execute unconfirmed',
  );
  assert(deniedReasons.length >= 1, 'high-risk DSL action must be explicitly denied');

  const prose = proseChunks.join('').trim();
  assertEqual(prose, '已将 Safari 窗口移动到合适位置。', 'user prose must contain zero raw DSL lines');
  assert(!prose.includes('<<<ACTION_DSL') && !prose.includes('window_frame'), 'no DSL syntax leak');

  // Verify stripCompanionActionDsl cleans both angle and backtick fences
  const stripped = stripCompanionActionDsl(
    '<<<ACTION_DSL\nfocus_app Notes\n>>>\n```action-dsl\nwait 100\n```\n已完成。',
  );
  assertEqual(stripped, '已完成。', 'stripCompanionActionDsl must strip both fence syntaxes');

  // Verify cancel produces zero leaked post-cancel executions
  const cancelResp = 'turn-d3-cancel';
  const cancelStream = new CompanionTurnDslStream({
    onDslLine: line => {
      executor.handleEngineRealtimeEvent({
        type: 'response.output_text.delta',
        responseId: cancelResp,
        delta: `${line}\n`,
      });
    },
  });
  cancelStream.pushDelta('<<<ACTION_DSL\nwait 250\nfocus_app Finder\n>>>\n');
  await sleep(20);
  cancelStream.cancel();
  executor.cancelResponse(cancelResp, 'esc');
  const cancelMetrics = await executor.waitForResponse(cancelResp);
  assertEqual(cancelMetrics.cancelled, true, 'cancelled response must report cancelled=true');
  assertEqual(cancelMetrics.leakedAfterCancelCount, 0, 'cancelled response must leak 0 actions');

  await connector.close();
});

h.test('A failed capture cannot pin an active stream or erase a later retry on the same session', async () => {
  let rejectFirst!: (error: Error) => void;
  let releaseStop!: (value: { stopped: boolean }) => void;
  let attempts = 0;
  const stream = new DeltaFrameStreamController({
    availability: () => ({ available: true }),
    async request(request) {
      if (request.method === 'stopDeltaFrameStream') return new Promise<{ stopped: boolean }>(resolve => { releaseStop = resolve; });
      if (++attempts === 1) return new Promise<never>((_, reject) => { rejectFirst = reject; });
      return { active: true, streamId: request.args.streamId };
    },
    async close() { return { complete: true }; },
  });
  const options = { streamId: 'same-session' };
  const first = stream.start(options);
  assertEqual(stream.isActive(), false, 'a pending RPC is not an active stream');
  rejectFirst(new Error('Failed to start delta frame SCStream'));
  const failure = await first.catch(error => String(error));
  assert(String(failure).includes('Failed to start'), 'native start failure reaches the caller');
  assertEqual(stream.isActive(), false, 'startup error permits a later retry');
  await stream.start(options);
  const stop = stream.stop();
  assertEqual(stream.isActive(), false, 'stop invalidates the capture before awaiting the helper');
  await stream.start(options);
  releaseStop({ stopped: true });
  await stop;
  assertEqual(stream.isActive(), true, 'late stop does not invalidate the newer stream');
});

h.test('A failed foreground change stops both queued and late pointer commands', async () => {
  const attempted: string[] = [];
  const executor = new StreamingDslExecutor({
    executeAction: async envelope => {
      attempted.push(envelope.action.kind);
      throw new Error('target application not found');
    },
  });
  executor.pushTextDelta('failed-focus', 'focus_app Missing\nclick 90 90\n');
  const result = await executor.waitForResponse('failed-focus');
  assertEqual(result.records[0]?.status, 'error', 'preserve the original failure');
  assertEqual(result.records[1]?.status, 'cancelled', 'do not execute the queued click');
  assertEqual(executor.pushTextDelta('failed-focus', 'click 70 70\n'), 0, 'drop late input');
  assertEqual(attempted.join(','), 'focus_app', 'failed focus must leave the previous app untouched');
});

h.test('A split prose line and an unterminated command never dispatch input', async () => {
  const lines: string[] = [];
  const stream = new CompanionTurnDslStream({ onDslLine: line => lines.push(line) });
  stream.pushDelta('For example: ');
  stream.pushDelta('<<<ACTION_DSL\nclick 90 90\n>>>\n');
  stream.pushDelta('<<<ACTION_DSL\r');
  stream.pushDelta('\nmove 40 50\r\nclick 90 90');
  stream.complete();
  assertEqual(lines.join(','), 'move 40 50', 'only a newline-terminated command in a standalone fence can run');
});

h.test('Pointer dispatch uses the observed display geometry and native field names, not raw pixels', async () => {
  const sid = 'frame-coordinates';
  const tracker = new CompanionTurnLatencyTracker(mkdtempSync(join(tmpdir(), 'd3-coordinates-')));
  const { connector, policy, calls } = await makeFakeConnector({ onActionStarted: (id, dsl) => tracker.actionStarted(id, dsl) });
  connector.attachSession(sid);
  policy.markCompanionSession(sid);
  const action = { kind: 'click', payload: { x: 320, y: 200, button: 'right', clickCount: 2 } };
  const signal = new AbortController().signal;
  tracker.beginTurn({ sessionId: sid, turnId: 't', source: 'typed' });
  let blocked = false;
  try { await connector.executeCompanionDslAction(sid, action, signal, 't'); } catch { blocked = true; }
  assert(blocked, 'unobserved pointer target rejected');
  connector.primeCompanionFrame(sid, { width: 640, height: 400, capturedAtMs: Date.now() },
    { x: -1280, y: 60, width: 1280, height: 800 });
  await connector.executeCompanionDslAction(sid, action, signal, 't');
  const rows = calls.filter(row => row.method === 'batchExecute');
  assertEqual(rows.length, 1, 'one validated native operation');
  assertEqual((rows[0]!.args.app as { pid: number }).pid, 4242, 'native click is bound to the verified foreground app');
  assertEqual(rows[0]!.args.pointerBackend, 'cgEvent', 'native identity check must run on the guarded backend');
  const step = (rows[0]!.args.steps as Record<string, unknown>[])[0]!;
  assertEqual(step.x, -640, 'secondary display origin applied');
  assertEqual(step.y, 460, 'scaled vertical coordinate');
  assertEqual(step.mouse_button, 'right', 'button preserved');
  assertEqual(step.click_count, 2, 'count preserved');
  await tracker.modelCompleted(sid);
  assertEqual(tracker.recent()[0]!.dslDispatchedBeforeCompletionCount, 1, 'blocked input did not affect metrics');
  await tracker.flush();
  await connector.close();
});

h.test('SP-03: local clock queries skip first-frame capture and companion prompts enforce zero-delegation & DSL protocol', async () => {
  // Pure local date/time/day queries skip preframe
  assertEqual(shouldCaptureCompanionFirstFrame('今天几号？'), false, 'pure zh date skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('现在几点了'), false, 'pure zh time skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('今天星期几'), false, 'pure zh weekday skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('what time is it?'), false, 'pure en time skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame("what's today's date"), false, 'pure en date skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('打开微信'), false, 'pure app launch skips preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('当前窗口是什么？'), false, 'foreground identity needs no screenshot');

  for (const instruction of ['打开定位服务', '帮我打开定位', 'Open Location Services']) {
    assertEqual(shouldCaptureCompanionFirstFrame(instruction), true, 'system switches need visual verification');
  }
  // Visual questions STILL capture preframe
  assertEqual(shouldCaptureCompanionFirstFrame('帮我看屏幕右上角的日期'), true, 'visual date question keeps preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('what is on my screen right now?'), true, 'visual question keeps preframe');
  assertEqual(shouldCaptureCompanionFirstFrame('打开微信并给张三发消息'), true, 'compound action keeps preframe');

  // Prompt contract assertions
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('<<<ACTION_DSL'), 'base prompt must specify <<<ACTION_DSL');
  assert(!SCREEN_COMPANION_BASE_PROMPT.includes('requested low-risk action'), 'base prompt must not block routine fast-path actions with low-risk qualifier');
  assert(!SCREEN_COMPANION_BASE_PROMPT.includes('(delete, send, publish, payment, overwrite)'), 'base prompt must drop blanket confirm_reason keyword list');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('execute directly without setting `confirm_reason`'), 'base prompt must exempt explicit current-turn send/close/delete');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('actual payment or checkout'), 'base prompt must retain payment confirmation gate');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('window_frame'), 'base prompt must specify window_frame');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('include_ax_tree'), 'base prompt must specify include_ax_tree');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('<screen_preframe>'), 'base prompt must specify <screen_preframe>');
  assert(SCREEN_COMPANION_BASE_PROMPT.includes('<screen_context local_time'), 'base prompt must specify local_time zero-tool rule');

  const rtInstructions = buildCompanionRealtimeInstructions({ appName: 'Safari', windowTitle: 'Docs', language: 'zh' });
  const captions = buildCompanionRealtimeInstructions({ textReplies: true, language: 'zh', voiceSpeed: 2 });
  assert(captions.includes('plain text') && !captions.includes('Speak at a brisk'), 'screen labels omit speech pacing');
  assert(!captions.includes('(sending messages, deleting files, payments, publishing)'), 'realtime prompt must drop blanket irreversible keyword list');
  assert(captions.includes('delegate and execute directly without pausing to ask back'), 'realtime prompt must exempt explicit current-turn send/close/delete');
  assert(captions.includes('actual payment or checkout') && captions.includes('取消'), 'screen labels retain narrowed payment/out-of-scope action review rules');
  assert(rtInstructions.includes('ZERO delegation'), 'realtime instructions must enforce zero-delegation for local clock/foreground');
});

h.test('SP-04 & CP-06: schema-validator-dispatch parity across COMPANION_CORE_TOOLS including window_frame, focus_app, and include_ax_tree', async () => {
  const coreBatch = COMPANION_CORE_TOOLS.find(t => t.name === 'batch_actions');
  const fullBatch = COMPUTER_USE_TOOLS.find(t => t.name === 'batch_actions');
  assert(Boolean(coreBatch && fullBatch), 'batch_actions must exist in both core and full tool tables');
  const fullStepProps = (fullBatch!.inputSchema as Record<string, any>).properties.steps.items.properties;
  assert(fullStepProps.action.enum.includes('window_frame'), 'COMPUTER_USE_TOOLS batch_actions must include window_frame');
  assert(fullStepProps.action.enum.includes('focus_app'), 'COMPUTER_USE_TOOLS batch_actions must include focus_app');
  assert(Boolean(fullStepProps.width && fullStepProps.height && fullStepProps.app), 'window_frame/focus_app schema fields must be declared');

  const { connector, calls } = await makeFakeConnector();
  const sid = 'sess-d3-parity';
  connector.attachSession(sid);
  const ctx = {
    sessionId: sid,
    turnId: 'turn-parity-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };

  // Prime desktop snapshot with include_ax_tree: true
  const shotRes = await connector.call('get_desktop_screenshot', { image_detail: 'fast', include_ax_tree: true }, ctx);
  assert(Array.isArray(shotRes.content) && shotRes.content.length > 0, 'get_desktop_screenshot with include_ax_tree must succeed');
  assert(calls.some(c => c.method === 'axState'), 'include_ax_tree: true must invoke axState');

  // Execute a full desktop batch covering focus_app + window_frame + move + click + drag + scroll + type_text + press_key + wait
  const batchRes = await connector.call('batch_actions', {
    mode: 'desktop',
    include_ax_tree: true,
    steps: [
      { action: 'focus_app', app: 'TextEdit' },
      { action: 'window_frame', app: 'TextEdit', x: 60, y: 50, width: 840, height: 620, raise: true },
      { action: 'move', x: 200, y: 200 },
      { action: 'click', x: 200, y: 200, button: 'left', click_count: 1 },
      { action: 'drag', from_x: 200, from_y: 200, to_x: 320, to_y: 240 },
      { action: 'scroll', x: 200, y: 200, delta_x: 0, delta_y: -3 },
      { action: 'type_text', text: 'hello' },
      { action: 'press_key', key: 'Return' },
      { action: 'wait', duration_ms: 10 },
    ],
  }, ctx);
  const summaryText = JSON.stringify(batchRes);
  assert(!summaryText.includes('"isError":true'), 'parity batch must complete with zero schema/validator errors');
  assert(calls.some(c => c.method === 'windowFrame' && c.args.width === 840), 'batch window_frame must dispatch native windowFrame');
  assert(calls.some(c => c.method === 'activate'), 'batch focus_app must dispatch native activate');

  await connector.close();
});

h.test('Private, denied and secure foreground changes invalidate older observations before any title is truncated', async () => {
  const safe = { appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Docs' };
  let resolvePull!: (value: typeof safe) => void;
  let first = true;
  const { connector, policy, calls } = await makeFakeConnector({
    onRequest: req => {
      if (req.method !== 'foregroundWindow') return undefined;
      if (!first) return { ...safe, secureInputActive: true };
      first = false;
      return new Promise<typeof safe>(resolve => { resolvePull = resolve; });
    },
  });
  try {
    connector.attachSession('foreground-test');
    await policy.setAppPolicy({ blocked_apps: ['name:Restricted', 'path:/Applications/LocalOnly.app'] });
    const late = connector.captureForegroundContext();
    const event = parseForegroundChangedLine(JSON.stringify({
      event: 'foregroundChanged', pid: 808, ...safe, secureInputActive: true,
    }));
    assert(event?.secureInputActive, 'the native parser must preserve secure input');
    for (const candidate of [
      event,
      { ...safe, windowTitle: `${'x'.repeat(180)} — Private Browsing` },
      { appName: 'Terminal', bundleId: 'com.apple.Terminal' },
      { appName: 'Restricted' },
      { appName: 'Other', path: '/Applications/LocalOnly.app' },
      { appName: 'System', bundleId: 'com.apple.dock' },
    ]) {
      const accepted = connector.setCachedForegroundContext({ ...safe, path: '/Applications/Safari.app' });
      assert(accepted?.windowTitle === 'Docs' && !('path' in accepted), 'local policy metadata must not be shared');
      assertEqual(connector.setCachedForegroundContext(candidate), undefined, 'unsafe titles must never reach a subscriber');
    }
    resolvePull(safe);
    assertEqual(await late, undefined, 'a delayed pull must not revive the previous title');
    let refused = false;
    try {
      await connector.executeCompanionDslAction('foreground-test', { kind: 'window_frame', payload: { x: 95 } }, new AbortController().signal);
    } catch (err) { refused = String(err).includes('No safe foreground window'); }
    assert(refused && calls.every(c => c.method !== 'windowFrame'), 'no window move using the outdated foreground');
    const reads = calls.filter(c => c.method === 'foregroundWindow');
    assert(reads.length === 2 && reads.every(c => c.args.contextOnly === true), 'use the context-only snapshot after invalidation');
  } finally { await connector.close(); }
});

h.test('SP-05 & PF-05: cached foreground skips serial foregroundWindow RPC in open_app and live helper supports setForegroundWatch + windowFrame capability', async () => {
  const { connector, calls } = await makeFakeConnector();
  const sid = 'sess-d3-fg';
  connector.attachSession(sid);
  connector.setCachedForegroundContext({
    appName: 'Notes',
    bundleId: 'com.apple.Notes',
    windowTitle: 'Scratchpad',
  });
  await connector.call('open_app', { app: 'TextEdit', observe_after: false }, {
    sessionId: sid,
    turnId: 'turn-fg-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  });
  const fgCalls = calls.filter(c => c.method === 'foregroundWindow');
  assertEqual(fgCalls.length, 0, 'SP-05: fresh cached foreground must eliminate serial foregroundWindow RPC in open_app');
  await connector.close();

  // Verify event line parser
  const parsed = parseForegroundChangedLine(JSON.stringify({
    event: 'foregroundChanged',
    pid: 1234,
    appName: 'Finder',
    bundleId: 'com.apple.finder',
    windowTitle: 'Desktop',
    windowId: 77,
    atMs: 1700000000000,
  }));
  assert(parsed !== null && parsed.appName === 'Finder' && parsed.windowId === 77, 'parseForegroundChangedLine must parse valid events');

  if (process.platform === 'darwin' && existsSync(HELPER_PATH)) {
    const native = new NativeComputerUse({
      command: { executable: HELPER_PATH, args: [] },
      autoUnlockEnabled: () => false,
    });
    try {
      await native.initialize();
      const startRes = await native.request({
        resourceId: 'd3-fg-watch',
        operationId: 'fg-start',
        generation: 1,
        sequence: 1,
        method: 'setForegroundWatch',
        args: { enabled: true },
      }, AbortSignal.timeout(4000)) as { enabled?: boolean; watching?: boolean; current?: ForegroundChangedEvent };
      assertEqual(startRes.watching, true, 'real macOS Helper setForegroundWatch(true) must report watching=true');
      if (startRes.current) assert(startRes.current.pid > 0, 'a foreground snapshot must identify its application');

      const stopRes = await native.request({
        resourceId: 'd3-fg-watch',
        operationId: 'fg-stop',
        generation: 1,
        sequence: 2,
        method: 'setForegroundWatch',
        args: { enabled: false },
      }, AbortSignal.timeout(4000)) as { enabled?: boolean; watching?: boolean };
      assertEqual(stopRes.watching, false, 'real macOS Helper setForegroundWatch(false) must stop cleanly');
    } finally {
      await native.close(3000);
    }
  }
});

if (process.platform === 'darwin' && existsSync(HELPER_PATH)) {
  h.test('native speed controls persist the selected model setting and refresh the island', async () => {
    let refresh = () => {};
    const runtime = await createComputerUseRuntime(new ChannelRegistry(), {
      configRoot: mkdtempSync(join(tmpdir(), 'companion-speed-')),
      command: { executable: HELPER_PATH },
      onControlStateChange: () => refresh(),
      currentTurn: () => undefined, enabledChanged: async () => {}, pip: () => undefined,
      createRecorderWindow: () => { throw new Error('unused'); },
      registerRecorderOwner: () => {}, unregisterRecorderOwner: () => {},
      recordingEnded: async () => {}, log: () => {},
    });
    try {
      for (const companionModelSpeed of ['balanced', 'deliberate', 'fast'] as const) {
        const action = parseOverlayActionLine(JSON.stringify({ event: 'overlayAction', surface: 'companionIsland', action: 'setSpeed', companionModelSpeed }));
        if (!action) throw new Error('native speed action was dropped');
        const updated = new Promise<void>(resolve => { refresh = resolve; });
        runtime.nativeOverlay.dispatchAction(action);
        await updated;
        assertEqual(runtime.policy.get().companionModelSpeed, companionModelSpeed, 'next session uses the selected speed');
      }
    } finally { await runtime.shutdown(); }
  });

  h.test('Secure input withholds both initial and requested foreground context in the live runtime', async () => {
    const runtime = await createComputerUseRuntime(new ChannelRegistry(), {
      configRoot: mkdtempSync(join(tmpdir(), 'companion-private-')),
      command: { executable: HELPER_PATH, env: { ...process.env, KLAUS_TEST_SIMULATE_SECURE_INPUT: '1' } },
      currentTurn: () => undefined, enabledChanged: async () => {}, pip: () => undefined,
      createRecorderWindow: () => { throw new Error('unused'); },
      registerRecorderOwner: () => {}, unregisterRecorderOwner: () => {},
      recordingEnded: async () => {}, log: () => {},
    });
    const received: unknown[] = [];
    const unsubscribe = runtime.onForegroundChanged(fg => { received.push(fg); });
    try {
      const starting = runtime.setForegroundWatch(true);
      const stopped = runtime.setForegroundWatch(false);
      await Promise.all([starting, stopped]);
      assertEqual(received.length, 0, 'a pending start cannot publish after stop');
      assert((await runtime.setForegroundWatch(true)).watching, 'foreground watch must be active');
      assert(received.length > 0 && received.every(fg => fg === undefined), 'only invalidate previously published foreground hints');
      assertEqual(await runtime.captureForegroundContext(), undefined, 'requesting context separately must not expose a protected window');
    } finally {
      unsubscribe();
      await runtime.setForegroundWatch(false);
      await runtime.shutdown();
    }
  });

  h.test('A cold launch delivers title and focused-window changes without re-enabling the foreground watch', async () => {
    const bundleId = `test.local.companion.lab-${randomUUID().toLowerCase()}`;
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'companion-foreground-')));
    const app = join(dir, 'WindowLab.app');
    const contents = join(app, 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    writeFileSync(join(contents, 'Info.plist'), `<plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>${bundleId}</string>
      <key>CFBundleExecutable</key><string>WindowLab</string>
      <key>CFBundleName</key><string>WindowLab</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>NSQuitAlwaysKeepsWindows</key><false/>
    </dict></plist>`);
    execFileSync('xcrun', ['clang', '-fobjc-arc', '-Wall', '-Wextra', '-Werror', '-framework', 'AppKit',
      join(__dirname, '../../tests/fixtures/companion-foreground.m'), '-o', join(contents, 'MacOS/WindowLab')]);
    const changes: ForegroundChangedEvent[] = [];
    const native = new NativeComputerUse({
      command: { executable: HELPER_PATH },
      autoUnlockEnabled: () => false,
      onForegroundChanged: event => { if (event.bundleId === bundleId) changes.push(event); },
    });
    let sequence = 0;
    const request = (method: NativeRequest['method'], args: Record<string, unknown>) => native.request({
      method, args, generation: 1, sequence: ++sequence, operationId: randomUUID(), resourceId: 'window-lab',
    }, AbortSignal.timeout(8000));
    try {
      await native.initialize();
      await request('setForegroundWatch', { enabled: true });
      const identity = await request('resolve', { input: app }) as { path: string; bundleId: string; pid?: number };
      assert(identity.path === app && identity.bundleId === bundleId && !identity.pid, 'only launch the fresh test app');
      let rejected = false;
      try {
        await request('activate', { app: { ...identity, bundleId: bundleId + '.other' }, inputAction: false });
      } catch (error) {
        rejected = String(error).includes('Application changed after approval');
      }
      assert(rejected, 'a resolved path cannot be activated under a different bundle identity');
      const opened = await request('activate', { app: identity, inputAction: false }) as { pid: number };
      assert(opened.pid > 0, 'fixture launched');
      const deadline = Date.now() + 4000;
      let exited = false;
      while (Date.now() < deadline) {
        try { process.kill(opened.pid, 0); } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ESRCH') { exited = true; break; }
          throw err;
        }
        await sleep(40);
      }
      assert(exited, 'the test app must terminate itself');
      const renamed = changes.find(e => e.pid === opened.pid && e.windowTitle === 'Renamed test window');
      const switched = changes.find(e => e.pid === opened.pid && e.windowTitle === 'Second test window');
      assert(renamed?.windowId, 'cold launch lost the title notification');
      assert(switched?.windowId && switched.windowId !== renamed.windowId, 'cold launch lost the focused-window notification');
    } finally {
      await request('setForegroundWatch', { enabled: false }).catch(() => {});
      await native.close(3000);
    }
  });
}

h.test('First frame and delta authorization reject user and managed blocks after a safe observation', async () => {
  let blockedApps: string[] = [];
  const { connector, policy, getSaveCount } = await makeFakeConnector({
    managedPolicy: () => ({ status: 'active', policy: { computerUseEnabled: true, computerHistoryEnabled: true, blockedApps } }),
  });
  const id = 'preframe-policy';
  const frame = { foregroundPid: 4242, windowId: 901 };
  connector.attachSession(id);
  try {
    assert((await connector.captureForegroundContext(frame))?.windowTitle === 'Notes.txt', 'safe delta frame');
    assertEqual(await connector.captureForegroundContext({ ...frame, foregroundPid: 4243 }), undefined, 'stale application');
    assertEqual(await connector.captureForegroundContext({ ...frame, windowId: 902 }), undefined, 'different target');
    for (const source of ['user', 'managed']) {
      if (source === 'user') await policy.setAppPolicy({ blocked_apps: ['bundle:com.apple.TextEdit'] });
      else blockedApps = ['name:TextEdit'];
      assertEqual(await connector.captureFastCompanionFirstFrame(id), undefined, source + ' must suppress both metadata and pixels');
      assertEqual(await connector.captureForegroundContext(frame), undefined, source + ' must invalidate cached delta authorization');
      await policy.setAppPolicy({ blocked_apps: [] });
    }
    assertEqual(getSaveCount(), 0, 'no rejected frame saved');
  } finally { await connector.close(); }
});

h.test('PF-06: zero-sync-disk-write inlineBase64 preframe passes buildMessageInput while preserving BAD_REQUEST guards', async () => {
  const { connector, getSaveCount } = await makeFakeConnector();
  const sid = 'sess-d3-pf06';
  connector.attachSession(sid);

  const preFrame = await connector.captureFastCompanionFirstFrame(sid);
  assert(Boolean(preFrame), 'captureFastCompanionFirstFrame must return preframe');
  assertEqual(preFrame!.path, '', 'PF-06: preframe path must be empty (no sync disk write)');
  assertEqual(preFrame!.zeroSyncDiskWrite, true, 'PF-06: preframe must flag zeroSyncDiskWrite=true');
  assertEqual(getSaveCount(), 0, 'PF-06: saveScreenshot must NOT be invoked on companion first-frame hot path');

  const input = await buildMessageInput('Describe screen', [{
    type: 'image',
    inlineBase64: preFrame!.base64,
    mimeType: preFrame!.mimeType,
    name: 'screen-frame.jpg',
  }]);
  assert(Array.isArray(input), 'buildMessageInput must return content blocks array for inlineBase64');
  const imgBlock = (input as Array<Record<string, unknown>>).find(b => b.type === 'image');
  assert(
    Boolean(imgBlock && imgBlock.base64 === preFrame!.base64 && imgBlock.mimeType === 'image/jpeg'),
    'inlineBase64 must encode directly to an in-memory image block matching preFrame.base64',
  );

  // Guard 1: missing path without inlineBase64 still fails with BAD_REQUEST
  let missingPathErr: unknown;
  try {
    await buildMessageInput('hi', [{ path: '', mimeType: 'image/jpeg', name: 'x.jpg' }]);
  } catch (err) {
    missingPathErr = err;
  }
  assert(Boolean(missingPathErr), 'empty path without inlineBase64 must still reject with BAD_REQUEST');

  // Guard 2: unsupported MIME type on inlineBase64 must reject
  let badMimeErr: unknown;
  try {
    await buildMessageInput('hi', [{ type: 'image', inlineBase64: preFrame!.base64, mimeType: 'image/svg+xml', name: 'x.svg' }]);
  } catch (err) {
    badMimeErr = err;
  }
  assert(Boolean(badMimeErr), 'non-raster inlineBase64 mimeType must be rejected');

  await connector.close();
});

h.test('SP-07: CompanionTurnLatencyTracker writes 6-stage JSONL metrics with all derived deltas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-d3-latency-'));
  let fakeClock = 10_000;
  const tracker = new CompanionTurnLatencyTracker(dir, { now: () => fakeClock });

  tracker.beginTurn({ sessionId: 'sess-lat', turnId: 'turn-lat-1', source: 'voice', speechEndAtMs: 10_000 });
  fakeClock = 10_180;
  tracker.markDelegation('sess-lat', fakeClock);
  fakeClock = 10_230;
  tracker.markFirstFrame('sess-lat', { atMs: fakeClock, usedDeltaStream: true, zeroSyncDiskWrite: true });
  fakeClock = 10_720;
  const firstDone = tracker.actionStarted('sess-lat', true)!;
  firstDone();
  const secondDone = tracker.actionStarted('sess-lat', true)!;
  fakeClock = 11_150;
  const executor = new StreamingDslExecutor({ executeAction: async () => {} });
  const pending = tracker.modelCompleted('sess-lat', executor.waitForResponse('turn-lat-1'));
  fakeClock = 11_210;
  tracker.markTtsFirstAudio('sess-lat', fakeClock);
  fakeClock = 11_350;
  secondDone();
  await pending;
  const record = tracker.recent()[0];
  await tracker.flush();

  assert(Boolean(record), 'finishTurn must return completed record');
  assertEqual(record!.speechToDelegationMs, 180, 'speechToDelegationMs must equal 180');
  assertEqual(record!.delegationToFirstFrameMs, 50, 'delegationToFirstFrameMs must equal 50');
  assertEqual(record!.speechToFirstActionMs, 720, 'speechToFirstActionMs must equal 720');
  assertEqual(record!.firstActionToDoneMs, 630, 'firstActionToDoneMs must equal 630');
  assertEqual(record!.speechToTtsMs, 1210, 'speechToTtsMs must equal 1210');
  assertEqual(record!.totalTurnMs, 1350, 'totalTurnMs must equal 1350');
  assertEqual(record!.usedDeltaStream, true, 'usedDeltaStream persisted');
  assertEqual(record!.zeroSyncDiskWrite, true, 'zeroSyncDiskWrite persisted');
  assertEqual(record!.dslDispatchedBeforeCompletionCount, 2, 'dslDispatchedBeforeCompletionCount persisted');
  assertEqual(record!.preemptionLeadMs, 430, 'preemptionLeadMs persisted');

  const logFile = tracker.filePath();
  assert(existsSync(logFile), 'companion-turn-latency.jsonl must be written');
  const lines = readFileSync(logFile, 'utf8').trim().split('\n');
  assertEqual(lines.length, 1, 'exactly one JSONL line written');
  const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
  assertEqual(parsed.turnId, 'turn-lat-1', 'JSONL line must preserve turnId');
  assertEqual(parsed.preemptionLeadMs, 430, 'JSONL line must preserve preemptionLeadMs');
});

h.test('Late transcripts, denied actions, silent audio and replaced turns retain their own milestones', async () => {
  let time = 100;
  const tracker = new CompanionTurnLatencyTracker(mkdtempSync(join(tmpdir(), 'd3-order-')), { now: () => time });
  const sid = 'session';
  tracker.voiceEvent(sid, 'delegation', 'utterance', 'task');
  time = 200;
  tracker.voiceEvent(sid, 'transcript', 'utterance');
  tracker.markDownlink(sid, Buffer.alloc(128).toString('base64'));
  await tracker.modelCompleted(sid);
  assertEqual(tracker.recent().length, 0, 'text and silence cannot be counted as audio');
  time = 350;
  tracker.markDownlink(sid, Buffer.from([0, 3]).toString('base64'));
  const voice = tracker.recent()[0]!;
  assertEqual(voice.delegationAtMs, 100, 'late transcript preserved original delegation');
  assertEqual(voice.ttsFirstAudioAtMs, 350, 'first non-silent PCM chunk');
  assertEqual(voice.actionDoneAtMs, null, 'no fabricated action');
  tracker.beginTurn({ sessionId: sid, turnId: 'deny', source: 'typed' });
  const executor = new StreamingDslExecutor({ executeAction: async () => { throw Error('unexpected action'); }, confirmAction: async () => false });
  executor.pushTextDelta('deny', 'key cmd+q\n');
  executor.markResponseCompleted('deny');
  await tracker.modelCompleted(sid, executor.waitForResponse('deny'));
  const denied = tracker.recent()[1]!;
  assertEqual(denied.firstActionAtMs, null, 'a denied action is not dispatched');
  assertEqual(denied.dslDispatchedBeforeCompletionCount, 0, 'no dispatch from parsed input');
  assertEqual(denied.outcome, 'error', 'denial is not success');
  tracker.beginTurn({ sessionId: sid, turnId: 'old', source: 'typed' });
  const previous = tracker.modelCompleted(sid, executor.waitForResponse('old'));
  tracker.beginTurn({ sessionId: sid, turnId: 'new', source: 'typed' });
  await previous;
  tracker.markTtsFirstAudio(sid);
  const fresh = tracker.finishTurn(sid)!;
  assertEqual(fresh.turnId, 'new', 'old drain cannot finish a new turn');
  assertEqual(fresh.ttsFirstAudioAtMs, null, 'typed turn does not impersonate speech');
  await tracker.flush();
});

h.test('Frameless PCM precedes the final transcript; absent audio and missing end markers stay unknown', async () => {
  let time = 100;
  const tracker = new CompanionTurnLatencyTracker(mkdtempSync(join(tmpdir(), 'd3-pcm-')), { now: () => time });
  const sid = 'call';
  const tone = Buffer.from([0, 4]).toString('base64');
  tracker.markUplink(sid, tone);
  time = 480;
  tracker.voiceEvent(sid, 'partial', undefined, undefined, 'input-1');
  tracker.markFirstFrame(sid);
  time = 860;
  tracker.markDownlink(sid, tone);
  time = 950;
  tracker.voiceEvent(sid, 'transcript', 'bidi-1', undefined, 'input-1');
  tracker.voiceCompleted(sid);
  const record = tracker.recent()[0]!;
  assertEqual(record.speechEndSource, 'uplink_estimate', 'label the measured uplink estimate');
  assertEqual(record.speechToTtsMs, 760, 'measure from uplink, not the later transcript');
  assertEqual(record.firstFrameAtMs, 480, 'late final transcript retains the first frame');
  tracker.voiceEvent(sid, 'partial', undefined, undefined, 'input-2');
  tracker.voiceEvent(sid, 'transcript', 'bidi-2', undefined, 'input-2');
  tracker.voiceCompleted(sid);
  assertEqual(tracker.recent().length, 1, 'transcript completion is not audio playout');
  time = 1000;
  tracker.markDownlink(sid, tone);
  assertEqual(tracker.recent()[1]!.speechToTtsMs, null, 'never invent a speech-end timestamp');
  tracker.voiceEvent(sid, 'partial', undefined, undefined, 'input-3');
  time = 1400;
  tracker.voiceEvent(sid, 'speechEnd');
  time = 1800;
  tracker.markDownlink(sid, tone);
  tracker.voiceCompleted(sid);
  assertEqual(tracker.recent().length, 3, 'partial and speech stop share one turn');
  assertEqual(tracker.recent()[2]!.speechToTtsMs, 400, 'explicit speech stop wins');
  await tracker.flush();
});

h.test('Round-3 tail note: quick-input hide calls pass explicit quick-input target so active native capsule stays open', async () => {
  const quickInputSource = readFileSync(join(__dirname, '../../main/app/quick-input.ts'), 'utf8');
  const runtimeSource = readFileSync(join(__dirname, '../../main/app/runtime.ts'), 'utf8');
  assert(
    quickInputSource.includes("await this.hide(owner.id, owner.activationId, 'quick-input')"),
    'quick-input submit paths must target quick-input surface explicitly',
  );
  assert(
    !quickInputSource.includes('await this.hide();'),
    'quick-input submit paths must not invoke bare no-arg hide()',
  );
  assert(!runtimeSource.includes('quickInput.hide()'), 'native close and double Escape must name their surface');
  assert(
    runtimeSource.includes("quickInput.hide(undefined, undefined, 'quick-input')"),
    'klaus-control hide must target quick-input surface explicitly',
  );

  // Runtime behavioral proof: native panel visible + hide(undefined, undefined, 'quick-input') does NOT close native panel
  const nativeSyncCalls: Array<Record<string, unknown>> = [];
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  const qi = new QuickInputRuntime({
    platform: 'darwin',
    createWindow: () => { throw new Error('unexpected Electron window'); },
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => area,
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    deliverState: async () => {},
    companionState: () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled: true }),
    submitToMain: async () => {},
    nativePanel: {
      available: true,
      sync: async args => { nativeSyncCalls.push(args as Record<string, unknown>); },
      dodgePoint: () => {},
    },
    log: () => {},
  });
  await qi.show({ surface: 'companion' });
  assertEqual(qi.isVisible(), true, 'native companion island must be visible');
  await qi.hide(undefined, undefined, 'quick-input');
  assertEqual(qi.isVisible(), true, "hide(..., 'quick-input') must NOT close the active native companion island");
  assert(
    !nativeSyncCalls.some(c => c.visible === false),
    "hide(..., 'quick-input') must NOT emit visible=false to nativePanel",
  );
  await qi.hide(undefined, undefined, 'companion');
  assertEqual(qi.isVisible(), false, "hide(..., 'companion') must close the native companion island");
  assert(
    nativeSyncCalls.some(c => c.visible === false),
    "hide(..., 'companion') must emit visible=false to nativePanel",
  );
  await qi.shutdown();
});

h.test('Screen commands display incremental text and only act on unique complete updates', async () => {
  const labels: string[] = [];
  const actions: string[] = [];
  const receipts: string[] = [];
  const commands = new ScreenCommands({
    label: (text, final) => labels.push(text + (final ? '!' : '')),
    execute: async action => {
      actions.push([action.kind, action.payload.x, action.payload.y].join('/'));
      return true;
    },
    send: row => {
      const [result] = row.results as Array<{ command_id: string; status: string }>;
      assert(result !== undefined, 'Receipt must have a result');
      receipts.push(result.command_id + '/' + result.status);
    },
    hangup: () => commands.close(),
  });
  const updates = [
    { command_id: 'a', op: 'begin', command_type: 'computer.label', preview: { text: '4' } },
    { command_id: 'a', op: 'delta', append: '4' },
    { command_id: 'a', op: 'ready' },
    { command_id: 'b', op: 'ready', command: { type: 'computer.move', x: { absolute: 510 }, y: { absolute: 315 } } },
    { command_id: 'c', op: 'ready', command: { type: 'computer.click', button: 'left' } },
  ];
  for (const batch_seq of [1, 1, 2]) commands.handle({ type: 'computer.commands', batch_seq, updates });
  await sleep(0);
  assertEqual(labels.join(','), '4,44,44!', 'Incremental labels and final text');
  assertEqual(actions.join(','), 'move/510/315,click/510/315', 'Only two unique actions may execute');
  assertEqual(receipts.join(','), 'a/succeeded,b/succeeded,c/succeeded', 'One receipt per completed command');
  commands.beginInput();
  commands.handle({ type: 'computer.commands', batch_seq: 3, updates: [{ ...updates[4], command_id: 'd' }] });
  await sleep(0);
  assertEqual(receipts.at(-1), 'd/skipped', 'No implicit click across turns');
  assertEqual(actions.length, 2, 'Missing target cannot execute');
  commands.close();
});

h.test('Only approved reviews return a continuation to the screen service', async () => {
  for (const approved of [true, false]) {
    const results: Array<Record<string, unknown>> = [];
    const commands = new ScreenCommands({
      label: () => {}, hangup: () => {},
      execute: async action => {
        if (action.kind === 'confirm') return approved;
        return action.kind === 'click' && action.payload.x === 12 && action.payload.y === 34;
      },
      send: row => results.push(...row.results as Array<Record<string, unknown>>),
    });
    commands.handle({ type: 'computer.commands', batch_seq: 1, updates: [
      { command_id: 'review', op: 'ready', command: { type: 'computer.confirm', action: 'Proceed?', at: [12, 34] } },
      { command_id: 'next', op: 'ready', command: { type: 'computer.click', button: 'left' } },
    ] });
    await sleep(0);
    assertEqual(results.length, 2, 'Both commands receive a result');
    assertEqual(JSON.stringify(results[0]), JSON.stringify(approved
      ? { command_id: 'review', status: 'succeeded', output: { review: 'continued' } }
      : { command_id: 'review', status: 'skipped', code: 'cancelled' }), 'Review receipt');
    assertEqual(results[1]?.status, approved ? 'succeeded' : 'skipped', 'Review gates subsequent actions');
    assertEqual(results[1]?.output, undefined, 'Ordinary actions never return a review decision');
    commands.close();
  }
});

h.test('Cancelled or denied screen review cannot release the next input', async () => {
  for (const cancel of [false, true]) {
    const actions: string[] = [];
    const commands = new ScreenCommands({
      label: () => {}, send: () => {}, hangup: () => commands.close(),
      execute: async (action, signal) => {
        actions.push(action.kind);
        assert(action.requiresConfirmation, 'Review must pass through confirmation');
        if (cancel) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return cancel;
      },
    });
    commands.handle({ type: 'computer.commands', batch_seq: 1, updates: [
      { command_id: 'a', op: 'ready', command: { type: 'computer.confirm', action: 'Continue?', ms: 10000, at: [12, 20] } },
      { command_id: 'b', op: 'ready', command: { type: 'computer.text', text: 'no' } },
    ] });
    await sleep(0);
    if (cancel) commands.handle({ type: 'computer.commands', batch_seq: 2, updates: [{ command_id: 'a', op: 'cancelled' }] });
    await sleep(0);
    assertEqual(actions.join(','), 'confirm', 'Refusal must block the next command');
    commands.close();
  }
});

h.test('Withdrawing a draft review blocks subsequent actions before the card opens', async () => {
  for (const cancellation of [
    { command_id: 'review', op: 'cancelled' },
    { command_id: 'stop', op: 'ready', command: { type: 'computer.cancel_confirmation' } },
  ]) {
    const actions: string[] = [];
    const commands = new ScreenCommands({
      label: () => {}, send: () => {}, hangup: () => commands.close(),
      execute: async action => { actions.push(action.kind); return true; },
    });
    commands.handle({ type: 'computer.commands', batch_seq: 1, updates: [
      { command_id: 'review', op: 'begin', command_type: 'computer.confirm' },
      cancellation,
      { command_id: 'next', op: 'ready', command: { type: 'computer.click', at: [42, 35] } },
    ] });
    await sleep(0);
    assertEqual(actions.length, 0, 'Withdrawing the prompt cannot authorize a follow-up click');
    commands.close();
  }
});

h.test('Screen reservation recovers once and typed input waits for video without starting audio', async () => {
  const offers: boolean[] = [];
  const order: string[] = [];
  const replies: string[] = [];
  const sentInputs: Record<string, unknown>[] = [];
  let sent = 0;
  let packets = 0;
  let frames = 0;
  let captures = 0;
  let inputs = 0;
  let microphone = 0;
  let deliver: (value: Record<string, unknown>) => void = () => {};
  const rtc = new ScreenRtc({
    openChannel(receive, fail) {
      deliver = receive;
      return { close() {}, send(message) {
        switch (message.action) {
          case 'prepare': receive({ type: 'offer', sdp: 'fixture' }); break;
          case 'answer':
            if (offers.length === 1) { fail(new Error('Expired reservation')); break; }
            receive({ type: 'connected' });
            receive({ type: 'peer', payload: { type: 'session.created' } });
            break;
          case 'statistics': receive({ type: 'statistics', videoPackets: packets, videoFrames: frames }); break;
          case 'video': order.push('picture'); sent++; receive({ type: 'frame', accepted: true }); break;
          case 'microphone': microphone++; break;
          case 'send': {
            const data = message.payload as Record<string, unknown>;
            if (data.type === 'input.text.append') {
              inputs++;
              order.push('question');
              sentInputs.push(data);
              if (inputs === 1) deliver({ type: 'peer', payload: { type: 'input.accepted', client_event_id: data.event_id } });
            }
            receive({ type: 'submitted' });
            break;
          }
        }
      } };
    },
    negotiate: async (_id, _offer, reserve) => { offers.push(reserve); return 'answer'; },
    review: () => new VoiceReview('', 'zh-CN', () => false, () => {}, () => {}),
    subscribe: (_id, send) => { captures++; void send('fixture'); return () => { captures--; }; },
    microphone: async () => { microphone++; return false; },
    current: () => true, telemetry: () => {}, label: text => replies.push(text), trace: () => {}, execute: async () => false,
  });
  try {
    rtc.reserve('s');
    await rtc.command('s', { action: 'prewarm' });
    assertEqual(offers.join(','), 'true,false', 'Exactly one ordinary retry');
    assertEqual(captures, 0, 'Passive activation does not share the screen');
    const entry = rtc.command('s', { action: 'prewarm', primeFrame: true });
    await sleep(60);
    assertEqual(sent, 1, 'Explicit entry starts a protected frame');
    assertEqual(inputs, 0, 'Entry shares no typed input');
    packets++;
    await sleep(60);
    assertEqual(captures, 1, 'RTP padding cannot finish the entry capture');
    frames++;
    await entry;
    assertEqual(captures, 0, 'First frame releases capture immediately');
    assertEqual(microphone, 0, 'Screen entry never starts the microphone');
    const submission = rtc.submit('s', 'question', new AbortController().signal);
    await sleep(60);
    assertEqual(sent, 2, 'A new input requires a current frame after idle');
    assertEqual(inputs, 0, 'No input before outbound video');
    packets++;
    await sleep(60);
    assertEqual(inputs, 0, 'Padding after an earlier frame cannot release another question');
    frames++;
    await submission;
    assertEqual(inputs, 1, 'Send input only once');
    assertEqual(microphone, 0, 'No microphone for typed input');
    deliver({ type: 'peer', payload: { type: 'computer.commands', batch_seq: 1, updates: [
      { command_id: 'label', op: 'ready', command: { type: 'computer.label', text: 'answer' } },
    ] } });
    assertEqual(captures, 0, 'Final label releases the screen');
    order.length = 0;
    const repeat = rtc.submit('s', 'question', new AbortController().signal);
    await sleep(60);
    assertEqual(order.join(','), 'question,picture', 'Queue the follow-up before showing another picture to the old context');
    const [first, second] = sentInputs;
    assert(first && second && first.submission_id !== second.submission_id, 'Identical text still makes distinct inputs');
    const accept = (id: unknown) => deliver({ type: 'peer', payload: { type: 'input.accepted', client_event_id: id } });
    const label = (seq: number, text: string) => deliver({ type: 'peer', payload: {
      type: 'computer.commands', batch_seq: seq, updates: [{ op: 'ready', command_id: String(seq),
        input_video_capture_ntp_ms: Date.now() + 2_208_988_800_000, command: { type: 'computer.label', text } }],
    } });
    accept(first.event_id);
    label(2, 'old receipt');
    accept(second.event_id);
    label(3, 'before fresh video');
    packets++;
    frames++;
    await repeat;
    label(4, 'second answer');
    label(5, 'second answer');
    assertEqual(replies.join(','), 'answer,second answer', 'No stale, premature or duplicate output');
    assertEqual(captures, 0, 'Follow-up releases its own capture');
    assertEqual(inputs, 2, 'No resubmission on a valid answer');
  } finally { rtc.stop(); }
});

h.test('A superseded picture and an unfinished draft cannot complete a later screen input', async () => {
  const labels: string[] = [];
  const results: Record<string, unknown>[] = [];
  const actions: string[] = [];
  const commands = new ScreenCommands({
    label: text => labels.push(text), hangup: () => {},
    execute: async action => { actions.push(action.kind); return true; },
    send: row => results.push(...row.results as Record<string, unknown>[]),
  });
  const label = { type: 'computer.label', text: 'previous' };
  commands.handle({ type: 'computer.commands', batch_seq: 1, updates: [
    { command_id: 'draft', op: 'begin', command_type: 'computer.label' },
  ] });
  const boundary = {
    submissionId: 'second', eventId: 'event', afterNtpMs: 2000, accepted: true,
    requirePicture: true, pictureReady: true, labelsOnly: false, onProgress() {},
  };
  commands.beginInput(boundary);
  const updates = [
    { command_id: 'draft', op: 'ready', command: label },
    { command_id: 'old', op: 'ready', input_video_capture_ntp_ms: 1999, command: label },
    { command_id: 'first', op: 'ready', submission_id: 'first', command: label },
    { command_id: 'move', op: 'ready', input_video_capture_ntp_ms: 1998, command: { type: 'computer.move', at: [8, 9] } },
    { command_id: 'unattributed', op: 'ready', command: label },
    { command_id: 'fresh', op: 'ready', input_video_capture_ntp_ms: 2001, command: { ...label, text: 'current' } },
  ];
  for (const batch_seq of [2, 2, 3]) commands.handle({ type: 'computer.commands', batch_seq, updates });
  await sleep(0);
  assertEqual(labels.join(','), 'current', 'Only the answer for the new input can render');
  assertEqual(actions.length, 0, 'No input for retired pictures');
  assertEqual(results.length, 6, 'Even stale commands get one terminal receipt');
  assert(results.slice(0, 5).every(r => r.status === 'skipped' && r.code === 'stale_context'), 'Report stale context');
  commands.close();
});

h.test('Voice entry recovers from denied access and refreshes a still display only during speech', async () => {
  let grant = false, denied = 0, frames = 0, active = 0, meter = 0;
  let refreshes = 0;
  let deliver: (row: Record<string, unknown>) => void = () => {};
  const mic: boolean[] = [];
  const rtc = new ScreenRtc({
    openChannel(receive) {
      deliver = receive;
      return { close() {}, send(message) {
        switch (message.action) {
          case 'prepare': receive({ type: 'offer', sdp: 'test' }); break;
          case 'answer':
            receive({ type: 'connected' });
            receive({ type: 'peer', payload: { type: 'session.created' } });
            break;
          case 'statistics': receive({ type: 'statistics', videoFrames: frames, videoPackets: frames }); break;
          case 'video': frames++; receive({ type: 'frame', accepted: true }); break;
          case 'microphone':
            mic.push(message.enabled === true);
            receive({ type: 'microphone', enabled: message.enabled });
            break;
        }
      } };
    },
    negotiate: async () => 'answer', current: () => true,
    review: () => new VoiceReview('', 'zh-CN', () => false, () => {}, () => {}),
    subscribe: (_id, send) => { active++; void send('new'); return () => { active--; }; },
    refreshVideo: async () => { refreshes++; },
    microphone: async () => grant, microphoneUnavailable: () => { denied++; },
    telemetry: entry => { meter = Math.max(meter, entry.audioLevel ?? 0); },
    trace: () => {}, label: () => {}, execute: async () => false,
  });
  const audio = (value: number) => deliver({ type: 'audio', direction: 'uplink', audio: Buffer.alloc(4800, value).toString('base64') });
  try {
    await rtc.command('s', { action: 'start' });
    assertEqual(denied, 1, 'Access failure gives actionable feedback');
    assert(rtc.busy && !frames && !mic.length, 'The text channel stays usable without opening media');
    grant = true;
    await rtc.command('s', { action: 'toggleMute' });
    assertEqual(mic.join(','), 'true', 'One click retries microphone access');
    assertEqual(frames, 1, 'Start with an authorized picture');
    await sleep(800);
    audio(0);
    assertEqual(frames, 1, 'No idle refresh');
    assertEqual(refreshes, 0, 'Silence never requests extra pictures');
    await sleep(120);
    audio(8);
    audio(8);
    assert(meter > 0, 'Microphone energy reaches the docked input');
    assertEqual(refreshes, 1, 'Speech requests one fresh sample in the existing stream');
    assertEqual(frames, 1, 'A pending sample does not restart capture');
    await sleep(800);
    audio(8);
    assertEqual(frames, 2, 'A missing sample falls back to fresh authorized capture');
    assertEqual(active, 1, 'A refresh replaces the previous subscription');
    await rtc.command('s', { action: 'toggleMute' });
    assertEqual(mic.join(','), 'true,false', 'Mute detaches the input');
    assertEqual(active, 0, 'Mute releases the screen even during the speech tail');
    audio(8);
    assertEqual(frames, 2, 'Late audio cannot restart capture');
    rtc.stop();
    await rtc.command('s', { action: 'setMuted', muted: true });
    assert(!rtc.busy && !active && mic.length === 2, 'A stale mute menu item cannot reconnect a closed call');
  } finally { rtc.stop(); }
});

h.test('A silent acknowledged input can recover once without replaying a desktop action', async () => {
  const sent: Record<string, unknown>[] = [];
  const replies: string[] = [];
  const channels: Array<(row: Record<string, unknown>) => void> = [];
  let closed = 0, captures = 0, actions = 0, frames = 0;
  const rtc = new ScreenRtc({
    openChannel(receive) {
      const deliver = (payload: Record<string, unknown>) => receive({ type: 'peer', payload });
      channels.push(deliver);
      return { close() { closed++; }, send(message) {
        switch (message.action) {
          case 'prepare': receive({ type: 'offer', sdp: 'test' }); break;
          case 'answer': receive({ type: 'connected' }); deliver({ type: 'session.created' }); break;
          case 'statistics': receive({ type: 'statistics', videoFrames: frames, videoPackets: frames }); break;
          case 'video': frames++; receive({ type: 'frame', accepted: true }); break;
          case 'send': {
            const data = message.payload as Record<string, unknown>;
            sent.push(data);
            receive({ type: 'submitted' });
            if (data.type === 'input.text.append') deliver({ type: 'input.accepted', client_event_id: data.event_id });
            break;
          }
        }
      } };
    },
    negotiate: async () => 'test', review: () => new VoiceReview('', 'zh-CN', () => false, () => {}, () => {}),
    subscribe: (_id, send) => { captures++; void send('test'); return () => { captures--; }; },
    current: () => true, microphone: async () => false, trace: () => {}, telemetry: () => {},
    label: text => replies.push(text), execute: async () => { actions++; return true; },
  });
  try {
    await rtc.submit('s', 'request', new AbortController().signal, 'typed');
    const deadline = Date.now() + 9000;
    while (sent.length < 2 && Date.now() < deadline) await sleep(50);
    assertEqual(closed, 1, 'Old peer retired before the new input');
    assertEqual(sent.length, 2, 'One recovery only');
    assert(sent[0] && sent[1] && channels[0] && channels[1], 'Expected an input on each peer');
    assertEqual(sent[1].submission_id, 'typed', 'Stable submission across negotiation');
    assert(sent[0].event_id !== sent[1].event_id, 'Fresh event ID for the new peer');
    const batch = (text: string) => ({ type: 'computer.commands', batch_seq: 1, updates: [
      { op: 'ready', command_id: 'click', command: { type: 'computer.click', at: [2, 5] } },
      { op: 'ready', command_id: 'label', command: { type: 'computer.label', text } },
    ] });
    channels[0](batch('retired'));
    channels[1](batch('recovered'));
    await sleep(0);
    assertEqual(actions, 0, 'No desktop action replay after replacement');
    assertEqual(replies.join(','), 'recovered', 'Late packets cannot replace current labels');
    assertEqual(captures, 0, 'Both subscriptions released');
  } finally { rtc.stop(); }
});

void h.finish(join(__dirname, 'companion-batch-d3-results.json'), 'companion-batch-d3').then(code => {
  process.exitCode = code;
});
