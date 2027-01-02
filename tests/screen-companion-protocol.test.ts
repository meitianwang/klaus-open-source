import { CompanionGuideLayers, shouldSuppressCompanionNativeReplyText } from '../main/app/companion-guide-layers';
import { screenPeerEvent, reconnectDelayMs } from '../main/app/screen-peer';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  canonicalHeldModifierName,
  DEFAULT_INK_STROKE_WIDTH_PT,
  DRAWING_LABEL_TEXT_STYLES,
  HELD_MODIFIER_WIRE_NAMES,
  ScreenCommands,
  SYMBOLIC_HOTKEY_NAMES,
  type ScreenCommandTraceEntry,
} from '../main/app/screen-commands';
import { ScreenRtc } from '../main/app/screen-rtc';
import { VoiceReview } from '../main/app/screen-voice-review';
import { NativeComputerUse } from '../main/native/computer-use';
import {
  buildCompanionScreenSessionContext,
  CompanionScreenRollingMemory,
} from '../main/services/session-init';
import {
  IN_PLACE_CONFIRM_DEFAULT_TIMEOUT_MS,
  InPlaceConfirmCoordinator,
} from '../main/services/computer-use/in-place-confirm';
import {
  hasMalformedKeyChord,
  isHighRiskKeyCombo,
  StreamingDslExecutor,
  type CompactDslActionDescriptor,
} from '../main/services/computer-use/streaming-dsl-executor';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);

function req(method: any, args: Record<string, unknown>, seq: number) {
  return {
    resourceId: 'screen-companion-protocol-test',
    operationId: `op-${seq}`,
    generation: 1,
    sequence: seq,
    method,
    args,
  };
}

h.test('Pointer, click pacing, stateful drag, scroll, and screen.* prefix aliases translate accurately', async () => {
  const executed: CompactDslActionDescriptor[] = [];
  const receipts: Array<Record<string, unknown>> = [];
  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      executed.push(action);
      return true;
    },
    send: payload => {
      if (payload.type === 'computer.command.results') {
        receipts.push(...(payload.results as Array<Record<string, unknown>>));
      }
    },
    hangup: () => {},
  });

  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      // Absolute axis objects
      { command_id: 'm1', op: 'ready', command: { type: 'computer.move', x: { absolute: 400 }, y: { absolute: 300 } } },
      // Relative move from current cursor
      { command_id: 'm2', op: 'ready', command: { type: 'screen.move', x: { relative: 20 }, y: { relative: -10 } } },
      // Three rapid clicks at the same coordinate increment clickCount 1 -> 2 -> 3
      { command_id: 'c1', op: 'ready', command: { type: 'computer.click', button: 'left' } },
      { command_id: 'c2', op: 'ready', command: { type: 'computer.click', button: 'left' } },
      { command_id: 'c3', op: 'ready', command: { type: 'computer.click', button: 'left' } },
      // Explicit double_click & right_click aliases
      { command_id: 'c4', op: 'ready', command: { type: 'computer.double_click', at: [500, 220] } },
      { command_id: 'c5', op: 'ready', command: { type: 'computer.right_click' } },
      // Stateful drag (button-only mouse_down) -> move (becomes mouse_move) -> release
      { command_id: 'd1', op: 'ready', command: { type: 'computer.drag', button: 'left' } },
      { command_id: 'd2', op: 'ready', command: { type: 'computer.move', x: { absolute: 620 }, y: { absolute: 340 } } },
      // Clicking while mouse button is held fails without locking subsequent release
      { command_id: 'd_err', op: 'ready', command: { type: 'computer.click', button: 'left' } },
      { command_id: 'd3', op: 'ready', command: { type: 'computer.release' } },
      // One-shot drag and directional scroll
      { command_id: 'd4', op: 'ready', command: { type: 'computer.drag', from: [100, 100], to: [200, 250] } },
      { command_id: 's1', op: 'ready', command: { type: 'computer.scroll', dx: 0, dy: -240 } },
      { command_id: 's2', op: 'ready', command: { type: 'screen.scroll', direction: 'down', amount: 120 } },
    ],
  });
  await sleep(30);

  const byId = new Map(receipts.map(r => [String(r.command_id), r]));
  assertEqual(byId.get('m1')?.status, 'succeeded', 'absolute move succeeded');
  assertEqual(byId.get('m2')?.status, 'succeeded', 'relative move succeeded');
  assertEqual(executed[1]?.payload.x, 420, 'relative x offset applied');
  assertEqual(executed[1]?.payload.y, 290, 'relative y offset applied');

  assertEqual(executed[2]?.payload.clickCount, 1, 'click pacing 1st click');
  assertEqual(executed[3]?.payload.clickCount, 2, 'click pacing 2nd click promotes to double-click');
  assertEqual(executed[4]?.payload.clickCount, 3, 'click pacing 3rd click promotes to triple-click');
  assertEqual(executed[5]?.payload.clickCount, 2, 'explicit double_click count');
  assertEqual(executed[6]?.payload.button, 'right', 'explicit right_click button');

  assertEqual(executed[7]?.kind, 'mouse_down', 'button-only drag emits mouse_down');
  assertEqual(executed[8]?.kind, 'mouse_move', 'move while dragging emits mouse_move');
  assertEqual(byId.get('d_err')?.status, 'failed', 'click during active mouse hold is rejected');
  assertEqual(byId.get('d_err')?.code, 'mouse_button_held', 'mouse_button_held error code');
  assertEqual(byId.get('d3')?.status, 'succeeded', 'release after rejected click still succeeds');
  assertEqual(executed[9]?.kind, 'release_held', 'release clears held state');
  assertEqual(executed[10]?.kind, 'drag', 'one-shot from/to drag emits drag');
  assertEqual(executed[11]?.kind, 'scroll', 'numeric dx/dy scroll');
  assertEqual(executed[12]?.payload.deltaY, -120, 'directional scroll down maps negative deltaY');
  commands.close();
});

h.test('Keyboard hold/press/release, 34 symbolic hotkeys, right-side modifiers, streaming text, and open_app work end to end', async () => {
  assertEqual(SYMBOLIC_HOTKEY_NAMES.size, 34, 'all 34 macOS symbolic hotkeys registered');
  assertEqual(hasMalformedKeyChord('right_shift+a'), false, 'right_shift modifier prefix accepted');
  assertEqual(hasMalformedKeyChord('left_option+space'), false, 'left_option modifier prefix accepted');
  assertEqual(hasMalformedKeyChord('cmd_l_r+q'), true, 'double-suffixed malformed modifier still rejected');
  assertEqual(isHighRiskKeyCombo('right_command+q'), true, 'right_command+q remains classified high-risk');

  const executed: CompactDslActionDescriptor[] = [];
  const resultEnvelopes: Array<Record<string, unknown>> = [];
  const traces: ScreenCommandTraceEntry[] = [];

  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      executed.push(action);
      return true;
    },
    send: payload => {
      if (payload.type === 'computer.command.results') {
        resultEnvelopes.push(payload);
      }
    },
    hangup: () => {},
    trace: entry => traces.push(entry),
  });

  const secretText = 'Weather Forecast Secret Query 12345';
  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      // Hold modifier -> reported in held_modifiers -> press key -> duplicate hold rejected -> release
      { command_id: 'k1', op: 'ready', command: { type: 'computer.hold', key: 'right_shift' } },
      { command_id: 'k_dup', op: 'ready', command: { type: 'computer.hold', key: 'right_shift' } },
      { command_id: 'k2', op: 'ready', command: { type: 'computer.press', key: 'a' } },
      // Hotkey rejected while modifier held
      { command_id: 'hk_blocked', op: 'ready', command: { type: 'computer.hotkey', name: 'spotlight' } },
      { command_id: 'k3', op: 'ready', command: { type: 'computer.release' } },
      // Symbolic hotkeys & regular key chords
      { command_id: 'hk1', op: 'ready', command: { type: 'computer.hotkey', name: 'spotlight' } },
      { command_id: 'hk2', op: 'ready', command: { type: 'computer.hotkey', name: 'space_left' } },
      { command_id: 'hk3', op: 'ready', command: { type: 'computer.hotkey', keys: ['command', 'f'] } },
      // Streaming text via begin + delta + ready
      { command_id: 't1', op: 'begin', command_type: 'computer.text', preview: { text: 'Weather ' } },
      { command_id: 't1', op: 'delta', append: 'Forecast Secret Query 12345' },
      { command_id: 't1', op: 'ready' },
      // App activation variants
      { command_id: 'app1', op: 'ready', command: { type: 'computer.open_app', name: 'Weather' } },
      { command_id: 'app2', op: 'ready', command: { type: 'computer.activate', app: 'Calculator' } },
      // Sleep & monotonic wait
      { command_id: 'w1', op: 'ready', command: { type: 'computer.sleep', ms: 15 } },
      { command_id: 'w2', op: 'ready', command: { type: 'computer.wait', timestamp: process.uptime() + 0.01 } },
    ],
  });
  await sleep(80);

  const envByCmd = new Map(
    resultEnvelopes.map(env => [String((env.results as Array<Record<string, unknown>>)[0]?.command_id), env]),
  );

  assertEqual(
    JSON.stringify(envByCmd.get('k1')?.held_modifiers),
    JSON.stringify(['right_shift']),
    'held_modifiers reports active right_shift modifier',
  );
  assertEqual(
    (envByCmd.get('k_dup')?.results as Array<Record<string, unknown>>)[0]?.code,
    'key_already_held',
    'holding an already-held key fails cleanly',
  );
  assertEqual(
    (envByCmd.get('hk_blocked')?.results as Array<Record<string, unknown>>)[0]?.code,
    'input_held',
    'hotkey rejected while modifier is still held',
  );
  assertEqual(
    JSON.stringify(envByCmd.get('k3')?.held_modifiers),
    JSON.stringify([]),
    'release clears held_modifiers in receipt',
  );

  const hkSpotlight = executed.find(a => a.kind === 'symbolic_hotkey' && a.payload.hotkey === 'spotlight');
  const hkSpaceLeft = executed.find(a => a.kind === 'symbolic_hotkey' && a.payload.hotkey === 'space_left');
  const hkChord = executed.find(a => a.kind === 'key' && a.payload.combo === 'command+f');
  assert(Boolean(hkSpotlight), 'spotlight routes to symbolic_hotkey');
  assert(Boolean(hkSpaceLeft), 'space_left routes to symbolic_hotkey');
  assert(Boolean(hkChord), 'array hotkey routes to key chord');

  const typedAction = executed.find(a => a.kind === 'type');
  assertEqual(typedAction?.payload.text, secretText, 'streaming begin+delta text assembled accurately');

  const openApps = executed.filter(a => a.kind === 'open_app').map(a => a.payload.app);
  assertEqual(openApps.join(','), 'Weather,Calculator', 'open_app and activate both launch target apps');

  // Verify privacy sanitization: trace records byte length only and NEVER contains raw typed text.
  const serializedTraces = JSON.stringify(traces);
  assert(!serializedTraces.includes('Secret Query'), 'trace entries must never leak typed text');
  const textTrace = traces.find(t => t.commandId === 't1');
  assertEqual(textTrace?.textBytes, Buffer.byteLength(secretText, 'utf8'), 'trace logs exact UTF-8 byte count');
  commands.close();
});

