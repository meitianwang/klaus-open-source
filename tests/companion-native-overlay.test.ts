import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeComputerUse } from '../main/native/computer-use';
import { createOverlayWindow } from '../main/app/computer-use-overlay';
import { NativeOverlayBridge } from '../main/app/native-overlay-bridge';
import { AiCursorOverlay } from '../main/app/ai-cursor-overlay';
import { ComputerUseConfirmCard } from '../main/app/computer-use-confirm-card';
import { PermissionCompanionOverlay } from '../main/app/permission-companion-overlay';
import { ScreenGuideOverlay } from '../main/app/screen-guide-overlay';
import type { ComputerUseBackend } from '../main/services/computer-use/types';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

const HELPER_PATH = join(
  __dirname,
  '../../native/artifacts/computer-use',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'klaus-computer-use-helper.exe' : 'klaus-computer-use-helper',
);

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RSS_LIMIT_BYTES = 45 * 1024 * 1024;

// macOS NSEventModifierFlags bits
const MOD_SHIFT = 1 << 17;
const MOD_CTRL = 1 << 18;
const MOD_OPT = 1 << 19;
const MOD_CMD = 1 << 20;

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function req(method: any, args: Record<string, unknown>, seq: number) {
  return {
    resourceId: 'native-overlay-test',
    operationId: `op-${seq}`,
    generation: 1,
    sequence: seq,
    method,
    args,
  };
}

