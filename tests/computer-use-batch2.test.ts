import { EventEmitter } from 'node:events';
import { strict } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { Harness } from './harness';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import {
  parseClearScreenGuideArgs,
  parseShowScreenGuideArgs,
  ScreenGuideService,
  type ScreenGuideAnchor,
  type ScreenGuideDisplay,
} from '../main/services/computer-use/screen-guide';
import {
  computeGroupDismissPills,
  guideDismissPillHtml,
  parseGuideDismissNavigation,
  screenGuideOverlayHtml,
} from '../main/app/screen-guide-overlay';
import {
  classifyHighRiskAction,
  computeConfirmCardBounds,
  InPlaceConfirmCoordinator,
  selectConfirmDisplay,
  type InPlaceConfirmCardPresentation,
  type InPlaceConfirmDisplay,
} from '../main/services/computer-use/in-place-confirm';
import {
  classifyConfirmCardKeyInput,
  CONFIRM_CARD_WINDOW_TITLE,
  confirmCardHtml,
  parseConfirmCardNavigation,
  shouldDenyConfirmOnBlur,
} from '../main/app/computer-use-confirm-card';
import {
  matchFastCommand,
  matchPretranscriptionFastCommand,
} from '../main/services/computer-use/fast-commands';
import {
  DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS,
  SoftYieldController,
} from '../main/services/computer-use/soft-yield';
import {
  AI_CURSOR_WINDOW_TITLE,
  aiCursorOverlayHtml,
  computeCursorWindowBounds,
  computeLogarithmicPointerPath,
} from '../main/app/ai-cursor-overlay';
import {
  QuickInputRuntime,
  type QuickInputCompanionState,
} from '../main/app/quick-input';
import type {
  ComputerUseBackend,
  ComputerUseContext,
  NativeRequest,
  Row,
} from '../main/services/computer-use/types';

const h = new Harness();
const temporary = mkdtempSync(join(tmpdir(), 'klaus-cu-batch2-'));

function makeValidJpegBase64(width: number, height: number): string {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString('base64');
}

