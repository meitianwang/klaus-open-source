import { strict } from 'node:assert';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { COMPANION_CORE_TOOLS, COMPUTER_USE_TOOLS } from '../main/services/computer-use/tools';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import { DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS } from '../main/services/computer-use/soft-yield';
import { computeLogarithmicPointerPath, POINTER_SPEED_PTS_PER_SEC } from '../main/app/ai-cursor-overlay';
import { pacingReviewRingHtml } from '../main/app/computer-use-confirm-card';
import {
  borrowConflictingShortcut,
  restoreBorrowedShortcuts,
  setNativeSymbolicHotKeyHandler,
} from '../main/app/shortcuts';
import type { ComputerUseBackend, ComputerUseContext, NativeRequest } from '../main/services/computer-use/types';

function makeValidJpegBase64(width: number, height: number): string {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9,
  ]).toString('base64');
}
const TINY_JPEG_B64 = makeValidJpegBase64(1280, 720);

function makeCtx(sessionId: string, turnId: string): ComputerUseContext {
  return {
    sessionId,
    turnId,
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept', content: {} }),
  };
}

function makeDesktopSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    app: { input: 'Google Chrome', name: 'Google Chrome', bundleId: 'com.google.Chrome', path: '/Applications/Google Chrome.app', pid: 400 },
    screenshot: { data: TINY_JPEG_B64, mimeType: 'image/jpeg', width: 1280, height: 720 },
    virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
    sourceWidth: 1440,
    sourceHeight: 900,
    displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true, isPointerDisplay: true }],
    activeDisplayId: 1,
    pointerDisplayId: 1,
    pointer: { x: 300, y: 200 },
    secureInputActive: false,
    ...overrides,
  };
}

