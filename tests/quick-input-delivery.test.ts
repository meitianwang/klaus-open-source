import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import { QuickInputDelivery, QuickInputRejectedError } from '../main/app/quick-input-delivery';
import {
  COMPANION_TOP_OFFSET_PT,
  QuickInputRuntime,
  computeQuickInputBounds,
  computeQuickInputFormSize,
  extractQuickInputOffset,
  extractQuickInputErrorText,
  formatNativeReplyPreview,
} from '../main/app/quick-input';
import { DesktopPetRealtime } from '../main/pets/realtime';
import { DesktopShortcuts } from '../main/app/shortcuts';
import { buildLoginItemSettings, shouldStartHidden } from '../main/app/login-item';
import { filterActivationArgv, instanceActivation } from '../main/native/instance-guard';
import { ClipboardFiles } from '../main/services/clipboard-files';
import { Harness, assertEqual, assertRejects, waitFor } from './harness';

const h = new Harness(), signal = () => new AbortController().signal;
h.test('concurrent and explicit retries share one accepted main-window delivery', async () => {
  let calls = 0, release!: () => void;
  const delivery = new QuickInputDelivery({ready:async()=>{},deliver:()=>{calls++;return new Promise(resolve=>{release=resolve;});}});
  const value = {text:'A real request',submissionId:'one'};
  const first = delivery.submit(value,signal()), duplicate = delivery.submit(value,signal());
  await waitFor(()=>calls===1,1000,'physical delivery started'); release(); await Promise.all([first,duplicate]);
  await delivery.submit(value,signal()); assertEqual(calls,1,'confirmed replay did not create another conversation');
  await assertRejects(()=>delivery.submit({...value,text:'Changed'},signal()),'changed payload cannot reuse an identity'); delivery.close();
});
h.test('concurrent submissions retain their own destination preparation', async () => {
  const prepared: string[] = [], delivered: string[] = [];
  const delivery = new QuickInputDelivery({ ready: async (_signal, value) => { prepared.push(value.submissionId); }, deliver: async value => { delivered.push(value.submissionId); } });
  await Promise.all(['first-window', 'second-window'].map(submissionId => delivery.submit({ text: submissionId, submissionId }, signal())));
  assertEqual(prepared.join(','), 'first-window,second-window', 'readiness receives each immutable submission');
  assertEqual(delivered.join(','), 'first-window,second-window', 'delivery keeps the same submission destinations');
  delivery.close();
});
h.test('a missing acknowledgement remains uncertain even if the main renderer has reloaded', async () => {
  let calls = 0;
  const delivery = new QuickInputDelivery({ready:async()=>{},deliver:async()=>{calls++;throw new Error('renderer navigated after consuming');}});
  const value = {text:'Do it once',submissionId:'two'};
  await assertRejects(()=>delivery.submit(value,signal()),'ambiguous first delivery');
  await assertRejects(()=>delivery.submit(value,signal()),'explicit retry remains refused');
  assertEqual(calls,1,'no automatic or explicit duplicate'); delivery.close();
});
h.test('a failure before dispatch can be retried and aborted startup cannot send later', async () => {
  let ready = false, calls = 0, release!: () => void;
  const delivery = new QuickInputDelivery({ready:async()=>{if(!ready)throw new Error('not subscribed');},deliver:async()=>{calls++;}});
  const value = {text:'Waiting for startup',submissionId:'three'};
  await assertRejects(()=>delivery.submit(value,signal()),'pre-dispatch failure'); ready = true;
  await delivery.submit(value,signal()); assertEqual(calls,1,'retry after readiness'); delivery.close();
  const abort = new AbortController();
  const cancelled = new QuickInputDelivery({ready:()=>new Promise(resolve=>{release=resolve;}),deliver:async()=>{calls++;}});
  const pending = cancelled.submit(value,abort.signal); await waitFor(()=>!!release,1000,'waiting for subscriber');
  abort.abort(); release(); await assertRejects(()=>pending,'late readiness cannot send after abort');
  assertEqual(calls,1,'cancelled intent never dispatched'); cancelled.close();
});
h.test('uncertain receipts stay bounded and shutdown refuses new delivery', async () => {
  let calls = 0;
  const delivery = new QuickInputDelivery({capacity:1,ready:async()=>{},deliver:async()=>{calls++;throw new Error('no ACK');}});
  await assertRejects(()=>delivery.submit({text:'First',submissionId:'one'},signal()),'unconfirmed request');
  await assertRejects(()=>delivery.submit({text:'Second',submissionId:'two'},signal()),'capacity refuses another request');
  assertEqual(calls,1,'bounded receipt storage'); delivery.close();
  await assertRejects(()=>delivery.submit({text:'Later',submissionId:'three'},signal()),'closed delivery');
});
h.test('a stalled native clipboard read reports incomplete shutdown and its late data is rejected', async () => {
  let release!: () => void;
  const clipboard = new ClipboardFiles({read:()=>new Promise(resolve=>{release=()=>resolve([]);})});
  const pending = clipboard.read();
  await assertRejects(()=>clipboard.close(5),'shutdown is bounded'); release();
  await assertRejects(()=>pending,'late clipboard data cannot escape a closed service'); await clipboard.close();
});
h.test('definite renderer or auth rejection surfaces real error and permits retrying identical text', async () => {
  let signedIn = false, calls = 0;
  const delivery = new QuickInputDelivery({
    ready: async () => {},
    deliver: async () => {
      calls++;
      if (!signedIn) throw new QuickInputRejectedError('请先登录模型账号');
    },
  });
  const payload = { text: '打开微信', submissionId: 'same-id' };
  let firstError = '';
  try {
    await delivery.submit(payload, signal());
  } catch (error) {
    firstError = error instanceof Error ? error.message : String(error);
  }
  assertEqual(firstError, '请先登录模型账号', 'real error message is preserved instead of uncertain');
  signedIn = true;
  await delivery.submit(payload, signal());
  assertEqual(calls, 2, 'definite rejection releases the submission identity for clean retry');
  delivery.close();
});
h.test('QuickInputRuntime submits companion prompts in background without touching main window and allows retry after auth error', async () => {
  class FakeWebContents extends EventEmitter {
    id = 77;
    isDestroyed() { return false; }
  }
  class FakeWindow extends EventEmitter {
    webContents = new FakeWebContents();
    visible = false;
    focused = false;
    destroyed = false;
    bounds = { x: 100, y: 100, width: 680, height: 124 };
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(next: { x: number; y: number; width: number; height: number }) { this.bounds = next; }
    getBounds() { return this.bounds; }
    show() { this.visible = true; this.focused = true; this.emit('focus'); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    focus() { this.focused = true; this.emit('focus'); }
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL() {
      queueMicrotask(() => {
        this.webContents.emit('did-finish-load');
      });
    }
  }

  let signedIn = false;
  let mainSubmitCalls = 0;
  let bgCalls = 0;
  let companionEnabled = true;
  const win = new FakeWindow();
  const runtime = new QuickInputRuntime({
    createWindow: () => win as unknown as BrowserWindow,
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    companionState: () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled }),
    submitCompanionBackground: async ({ text }) => {
      bgCalls++;
      if (!signedIn) throw new Error('尚未登录模型源，无法发起任务');
      return { sessionId: `sess-bg-${bgCalls}`, feedback: `已发送：${text}` };
    },
    submitToMain: async () => {
      mainSubmitCalls++;
    },
    log: () => {},
  });

  // Summon floating bar so the owner attaches cleanly.
  const shown = await runtime.show();
  assertEqual(shown.ok, true, 'floating bar opens cleanly');

  // First attempt fails before sign-in -> real error returned, main window untouched, retry cleared.
  const first = await runtime.submit(win.webContents.id, '打开微信');
  assertEqual(first.ok, false, 'unauthenticated background launch returns failure');
  assertEqual(first.error, '尚未登录模型源，无法发起任务', 'real auth error propagates to inline notice');
  assertEqual(mainSubmitCalls, 0, 'main window composer is never invoked');
  assertEqual(win.isVisible(), true, 'floating bar stays visible so user sees inline notice');

  // After sign-in, retrying the exact same text succeeds in background without focusing main window.
  signedIn = true;
  const second = await runtime.submit(win.webContents.id, '打开微信');
  assertEqual(second.ok, true, 'identical retry succeeds after sign-in');
  assertEqual(second.backgroundLaunched, true, 'marked as background companion launch');
  assertEqual(second.sessionId, 'sess-bg-2', 'returns dedicated companion sessionId');
  assertEqual(mainSubmitCalls, 0, 'main window composer still never touched');
  assertEqual(win.isVisible(), true, 'floating bar remains open in companion flow');

  // When Screen Companion is disabled, idle submission still uses main window path.
  companionEnabled = false;
  const fallback = await runtime.submit(win.webContents.id, '普通对话');
  assertEqual(fallback.ok, true, 'disabled companion falls back to main window');
  assertEqual(mainSubmitCalls, 1, 'main window path runs when companionEnabled is false');

  await runtime.shutdown();
});