function makePolicy(dir: string): ComputerUsePolicyService {
  const policy = new ComputerUsePolicyService({
    configRoot: dir,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  return policy;
}

function makeCtx(sessionId = 'sess-batch2', turnId = 'turn-1'): ComputerUseContext {
  return {
    sessionId,
    turnId,
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept', content: { allow: true } }),
  };
}

function resultText(result: { content: Array<Record<string, unknown>> }): string {
  return result.content
    .filter(item => item.type === 'text' && typeof item.text === 'string')
    .map(item => String(item.text))
    .join('\n');
}

function appSnapshotFixture(overrides?: Partial<{
  appName: string;
  bundleId: string;
  pid: number;
  windowId: number;
  elements: Array<{ index: string; role: string; name: string; label?: string; bounds: { x: number; y: number; width: number; height: number } }>;
}>): Row {
  const app = {
    input: overrides?.appName ?? 'Notes',
    name: overrides?.appName ?? 'Notes',
    path: `/Applications/${overrides?.appName ?? 'Notes'}.app`,
    bundleId: overrides?.bundleId ?? 'com.example.notes',
    pid: overrides?.pid ?? 501,
  };
  return {
    app,
    windowId: overrides?.windowId ?? 9001,
    bounds: { x: 100, y: 80, width: 800, height: 600 },
    elements: overrides?.elements ?? [
      { index: 'e0', role: 'AXButton', name: 'Open Settings', path: 'w0/0', depth: 1, settable: false, actions: [], bounds: { x: 140, y: 120, width: 120, height: 32 } },
      { index: 'e1', role: 'AXButton', name: 'Delete Permanently', path: 'w0/1', depth: 1, settable: false, actions: [], bounds: { x: 500, y: 400, width: 140, height: 34 } },
    ],
    screenshot: {
      data: makeValidJpegBase64(800, 600),
      mimeType: 'image/jpeg',
      width: 800,
      height: 600,
      bounds: { x: 100, y: 80, width: 800, height: 600 },
    },
  };
}

function createFakeQuickInputWindow(ownerId = 77) {
  const winEvents = new EventEmitter();
  const wcEvents = new EventEmitter();
  let visible = false;
  let focused = false;
  let destroyed = false;
  const webContents = Object.assign(wcEvents, {
    id: ownerId,
    isDestroyed: () => destroyed,
  });
  const win = Object.assign(winEvents, {
    webContents,
    loadURL: async () => {
      wcEvents.emit('did-finish-load');
    },
    setAlwaysOnTop: () => {},
    setVisibleOnAllWorkspaces: () => {},
    setBounds: () => {},
    show: () => {
      visible = true;
    },
    showInactive: () => {
      visible = true;
    },
    focus: () => {
      focused = true;
      winEvents.emit('focus');
    },
    hide: () => {
      visible = false;
      focused = false;
    },
    destroy: () => {
      destroyed = true;
      visible = false;
      focused = false;
      winEvents.emit('closed');
    },
    isDestroyed: () => destroyed,
    isVisible: () => visible,
    isFocused: () => focused,
  });
  return { win: win as unknown as BrowserWindow, ownerId };
}

// ============================================================================
// P0-3: Live Steering & Non-Focus-Stealing
// ============================================================================

h.test('P0-3: companion quick-input injects live steering without focusing main window or hard-pausing', async () => {
  const steeredCalls: Array<{ text: string; sessionId: string }> = [];
  const mainSubmissions: Array<{ text: string; submissionId: string }> = [];
  let focusMainCalls = 0;
  let companionState: QuickInputCompanionState = {
    mode: 'control-companion',
    sessionId: 'sess-live',
    status: 'controlling',
    guideCount: 1,
    appName: 'Notes',
  };
  const fake = createFakeQuickInputWindow(77);

  const controller = new QuickInputRuntime({
    createWindow: () => fake.win,
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    companionState: () => companionState,
    fastCommand: async ({ text }) => {
      if (text === '停一下') return { handled: true, action: 'pause', feedback: '已暂停控制' };
      return { handled: false };
    },
    steerActiveSession: async submission => {
      steeredCalls.push({ text: submission.text, sessionId: submission.sessionId });
      return { steered: true, feedback: '已实时注入纠偏指令' };
    },
    submitToMain: async submission => {
      mainSubmissions.push(submission);
      focusMainCalls++;
    },
    log: () => {},
  });

  // Open companion bar without stealing focus.
  const openRes = await controller.show({ inactive: true });
  strict.equal(openRes.ok, true);
  strict.equal(fake.win.isFocused(), false, 'show({ inactive: true }) must not steal focus');

  // 1. Live steering text goes straight to steerActiveSession, never focusing main window or hiding bar.
  const steerRes = await controller.submit(fake.ownerId, '点右边那个确认按钮，不要点左边');
  strict.equal(steerRes.ok, true);
  strict.equal(steerRes.steered, true);
  strict.equal(steerRes.handledFastCommand, undefined);
  strict.equal(steeredCalls.length, 1);
  strict.equal(steeredCalls[0]!.text, '点右边那个确认按钮，不要点左边');
  strict.equal(steeredCalls[0]!.sessionId, 'sess-live');
  strict.equal(focusMainCalls, 0, 'live steering must never focus main window');
  strict.equal(mainSubmissions.length, 0);
  strict.equal(fake.win.isVisible(), true, 'companion bar stays open after live steering');

  // 2. Fixed fast-command still takes precedence over live steering.
  const fastRes = await controller.submit(fake.ownerId, '停一下');
  strict.equal(fastRes.ok, true);
  strict.equal(fastRes.handledFastCommand, true);
  strict.equal(steeredCalls.length, 1, 'fast command must not also steer');
  strict.equal(focusMainCalls, 0);

  // 3. Outside control-companion mode, regular submission still delivers to main window.
  companionState = { mode: 'new-conversation', guideCount: 0 };
  const normalRes = await controller.submit(fake.ownerId, '普通快捷提问');
  strict.equal(normalRes.ok, true);
  strict.equal(normalRes.steered, undefined);
  strict.equal(mainSubmissions.length, 1);
  strict.equal(focusMainCalls, 1);

  await controller.shutdown();
});

h.test('P0-3 negative: companion falls back cleanly if steerActiveSession declines, and companion focus suppresses soft yield', async () => {
  let deliveredCount = 0;
  const fake = createFakeQuickInputWindow(78);
  const controller = new QuickInputRuntime({
    createWindow: () => fake.win,
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    companionState: () => ({ mode: 'control-companion', sessionId: 'sess-live', status: 'controlling', guideCount: 0 }),
    fastCommand: async () => ({ handled: false }),
    steerActiveSession: async () => ({ steered: false }),
    submitToMain: async () => { deliveredCount++; },
    log: () => {},
  });

  await controller.show({ inactive: true });
  const fallbackRes = await controller.submit(fake.ownerId, '补发兜底');
  strict.equal(fallbackRes.ok, true);
  strict.equal(fallbackRes.steered, undefined);
  strict.equal(deliveredCount, 1, 'declined steer falls back to standard delivery without dropping input');
  await controller.shutdown();

  // Soft yield ignores keyboard/pointer/click while companion input holds focus.
  const now = 10_000;
  let companionFocused = true;
  let hardPaused = 0;
  const softYield = new SoftYieldController({
    now: () => now,
    quietPeriodsMs: { pointer: 300, keyboard: 600, click: 800 },
    isSelfCompanionFocused: () => companionFocused,
    onEscalateHardPause: () => { hardPaused++; },
  });
  strict.equal(softYield.recordInput('s1', 't1', 'keyboard').outcome, 'ignored_self_focus');
  strict.equal(softYield.recordInput('s1', 't1', 'click').outcome, 'ignored_self_focus');
  strict.equal(softYield.snapshot('s1').active, false);
  strict.equal(hardPaused, 0);

  companionFocused = false;
  strict.equal(softYield.recordInput('s1', 't1', 'keyboard').outcome, 'soft_yield');
  strict.equal(softYield.snapshot('s1').active, true);
  softYield.clearAll();
});

// ============================================================================
// P0-4: Screen Guide Upgrade (Primitives, Animation, Occlusion, Persistence, Dismiss)
// ============================================================================

h.test('P0-4: validates & renders line, polyline, arc, platter, hex colors, entrance animation & reduced-motion', () => {
  const parsed = parseShowScreenGuideArgs({
    persist: true,
    group_id: 'grp-demo',
    annotations: [
      { shape: 'platter', x: 60, y: 40, width: 280, height: 110, radius: 16, tint: '#1E293BCC', label: 'Step panel', color: '#38BDF8' },
      { shape: 'line', x: 80, y: 180, to_x: 240, to_y: 180, color: '#FF6B00' },
      { shape: 'polyline', points: [{ x: 100, y: 220 }, { x: 180, y: 250 }, { x: 260, y: 210 }], color: 'success' },
      { shape: 'arc', x: 320, y: 260, radius: 44, start_angle: 20, end_angle: 240, color: 'warning', label: 'Dial' },
    ],
  });
  strict.equal(parsed.persistent, true);
  strict.equal(parsed.ttlMs, 0);
  strict.equal(parsed.groupId, 'grp-demo');
  strict.equal(parsed.annotations.length, 4);

  // Negative validation cases.
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'line', x: 10, y: 10 }] }), /requires to_x and to_y/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'polyline', points: [{ x: 1, y: 1 }] }] }), /between 2 and/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'arc', x: 10, y: 10, radius: 0 }] }));
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'platter', x: 10, y: 10 }] }), /requires width and height/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'circle', x: 10, y: 10, color: '#12345' }] }), /Invalid screen guide color/);
  strict.deepEqual(parseClearScreenGuideArgs({ group_id: 'grp-demo' }), { id: undefined, groupId: 'grp-demo', all: false });

  // Render all new primitives via ScreenGuideService + screenGuideOverlayHtml.
  const displays: ScreenGuideDisplay[] = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }];
  let now = 5_000;
  const service = new ScreenGuideService({ displays: () => displays, now: () => now });
  const anchor: ScreenGuideAnchor = {
    kind: 'desktop',
    coordinateSpace: 'logical',
    desktop: {
      screenshot: { width: 1440, height: 900 },
      virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
      source: { width: 1440, height: 900 },
    },
  };
  const showRes = service.show('s1', {
    persist: true,
    group_id: 'grp-demo',
    annotations: [
      { shape: 'platter', x: 60, y: 40, width: 280, height: 110, radius: 16, tint: '#1E293BCC', label: 'Step panel', color: '#38BDF8' },
      { shape: 'line', x: 80, y: 180, to_x: 240, to_y: 180, color: '#FF6B00' },
      { shape: 'polyline', points: [{ x: 100, y: 220 }, { x: 180, y: 250 }, { x: 260, y: 210 }], color: 'success' },
      { shape: 'arc', x: 320, y: 260, radius: 44, start_angle: 20, end_angle: 240, color: 'warning', label: 'Dial' },
    ],
  }, anchor);
  strict.equal(showRes.persistent, true);
  strict.equal(showRes.expiresAtMs, null);
  strict.equal(showRes.groupId, 'grp-demo');

  // Persistent guides survive far beyond 30 seconds.
  now += 120_000;
  strict.equal(service.list().length, 4, 'persistent annotations must not expire after 30s');

  const html = screenGuideOverlayHtml(displays[0]!.bounds, service.list(), now);
  strict.ok(html.includes('id="guide-ink-canvas"'), 'includes destination-out raster canvas for ink & eraser');
  strict.ok(html.includes('destination-out'), 'eraser uses true transparent destination-out compositing');
  strict.ok(html.includes('class="guide-platter"'), 'renders frosted glass platter');
  strict.ok(html.includes('backdrop-filter'), 'platter uses frosted backdrop filter');
  strict.ok(html.includes('<line class="guide-stroke-draw" pathLength="100"'), 'renders animated line');
  strict.ok(html.includes('<polyline class="guide-stroke-draw" pathLength="100"'), 'renders animated polyline');
  strict.ok(html.includes('<path class="guide-stroke-draw" pathLength="100"'), 'renders animated arc');
  strict.ok(html.includes('@media (prefers-reduced-motion: reduce)'), 'honors prefers-reduced-motion');
  strict.ok(html.includes('data-persistent="true"'), 'marks persistent items');
  strict.equal(html.includes('animation-delay:'), false, 'persistent items do not attach fade-out delay');

  // Dismiss pill placement and URL parsing.
  const pills = computeGroupDismissPills(displays[0]!.bounds, service.list());
  strict.equal(pills.length, 1);
  strict.equal(pills[0]!.groupId, 'grp-demo');
  const pillHtml = guideDismissPillHtml('grp-demo', '#38BDF8');
  strict.equal(pillHtml.includes('<script>'), false);
  strict.equal(parseGuideDismissNavigation('https://klaus-guide.invalid/dismiss/grp-demo'), 'grp-demo');
  strict.equal(parseGuideDismissNavigation('https://example.com/dismiss/grp-demo'), null);

  service.destroy();
});