h.test('Visual annotations (11 shapes), anchored label, canvas + canvas.list, inspect, tasks, and stop vs hangup semantics', async () => {
  const executed: CompactDslActionDescriptor[] = [];
  const outbound: Array<Record<string, unknown>> = [];
  const labels: string[] = [];
  let inspectCount = 0;
  let hangupCount = 0;

  const commands = new ScreenCommands({
    label: (text, final) => labels.push(`${text}:${final}`),
    execute: async action => {
      executed.push(action);
      return true;
    },
    send: payload => outbound.push(payload),
    inspect: async () => {
      inspectCount += 1;
    },
    hangup: () => {
      hangupCount += 1;
    },
  });

  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'g_box', op: 'ready', command: { type: 'computer.box', x: 40, y: 50, width: 200, height: 100, color: '#3399ff' } },
      { command_id: 'g_rect', op: 'ready', command: { type: 'screen.rect', rect: [10, 20, 120, 60] } },
      { command_id: 'g_fill', op: 'ready', command: { type: 'computer.fill', from: [0, 0], to: [80, 40], color: '#ffaa00' } },
      { command_id: 'g_platter', op: 'ready', command: { type: 'computer.platter', x: 100, y: 100, w: 180, h: 90 } },
      { command_id: 'g_line', op: 'ready', command: { type: 'computer.line', from: [10, 10], to: [90, 90], arrow: true } },
      { command_id: 'g_circle', op: 'ready', command: { type: 'computer.circle', at: [300, 300], radius: 44 } },
      { command_id: 'g_arc', op: 'ready', command: { type: 'computer.arc', at: [300, 300], radius: 60, start_angle: 0, end_angle: 90, degrees: true } },
      { command_id: 'g_arc_sweep', op: 'ready', command: { type: 'computer.arc', at: [300, 300], radius: 45, startAngle: 0, sweep: 1.57 } },
      { command_id: 'g_poly', op: 'ready', command: { type: 'computer.polyline', points: [[10, 20], [30, 40], [60, 25]] } },
      { command_id: 'g_ink', op: 'ready', command: { type: 'computer.ink', strokes: [{ points: [[1, 2], [15, 22]], color: '#ff0055' }] } },
      { command_id: 'g_ink_single', op: 'ready', command: { type: 'computer.ink', stroke: { points: [[5, 8]], strokeColor: '#00aa88', width: 5 } } },
      { command_id: 'g_ink_evt1', op: 'ready', command: { type: 'computer.ink', eventType: 'begin', x: 100, y: 120 } },
      { command_id: 'g_ink_evt2', op: 'ready', command: { type: 'computer.ink', eventType: 'end', x: 140, y: 160 } },
      { command_id: 'k_plus', op: 'ready', command: { type: 'computer.press', character: '+' } },
      { command_id: 'k_cmd_plus', op: 'ready', command: { type: 'computer.press', key: 'command++' } },
      { command_id: 'g_angle', op: 'ready', command: { type: 'computer.angle', vertex: [200, 200], from: [260, 200], to: [200, 260] } },
      { command_id: 'g_lbl', op: 'ready', command: { type: 'computer.label', at: [250, 140], text: 'Click here' } },
      { command_id: 'cv_open', op: 'ready', command: { type: 'computer.canvas', id: 'main-pad', action: 'open', x: 120, y: 80, width: 480, height: 320, title: 'Scratchpad' } },
      { command_id: 'cv_list', op: 'ready', command: { type: 'computer.canvas.list' } },
      { command_id: 'insp', op: 'ready', command: { type: 'computer.inspect' } },
      { command_id: 'tk1', op: 'ready', command: { type: 'computer.task.activate', id: 'weather-check' } },
      { command_id: 'tk2', op: 'ready', command: { type: 'computer.task.finish', id: 'weather-check' } },
      { command_id: 'g_clr', op: 'ready', command: { type: 'computer.annotations.clear' } },
      // Hold a key, then send computer.stop -> must release held inputs AND NOT hang up the call!
      { command_id: 'hold_pre_stop', op: 'ready', command: { type: 'computer.hold', key: 'shift' } },
    ],
  });
  await sleep(40);

  commands.handle({
    type: 'computer.commands',
    batch_seq: 2,
    updates: [
      { command_id: 'stop_only', op: 'ready', command: { type: 'computer.stop' } },
      // Post-stop label in the same call still works because stop did not hang up!
      { command_id: 'lbl_after_stop', op: 'ready', command: { type: 'computer.label', text: 'Still connected' } },
    ],
  });
  await sleep(30);

  assertEqual(hangupCount, 0, 'computer.stop must never hang up the live WebRTC session');
  assertEqual(labels.includes('Still connected:true'), true, 'commands after computer.stop continue normally');
  assertEqual(inspectCount, 1, 'computer.inspect triggers immediate frame capture');

  const labelUpdated = outbound.find(m => m.type === 'computer.label.updated' && m.command_id === 'g_lbl');
  assert(Boolean(labelUpdated), 'anchored computer.label emits computer.label.updated event');

  const canvasListResult = outbound
    .filter(m => m.type === 'computer.command.results')
    .flatMap(m => m.results as Array<Record<string, unknown>>)
    .find(r => r.command_id === 'cv_list');
  const canvases = (canvasListResult?.output as { canvases?: Array<{ id: string }> } | undefined)?.canvases ?? [];
  assertEqual(canvases.length, 1, 'canvas.list returns active canvas');
  assertEqual(canvases[0]?.id, 'main-pad', 'canvas id preserved');

  // Explicit computer.hangup terminates the call.
  commands.handle({
    type: 'computer.commands',
    batch_seq: 3,
    updates: [{ command_id: 'bye', op: 'ready', command: { type: 'computer.hangup' } }],
  });
  await sleep(10);
  assertEqual(hangupCount, 1, 'computer.hangup terminates the call');
  assert(executed.length >= 16, 'all visual, canvas, task, and release actions executed');
  commands.close();
});

h.test('Same-call fault recovery: unknown, invalid, and failed commands never lock subsequent actions in voice mode', async () => {
  const executed: string[] = [];
  const statuses: string[] = [];
  let failNextOpen = true;

  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      if (action.kind === 'open_app' && failNextOpen) {
        failNextOpen = false;
        return false;
      }
      executed.push(`${action.kind}:${String(action.payload.hotkey ?? action.payload.app ?? action.payload.x ?? '')}`);
      return true;
    },
    send: payload => {
      if (payload.type === 'computer.command.results') {
        for (const r of payload.results as Array<Record<string, unknown>>) {
          statuses.push(`${String(r.command_id)}:${String(r.status)}:${String(r.code ?? '')}`);
        }
      }
    },
    hangup: () => {},
  });

  // Voice session calls beginInput() once on mic open, then streams multiple batches across utterances.
  commands.beginInput();

  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'u1', op: 'ready', command: { type: 'computer.unrecognized_experimental_op', foo: 1 } },
      { command_id: 'u2', op: 'ready', command: { type: 'computer.move', x: 'bad' } },
      { command_id: 'u3', op: 'ready', command: { type: 'computer.open_app', name: 'NonExistentApp' } },
      // Immediately following actions in the SAME voice call MUST succeed!
      { command_id: 'ok1', op: 'ready', command: { type: 'computer.hotkey', name: 'spotlight' } },
      { command_id: 'ok2', op: 'ready', command: { type: 'computer.open_app', name: 'Weather' } },
    ],
  });
  await sleep(30);

  assertEqual(commands.isReviewBlocked(), false, 'ordinary command failures never set reviewBlocked');
  assertEqual(
    statuses.join('|'),
    'u1:failed:unsupported_command|u2:failed:invalid_command|u3:failed:execution_failed|ok1:succeeded:|ok2:succeeded:',
    'failed/unknown commands return structured failure codes and immediately allow subsequent actions',
  );
  assertEqual(
    executed.join(','),
    'symbolic_hotkey:spotlight,open_app:Weather',
    'follow-up spotlight and Weather launch execute in the same voice call',
  );

  // Denied confirmation blocks follow-up in that confirmation batch, then resets on next user speech!
  const confirmCmds = new ScreenCommands({
    label: () => {},
    execute: async action => {
      if (action.kind === 'confirm') return false;
      executed.push(`after:${action.kind}`);
      return true;
    },
    send: () => {},
    hangup: () => {},
  });
  confirmCmds.beginInput();
  confirmCmds.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'cf1', op: 'ready', command: { type: 'computer.confirm', action: 'Delete file?', at: [50, 50] } },
      { command_id: 'cf_click', op: 'ready', command: { type: 'computer.click', at: [50, 50] } },
    ],
  });
  await sleep(20);
  assertEqual(confirmCmds.isReviewBlocked(), true, 'denied confirmation blocks dependent follow-up click');
  assert(!executed.includes('after:click'), 'dependent click was blocked');

  // Simulate user starting a new spoken utterance in the ongoing call
  confirmCmds.resetReviewGateOnUserSpeech();
  assertEqual(confirmCmds.isReviewBlocked(), false, 'new user speech clears prior review gate');
  confirmCmds.handle({
    type: 'computer.commands',
    batch_seq: 2,
    updates: [{ command_id: 'next_turn_open', op: 'ready', command: { type: 'computer.open_app', name: 'Calculator' } }],
  });
  await sleep(20);
  assert(executed.includes('after:open_app'), 'subsequent spoken turn executes normally');
  commands.close();
  confirmCmds.close();
});

type Wire = Record<string, unknown>;
const lifecycle = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/screen-session-lifecycle.json'), 'utf8')) as {
  errors: Array<{ code: string; type?: string; disposition: string }>;
  closures: Record<string, string>; retryMs: number[];
  ink: { strokePoints: number; layerCount: number; gapsMs: number[] };
};

h.test('Peer failures classify by code, type, receipt identity and closure without logging wire prose', () => {
  const input = { eventId: 'private-id', submissionId: 'private-turn' };
  for (const { code, type, disposition } of lifecycle.errors) {
    const event = { type: 'error', error: { code, type, message: 'private-text', event_id: code === 'input_too_large' ? input.eventId : undefined } };
    const parsed = screenPeerEvent(event, input);
    assertEqual(parsed.disposition, disposition, code);
    assert(!JSON.stringify(parsed).includes('private'), 'no content or identifier in diagnostic');
  }
  for (const [reason, disposition] of Object.entries(lifecycle.closures)) {
    assertEqual(screenPeerEvent({ type: 'session.closed', reason }).disposition, disposition, reason);
  }
  assertEqual(screenPeerEvent({ type: 'error', code: 'input_too_large', client_event_id: 'stale' }, input).disposition,
    'protocol', 'unmatched oversized input cannot be attributed to the current request');
  assertEqual(screenPeerEvent({ type: 'error', code: 'input_too_large', submission_id: input.submissionId }, input).disposition,
    'protocol', 'the submission does not replace the required event receipt');
  assertEqual(screenPeerEvent({ type: 'error', code: 'invalid_request', client_event_id: input.eventId }, input).disposition,
    'conflict', 'pending event id is correlated');
  const secret = screenPeerEvent({ type: 'error', error: { code: 'private-code', type: 'private-type', reason: 'private-reason' } });
  assert(!JSON.stringify(secret).includes('private'), 'unrecognized fields are opaque');
  lifecycle.retryMs.forEach((ms, index) => {
    assertEqual(reconnectDelayMs(index + 1), ms, 'backoff interval');
    const randomized = reconnectDelayMs(index + 1, true);
    assert(randomized >= ms && randomized <= 2 * ms, 'jitter range');
  });
});

h.test('A failed ready update discards its rendered preview, and eraser holds join across commands', async () => {
  const actions: Wire[] = [];
  const results: Wire[] = [];
  let batch = 0;
  const commands = new ScreenCommands({
    send: event => { if (Array.isArray(event.results)) results.push(...event.results); },
    label() {}, hangup() {}, execute: async action => {
      actions.push(action.payload);
      return action.payload.finishPreview !== 'draft';
    },
  });
  const emit = async (id: string, op: string, command?: Wire) => {
    commands.handle({ type: 'computer.commands', batch_seq: ++batch, updates: [{ command_id: id, op, command }] });
    await sleep(5);
  };
  await emit('draft', 'begin', { type: 'computer.ink', tool: 'pen', points: ['1,1', '30,30'] });
  await emit('draft', 'ready');
  assertEqual(actions[0]?.previewId, 'draft', 'provisional layer');
  assertEqual(actions.at(-1)?.cancelPreview, 'draft', 'rejected native commit retracts its preview');
  assertEqual(results.at(-1)?.status, 'failed', 'render error is not acknowledged as success');
  await emit('one', 'ready', { type: 'computer.ink', tool: 'eraser', gesture: 'down', points: ['5,5'] });
  await emit('two', 'ready', { type: 'computer.ink', tool: 'eraser', gesture: 'hold', points: ['20,20'] });
  await emit('end', 'ready', { type: 'computer.ink', tool: 'eraser', gesture: 'lift', points: ['40,20'] });
  assertEqual(JSON.stringify(actions.at(-1)?.erasePoints), JSON.stringify([{ x: 20, y: 20 }, { x: 40, y: 20 }]), 'lift completes the path');
  assertEqual(results.at(-1)?.status, 'succeeded', 'next valid command is not blocked');
  commands.close();
});