h.test('extractQuickInputErrorText and QuickInputRuntime surface real bare RpcError reasons without degrading to quick-input-failed', async () => {
  // Bare RpcError from engine session/prepare (not an Error instance).
  const oauthRpcError = {
    kind: 'server',
    code: -32000,
    message: 'administrator approval requirements failed: OAuth token refresh failed',
  };
  const zhAuth = extractQuickInputErrorText(oauthRpcError, 'zh');
  assertEqual(zhAuth.includes('quick-input-failed'), false, 'never degrades bare RpcError to quick-input-failed');
  assertEqual(zhAuth.includes('登录'), true, 'surfaces clear zh auth guidance');
  const enAuth = extractQuickInputErrorText(oauthRpcError, 'en');
  assertEqual(enAuth.includes('quick-input-failed'), false, 'en auth error never degrades');
  assertEqual(enAuth.toLowerCase().includes('sign-in'), true, 'surfaces clear en auth guidance');

  const customRpc = extractQuickInputErrorText({ kind: 'server', code: -32602, message: 'app-server rpc error -32602: model quota exceeded' }, 'zh');
  assertEqual(customRpc, 'model quota exceeded', 'strips internal rpc prefix and preserves real message');

  const timeoutMsg = extractQuickInputErrorText({ kind: 'timeout', method: 'session/prepare' }, 'zh');
  assertEqual(timeoutMsg.includes('超时'), true, 'formats RpcError timeout cleanly');

  const closedMsg = extractQuickInputErrorText({ kind: 'closed' }, 'en');
  assertEqual(closedMsg.toLowerCase().includes('closed'), true, 'formats RpcError closed cleanly');

  const sentinel = extractQuickInputErrorText(new Error('quick-input-submission-unconfirmed'), 'zh');
  assertEqual(sentinel, 'quick-input-submission-unconfirmed', 'preserves unconfirmed sentinel for renderer');

  // Verify QuickInputRuntime.submit catches bare RpcError rejections cleanly and permits retry.
  class FakeWebContents extends EventEmitter {
    id = 88;
    isDestroyed() { return false; }
  }
  class FakeWindow extends EventEmitter {
    webContents = new FakeWebContents();
    visible = false;
    focused = false;
    destroyed = false;
    bounds = { x: 100, y: 100, width: 680, height: 148 };
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(next: { x: number; y: number; width: number; height: number }) { this.bounds = next; }
    getBounds() { return this.bounds; }
    show() { this.visible = true; this.focused = true; this.emit('focus'); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    focus() { this.focused = true; this.emit('focus'); }
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL() { queueMicrotask(() => { this.webContents.emit('did-finish-load'); }); }
  }

  let failWithRpc = true;
  const logged: string[] = [];
  const win = new FakeWindow();
  const runtime = new QuickInputRuntime({
    createWindow: () => win as unknown as BrowserWindow,
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    companionState: () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled: true }),
    submitCompanionBackground: async () => {
      if (failWithRpc) throw oauthRpcError;
      return { sessionId: 'sess-recovered-1', feedback: '已在后台启动屏幕协作' };
    },
    submitToMain: async () => {},
    log: (...parts) => { logged.push(parts.join(' ')); },
  });

  await runtime.show();
  const failed = await runtime.submit(win.webContents.id, '打开微信');
  assertEqual(failed.ok, false, 'rpc rejection surfaces as submit failure');
  assertEqual(failed.error !== 'quick-input-failed', true, 'must never return opaque quick-input-failed');
  assertEqual(Boolean(failed.error?.includes('登录')), true, 'returns actionable auth expiry guidance');
  assertEqual(logged.some(line => line.includes('quick-input-submit-failed') && line.includes('OAuth token refresh failed')), true, 'host log records underlying raw error');

  // Retrying identical text after fixing sign-in succeeds without deadlocking on submissionId.
  failWithRpc = false;
  const ok = await runtime.submit(win.webContents.id, '打开微信');
  assertEqual(ok.ok, true, 'identical text succeeds after auth recovery');
  assertEqual(ok.sessionId, 'sess-recovered-1', 'returns created companion session');
  await runtime.shutdown();
});