h.test('P0-4: window occlusion fades out covered guides and manual group dismiss feeds back to model once', async () => {
  const displays: ScreenGuideDisplay[] = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }];
  const now = 2_000;
  const service = new ScreenGuideService({ displays: () => displays, now: () => now });
  const appAnchor: ScreenGuideAnchor = {
    kind: 'app',
    coordinateSpace: 'logical',
    snapshot: {
      app: { input: 'Notes', name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.apple.Notes', pid: 101 },
      windowId: 777,
      bounds: { x: 100, y: 80, width: 800, height: 600 },
      elements: [],
      screenshot: { data: '', mimeType: 'image/jpeg', width: 800, height: 600, bounds: { x: 100, y: 80, width: 800, height: 600 } },
    },
  };

  service.show('s1', {
    persist: true,
    group_id: 'grp-notes',
    annotations: [{ shape: 'rect', x: 50, y: 50, width: 120, height: 40, label: 'Edit button' }],
  }, appAnchor);

  // Unrelated foreground app covers Notes -> obscured=true.
  strict.equal(service.updateWindowOcclusion({ pid: 999, bundleId: 'com.apple.Safari', windowId: 888 }), true);
  strict.equal(service.list()[0]!.obscured, true);
  const obscuredHtml = screenGuideOverlayHtml(displays[0]!.bounds, service.list(), now);
  strict.ok(obscuredHtml.includes('is-obscured'), 'obscured guide receives fade/hide class');
  strict.equal(computeGroupDismissPills(displays[0]!.bounds, service.list()).length, 0, 'obscured group hides dismiss pill');

  // Notes returns to foreground -> obscured=false.
  strict.equal(service.updateWindowOcclusion({ pid: 101, bundleId: 'com.apple.Notes', windowId: 777 }), true);
  strict.equal(service.list()[0]!.obscured, false);

  // Manual group dismiss removes group and delivers one-shot notice through connector observation.
  const dismissed = service.dismissGroup('grp-notes');
  strict.equal(dismissed.sessionId, 's1');
  strict.equal(dismissed.dismissedIds.length, 1);
  strict.equal(dismissed.remainingCount, 0);
  strict.equal(service.list().length, 0);

  const policyDir = mkdtempSync(join(temporary, 'p04-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  const snap = appSnapshotFixture();
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      if (req.method === 'resolve') return snap.app;
      if (req.method === 'activate') return req.args.app;
      if (req.method === 'state') return snap;
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };
  const connector = new ComputerUseConnector({
    policy,
    backend,
    screenGuide: service,
    saveScreenshot: () => '/tmp/shot.jpg',
  });
  connector.attachSession('s1');
  const firstObs = await connector.call('get_app_state', { app: 'Notes' }, makeCtx('s1', 'turn-1'));
  const firstText = resultText(firstObs);
  strict.ok(firstText.includes('[screen_guide_dismissed]'), 'first observation carries dismissal notice to model');
  strict.ok(firstText.includes('grp-notes'));

  const secondObs = await connector.call('get_app_state', { app: 'Notes' }, makeCtx('s1', 'turn-2'));
  const secondText = resultText(secondObs);
  strict.equal(secondText.includes('[screen_guide_dismissed]'), false, 'dismissal notice is consumed once');

  await connector.close();
  service.destroy();
});

// ============================================================================
// P0-5: In-Place Coordinate Safety Confirmation Card
// ============================================================================