h.test('Guide failures roll back, previews are transient and an ordered eraser preserves older geometry', async () => {
  const log: string[] = [];
  let shown: Wire[] = [];
  let failure = '';
  const layers = new CompanionGuideLayers({ guide: async args => {
    if (failure === 'exception') throw new Error('private-payload');
    if (failure === 'null') return null;
    if (failure === 'invisible') return { ok: true, visible: false };
    if (failure === 'gpu') return { ok: false, error: 'guide_render_failed' };
    shown = args.items ?? [];
    return { ok: true, visible: args.visible };
  } }, message => log.push(message));
  const apply = (payload: Wire, items: Wire[] = []) => layers.apply('s', payload, items,
    (x, y) => ({ x: Number(x), y: Number(y) }), new AbortController().signal);
  const count = lifecycle.ink.layerCount;
  for (let i = 0; i < count; i++) await apply({}, [{ id: String(i), kind: 'stroke', points: [{ x: 0, y: i }, { x: 100, y: i }] }]);
  await apply({}, [{ id: 'prior', kind: 'ink_platter' }]);
  await apply({ replaceText: true, previewId: 'p' }, [{ id: 'p', kind: 'ink_platter' }]);
  assertEqual(shown.at(-1)?.id, 'p', 'draft text is visible');
  await apply({ cancelPreview: 'p' });
  assertEqual(shown.at(-1)?.id, 'prior', 'cancelled preview restores committed text');
  await apply({ replaceText: true }, [{ id: 'next', kind: 'ink_platter' }]);
  assertEqual(shown.length, count + 1, 'text does not evict prior strokes');
  for (const mode of ['exception', 'null', 'gpu', 'invisible']) {
    failure = mode;
    const error = await apply({}, [{ id: 'failed', kind: 'stroke' }]).then(() => '', err => String(err));
    assert(error.includes('native_render_failed'), 'native failure reaches the executor: ' + mode);
  }
  failure = '';
  await apply({ erasePoints: [{ x: 50, y: 1 }], eraseRadius: 6 });
  assertEqual(shown.length, count + 2, 'no whole-stroke deletion or failed item committed');
  assertEqual(shown[0]?.id, '0', 'oldest layer preserved');
  assertEqual(shown.at(-1)?.kind, 'erase', 'local destination mask');
  assertEqual(shown.at(-1)?.width, 12, 'diameter is twice radius');
  assert(!log.join(' ').includes('private'), 'native failures never log payloads');
  await apply({ clear: true });
  assertEqual(shown.length, 0, 'explicit clear resets all layers');
});

h.test('ScreenRtc honors server cacheExpiresAtMs reservation TTL, warm activation metrics, and voice speech gate reset', async () => {
  const traces: Array<{ name: string; values?: Record<string, string | number | boolean> }> = [];
  const executed: string[] = [];
  let deliver: (row: Record<string, unknown>) => void = () => {};
  const guides: Wire[] = [];
  const submissions: Wire[] = [];
  const issues: string[] = [];
  let channels = 0;
  let answers = 0;
  let releaseTicket!: () => void;
  const ticket = new Promise<void>(resolve => { releaseTicket = resolve; });
  let aborts = 0;
  const serverExpiry = Date.now() + 90_000;
  let videoPackets = 0;
  let videoFrames = 0;

  const rtc = new ScreenRtc({
    openChannel(receive) {
      channels++;
      deliver = receive;
      return {
        close() {},
        send(msg) {
          switch (msg.action) {
            case 'prepare':
              receive({ type: 'offer', sdp: 'v=0\r\noffer' });
              break;
            case 'answer':
              answers++;
              receive({ type: 'connected' });
              receive({ type: 'peer', payload: { type: 'session.created' } });
              break;
            case 'statistics':
              receive({ type: 'statistics', videoPackets, videoFrames });
              break;
            case 'video':
              videoPackets += 1;
              videoFrames += 1;
              receive({ type: 'frame', accepted: true });
              break;
            case 'microphone':
              receive({ type: 'microphone', enabled: msg.enabled });
              break;
            case 'send': {
              const data = msg.payload as Wire;
              if (data.type === 'input.text.append') {
                submissions.push(data);
                receive({ type: 'peer', payload: { type: 'input.accepted', client_event_id: data.event_id } });
              }
              receive({ type: 'submitted' });
              break;
            }
          }
        },
      };
    },
    negotiate: async (_sid, _sdp, reserve, signal) => {
      signal.addEventListener('abort', () => { aborts++; });
      if (reserve) await ticket;
      return { sdp: 'v=0\r\nanswer', ...(reserve ? { cacheExpiresAtMs: serverExpiry } : {}) };
    },
    subscribe: (_sid, send) => {
      void send('frame-ticket');
      return () => {};
    },
    execute: async (_sid, action) => {
      if (action.kind === 'confirm') return false;
      if (action.kind === 'guide') guides.push(action.payload);
      executed.push(action.kind);
      return true;
    },
    microphone: async () => true,
    review: () => new VoiceReview('', 'zh-CN', () => false, () => {}, () => {}),
    label: () => {},
    telemetry: () => {},
    current: () => true,
    trace: (name, values) => traces.push({ name, values }),
    onInputIssue: issue => issues.push(issue),
  });

  try {
    rtc.reserve('companion-s1');
    await sleep(1);
    const withdrawn: Promise<boolean>[] = [];
    for (let i = 0; i < 4; i++) {
      withdrawn.push(rtc.command('companion-s1', { action: 'start' }).then(() => false, () => true));
      rtc.stopActive();
      rtc.reserve('companion-s1');
    }
    releaseTicket();
    assert((await Promise.all(withdrawn)).every(Boolean), 'each cancelled activation drops its own waiter');
    assertEqual(answers, 0, 'late ticket never connects after a cancelled summon');
    assertEqual(rtc.active, false, 'retained reservation is not a live call');
    assertEqual(aborts, 0, 'repeated hide does not cancel preparation');
    assertEqual(channels, 1, 'one in-flight reservation');
    assertEqual(rtc.hasValidReservation('companion-s1'), true, 'reservation stays valid under server cacheExpiresAtMs');
    const answerTrace = traces.find(t => t.name === 'answer');
    assertEqual(answerTrace?.values?.serverExpiryHeader, true, 'server expiry header recorded in trace');
    assert(Number(answerTrace?.values?.ttlMs ?? 0) >= 80_000, 'TTL derived from cacheExpiresAtMs (> 80s)');

    // Activate warm voice call
    await rtc.command('companion-s1', { action: 'start' });
    const connectedTrace = traces.find(t => t.name === 'connected');
    assertEqual(connectedTrace?.values?.warmHit, true, 'warm reservation hit on summon');

    // Deny a confirmation, then feed spoken PCM audio above VAD threshold and verify next command runs!
    deliver({
      type: 'peer',
      payload: {
        type: 'computer.commands',
        batch_seq: 1,
        updates: [{ command_id: 'c1', op: 'ready', command: { type: 'computer.confirm', action: 'Confirm?' } }],
      },
    });
    await sleep(20);

    const loudPcm = Buffer.alloc(320);
    for (let i = 0; i < 160; i++) loudPcm.writeInt16LE(4000, i * 2);
    deliver({ type: 'audio', direction: 'uplink', audio: loudPcm.toString('base64') });

    deliver({
      type: 'peer',
      payload: {
        type: 'computer.commands',
        batch_seq: 2,
        updates: [{ command_id: 'c2', op: 'ready', command: { type: 'computer.open_app', name: 'Calculator' } }],
      },
    });
    await sleep(25);
    assertEqual(executed.includes('open_app'), true, 'new spoken audio unlocks denied confirmation gate');
    // Voice activity is not a drawing reset or a new text submission.
    const sendInk = (batch: number, tool: string, points: string[], text?: string) => deliver({ type: 'peer', payload: {
      type: 'computer.commands', batch_seq: batch, updates: [{ command_id: 'ink-' + batch, op: 'ready',
        command: { type: 'computer.ink', tool, points, ...(text ? { text } : {}) } }],
    } });
    sendInk(3, 'pen', ['15,30', '140,30']);
    sendInk(4, 'text1', ['20,80'], 'first');
    await sleep(lifecycle.ink.gapsMs[0]!);
    deliver({ type: 'audio', direction: 'uplink', audio: loudPcm.toString('base64') });
    sendInk(5, 'pen2', Array.from({ length: lifecycle.ink.strokePoints }, (_, i) => '40,' + i));
    await sleep(lifecycle.ink.gapsMs[1]!);
    deliver({ type: 'audio', direction: 'uplink', audio: loudPcm.toString('base64') });
    sendInk(6, 'text1', ['30,90'], 'sibling');
    await sleep(25);
    assertEqual(guides.length, 4, 'no blanket replacement after a pause or a meter spike');
    assertEqual((guides[2]!.items as Array<{points: unknown[]}>)[0]?.points.length, lifecycle.ink.strokePoints, 'all points survive');
    assertEqual(guides[3]?.replaceText, undefined, 'audio alone does not replace text');
    assert(!guides.some(item => item.clear || item.replace), 'voice never clears the board');
    const peer = (payload: Wire) => deliver({ type: 'peer', payload });
    peer({ type: 'input.accepted', submission_id: 'spoken-next' });
    sendInk(7, 'text1', ['30,90'], 'next');
    await sleep(25);
    assertEqual(guides[4]?.replaceText, true, 'accepted speech immediately clears prior text layers');
    assertEqual((guides[4]?.items as unknown[] | undefined)?.length ?? 0, 0, 'accepted speech clear payload drops text without waiting for text1');
    assertEqual(guides[5]?.replaceText, true, 'first text platter of the new turn keeps text replacement boundary');
    for (const code of ['unrecognized', 'rate_limit_exceeded']) {
      peer({ type: 'error', error: { code, message: 'private-test-content' } });
    }
    peer({ type: 'error', error: { type: 'service_unavailable_error', code: 'model_busy' } });
    sendInk(8, 'pen3', ['30,90', '200,90']);
    await sleep(40);
    assertEqual(guides.length, 7, 'recoverable errors neither wipe active text nor lock another drawing command');
    assert(!JSON.stringify(traces).includes('private-test-content'), 'no private error body');
    assertEqual(channels, 1, 'deferred busy response does not close the peer');
    const firstChannel = deliver;
    peer({ type: 'session.closed', reason: 'server_closed' });
    firstChannel({ type: 'peer', payload: { type: 'session.closed', reason: 'expired' } });
    await sleep(1250);
    assertEqual(channels, 2, 'one replacement for a disconnected voice channel');
    assertEqual(traces.filter(t => t.name === 'microphone' && t.values?.enabled).length, 2, 'microphone restored');
    assert(traces.some(t => t.name === 'reconnect' && t.values?.cause === 'model_busy'), 'deferred reason survives close');
    peer({ type: 'error', code: 'state_resync_required' });
    assertEqual(rtc.active, true, 'resync is cancellable while reconnecting');
    rtc.stopActive();
    await sleep(1050);
    assertEqual(channels, 2, 'stop cancels resync');
    assertEqual(rtc.busy, false, 'no ghost call');
    await rtc.submit('companion-s1', 'private request', new AbortController().signal, 'resume-me');
    const previous = deliver;
    peer({ type: 'computer.commands', batch_seq: 1, updates: [] });
    peer({ type: 'computer.commands', batch_seq: 2, submission_id: 'stale', updates: [
      { op: 'ready', command_id: 'outdated', command: { type: 'computer.click', at: [1, 1] } },
    ] });
    peer({ type: 'error', error: { code: 'history_store_unavailable' } });
    await sleep(1250);
    assertEqual(submissions.length, 2, 'unstarted input is restored once');
    assertEqual(submissions[1]?.submission_id, 'resume-me', 'submission identity retained');
    assert(submissions[1]?.event_id !== submissions[0]?.event_id, 'recovery requires a fresh event receipt');
    const batch = { type: 'computer.commands', batch_seq: 1, submission_id: 'resume-me', updates: [
      { op: 'ready', command_id: 'new-stroke', command: { type: 'computer.ink', tool: 'pen', points: ['15,30', '18,30'] } },
    ] };
    previous({ type: 'peer', payload: batch });
    peer(batch);
    await sleep(30);
    assertEqual(guides.length, 8, 'only the replacement can perform the pending operation');
    peer({ type: 'session.closed', reason: 'expired' });
    assertEqual(rtc.active, false, 'never replay a started desktop action');
    await rtc.command('companion-s1', { action: 'start' });
    const beforeConflict = channels;
    peer({ type: 'error', error: { code: 'task_state_conflict' } });
    assertEqual(issues.at(-1), 'conflict', 'a task conflict is reported separately');
    await sleep(1250);
    assertEqual(channels, beforeConflict + 1, 'a voice conflict retires the stale stream once');
    assertEqual(submissions.length, 2, 'conflict never replays the rejected task');
    peer({ type: 'error', error: { code: 'forbidden' } });
    assertEqual(issues.at(-1), 'denied', 'access refusal is not a transient connection problem');
    assertEqual(rtc.busy, false, 'no reconnect on refused access');
    assert(!JSON.stringify(traces).includes('private request'), 'retry diagnostics contain no prompt');
  } finally {
    rtc.stop();
  }
});