h.test('top-center 12pt island geometry, horizontal snap anchors, non-hiding collapsed blur, and companion shortcuts', async () => {
  const area = { x: 0, y: 25, width: 1512, height: 957 };
  const expandedSize = computeQuickInputFormSize({ form: 'expanded', isCompanion: false });
  const topCenter = computeQuickInputBounds(area, expandedSize, 'new-conversation');
  assertEqual(topCenter.y, area.y + COMPANION_TOP_OFFSET_PT, 'defaults to 12pt below menu bar safe area');
  assertEqual(topCenter.x, Math.round((area.width - expandedSize.width) / 2), 'centered horizontally');

  const leftOffset = extractQuickInputOffset(area, { x: 20, y: 40, width: 416, height: 76 });
  assertEqual(leftOffset.anchor, 'left', 'top-left drag snaps to left anchor');
  const rightOffset = extractQuickInputOffset(area, { x: 1080, y: 40, width: 416, height: 76 });
  assertEqual(rightOffset.anchor, 'right', 'top-right drag snaps to right anchor');

  const collapsedWithReceipt = computeQuickInputFormSize({ form: 'collapsed', hasReceipt: true });
  assertEqual(collapsedWithReceipt.width < expandedSize.width, true, 'collapsed < expanded widths');
  assertEqual(collapsedWithReceipt.height > computeQuickInputFormSize({ form: 'collapsed', hasReceipt: false }).height, true, 'receipt expands collapsed height');

  class FakeWebContents extends EventEmitter {
    id = 99;
    isDestroyed() { return false; }
  }
  class FakeWindow extends EventEmitter {
    webContents = new FakeWebContents();
    visible = false;
    focused = false;
    destroyed = false;
    bounds = { x: 0, y: 0, width: 600, height: 168 };
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(next: { x: number; y: number; width: number; height: number }) { this.bounds = next; }
    getBounds() { return this.bounds; }
    show() { this.visible = true; this.focused = true; this.emit('focus'); }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    focus() { this.focused = true; this.emit('focus'); }
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL() { queueMicrotask(() => { this.webContents.emit('did-finish-load'); }); }
  }

  const win = new FakeWindow();
  const runtime = new QuickInputRuntime({
    createWindow: () => win as unknown as BrowserWindow,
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
    log: () => {},
  });
  await runtime.show();
  assertEqual(win.bounds.y, area.y + 12, 'window opens 12pt below menu bar');
  runtime.setForm(win.webContents.id, { form: 'collapsed', hasReceipt: false });
  assertEqual(win.bounds.width, 452, 'collapsed pill resizes cleanly');
  win.focused = false;
  win.emit('blur');
  assertEqual(win.visible, true, 'collapsed top activity capsule stays visible on blur');
  const ignored = runtime.setForm(win.webContents.id, { form: 'unknown' });
  assertEqual(ignored.form, 'collapsed', 'an unsupported form preserves the current form');
  assertEqual(win.bounds.width, 452, 'an unsupported form cannot shrink the capsule');
  await runtime.shutdown();

  const registered = new Map<string, () => void>();
  let toggledCompanion = 0;
  let stoppedCompanion = 0;
  const shortcuts = new DesktopShortcuts({
    shortcuts: {
      register: (acc, cb) => { registered.set(acc, cb); return true; },
      unregister: acc => { registered.delete(acc); },
    },
    read: () => undefined,
    toggleMain: () => {},
    toggleQuickInput: () => {},
    toggleScreenCompanion: () => { toggledCompanion += 1; },
    stopScreenCompanion: () => { stoppedCompanion += 1; },
    log: () => {},
  });
  shortcuts.start();
  assertEqual(shortcuts.state('main')?.active, 'CommandOrControl+Shift+K', 'main shortcut preserved');
  assertEqual(shortcuts.state('quickInput')?.active, 'CommandOrControl+Shift+Space', 'quickInput shortcut preserved');
  assertEqual(shortcuts.state('screenCompanion')?.active, 'Alt+Space', 'screenCompanion defaults to Alt+Space');
  assertEqual(shortcuts.state('screenCompanionStop')?.active, 'CommandOrControl+Shift+.', 'screenCompanionStop defaults to CmdOrCtrl+Shift+.');
  registered.get('Alt+Space')?.();
  registered.get('CommandOrControl+Shift+.')?.();
  assertEqual(toggledCompanion, 1, 'Alt+Space invokes toggleScreenCompanion');
  assertEqual(stoppedCompanion, 1, 'CmdOrCtrl+Shift+. invokes stopScreenCompanion');
  shortcuts.close();
});