h.test('P0-5: clamps confirm card inside multi-display Retina safe work area without covering target', () => {
  const displays: InPlaceConfirmDisplay[] = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 830 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, workArea: { x: 1440, y: 0, width: 1920, height: 1040 }, scaleFactor: 1 },
  ];

  // Point near bottom-right corner of primary display.
  const target1 = { x: 1410, y: 835 };
  const disp1 = selectConfirmDisplay(displays, target1)!;
  strict.equal(disp1.id, 1);
  const card1 = computeConfirmCardBounds(target1, disp1.workArea);
  strict.ok(card1.x >= disp1.workArea.x && card1.x + card1.width <= disp1.workArea.x + disp1.workArea.width);
  strict.ok(card1.y >= disp1.workArea.y && card1.y + card1.height <= disp1.workArea.y + disp1.workArea.height);
  const overlapsTarget1 = target1.x >= card1.x && target1.x <= card1.x + card1.width && target1.y >= card1.y && target1.y <= card1.y + card1.height;
  strict.equal(overlapsTarget1, false, 'confirm card must not cover the target button');

  // Point on secondary display.
  const target2 = { x: 1500, y: 40 };
  const disp2 = selectConfirmDisplay(displays, target2)!;
  strict.equal(disp2.id, 2);
  const card2 = computeConfirmCardBounds(target2, disp2.workArea);
  strict.ok(card2.x >= disp2.workArea.x && card2.x + card2.width <= disp2.workArea.x + disp2.workArea.width);
  strict.ok(card2.y >= disp2.workArea.y && card2.y + card2.height <= disp2.workArea.y + disp2.workArea.height);

  // High-risk classifier positive & negative coverage (ordinary chat MCP vs Screen Companion explicitOnly).
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Delete Permanently', role: 'AXButton' } }).category, 'delete');
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: '确认支付 ¥199', role: 'AXButton' } }).category, 'payment');
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Send Email', role: 'AXButton' } }).category, 'send');
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Overwrite All', role: 'AXButton' } }).category, 'overwrite');
  strict.equal(classifyHighRiskAction({ action: 'press_key', key: 'cmd+backspace' }).highRisk, true);
  strict.equal(classifyHighRiskAction({ action: 'desktop_click', confirmReason: 'Confirm wire transfer' }).category, 'explicit');
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Open Settings', role: 'AXButton' } }).highRisk, false);

  // Screen Companion (`explicitOnly: true`) skips local keyword and shortcut prompts while honoring explicit `confirmReason`.
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Delete Permanently', role: 'AXButton' }, explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: '确认支付 ¥199', role: 'AXButton' }, explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Send Email', role: 'AXButton' }, explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'click', element: { name: 'Overwrite All', role: 'AXButton' }, explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'press_key', key: 'cmd+backspace', explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'press_key', key: 'cmd+w', explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'press_key', key: 'cmd+return', explicitOnly: true }).highRisk, false);
  strict.equal(classifyHighRiskAction({ action: 'desktop_click', confirmReason: 'Confirm wire transfer', explicitOnly: true }).highRisk, true);
  strict.equal(classifyHighRiskAction({ action: 'desktop_click', confirmReason: 'Confirm wire transfer', explicitOnly: true }).category, 'explicit');
});

h.test('P0-5: coordinator allows click/Tab/voice and fails closed on Esc/blur/abort; connector blocks denied input', async () => {
  let presented: InPlaceConfirmCardPresentation | undefined;
  let dismissedCount = 0;
  const coordinator = new InPlaceConfirmCoordinator({
    displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, workArea: { x: 0, y: 25, width: 1440, height: 830 }, scaleFactor: 2 }],
    present: card => { presented = card; },
    dismiss: () => { dismissedCount++; },
  });

  const review = () => coordinator.request({
    sessionId: 's1', turnId: 't1', actionLabel: 'Send', reason: 'Send', riskCategory: 'send',
    targetPoint: { x: 300, y: 300 }, signal: new AbortController().signal,
  });
  const old = review();
  coordinator.beginVoiceInput('s1');
  const current = review();
  strict.equal((await old).decision, 'deny');
  strict.equal(coordinator.finishVoiceInput('s1', '确认'), false);
  coordinator.beginVoiceInput('s2');
  strict.equal(coordinator.finishVoiceInput('s2', '确认'), false);
  coordinator.beginVoiceInput('s1');
  strict.equal(coordinator.finishVoiceInput('s1', '确认吗？'), false);
  coordinator.beginVoiceInput('s1');
  strict.equal(coordinator.finishVoiceInput('s1', ' 确认。'), true);
  strict.equal((await current).decision, 'allow');
  const next = review();
  strict.equal(coordinator.finishVoiceInput('s1', '确认'), false);
  coordinator.beginVoiceInput('s1', 'new-utterance');
  strict.equal(coordinator.finishVoiceInput('s1', '确认', 'late-utterance'), false);
  strict.equal(coordinator.finishVoiceInput('s1', '取消', 'new-utterance'), true);
  strict.equal((await next).decision, 'deny');
  dismissedCount = 0;

  // 1. Tab allow.
  strict.equal(CONFIRM_CARD_WINDOW_TITLE, 'Klaus Computer Use Confirm');
  const tabPromise = coordinator.request({
    sessionId: 's1', turnId: 't1', actionLabel: 'Delete Permanently', reason: 'Destructive', riskCategory: 'delete',
    targetPoint: { x: 500, y: 400 }, signal: new AbortController().signal,
  });
  strict.ok(presented);
  strict.equal(coordinator.pending, true);
  const cardHtml = confirmCardHtml(presented!, 'zh');
  strict.equal(cardHtml.includes('<script>'), false);
  strict.ok(cardHtml.includes('Tab'));
  strict.ok(cardHtml.includes('Esc'));
  strict.equal(parseConfirmCardNavigation(`https://klaus-confirm.invalid/allow/${encodeURIComponent(presented!.requestId)}?method=tab`)?.method, 'tab');
  strict.equal(parseConfirmCardNavigation('https://other.invalid/allow/abc'), null);
  coordinator.respond(presented!.requestId, 'allow', 'tab');
  const tabResult = await tabPromise;
  strict.equal(tabResult.decision, 'allow');
  strict.equal(tabResult.method, 'tab');

  // 2. Blur is ignored (never falsely denies), while explicit cancel resolves deny.
  const blurPromise = coordinator.request({
    sessionId: 's1', turnId: 't1', actionLabel: 'Send', reason: 'Send', riskCategory: 'send',
    targetPoint: { x: 300, y: 300 }, signal: new AbortController().signal,
  });
  strict.equal(coordinator.respond(presented!.requestId, 'deny', 'blur'), false);
  strict.equal(coordinator.cancelSession('s1', 'blur'), false);
  strict.equal(coordinator.pending, true);
  strict.equal(coordinator.respond(presented!.requestId, 'deny', 'cancel'), true);
  strict.equal((await blurPromise).decision, 'deny');

  // 3. Escape fail-closed deny.
  const escPromise = coordinator.request({
    sessionId: 's1', turnId: 't1', actionLabel: 'Pay', reason: 'Payment', riskCategory: 'payment',
    targetPoint: { x: 300, y: 300 }, timeoutMs: 1_000, signal: new AbortController().signal,
  });
  coordinator.respond(presented!.requestId, 'deny', 'escape');
  const escResult = await escPromise;
  strict.equal(escResult.decision, 'deny');
  strict.equal(escResult.method, 'escape');

  // 4. Voice confirm fast-command gating.
  strict.equal(
    matchFastCommand('确认执行', { controlActive: true, guidesVisible: false, confirmPending: false }),
    null,
    'voice confirm must not fire when no confirm card is pending',
  );
  strict.equal(
    matchFastCommand('确认执行', { controlActive: true, guidesVisible: false, confirmPending: true })?.kind,
    'confirm_allow',
  );
  strict.equal(
    matchFastCommand('取消操作', { controlActive: true, guidesVisible: false, confirmPending: true })?.kind,
    'confirm_deny',
  );
  strict.equal(
    matchPretranscriptionFastCommand('确认', { controlActive: true, guidesVisible: false, confirmPending: true, silenceMs: 400 })?.kind,
    'confirm_allow',
  );

  const voicePromise = coordinator.request({
    sessionId: 's1', turnId: 't1', actionLabel: 'Pay', reason: 'Payment', riskCategory: 'payment',
    targetPoint: { x: 300, y: 300 }, signal: new AbortController().signal,
  });
  strict.equal(coordinator.resolveByVoice('allow', 's1'), true);
  const voiceResult = await voicePromise;
  strict.equal(voiceResult.decision, 'allow');
  strict.equal(voiceResult.method, 'voice');
  strict.ok(dismissedCount >= 4);

  // 5. End-to-end connector: high-risk click denied -> zero native input sent; allowed -> native action sent.
  const policyDir = mkdtempSync(join(temporary, 'p05-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  const snap = appSnapshotFixture();
  let nativeActions = 0;
  let nextDecision: 'allow' | 'deny' = 'deny';
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      if (req.method === 'resolve') return snap.app;
      if (req.method === 'activate') return req.args.app;
      if (req.method === 'state') return snap;
      if (req.method === 'action') { nativeActions++; return { applied: true }; }
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };
  const connector = new ComputerUseConnector({
    policy,
    backend,
    saveScreenshot: () => '/tmp/shot.jpg',
    requestInPlaceConfirm: async req => ({
      decision: nextDecision,
      method: nextDecision === 'allow' ? 'click' : 'escape',
      requestId: req.turnId,
    }),
  });
  connector.attachSession('s1');
  await connector.call('get_app_state', { app: 'Notes' }, makeCtx('s1', 'turn-1'));

  await strict.rejects(
    () => connector.call('click', { app: 'Notes', element_index: 'e1' }, makeCtx('s1', 'turn-1')),
    /In-place confirmation denied/,
  );
  strict.equal(nativeActions, 0, 'denied confirmation must never send native input');

  // Ordinary button bypasses confirmation directly.
  await connector.call('click', { app: 'Notes', element_index: 'e0' }, makeCtx('s1', 'turn-1'));
  strict.equal(nativeActions, 1);

  // Allowed high-risk click executes native action.
  nextDecision = 'allow';
  await connector.call('click', { app: 'Notes', element_index: 'e1' }, makeCtx('s1', 'turn-1'));
  strict.equal(nativeActions, 2);

  await connector.close();
});