h.test('Compiled darwin helper renders connecting status and lightweight custom context menu with RSS <= 45 MB (no Carbon spike)', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'klaus-companion-menu-rss-'));
  const actions: Array<Record<string, unknown>> = [];
  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
    onOverlayAction: ev => actions.push(ev as unknown as Record<string, unknown>),
  });
  let seq = 1;
  try {
    await native.initialize();
    // 1. Verify connecting=true renders localized connecting placeholder when microphone isn't live yet.
    const connectingZh = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      connecting: true,
      language: 'zh',
      theme: 'dark',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(connectingZh.placeholder, '正在连接…', 'Chinese connecting placeholder displayed during handshake');

    const connectingEn = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      connecting: true,
      language: 'en',
      theme: 'dark',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(connectingEn.placeholder, 'Connecting…', 'English connecting placeholder displayed during handshake');

    // 2. Open custom lightweight context menu repeatedly (English + Chinese) and measure peak & settled RSS
    //    (eliminating the 74.17 MiB AppKit NSMenu / Carbon HIToolbox spike and keeping multi-cycle drift ~0).
    const beforeStats = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const beforeRss = Number(beforeStats.rssBytes ?? 0);

    const enOpened = await native.request(req('overlayCompanionIsland', {
      visible: true,
      language: 'en',
      companionModelSpeed: 'fast',
      speakerEnabled: false,
      testContextMenu: 'open',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(enOpened.contextMenuVisible, true, 'English custom context menu opens non-activating panel');
    const enMenuStats = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const enMenuRss = Number(enMenuStats.rssBytes ?? 0);
    await native.request(req('overlayCompanionIsland', { visible: true, testContextMenu: 'close' }, seq++), AbortSignal.timeout(5000));
    assert(enMenuRss > 0 && enMenuRss <= 45 * 1024 * 1024, `English context menu RSS must stay <= 45 MiB (got ${(enMenuRss / 1048576).toFixed(2)} MiB)`);

    let warmZhMenuRss = 0;
    let peakZhMenuRss = 0;
    for (let round = 0; round < 8; round++) {
      const opened = await native.request(req('overlayCompanionIsland', {
        visible: true,
        language: 'zh',
        companionModelSpeed: 'fast',
        speakerEnabled: false,
        testContextMenu: 'open',
      }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assertEqual(opened.contextMenuVisible, true, 'Chinese custom context menu opens non-activating panel');

      const duringStats = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      const duringRss = Number(duringStats.rssBytes ?? 0);
      if (round === 3) warmZhMenuRss = duringRss;
      if (round >= 3 && duringRss > peakZhMenuRss) peakZhMenuRss = duringRss;

      if (round === 2) {
        const selected = await native.request(req('overlayCompanionIsland', {
          visible: true,
          testContextMenu: 'speed:balanced',
        }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
        assertEqual(selected.contextMenuVisible, false, 'selecting speed synchronously dismisses menu before action');
      } else {
        const closed = await native.request(req('overlayCompanionIsland', {
          visible: true,
          testContextMenu: 'close',
        }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
        assertEqual(closed.contextMenuVisible, false, 'closing custom context menu hides panel');
      }
    }

    await sleep(80);
    const afterStats = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const afterRss = Number(afterStats.rssBytes ?? 0);
    const speedAction = actions.find(a => a.action === 'setSpeed' && a.companionModelSpeed === 'balanced');
    assert(Boolean(speedAction), 'custom context menu dispatches setSpeed action');
    const cycleDriftMiB = (peakZhMenuRss - warmZhMenuRss) / (1024 * 1024);
    console.log(
      `Custom context menu RSS: before=${(beforeRss / 1048576).toFixed(2)} MiB en=${(enMenuRss / 1048576).toFixed(2)} MiB ` +
      `zhWarm=${(warmZhMenuRss / 1048576).toFixed(2)} MiB zhPeak=${(peakZhMenuRss / 1048576).toFixed(2)} MiB ` +
      `afterClose=${(afterRss / 1048576).toFixed(2)} MiB driftWarmCycles=${cycleDriftMiB.toFixed(2)} MiB`,
    );
    assert(peakZhMenuRss > 0 && peakZhMenuRss <= 49.5 * 1024 * 1024, `Chinese context menu peak RSS must stay <= 49.5 MiB (got ${(peakZhMenuRss / 1048576).toFixed(2)} MiB)`);
    assert(cycleDriftMiB <= 2.0, `warm-cycle context menu RSS drift must stay <= 2.0 MiB (got ${cycleDriftMiB.toFixed(2)} MiB)`);

    // 3. Verify native InkPlatter floating text bubble rendering across system, custom color, and off backgrounds
    const inkGuideRes = await native.request(req('overlayGuide', {
      visible: true,
      items: [
        {
          id: 'ink-hello',
          kind: 'ink_platter',
          x: 420,
          y: 280,
          label: '你好！有什么可以帮你的？\n可以直接告诉我你想查什么或打开哪个应用。',
          fontSize: 18,
          backgroundMode: 'system',
        },
        {
          id: 'ink-tinted',
          kind: 'ink_platter',
          x: 420,
          y: 380,
          label: 'Custom background platter',
          fontSize: 16,
          backgroundMode: 'color',
          backgroundColor: 'indigo',
        },
        {
          id: 'ink-bare',
          kind: 'ink_platter',
          x: 420,
          y: 450,
          label: 'Unbacked ink caption',
          fontSize: 15,
          backgroundMode: 'off',
          textColor: '#007aff',
        },
      ],
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(inkGuideRes.ok, true, 'native overlayGuide renders InkPlatter items');
    assertEqual(inkGuideRes.visible, true, 'native InkPlatter guide panel is visible');
    assertEqual(inkGuideRes.platterCount, 3, 'all 3 InkPlatter variants (system, color, off) mounted');
    assertEqual(inkGuideRes.sharingNone, true, 'InkPlatter guide panel remains excluded from screen capture');
    assertEqual(inkGuideRes.ignoresMouseEvents, true, 'InkPlatter guide panel remains non-blocking');
    await native.request(req('overlayGuide', { visible: false, clear: true }, seq++), AbortSignal.timeout(5000));
  } finally {
    await native.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('Full computer.ink 11-tool x 10-gesture matrix, streaming points/text deltas, horizontal drawing wire fields, and sanitized failure reasons', async () => {
  const executed: CompactDslActionDescriptor[] = [];
  const receipts: Array<Record<string, unknown>> = [];
  const traces: ScreenCommandTraceEntry[] = [];
  const inkReplies: string[] = [];

  const commands = new ScreenCommands({
    label: () => {},
    inkText: text => inkReplies.push(text),
    execute: async action => {
      executed.push(action);
      return true;
    },
    send: payload => {
      if (payload.type === 'computer.command.results' && Array.isArray(payload.results)) {
        for (const r of payload.results) receipts.push(r as Record<string, unknown>);
      }
    },
    hangup: () => {},
    trace: entry => traces.push(entry),
  });

  const sensitiveGreeting = '你好！私人日程提醒 987654';
  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      // 1) bg on (default system) + streaming text1 greeting with compact coordinate string
      { command_id: 'bg_sys', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'on' } },
      { command_id: 'txt_1', op: 'begin', command_type: 'computer.ink', command: { type: 'computer.ink', tool: 'text1', points: ['640,360'], text: '你好！' } },
      { command_id: 'txt_1', op: 'delta', field: 'text', append: '私人日程提醒 987654' },
      { command_id: 'txt_1', op: 'ready' },

      // 2) bg on with named color + text1 custom size, then bg off + text1 bare
      { command_id: 'bg_col', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'on', color: 'indigo' } },
      { command_id: 'txt_2', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['640,440'], size: 26, text: 'Colored card' } },
      { command_id: 'bg_off', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'off' } },
      { command_id: 'txt_3', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['640,500'], color: '#f80', text: 'Bare caption' } },

      // 3) Cancelled streaming text1 removes preview cleanly
      { command_id: 'txt_cancel', op: 'begin', command_type: 'computer.ink', command: { type: 'computer.ink', tool: 'text1', points: ['300,200'], text: 'Draft...' } },
      { command_id: 'txt_cancel', op: 'cancelled' },

      // 4) Stateful pen..pen7 with compact & signed relative points + streaming points delta + 0-point lift
      { command_id: 'p_down', op: 'begin', command_type: 'computer.ink', command: { type: 'computer.ink', tool: 'pen2', gesture: 'down', color: 'red', size: 6, speed: 1200, points: ['200,200'] } },
      { command_id: 'p_down', op: 'delta', field: 'points', points: ['+40,+10', '+20,-30'] },
      { command_id: 'p_down', op: 'ready' },
      { command_id: 'p_hold', op: 'ready', command: { type: 'computer.ink', tool: 'pen2', gesture: 'hold', points: ['+15,+25'] } },
      { command_id: 'p_lift', op: 'ready', command: { type: 'computer.ink', tool: 'pen2', gesture: 'lift' } },
      { command_id: 'p_move', op: 'ready', command: { type: 'computer.ink', tool: 'pen3', gesture: 'move', points: ['500,300'] } },
      { command_id: 'p_rel_stroke', op: 'ready', command: { type: 'computer.ink', tool: 'pen3', gesture: 'stroke', points: ['+0,+0', '+50,+50'] } },
      { command_id: 'bg_hl', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'stroke', color: 'yellow', points: ['120,180', '320,180'] } },

      // 5) Selection (stroke -> lift -> copy -> paste -> cut) & eraser (stroke -> lift)
      { command_id: 'sel_1', op: 'ready', command: { type: 'computer.ink', tool: 'selection', gesture: 'stroke', points: ['180,150', '300,150', '300,260', '180,260'] } },
      { command_id: 'sel_lift', op: 'ready', command: { type: 'computer.ink', tool: 'selection', gesture: 'lift' } },
      { command_id: 'sel_copy', op: 'ready', command: { type: 'computer.ink', tool: 'selection', gesture: 'copy' } },
      { command_id: 'sel_paste', op: 'ready', command: { type: 'computer.ink', tool: 'selection', gesture: 'paste', points: ['700,300'] } },
      { command_id: 'sel_cut', op: 'ready', command: { type: 'computer.ink', tool: 'selection', gesture: 'cut' } },
      { command_id: 'er_1', op: 'ready', command: { type: 'computer.ink', tool: 'eraser', gesture: 'stroke', size: 32, points: ['520,320'] } },
      { command_id: 'er_lift', op: 'ready', command: { type: 'computer.ink', tool: 'eraser', gesture: 'lift' } },

      // 6) Validation rejections with sanitized field-level reasons MUST NOT lock subsequent commands
      { command_id: 'bad_tool', op: 'ready', command: { type: 'computer.ink', tool: 'spraycan', points: ['10,10'] } },
      { command_id: 'bad_color', op: 'ready', command: { type: 'computer.ink', tool: 'pen', color: 'not-a-color', points: ['10,10', '20,20'] } },
      { command_id: 'bad_text_pen', op: 'ready', command: { type: 'computer.ink', tool: 'pen4', points: ['10,10'], text: sensitiveGreeting } },
      { command_id: 'bad_angle', op: 'ready', command: { type: 'computer.angle', degrees: 540 } },

      // 7) Horizontal wire fields: scroll without prior move, arc start_degrees/end_degrees + style, angle degrees, canvas Point size, numeric task_id, legacy symbolic alias
      { command_id: 'scr_first', op: 'ready', command: { type: 'computer.scroll', dy: -180 } },
      { command_id: 'arc_deg', op: 'ready', command: { type: 'computer.arc', center: { x: 400, y: 400 }, radius: 75, start_degrees: 0, end_degrees: 180, drawing_id: 'arc-main', style: { stroke: 'orange', width: 5 } } },
      { command_id: 'ang_deg', op: 'ready', command: { type: 'computer.angle', degrees: -45 } },
      { command_id: 'cv_pt_size', op: 'ready', command: { type: 'computer.canvas', canvas_id: 'notes-1', origin: { x: 90, y: 70 }, size: { x: 420, y: 280 }, title: 'Notes' } },
      { command_id: 'task_num', op: 'ready', command: { type: 'computer.task.activate', task_id: 7 } },
      { command_id: 'hk_legacy', op: 'ready', command: { type: 'computer.hotkey', name: 'move_focus_to_menu_bar' } },
      { command_id: 'hk_canon', op: 'ready', command: { type: 'computer.hotkey', name: 'focus_menu_bar' } },
    ],
  });
  await sleep(80);

  const byId = new Map(receipts.map(r => [String(r.command_id), r]));
  for (const okId of [
    'bg_sys', 'txt_1', 'bg_col', 'txt_2', 'bg_off', 'txt_3',
    'p_down', 'p_hold', 'p_lift', 'p_move', 'p_rel_stroke', 'bg_hl',
    'sel_1', 'sel_lift', 'sel_copy', 'sel_paste', 'sel_cut', 'er_1', 'er_lift',
    'scr_first', 'arc_deg', 'ang_deg', 'cv_pt_size', 'task_num', 'hk_legacy', 'hk_canon',
  ]) {
    assertEqual(byId.get(okId)?.status, 'succeeded', `${okId} must succeed without error`);
  }

  for (const badId of ['bad_tool', 'bad_color', 'bad_text_pen', 'bad_angle']) {
    assertEqual(byId.get(badId)?.status, 'failed', `${badId} rejected cleanly`);
    assertEqual(byId.get(badId)?.code, 'invalid_command', `${badId} returns invalid_command`);
  }

  assertEqual(inkReplies[0], sensitiveGreeting, 'streaming text1 delivers assembled reply to ScreenRtc sink');

  // Verify InkPlatter background state transitions (system -> indigo -> off)
  const guideItems = executed
    .filter(a => a.kind === 'guide' && Array.isArray(a.payload.items))
    .flatMap(a => a.payload.items as Array<Record<string, unknown>>);
  const finalTxt1 = guideItems.filter(i => i.id === 'txt_1').at(-1);
  assertEqual(finalTxt1?.shape, 'ink_platter', 'text1 emits ink_platter guide item');
  assertEqual(finalTxt1?.backgroundMode, 'system', 'bg on without color sets system background');
  assertEqual(finalTxt1?.fontSizePx, undefined, 'text1 omits fontSizePx when unset so native platter uses body default');
  assertEqual(finalTxt1?.x, 640, 'compact coordinate X parsed');
  assertEqual(finalTxt1?.y, 360, 'compact coordinate Y parsed');

  const finalTxt2 = guideItems.filter(i => i.id === 'txt_2').at(-1);
  assertEqual(finalTxt2?.backgroundMode, 'color', 'bg on with color sets colored background');
  assertEqual(finalTxt2?.backgroundColor, '#5856d6', 'named color indigo normalized to hex');
  assertEqual(finalTxt2?.fontSizePx, 26, 'explicit text1 size preserved');

  const finalTxt3 = guideItems.filter(i => i.id === 'txt_3').at(-1);
  assertEqual(finalTxt3?.backgroundMode, 'off', 'bg off disables platter background');
  assertEqual(finalTxt3?.textColor, '#ff8800', '3-digit #f80 shorthand expanded to #ff8800');
  assertEqual(finalTxt3?.fontSizePx, 26, 'subsequent text1 inherits explicitly configured slot size');

  assert(!guideItems.some(item => item.id === 'txt_cancel'), 'a same-batch cancellation never paints a speculative item');

  const penHoldStroke = guideItems.filter(i => i.id === 'p_down').at(-1);
  const penPts = penHoldStroke?.points as Array<{ x: number; y: number }>;
  assertEqual(penPts?.length, 4, 'down + streaming points delta + hold accumulates 4 points under same stroke id');
  assertEqual(JSON.stringify(penPts?.[3]), JSON.stringify({ x: 275, y: 205 }), 'signed relative offsets accumulate accurately');

  const pastedStroke = guideItems.find(i => typeof i.id === 'string' && String(i.id).startsWith('sel_paste_p'));
  assert(Boolean(pastedStroke), 'selection copy + paste duplicates selected stroke at target offset');

  const angleAction = executed.find(a => a.kind === 'pointer_angle');
  assertEqual(angleAction?.payload.degrees, -45, 'computer.angle degrees emits pointer_angle');

  const canvasAction = executed.find(a => a.kind === 'canvas' && a.payload.id === 'notes-1');
  assertEqual(canvasAction?.payload.width, 420, 'computer.canvas Point-shaped size.x parsed as width');
  assertEqual(canvasAction?.payload.height, 280, 'computer.canvas Point-shaped size.y parsed as height');

  const taskAction = executed.find(a => a.kind === 'task' && a.payload.taskOp === 'activate');
  assertEqual(taskAction?.payload.taskId, '7', 'numeric task_id preserved');

  const menuHotkeys = executed.filter(a => a.kind === 'symbolic_hotkey' && a.payload.hotkey === 'focus_menu_bar');
  assertEqual(menuHotkeys.length, 2, 'both legacy alias and canonical focus_menu_bar resolve to canonical helper name');

  // Verify field-level sanitized reasons and strict zero-PII logging
  const traceById = new Map(traces.filter(t => t.op === 'ready').map(t => [t.commandId, t]));
  assertEqual(traceById.get('bad_tool')?.reason, 'unknown_ink_tool', 'trace logs unknown_ink_tool');
  assertEqual(traceById.get('bad_color')?.reason, 'invalid_ink_color', 'trace logs invalid_ink_color');
  assertEqual(traceById.get('bad_text_pen')?.reason, 'ink_text_only_on_text1', 'trace logs ink_text_only_on_text1');
  assertEqual(traceById.get('bad_angle')?.reason, 'angle_out_of_range', 'trace logs angle_out_of_range');
  const serializedTraces = JSON.stringify(traces);
  assert(!serializedTraces.includes('私人日程提醒') && !serializedTraces.includes('987654'), 'trace logs never leak text1 content even on invalid_command');
  commands.close();
});

h.test('Screen session context formatting & cross-turn ink platter replacement lifecycle', async () => {
  const ctx1512 = buildCompanionScreenSessionContext({
    screenPointsWidth: 1512,
    screenPointsHeight: 982,
    scaleFactor: 2,
    maxPictureWidth: 1024,
    maxInspectWidth: 2048,
  });
  assertEqual(
    ctx1512,
    'Screen 1024×665, inspect 2048×1330.\nDefault text1 SIZE=13.5',
    'Retina 1512x982 computes exact picture/inspect dimensions and Default text1 SIZE=13.5',
  );

  const ctx1024 = buildCompanionScreenSessionContext({
    screenPointsWidth: 1024,
    screenPointsHeight: 768,
    scaleFactor: 2,
    maxPictureWidth: 1024,
    maxInspectWidth: 2048,
  });
  assertEqual(
    ctx1024,
    'Screen 1024×768, inspect 2048×1536.\nDefault text1 SIZE=20',
    'integer default text1 SIZE omits trailing .0',
  );

  const guidePayloads: Array<Record<string, unknown>> = [];
  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      if (action.kind === 'guide') guidePayloads.push(action.payload);
      return true;
    },
    send: () => {},
    hangup: () => {},
  });

  // Turn 1: two platters in the same turn -> first replaces stale state, second coexists in same turn
  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 't1_a', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['640,560'], size: 13.5, text: '你好！' } },
      { command_id: 't1_b', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['640,560'], size: 13.5, text: '今天有什么可以帮你？' } },
    ],
  });
  await sleep(40);
  assertEqual(guidePayloads.length, 2, 'two guide actions emitted in Turn 1');
  assertEqual(guidePayloads[0]?.replaceText, true, 'first platter replaces only older text');
  assertEqual(guidePayloads[1]?.replaceText, undefined, 'sibling platter in same turn coexists without replace');

  // User speaks a follow-up question -> accepted input immediately clears Turn 1 text platters, then Turn 2 platter lands
  commands.acceptSpokenInput('spoken-2');
  commands.handle({
    type: 'computer.commands',
    batch_seq: 2,
    updates: [
      { command_id: 't2_weather', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['640,560'], size: 13.5, text: '深圳南山区：多云，16°C。' } },
    ],
  });
  await sleep(40);
  assertEqual(guidePayloads.length, 4, 'accepted input clear + Turn 2 guide action emitted');
  assertEqual(guidePayloads[2]?.replaceText, true, 'accepted input immediately clears Turn 1 text');
  assertEqual((guidePayloads[2]?.items as unknown[] | undefined)?.length ?? 0, 0, 'immediate text clear payload carries empty items');
  assertEqual(guidePayloads[3]?.replaceText, true, 'Turn 2 platter atomically replaces Turn 1 text after accepted input');

  // Both batches arrive before the first native receipt. The next response
  // replaces text once, even when only the update carries the submission id.
  for (const seq of [3, 4]) {
    commands.handle({ type: 'computer.commands', batch_seq: seq, updates: ['a', 'b'].map(part => ({
      command_id: 'text-' + seq + part, op: 'ready', submission_id: 'voice-' + seq,
      command: { type: 'computer.ink', tool: 'text1', points: ['640,560'], text: 'reply ' + part },
    })) });
  }
  await sleep(40);
  assertEqual(guidePayloads.slice(4).map(p => Boolean(p.replaceText)).join(','), 'true,false,true,false',
    'queued receipts do not consume the next text boundary or erase a sibling');

  // An input boundary is not an explicit board clear.
  commands.beginInput();
  await sleep(30);
  assertEqual(guidePayloads.some(p => p.clear || p.replace), false, 'input changes preserve permanent drawing layers');
  commands.close();

  // Same-batch text1 + computer.hangup drains preceding guide execution BEFORE invoking hangup()
  const hangupOrder: string[] = [];
  const hangupCommands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      await sleep(12);
      hangupOrder.push(`exec:${action.kind}`);
      return true;
    },
    send: () => {},
    hangup: () => {
      hangupOrder.push('hangup');
      hangupCommands.close();
    },
  });
  hangupCommands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'h_bg1', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'on' } },
      { command_id: 'h_txt', op: 'ready', command: { type: 'computer.ink', tool: 'text1', points: ['820,550'], text: '深圳多云 16°C' } },
      { command_id: 'h_bg2', op: 'ready', command: { type: 'computer.ink', tool: 'bg', gesture: 'off' } },
      { command_id: 'h_bye', op: 'ready', command: { type: 'computer.hangup' } },
    ],
  });
  await sleep(50);
  assertEqual(hangupOrder.join(','), 'exec:guide,hangup', 'computer.hangup waits for preceding text1 guide in the same batch before closing');
});

