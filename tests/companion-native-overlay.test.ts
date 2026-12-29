import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeComputerUse } from '../main/native/computer-use';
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

h.test('Batch B: real compiled darwin helper exposes Metal overlay pipelines, strict JSON booleans, and real PNG snapshots', async () => {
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

    const status = await native.request(req('overlayStatus', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof status.ok, 'boolean', 'overlayStatus.ok is strict boolean');
    assertEqual(status.ok, true, 'overlayStatus.ok === true');
    assertEqual(typeof status.sharingNoneEnforced, 'boolean', 'sharingNoneEnforced is strict boolean');
    assertEqual(status.sharingNoneEnforced, true, 'NSWindowSharingNone enforced');
    assertEqual(typeof status.reducedMotion, 'boolean', 'reducedMotion is strict boolean');
    assertEqual(typeof status.displayLinkRunning, 'boolean', 'displayLinkRunning is strict boolean');
    assert(typeof status.rssBytes === 'number' && status.rssBytes > 0, 'rssBytes is positive');
    assert((status.rssBytes as number) <= 45 * 1024 * 1024, `native helper RSS <= 45 MB (got ${status.rssBytes})`);
    const surfaces = status.surfaces as Record<string, unknown>;
    for (const skey of ['companionIsland', 'receiptCard', 'pointer', 'guide', 'confirmPill', 'permissionGuide']) {
      assertEqual(typeof surfaces[skey], 'boolean', `surfaces.${skey} is strict boolean`);
    }

    const metal = status.metal as Record<string, unknown>;
    assert(metal && typeof metal === 'object', 'metal status object present');
    assertEqual(typeof metal.shadersCompiled, 'boolean', 'metal.shadersCompiled is strict boolean');
    assertEqual(metal.shadersCompiled, true, 'all Metal shaders compiled cleanly');
    const pipelines = metal.pipelines as Record<string, unknown>;
    for (const key of ['halo', 'motionBlur', 'inkTrail', 'receiptCard']) {
      assertEqual(typeof pipelines[key], 'boolean', `pipeline.${key} is strict boolean`);
      assertEqual(pipelines[key], true, `pipeline.${key} === true`);
    }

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
    assertEqual(typeof islandRes.visible, 'boolean', 'overlayCompanionIsland.visible is strict boolean');
    assertEqual(islandRes.visible, true, 'overlayCompanionIsland visible');

    const receiptRes = await native.request(req('overlayReceiptCard', {
      visible: true,
      title: '3 steps · 0.4s',
      summary: 'Completed native action batch',
      foldProgress: 1.0,
      theme: 'dark',
      animate: false,
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(receiptRes.ok, true, 'overlayReceiptCard succeeded');

    const ptrRes = await native.request(req('overlayPointer', {
      visible: true,
      x: 420,
      y: 280,
      phase: 'clicking',
      style: 'companion',
      speedPreset: 'balanced',
      ripple: true,
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(ptrRes.ok, true, 'overlayPointer succeeded');

    const guideRes = await native.request(req('overlayGuide', {
      visible: true,
      theme: 'dark',
      annotations: [
        {
          id: 'g1',
          kind: 'circle',
          x: 420,
          y: 280,
          radius: 44,
          color: '#0ea5e9',
          label: 'Target Control',
        },
        {
          id: 'g2',
          kind: 'ink',
          color: '#38bdf8',
          strokeWidth: 4,
          points: [{ x: 300, y: 240 }, { x: 360, y: 260 }, { x: 410, y: 278 }],
        },
      ],
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(guideRes.ok, true, 'overlayGuide succeeded');

    const pillRes = await native.request(req('overlayConfirmPill', {
      visible: true,
      requestId: 'pill-1',
      title: 'Send Message',
      subtitle: 'Tab Allow · Esc Cancel',
      countdownMs: 3000,
      remainingMs: 2400,
      x: 500,
      y: 340,
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(pillRes.ok, true, 'overlayConfirmPill succeeded');

    const permRes = await native.request(req('overlayPermissionGuide', {
      visible: true,
      language: 'en',
      focusedKind: 'accessibility',
      screenRecording: 'granted',
      accessibility: 'denied',
      microphone: 'granted',
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(permRes.ok, true, 'overlayPermissionGuide succeeded');

    // Render real PNG snapshot from native AppKit/Metal surface
    const snapPath = join(dir, 'island-snap.png');
    const snapRes = await native.request(req('overlaySnapshot', {
      surface: 'companionIsland',
      outputPath: snapPath,
      theme: 'dark',
    }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof snapRes.ok, 'boolean', 'overlaySnapshot.ok is strict boolean');
    assertEqual(snapRes.ok, true, 'overlaySnapshot succeeded');
    assert(existsSync(snapPath), 'snapshot PNG exists on disk');
    const pngBytes = readFileSync(snapPath);
    assert(pngBytes.length > 500 && pngBytes.subarray(0, 8).equals(PNG_SIG), 'snapshot is a valid non-empty PNG');

    // Error handling: missing outputPath must return ok === false (strict boolean) with error message
    const badSnap = await native.request(req('overlaySnapshot', { surface: 'companionIsland' }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof badSnap.ok, 'boolean', 'overlaySnapshot error ok is strict boolean');
    assertEqual(badSnap.ok, false, 'overlaySnapshot rejects missing outputPath');
    assert(typeof badSnap.error === 'string' && badSnap.error.length > 0, 'overlaySnapshot returns descriptive error');

    // RA3-NOTE-01 boolean round-trip checks
    const vrRes = await native.request(req('setVirtualInputRouting', { enabled: false }, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof vrRes.enabled, 'boolean', 'setVirtualInputRouting.enabled is strict boolean');

    const closeRes = await native.request(req('overlayCloseAll', {}, seq++), AbortSignal.timeout(5000)) as Record<string, unknown>;
    assertEqual(typeof closeRes.ok, 'boolean', 'overlayCloseAll.ok is strict boolean');
    assertEqual(closeRes.ok, true, 'overlayCloseAll succeeded');
  } finally {
    await native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('Batch B: TS overlay managers delegate to NativeOverlayBridge with zero BrowserWindow creation', async () => {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const fakeBackend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async r => {
      calls.push({ method: r.method, args: r.args });
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };
  const bridge = new NativeOverlayBridge(fakeBackend, () => true);

  const cursor = new AiCursorOverlay({ log: () => {}, nativeOverlay: bridge });
  const guide = new ScreenGuideOverlay({ log: () => {}, nativeOverlay: bridge });
  const decisions: Array<{ id: string; decision: string; method: string }> = [];
  const confirm = new ComputerUseConfirmCard({
    language: () => 'en',
    log: () => {},
    nativeOverlay: bridge,
    onDecision: (id, decision, method) => { decisions.push({ id, decision, method }); },
  });
  const perm = new PermissionCompanionOverlay({
    language: () => 'en',
    checkPermissions: async () => ({ screenRecording: 'granted', accessibility: 'denied', microphone: 'granted' }),
    onAllGranted: () => {},
    onRestart: () => {},
    nativeOverlay: bridge,
  });

  try {
    cursor.showAt({ x: 300, y: 200 }, { phase: 'moving', pointerSpeed: 'fast' });
    cursor.showAt({ x: 300, y: 200 }, { phase: 'clicking', button: 'left', pointerSpeed: 'fast' });
    guide.render([
      {
        id: 'ann-1',
        sessionId: 's1',
        shape: 'circle',
        x: 300,
        y: 200,
        radius: 36,
        color: '#2563eb',
        label: 'Native Ink',
        createdAtMs: Date.now(),
        expiresAtMs: Date.now() + 8000,
      } as any,
    ]);
    confirm.present({
      requestId: 'req-native-1',
      actionLabel: 'Confirm Action',
      mode: 'pacing',
      timeoutMs: 2500,
      bounds: { x: 400, y: 300, width: 220, height: 40 },
    } as any);
    // Simulate async native overlay button click back from helper
    bridge.dispatchAction({ surface: 'confirmPill', action: 'allow', requestId: 'req-native-1' });
    perm.show('accessibility');
    await new Promise(resolve => setTimeout(resolve, 30));

    const methods = new Set(calls.map(c => c.method));
    assert(methods.has('overlayPointer'), 'AiCursorOverlay routed to overlayPointer RPC');
    assert(methods.has('overlayGuide'), 'ScreenGuideOverlay routed to overlayGuide RPC');
    assert(methods.has('overlayConfirmPill'), 'ComputerUseConfirmCard routed to overlayConfirmPill RPC');
    assert(methods.has('overlayPermissionGuide'), 'PermissionCompanionOverlay routed to overlayPermissionGuide RPC');
    assertEqual(decisions.length, 1, 'native confirmPill action resolved callback');
    assertEqual(decisions[0]!.decision, 'allow', 'confirmPill decision === allow');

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

void h.finish(join(__dirname, 'companion-native-overlay-results.json'), 'companion-native-overlay').then(code => {
  process.exitCode = code;
});