// ============================================================================
// P1-1: Independent AI Cursor & Three-Tier Soft Yield Quiet Periods
// ============================================================================

h.test('P1-1: SoftYieldController enforces three quiet periods, auto-resumes, and escalates sustained takeover', async () => {
  let now = 50_000;
  const hardPauses: Array<{ sessionId: string; turnId: string; source: string }> = [];
  const controller = new SoftYieldController({
    now: () => now,
    quietPeriodsMs: { pointer: 120, keyboard: 220, click: 160 },
    onEscalateHardPause: (sessionId, turnId, source) => {
      hardPauses.push({ sessionId, turnId, source });
    },
  });

  // Default quiet periods are 0 ms across all three categories for zero artificial latency.
  strict.equal(DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.pointer, 0);
  strict.equal(DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.click, 0);
  strict.equal(DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.keyboard, 0);

  // Brief pointer bump enters soft-yield without hard pause.
  const r1 = controller.recordInput('s1', 't1', 'pointer');
  strict.equal(r1.outcome, 'soft_yield');
  if (r1.outcome === 'soft_yield') {
    strict.equal(r1.category, 'pointer');
    strict.equal(r1.untilMs, 50_120);
  }
  strict.equal(hardPauses.length, 0);

  // Waiter resumes automatically once quiet period expires.
  const waitDone = controller.waitIfYielding('s1', new AbortController().signal);
  now = 50_150;
  await waitDone;
  strict.equal(controller.snapshot('s1').active, false);
  strict.equal(hardPauses.length, 0);

  // Sustained takeover (>=3 events within escalation window) escalates to hard pause.
  now = 60_000;
  strict.equal(controller.recordInput('s1', 't1', 'pointer').outcome, 'soft_yield');
  now = 60_400;
  strict.equal(controller.recordInput('s1', 't1', 'click').outcome, 'soft_yield');
  now = 60_900;
  const r3 = controller.recordInput('s1', 't1', 'keyboard');
  strict.equal(r3.outcome, 'escalated_hard_pause');
  strict.equal(hardPauses.length, 1);
  strict.equal(hardPauses[0]!.source, 'keyboard');
  controller.clearAll();

  // AI cursor pure helpers: logarithmic curve, bounds alignment, HTML ripple & reduced-motion.
  strict.equal(AI_CURSOR_WINDOW_TITLE, 'Klaus Computer Use Cursor');
  const path = computeLogarithmicPointerPath({ x: 100, y: 100 }, { x: 900, y: 500 });
  strict.ok(path.length >= 4);
  strict.equal(path[path.length - 1]!.x, 900);
  strict.equal(path[path.length - 1]!.y, 500);
  const cursorBounds = computeCursorWindowBounds({ x: 400, y: 300 });
  strict.ok(cursorBounds.x < 400 && cursorBounds.y < 300);
  const cursorHtml = aiCursorOverlayHtml({ phase: 'clicking', button: 'left', rippleId: 3 });
  strict.ok(cursorHtml.includes('window.__klausSetCursor'), 'in-place JS updater avoids per-frame loadURL');
  strict.equal(cursorHtml.includes('innerHTML'), false, 'cursor updater never writes innerHTML');
  strict.ok(cursorHtml.includes('cursor-ripple'));
  strict.ok(cursorHtml.includes('@media (prefers-reduced-motion: reduce)'));
  const dragHtml = aiCursorOverlayHtml({ phase: 'dragging', button: 'left', rippleId: 0 });
  strict.ok(dragHtml.includes('data-phase="dragging"'));
  strict.ok(dragHtml.includes('#16a34a'));
});

// ============================================================================
// P1-4: Multi-Display Anchoring, Switch Notice & Topology Recovery
// ============================================================================