h.test('Modifier receipts emit strict wire enum values while peer-error correlates command receipts without leaking prose', async () => {
  const allowedWireSet = new Set<string>(HELD_MODIFIER_WIRE_NAMES);
  const forbiddenWireTokens = new Set(['command', 'right_command', 'control', 'right_control', 'super', 'alt', 'right_fn']);

  assertEqual(canonicalHeldModifierName('super'), 'cmd', 'super maps to cmd wire token');
  assertEqual(canonicalHeldModifierName('right_command'), 'right_cmd', 'right_command maps to right_cmd wire token');
  assertEqual(canonicalHeldModifierName('alt'), 'option', 'alt maps to option wire token');
  assertEqual(canonicalHeldModifierName('right_alt'), 'right_option', 'right_alt maps to right_option wire token');
  assertEqual(canonicalHeldModifierName('control'), 'ctrl', 'control maps to ctrl wire token');
  assertEqual(canonicalHeldModifierName('right_control'), 'right_ctrl', 'right_control maps to right_ctrl wire token');
  assertEqual(canonicalHeldModifierName('right_fn'), 'fn', 'fn has single wire token');

  const executed: CompactDslActionDescriptor[] = [];
  const envelopes: Array<Record<string, unknown>> = [];
  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      executed.push(action);
      return true;
    },
    send: payload => {
      if (payload.type === 'computer.command.results') {
        envelopes.push(payload);
      }
    },
    hangup: () => {},
  });

  commands.handle({
    type: 'computer.commands',
    batch_seq: 7,
    updates: [
      { command_id: 'hold-super', op: 'ready', command: { type: 'computer.hold', key: 'super' } },
      { command_id: 'press-s', op: 'ready', command: { type: 'computer.press', key: 's' } },
      { command_id: 'press-bs', op: 'ready', command: { type: 'computer.press', key: 'backspace' } },
      { command_id: 'rel-super', op: 'ready', command: { type: 'computer.release', key: 'super' } },
      {
        command_id: 'hold-8',
        op: 'ready',
        command: {
          type: 'computer.hold',
          keys: ['super', 'right_command', 'shift', 'right_shift', 'alt', 'right_alt', 'ctrl', 'right_control'],
        },
      },
      { command_id: 'hold-fn', op: 'ready', command: { type: 'computer.hold', key: 'globe' } },
      { command_id: 'rel-all', op: 'ready', command: { type: 'computer.release' } },
    ],
  });
  await sleep(60);

  assertEqual(envelopes.length, 7, 'all seven modifier commands emit receipts');
  for (const env of envelopes) {
    const held = env.held_modifiers as string[];
    assert(Array.isArray(held), 'held_modifiers must always be an array');
    for (const token of held) {
      assert(allowedWireSet.has(token), `unexpected wire modifier token: ${token}`);
      assert(!forbiddenWireTokens.has(token), `forbidden non-wire modifier token leaked: ${token}`);
    }
  }

  const byId = new Map(
    envelopes.map(env => [String((env.results as Array<Record<string, unknown>>)[0]?.command_id), env]),
  );
  assertEqual(JSON.stringify(byId.get('hold-super')?.held_modifiers), JSON.stringify(['cmd']), 'hold super maps to cmd');
  assertEqual(JSON.stringify(byId.get('press-s')?.held_modifiers), JSON.stringify(['cmd']), 'press s retains cmd');
  assertEqual(JSON.stringify(byId.get('press-bs')?.held_modifiers), JSON.stringify(['cmd']), 'press backspace retains cmd');
  assertEqual(JSON.stringify(byId.get('rel-super')?.held_modifiers), JSON.stringify([]), 'release super clears cmd');
  assertEqual(
    JSON.stringify(byId.get('hold-fn')?.held_modifiers),
    JSON.stringify(['cmd', 'right_cmd', 'shift', 'right_shift', 'option', 'right_option', 'ctrl', 'right_ctrl', 'fn']),
    'all nine wire modifier enum names serialize cleanly',
  );
  assertEqual(JSON.stringify(byId.get('rel-all')?.held_modifiers), JSON.stringify([]), 'release without args clears all');

  // Local execution still receives macOS helper key tokens.
  assertEqual(executed[0]?.kind, 'key_down', 'hold dispatches key_down');
  assertEqual(executed[0]?.payload.key, 'command', 'helper receives command token');
  assertEqual(executed[1]?.payload.combo, 'command+s', 'helper receives command+s chord');
  assertEqual(executed[2]?.payload.combo, 'command+backspace', 'helper receives command+backspace chord');
  assertEqual(executed[3]?.kind, 'key_up', 'release dispatches key_up');
  assertEqual(executed[3]?.payload.key, 'command', 'helper releases command token');

  // Peer-error correlation against command receipt event_id (unmatched against computer.input).
  const holdReceiptEventId = String(byId.get('press-bs')?.event_id ?? '');
  assert(holdReceiptEventId.length > 0, 'receipt carries event_id');
  const sensitiveErrorProse = 'Invalid held_modifiers token near user file SecretPayroll2027.xlsx';
  const peerOutcome = screenPeerEvent(
    {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        code: 'invalid_request',
        client_event_id: holdReceiptEventId,
        message: sensitiveErrorProse,
      },
    },
    { eventId: 'unrelated-input-event-id', submissionId: 'sub-1' },
    id => commands.lookupSentEvent(id),
  );
  assertEqual(peerOutcome.disposition, 'continue', 'non-input command receipt validation error keeps transport open');
  assertEqual(peerOutcome.diagnostic.matches, false, 'does not misclassify receipt error as computer.input rejection');
  assertEqual(peerOutcome.diagnostic.warn, true, 'flags unmatched server error for warning trace');
  assertEqual(peerOutcome.diagnostic.correlatedEventType, 'computer.command.results', 'correlates receipt event type');
  assertEqual(peerOutcome.diagnostic.commandSeq, 7, 'correlates command batch seq');
  assertEqual(peerOutcome.diagnostic.commandType, 'computer.press', 'correlates command type');
  const serializedDiag = JSON.stringify(peerOutcome.diagnostic);
  assert(!serializedDiag.includes('SecretPayroll2027'), 'diagnostic never logs raw server message prose');
  assert(!serializedDiag.includes(holdReceiptEventId), 'diagnostic never logs raw event UUID');
  const protoErr = screenPeerEvent({ type: 'error', error: { code: 'protocol_error', message: 'SecretPayroll2027' } });
  assertEqual(protoErr.disposition, 'protocol', 'explicit protocol_error event triggers protocol disposition');
  assert(!JSON.stringify(protoErr.diagnostic).includes('SecretPayroll2027'), 'protocol_error omits wire prose');
  commands.close();
});