h.test('Batch B-Fix: real compiled darwin helper enforces active RSS <= 45 MB, strict fields, key guards, and distinct light/dark guide renders', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'klaus-native-overlay-'));
  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
  });
  let seq = 1;
  try {
    await native.initialize();
    assertEqual(native.supportsNativeOverlay(), true, 'real compiled helper reports capabilities.nativeOverlay === true');

    // 1. Cold status & Metal pipelines
    const coldStatus = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof coldStatus.ok, 'boolean', 'overlayStatus.ok is strict boolean');
    assertEqual(coldStatus.ok, true, 'overlayStatus.ok === true');
    assertEqual(typeof coldStatus.sharingNoneEnforced, 'boolean', 'sharingNoneEnforced is strict boolean');
    assertEqual(coldStatus.sharingNoneEnforced, true, 'NSWindowSharingNone enforced');
    assertEqual(typeof coldStatus.reducedMotion, 'boolean', 'reducedMotion is strict boolean');
    assertEqual(typeof coldStatus.displayLinkRunning, 'boolean', 'displayLinkRunning is strict boolean');
    assert(typeof coldStatus.rssBytes === 'number' && coldStatus.rssBytes > 0, 'rssBytes is positive');
    assert((coldStatus.rssBytes as number) <= RSS_LIMIT_BYTES, `cold RSS <= 45 MB (got ${((coldStatus.rssBytes as number) / 1048576).toFixed(2)} MB)`);
    const surfaces = coldStatus.surfaces as Record<string, unknown>;
    for (const skey of ['companionIsland', 'receiptCard', 'pointer', 'guide', 'confirmPill', 'permissionGuide']) {
      assertEqual(typeof surfaces[skey], 'boolean', `surfaces.${skey} is strict boolean`);
    }

    const metal = coldStatus.metal as Record<string, unknown>;
    assert(metal && typeof metal === 'object', 'metal status object present');
    assertEqual(typeof metal.shadersCompiled, 'boolean', 'metal.shadersCompiled is strict boolean');
    assertEqual(metal.shadersCompiled, true, 'all Metal shaders compiled cleanly');
    const pipelines = metal.pipelines as Record<string, unknown>;
    for (const key of ['halo', 'motionBlur', 'inkTrail', 'receiptCard']) {
      assertEqual(typeof pipelines[key], 'boolean', `pipeline.${key} is strict boolean`);
      assertEqual(pipelines[key], true, `pipeline.${key} === true`);
    }

    // 2. Active Companion Island + ACTIVE RSS <= 45 MB check
    const islandRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      phase: 'controlling',
      label: 'Working · Native Metal Island',
      audioLevel: 0.42,
      theme: 'dark',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof islandRes.ok, 'boolean', 'overlayCompanionIsland.ok is strict boolean');
    assertEqual(islandRes.ok, true, 'overlayCompanionIsland succeeded');
    assertEqual(islandRes.visible, true, 'overlayCompanionIsland visible');
    assertEqual(islandRes.sharingNone, false, 'The user can capture the input panel');
    assertEqual(islandRes.nonActivating, true, 'island nonActivating === true');

    const islandStatus = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assert((islandStatus.rssBytes as number) <= RSS_LIMIT_BYTES, `active CompanionIsland RSS <= 45 MB (got ${((islandStatus.rssBytes as number) / 1048576).toFixed(2)} MB)`);

    let guarded = false;
    try { createOverlayWindow({ available: true }, { show: false }); }
    catch (error) { guarded = String(error).includes('Native overlay owns this surface'); }
    assert(guarded, 'all fallback windows must refuse construction when the native surface is available');

    // 3. Receipt Card with autoDismissMs
    const receiptRes = await native.request(req('overlayReceiptCard', {
      visible: true,
      title: '3 steps · 0.4s',
      summary: 'Completed native action batch',
      foldProgress: 1.0,
      theme: 'dark',
      animate: false,
      autoDismissMs: 5000,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(receiptRes.ok, true, 'overlayReceiptCard succeeded');
    assertEqual(receiptRes.autoDismissMs, 5000, 'overlayReceiptCard reports autoDismissMs');

    // 4. Pointer: verify all 5 TS AiCursorStyle enum values map cleanly (no silent fold to 0)
    const expectedStyles: Array<[string, number]> = [
      ['companion', 0],
      ['system', 1],
      ['black', 2],
      ['cua', 3],
      ['clickEffects', 4],
    ];
    for (const [styleName, expectedCode] of expectedStyles) {
      const ptrRes = await native.request(req('overlayPointer', {
        visible: true,
        fromX: 300,
        fromY: 220,
        x: 420,
        y: 280,
        velocityX: 4200,
        velocityY: 1600,
        phase: 'clicking',
        style: styleName,
        pointerSpeed: 'balanced',
        ripple: true,
        rippleProgress: 0.34,
        animate: false,
        theme: 'dark',
      }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assertEqual(ptrRes.ok, true, `overlayPointer(${styleName}) succeeded`);
      assertEqual(ptrRes.styleCode, expectedCode, `overlayPointer(${styleName}) mapped to styleCode ${expectedCode}`);
      assertEqual(ptrRes.pointerSpeed, 'balanced', 'pointerSpeed echoed accurately');
    }

    // 5. Guide: verify real items -> segmentCount > 0, platterCount > 0, active RSS <= 45 MB, and distinct light/dark PNGs
    const guideItems = [
      {
        kind: 'ring',
        x: 340,
        y: 240,
        radius: 42,
        color: '#0ea5e9',
        width: 4.5,
        label: 'Target Control',
        labelX: 400,
        labelY: 224,
        symbol: 'hand.tap.fill',
      },
      {
        kind: 'arrow',
        points: [{ x: 200, y: 310 }, { x: 260, y: 285 }, { x: 300, y: 255 }],
        color: '#10b981',
        width: 4.5,
      },
      {
        kind: 'box',
        x: 240,
        y: 340,
        width: 170,
        height: 46,
        color: '#d97706',
        strokeWidth: 3.5,
        label: 'Inspect Area',
        labelX: 424,
        labelY: 346,
        symbol: 'sparkles',
      },
    ];
    const guideDarkRes = await native.request(req('overlayGuide', {
      visible: true,
      theme: 'dark',
      items: guideItems,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(guideDarkRes.ok, true, 'overlayGuide(dark) succeeded');
    assert(typeof guideDarkRes.segmentCount === 'number' && guideDarkRes.segmentCount >= 6, `overlayGuide segmentCount >= 6 (got ${guideDarkRes.segmentCount})`);
    assertEqual(guideDarkRes.platterCount, 2, 'overlayGuide rendered 2 frosted platters');
    assertEqual(guideDarkRes.ignoresMouseEvents, true, 'guide ignoresMouseEvents === true');

    const guideStatus = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assert((guideStatus.rssBytes as number) <= RSS_LIMIT_BYTES, `active Island+Guide RSS <= 45 MB (got ${((guideStatus.rssBytes as number) / 1048576).toFixed(2)} MB)`);

    // 6. Confirm Pill: exact schema + security key guard (Cmd+Tab, Shift+Tab, Alt+Tab, Ctrl+Tab, repeat Tab ALL rejected)
    const pillRes = await native.request(req('overlayConfirmPill', {
      visible: true,
      requestId: 'pill-1',
      label: 'Send Message',
      timeoutMs: 3000,
      autoCountdown: false,
      x: 500,
      y: 340,
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(pillRes.ok, true, 'overlayConfirmPill succeeded');
    assertEqual(pillRes.visible, true, 'the host requires a strict visibility acknowledgement');
    assertEqual(pillRes.label, 'Send Message', 'confirmPill echoes label');
    assertEqual(pillRes.timeoutMs, 3000, 'confirmPill echoes timeoutMs');
    assertEqual(pillRes.autoCountdown, false, 'confirmPill echoes strict boolean autoCountdown');
    assertEqual(pillRes.progressRing, true, 'confirmPill renders progress ring');
    assertEqual(pillRes.hoverPauseSupported, false, 'confirmPill does not expose fake hover pause');
    assertEqual(typeof pillRes.hasShadow, 'boolean', 'confirmPill.hasShadow is strict boolean');
    assertEqual(pillRes.hasShadow, true, 'confirmPill enables rounded floating shadow');
    assertEqual(pillRes.roundedShadow, true, 'confirmPill renders rounded CALayer shadowPath');
    assertEqual(pillRes.windowShadow, false, 'confirmPill disables rectangular WindowServer shadow');
    assertEqual(typeof pillRes.backgroundBlurApplied, 'boolean', 'confirmPill.backgroundBlurApplied is strict boolean');
    assertEqual(pillRes.backgroundBlurApplied, true, 'confirmPill applies corner-clipped backdrop blur');

    for (const [desc, keyEv] of [
      ['Cmd+Tab', { keyCode: 48, modifiers: MOD_CMD, isRepeat: false }],
      ['Shift+Tab', { keyCode: 48, modifiers: MOD_SHIFT, isRepeat: false }],
      ['Alt+Tab', { keyCode: 48, modifiers: MOD_OPT, isRepeat: false }],
      ['Ctrl+Tab', { keyCode: 48, modifiers: MOD_CTRL, isRepeat: false }],
      ['repeat Tab', { keyCode: 48, modifiers: 0, isRepeat: true }],
      ['Cmd+Esc', { keyCode: 53, modifiers: MOD_CMD, isRepeat: false }],
    ] as const) {
      const guardRes = await native.request(req('overlayConfirmPill', { testKeyEvent: keyEv }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assertEqual(guardRes.accepted, false, `${desc} must NOT approve or cancel confirm pill`);
      assertEqual(guardRes.stillActive, true, `confirm pill remains active after ${desc}`);
    }
    const pureTabRes = await native.request(req('overlayConfirmPill', { testKeyEvent: { keyCode: 48, modifiers: 0, isRepeat: false } }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(pureTabRes.accepted, true, 'pure single Tab approves confirm pill');
    assertEqual(pureTabRes.action, 'allow', 'pure single Tab action === allow');
    assertEqual(pureTabRes.stillActive, false, 'confirm pill hides after pure Tab');

    // Re-open confirm pill and test pure Esc
    await native.request(req('overlayConfirmPill', { visible: true, requestId: 'pill-2', label: 'Delete Draft', timeoutMs: 3000, autoCountdown: false }, seq++), AbortSignal.timeout(5000));
    const pureEscRes = await native.request(req('overlayConfirmPill', { testKeyEvent: { keyCode: 53, modifiers: 0, isRepeat: false } }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(pureEscRes.accepted, true, 'pure single Esc cancels confirm pill');
    assertEqual(pureEscRes.action, 'deny', 'pure single Esc action === deny');

    // 7. Close live-control surfaces and verify idle RSS remains <= 45 MB
    const closeRes = await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof closeRes.ok, 'boolean', 'overlayCloseAll.ok is strict boolean');
    assertEqual(closeRes.ok, true, 'overlayCloseAll succeeded');
    const idleStatus = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(idleStatus.displayLinkRunning, false, 'CVDisplayLink stopped when idle');
    assert((idleStatus.rssBytes as number) <= RSS_LIMIT_BYTES, `idle RSS after live-control closeAll <= 45 MB (got ${((idleStatus.rssBytes as number) / 1048576).toFixed(2)} MB)`);

    // 8. Permission Guide: verify host-reported status + microphone + restart button (and <= 45 MB in onboarding helper session)
    const permRes = await native.request(req('overlayPermissionGuide', {
      visible: true,
      language: 'en',
      focusedKind: 'microphone',
      screenRecording: 'granted',
      accessibility: 'denied',
      microphone: 'granted',
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(permRes.ok, true, 'overlayPermissionGuide succeeded');
    assertEqual(permRes.screenRecording, true, 'permissionGuide respects host screenRecording=granted');
    assertEqual(permRes.accessibility, false, 'permissionGuide respects host accessibility=denied');
    assertEqual(permRes.microphone, true, 'permissionGuide respects host microphone=granted');
    assertEqual(permRes.restartButton, true, 'permissionGuide exposes restart button');
    assertEqual(typeof permRes.hasShadow, 'boolean', 'permissionGuide.hasShadow is strict boolean');
    assertEqual(permRes.hasShadow, true, 'permissionGuide enables rounded floating shadow');
    assertEqual(permRes.roundedShadow, true, 'permissionGuide renders rounded CALayer shadowPath');
    assertEqual(permRes.windowShadow, false, 'permissionGuide disables rectangular WindowServer shadow');
    assertEqual(typeof permRes.backgroundBlurApplied, 'boolean', 'permissionGuide.backgroundBlurApplied is strict boolean');
    assertEqual(permRes.backgroundBlurApplied, true, 'permissionGuide applies corner-clipped backdrop blur');
    assertEqual(permRes.accessibilityStatus, 'denied', 'permissionGuide echoes raw accessibilityStatus');
    assertEqual(permRes.screenRecordingStatus, 'granted', 'permissionGuide echoes raw screenRecordingStatus');

    const permOnlyHelper = new NativeComputerUse({ command: { executable: HELPER_PATH, args: [] }, platform: 'darwin' });
    try {
      await permOnlyHelper.initialize();
      await permOnlyHelper.request(req('overlayPermissionGuide', {
        visible: true,
        language: 'en',
        focusedKind: 'accessibility',
        screenRecording: 'granted',
        accessibility: 'denied',
        microphone: 'granted',
        theme: 'dark',
      }, 1), AbortSignal.timeout(5000));
      const permSt = await permOnlyHelper.request(req('overlayStatus', {}, 2), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assert((permSt.rssBytes as number) <= RSS_LIMIT_BYTES, `active PermissionGuide RSS <= 45 MB (got ${((permSt.rssBytes as number) / 1048576).toFixed(2)} MB)`);
      await permOnlyHelper.request(req('overlayCloseAll', {}, 3), AbortSignal.timeout(5000));
    } finally {
      await permOnlyHelper.close();
    }

    // 9. Test-only PNG snapshot checks (verifying distinct light/dark guide renders + island snapshot + error path)
    await native.request(req('overlayGuide', { visible: true, theme: 'dark', items: guideItems }, seq++), AbortSignal.timeout(5000));
    const guideDarkPngPath = join(dir, 'guide-dark.png');
    const guideLightPngPath = join(dir, 'guide-light.png');
    const snapDarkRes = await native.request(req('overlaySnapshot', { surface: 'guide', outputPath: guideDarkPngPath, theme: 'dark' }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(snapDarkRes.ok, true, 'guide dark snapshot succeeded');

    const guideLightRes = await native.request(req('overlayGuide', { visible: true, theme: 'light', items: guideItems }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(guideLightRes.ok, true, 'overlayGuide(light) succeeded');
    const snapLightRes = await native.request(req('overlaySnapshot', { surface: 'guide', outputPath: guideLightPngPath, theme: 'light' }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(snapLightRes.ok, true, 'guide light snapshot succeeded');

    const darkBytes = readFileSync(guideDarkPngPath);
    const lightBytes = readFileSync(guideLightPngPath);
    assert(darkBytes.subarray(0, 8).equals(PNG_SIG) && lightBytes.subarray(0, 8).equals(PNG_SIG), 'guide light & dark snapshots are valid PNGs');
    assert(sha256Hex(darkBytes) !== sha256Hex(lightBytes), 'guide light & dark PNG SHA256 must differ');

    await native.request(req('overlayCompanionIsland', { visible: true, form: 'collapsed', phase: 'controlling', label: 'Working · Native Metal Island', audioLevel: 0.42, theme: 'dark', animate: false }, seq++), AbortSignal.timeout(5000));
    const snapPath = join(dir, 'island-snap.png');
    const snapRes = await native.request(req('overlaySnapshot', {
      surface: 'companionIsland',
      outputPath: snapPath,
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof snapRes.ok, 'boolean', 'overlaySnapshot.ok is strict boolean');
    assertEqual(snapRes.ok, true, 'overlaySnapshot succeeded');
    const pngBytes = readFileSync(snapPath);
    assert(pngBytes.length > 500 && pngBytes.subarray(0, 8).equals(PNG_SIG), 'island snapshot is a valid non-empty PNG');

    const badSnap = await native.request(req('overlaySnapshot', { surface: 'companionIsland' }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof badSnap.ok, 'boolean', 'overlaySnapshot error ok is strict boolean');
    assertEqual(badSnap.ok, false, 'overlaySnapshot rejects missing outputPath');
    assert(typeof badSnap.error === 'string' && badSnap.error.length > 0, 'overlaySnapshot returns descriptive error');

    await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000));
    const hiddenRouting = await native.request(req('setVirtualInputRouting', { enabled: true }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(hiddenRouting.nativeOverlayActive, false, 'panel must already be hidden');
    assertEqual(hiddenRouting.enabled, false, 'a stale activation cannot start global text capture');
    assertEqual(hiddenRouting.tapActive, false, 'the hidden panel installs no keyboard tap');
    assertEqual(hiddenRouting.swallowsExternalKeys, false, 'other apps keep physical keys');
    const vrRes = await native.request(req('setVirtualInputRouting', { enabled: false }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof vrRes.enabled, 'boolean', 'setVirtualInputRouting.enabled is strict boolean');
  } finally {
    await native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('native utility panels share a process, protect capture and defer recycling until the last close', async () => {
  if (process.platform !== 'darwin') return;
  const native = new NativeComputerUse({ command: { executable: HELPER_PATH }, canStartPermissionGuide: () => true });
  const bridge = new NativeOverlayBridge(native, () => native.supportsNativeOverlay(), () => {});
  try {
    await native.initialize();
    const panels = [
      await bridge.utility('notes', true, { language: 'zh', taskNotes: [{ id: 'a', text: 'Read schedule' }] }),
      await bridge.utility('diagnostics', true, { fgLabel: 'Calendar' }),
      await bridge.utility('canvas', true, { id: 'one', width: 300, height: 180, ink: [], shapes: [] }),
      await bridge.utility('canvas', true, { id: 'two', width: 220, height: 100, ink: [], shapes: [] }),
    ];
    assert(panels.every(p => p?.visible === true && p.sharingNone === true), 'all utility panels protected');
    assertEqual(new Set(panels.map(p => p?.windowNumber)).size, 4, 'distinct native windows');
    await new Promise(resolve => setTimeout(resolve, 500));
    const status = await bridge.status();
    console.log('Utility panel RSS bytes', status?.rssBytes);
    assert(Number(status?.rssBytes) <= RSS_LIMIT_BYTES, 'utility panels stay within budget');
    await bridge.utility('notes', false);
    await bridge.utility('diagnostics', false);
    await bridge.utility('canvas', false, { id: 'one' });
    assertEqual(await bridge.permissionGuide({ visible: true }), null, 'last canvas still owns its process');
    assertEqual((await bridge.status())?.pid, status?.pid, 'last window survives');
    await bridge.utility('canvas', false, { id: 'two' });
    assertEqual((await bridge.permissionGuide({ visible: true }))?.visible, true, 'idle grant flow starts');
  } finally { await native.close(); }
});

h.test('native overlay 10-round panel reuse + permissionGuide stress test stays <= 45 MB RSS without monotonic leak', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  let busy = true;
  const native = new NativeComputerUse({
    canStartPermissionGuide: () => !busy,
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
  });
  let seq = 1;
  try {
    await native.initialize();

    const altRssBytes: number[] = [];
    for (let i = 1; i <= 5; i++) {
      const theme = i % 2 === 1 ? 'dark' : 'light';
      await native.request(req('overlayCompanionIsland', {
        visible: true,
        form: 'collapsed',
        phase: 'controlling',
        label: `Cycle ${i}`,
        theme,
        animate: false,
      }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayReceiptCard', {
        visible: true,
        title: `Done ${i}`,
        summary: `Completed batch ${i}`,
        theme,
        animate: false,
      }, seq++), AbortSignal.timeout(5000));
      const st = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      const rss = st.rssBytes as number;
      altRssBytes.push(rss);
      assert(rss <= RSS_LIMIT_BYTES, `island<->receipt cycle ${i} RSS <= 45 MB (got ${(rss / 1048576).toFixed(2)} MB)`);
    }

    const fullActiveRssBytes: number[] = [];
    const fullAfterCloseRssBytes: number[] = [];
    const stressGuideItems = [
      { kind: 'ring', x: 340, y: 230, radius: 44, color: '#0ea5e9', label: 'Click Submit', symbol: 'hand.tap.fill' },
      { kind: 'box', x: 210, y: 340, width: 190, height: 46, color: '#d97706', label: 'Review Field', symbol: 'sparkles' },
    ];
    for (let i = 1; i <= 10; i++) {
      const theme = i % 2 === 1 ? 'dark' : 'light';
      await native.request(req('overlayCompanionIsland', {
        visible: true,
        form: 'collapsed',
        phase: 'controlling',
        label: `Full ${i}`,
        theme,
        animate: false,
      }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayGuide', { visible: true, theme, items: stressGuideItems }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayPointer', { visible: true, x: 380 + i * 12, y: 260, style: 'companion', theme, animate: false }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayConfirmPill', {
        visible: true,
        requestId: `stress-${i}`,
        label: 'Send Message',
        timeoutMs: 3000,
        autoCountdown: false,
        theme,
      }, seq++), AbortSignal.timeout(5000));
      const activeSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      const activeRss = activeSt.rssBytes as number;
      fullActiveRssBytes.push(activeRss);
      assert(activeRss <= RSS_LIMIT_BYTES, `full lifecycle cycle ${i} active RSS <= 45 MB (got ${(activeRss / 1048576).toFixed(2)} MB)`);

      await native.request(req('overlayReceiptCard', { visible: true, title: '4 steps', summary: `Cycle ${i}`, theme, animate: false }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000));
      const closeSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      const closeRss = closeSt.rssBytes as number;
      fullAfterCloseRssBytes.push(closeRss);
      assert(closeRss <= RSS_LIMIT_BYTES, `full lifecycle cycle ${i} afterClose RSS <= 45 MB (got ${(closeRss / 1048576).toFixed(2)} MB)`);
    }

    await sleep(1500);
    const settledSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const settledRss = settledSt.rssBytes as number;
    assert(settledRss <= RSS_LIMIT_BYTES, `post-1.5s settled RSS <= 45 MB (got ${(settledRss / 1048576).toFixed(2)} MB)`);

    let deferred = false;
    try {
      await native.request(req('overlayPermissionGuide', { visible: true }, seq++), AbortSignal.timeout(5000));
    } catch (error) { deferred = String(error).includes('deferred'); }
    assert(deferred, 'active work defers permission onboarding');
    const busySt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(busySt.pid, settledSt.pid, 'active work retains the helper');
    busy = false;
    const started = Date.now();
    await native.request(req('overlayPermissionGuide', {
      visible: true,
      language: 'en',
      focusedKind: 'accessibility',
      screenRecording: 'granted',
      accessibility: 'denied',
      microphone: 'granted',
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000));
    const permSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const shownMs = Date.now() - started;
    assert(permSt.pid !== settledSt.pid, 'idle permission onboarding retires the previous renderer');
    let retired = false;
    try { process.kill(Number(settledSt.pid), 0); } catch (err) { retired = (err as NodeJS.ErrnoException).code === 'ESRCH'; }
    assert(retired, 'prior renderer exited before the permission panel opened');
    await native.request(req('overlayPermissionGuide', { visible: true, language: 'zh' }, seq++), AbortSignal.timeout(5000));
    await sleep(1500);
    const refreshed = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(refreshed.pid, permSt.pid, 'permission updates reuse the new process');
    const permRss = Math.max(permSt.rssBytes as number, refreshed.rssBytes as number);
    console.log('Permission lifecycle', { before: settledSt.pid, after: refreshed.pid, shownMs, permRss });
    console.log('Overlay RSS bytes', JSON.stringify({ altRssBytes, fullActiveRssBytes, fullAfterCloseRssBytes, settledRss, permRss }));
    assert(permRss <= 42 * 1024 * 1024,`post-10-cycle permissionGuide RSS <= 42 MiB (got ${(permRss / 1048576).toFixed(2)} MB)`);
    await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000));

    const tailDriftMb = (fullAfterCloseRssBytes[9]! - fullAfterCloseRssBytes[1]!) / 1048576;
    assert(tailDriftMb <= 1.5, `no monotonic RSS leak across cycles 2..10 (delta ${tailDriftMb.toFixed(2)} MB <= 1.5 MB)`);
  } finally {
    await native.close();
  }
});

h.test('Batch B-Fix: TS overlay managers preserve semantic colors, timeout method, microphone/restart, and zero BrowserWindow creation', async () => {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const fakeBackend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async r => {
      calls.push({ method: r.method, args: r.args });
      return { ok: true, visible: r.args.requestId !== 'req-hidden' };
    },
    close: async () => ({ complete: true }),
  };
  const bridge = new NativeOverlayBridge(fakeBackend, () => true);

  const cursor = new AiCursorOverlay({ log: () => {}, nativeOverlay: bridge, style: () => 'cua' });
  const guide = new ScreenGuideOverlay({ log: () => {}, nativeOverlay: bridge });
  const decisions: Array<{ id: string; decision: string; method: string }> = [];
  const confirm = new ComputerUseConfirmCard({
    language: () => 'en',
    log: () => {},
    nativeOverlay: bridge,
    onDecision: (id, decision, method) => { decisions.push({ id, decision, method }); },
  });
  let restarted = 0;
  const perm = new PermissionCompanionOverlay({
    language: () => 'en',
    checkPermissions: async () => ({ screenRecording: 'granted', accessibility: 'denied', microphone: 'granted' }),
    onAllGranted: () => {},
    onRestart: () => { restarted += 1; },
    nativeOverlay: bridge,
  });

  try {
    cursor.showAt({ x: 300, y: 200 }, { phase: 'moving', pointerSpeed: 'fast' });
    cursor.showAt({ x: 300, y: 200 }, { phase: 'clicking', button: 'left', pointerSpeed: 'fast' });
    const expiresAtMs = Date.now() + 8000;
    guide.render([
      {
        id: 'ann-1',
        sessionId: 's1',
        shape: 'circle',
        x: 300,
        y: 200,
        radius: 36,
        color: 'warning',
        label: 'Native Ink',
        createdAtMs: Date.now(),
        expiresAtMs,
      } as any,
    ]);
    confirm.present({
      requestId: 'req-native-1',
      actionLabel: 'Confirm Action',
      mode: 'pacing',
      timeoutMs: 2500,
      bounds: { x: 400, y: 300, width: 220, height: 40 },
    } as any);
    bridge.dispatchAction({ surface: 'confirmPill', action: 'allow', requestId: 'req-native-1', method: 'timeout' });

    await perm.show('microphone');
    bridge.dispatchAction({ surface: 'permissionGuide', action: 'restart' });

    const ptrCall = calls.find(c => c.method === 'overlayPointer');
    assert(ptrCall && ptrCall.args.style === 'cua', 'AiCursorOverlay forwards style enum to native overlay');

    const guideCall = calls.find(c => c.method === 'overlayGuide');
    const guideItem = ((guideCall?.args.items as Array<Record<string, unknown>>) ?? [])[0];
    assert(guideItem && guideItem.color === '#d97706', `ScreenGuideOverlay maps semantic color "warning" to "#d97706" (got ${String(guideItem?.color)})`);
    assertEqual(guideItem?.symbol, 'hand.tap.fill', 'ScreenGuideOverlay forwards symbol for ring');
    assertEqual(guideItem?.expiresAtMs, expiresAtMs, 'ScreenGuideOverlay forwards expiresAtMs');

    assertEqual(decisions.length, 1, 'native confirmPill timeout resolved callback');
    assertEqual(decisions[0]!.decision, 'allow', 'confirmPill decision === allow');
    assertEqual(decisions[0]!.method, 'timeout', 'confirmPill preserves timeout method (not mis-mapped to click)');

    confirm.present({
      requestId: 'req-hidden', sessionId: 's1', actionLabel: 'Confirm', reason: 'Send message',
      riskCategory: 'send', mode: 'confirm', timeoutMs: 15000,
      targetDip: { x: 500, y: 400 }, bounds: { x: 400, y: 300, width: 312, height: 106 },
    });
    await new Promise(resolve => setImmediate(resolve));
    assertEqual(decisions[1]?.method, 'aborted', 'an invisible confirmation immediately fails closed');
    assertEqual(decisions[1]?.decision, 'deny', 'an invisible confirmation cannot allow input');
    const permCall = calls.find(c => c.method === 'overlayPermissionGuide');
    assertEqual(permCall?.args.screenRecording, 'granted', 'PermissionCompanionOverlay forwards screenRecording');
    assertEqual(permCall?.args.accessibility, 'denied', 'PermissionCompanionOverlay forwards accessibility');
    assertEqual(permCall?.args.microphone, 'granted', 'PermissionCompanionOverlay forwards microphone');
    assertEqual(restarted, 1, 'PermissionCompanionOverlay handles native restart action');

    // Verify ZERO Electron BrowserWindows were constructed on any manager!
    assertEqual((cursor as any).window, undefined, 'AiCursorOverlay created 0 BrowserWindows');
    assertEqual((guide as any).windows.size, 0, 'ScreenGuideOverlay created 0 BrowserWindows');
    assertEqual((confirm as any).window, undefined, 'ComputerUseConfirmCard created 0 BrowserWindows');
    assertEqual((perm as any).window, undefined, 'PermissionCompanionOverlay created 0 BrowserWindows');
  } finally {
    cursor.destroy();
    guide.destroy();
    confirm.destroy();
    perm.destroy();
  }
});

h.test('Native glass input stays docked, takes focus only on request and uses <= 45 MB RSS', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) {
    return;
  }
  const actions: Array<Record<string, unknown>> = [];
  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
    onOverlayAction: ev => { actions.push(ev as unknown as Record<string, unknown>); },
  });
  let seq = 1;
  try {
    await native.initialize();

    const beforeSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const initialFront = String(beforeSt.frontmostBundleId ?? '');

    // 1. Collapsed form (456x48 capsule + shadow pad) with system glass, non-activating.
    const colRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      phase: 'controlling',
      label: 'Working · System Settings',
      language: 'en',
      canPause: true,
      canStop: true,
      theme: 'light',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(colRes.ok, true, 'collapsed native companion island opens');
    assertEqual(colRes.visible, true, 'collapsed island visible=true');
    assertEqual(colRes.canBecomeKeyWindow, false, 'KlausCompanionPanel never becomes key window');
    assertEqual(colRes.nonActivating, true, 'NSWindowStyleMaskNonactivatingPanel enforced on companion panel');
    assertEqual(colRes.sharingNone, false, 'The input panel is visible to system screenshots');
    assertEqual(colRes.glassBackdropApplied, true, 'system glass blur enabled');
    if (Number(require('node:os').release().split('.')[0]) >= 25) {
      assertEqual(colRes.backgroundBlurEngine, 'NSGlassEffectView', 'public system glass on macOS 26 and later');
    } else {
      assert(['CABackdropLayer', 'NSVisualEffectView'].includes(String(colRes.backgroundBlurEngine)), 'legacy blur available');
    }
    const colBounds = colRes.bounds as { width: number; height: number };
    assertEqual(colRes.status, 'Working', 'the compact call shows a single localized state');
    assertEqual(colBounds.width, 240, 'Fixed input width');
    assertEqual(colBounds.height, 36, 'Single line input height');
    assertEqual(colRes.placeholder, 'Control computer', 'Keyboard entry remains available while working');
    assertEqual(colRes.showsStop, true, 'Work can be stopped without opening another view');

    const answer = await native.request(req('overlayCompanionIsland', {
      visible: true, form: 'collapsed', voiceActive: true, phase: 'listening', language: 'zh',
      replyText: '当前微雨，19°C。',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(answer.status, '聆听中', 'listening state is independent of reply output');
    assertEqual(answer.placeholder, '说话或打字', 'Voice and typing are available together');
    assertEqual(answer.showsNotice, false, 'No connection notice on a healthy call');
    assert(Number(answer.answerWindowNumber) > 0 && answer.answerWindowNumber !== answer.windowNumber,
      'the answer appears in its own panel while collapsed');

    // A separate reply window keeps the text field at the same position.
    const expRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'expanded',
      phase: 'listening',
      label: 'Listening',
      language: 'zh',
      voiceActive: true,
      canPause: true,
      canStop: true,
      canUndo: true,
      replyText: '已为您打开系统设置并高亮位置开关。',
      theme: 'dark',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(expRes.ok, true, 'expanded native companion island opens');
    assertEqual(expRes.canBecomeKeyWindow, false, 'expanded panel stays non-activating');
    const expBounds = expRes.bounds as { width: number; height: number };
    assertEqual(expBounds.height, colBounds.height, 'Focusing or displaying replies preserves the dock height');
    const afterExpFront = String(expRes.frontmostBundleId ?? '');
    if (initialFront && afterExpFront) {
      assertEqual(afterExpFront, initialFront, 'opening expanded native panel causes 0 foreground app switches');
    }

    // 3. D2-FIX-02 (pre-focus): Real NSTextInputClient mounted, non-activating by default, zero cross-app key capture.
    assertEqual(expRes.hasTextField, true, 'expanded native companion hosts lightweight AppKit NSTextInputClient view');
    assertEqual(expRes.isInputFocused, false, 'expanded panel stays non-activating until user explicitly focuses input');

    // Global virtual key router MUST NOT swallow regular keys from other apps while expanded!
    const vkeyRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      testVirtualKey: { keyCode: 0, text: 'a' },
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(vkeyRes.consumed, false, 'D2-FIX-02: non-Esc virtual key is never swallowed across other apps');

    // 4. D2-FIX-05: Concurrent status refresh during atomic pointer passthrough must NOT reset ignoresMouseEvents or alphaValue.
    const stBeforePt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const islandRect = stBeforePt.islandBounds as { x: number; y: number; width: number; height: number };
    const ptX = islandRect.x + islandRect.width * 0.5;
    const ptY = islandRect.y + islandRect.height * 0.5;
    const ptBegin = await native.request(req('overlayCompanionIsland', {
      testBeginPassthrough: { x: ptX, y: ptY },
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(ptBegin.active, true, 'D2-FIX-05: beginPointerPassthrough activates inside island bounds');
    assertEqual(ptBegin.ignoresMouseEvents, true, 'D2-FIX-05: passthrough enables ignoresMouseEvents=true');

    const ptRefresh = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'expanded',
      phase: 'controlling',
      label: 'Mid-Click Refresh',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(ptRefresh.ignoresMouseEvents, true, 'D2-FIX-05: concurrent refresh preserves ignoresMouseEvents=true during passthrough');
    assert(Number(ptRefresh.alphaValue) <= 0.25, `D2-FIX-05: concurrent refresh preserves dimmed alpha during passthrough (got ${String(ptRefresh.alphaValue)})`);

    const ptEnd = await native.request(req('overlayCompanionIsland', {
      testEndPassthrough: true,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(ptEnd.ignoresMouseEvents, false, 'D2-FIX-05: endPointerPassthrough restores ignoresMouseEvents=false');
    assert(Number(ptEnd.alphaValue) >= 0.95, `D2-FIX-05: endPointerPassthrough restores full alpha (got ${String(ptEnd.alphaValue)})`);

    // D2-FIX-05: Explicit dodgePoint relocates island away from target coordinate.
    const dodgeRes = await native.request(req('overlayCompanionIsland', {
      dodgePoint: { x: ptX, y: ptY },
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(dodgeRes.dodged, true, 'D2-FIX-05: dodgePoint RPC succeeds');
    const dodgedRect = dodgeRes.bounds as { x: number; y: number; width: number; height: number };
    const stillCovering = ptX >= dodgedRect.x && ptX <= dodgedRect.x + dodgedRect.width && ptY >= dodgedRect.y && ptY <= dodgedRect.y + dodgedRect.height;
    assertEqual(stillCovering, false, 'D2-FIX-05: dodgePoint moves island clear of target coordinate');

    // The menu and the inline buttons use the same action dispatch.
    for (const btn of ['pause', 'toggleMute', 'undo', 'stop']) {
      await native.request(req('overlayCompanionIsland', {
        visible: true,
        testButtonAction: btn,
      }, seq++), AbortSignal.timeout(5000));
    }
    await new Promise(resolve => setTimeout(resolve, 120));
    for (const expectedAction of ['pause', 'toggleMute', 'undo', 'stopSession']) {
      assert(actions.some(a => a.surface === 'companionIsland' && a.action === expectedAction), `native icon button emits action=${expectedAction}`);
    }

    // Ignore saved positions from older clients when returning from a dodge.
    const restored = await native.request(req('overlayCompanionIsland', {
      visible: true, phase: 'idle', muted: true, language: 'zh', anchor: 'left', xRatio: 0, yRatio: 0.8,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const dock = restored.bounds as { x: number; y: number };
    assertEqual(dock.x, islandRect.x, 'The panel returns to the horizontal center');
    assertEqual(dock.y, islandRect.y, 'The panel stays at the top');
    assertEqual(restored.placeholder, '控制电脑', 'Idle input is always visible');
    assertEqual(restored.showsStop, false, 'The idle input provides a microphone button');
    assert(!actions.some(a => a.action === 'moved'), 'Native layout never persists a drag');

    // 7. D2-FIX-06: Active steady-state native glass companion RSS strictly <= 43.5 MB (>= 1.5 MB headroom under 45 MB ceiling).
    const steadySt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const steadyRss = Number(steadySt.rssBytes ?? 0);
    console.log('Active panel RSS bytes', steadyRss);
    assert(steadyRss > 0 && steadyRss <= 43.5 * 1024 * 1024, `D2-FIX-06 active native glass panel RSS <= 43.5 MB (got ${(steadyRss / 1048576).toFixed(2)} MB)`);

    // 8. D2-FIX-02 (IME focus & full NSTextInputClient protocol):
    //    - Hybrid key focus -> markedRange/selectedRange/attributedSubstringForProposedRange consistency
    //    - unmarkText commits marked text (never silently drops it)
    //    - Cmd+A real full-text selection + deleteBackward clears all
    //    - setVirtualInputRouting(true) while native panel visible/focused NEVER swallows external or IME keys
    const focusRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      testFocusInput: true,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(focusRes.isInputFocused, true, 'explicit input focus activates hybrid NSTextInputClient focus');
    assertEqual(focusRes.canBecomeKeyWindow, true, 'canBecomeKeyWindow temporarily enabled during IME input');

    const vrProbe = await native.request(req('setVirtualInputRouting', { enabled: true }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(vrProbe.nativeOverlayActive, true, 'D2-FIX-02: setVirtualInputRouting observes active native overlay');
    assertEqual(vrProbe.tapActive, false, 'only the native input client receives marked text');
    assertEqual(vrProbe.inputFocused, true, 'D2-FIX-02: setVirtualInputRouting observes focused native IME input');
    assertEqual(vrProbe.swallowsExternalKeys, false, 'D2-FIX-02: VirtualInputTap never swallows external or IME keys while native panel is active');
    await native.request(req('setVirtualInputRouting', { enabled: false }, seq++), AbortSignal.timeout(5000));

    const imeProtoRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      testImeProtocolProbe: true,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(imeProtoRes.ok, true, 'D2-FIX-02: NSTextInputClient protocol probe succeeded');
    assertEqual(imeProtoRes.markedRangeLocation, 2, 'D2-FIX-02: markedRange starts after committed CJK prefix');
    assertEqual(imeProtoRes.markedRangeLength, 6, 'D2-FIX-02: markedRange covers full marked preedit');
    assertEqual(imeProtoRes.selectedRangeLocation, 4, 'D2-FIX-02: selectedRange incorporates markedSelectedRange offset');
    assertEqual(imeProtoRes.selectedRangeLength, 4, 'D2-FIX-02: selectedRange incorporates markedSelectedRange length');
    assertEqual(imeProtoRes.attributedMarkedSubstring, 'shijie', 'D2-FIX-02: attributedSubstringForProposedRange includes markedText');
    assertEqual(imeProtoRes.afterUnmark, '你好shijie', 'D2-FIX-02: unmarkText commits markedText instead of dropping it');
    assertEqual(imeProtoRes.hasMarkedAfterUnmark, false, 'D2-FIX-02: hasMarkedText is false after unmarkText');
    assertEqual(imeProtoRes.selectAllLocation, 0, 'D2-FIX-02: Cmd+A selects from location 0');
    assertEqual(imeProtoRes.selectAllLength, 8, 'D2-FIX-02: Cmd+A selects full storage length');
    assertEqual(imeProtoRes.afterDeleteAll, '', 'D2-FIX-02: deleteBackward after Cmd+A clears entire draft');

    const imeRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      testImeMarked: 'nihao',
      testImeCommit: '你好屏幕协作',
      submit: true,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(imeRes.conformsToTextInputClient, true, 'inline input view conforms to real AppKit NSTextInputClient');
    assertEqual(imeRes.hadMarkedBeforeCommit, true, 'marked Pinyin preedit state activates before commit');
    assertEqual(imeRes.hasMarkedAfterCommit, false, 'marked state clears cleanly after commit');
    assertEqual(imeRes.draftText, '', 'Chinese IME submit clears inline input draft');
    assertEqual(imeRes.isInputFocused, false, 'submit immediately resigns input focus');
    assertEqual(imeRes.canBecomeKeyWindow, false, 'submit immediately restores canBecomeKeyWindow=false');
    await new Promise(resolve => setTimeout(resolve, 120));
    const submitAction = actions.find(a => a.surface === 'companionIsland' && a.action === 'submit');
    assert(submitAction && submitAction.text === '你好屏幕协作', `Chinese IME submit delivers exact UTF-8 text (got ${JSON.stringify(submitAction)})`);

    // Switching to another app immediately resigns key input focus (zero cross-app key capture).
    await native.request(req('overlayCompanionIsland', { visible: true, testFocusInput: true }, seq++), AbortSignal.timeout(5000));
    const externalRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      testSimulateExternalAppActivated: true,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(externalRes.isInputFocused, false, 'activating another app immediately resigns input focus');
    assertEqual(externalRes.canBecomeKeyWindow, false, 'activating another app immediately restores canBecomeKeyWindow=false');

    // 9. D2-FIX-04: Tiered public glass fallback (NSGlassEffectView on macOS 26+, NSVisualEffectView on macOS 13-25)
    //    with border layer strictly ABOVE public glass and islandClipLayer hidden underneath.
    const pubGlassRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      phase: 'controlling',
      label: 'Public Glass Test',
      theme: 'dark',
      forceGlassFallback: 'public',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(pubGlassRes.glassBackdropApplied, true, 'D2-FIX-04: public glass fallback preserves true system blur');
    assertEqual(pubGlassRes.borderAboveGlass, true, 'D2-FIX-04: 1pt specular border renders above public glass view');
    assertEqual(pubGlassRes.clipLayerHiddenForPublicGlass, true, 'D2-FIX-04: islandClipLayer hidden underneath behindWindow public glass');
    assert(
      pubGlassRes.backgroundBlurEngine === 'NSGlassEffectView' || pubGlassRes.backgroundBlurEngine === 'NSVisualEffectView',
      `D2-FIX-04: public fallback selects NSGlassEffectView or NSVisualEffectView (got ${String(pubGlassRes.backgroundBlurEngine)})`,
    );

    const vevGlassRes = await native.request(req('overlayCompanionIsland', {
      visible: true,
      form: 'collapsed',
      phase: 'controlling',
      label: 'VisualEffect Fallback Test',
      theme: 'light',
      forceGlassFallback: 'visualEffect',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(vevGlassRes.glassBackdropApplied, true, 'D2-FIX-04: NSVisualEffectView fallback preserves true system blur');
    assertEqual(vevGlassRes.backgroundBlurEngine, 'NSVisualEffectView', 'D2-FIX-04: NSVisualEffectView engine active when forced');
    assertEqual(vevGlassRes.borderAboveGlass, true, 'D2-FIX-04: 1pt specular border renders above NSVisualEffectView');
    assertEqual(vevGlassRes.clipLayerHiddenForPublicGlass, true, 'D2-FIX-04: islandClipLayer hidden underneath NSVisualEffectView');

    const receipts = [
      ['Ready', 88],
      ['First\nSecond', 106],
      ['中文'.repeat(18), 106],
      ['One\nTwo\nThree\nFour', 124],
    ] as const;
    for (const [summary, height] of receipts) {
      await native.request(req('overlayCompanionIsland', {
        visible: true, form: 'collapsed', animate: false,
      }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayCompanionIsland', {
        visible: true, form: 'expanded', animate: true,
      }, seq++), AbortSignal.timeout(5000));
      await native.request(req('overlayReceiptCard', {
        visible: true, title: 'Done', summary, autoDismissMs: 0,
      }, seq++), AbortSignal.timeout(5000));
      // Wait past the preceding island resize. A stale animation must not crop the card.
      await new Promise(resolve => setTimeout(resolve, 250));
      const start = actions.length;
      const click = await native.request(req('overlayCompanionIsland', {
        testButtonAction: 'receipt',
      }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assertEqual(click.ok, true, 'title, body and center route to the receipt click handler');
      assertEqual(click.height, height, 'receipt fits one to three lines after resizing');
      const status = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
      assertEqual((status.surfaces as Record<string, boolean>).receiptCard, false, 'center click hides receipt');
      assertEqual(actions.slice(start).filter(a => a.surface === 'receiptCard' && a.action === 'dismiss').length, 1, 'one dismissal per click');
    }

    // Even after loading macOS IMK + both public glass views in the same process, RSS stays tightly bounded <= 68 MB (vs ~79 MB with NSTextField).
    const postFallbackSt = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    const postFallbackRss = Number(postFallbackSt.rssBytes ?? 0);
    assert(postFallbackRss > 0 && postFallbackRss <= 68 * 1024 * 1024, `Post-IME + dual public-glass fallback RSS bounded <= 68 MB (got ${(postFallbackRss / 1048576).toFixed(2)} MB)`);
    await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000));
  } finally {
    await native.close();
  }
});

h.test('Batch D2 hardening memos: retarget filter signature rollback on failure and symmetric browser-window-created cleanup', () => {
  const helperSrc = readFileSync(join(__dirname, '..', '..', 'native', 'computer-use', 'klaus-computer-use-helper.m'), 'utf8');
  const buildSigIdx = helperSrc.indexOf('outExcludedSignature:(NSString * __autoreleasing *)outExcludedSig');
  assert(buildSigIdx > 0, 'buildFilterFromContent returns candidate excluded signature via out-parameter');
  const retargetBlock = helperSrc.slice(helperSrc.indexOf('if (retarget && !(reqDisp == self.displayId'), helperSrc.indexOf('if (retarget && !(reqDisp == self.displayId') + 2400);
  const failIdx = retargetBlock.indexOf('if (filterTimedOut) Fail(');
  const commitIdx = retargetBlock.indexOf('self.lastExcludedSignature = candidateSig;');
  assert(failIdx > 0 && commitIdx > failIdx, 'updateWithArgs commits lastExcludedSignature only after updateContentFilter succeeds');

  // D2-FIX-01 / D2-FIX-05 / D2-FIX-06 / D2-FIX-07 host runtime invariants:
  const appRuntimeSrc = readFileSync(join(__dirname, '..', '..', 'main', 'app', 'runtime.ts'), 'utf8');
  assert(!appRuntimeSrc.includes('nativeCompanionVoiceMuted'), 'D2-FIX-01: fake nativeCompanionVoiceMuted boolean is completely removed');
  assert(appRuntimeSrc.includes("'screen-companion:voice-command'"), 'D2-FIX-01: main-renderer screen-companion:voice-command channel is wired');
  assert(appRuntimeSrc.includes("'screen-companion:voice-telemetry'"), 'D2-FIX-01: main-renderer screen-companion:voice-telemetry handler is registered');
  assert(appRuntimeSrc.includes('mainWindows.has(id)'), 'D2-FIX-01: companionRealtime.owns accepts main window webContents when native panel is active');
  assert(appRuntimeSrc.includes('dodgePoint: point =>'), 'D2-FIX-05: nativePanel adapter wires dodgePoint');
  assert(appRuntimeSrc.includes('syncNativeCompanionIsland:'), 'D2-FIX-07: single-source syncNativeCompanionIsland wired to QuickInputRuntime');
  assert(appRuntimeSrc.includes('companionAssistantReplyBuffer') && appRuntimeSrc.includes('shouldSuppressCompanionNativeReplyText'),
    'D2-FIX-07: Screen Companion sessions suppress the top-right dark answerPanel while tracking reply buffer');

  const notesSrc = readFileSync(join(__dirname, '..', '..', 'main', 'app', 'companion-notes-window.ts'), 'utf8');
  const hudSrc = readFileSync(join(__dirname, '..', '..', 'main', 'app', 'computer-use-diagnostics-hud.ts'), 'utf8');
  assert(notesSrc.includes('hide(): void {\n    if (this.window && !this.window.isDestroyed()) {\n      try { this.window.destroy(); }'), 'D2-FIX-06: CompanionNotesWindow destroys its BrowserWindow on hide (zero resident window)');
  assert(hudSrc.includes('hide(): void {\n    this.stopHoverPoller();\n    if (this.window && !this.window.isDestroyed()) {\n      try { this.window.destroy(); }'), 'D2-FIX-06: ComputerUseDiagnosticsHud destroys its BrowserWindow on hide (zero resident window)');

  const runtimeSrc = readFileSync(join(__dirname, '..', '..', 'main', 'app', 'computer-use-runtime.ts'), 'utf8');
  assert(runtimeSrc.includes("app.on('browser-window-created', onBrowserWindowCreated)"), 'computer-use-runtime registers browser-window-created listener');
  assert(runtimeSrc.includes("app.off('browser-window-created', onBrowserWindowCreated)"), 'shutdown unregisters browser-window-created via app.off');
  assert(runtimeSrc.includes("app.removeListener('browser-window-created', onBrowserWindowCreated)"), 'shutdown includes removeListener fallback for browser-window-created');
});

h.test('Liquid-glass ink_platter renders NSGlassEffectView, hollow top-left anchor ring, inline SF Symbols, collision avoidance, and bounded RSS', async () => {
  if (process.platform !== 'darwin' || !existsSync(HELPER_PATH)) return;
  const native = new NativeComputerUse({
    command: { executable: HELPER_PATH, args: [] },
    platform: 'darwin',
  });
  let seq = 1;
  try {
    await native.initialize();
    const path = Array.from({ length: 1400 }, (_, i) => ({ x: 100 + i * 0.3, y: 100 + i % 32 }));
    const geometry = await native.request(req('overlayGuide', {
      visible: true, items: [
        { kind: 'stroke', points: path },
        { kind: 'erase', points: [{ x: 250, y: 100 }, { x: 250, y: 130 }], width: 8 },
        { kind: 'stroke', points: [{ x: 250, y: 90 }, { x: 250, y: 140 }] },
      ],
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(geometry.segmentCount, path.length + 1, 'all stroke segments, the eraser and later ink reach the GPU');
    const inkCollideRes = await native.request(req('overlayGuide', {
      visible: true,
      theme: 'light',
      items: [
        {
          id: 'ink-1',
          kind: 'ink_platter',
          x: 520,
          y: 420,
          label: '[[sf:cloud.sun.fill]] 深圳南山区：多云 16°C',
          fontSize: 20,
          backgroundMode: 'system',
        },
        {
          id: 'ink-2',
          kind: 'ink_platter',
          x: 520,
          y: 420,
          label: '你好！我可以帮你查今天的天气。',
          backgroundMode: 'system',
        },
      ],
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(inkCollideRes.ok, true, 'overlayGuide(ink_platter collision pair) succeeded');
    assertEqual(inkCollideRes.platterCount, 2, 'both coexisting ink_platter items rendered');
    assertEqual(inkCollideRes.ignoresMouseEvents, true, 'ink_platter guide keeps desktop click-through by default');
    const frames = Array.isArray(inkCollideRes.platterFrames)
      ? (inkCollideRes.platterFrames as Array<Record<string, number | string | boolean>>)
      : [];
    assertEqual(frames.length, 2, 'platterFrames reports geometry for both ink platters');
    const f0 = frames[0]!;
    const f1 = frames[1]!;
    assert(
      Number(f0.ringX) + Number(f0.ringRadius) < Number(f0.cardX) || Number(f0.ringX) - Number(f0.ringRadius) > Number(f0.cardX) + Number(f0.cardWidth),
      `hollow anchor ring stays outside glass platter card (ringX=${f0.ringX}, cardX=${f0.cardX}, cardW=${f0.cardWidth})`,
    );
    assertEqual(Number(f1.fontSize), 13, 'omitted fontSize defaults to 13pt body size rather than oversized fallback');
    const u0Left = Number(f0.unionX);
    const u0Top = Number(f0.unionY);
    const u0Right = u0Left + Number(f0.unionWidth);
    const u0Bottom = u0Top + Number(f0.unionHeight);
    const u1Left = Number(f1.unionX);
    const u1Top = Number(f1.unionY);
    const u1Right = u1Left + Number(f1.unionWidth);
    const u1Bottom = u1Top + Number(f1.unionHeight);
    const overlaps = !(u0Right + 6 <= u1Left || u1Right + 6 <= u0Left || u0Bottom + 6 <= u1Top || u1Bottom + 6 <= u0Top);
    assertEqual(overlaps, false, `identical-anchor platters must be separated by PlatterPlacement solver (f0=${JSON.stringify(f0)}, f1=${JSON.stringify(f1)})`);
    const inkStatus = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assert(
      (inkStatus.rssBytes as number) <= 58 * 1024 * 1024,
      `active NSGlassEffectView InkPlatter+SFSymbols RSS <= 58 MB (got ${((inkStatus.rssBytes as number) / 1048576).toFixed(2)} MB)`,
    );
    await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000));
  } finally {
    await native.close();
  }
});

void h.finish(join(__dirname, 'companion-native-overlay-results.json'), 'companion-native-overlay').then(code => {
  process.exitCode = code;
});