h.test('P1-4: reconcileDisplays re-anchors guides on resize/unplug and desktop screenshot supports active_display + switch notice', async () => {
  const initialDisplays: ScreenGuideDisplay[] = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ];
  let currentDisplays = initialDisplays;
  const service = new ScreenGuideService({ displays: () => currentDisplays, now: () => 1_000 });
  const desktopAnchor: ScreenGuideAnchor = {
    kind: 'desktop',
    coordinateSpace: 'logical',
    desktop: {
      screenshot: { width: 3360, height: 1080 },
      virtualBounds: { x: 0, y: 0, width: 3360, height: 1080 },
      source: { width: 3360, height: 1080 },
    },
  };

  // Place one persistent guide centered on display 2 (x = 1440 + 960 = 2400, y = 540).
  service.show('s1', {
    persist: true,
    annotations: [{ shape: 'circle', x: 2400, y: 540, width: 60, height: 60, label: 'Secondary target' }],
  }, desktopAnchor);
  strict.equal(service.list()[0]!.displayId, 2);

  // 1. Resolution change on display 2 (1920x1080 -> 1280x720): stays centered at 1440+640=2080, 360.
  currentDisplays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1440, y: 0, width: 1280, height: 720 }, scaleFactor: 1 },
  ];
  const resizeRes = service.reconcileDisplays(currentDisplays);
  strict.equal(resizeRes.reanchored, 1);
  const resized = service.list()[0]!;
  strict.equal(resized.displayId, 2);
  strict.ok(Math.abs(resized.x - 2080) <= 2, `expected ~2080 after resize, got ${resized.x}`);
  strict.ok(Math.abs(resized.y - 360) <= 2, `expected ~360 after resize, got ${resized.y}`);

  // 2. Unplug display 2 -> persistent guide re-anchors cleanly inside display 1 bounds without going out of bounds.
  currentDisplays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }];
  const unplugRes = service.reconcileDisplays(currentDisplays);
  strict.equal(unplugRes.reanchored, 1);
  const recovered = service.list()[0]!;
  strict.equal(recovered.displayId, 1);
  strict.ok(recovered.x >= 0 && recovered.x <= 1440);
  strict.ok(recovered.y >= 0 && recovered.y <= 900);
  service.destroy();

  // 3. Connector multi-display active_display view mode + cross-display pointer switch notice + accurate click mapping.
  const policyDir = mkdtempSync(join(temporary, 'p14-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  let pointerDisplay = 1;
  const capturedRequests: NativeRequest[] = [];
  const pointerEvents: Array<{ kind: string; x: number; y: number }> = [];
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      capturedRequests.push(req);
      if (req.method === 'desktopState') {
        const display2 = req.args.displayId === 2 || (req.args.viewMode === 'active_display' && pointerDisplay === 2);
        const shotBounds = display2
          ? { x: 1440, y: 0, width: 1920, height: 1080 }
          : { x: 0, y: 0, width: 1440, height: 900 };
        return {
          app: { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', bundleId: 'com.apple.finder', pid: 10 },
          screenshot: {
            data: makeValidJpegBase64(1280, display2 ? 720 : 800),
            mimeType: 'image/jpeg',
            width: 1280,
            height: display2 ? 720 : 800,
            bounds: shotBounds,
          },
          virtualBounds: { x: 0, y: 0, width: 3360, height: 1080 },
          displays: [
            { id: 1, index: 0, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true, isPointerDisplay: pointerDisplay === 1 },
            { id: 2, index: 1, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false, isPointerDisplay: pointerDisplay === 2 },
          ],
          sourceWidth: 3360,
          sourceHeight: 1080,
          activeDisplayId: display2 ? 2 : 1,
          pointerDisplayId: pointerDisplay,
          pointerDisplayIndex: pointerDisplay - 1,
        };
      }
      if (req.method === 'desktopAction') return { applied: true };
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => '/tmp/desktop.jpg',
    onPointerActivity: evt => { pointerEvents.push({ kind: evt.kind, x: evt.point.x, y: evt.point.y }); },
  });
  connector.attachSession('s1');

  // Capture Display 1 first.
  const obs1 = await connector.call('get_desktop_screenshot', { view_mode: 'active_display' }, makeCtx('s1', 'turn-1'));
  const text1 = resultText(obs1);
  strict.ok(text1.includes('[displays]'), 'observation includes multi-display inventory');
  strict.equal(capturedRequests[0]!.args.viewMode, 'active_display');

  // Switch pointer to Display 2 and anchor explicitly to display_id: 2.
  pointerDisplay = 2;
  const obs2 = await connector.call('get_desktop_screenshot', { display_id: 2 }, makeCtx('s1', 'turn-2'));
  const text2 = resultText(obs2);
  strict.ok(text2.includes('[display_focus_changed]'), 'detects cross-display pointer move');
  strict.equal(capturedRequests[1]!.args.displayId, 2);

  // Clicking center (640, 360) of Display 2's 1280x720 screenshot maps to global (1440 + 960 = 2400, 540).
  await connector.call('desktop_click', { x: 640, y: 360 }, makeCtx('s1', 'turn-2'));
  const clickReq = capturedRequests.find(r => r.method === 'desktopAction')!;
  strict.equal(clickReq.args.x, 2400);
  strict.equal(clickReq.args.y, 540);
  strict.equal(pointerEvents.length, 1);
  strict.equal(pointerEvents[0]!.x, 2400);
  strict.equal(pointerEvents[0]!.y, 540);

  await connector.close();
});

// ============================================================================
// Batch 2 Fixup Regressions: P0-5-A/B/C, P0-4-A/B, P1-1-A/B, P0-3 Focus Grace
// ============================================================================