h.test('A5-MVP: shouldStartHidden, LoginItem settings, --background filtering, and idempotent prewarmWindow', async () => {
  // 1. shouldStartHidden pure checks across platforms
  assertEqual(
    shouldStartHidden({ getLoginItemSettings: () => ({ wasOpenedAsHidden: false }) }, ['Klaus', '--background'], 'win32'),
    true,
    '--background forces hidden startup on Windows',
  );
  assertEqual(
    shouldStartHidden({ getLoginItemSettings: () => ({ wasOpenedAsHidden: true }) }, ['Klaus'], 'darwin'),
    true,
    'macOS wasOpenedAsHidden triggers hidden startup',
  );
  assertEqual(
    shouldStartHidden({ getLoginItemSettings: () => ({ wasOpenedAsHidden: true }) }, ['Klaus'], 'win32'),
    false,
    'Windows ignores macOS-only wasOpenedAsHidden without --background',
  );
  assertEqual(
    shouldStartHidden({ getLoginItemSettings: () => ({ wasOpenedAsHidden: false }) }, ['Klaus'], 'darwin'),
    false,
    'Normal launch is not hidden',
  );

  // 2. Platform-specific LoginItem payloads
  assertEqual(
    JSON.stringify(buildLoginItemSettings(true, 'darwin')),
    JSON.stringify({ openAtLogin: true, openAsHidden: true }),
    'macOS LoginItem enables openAsHidden',
  );
  assertEqual(
    JSON.stringify(buildLoginItemSettings(false, 'darwin')),
    JSON.stringify({ openAtLogin: false, openAsHidden: false }),
    'macOS LoginItem disables openAsHidden when turned off',
  );
  assertEqual(
    JSON.stringify(buildLoginItemSettings(true, 'win32')),
    JSON.stringify({ openAtLogin: true, args: ['--background'] }),
    'Windows LoginItem passes --background',
  );
  assertEqual(
    JSON.stringify(buildLoginItemSettings(false, 'win32')),
    JSON.stringify({ openAtLogin: false, args: [] }),
    'Windows LoginItem clears args when disabled',
  );

  // 3. --background filtering prevents treating startup flag as a file path
  assertEqual(
    JSON.stringify(filterActivationArgv(['Klaus', '--background', '/tmp/example.txt'])),
    JSON.stringify(['Klaus', '/tmp/example.txt']),
    'filterActivationArgv strips --background while keeping real arguments',
  );
  assertEqual(
    JSON.stringify(instanceActivation(['Klaus', '--background'])),
    JSON.stringify({}),
    'instanceActivation ignores --background and produces no openPaths or deepLink',
  );

  // 4. QuickInputRuntime.prewarmWindow() is idempotent, never shows/focuses/opens mic, and recreates after destroy
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  let nextId = 500;
  let createdCount = 0;
  let showCalls = 0;
  let focusCalls = 0;
  let onShowCalls = 0;
  let voiceAttachCalls = 0;
  class PrewarmFakeWebContents extends EventEmitter {
    readonly id = nextId++;
    isDestroyed() { return false; }
  }
  class PrewarmFakeWindow extends EventEmitter {
    webContents = new PrewarmFakeWebContents();
    visible = false;
    focused = false;
    destroyed = false;
    loadedUrls: string[] = [];
    bounds = { x: 0, y: 0, width: 540, height: 152 };
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds(next: { x: number; y: number; width: number; height: number }) { this.bounds = next; }
    getBounds() { return this.bounds; }
    show() { showCalls += 1; this.visible = true; this.focused = true; this.emit('focus'); }
    showInactive() { showCalls += 1; this.visible = true; }
    hide() { this.visible = false; this.focused = false; this.emit('hide'); }
    focus() { focusCalls += 1; this.focused = true; this.emit('focus'); }
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL(url: string) { this.loadedUrls.push(url); queueMicrotask(() => { this.webContents.emit('did-finish-load'); }); }
  }
  const windows: PrewarmFakeWindow[] = [];
  const runtime = new QuickInputRuntime({
    createWindow: () => {
      createdCount += 1;
      const win = new PrewarmFakeWindow();
      windows.push(win);
      return win as unknown as BrowserWindow;
    },
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => area,
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => { voiceAttachCalls += 1; },
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    deliverState: async () => {},
    onShow: () => { onShowCalls += 1; },
    companionState: () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled: true }),
    submitToMain: async () => {},
    log: () => {},
  });

  assertEqual(await runtime.prewarmWindow(), true, 'first prewarmWindow loads hidden window');
  assertEqual(createdCount, 1, 'prewarmWindow creates one window');
  assertEqual(windows[0]!.loadedUrls[0], 'http://127.0.0.1/quick-input.html', 'prewarmWindow loads quick-input.html');
  assertEqual(showCalls, 0, 'prewarmWindow never shows the window');
  assertEqual(focusCalls, 0, 'prewarmWindow never focuses the window');
  assertEqual(onShowCalls, 0, 'prewarmWindow never triggers onShow');
  assertEqual(voiceAttachCalls, 0, 'prewarmWindow never attaches voice or opens mic');

  // Idempotent second prewarm reuses the same hidden window.
  assertEqual(await runtime.prewarmWindow(), true, 'second prewarmWindow succeeds idempotently');
  assertEqual(createdCount, 1, 'second prewarmWindow does not create a duplicate window');

  // First show() reuses the prewarmed window.
  const shown = await runtime.show();
  assertEqual(shown.ok, true, 'show() succeeds using prewarmed window');
  assertEqual(createdCount, 1, 'show() reuses prewarmed window');

  // After window destruction, prewarmWindow() recreates cleanly.
  windows[0]!.destroy();
  assertEqual(await runtime.prewarmWindow(), true, 'prewarmWindow recreates window after unexpected destruction');
  assertEqual(createdCount, 2, 'destroyed prewarmed window is cleanly recreated');
  await runtime.shutdown();
});

