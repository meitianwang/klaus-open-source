import { strict } from 'node:assert';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { COMPANION_CORE_TOOLS, COMPUTER_USE_TOOLS } from '../main/services/computer-use/tools';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import { DEFAULT_SOFT_YIELD_QUIET_PERIODS_MS, SoftYieldController } from '../main/services/computer-use/soft-yield';
import { SCREEN_COMPANION_BASE_PROMPT } from '../main/services/session-init';
import { HostMcpServer } from '../main/services/mcp/host-server';
import { computeLogarithmicPointerPath, POINTER_SPEED_PTS_PER_SEC } from '../main/app/ai-cursor-overlay';
import { pacingReviewRingHtml } from '../main/app/computer-use-confirm-card';
import {
  borrowConflictingShortcut,
  recoverStaleBorrowedShortcuts,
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
  it('bounds the six-tool catalog including state queries and display targeting', () => {
    const fullBytes = Buffer.byteLength(JSON.stringify(COMPUTER_USE_TOOLS), 'utf8');
    const coreBytes = Buffer.byteLength(JSON.stringify(COMPANION_CORE_TOOLS), 'utf8');
    strict.equal(COMPANION_CORE_TOOLS.length, 6);
    const contract = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/companion-observation-vectors.json'), 'utf8'));
    for (const tool of COMPANION_CORE_TOOLS) {
      for (const key of contract.tools[tool.name]) strict.ok(key in tool.inputSchema.properties, key);
    }
    strict.match(SCREEN_COMPANION_BASE_PROMPT, /redacted.*[Nn]ever.*drag/);
    strict.ok(fullBytes > 30_000, `Expected full catalog >30 KB, got ${fullBytes}`);
    strict.ok(coreBytes <= 2_350, `Expected compact core catalog <= 2350 B, got ${coreBytes}`);
    strict.ok(coreBytes / fullBytes < 0.075, `Expected core catalog <7.5% of full, got ${coreBytes}/${fullBytes}`);
    strict.deepEqual(
      COMPANION_CORE_TOOLS.map(t => t.name),
      ['get_desktop_screenshot', 'batch_actions', 'open_app', 'open_url', 'show_screen_guide', 'inspect'],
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
      const queuedFrames: string[] = [];
      let partial: 'error' | 'display' | undefined;
      const backend: ComputerUseBackend = {
        availability: () => ({ available: true }),
        request: async req => {
          sent.push(req);
          if (req.method === 'desktopState') return makeDesktopSnapshot();
          if (req.method === 'batchExecute') {
            return {
              executedCount: partial ? 1 : 5,
              displayChanged: partial === 'display',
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
        queueCompanionScreenshot: data => { queuedFrames.push(data); },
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
      strict.equal(queuedFrames.length, 1);
      strict.deepEqual(queuedFrames, shot.content.filter(c => c.type === 'image').map(c => c.data));
      strict.equal(shot.structuredContent?.saved, false);
      strict.equal(shot.structuredContent?.path, undefined);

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
      strict.equal(queuedFrames.length, 2);

      const batchReq = sent.find(r => r.method === 'batchExecute');
      strict.ok(batchReq, 'mixed Return/Tab batch must execute natively in batchExecute without JS downgrade');
      strict.equal(batchReq.args.clickPacingMs, 4);
      strict.equal(batchReq.args.settleMs, 0);
      strict.equal(batchReq.args.eventDrivenCapMs, 120);
      strict.equal(batchReq.args.captureFps, 30);
      strict.equal(sent.filter(r => r.method === 'desktopAction').length, 0, 'no JS step-by-step downgrade');
      for (const failure of ['error', 'display'] as const) {
        partial = failure;
        const ctx = makeCtx('s-comp', 'partial-' + failure);
        await connector.call('get_desktop_screenshot', { force_screenshot: true }, ctx);
        const result = await connector.call('batch_actions', {
          mode: 'desktop', steps: [{ action: 'desktop_click', x: 10, y: 20 }, { action: 'desktop_move', x: 25, y: 40 }],
        }, ctx);
        const expected = failure === 'display' ? 'Continue the unfinished tasks silently using the new picture. Earlier commands may already have taken effect; do not repeat them blindly.' : 'Earlier commands may already have taken effect. Use this picture to decide what to do next. Do not repeat those actions blindly.';
        strict.ok(JSON.stringify(result.content).includes(expected));
      }

      await connector.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('uses fast=instant, balanced=5200, deliberate=2600 cursor speeds, removes screen veil, and enforces async CGS borrow/restore with crash recovery', async () => {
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

    // SoftYieldController must preserve exact 0 ms quiet periods without clamping back to 100/300/500.
    const sy = new SoftYieldController({
      quietPeriodsMs: { pointer: 0, keyboard: 0, click: 0 },
      onStateChange: () => {},
      onEscalateHardPause: () => {},
    });
    strict.equal(sy.quietPeriodFor('pointer'), 0);
    strict.equal(sy.quietPeriodFor('keyboard'), 0);
    strict.equal(sy.quietPeriodFor('click'), 0);
    const updatedSy = sy.updateQuietPeriods({ pointer: 0, keyboard: 0, click: 0 });
    strict.deepEqual(updatedSy, { pointer: 0, keyboard: 0, click: 0 });

    // CGS native borrow/restore: propagates real error, preserves wasEnabled:false, and recovers dead-PID ledger entries.
    const ledgerDir = mkdtempSync(join(tmpdir(), 'klaus-cgs-ledger-'));
    const nativeCalls: Array<{ op: string; symbolicId: number; enabled?: boolean }> = [];
    try {
      setNativeSymbolicHotKeyHandler(async () => ({ ok: false, error: 'WindowServer denied' }));
      const failed = await borrowConflictingShortcut('spotlight', { platform: 'darwin', dryRun: false, ledgerDir });
      strict.equal(failed.ok, false, 'failed CGS borrow must NOT return ok:true');
      strict.ok(failed.error?.includes('WindowServer denied'));

      setNativeSymbolicHotKeyHandler(async (op, symbolicId, enabled) => {
        nativeCalls.push({ op, symbolicId, enabled });
        return { ok: true, wasEnabled: false, isNowEnabled: op === 'restore' ? Boolean(enabled) : false };
      });
      const borrowed = await borrowConflictingShortcut('spotlight', { platform: 'darwin', dryRun: false, ledgerDir });
      strict.equal(borrowed.ok, true);
      strict.equal(borrowed.record?.previousValue, 'cgs:false', 'must record real wasEnabled=false instead of hardcoding cgs:true');
      strict.equal(existsSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json')), true, 'crash-recovery ledger written');

      const restored = await restoreBorrowedShortcuts('spotlight', { platform: 'darwin', dryRun: false, ledgerDir });
      strict.equal(restored.ok, true);
      strict.deepEqual(nativeCalls, [
        { op: 'borrow', symbolicId: 64, enabled: undefined },
        { op: 'restore', symbolicId: 64, enabled: false },
      ]);
      strict.equal(existsSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json')), false, 'ledger removed after clean restore');

      // Simulate crashed process leaving a stale borrowed entry on disk.
      writeFileSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json'), JSON.stringify([
        { source: 'spotlight', domain: 'com.apple.symbolichotkeys', key: 'AppleSymbolicHotKeys', previousValue: 'cgs:true', borrowedAtMs: Date.now() - 5000, symbolicId: 64, pid: 999999 },
      ]), 'utf8');
      nativeCalls.length = 0;
      const recovered = await recoverStaleBorrowedShortcuts({ ledgerDir, isPidAlive: () => false, platform: 'darwin' });
      strict.deepEqual(recovered.recovered, ['spotlight']);
      strict.deepEqual(recovered.failed, []);
      strict.deepEqual(nativeCalls, [{ op: 'restore', symbolicId: 64, enabled: true }]);
      strict.equal(existsSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json')), false, 'stale ledger cleaned after recovery');
    } finally {
      setNativeSymbolicHotKeyHandler(null);
      rmSync(ledgerDir, { recursive: true, force: true });
    }
  });

  it('end-to-end executes all 6 COMPANION_CORE_TOOLS through HostMcpServer -> connector.call() with 0 schema/prompt mismatches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-core5-e2e-'));
    try {
      // Prompt must never reference removed standalone press_key tool.
      strict.equal(SCREEN_COMPANION_BASE_PROMPT.includes('to `press_key`'), false);
      strict.ok(SCREEN_COMPANION_BASE_PROMPT.includes('as a `press_key` step in `batch_actions`'));

      const policy = new ComputerUsePolicyService({
        configRoot: dir,
        availability: () => ({ available: true }),
        enabledChanged: async () => {},
      });
      await policy.setEnabled({ enabled: true });
      policy.markCompanionSession('s-core5');

      const openedUrls: string[] = [];
      let guideShownCount = 0;
      let guideClearedCount = 0;
      const observed: string[] = [];
      let secure: boolean | undefined = false;
      let windowChanged = false;
      let failObservation = false;
      const monitors = [
        { id: 9, bounds: { x: 0, y: 0, width: 1440, height: 900 } },
        { id: 2, bounds: { x: -1280, y: -20, width: 1280, height: 800 } },
      ];
      const backend: ComputerUseBackend = {
        availability: () => ({ available: true }),
        request: async req => {
          observed.push(req.method);
          if (req.method === 'foregroundWindow') return { pid: 555, windowId: 1, appName: 'Notes', windowTitle: 'Private title', secureInputActive: secure };
          if (req.method === 'axState') {
            strict.equal(req.args.inspectWindowId, 1);
            return windowChanged ? { redacted: true } : { pid: 555, elements: [{ role: 'AXButton', title: 'Save' }, { role: 'AXTextField' }] };
          }
          if (req.method === 'desktopState' && failObservation) throw new Error('Capture unavailable');
          if (req.method === 'desktopState') return makeDesktopSnapshot({
            ...(req.args.requireFreshWindow ? {
              app: { input: 'Notes', name: 'Notes', bundleId: 'com.apple.Notes', path: '/System/Applications/Notes.app', pid: 555 },
            } : {}),
            displays: monitors.map(({ id, bounds }) => ({ id, bounds, width: bounds.width, height: bounds.height })).reverse(),
            thumbnailDisplays: monitors.map(({ id, bounds }, i) => ({ displayId: id, desktopBounds: bounds,
              thumbnailPixelRect: { x: 900 + i * 150, y: 600, width: 144, height: 80 } })),
          });
          if (req.method === 'batchExecute') {
            return { executedCount: (req.args.steps as unknown[]).length, postState: makeDesktopSnapshot(), eventDrivenWaitMs: 3, settledEarly: true };
          }
          if (req.method === 'resolve' || req.method === 'activate') {
            return { input: 'Notes', name: 'Notes', bundleId: 'com.apple.Notes', path: '/System/Applications/Notes.app', pid: 555 };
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
        inspectDisplays: () => monitors.map(({ id, bounds }) => ({ display_id: id, bounds, primary: id === 9, pointer: id === 9 })),
        saveScreenshot: () => { throw new Error('Unexpected synchronous image save'); },
        openUrl: async url => { openedUrls.push(url); },
        screenGuide: {
          show: () => { guideShownCount += 1; return { ids: ['g-1'], count: 1, expiresAtMs: Date.now() + 10_000, clipped: false, text: 'Shown 1 guide.' }; },
          clear: () => { guideClearedCount += 1; return { clearedCount: 1, remainingCount: 0, text: 'Cleared 1 guide.' }; },
          clearSession: () => {},
        },
      });
      connector.attachSession('s-core5');

      const mcpServer = new HostMcpServer({
        name: 'computer-use-test',
        enabled: () => true,
        currentTurn: () => 't-e2e',
        tools: sessionId => (sessionId && policy.isCompanionSession(sessionId) ? [...COMPANION_CORE_TOOLS] : []),
        call: (name, args, ctx) => connector.call(name, args, {
          sessionId: ctx.sessionId,
          turnId: ctx.turnId,
          signal: ctx.signal,
          elicit: async () => ({ action: 'accept', content: {} }),
        }),
      });
      const caps = await mcpServer.hostCapabilities('s-core5', { alwaysLoad: true });
      const servers = caps.mcpServers as Array<{ url: string }>;
      const mcpUrl = servers[0]!.url;
      let mcpSessionId = '';
      const parseRpcBody = async (resp: Response) => {
        const ct = resp.headers.get('content-type') ?? '';
        const raw = await resp.text();
        if (ct.includes('text/event-stream')) {
          const dataLines = raw.split('\n').filter(l => l.startsWith('data: ')).map(l => l.slice(6));
          return JSON.parse(dataLines[dataLines.length - 1] ?? '{}');
        }
        return raw.trim() ? JSON.parse(raw) : {};
      };
      const rpc = async (method: string, params: Record<string, unknown> = {}, notification = false) => {
        const headers: Record<string, string> = {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-11-25',
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
        };
        const payload = notification
          ? { jsonrpc: '2.0', method, params }
          : { jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9), method, params };
        const resp = await fetch(mcpUrl, { method: 'POST', headers, body: JSON.stringify(payload) });
        const nextSid = resp.headers.get('mcp-session-id');
        if (nextSid) mcpSessionId = nextSid;
        return await parseRpcBody(resp) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ type: string; text?: string }>; isError?: boolean }; error?: { message: string } };
      };
      try {
        await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
        await rpc('notifications/initialized', {}, true);

        const listed = await rpc('tools/list');
        strict.deepEqual(
          listed.result?.tools?.map(t => t.name),
          ['get_desktop_screenshot', 'batch_actions', 'open_app', 'open_url', 'show_screen_guide', 'inspect'],
        );

        const inspect = async () => {
          const res = await rpc('tools/call', { name: 'inspect', arguments: { max_ax_nodes: 1 } });
          strict.deepEqual(res.result?.content?.map(c => c.type), ['text']);
          return JSON.parse(res.result!.content![0]!.text!);
        };
        const report = await inspect();
        strict.equal(report.displays.length, 2);
        strict.equal(report.ax.length, 1);
        strict.deepEqual(observed, ['foregroundWindow', 'axState', 'foregroundWindow']);
        secure = true;
        const hidden = await inspect();
        strict.equal(hidden.redacted, true);
        strict.equal(hidden.ax, undefined);
        strict.ok(!JSON.stringify(hidden).includes('Private title'));
        strict.equal(observed.length, 4);
        secure = undefined;
        strict.equal((await inspect()).redacted, true);
        strict.equal(observed.length, 5);
        secure = false;
        windowChanged = true;
        const switched = await inspect();
        strict.equal(switched.redacted, true);
        strict.equal(switched.ax, undefined);
        strict.ok(!JSON.stringify(switched).includes('Private title'));
        windowChanged = false;
        const r1 = await rpc('tools/call', { name: 'get_desktop_screenshot', arguments: { image_detail: 'fast', display_id: 9, force_screenshot: true } });
        const contract = JSON.parse(readFileSync(join(__dirname, '../../contracts/vectors/companion-observation-vectors.json'), 'utf8'));
        strict.ok(r1.result?.content?.[0]?.text?.includes(contract.order));
        strict.ok((await connector.captureFastCompanionFirstFrame('s-core5'))?.summary.includes(contract.order));
        strict.notEqual(r1.result?.isError, true, `get_desktop_screenshot failed: ${JSON.stringify(r1)}`);

        // 2. batch_actions using exact compact schema: NO mode field, short action names, ms field for wait
        const r2 = await rpc('tools/call', {
          name: 'batch_actions',
          arguments: {
            steps: [
              { action: 'click', x: 200, y: 120 },
              { action: 'type_text', text: 'compact-ok' },
              { action: 'press_key', key: 'Return' },
              { action: 'scroll', x: 200, y: 120, delta_y: -2 },
              { action: 'wait', ms: 5 },
            ],
          },
        });
        strict.notEqual(r2.result?.isError, true, `batch_actions failed: ${JSON.stringify(r2)}`);

        // 3. open_app
        const r3 = await rpc('tools/call', { name: 'open_app', arguments: { app: 'Notes' } });
        strict.notEqual(r3.result?.isError, true, `open_app failed: ${JSON.stringify(r3)}`);

        strict.ok(r3.result?.content?.some(row => row.type === 'image'), 'activation returns a fresh Notes observation');

        failObservation = true;
        const previousActivations = observed.filter(method => method === 'activate').length;
        const noImage = await rpc('tools/call', { name: 'open_app', arguments: { app: 'Notes' } });
        strict.equal(observed.filter(method => method === 'activate').length, previousActivations + 1);
        strict.equal(noImage.result?.content?.some(row => row.type === 'image'), false);
        strict.match(noImage.result?.content?.[0]?.text ?? '', /No new screen image.*fresh desktop screenshot/);
        failObservation = false;

        // 4. open_url (valid https succeeds; unsafe file:/javascript: rejected)
        const r4 = await rpc('tools/call', { name: 'open_url', arguments: { url: 'https://example.invalid/search?q=test' } });
        strict.notEqual(r4.result?.isError, true, `open_url failed: ${JSON.stringify(r4)}`);
        strict.deepEqual(openedUrls, ['https://example.invalid/search?q=test']);
        const r4Bad = await rpc('tools/call', { name: 'open_url', arguments: { url: 'file:///etc/passwd' } });
        strict.equal(r4Bad.result?.isError, true, 'file:// URL must be rejected');

        // The browser has replaced Notes. Anchor the guide to a new observation.
        const browser = await rpc('tools/call', { name: 'get_desktop_screenshot', arguments: { force_screenshot: true } });
        strict.notEqual(browser.result?.isError, true, 'observe the browser before annotating it');
        // 5. show_screen_guide (both annotations and clear:true)
        const r5Show = await rpc('tools/call', {
          name: 'show_screen_guide',
          arguments: { annotations: [{ shape: 'circle', x: 200, y: 120, label: 'Here' }] },
        });
        strict.notEqual(r5Show.result?.isError, true, `show_screen_guide show failed: ${JSON.stringify(r5Show)}`);
        strict.equal(guideShownCount, 1);

        const r5Clear = await rpc('tools/call', { name: 'show_screen_guide', arguments: { clear: true } });
        strict.notEqual(r5Clear.result?.isError, true, `show_screen_guide clear failed: ${JSON.stringify(r5Clear)}`);
        strict.equal(guideClearedCount, 1);
      } finally {
        await mcpServer.shutdown();
        await connector.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('intercepts DesktopState, DesktopAction, BatchExecute, and AxState when macOS Secure Input is active', async () => {
    if (process.platform !== 'darwin') return;
    const helperPath = join(__dirname, '..', '..', 'native', 'artifacts', 'computer-use', 'darwin-arm64', 'klaus-computer-use-helper');
    const resolvedHelper = existsSync(helperPath)
      ? helperPath
      : join(__dirname, '..', 'native', 'artifacts', 'computer-use', 'darwin-arm64', 'klaus-computer-use-helper');
    strict.equal(existsSync(resolvedHelper), true, `compiled helper not found at ${resolvedHelper}`);

    const child = spawn(resolvedHelper, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, KLAUS_TEST_SIMULATE_SECURE_INPUT: '1' },
    });
    let buf = '';
    let seq = 1;
    const pending: Array<(msg: Record<string, unknown>) => void> = [];
    let resolveReady!: () => void;
    const ready = new Promise<void>(r => { resolveReady = r; });
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.event === 'sessionReady') { resolveReady(); continue; }
        if (msg.event) continue;
        const p = pending.shift();
        if (p) p(msg);
      }
    });
    const send = (method: string, args: Record<string, unknown> = {}) => {
      const id = seq++;
      child.stdin.write(`${JSON.stringify({ resourceId: 'sec-test', operationId: `op-${id}`, generation: 1, sequence: id, method, args })}\n`);
    };
    send('sessionLoop', {});
    const call = async (method: string, args: Record<string, unknown> = {}) => {
      await ready;
      return new Promise<Record<string, unknown>>(resolve => {
        pending.push(resolve);
        send(method, args);
      });
    };
    try {
      const ds = await call('desktopState', { useResidentPool: true, imageDetail: 'fast' });
      strict.equal(ds.ok, true);
      const dsRes = ds.result as Record<string, unknown>;
      strict.equal(dsRes.secureInputActive, true);
      strict.equal(dsRes.redactedForSecureInput, true);

      const clickAct = await call('desktopAction', { name: 'click', x: 100, y: 100 });
      strict.equal(clickAct.ok, false, 'pointer DesktopAction must be blocked during Secure Input');
      strict.ok(String(clickAct.error).includes('Secure Input'));

      const batchAct = await call('batchExecute', { steps: [{ kind: 'click', x: 100, y: 100 }] });
      strict.equal(batchAct.ok, false, 'BatchExecute must be blocked during Secure Input');
      strict.ok(String(batchAct.error).includes('Secure Input'));

      const axAct = await call('axState', {});
      strict.equal(axAct.ok, false, 'AxState must be blocked during Secure Input');
      strict.ok(String(axAct.error).includes('Secure Input'));

      const appState = await call('state', { app: { name: 'Finder', bundleId: 'com.apple.finder', path: '/System/Library/CoreServices/Finder.app', pid: 1 } });
      strict.equal(appState.ok, false, 'AX State must be blocked during Secure Input');
      strict.ok(String(appState.error).includes('Secure Input'));

      const axClick = await call('action', { name: 'click', app: { name: 'Finder', bundleId: 'com.apple.finder', path: '/System/Library/CoreServices/Finder.app', pid: 1 } });
      strict.equal(axClick.ok, false, 'AX Action non-keyboard click must be blocked during Secure Input');
      strict.ok(String(axClick.error).includes('Secure Input'));
    } finally {
      try { send('sessionExit', {}); child.stdin.end(); } catch { /* ignore */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } resolve(); }, 1500);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
  });

  it('round-trips batch_actions wait steps and boolean CGS hotkey restore against the real compiled macOS helper', async () => {
    if (process.platform !== 'darwin') return;
    const helperPath = join(__dirname, '..', '..', 'native', 'artifacts', 'computer-use', 'darwin-arm64', 'klaus-computer-use-helper');
    const resolvedHelper = existsSync(helperPath)
      ? helperPath
      : join(__dirname, '..', 'native', 'artifacts', 'computer-use', 'darwin-arm64', 'klaus-computer-use-helper');
    strict.equal(existsSync(resolvedHelper), true, `compiled helper not found at ${resolvedHelper}`);

    const child = spawn(resolvedHelper, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    let seq = 1;
    const pending: Array<(msg: Record<string, unknown>) => void> = [];
    let resolveReady!: () => void;
    const ready = new Promise<void>(r => { resolveReady = r; });
    child.stdout.on('data', chunk => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (msg.event === 'sessionReady') { resolveReady(); continue; }
        if (msg.event) continue;
        const p = pending.shift();
        if (p) p(msg);
      }
    });
    const send = (method: string, args: Record<string, unknown> = {}) => {
      const id = seq++;
      child.stdin.write(`${JSON.stringify({ resourceId: 'rt-test', operationId: `op-${id}`, generation: 1, sequence: id, method, args })}\n`);
    };
    send('sessionLoop', {});
    const call = async (method: string, args: Record<string, unknown> = {}) => {
      await ready;
      return new Promise<Record<string, unknown>>(resolve => {
        pending.push(resolve);
        send(method, args);
      });
    };

    const workDir = mkdtempSync(join(tmpdir(), 'klaus-real-helper-rt-'));
    try {
      // 1. Direct real-helper BatchExecute with both legacy { action: 'wait', duration_ms } and canonical { kind: 'wait', durationMs }.
      const t0 = performance.now();
      const rawBatch = await call('batchExecute', {
        pointerBackend: 'auto',
        isolateCursor: false,
        observeAfter: false,
        steps: [
          { action: 'wait', duration_ms: 15 },
          { kind: 'wait', durationMs: 10 },
        ],
      });
      const elapsedDirect = performance.now() - t0;
      strict.equal(rawBatch.ok, true, `Direct BatchExecute wait failed: ${JSON.stringify(rawBatch)}`);
      const rawBatchRes = rawBatch.result as Record<string, unknown>;
      strict.equal(rawBatchRes.executedCount, 2);
      strict.ok(elapsedDirect >= 18, `Expected real wait sleep >= 18ms, got ${elapsedDirect.toFixed(1)}ms`);

      // 2. Real ComputerUseConnector -> real compiled Helper batch_actions with { action: 'wait', ms: 15 }.
      const policy = new ComputerUsePolicyService({
        configRoot: workDir,
        availability: () => ({ available: true }),
        enabledChanged: async () => {},
      });
      await policy.setEnabled({ enabled: true });
      policy.markCompanionSession('s-real-wait');

      let batchCallsToHelper = 0;
      const realBackend: ComputerUseBackend = {
        availability: () => ({ available: true }),
        request: async req => {
          if (req.method === 'desktopState') return makeDesktopSnapshot();
          if (req.method === 'batchExecute') {
            batchCallsToHelper += 1;
            const resp = await call('batchExecute', req.args);
            if (resp.ok !== true) throw new Error(String(resp.error ?? 'helper batchExecute failed'));
            return resp.result;
          }
          return { ok: true };
        },
        close: async () => ({ complete: true }),
      };

      const connector = new ComputerUseConnector({
        policy,
        backend: realBackend,
        desktopAvailable: true,
        nativeBatchEnabled: true,
        screenGuideCoordinateSpace: 'logical',
        saveScreenshot: () => join(workDir, 'unused.jpg'),
      });
      connector.attachSession('s-real-wait');
      try {
        await connector.call('get_desktop_screenshot', { image_detail: 'fast' }, makeCtx('s-real-wait', 't-w1'));
        const tConn = performance.now();
        const waitRes = await connector.call('batch_actions', {
          steps: [{ action: 'wait', ms: 15 }],
          observe_after: false,
        }, makeCtx('s-real-wait', 't-w1'));
        const elapsedConn = performance.now() - tConn;
        strict.equal(batchCallsToHelper, 1, 'connector must dispatch wait batch to real helper BatchExecute');
        strict.ok(waitRes.content.length > 0);
        strict.ok(elapsedConn >= 12, `Expected connector wait >= 12ms, got ${elapsedConn.toFixed(1)}ms`);
      } finally {
        await connector.close();
      }

      // 3. Real CGS borrow + restore JSON boolean contract & ledger cleanup (symbolicId 65, immediately restored).
      const rawBorrow = await call('borrowSymbolicHotKey', { symbolicId: 65 });
      strict.equal(rawBorrow.ok, true, `borrowSymbolicHotKey failed: ${JSON.stringify(rawBorrow)}`);
      const borrowRow = rawBorrow.result as Record<string, unknown>;
      strict.equal(typeof borrowRow.ok, 'boolean', `borrow result.ok must be boolean, got ${typeof borrowRow.ok}`);
      strict.equal(borrowRow.ok, true);
      const origEnabled = Boolean(borrowRow.wasEnabled);

      const rawRestore = await call('restoreSymbolicHotKey', { symbolicId: 65, enabled: origEnabled });
      strict.equal(rawRestore.ok, true, `restoreSymbolicHotKey failed: ${JSON.stringify(rawRestore)}`);
      const restoreRow = rawRestore.result as Record<string, unknown>;
      strict.equal(typeof restoreRow.ok, 'boolean', `restore result.ok must be JSON boolean, got ${typeof restoreRow.ok} (${JSON.stringify(restoreRow.ok)})`);
      strict.equal(restoreRow.ok, true, 'restore result.ok must satisfy strict === true');
      strict.equal(restoreRow.isNowEnabled, origEnabled);

      // Verify exact computer-use-runtime.ts strict handler contract + borrowed-symbolic-hotkeys.json cleanup.
      const ledgerDir = join(workDir, 'ledger');
      setNativeSymbolicHotKeyHandler(async (op, symbolicId, enabled) => {
        if (op === 'borrow') {
          const resp = await call('borrowSymbolicHotKey', { symbolicId });
          const row = resp.result as Record<string, unknown> | undefined;
          return {
            ok: resp.ok === true && row?.ok === true,
            ...(typeof row?.wasEnabled === 'boolean' ? { wasEnabled: row.wasEnabled } : {}),
            ...(typeof row?.isNowEnabled === 'boolean' ? { isNowEnabled: row.isNowEnabled } : {}),
          };
        }
        const resp = await call('restoreSymbolicHotKey', { symbolicId, enabled });
        const row = resp.result as Record<string, unknown> | undefined;
        return {
          ok: resp.ok === true && row?.ok === true,
          ...(typeof row?.isNowEnabled === 'boolean' ? { isNowEnabled: row.isNowEnabled } : {}),
          ...(resp.ok !== true || row?.ok !== true ? { error: `Native symbolic hotkey restore failed (${String(row?.backend ?? 'unknown')})` } : {}),
        };
      });
      try {
        // Use spotlight (symbolicId 64) only if restore succeeds; restore immediately to original wasEnabled.
        const b = await borrowConflictingShortcut('spotlight', { platform: 'darwin', dryRun: false, ledgerDir });
        strict.equal(b.ok, true, `real CGS borrow failed: ${JSON.stringify(b)}`);
        strict.equal(existsSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json')), true, 'ledger created on borrow');
        const r = await restoreBorrowedShortcuts('spotlight', { platform: 'darwin', dryRun: false, ledgerDir });
        strict.equal(r.ok, true, `real CGS restore failed: ${JSON.stringify(r)}`);
        strict.equal(existsSync(join(ledgerDir, 'borrowed-symbolic-hotkeys.json')), false, 'ledger removed cleanly after real boolean restore');
      } finally {
        setNativeSymbolicHotKeyHandler(null);
      }
    } finally {
      try { send('sessionExit', {}); child.stdin.end(); } catch { /* ignore */ }
      await new Promise<void>(resolve => {
        const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } resolve(); }, 1500);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