h.test('Screen Companion shortcuts execute without local confirmation while computer.confirm enforces input_held, ignores blur, and gates on denial', async () => {
  assertEqual(IN_PLACE_CONFIRM_DEFAULT_TIMEOUT_MS, 15_000, 'default in-place confirm timeout is 15000ms');

  // 1) One-shot shortcuts (Cmd+Backspace, Cmd+W, Cmd+Enter, Cmd+Q, Option+F4, Shift+Delete, Ctrl+Enter)
  //    execute directly in Screen Companion without triggering a local confirmation prompt.
  let confirmCalls = 0;
  const executedShortcuts: string[] = [];
  const directExecutor = new StreamingDslExecutor({
    confirmAction: async () => {
      confirmCalls += 1;
      return false;
    },
    executeAction: async envelope => {
      executedShortcuts.push(String(envelope.action.payload.combo ?? envelope.action.payload.key ?? envelope.action.kind));
    },
  });
  const directCombos = [
    'command+backspace',
    'command+w',
    'command+return',
    'command+q',
    'option+f4',
    'shift+delete',
    'control+return',
  ];
  directCombos.forEach((combo, idx) => {
    directExecutor.handleEngineRealtimeEvent({
      type: 'companion.dsl.action',
      responseId: 'resp-direct-shortcuts',
      actionId: `act-${idx + 1}`,
      seq: idx + 1,
      action: {
        kind: 'key',
        payload: { combo, key: combo },
        requiresConfirmation: false,
        rawLine: `key ${combo}`,
      },
      dispatchedAtMs: Date.now(),
    });
  });
  directExecutor.handleEngineRealtimeEvent({ type: 'companion.dsl.completed', responseId: 'resp-direct-shortcuts' });
  const directRes = await directExecutor.waitForResponse('resp-direct-shortcuts');
  assertEqual(confirmCalls, 0, 'Screen Companion shortcuts never trigger local forced confirmation');
  assertEqual(directRes.executedCount, directCombos.length, 'all 7 shortcut groups execute directly');
  assertEqual(JSON.stringify(executedShortcuts), JSON.stringify(directCombos), 'shortcuts preserve exact chord sequence');

  // 2) Split hold("super") -> press("backspace") -> release("super") executes directly without local prompt,
  //    preserving held_modifiers wire tokens and input_held refusal if computer.confirm arrives while held.
  let presentedCardId = '';
  const confirmCoordinator = new InPlaceConfirmCoordinator({
    displays: () => [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 0, width: 1440, height: 900 },
      },
    ],
    present: card => {
      presentedCardId = card.requestId;
    },
    dismiss: () => {},
  });
  const executedKinds: string[] = [];
  const receipts: Array<Record<string, unknown>> = [];
  let explicitPromptCount = 0;

  const runtimeExecutor = new StreamingDslExecutor({
    confirmAction: async (envelope, signal) => {
      explicitPromptCount += 1;
      const res = await confirmCoordinator.request({
        sessionId: 's-explicit-confirm',
        turnId: envelope.responseId,
        actionLabel: typeof envelope.action.payload.label === 'string' ? envelope.action.payload.label : envelope.action.rawLine,
        reason: 'Explicit model confirmation',
        riskCategory: 'explicit',
        targetPoint: { x: 300, y: 200 },
        timeoutMs: 1000,
        mode: 'confirm',
        autoApproveOnTimeout: false,
        signal,
      });
      return res.decision === 'allow';
    },
    executeAction: async envelope => {
      executedKinds.push(`${envelope.action.kind}:${String(envelope.action.payload.combo ?? envelope.action.payload.key ?? '')}`);
    },
  });

  const commands = new ScreenCommands({
    label: () => {},
    execute: async (action, signal) => {
      const responseId = `r-${Math.random().toString(36).slice(2, 8)}`;
      runtimeExecutor.handleEngineRealtimeEvent({
        type: 'companion.dsl.action',
        responseId,
        actionId: responseId,
        seq: 1,
        action,
        dispatchedAtMs: Date.now(),
      });
      runtimeExecutor.handleEngineRealtimeEvent({ type: 'companion.dsl.completed', responseId });
      const onAbort = () => runtimeExecutor.cancelResponse(responseId, 'cancelled');
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        const res = await runtimeExecutor.waitForResponse(responseId);
        const rec = res.records[0];
        if (!signal.aborted && rec?.status === 'executed') return { ok: true };
        const status = signal.aborted || rec?.status === 'cancelled'
          ? 'cancelled' as const
          : (rec?.status === 'denied' ? 'denied' as const : 'failed' as const);
        return { ok: false, status, reason: rec?.status ?? 'denied' };
      } finally {
        signal.removeEventListener('abort', onAbort);
      }
    },
    send: payload => {
      if (payload.type === 'computer.command.results') {
        receipts.push(payload);
      }
    },
    hangup: () => {},
  });

  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'del-hold', op: 'ready', command: { type: 'computer.hold', key: 'super' } },
      { command_id: 'del-press', op: 'ready', command: { type: 'computer.press', key: 'backspace' } },
      { command_id: 'held-confirm', op: 'ready', command: { type: 'computer.confirm', title: 'While held', timeout_ms: 2000 } },
      { command_id: 'del-release', op: 'ready', command: { type: 'computer.release', key: 'super' } },
    ],
  });
  await sleep(120);

  assertEqual(explicitPromptCount, 0, 'split hold+press Cmd+Backspace does not trigger local confirm');
  assertEqual(receipts.length, 4, 'hold, press, input_held confirm, and release all emit receipts');
  assertEqual((receipts[0]!.results as Array<Record<string, unknown>>)[0]?.status, 'succeeded', 'hold super succeeds');
  assertEqual(JSON.stringify(receipts[0]!.held_modifiers), JSON.stringify(['cmd']), 'hold super reports wire modifier cmd');
  assertEqual((receipts[1]!.results as Array<Record<string, unknown>>)[0]?.status, 'succeeded', 'split Cmd+Backspace press succeeds directly');
  assertEqual(JSON.stringify(receipts[1]!.held_modifiers), JSON.stringify(['cmd']), 'held cmd remains active across split press');
  assertEqual((receipts[2]!.results as Array<Record<string, unknown>>)[0]?.status, 'failed', 'computer.confirm while modifier held fails');
  assertEqual((receipts[2]!.results as Array<Record<string, unknown>>)[0]?.code, 'input_held', 'computer.confirm while modifier held reports input_held');
  assertEqual((receipts[3]!.results as Array<Record<string, unknown>>)[0]?.status, 'succeeded', 'release super succeeds');
  assertEqual(JSON.stringify(receipts[3]!.held_modifiers), JSON.stringify([]), 'release clears held_modifiers');
  assert(executedKinds.includes('key:command+backspace'), 'split Cmd+Backspace dispatches combined chord to native helper');

  // 3) Explicit computer.confirm with clean input state prompts once, ignores window blur, and gates trailing commands on Escape denial.
  receipts.length = 0;
  executedKinds.length = 0;
  commands.handle({
    type: 'computer.commands',
    batch_seq: 2,
    updates: [
      { command_id: 'exp-confirm', op: 'ready', command: { type: 'computer.confirm', title: 'Empty Trash', timeout_ms: 5000 } },
      { command_id: 'exp-after', op: 'ready', command: { type: 'computer.press', key: 'a' } },
    ],
  });
  await sleep(60);
  assertEqual(explicitPromptCount, 1, 'explicit computer.confirm still presents confirmation card');
  assertEqual(confirmCoordinator.pending, true, 'explicit computer.confirm awaits user decision');
  assertEqual(confirmCoordinator.respond(presentedCardId, 'deny', 'blur'), false, 'focus loss (blur) never auto-denies confirmation');
  assertEqual(confirmCoordinator.pending, true, 'confirmation remains pending after blur');

  assertEqual(confirmCoordinator.respond(presentedCardId, 'deny', 'escape'), true, 'explicit Escape denies confirmation');
  await sleep(80);
  assertEqual(receipts.length, 2, 'denied computer.confirm and gated trailing command emit receipts');
  assertEqual((receipts[0]!.results as Array<Record<string, unknown>>)[0]?.status, 'skipped', 'denied computer.confirm returns skipped');
  assertEqual((receipts[0]!.results as Array<Record<string, unknown>>)[0]?.code, 'cancelled', 'denied computer.confirm returns cancelled code');
  assertEqual((receipts[1]!.results as Array<Record<string, unknown>>)[0]?.status, 'skipped', 'trailing command after denied confirm is skipped');
  assertEqual((receipts[1]!.results as Array<Record<string, unknown>>)[0]?.code, 'cancelled', 'trailing command carries cancelled code');
  assert(!executedKinds.includes('key:a'), 'trailing command never executes while reviewBlocked is active');

  commands.close();
});