h.test('Batch D2: darwin nativePanel owns Screen Companion with 0 Electron BrowserWindow creations and preserves non-darwin fallback', async () => {
  const area = { x: 0, y: 25, width: 1440, height: 875 };
  let electronWindowsCreated = 0;
  const nativeSyncCalls: Array<Record<string, unknown>> = [];
  const savedOffsets: Array<{ mode: string; offset: { xRatio: number; yRatio: number; anchor?: string } }> = [];
  const submittedBg: string[] = [];

  const dodgedPoints: Array<{ x: number; y: number }> = [];
  class DarwinQuickInputFakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { id: 902 });
    destroyed = false;
    visible = false;
    focused = false;
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    isFocused() { return this.focused; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 452, height: 56 }; }
    show() { this.visible = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; this.emit('focus'); }
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL() { queueMicrotask(() => { this.webContents.emit('did-finish-load'); }); }
  }
  let controlReserved = false;
  let activeStepLabel: string | undefined;
  const userInputEvents: string[] = [];
  let releases = 0;
  let commandStops = 0;
  let finishHide: (() => void) | undefined;
  let deferHide = false;
  const darwinRuntime = new QuickInputRuntime({
    autoStartCall: () => true,
    interruptSpeech: () => userInputEvents.push('interrupt'),
    onNativeInputStart: () => userInputEvents.push('hide receipt'),
    onNativeHide: () => { releases++; },
    onNativeCommandStop: () => { commandStops++; },
    fastCommand: async ({ text }) => {
      if (text !== 'stop') return { handled: false };
      controlReserved = false;
      return { handled: true, action: 'stop' };
    },
    platform: 'darwin',
    createWindow: () => {
      electronWindowsCreated += 1;
      return new DarwinQuickInputFakeWindow() as unknown as BrowserWindow;
    },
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
    companionState: () => controlReserved
      ? { mode: 'control-companion', status: 'controlling', activeStepLabel, guideCount: 0, companionEnabled: true }
      : { mode: 'new-conversation', guideCount: 0, companionEnabled: true },
    submitCompanionBackground: async value => {
      submittedBg.push(value.text);
      return { sessionId: 'native-s1', feedback: '已在后台启动屏幕协作' };
    },
    submitToMain: async () => {},
    savePositionOffset: (mode, offset) => { savedOffsets.push({ mode, offset }); },
    nativePanel: {
      available: true,
      sync: async args => {
        nativeSyncCalls.push(args as Record<string, unknown>);
        if (deferHide && args.visible === false) await new Promise<void>(resolve => { finishHide = resolve; });
      },
      dodgePoint: pt => { dodgedPoints.push(pt); },
    },
    log: () => {},
  });

  // D2-FIX-03: Screen Companion (`surface: 'companion'`) routes to native glass panel with 0 Electron windows,
  // while ordinary Quick Input (`surface: 'quick-input'`) retains the full Electron quick-input window.
  assertEqual(darwinRuntime.isNativePanelAvailable(), true, 'darwin with available nativePanel reports isNativePanelAvailable=true');
  assertEqual(await darwinRuntime.prewarmWindow(), true, 'prewarmWindow succeeds without spawning Electron renderer');
  assertEqual(electronWindowsCreated, 0, 'prewarmWindow creates 0 Electron BrowserWindows');

  const shown = await darwinRuntime.show({ surface: 'companion' });
  assertEqual(shown.ok, true, 'show({ surface: "companion" }) opens native glass panel');
  assertEqual(darwinRuntime.isUsingNativePanel(), true, 'companion surface activates native panel');
  assertEqual(electronWindowsCreated, 0, 'companion show() creates 0 Electron BrowserWindows');
  assertEqual(darwinRuntime.isVisible(), true, 'isVisible() reflects native panel visibility');
  assertEqual(darwinRuntime.snapshot().focused, false, 'native panel never reports focused=true (non-activating)');
  assertEqual(darwinRuntime.isNativeComposerExpanded(), false, 'auto voice starts with a compact status');
  assertEqual(nativeSyncCalls.some(c => c.visible === true && c.form === 'collapsed' && c.dockFlight === true), true, 'explicit summon opens from the Dock');
  assertEqual(nativeSyncCalls.at(-1)?.spoken, false, 'playback is opt in');
  controlReserved = true;
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'listening' });
  assertEqual(nativeSyncCalls.at(-1)?.phase, 'listening', 'reserved control between actions listens');
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'listening', transcript: '杭州' });
  assertEqual(nativeSyncCalls.at(-1)?.replyText, '杭州', 'first live text arrives before completion');
  assertEqual(nativeSyncCalls.at(-1)?.answerOnly, true, 'live text does not redraw the strip');
  darwinRuntime.setNativeReplyText('杭州 9°');
  assertEqual(nativeSyncCalls.at(-1)?.answerOnly, true, 'partial answers update the bubble without relaying out the strip');
  const count = nativeSyncCalls.length;
  darwinRuntime.setNativeReplyText('杭州 9°');
  assertEqual(nativeSyncCalls.length, count, 'identical final text does not restart the bubble');
  darwinRuntime.setNativeReplyText('');
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'listening', slowConnection: true });
  assertEqual(nativeSyncCalls.at(-1)?.slowConnection, true, 'in-call congestion reaches the native strip');
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'listening' });
  activeStepLabel = 'Inspect';
  darwinRuntime.refreshCompanionState();
  assertEqual(nativeSyncCalls.at(-1)?.phase, 'controlling', 'live step changes the status');
  activeStepLabel = undefined;
  darwinRuntime.refreshCompanionState();
  assertEqual(nativeSyncCalls.at(-1)?.phase, 'listening', 'finishing a step restores the microphone status');
  controlReserved = false;
  darwinRuntime.setNativeForm('expanded');

  // D2-FIX-01: Real voice telemetry drives native panel voiceActive, muted, audioLevel, and 12-band bars.
  darwinRuntime.setNativeVoiceTelemetry({
    phase: 'active',
    muted: false,
    activity: 'listening',
    audioLevel: 0.72,
    bars: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.5, 0.4, 0.3, 0.2, 0.1, 0.1],
    transcript: '打开系统设置',
  });
  const voiceSync = nativeSyncCalls[nativeSyncCalls.length - 1]!;
  assertEqual(voiceSync.dockFlight, false, 'meter updates do not restart the Dock transition');
  assertEqual(voiceSync.voiceActive, true, 'real voice telemetry sets voiceActive=true');
  assertEqual(voiceSync.muted, false, 'real voice telemetry forwards muted=false');
  assertEqual(voiceSync.audioLevel, 0.72, 'real voice telemetry forwards live audioLevel');
  assertEqual(Array.isArray(voiceSync.bars) && (voiceSync.bars as number[]).length === 12, true, 'real voice telemetry forwards 12-band bars');

  darwinRuntime.setNativeVoiceTelemetry({ ...darwinRuntime.nativeVoiceSnapshot()!, audioLevel: 0.2 });
  assertEqual(nativeSyncCalls.at(-1)?.meterOnly, true, 'unchanged activity updates only the meter');
  // D2-FIX-05: dodgePoint routes cleanly to nativePanel.dodgePoint.
  assertEqual(darwinRuntime.dodgePoint({ x: 640, y: 40 }), true, 'dodgePoint returns true on native panel');
  assertEqual(dodgedPoints.length, 1, 'dodgePoint forwards coordinates to nativePanel adapter');

  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'speaking', transcript: '上轮播报' });
  darwinRuntime.setNativeReplyText('上轮回复');
  darwinRuntime.beginNativeInput();
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'listening', transcript: '上轮播报' });
  assertEqual(nativeSyncCalls.at(-1)?.replyText, '', 'speech onset clears stale reply through meter refresh');
  darwinRuntime.setNativeVoiceTelemetry({ phase: 'active', muted: false, activity: 'speaking' });
  const submitting = darwinRuntime.submitNativeText('帮我查看日历');
  assertEqual(userInputEvents.join(','), 'hide receipt,interrupt,hide receipt', 'speech clears receipt and typing interrupts before dispatch');
  const submitRes = await submitting;
  assertEqual(submitRes.ok, true, 'submitNativeText dispatches cleanly');
  assertEqual(submittedBg[0], '帮我查看日历', 'submitNativeText forwards prompt to submitCompanionBackground');
  assertEqual(nativeSyncCalls.some(c => c.submitPulse === true), true, 'submitNativeText triggers radial ink submitPulse');

  assertEqual(savedOffsets.length, 0, 'The native dock does not persist a drag position');

  darwinRuntime.setNativeForm('collapsed');
  assertEqual(darwinRuntime.isNativeComposerExpanded(), false, 'collapsing disarms expanded composer state');
  const listening = { phase: 'active', muted: false, activity: 'listening', bars: Array(12).fill(0) } as const;
  darwinRuntime.setNativeVoiceTelemetry({ ...listening, audioLevel: 0 });
  darwinRuntime.setNativeVoiceTelemetry({ ...listening, audioLevel: 0.25 });
  assertEqual(nativeSyncCalls.at(-1)?.meterOnly, true, 'The compact input receives real microphone levels');

  let stops = 0;
  await darwinRuntime.nativeSessionAction('stopSession', true, () => { stops++; controlReserved = false; });
  assertEqual(stops, 1, 'Stop ends work once');
  assertEqual(darwinRuntime.isNativeComposerExpanded(), true, 'Stop returns to a visible editor');
  assertEqual(nativeSyncCalls.at(-1)?.phase, 'idle', 'Stop removes the active voice state');
  assertEqual(nativeSyncCalls.at(-1)?.focusInput, true, 'Stop restores prior focus');
  controlReserved = true;
  darwinRuntime.setNativeVoiceTelemetry(listening);
  const commandStop = await darwinRuntime.submitNativeText('stop');
  assertEqual(commandStop.ok, true, 'typed stop is handled locally');
  assertEqual(commandStops, 1, 'typed stop releases the voice route');
  assertEqual(releases, 0, 'typed stop does not trigger native hide');
  assertEqual(darwinRuntime.isNativeComposerExpanded(), true, 'typed stop leaves the editor open');
  assertEqual(nativeSyncCalls.at(-1)?.phase, 'idle', 'typed stop does not leave a stale voice state');
  await darwinRuntime.nativeSessionAction('hangup', false, () => { stops++; });
  assertEqual(nativeSyncCalls.at(-1)?.focusInput, undefined, 'hangup does not steal focus');
  await darwinRuntime.nativeSessionAction('close', false, () => { stops++; });
  const afterClose = nativeSyncCalls.length;
  darwinRuntime.syncFromCompanionControl({ visible: true, phase: 'controlling' });
  darwinRuntime.setNativeVoiceTelemetry({ ...listening, audioLevel: 0.9 });
  await darwinRuntime.show({ surface: 'companion', inactive: true });
  assertEqual(nativeSyncCalls.length, afterClose, 'late control, meter and inactive summon cannot reopen a closed panel');
  assertEqual(darwinRuntime.isVisible(), false, 'close hides the native panel');
  await darwinRuntime.show({ surface: 'companion' });
  assertEqual(darwinRuntime.isVisible(), true, 'an explicit summon clears manual hide');
  deferHide = true;
  const beforeHide = releases;
  const delayedHide = darwinRuntime.nativeSessionAction('close', false, () => { stops++; });
  assertEqual(releases, beforeHide + 1, 'capture released before the panel animation acknowledges');
  await darwinRuntime.show({ surface: 'companion' });
  finishHide?.();
  await delayedHide;
  deferHide = false;
  assertEqual(releases, beforeHide + 1, 'old acknowledgement cannot close a new call');
  assertEqual(darwinRuntime.isVisible(), true, 'the explicit summon wins over a late hide acknowledgement');
  assertEqual(electronWindowsCreated, 0, 'entire darwin companion lifecycle creates 0 Electron BrowserWindows');

  // D2-FIX-07: Single source of truth — main-window control calls syncFromCompanionControl(),
  // keeping nativeVisible=true so expanding the capsule and streaming normal agent replies work.
  darwinRuntime.syncFromCompanionControl({ visible: true, phase: 'controlling', label: '执行中 · Safari' });
  assertEqual(darwinRuntime.isVisible(), true, 'syncFromCompanionControl marks nativeVisible=true');
  darwinRuntime.setNativeForm('expanded', { focusInput: true });
  assertEqual(darwinRuntime.isNativeComposerExpanded(), true, 'expanding after control-initiated show succeeds');
  assertEqual(nativeSyncCalls[nativeSyncCalls.length - 1]?.focusInput, true, 'expanding from click forwards focusInput=true for NSTextField IME');
  darwinRuntime.setNativeReplyText('已打开 Safari 并定位到目标页面。');
  assertEqual(nativeSyncCalls[nativeSyncCalls.length - 1]?.replyText, '已打开 Safari 并定位到目标页面。', 'normal agent text reply reaches nativePanel.sync');
  // D2-FIX-07: >800-char reply preserves coherent start (never slices last 600 then first 260 into a mid-sentence fragment),
  // clears cleanly on new turn and on native hide, and invokes onNativeHide for voice release.
  const longReply = `${'第一句完整结论：已定位目标开关。'.repeat(20)}${'后续补充说明内容。'.repeat(60)}`;
  assertEqual(longReply.length > 800, true, 'test reply exceeds 800 characters');
  const formattedLong = formatNativeReplyPreview(longReply);
  assertEqual(formattedLong.startsWith('第一句完整结论：已定位目标开关。'), true, 'D2-FIX-07: >800-char reply preserves coherent beginning');
  assertEqual(formattedLong.length <= 260 && formattedLong.endsWith('…'), true, 'D2-FIX-07: >800-char reply caps cleanly at 260 chars with ellipsis');
  darwinRuntime.setNativeReplyText(longReply);
  assertEqual(nativeSyncCalls[nativeSyncCalls.length - 1]?.replyText, formattedLong, 'D2-FIX-07: setNativeReplyText forwards coherent head preview');
  darwinRuntime.setNativeReplyText('');
  assertEqual(nativeSyncCalls[nativeSyncCalls.length - 1]?.replyText, '', 'D2-FIX-07: new turn explicitly clears stale native reply on native panel');
  darwinRuntime.setNativeReplyText('这一轮的新回复');

  // D2-FIX-03: Opening ordinary Quick Input while native companion capsule is visible keeps both surfaces distinct,
  // and toggling ordinary Quick Input hides ONLY the Electron window without closing the native capsule.
  const quickRes = await darwinRuntime.show({ surface: 'quick-input' });
  assertEqual(quickRes.ok, true, 'ordinary Quick Input opens Electron window on macOS without being hijacked');
  assertEqual(electronWindowsCreated, 1, 'ordinary Quick Input created its Electron BrowserWindow');
  assertEqual(darwinRuntime.isUsingNativePanel(), false, 'ordinary Quick Input does not report companion native panel active');
  await darwinRuntime.toggle({ surface: 'quick-input' });
  assertEqual(darwinRuntime.isUsingNativePanel('companion'), true, 'toggling ordinary Quick Input preserves companion native panel routing');
  await darwinRuntime.hide(undefined, undefined, 'companion');
  assertEqual(darwinRuntime.isVisible(), false, 'explicit companion hide closes native capsule');
  await darwinRuntime.show({ surface: 'quick-input' });
  const syncCount = nativeSyncCalls.length;
  await darwinRuntime.hide(undefined, undefined, 'companion');
  assertEqual(nativeSyncCalls.length, syncCount, 'a delayed native close is idempotent');
  assertEqual(darwinRuntime.isVisible(), true, 'late native close preserves a reopened Quick Input');
  await darwinRuntime.shutdown();

  // D2-FIX-01: Hangup must call releaseActive() (NEVER close()) so subsequent realtime calls can re-negotiate,
  // and visible() must reflect actual capsule visibility (false when hidden).
  let capsuleVisible = true;
  let negotiateCount = 0;
  const companionRt = new DesktopPetRealtime({
    owns: id => id === 42,
    visible: () => capsuleVisible,
    availability: async () => ({ available: true, protocol: 'v1', transcriptSource: 'engine' }),
    prepare: async () => ({ sessionId: 'comp-s1', engineId: 'eng-s1', authMode: 'codex', protocol: 'v1' }),
    request: async method => {
      if (method === 'session/realtimeStart') {
        negotiateCount += 1;
        return { ok: true, callId: `call-${negotiateCount}`, answerSdp: 'v=0\r\n', transport: 'webrtc', protocol: 'v1', transcriptSource: 'engine' };
      }
      return { ok: true, callId: '', answerSdp: '', transport: 'webrtc', protocol: 'v1', transcriptSource: 'engine' };
    },
    emit: () => {},
  });
  const firstNeg = await companionRt.negotiate(42, { requestId: 'req-1', offerSdp: 'v=0\r\n', targetSessionId: 'comp-s1', microphoneMuted: false, speakerMuted: false });
  assertEqual(firstNeg.requestId, 'req-1', 'D2-FIX-01: initial realtime negotiate succeeds');
  assertEqual(companionRt.activeOwnerId(), 42, 'D2-FIX-01: activeOwnerId tracks owning main window');
  await companionRt.releaseActive();
  assertEqual(companionRt.reserved(), false, 'D2-FIX-01: releaseActive resets call without permanently closing');
  const secondNeg = await companionRt.negotiate(42, { requestId: 'req-2', offerSdp: 'v=0\r\n', targetSessionId: 'comp-s1', microphoneMuted: false, speakerMuted: false });
  assertEqual(secondNeg.requestId, 'req-2', 'D2-FIX-01: re-negotiating after hangup releaseActive succeeds');
  await companionRt.releaseActive();
  capsuleVisible = false;
  await assertRejects(
    () => companionRt.negotiate(42, { requestId: 'req-3', offerSdp: 'v=0\r\n', targetSessionId: 'comp-s1', microphoneMuted: false, speakerMuted: false }),
    'D2-FIX-01: hidden capsule rejects realtime negotiation when visible() is false',
  );
  await companionRt.close();

  // Verify non-darwin preserves Electron fallback cleanly.
  let winCreated = 0;
  class NonDarwinFakeWindow extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), { id: 901 });
    destroyed = false;
    isDestroyed() { return this.destroyed; }
    isVisible() { return false; }
    isFocused() { return false; }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setBounds() {}
    getBounds() { return { x: 0, y: 0, width: 452, height: 56 }; }
    show() {}
    showInactive() {}
    hide() {}
    focus() {}
    moveTop() {}
    destroy() { this.destroyed = true; this.emit('closed'); }
    async loadURL() { queueMicrotask(() => { this.webContents.emit('did-finish-load'); }); }
  }
  const winRuntime = new QuickInputRuntime({
    platform: 'win32',
    createWindow: () => { winCreated += 1; return new NonDarwinFakeWindow() as unknown as BrowserWindow; },
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => area,
    language: () => 'en',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    deliverState: async () => {},
    companionState: () => ({ mode: 'new-conversation', guideCount: 0, companionEnabled: true }),
    submitToMain: async () => {},
    nativePanel: { available: true, sync: async () => {} },
    log: () => {},
  });
  assertEqual(winRuntime.isUsingNativePanel(), false, 'non-darwin never routes to darwin nativePanel');
  assertEqual(await winRuntime.prewarmWindow(), true, 'non-darwin prewarmWindow still creates Electron fallback');
  assertEqual(winCreated, 1, 'non-darwin created fallback Electron BrowserWindow');
  await winRuntime.shutdown();
});
void h.finish(join(__dirname,'quick-input-delivery-result.json'),'quick-input-delivery').then(code=>process.exitCode=code);