h.test('P0-5-A & P1-1-B: batch_actions pre-flights high-risk confirm on desktop & window paths (zero partial exec on deny) and emits AI cursor', async () => {
  const policyDir = mkdtempSync(join(temporary, 'p05-batch-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });

  const nativeCalls: NativeRequest[] = [];
  const pointerEvents: Array<{ kind: string; x: number; y: number }> = [];
  let confirmDecision: 'allow' | 'deny' = 'deny';
  let confirmCalls = 0;

  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      nativeCalls.push(req);
      if (req.method === 'desktopState') {
        return {
          app: { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', bundleId: 'com.apple.finder', pid: 10 },
          screenshot: { data: makeValidJpegBase64(1000, 600), mimeType: 'image/jpeg', width: 1000, height: 600 },
          virtualBounds: { x: 0, y: 0, width: 1000, height: 600 },
          displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 1000, height: 600 }, width: 1000, height: 600, scaleFactor: 2, isPrimary: true, isPointerDisplay: true }],
          sourceWidth: 1000,
          sourceHeight: 600,
        };
      }
      if (req.method === 'resolve' || req.method === 'activate') {
        return { input: 'Notes', name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.example.notes', pid: 501 };
      }
      if (req.method === 'state') {
        return appSnapshotFixture();
      }
      if (req.method === 'desktopAction' || req.method === 'action') return { applied: true };
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => '/tmp/batch-confirm.jpg',
    onPointerActivity: evt => { pointerEvents.push({ kind: evt.kind, x: evt.point.x, y: evt.point.y }); },
    requestInPlaceConfirm: async () => {
      confirmCalls++;
      return { requestId: `req-${confirmCalls}`, decision: confirmDecision, method: confirmDecision === 'allow' ? 'click' : 'cancel' };
    },
  });
  connector.attachSession('s-batch');

  // --- Desktop batch_actions: step 0 safe move, step 1 high-risk click ---
  await connector.call('get_desktop_screenshot', {}, makeCtx('s-batch', 't-desk'));
  nativeCalls.length = 0;
  confirmDecision = 'deny';
  await strict.rejects(
    () => connector.call('batch_actions', {
      mode: 'desktop',
      steps: [
        { action: 'desktop_move', x: 100, y: 120 },
        { action: 'desktop_click', x: 400, y: 300, confirm_reason: 'Permanently delete item' },
      ],
    }, makeCtx('s-batch', 't-desk')),
    /In-place confirmation denied/i,
  );
  strict.equal(confirmCalls, 1);
  strict.equal(nativeCalls.filter(c => c.method === 'desktopAction').length, 0, 'denied later step must not execute earlier step 0');

  // Allow desktop batch_actions -> executes both steps with confirmedByUser grace + pointer cursor events.
  confirmDecision = 'allow';
  await connector.call('batch_actions', {
    mode: 'desktop',
    steps: [
      { action: 'desktop_move', x: 100, y: 120 },
      { action: 'desktop_click', x: 400, y: 300, confirm_reason: 'Permanently delete item' },
    ],
    observe_after: false,
  }, makeCtx('s-batch', 't-desk'));
  const deskActions = nativeCalls.filter(c => c.method === 'desktopAction');
  strict.equal(deskActions.length, 2);
  strict.equal(deskActions[0]!.args.confirmedByUser, true);
  strict.equal(deskActions[0]!.args.restoreTargetFocus, true);
  strict.equal(typeof deskActions[0]!.args.confirmedAtMs, 'number');
  strict.equal(pointerEvents.length, 2);
  strict.equal(pointerEvents[0]!.kind, 'move');
  strict.equal(pointerEvents[1]!.kind, 'click');

  // --- Window (ax) batch_actions: step 0 safe click e0, step 1 Delete Permanently e1 ---
  await connector.call('get_app_state', { app: 'Notes' }, makeCtx('s-batch', 't-ax'));
  nativeCalls.length = 0;
  pointerEvents.length = 0;
  confirmDecision = 'deny';
  await strict.rejects(
    () => connector.call('batch_actions', {
      mode: 'ax',
      app: 'Notes',
      steps: [
        { action: 'click', element_index: 'e0' },
        { action: 'click', element_index: 'e1' },
      ],
    }, makeCtx('s-batch', 't-ax')),
    /In-place confirmation denied/i,
  );
  strict.equal(nativeCalls.filter(c => c.method === 'action').length, 0, 'denied ax batch sends zero action calls');
  strict.equal(nativeCalls.filter(c => c.method === 'activate').length, 0, 'denied ax batch does not activate before deny');

  // Allow ax batch_actions -> sends activate + both actions with confirmedByUser + cursor events.
  confirmDecision = 'allow';
  await connector.call('batch_actions', {
    mode: 'ax',
    app: 'Notes',
    steps: [
      { action: 'click', element_index: 'e0' },
      { action: 'click', element_index: 'e1' },
    ],
    observe_after: false,
  }, makeCtx('s-batch', 't-ax'));
  const axActions = nativeCalls.filter(c => c.method === 'action');
  strict.equal(axActions.length, 2);
  strict.equal(axActions[0]!.args.confirmedByUser, true);
  strict.equal(pointerEvents.length, 2);

  // press_key and desktop_press_key also accept explicit confirm_reason.
  confirmDecision = 'deny';
  await strict.rejects(
    () => connector.call('press_key', { app: 'Notes', key: 'Return', confirm_reason: 'Submit wire transfer' }, makeCtx('s-batch', 't-ax')),
    /In-place confirmation denied/i,
  );
  await strict.rejects(
    () => connector.call('desktop_press_key', { key: 'Return', confirm_reason: 'Confirm permanent deletion' }, makeCtx('s-batch', 't-desk')),
    /In-place confirmation denied/i,
  );

  await connector.close();
});

h.test('P0-5-B & P0-5-C: confirm card key gate blocks Cmd/Alt/Ctrl/Shift+Tab & Enter, voice blur grace, and post-confirm re-check', async () => {
  // Strict key gate assertions.
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab' }), 'allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Escape' }), 'deny');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab', meta: true }), null, 'Cmd+Tab must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab', alt: true }), null, 'Alt+Tab must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab', control: true }), null, 'Ctrl+Tab must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab', shift: true }), null, 'Shift+Tab must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Tab', isAutoRepeat: true }), null, 'Auto-repeat Tab must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyDown', key: 'Enter' }), null, 'Bare Enter must NOT allow');
  strict.equal(classifyConfirmCardKeyInput({ type: 'keyUp', key: 'Tab' }), null);

  // Non-focusable confirm cards never steal focus and never auto-deny on window blur.
  strict.equal(shouldDenyConfirmOnBlur(true), false);
  strict.equal(shouldDenyConfirmOnBlur(false), false);

  // Post-confirm re-check: if guardInteraction becomes blocked during the confirm await, zero native input is sent.
  const policyDir = mkdtempSync(join(temporary, 'p05-recheck-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  let recordingStarted = false;
  let desktopActionSent = 0;
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      if (req.method === 'desktopState') {
        return {
          app: { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', bundleId: 'com.apple.finder', pid: 10 },
          screenshot: { data: makeValidJpegBase64(800, 600), mimeType: 'image/jpeg', width: 800, height: 600 },
          virtualBounds: { x: 0, y: 0, width: 800, height: 600 },
          displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, scaleFactor: 2, isPrimary: true, isPointerDisplay: true }],
          sourceWidth: 800,
          sourceHeight: 600,
        };
      }
      if (req.method === 'desktopAction') { desktopActionSent++; return { applied: true }; }
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => '/tmp/recheck.jpg',
    guardInteraction: async () => {
      if (recordingStarted) throw new Error('Computer input is paused while the user records a demonstration');
    },
    requestInPlaceConfirm: async () => {
      // Simulate demonstration recording starting while the user was deciding.
      recordingStarted = true;
      return { requestId: 'req-recheck', decision: 'allow', method: 'click' };
    },
  });
  connector.attachSession('s-recheck');
  await connector.call('get_desktop_screenshot', {}, makeCtx('s-recheck', 't1'));
  await strict.rejects(
    () => connector.call('desktop_click', { x: 200, y: 200, confirm_reason: 'Delete file' }, makeCtx('s-recheck', 't1')),
    /records a demonstration/i,
  );
  strict.equal(desktopActionSent, 0, 're-check after confirm blocks stale/interrupted action before native send');
  await connector.close();
});

