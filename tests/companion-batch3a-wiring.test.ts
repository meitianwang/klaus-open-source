import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCompanionTrayIcon, renderCompanionTrayIconPng, type CompanionTrayIconMode } from '../main/app/companion-tray-icon';
import { NativeComputerUse, type VirtualInputKeyEvent } from '../main/native/computer-use';
import { DesktopPetRealtime } from '../main/pets/realtime';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import { SoftYieldController } from '../main/services/computer-use/soft-yield';
import type { ComputerUseBackend, NativeRequest } from '../main/services/computer-use/types';
import type { Json } from '../main/ipc/contract';
import { companionThinkingLevelForSpeed, buildSessionInit } from '../main/services/session-init';
import { setSessionThinkingLevel } from '../main/services/session-store';
import { Harness, assert, assertEqual } from './harness';

const h = new Harness();

function fakeJpeg(width: number, height: number): string {
  const bytes = Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00,
    0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02,
    0x03, 0x02, 0x02, 0x03, 0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05,
    0x05, 0x04, 0x04, 0x05, 0x0a, 0x07, 0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b,
    0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d, 0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10,
    0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f, 0x17, 0x18, 0x16, 0x14,
    0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08,
    (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xff, 0xc4,
    0x00, 0x14, 0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00,
    0x3f, 0x00, 0xd2, 0xcf, 0x20, 0xff, 0xd9,
  ]);
  return bytes.toString('base64');
}
const TINY_JPEG_B64 = fakeJpeg(1280, 720);

function fakeDesktopState(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    app: { input: 'Safari', name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 4242, windowTitle: 'Home' },
    screenshot: { data: TINY_JPEG_B64, mimeType: 'image/jpeg', width: 1280, height: 720, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
    virtualBounds: { x: 0, y: 0, width: 2880, height: 900 },
    displays: [
      { id: 1, index: 0, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, isPrimary: true, isPointerDisplay: true },
      { id: 2, index: 1, bounds: { x: 1440, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, isPrimary: false, isPointerDisplay: false },
    ],
    activeDisplayId: 1,
    pointerDisplayId: 1,
    pointerDisplayIndex: 0,
    sourceWidth: 1440,
    sourceHeight: 900,
    pointer: { screenX: 400, screenY: 300, pixelX: 355, pixelY: 240, composited: true },
    usedResidentBuffer: true,
    frameSequence: 7,
    frameAgeMs: 4,
    captureMs: 9,
    ...extra,
  };
}

function makePolicy(dir: string) {
  const policy = new ComputerUsePolicyService({
    configRoot: dir,
    availability: () => ({ available: true }),
    taskScope: () => undefined,
    enabledChanged: async () => {},
  });
  return policy;
}

function ctx(sessionId: string, turnId: string) {
  return {
    sessionId,
    turnId,
    toolName: 'computer-use',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept', content: {} }),
  };
}

h.test('R2-01: companion tray icon renders genuine non-empty PNG buffers for all 5 states without SVG Data URLs', () => {
  const modes: CompanionTrayIconMode[] = ['idle', 'listening', 'speaking', 'controlling', 'paused'];
  const digests = new Set<string>();
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const mode of modes) {
    const png18 = renderCompanionTrayIconPng(mode, 18);
    const png36 = renderCompanionTrayIconPng(mode, 36);
    assert(png18.subarray(0, 8).equals(pngSig), `${mode} 18px PNG has valid PNG signature`);
    assert(png36.subarray(0, 8).equals(pngSig), `${mode} 36px PNG has valid PNG signature`);
    assertEqual(png18.readUInt32BE(16), 18, `${mode} 1x width is 18`);
    assertEqual(png18.readUInt32BE(20), 18, `${mode} 1x height is 18`);
    assertEqual(png36.readUInt32BE(16), 36, `${mode} 2x width is 36`);
    assertEqual(png36.readUInt32BE(20), 36, `${mode} 2x height is 36`);
    digests.add(png36.toString('hex'));

    const reps: Array<{ scaleFactor: number; width: number; height: number; bytes: number }> = [];
    const img = createCompanionTrayIcon({
      createEmpty: () => ({
        isEmpty: () => reps.length === 0,
        getSize: () => ({ width: reps[0]?.width ?? 0, height: reps[0]?.height ?? 0 }),
        addRepresentation: opts => { reps.push({ scaleFactor: opts.scaleFactor, width: opts.width, height: opts.height, bytes: opts.buffer.length }); },
      }),
      createFromBuffer: buf => ({ isEmpty: () => buf.length === 0, getSize: () => ({ width: 18, height: 18 }) }),
      createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) }),
    }, mode);
    assert(!img.isEmpty(), `${mode} tray image is non-empty`);
    assertEqual(img.getSize().width, 18, `${mode} logical tray width is 18`);
    assertEqual(reps.length, 2, `${mode} attaches both 1x and 2x PNG representations`);
  }
  assertEqual(digests.size, 5, 'all 5 tray modes render distinct icon bitmaps');

  const runtimeSrc = readFileSync(join(__dirname, '../../main/app/runtime.ts'), 'utf8');
  assert(!runtimeSrc.includes('data:image/svg+xml'), 'runtime.ts no longer uses broken SVG Data URLs for tray icons');
  assert(runtimeSrc.includes('createCompanionTrayIcon'), 'runtime.ts wires createCompanionTrayIcon');
});