h.test('ScreenRtc injects bounded rolling task summary on reconnect and panel reopen while isolating distinct sessions', async () => {
  const memory = new CompanionScreenRollingMemory({ maxSummaryBytes: 1800 });

  // Cold session emits no custom context.
  assertEqual(memory.buildCustomContext('session-alpha'), '', 'cold session starts with empty customContext');

  // Record Turn 1 activity on session-alpha, including sensitive text that must be redacted.
  memory.recordUserInput('session-alpha', '整理桌面的 Q4-Budget-Draft.xlsx，注意 token=sk-secret1234567890abcdef 不要外泄');
  memory.recordAction(
    'session-alpha',
    { kind: 'open_app', payload: { app: 'Finder' } },
    { appName: 'Finder', windowTitle: 'Desktop', bundleId: 'com.apple.finder' },
  );
  memory.recordAction(
    'session-alpha',
    { kind: 'task', payload: { taskOp: 'activate', taskId: 'task-88', title: 'Clean up Q4-Budget-Draft.xlsx' } },
  );
  memory.recordAction(
    'session-alpha',
    { kind: 'type', payload: { text: 'TopSecretPassword!2027' } },
    { appName: 'Finder', windowTitle: 'Q4-Budget-Draft.xlsx', bundleId: 'com.apple.finder' },
  );
  memory.recordAction(
    'session-alpha',
    { kind: 'key', payload: { combo: 'command+s' } },
    { appName: 'Finder', windowTitle: 'Q4-Budget-Draft.xlsx', bundleId: 'com.apple.finder' },
  );
  memory.recordAssistantReply('session-alpha', '已在 Finder 选中 Q4-Budget-Draft.xlsx，下一步准备归档。');

  const alphaCustom = memory.buildCustomContext('session-alpha', {
    taskNotes: [
      { id: 'note-1', title: 'Target file', content: 'Move Q4-Budget-Draft.xlsx into Archive folder', updatedAtMs: 100 },
    ],
    foreground: { appName: 'Finder', windowTitle: 'Q4-Budget-Draft.xlsx', bundleId: 'com.apple.finder' },
  });

  assert(alphaCustom.includes('<task_notes task_id="task-88">'), 'injects structured task_notes block');
  assert(alphaCustom.includes('Q4-Budget-Draft.xlsx'), 'retains target filename in rolling summary');
  assert(alphaCustom.includes('open_app(Finder)'), 'retains target application action');
  assert(alphaCustom.includes('已在 Finder 选中 Q4-Budget-Draft.xlsx'), 'retains recent model reply point');
  assert(!alphaCustom.includes('TopSecretPassword!2027'), 'never retains raw typed text payload');
  assert(!alphaCustom.includes('sk-secret1234567890abcdef'), 'redacts secret tokens from user requests');
  assert(Buffer.byteLength(alphaCustom, 'utf8') <= 1800, 'rolling summary respects configured byte ceiling');

  // Distinct sessionId is strictly isolated.
  assertEqual(memory.buildCustomContext('session-beta'), '', 'new sessionId never inherits prior session summary');

  // UTF-8 boundary check on 32 KiB session context truncation with multi-byte CJK text.
  const hugeCjk = '屏幕协作连续上下文测试'.repeat(4000);
  const fullCtx = buildCompanionScreenSessionContext({
    screenPointsWidth: 1440,
    screenPointsHeight: 900,
    scaleFactor: 2,
    customContext: hugeCjk,
  });
  assert(Buffer.byteLength(fullCtx, 'utf8') <= 32768, 'session context never exceeds 32768 UTF-8 bytes');
  assert(!fullCtx.includes('\uFFFD'), 'UTF-8 truncation never splits multi-byte codepoints');

  // End-to-end ScreenRtc reservation + panel reopen negotiation test:
  // If an idle reservation was created BEFORE memory updated, ScreenRtc replaces the stale reservation
  // on activate() so the reopened/reconnected session negotiates with the updated rolling summary.
  const negotiatedContexts: Array<{ session: string; reserve: boolean; context: string }> = [];
  let peerReceive: ((row: Record<string, unknown>) => void) | undefined;
  const rtcMemory = new CompanionScreenRollingMemory();

  let videoPackets = 0;
  let videoFrames = 0;
  const rtc = new ScreenRtc({
    openChannel: receive => {
      peerReceive = receive;
      return {
        send: msg => {
          const cmd = msg as Record<string, unknown>;
          switch (cmd.action) {
            case 'prepare':
              queueMicrotask(() => receive({ type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n' }));
              break;
            case 'answer':
              queueMicrotask(() => {
                receive({ type: 'connected' });
                receive({ type: 'peer', payload: { type: 'session.created' } });
              });
              break;
            case 'statistics':
              receive({ type: 'statistics', videoPackets, videoFrames });
              break;
            case 'video':
              videoPackets += 1;
              videoFrames += 1;
              receive({ type: 'frame', accepted: true });
              break;
            case 'microphone':
              receive({ type: 'microphone', enabled: cmd.enabled });
              break;
            case 'send': {
              const payload = cmd.payload as Record<string, unknown> | undefined;
              receive({ type: 'submitted' });
              if (payload?.type === 'input.text.append' || payload?.type === 'computer.input') {
                queueMicrotask(() => {
                  receive({ type: 'peer', payload: { type: 'input.accepted', client_event_id: payload.event_id } });
                  receive({
                    type: 'peer',
                    payload: {
                      type: 'computer.commands',
                      batch_seq: 1,
                      submission_id: payload.submission_id,
                      updates: [
                        {
                          command_id: 'ink-1',
                          op: 'ready',
                          command: {
                            type: 'computer.ink',
                            tool: 'text1',
                            points: ['500,400'],
                            text: '已定位到 report-final.pdf',
                          },
                        },
                      ],
                    },
                  });
                });
              }
              break;
            }
          }
        },
        close: () => {},
      };
    },
    current: () => true,
    negotiate: async (sid, _offer, reserve) => {
      const customContext = rtcMemory.buildCustomContext(sid);
      const context = buildCompanionScreenSessionContext({
        screenPointsWidth: 1440,
        screenPointsHeight: 900,
        scaleFactor: 2,
        ...(customContext ? { customContext } : {}),
      });
      negotiatedContexts.push({ session: sid, reserve, context });
      return { sdp: 'v=0\r\na=answer\r\n', cacheExpiresAtMs: Date.now() + 60_000 };
    },
    subscribe: (_sid, send) => {
      void send('frame-ticket-1');
      return () => {};
    },
    execute: async (sid, action) => {
      rtcMemory.recordAction(sid, action, { appName: 'Preview', windowTitle: 'report-final.pdf' });
      return { ok: true };
    },
    microphone: async () => true,
    review: () => new VoiceReview('/nonexistent/speech-helper', 'zh-CN', () => false, () => {}, () => {}),
    label: () => {},
    onAssistantReply: (sid, text) => rtcMemory.recordAssistantReply(sid, text),
    contextRevision: sid => rtcMemory.getRevision(sid),
    telemetry: () => {},
    trace: () => {},
  });

  // 1) Prewarm an idle reservation while session-1 has empty history.
  rtc.reserve('session-1');
  await sleep(30);
  assertEqual(negotiatedContexts.length, 1, 'initial cold reservation negotiated');
  assert(!negotiatedContexts[0]!.context.includes('Recent session summary'), 'cold reservation has only screen header');
  assert(Boolean(peerReceive), 'voice peer channel opened');

  // 2) Session-1 records user request + action while panel prepares to submit -> stale reservation is replaced!
  rtcMemory.recordUserInput('session-1', '帮我检查 Preview 里的 report-final.pdf');
  rtcMemory.recordAction(
    'session-1',
    { kind: 'focus_app', payload: { app: 'Preview' } },
    { appName: 'Preview', windowTitle: 'report-final.pdf' },
  );
  assertEqual(rtc.hasValidReservation('session-1'), false, 'reservation predating memory update is marked stale');

  await rtc.submit('session-1', '继续检查第二页', new AbortController().signal, 'sub-reopen-1');
  await sleep(50);

  assertEqual(negotiatedContexts.length, 2, 'stale reservation replaced by fresh negotiation with rolling context');
  assert(negotiatedContexts[1]!.context.includes('report-final.pdf'), 'fresh negotiation includes target document');
  assert(negotiatedContexts[1]!.context.includes('focus_app(Preview)'), 'fresh negotiation includes recent desktop action');

  // 3) Simulate panel close + reopen on the same session-1: ink-reply from Turn 2 is now in rolling memory!
  rtc.stop();
  rtc.reserve('session-1');
  await sleep(30);
  assertEqual(negotiatedContexts.length, 3, 'post-hide reservation negotiated for reopened panel');
  assert(
    negotiatedContexts[2]!.context.includes('已定位到 report-final.pdf'),
    'reopened reservation carries ink-reply summary from previous turn',
  );
  rtc.stop();
});


h.test('Immediate cross-turn text clearing, unified 11-level label platter styles, answerPanel suppression, default 2pt pen width, and annotation dismissal/window notices', async () => {
  assertEqual(DEFAULT_INK_STROKE_WIDTH_PT, 2, 'default pen stroke width is 2.0 pt');
  assertEqual(DRAWING_LABEL_TEXT_STYLES.length, 11, '11 canonical typography levels are supported');
  assertEqual(
    shouldSuppressCompanionNativeReplyText({ text: 'Floating reply', isCompanionSession: true, companionActive: false }),
    true,
    'Screen Companion session suppresses top-right dark answerPanel',
  );
  assertEqual(
    shouldSuppressCompanionNativeReplyText({ text: 'Floating reply', isCompanionSession: false, companionActive: true }),
    true,
    'Active Screen Companion mode suppresses top-right dark answerPanel',
  );
  assertEqual(
    shouldSuppressCompanionNativeReplyText({ text: 'Quick input reply', isCompanionSession: false, companionActive: false }),
    false,
    'Standalone quick-input voice keeps native reply panel',
  );

  const overlayCalls: Array<Record<string, unknown>> = [];
  const layers = new CompanionGuideLayers(
    {
      guide: async payload => {
        overlayCalls.push(payload);
        const items = Array.isArray(payload.items) ? payload.items : [];
        return { ok: true, visible: payload.visible === true && items.length > 0 };
      },
    },
    () => {},
  );
  const receipts: Array<Record<string, unknown>> = [];
  const commands = new ScreenCommands({
    label: () => {},
    execute: async action => {
      if (action.kind !== 'guide') return true;
      const items = Array.isArray(action.payload.items) ? (action.payload.items as Array<Record<string, unknown>>) : [];
      const mapped = items.map(it => ({
        ...it,
        kind: it.shape === 'ink_platter' || it.shape === 'label' ? 'ink_platter' : String(it.shape ?? 'stroke'),
      }));
      await layers.apply('sess-fade', action.payload as Record<string, unknown>, mapped, (x, y) => ({ x: Number(x), y: Number(y) }), new AbortController().signal);
      return true;
    },
    send: payload => receipts.push(payload),
    hangup: () => {},
  });

  // Turn 1: draw a permanent pen stroke (default 2.0 pt) + a computer.label across all 11 typography levels
  commands.handle({
    type: 'computer.commands',
    batch_seq: 1,
    updates: [
      { command_id: 'pen_default', op: 'ready', command: { type: 'computer.ink', tool: 'pen', points: ['120,140', '280,140'] } },
      ...DRAWING_LABEL_TEXT_STYLES.map((styleName, idx) => ({
        command_id: `lbl_${styleName}`,
        op: 'ready',
        command: {
          type: 'computer.label',
          at: [320, 120 + idx * 36],
          text: `Level ${styleName}`,
          style: { text_style: styleName, emphasized: idx % 2 === 0 },
        },
      })),
    ],
  });
  await sleep(60);

  const lastTurn1Overlay = overlayCalls[overlayCalls.length - 1]!;
  const turn1Items = lastTurn1Overlay.items as Array<Record<string, unknown>>;
  assertEqual(turn1Items.length, 12, '1 pen stroke + 11 unified label platters coexist within Turn 1');
  const penLayer = turn1Items.find(it => it.id === 'pen_default')!;
  assertEqual(penLayer.width, 2, 'pen stroke defaults to 2.0 pt width');
  for (const styleName of DRAWING_LABEL_TEXT_STYLES) {
    const lbl = turn1Items.find(it => it.id === `lbl_${styleName}`)!;
    assertEqual(lbl.shape, 'ink_platter', `computer.label (${styleName}) converges to ink_platter`);
    assertEqual(lbl.textStyle, styleName, `computer.label preserves ${styleName} textStyle`);
    assertEqual(lbl.fontSizePx, undefined, `computer.label (${styleName}) resolves native macOS textStyle without hardcoded px override`);
  }

  // Open-mic input.accepted arrives for Turn 2, and Turn 2 performs NO text1/label at all -> Turn 1 labels clear IMMEDIATELY while pen stroke survives!
  const beforeAcceptCount = overlayCalls.length;
  commands.acceptSpokenInput('turn-2-no-text');
  await sleep(40);
  assertEqual(overlayCalls.length, beforeAcceptCount + 1, 'input.accepted immediately dispatches guide text clear without waiting for text1');
  const afterAcceptItems = overlayCalls[overlayCalls.length - 1]!.items as Array<Record<string, unknown>>;
  assertEqual(afterAcceptItems.length, 1, 'all 11 Turn 1 label platters are cleared immediately while permanent pen stroke survives');
  assertEqual(afterAcceptItems[0]?.id, 'pen_default', 'permanent 2pt pen stroke remains after cross-turn text clear');

  // Barge-in interruption also clears committed text platters immediately
  commands.handle({
    type: 'computer.commands',
    batch_seq: 2,
    updates: [
      { command_id: 'lbl_barge', op: 'ready', command: { type: 'computer.label', at: [400, 260], text: 'Temporary hint', style: 'headline' } },
    ],
  });
  await sleep(40);
  assertEqual((overlayCalls[overlayCalls.length - 1]!.items as unknown[]).length, 2, 'pen + headline label present before barge-in');
  commands.interruptPendingForNewInput();
  await sleep(40);
  const afterBargeItems = overlayCalls[overlayCalls.length - 1]!.items as Array<Record<string, unknown>>;
  assertEqual(afterBargeItems.length, 1, 'interruptBargeIn immediately clears committed label platter while keeping pen stroke');

  // Plain left-click dismiss attaches "\nDismissed annotation." to the next command receipt output
  receipts.length = 0;
  commands.noteAnnotationDismissed('pen_default');
  commands.handle({
    type: 'computer.commands',
    batch_seq: 3,
    updates: [
      { command_id: 'move_after_dismiss', op: 'ready', command: { type: 'computer.move', at: [200, 200] } },
    ],
  });
  await sleep(30);
  const dismissResult = (receipts[0]?.results as Array<Record<string, unknown>>)?.[0];
  assertEqual(dismissResult?.status, 'succeeded', 'command after dismiss succeeds');
  assertEqual(dismissResult?.output, '\nDismissed annotation.', 'receipt carries exact dismissed annotation notice');

  // Window move/resize/close invalidation attaches "Annotation changed. Check a fresh picture before clicking."
  receipts.length = 0;
  commands.noteAnnotationWindowChanged('pen_default');
  commands.handle({
    type: 'computer.commands',
    batch_seq: 4,
    updates: [
      { command_id: 'move_after_win_change', op: 'ready', command: { type: 'computer.move', at: [240, 240] } },
    ],
  });
  await sleep(30);
  const winChangeResult = (receipts[0]?.results as Array<Record<string, unknown>>)?.[0];
  assertEqual(
    winChangeResult?.output,
    'Annotation changed. Check a fresh picture before clicking.',
    'receipt carries exact window-change invalidation notice',
  );
  commands.close();
});

h.test('Native overlay enforces 16pt interactive glass, 12x6 and 16x8 platter padding, 12pt island gap, 20x20 hover close button, plain left-click dismiss, and 24pt window invalidation', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) return;

  const events: Array<Record<string, unknown>> = [];
  const client = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
    onOverlayAction: ev => events.push(ev as unknown as Record<string, unknown>),
  });
  const call = (method: string, args: Record<string, unknown>, s: number) =>
    client.request(req(method, args, s), AbortSignal.timeout(8_000)) as Promise<Record<string, unknown>>;
  let seq = 1;
  try {
    await client.initialize();
    // 1. Show island capsule and verify >= 12pt clearance + 16pt interactive glass + 12x6 single-line / 16x8 multi-line padding
    const islandRes = await call('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      language: 'zh',
      theme: 'dark',
      animate: false,
    }, seq++);
    assertEqual(islandRes.ok, true, 'island shown for clearance check');

    const guideRes = await call('overlayGuide', {
      visible: true,
      animate: false,
      testWindowSnapshot: [
        { windowId: 4101, x: 100, y: 100, width: 900, height: 700 },
      ],
      items: [
        {
          id: 'single_line_platter',
          kind: 'ink_platter',
          x: 340,
          y: 260,
          label: '点击这里继续',
          textStyle: 'headline',
          emphasized: true,
          backgroundMode: 'system',
        },
        {
          id: 'multi_line_platter',
          kind: 'ink_platter',
          x: 340,
          y: 380,
          label: '第一行引导说明：请先核对右上角分支名称，确认无误后再点击合并按钮完成提交。',
          textStyle: 'body',
          backgroundMode: 'system',
        },
        {
          id: 'pure_ink_box',
          kind: 'box',
          x: 620,
          y: 250,
          width: 140,
          height: 64,
          color: '#0A84FF',
        },
      ],
    }, seq++);
    assertEqual(guideRes.ok, true, 'overlayGuide rendered platters and pure ink cluster');

    const inspect1 = await call('overlayGuide', { inspectLivePlatters: true }, seq++);
    assertEqual(inspect1.windowTrackingActive, true, '64ms window tracking timer is active while annotations are visible');
    assertEqual(inspect1.inkCount, 1, 'pure graphic ink cluster is registered for hover/click/window tracking');
    const frames = inspect1.platterFrames as Array<Record<string, unknown>>;
    const singleFrame = frames.find(f => f.id === 'single_line_platter')!;
    const multiFrame = frames.find(f => f.id === 'multi_line_platter')!;
    assertEqual(singleFrame.cornerRadius, 16, 'platter corner radius is 16.0 pt');
    assertEqual(singleFrame.hPad, 12, 'single-line horizontal padding is 12 pt');
    assertEqual(singleFrame.vPad, 6, 'single-line vertical padding is 6 pt');
    assertEqual(multiFrame.hPad, 16, 'multi-line horizontal padding is 16 pt');
    assertEqual(multiFrame.vPad, 8, 'multi-line vertical padding is 8 pt');
    if (singleFrame.usesGlassEffect === true) {
      assertEqual(singleFrame.effectInteractive, true, 'NSGlassEffectView enables effectIsInteractive');
    }

    // 2. Hover over single-line platter AND pure graphic ink cluster -> 20x20 glass close button appears with 1.0s exit delay
    const hoverPlatter = await call('overlayGuide', {
      testHoverAt: {
        x: Number(singleFrame.cardX) + 16,
        y: Number(singleFrame.cardY) + 12,
      },
      animate: true,
    }, seq++);
    assertEqual((hoverPlatter.hoveredCloseIds as string[]).includes('single_line_platter'), true, 'hovering platter reveals close button');
    assertEqual(hoverPlatter.closeButtonWidth, 20, 'close button width is 20 pt');
    assertEqual(hoverPlatter.closeButtonHeight, 20, 'close button height is 20 pt');

    const hoverInk = await call('overlayGuide', {
      testHoverAt: { x: 660, y: 270 },
      animate: true,
    }, seq++);
    assertEqual((hoverInk.hoveredCloseIds as string[]).includes('pure_ink_box'), true, 'hovering pure ink cluster reveals 20x20 close button');
    // Because of the 1.0s exit delay, single_line_platter close button remains visible right after moving pointer away!
    assertEqual((hoverInk.hoveredCloseIds as string[]).includes('single_line_platter'), true, 'platter close button stays visible during 1.0s pointer-exit delay');

    // 3. Plain left-click inside single_line_platter immediately dismisses it and emits dismissPlatter event
    events.length = 0;
    const clickRes = await call('overlayGuide', {
      testPlainLeftClickAt: {
        x: Number(singleFrame.cardX) + 18,
        y: Number(singleFrame.cardY) + 12,
      },
      animate: false,
    }, seq++);
    assertEqual(JSON.stringify(clickRes.dismissedIds), JSON.stringify(['single_line_platter']), 'plain left-click dismisses hit platter');
    await sleep(25);
    assert(
      events.some(e => e.surface === 'guide' && e.action === 'dismissPlatter' && e.requestId === 'single_line_platter'),
      'plain left-click emits dismissPlatter overlayAction to host',
    );

    // 4. Window move < 24.0 pt (18 pt) keeps remaining platter + ink box visible; move >= 24.0 pt (28 pt) invalidates & fades both!
    const pollSmallMove = await call('overlayGuide', {
      testWindowSnapshot: [
        { windowId: 4101, x: 118, y: 110, width: 900, height: 700 },
      ],
      testPollWindowTracking: true,
      animate: false,
    }, seq++);
    assertEqual((pollSmallMove.invalidatedIds as string[]).length, 0, 'window movement < 24pt does not prematurely dismiss annotations');
    assertEqual(pollSmallMove.platterCount, 1, 'multi_line_platter remains visible after 18pt drift');
    assertEqual(pollSmallMove.inkCount, 1, 'pure_ink_box remains visible after 18pt drift');

    events.length = 0;
    const pollLargeMove = await call('overlayGuide', {
      testWindowSnapshot: [
        { windowId: 4101, x: 132, y: 100, width: 900, height: 700 },
      ],
      testPollWindowTracking: true,
      animate: false,
    }, seq++);
    const invalidated = (pollLargeMove.invalidatedIds as string[]).sort();
    assertEqual(JSON.stringify(invalidated), JSON.stringify(['multi_line_platter', 'pure_ink_box']), 'window move >= 24pt invalidates attached platter and ink cluster');
    assertEqual(pollLargeMove.visible, false, 'guide overlay hides once all invalidated annotations fade out');
    await sleep(25);
    assert(
      events.some(e => e.surface === 'guide' && e.action === 'annotationWindowChanged'),
      'window invalidation emits annotationWindowChanged overlayAction to host',
    );
  } finally {
    await call('overlayGuide', { visible: false, clear: true, testWindowSnapshot: [] }, seq++).catch(() => {});
    await call('overlayCompanionIsland', { visible: false }, seq++).catch(() => {});
    await client.close();
  }
});

void h.finish(join(__dirname, 'screen-companion-protocol-results.json'), 'screen-companion-protocol').then(code => {
  process.exitCode = code;
});