describe('Screen Companion fast execution & compact surface', () => {
  it('reduces Companion core tool schema by >90% to <= 2 KB (5 tools)', () => {
    const fullBytes = Buffer.byteLength(JSON.stringify(COMPUTER_USE_TOOLS), 'utf8');
    const coreBytes = Buffer.byteLength(JSON.stringify(COMPANION_CORE_TOOLS), 'utf8');
    strict.equal(COMPANION_CORE_TOOLS.length, 5);
    strict.ok(fullBytes > 30_000, `Expected full catalog >30 KB, got ${fullBytes}`);
    strict.ok(coreBytes <= 2_048, `Expected compact core catalog <= 2048 B, got ${coreBytes}`);
    strict.ok(coreBytes / fullBytes < 0.06, `Expected >94% reduction, got ${coreBytes}/${fullBytes}`);
    strict.deepEqual(
      COMPANION_CORE_TOOLS.map(t => t.name),
      ['get_desktop_screenshot', 'batch_actions', 'open_app', 'open_url', 'show_screen_guide'],
    );
  });

  it('keeps Return and Tab inside native batchExecute with 0ms settle, 4ms pacing, 30 FPS, and 0 hot-path disk writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-batch-a-speed-'));
    try {
      const policy = new ComputerUsePolicyService({
        configRoot: dir,
        availability: () => ({ available: true }),
        enabledChanged: async () => {},
      });
      await policy.setEnabled({ enabled: true });
      policy.markCompanionSession('s-comp');

      strict.equal(policy.get().companionCaptureFps, 30);
      strict.equal(policy.get().softYieldPointerMs, 0);
      strict.equal(policy.get().softYieldKeyboardMs, 0);
      strict.equal(policy.get().softYieldClickMs, 0);
      strict.deepEqual(DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS, { pointer: 0, keyboard: 0, click: 0 });

      const sent: NativeRequest[] = [];
      let diskWrites = 0;
      const backend: ComputerUseBackend = {
        availability: () => ({ available: true }),
        request: async req => {
          sent.push(req);
          if (req.method === 'desktopState') return makeDesktopSnapshot();
          if (req.method === 'batchExecute') {
            return {
              executedCount: 5,
              postState: makeDesktopSnapshot(),
              eventDrivenWaitMs: 6,
              settledEarly: true,
            };
          }
          return { ok: true };
        },
        close: async () => ({ complete: true }),
      };

      const connector = new ComputerUseConnector({
        policy,
        backend,
        desktopAvailable: true,
        screenGuideCoordinateSpace: 'logical',
        saveScreenshot: () => {
          diskWrites += 1;
          return '/tmp/should-not-write.jpg';
        },
      });
      connector.attachSession('s-comp');

      // Turn 1: initial screenshot — 0 disk writes for companion session.
      const shot = await connector.call('get_desktop_screenshot', {}, makeCtx('s-comp', 't1'));
      strict.equal(diskWrites, 0, 'companion get_desktop_screenshot must not write to disk');
      strict.ok(shot.content.some(c => c.type === 'image'), 'inline image returned');

      // Turn 2: fresh frame automatically passes desktop turn gate without redundant screenshot round.
      const batch = await connector.call('batch_actions', {
        mode: 'desktop',
        steps: [
          { action: 'desktop_click', x: 200, y: 120 },
          { action: 'desktop_type_text', text: 'hello' },
          { action: 'desktop_press_key', key: 'Tab' },
          { action: 'desktop_type_text', text: 'world' },
          { action: 'desktop_press_key', key: 'Return' },
        ],
      }, makeCtx('s-comp', 't2'));

      strict.equal(diskWrites, 0, 'companion batch_actions must not write tail frame to disk');
      strict.ok(batch.content.some(c => c.type === 'image'), 'tail frame returned inline');

      const batchReq = sent.find(r => r.method === 'batchExecute');
      strict.ok(batchReq, 'mixed Return/Tab batch must execute natively in batchExecute without JS downgrade');
      strict.equal(batchReq.args.clickPacingMs, 4);
      strict.equal(batchReq.args.settleMs, 0);
      strict.equal(batchReq.args.eventDrivenCapMs, 120);
      strict.equal(batchReq.args.captureFps, 30);
      strict.equal(sent.filter(r => r.method === 'desktopAction').length, 0, 'no JS step-by-step downgrade');

      await connector.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses fast=instant, balanced=5200, deliberate=2600 cursor speeds, removes screen veil, and wires native symbolic hotkey borrow', () => {
    strict.equal(POINTER_SPEED_PTS_PER_SEC.fast, Infinity);
    strict.equal(POINTER_SPEED_PTS_PER_SEC.balanced, 5200);
    strict.equal(POINTER_SPEED_PTS_PER_SEC.deliberate, 2600);

    const instantPath = computeLogarithmicPointerPath({ x: 10, y: 10 }, { x: 900, y: 700 }, { preset: 'fast' });
    strict.equal(instantPath.length, 1);
    strict.equal(instantPath[0]!.delayMs, 0);

    const balancedPath = computeLogarithmicPointerPath({ x: 10, y: 10 }, { x: 900, y: 700 }, { preset: 'balanced' });
    strict.ok(balancedPath.length >= 2);

    strict.equal(existsSync(join(__dirname, '..', 'main', 'app', 'companion-screen-veil.ts')), false);
    const pillHtml = pacingReviewRingHtml({
      requestId: 'r-1',
      actionLabel: 'Click',
      reason: 'Confirm',
      riskCategory: 'send',
      timeoutMs: 1500,
    }, 'en');
    strict.equal(pillHtml.includes('body:hover'), false);

    const nativeCalls: Array<{ op: string; hotKeyId: number; enabled?: boolean }> = [];
    setNativeSymbolicHotKeyHandler((op, hotKeyId, enabled) => {
      nativeCalls.push({ op, hotKeyId, enabled });
      return true;
    });
    try {
      const borrowed = borrowConflictingShortcut('spotlight', { platform: 'darwin', dryRun: false });
      strict.equal(borrowed.ok, true);
      strict.equal(borrowed.record?.previousValue, 'cgs:true');
      const restored = restoreBorrowedShortcuts('spotlight', { platform: 'darwin', dryRun: false });
      strict.equal(restored.ok, true);
      strict.deepEqual(nativeCalls, [
        { op: 'borrow', hotKeyId: 64, enabled: undefined },
        { op: 'restore', hotKeyId: 64, enabled: true },
      ]);
    } finally {
      setNativeSymbolicHotKeyHandler(null);
    }
  });
});