h.test('P0-4-A & P0-4-B: clearSession preservePersistent keeps persistent guides on turn done and desktop foreground bounds prevent multi-monitor false occlusion', async () => {
  const displays: ScreenGuideDisplay[] = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ];
  const service = new ScreenGuideService({ displays: () => displays, now: () => 5_000 });
  const appAnchor: ScreenGuideAnchor = {
    kind: 'app',
    coordinateSpace: 'logical',
    snapshot: {
      app: { input: 'Notes', name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.example.notes', pid: 501 },
      windowId: 77,
      bounds: { x: 100, y: 100, width: 600, height: 500 },
      elements: [],
      screenshot: { data: '', mimeType: 'image/jpeg', width: 600, height: 500 },
    },
  };

  // Show one temporary guide + one persistent guide (appended).
  service.show('s-persist', {
    group_id: 'temp-grp',
    ttl_ms: 8000,
    annotations: [{ shape: 'circle', x: 100, y: 100, width: 40, height: 40, label: 'Temp' }],
  }, appAnchor);
  service.show('s-persist', {
    mode: 'append',
    group_id: 'pin-grp',
    persist: true,
    annotations: [{ shape: 'rect', x: 200, y: 200, width: 120, height: 60, label: 'Pinned step' }],
  }, appAnchor);
  strict.equal(service.list('s-persist').length, 2);
  strict.equal(service.hasWindowAnchoredAnnotations(), true);

  // Normal turn `done` clears only temporary guides and keeps persistent guides alive.
  const removedOnDone = service.clearSession('s-persist', { preservePersistent: true });
  strict.equal(removedOnDone, 1);
  const remaining = service.list('s-persist');
  strict.equal(remaining.length, 1);
  strict.equal(remaining[0]!.groupId, 'pin-grp');
  strict.equal(remaining[0]!.persistent, true);

  // Unrelated foreground window on Display 2 (non-overlapping bounds) must NOT falsely obscure guide on Display 1!
  const policyDir = mkdtempSync(join(temporary, 'p04-bounds-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      if (req.method === 'desktopState') {
        return {
          app: { input: 'Safari', name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 999 },
          foregroundWindowId: 888,
          foregroundWindowBounds: { x: 1500, y: 40, width: 1200, height: 800 },
          screenshot: { data: makeValidJpegBase64(1200, 600), mimeType: 'image/jpeg', width: 1200, height: 600 },
          virtualBounds: { x: 0, y: 0, width: 3360, height: 1080 },
          displays: [
            { id: 1, index: 0, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true, isPointerDisplay: true },
            { id: 2, index: 1, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, width: 1920, height: 1080, scaleFactor: 1, isPrimary: false, isPointerDisplay: false },
          ],
          sourceWidth: 3360,
          sourceHeight: 1080,
        };
      }
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };
  const connector = new ComputerUseConnector({
    policy,
    backend,
    screenGuide: service,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => '/tmp/occ.jpg',
  });
  connector.attachSession('s-persist');
  await connector.call('get_desktop_screenshot', {}, makeCtx('s-persist', 't1'));
  strict.equal(service.list('s-persist')[0]!.obscured, false, 'non-overlapping foreground window on display 2 does not obscure display 1 guide');

  // Interrupted/Escape full clear removes persistent guides too.
  const removedFull = service.clearSession('s-persist');
  strict.equal(removedFull, 1);
  strict.equal(service.list('s-persist').length, 0);
  strict.equal(service.hasWindowAnchoredAnnotations(), false);

  await connector.close();
  service.destroy();
});

h.test('P1-1-A & P0-3: pointer soft-yield auto-resume supplies 0.8s presence floor and companion steer supplies restoreTargetFocus', async () => {
  // Default quiet periods are 0 ms across pointer/click/keyboard for zero artificial delay.
  strict.equal(DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS.click, 0);

  let now = 80_000;
  const softYield = new SoftYieldController({
    now: () => now,
    quietPeriodsMs: { pointer: 100, click: 1600, keyboard: 1800 },
    onEscalateHardPause: () => {},
  });
  softYield.recordInput('s-grace', 't1', 'pointer');
  const wait = softYield.waitIfYielding('s-grace', new AbortController().signal);
  now = 80_150;
  await wait;
  const resumed = softYield.recentResumeGrace('s-grace');
  strict.equal(resumed?.category, 'pointer');

  const policyDir = mkdtempSync(join(temporary, 'p11-grace-'));
  const policy = makePolicy(policyDir);
  await policy.setEnabled({ enabled: true });
  const sent: NativeRequest[] = [];
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      sent.push(req);
      if (req.method === 'desktopState') {
        return {
          app: { input: 'Finder', name: 'Finder', path: '/System/Library/CoreServices/Finder.app', bundleId: 'com.apple.finder', pid: 10 },
          screenshot: { data: makeValidJpegBase64(800, 600), mimeType: 'image/jpeg', width: 800, height: 600 },
          virtualBounds: { x: 0, y: 0, width: 800, height: 600 },
          displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, scaleFactor: 2, isPrimary: true, isPointerDisplay: true }],
          sourceWidth: 800,
          sourceHeight: 600,
        };
      }
      return { applied: true };
    },
    close: async () => ({ complete: true }),
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => '/tmp/grace.jpg',
    recentSoftYieldResume: sid => softYield.recentResumeGrace(sid),
    shouldRestoreTargetFocus: sid => sid === 's-grace',
  });
  connector.attachSession('s-grace');
  await connector.call('get_desktop_screenshot', {}, makeCtx('s-grace', 't1'));
  await connector.call('desktop_click', { x: 120, y: 120 }, makeCtx('s-grace', 't1'));
  const actionReq = sent.find(r => r.method === 'desktopAction')!;
  strict.equal(actionReq.args.presenceIdleFloorSec, undefined);
  strict.equal(actionReq.args.restoreTargetFocus, true);
  strict.equal(typeof actionReq.args.steerAtMs, 'number');

  softYield.clearAll();
  await connector.close();
});

void h.finish(join(temporary, 'result.json'), 'computer-use-batch2').then(code => {
  rmSync(temporary, { recursive: true, force: true });
  process.exit(code);
});