h.test('R2-02: prewarmCompanionSession reuses companionThinkingLevelForSpeed and fast mode sends effort=none', async () => {
  assertEqual(companionThinkingLevelForSpeed('fast'), 'off', 'fast -> off');
  assertEqual(companionThinkingLevelForSpeed('balanced'), 'low', 'balanced -> low');
  assertEqual(companionThinkingLevelForSpeed('deliberate'), 'medium', 'deliberate -> medium');

  const dir = mkdtempSync(join(tmpdir(), 'klaus-b3a-init-'));
  try {
    const thinkingOverride = companionThinkingLevelForSpeed('fast');
    setSessionThinkingLevel('companion-test-1', thinkingOverride, dir);
    const res = buildSessionInit({
      rendererId: 'companion-test-1',
      cwd: dir,
      configRoot: dir,
      screenCompanion: true,
      resolvedAuth: {
        kind: 'ready',
        source: 'codex',
        selection: 'codex:gpt-5.4',
        provider: { authMode: 'codex', model: 'gpt-5.4' },
        supportsFastMode: true,
      } as never,
    });
    assert(res.ok, 'buildSessionInit succeeded');
    const cfg = (res.ok ? res.init.config : {}) as Record<string, unknown>;
    assertEqual(cfg.thinking, false, 'fast Screen Companion session sets thinking=false');
    assertEqual(cfg.effort, 'none', 'fast Screen Companion session sets effort=none');
    assertEqual(cfg.fastMode, true, 'codex Screen Companion session sets fastMode=true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const runtimeSrc = readFileSync(join(__dirname, '../../main/app/runtime.ts'), 'utf8');
  assert(!runtimeSrc.includes("companionSpeed === 'deliberate' ? 'high' : companionSpeed === 'balanced' ? 'medium' : 'low'"),
    'prewarmCompanionSession no longer hardcodes stale low/medium/high thinking override');
});

h.test('R2-03 & R2-10: batch_actions routes desktop batches through native batchExecute, handles displayChanged, and tracks heldModifiers + confirmedCommandCount + thumbnailStrip', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-b3a-batch-'));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  let simulateDisplayChanged = false;
  try {
    const policy = makePolicy(dir);
    await policy.setEnabled({ enabled: true });
    policy.markCompanionSession('sess-b3a');

    const backend: ComputerUseBackend = {
      availability: () => ({ available: true }),
      request: async (req: NativeRequest) => {
        calls.push({ method: req.method, args: req.args });
        if (req.method === 'desktopState') {
          return fakeDesktopState({
            thumbnailStrip: { data: TINY_JPEG_B64, mimeType: 'image/jpeg', width: 280, height: 88, activeDisplayId: 1 },
          });
        }
        if (req.method === 'batchExecute') {
          if (simulateDisplayChanged) {
            return {
              executedCount: 1,
              displayChanged: true,
              notice: 'The pointer changed displays. Wait for a fresh picture.',
              steps: [{ action: 'desktop_move', ok: true }, { action: 'desktop_click', ok: false }],
            };
          }
          return {
            executedCount: (req.args.steps as unknown[]).length,
            displayChanged: false,
            steps: (req.args.steps as Array<{ action: string }>).map(s => ({ action: s.action, ok: true })),
            observation: fakeDesktopState({ frameSequence: 8 }),
          };
        }
        if (req.method === 'desktopAction') {
          return { ok: true };
        }
        if (req.method === 'axState') {
          return {
            axRevision: 3,
            elements: [{ ref: 'e1', index: 'e1', role: 'AXButton', title: 'Submit' }],
            axCompression: { rawNodeCount: 100, compressedNodeCount: 30, removedCount: 70, compressionRatio: 0.3 },
            axDiff: { revision: 3, incremental: true, cacheHit: true, changedCount: 0, removedCount: 0 },
          };
        }
        throw new Error(`Unexpected method ${req.method}`);
      },
      close: async () => ({ complete: true }),
    };

    const connector = new ComputerUseConnector({
      policy,
      backend,
      desktopAvailable: true,
      nativeBatchEnabled: true,
      saveScreenshot: () => join(dir, 'shot.jpg'),
      requestInPlaceConfirm: async () => ({ requestId: 'confirm-1', decision: 'allow', method: 'click' }),
    });
    connector.attachSession('sess-b3a');

    // 1. Multi-display desktop screenshot attaches thumbnailStrip + optional axState
    const shot1 = await connector.call('get_desktop_screenshot', { include_ax_tree: true }, ctx('sess-b3a', 't1'));
    const images1 = shot1.content.filter(c => c.type === 'image');
    assertEqual(images1.length, 2, 'multi-display capture attaches primary frame AND red-bordered thumbnailStrip image');
    const text1 = String(shot1.content[0]?.text ?? '');
    assert(text1.includes('[multi_display_thumbnail]'), 'thumbnailStrip spatial note is surfaced to the model');
    if (process.platform === 'darwin') {
      assert(text1.includes('[ax_state rev=3'), 'axState summary is surfaced when requested');
    }

    // 2. Active drag hold + high-risk desktop action populates heldModifiers and increments confirmedCommandCount
    await connector.call('desktop_drag_handle', { op: 'start', x: 100, y: 120 }, ctx('sess-b3a', 't1'));
    await connector.call('desktop_press_key', { key: 'cmd+shift+a', confirm_reason: 'Test confirm count' }, ctx('sess-b3a', 't1'));
    const shot2 = await connector.call('get_desktop_screenshot', { force_screenshot: true }, ctx('sess-b3a', 't1'));
    const text2 = String(shot2.content[0]?.text ?? '');
    assert(text2.includes('ConfirmedCommands: 1'), `telemetry reports ConfirmedCommands: 1, got: ${text2.slice(0, 260)}`);
    assert(text2.includes('HeldModifiers: mouse_left'), `telemetry reports live HeldModifiers: mouse_left, got: ${text2.slice(0, 260)}`);
    await connector.call('desktop_drag_handle', { op: 'end' }, ctx('sess-b3a', 't1'));

    // 3. batch_actions invokes native batchExecute (NOT sequential desktopAction) and reuses inline observation
    const desktopStateCountBefore = calls.filter(c => c.method === 'desktopState').length;
    const batchRes = await connector.call('batch_actions', {
      mode: 'desktop',
      observe_after: true,
      steps: [
        { action: 'desktop_move', x: 200, y: 150 },
        { action: 'desktop_click', x: 200, y: 150 },
        { action: 'desktop_type_text', text: 'hello' },
        { action: 'desktop_press_key', key: 'Return' },
      ],
    }, ctx('sess-b3a', 't1'));
    const batchCalls = calls.filter(c => c.method === 'batchExecute');
    assertEqual(batchCalls.length, 1, 'batch_actions calls native batchExecute directly');
    assertEqual(batchCalls[0]!.args.isolateCursor, true, 'native batchExecute enables cursor isolation');
    assertEqual(batchCalls[0]!.args.guardDisplaySwitch, true, 'native batchExecute enables display-switch guard');
    assertEqual(batchCalls[0]!.args.observeAfter, true, 'native batchExecute requests inline post-action frame');
    assertEqual(calls.filter(c => c.method === 'desktopState').length, desktopStateCountBefore,
      'inline batchExecute observation avoids a redundant second desktopState RPC');
    assertEqual((batchRes.structuredContent as Record<string, unknown>)?.completedCount, 4, 'all 4 steps completed via native batchExecute');

    // 4. Cross-display displayChanged stops batch cleanly and clears heldModifiers
    simulateDisplayChanged = true;
    const switchRes = await connector.call('batch_actions', {
      mode: 'desktop',
      observe_after: false,
      steps: [
        { action: 'desktop_move', x: 1200, y: 200 },
        { action: 'desktop_click', x: 1200, y: 200 },
      ],
    }, ctx('sess-b3a', 't1'));
    assertEqual((switchRes.structuredContent as Record<string, unknown>)?.stopReason, 'focus_changed', 'displayChanged maps to focus_changed');
    assert(String(switchRes.content[0]?.text ?? '').includes('The pointer changed displays. Wait for a fresh picture.'),
      'cross-display notice is returned verbatim');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('R2-09: get_app_state enables compressAx + incrementalAx and surfaces axCompression & axDiff to model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-b3a-ax-'));
  let seenStateArgs: Record<string, unknown> | undefined;
  try {
    const policy = makePolicy(dir);
    await policy.setEnabled({ enabled: true });
    const chromeApp = { input: 'Chrome', name: 'Google Chrome', path: '/Applications/Google Chrome.app', bundleId: 'com.google.Chrome', pid: 8888 };
    const backend: ComputerUseBackend = {
      availability: () => ({ available: true }),
      request: async (req: NativeRequest) => {
        if (req.method === 'resolve') return chromeApp;
        if (req.method === 'activate') return chromeApp;
        if (req.method === 'state') {
          seenStateArgs = req.args;
          return {
            app: chromeApp,
            windowId: 101,
            bounds: { x: 0, y: 0, width: 1200, height: 800 },
            elements: [{ index: 'e1', path: '0', depth: 0, role: 'AXButton', name: 'Search', settable: false, actions: [{ raw: 'AXPress', description: 'press' }] }],
            axRevision: 4,
            axCompression: { rawNodeCount: 520, compressedNodeCount: 140, removedCount: 380, compressionRatio: 0.27 },
            axDiff: { revision: 4, incremental: true, cacheHit: true, changedCount: 0, removedCount: 0 },
            screenshot: { data: fakeJpeg(1200, 800), mimeType: 'image/jpeg', width: 1200, height: 800 },
          };
        }
        throw new Error(`Unexpected ${req.method}`);
      },
      close: async () => ({ complete: true }),
    };
    const connector = new ComputerUseConnector({
      policy,
      backend,
      desktopAvailable: true,
      saveScreenshot: () => join(dir, 'app.jpg'),
    });
    connector.attachSession('sess-ax');
    const res = await connector.call('get_app_state', { app: 'Chrome' }, ctx('sess-ax', 't1'));
    assertEqual(seenStateArgs?.compressAx, true, 'get_app_state requests compressAx=true');
    assertEqual(seenStateArgs?.incrementalAx, true, 'get_app_state requests incrementalAx=true');
    const outText = String(res.content[0]?.text ?? '');
    assert(outText.includes('[ax_state rev=4 nodes=140/520 ratio=0.27 incremental=true cacheHit=true changed=0 removed=0]'),
      `axCompression + axDiff surfaced in observation text: ${outText.slice(0, 200)}`);
    const sc = res.structuredContent as Record<string, unknown>;
    assertEqual(sc.axRevision, 4, 'axRevision preserved in structuredContent');
    assertEqual((sc.axCompression as Record<string, unknown>)?.removedCount, 380, 'axCompression preserved in structuredContent');
    assertEqual((sc.axDiff as Record<string, unknown>)?.cacheHit, true, 'axDiff.cacheHit preserved in structuredContent');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('R2-11: isFrameFresh barrier rejects stale pre-intervention frames and SoftYieldController.setUserBusy holds action dispatch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-b3a-fresh-'));
  try {
    const policy = makePolicy(dir);
    await policy.setEnabled({ enabled: true });
    const softYield = new SoftYieldController({ isSelfCompanionFocused: () => false, onEscalateHardPause: () => {} });
    const backend: ComputerUseBackend = {
      availability: () => ({ available: true }),
      request: async req => {
        if (req.method === 'desktopState') return fakeDesktopState();
        if (req.method === 'desktopAction') return { ok: true };
        throw new Error(`Unexpected ${req.method}`);
      },
      close: async () => ({ complete: true }),
    };
    const connector = new ComputerUseConnector({
      policy,
      backend,
      desktopAvailable: true,
      saveScreenshot: () => join(dir, 'fresh.jpg'),
      waitIfSoftYielding: (sid, sig) => softYield.waitIfYielding(sid, sig),
      isFrameFresh: (sid, ts) => softYield.isFrameFresh(sid, ts),
    });
    connector.attachSession('sess-fresh');

    await connector.call('get_desktop_screenshot', {}, ctx('sess-fresh', 't1'));
    softYield.markPictureRequiredAfter('sess-fresh', Date.now() + 50);

    let rejected = '';
    try {
      await connector.call('desktop_click', { x: 100, y: 100 }, ctx('sess-fresh', 't1'));
    } catch (err) {
      rejected = err instanceof Error ? err.message : String(err);
    }
    assert(rejected.includes('A fresh screenshot is required after user intervention'), `stale frame rejected, got: ${rejected}`);

    // Wait past the intervention timestamp, capture a fresh frame, and verify click succeeds
    await new Promise(r => setTimeout(r, 60));
    await connector.call('get_desktop_screenshot', { force_screenshot: true }, ctx('sess-fresh', 't1'));
    const okRes = await connector.call('desktop_click', { x: 100, y: 100 }, ctx('sess-fresh', 't1'));
    assert(String(okRes.content[0]?.text ?? '').includes('Applied desktop_click'), 'fresh post-intervention frame allows click');

    // Verify setUserBusy({ composing: true }) holds waitIfYielding until cleared
    softYield.setUserBusy({ composing: true });
    let resumed = false;
    const waitPromise = softYield.waitIfYielding('sess-fresh', new AbortController().signal).then(() => { resumed = true; });
    await new Promise(r => setTimeout(r, 40));
    assert(!resumed, 'waitIfYielding holds while user is composing');
    softYield.setUserBusy({ composing: false });
    await waitPromise;
    assert(resumed, 'waitIfYielding releases immediately after composing ends');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('R2-12: NativeComputerUse dispatches unsolicited virtualKey push events without disrupting synchronous RPC replies', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-b3a-vkey-'));
  const scriptPath = join(dir, 'mock-helper.cjs');
  writeFileSync(scriptPath, `
    let buf = '';
    process.stdin.setEncoding('utf8');
    let sessionMode = false;
    process.stdin.on('data', chunk => {
      buf += chunk;
      if (sessionMode) {
        let nl;
        while ((nl = buf.indexOf('\\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (!line.trim()) continue;
          const req = JSON.parse(line);
          if (req.method === 'setVirtualInputRouting') {
            process.stdout.write(JSON.stringify({ event: 'virtualKey', keyCode: 0, text: 'a', modifiers: [], isRepeat: false, atMs: 123456 }) + '\\n');
            process.stdout.write(JSON.stringify({ ok: true, resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, result: { enabled: !!req.args.enabled, active: !!req.args.enabled } }) + '\\n');
          } else if (req.method === 'shutdown') {
            process.stdout.write(JSON.stringify({ ok: true, resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, result: { stopped: true } }) + '\\n');
            process.exit(0);
          }
        }
        return;
      }
      const nl = buf.indexOf('\\n');
      if (nl >= 0) {
        const first = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const req = JSON.parse(first);
        if (req.method === 'sessionLoop') {
          sessionMode = true;
          process.stdout.write(JSON.stringify({ ok: true, event: 'sessionReady' }) + '\\n');
        }
      }
    });
    process.stdin.on('end', () => {
      if (sessionMode || !buf.trim()) return;
      const req = JSON.parse(buf);
      process.stdout.write(JSON.stringify({
        ok: true, resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence,
        result: { version: 1, supported: true, persistentSession: true, audio: false, loginPassword: false }
      }));
    });
  `, 'utf8');
  const received: VirtualInputKeyEvent[] = [];
  const native = new NativeComputerUse({
    command: { executable: process.execPath, args: [scriptPath], env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
    platform: 'darwin',
    onVirtualKey: ev => { received.push(ev); },
  });
  try {
    await native.initialize();
    const reply = await native.request({
      resourceId: 'vr-1',
      operationId: 'op-1',
      generation: 1,
      sequence: 1,
      method: 'setVirtualInputRouting',
      args: { enabled: true },
    }, new AbortController().signal) as Record<string, unknown>;
    assertEqual(reply.enabled, true, 'setVirtualInputRouting RPC returns cleanly');
    assertEqual(received.length, 1, 'asynchronous virtualKey push event dispatched to callback');
    assertEqual(received[0]!.text, 'a', 'virtualKey payload text preserved');
    assertEqual(received[0]!.keyCode, 0, 'virtualKey payload keyCode preserved');
  } finally {
    await native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

h.test('R2-05: DesktopPetRealtime fires onAfterStopPrewarm with auth context after call stop', async () => {
  const prewarms: Array<{ authMode?: string; modelProviderId?: string }> = [];
  let stopResolved = false;
  const rt = new DesktopPetRealtime({
    owns: () => true,
    visible: () => true,
    availability: async () => ({ available: true, transport: 'webrtc', sourceId: 'subscription:codex' }),
    prepare: async () => ({ sessionId: 's1', engineId: 'e1', authMode: 'codex' }),
    request: async (method): Promise<Json> => {
      if (method === 'session/realtimeStart') return { sessionId: 's1', callId: 'call-1', answerSdp: 'v=0\r\n' };
      if (method === 'session/realtimeStop') { stopResolved = true; return { ok: true }; }
      return {};
    },
    emit: () => {},
    onAfterStopPrewarm: info => { prewarms.push(info); },
    log: () => {},
  });
  try {
    const negotiated = await rt.negotiate(1, { requestId: 'req-1', offerSdp: 'v=0\r\n', microphoneMuted: false, speakerMuted: false });
    await rt.end(1, { requestId: 'req-1', generation: negotiated.generation });
    assert(stopResolved, 'session/realtimeStop completed');
    assertEqual(prewarms.length, 1, 'onAfterStopPrewarm fired once after stop');
    assertEqual(prewarms[0]!.authMode, 'codex', 'onAfterStopPrewarm received codex authMode');
  } finally {
    await rt.close();
  }
});

void h.finish(join(__dirname, 'companion-batch3a-wiring-results.json'), 'companion-batch3a-wiring').then(code => {
  process.exitCode = code;
});
