import strict from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from './harness';
import { MODEL_SOURCES } from '../main/services/session-store';
import { kvSet } from '../main/services/settings';
import {
  COMPUTER_USE_CUSTOM_RULES_MAX_BYTES,
  ComputerUsePolicyService,
} from '../main/services/computer-use/policy';
import {
  ComputerUseConnector,
  VISION_UNAVAILABLE_FALLBACK_TAG,
} from '../main/services/computer-use/connector';
import {
  COMPUTER_USE_ACTION_LEDGER_FILE,
  ComputerUseActionLedger,
  isSensitiveTargetElement,
  sanitizeTargetSummary,
  summarizeTextInput,
} from '../main/services/computer-use/action-ledger';
import {
  ComputerUseFastTrack,
  resolveModelVisionCapability,
} from '../main/services/computer-use/fast-track';
import {
  ComputerUseQuotaGuard,
  extractTightestQuota,
  hasSameSourceAlternateAccountInSnapshot,
  type QuotaGuardNoticeEvent,
  type QuotaGuardPromptEvent,
} from '../main/services/computer-use/quota-guard';
import { USER_RULES_WIRE_TAG } from '../main/services/computer-use/app-guides';
import type { ComputerUseBackend, NativeRequest } from '../main/services/computer-use/types';
import type { Json } from '../main/ipc/contract';

const h = new Harness();
const roots: string[] = [];
function freshRoot(prefix = 'klaus-cu-phase3-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

// Minimal valid 2x2 JPEG frame matching width=2, height=2 for connector snapshot validation.
const VALID_2X2_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  0xff, 0xd9,
]).toString('base64');

function fakeAppPayload(name: string, bundleId: string, pid: number, elements: unknown[] = []) {
  return {
    app: { input: name, name, bundleId, path: `/Applications/${name}.app`, pid },
    windowId: pid * 10,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
    elements,
    screenshot: {
      data: VALID_2X2_JPEG_BASE64,
      mimeType: 'image/jpeg',
      width: 2,
      height: 2,
    },
  };
}

function fakeDesktopPayload(appName = 'Notes', pid = 101) {
  return {
    app: { input: appName, name: appName, path: `C:\\Apps\\${appName}.exe`, pid },
    screenshot: {
      data: VALID_2X2_JPEG_BASE64,
      mimeType: 'image/jpeg',
      width: 2,
      height: 2,
    },
    virtualBounds: { x: 0, y: 0, width: 1920, height: 1080 },
    sourceWidth: 1920,
    sourceHeight: 1080,
    displays: [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, width: 1920, height: 1080 }],
  };
}

function fakeBackend(calls: NativeRequest[], options: { elements?: unknown[]; appName?: string } = {}): ComputerUseBackend {
  const defaultName = options.appName ?? 'Notes';
  return {
    availability: () => ({ available: true }),
    request: async request => {
      calls.push(request);
      if (request.method === 'resolve') {
        const input = String(request.args.input ?? defaultName);
        const isSecond = input.toLowerCase().includes('safari');
        return isSecond
          ? { input, name: 'Safari', bundleId: 'com.apple.Safari', path: '/Applications/Safari.app', pid: 202 }
          : { input, name: defaultName, bundleId: 'com.apple.Notes', path: `/Applications/${defaultName}.app`, pid: 101 };
      }
      if (request.method === 'activate') {
        return request.args.app;
      }
      if (request.method === 'state') {
        const app = request.args.app as { name: string; bundleId: string; pid: number };
        return fakeAppPayload(app.name, app.bundleId, app.pid, options.elements ?? []);
      }
      if (request.method === 'action') {
        return { ok: true };
      }
      if (request.method === 'desktopState') {
        return fakeDesktopPayload(defaultName, 101);
      }
      if (request.method === 'desktopAction') {
        return { ok: true };
      }
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };
}

h.test('resolveModelVisionCapability covers all 15 sources and honors explicit custom supportsVision', () => {
  strict.equal(MODEL_SOURCES.length, 15);
  for (const source of MODEL_SOURCES) {
    if (source === 'custom') continue;
    const vision = resolveModelVisionCapability(source, 'claude-sonnet-4-5');
    strict.equal(vision?.supportsVision, true, `${source} multimodal model supports vision`);
    const textOnly = resolveModelVisionCapability(source, 'deepseek-reasoner');
    strict.equal(textOnly?.supportsVision, false, `${source} text-only model disables vision`);
  }
  const customRows = [
    { id: 'c1', model: 'my-text-model', supportsVision: false },
    { id: 'c2', model: 'my-vision-model', capabilities: { vision: true } },
  ];
  strict.deepEqual(resolveModelVisionCapability('custom', 'my-text-model', customRows), {
    source: 'custom',
    modelId: 'my-text-model',
    supportsVision: false,
  });
  strict.deepEqual(resolveModelVisionCapability('custom', 'my-vision-model', customRows), {
    source: 'custom',
    modelId: 'my-vision-model',
    supportsVision: true,
  });
  strict.equal(resolveModelVisionCapability('retired', 'anything'), undefined);
});

h.test('connector downgrades get_app_state and get_desktop_screenshot to AX/text fallback when supportsVision is false', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes', 'Safari'] });

  let supportsVision = false;
  const ledger = new ComputerUseActionLedger(root);
  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls, {
      elements: [
        {
          index: '1',
          path: '0/0',
          depth: 1,
          role: 'AXButton',
          name: 'Submit',
          settable: false,
          actions: [{ raw: 'AXPress', description: 'press' }],
        },
      ],
    }),
    desktopAvailable: true,
    saveScreenshot: () => join(root, 'shot.jpg'),
    currentModelCapabilities: () => ({ source: 'custom', modelId: 'deepseek-reasoner', supportsVision }),
    onLedgerEntry: entry => { ledger.record(entry); },
  });
  connector.attachSession('s-vis');

  const ctx = {
    sessionId: 's-vis',
    turnId: 'turn-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  // Non-vision model on get_app_state: zero image blocks + [vision_unavailable_fallback] + AX elements preserved.
  const appRes = await connector.call('get_app_state', { app: 'Notes' }, ctx);
  strict.equal(appRes.content.some(block => block.type === 'image'), false, 'non-vision model receives zero image blocks');
  const appText = String(appRes.content[0]?.text ?? '');
  strict.ok(appText.includes(VISION_UNAVAILABLE_FALLBACK_TAG), 'fallback tag is prepended');
  strict.ok(appText.includes('Submit'), 'AX tree element text remains available');
  strict.equal(appRes.structuredContent?.visionFallback, true);
  strict.equal(appRes.structuredContent?.imageOmitted, true);

  // Non-vision model on get_desktop_screenshot: zero image blocks + [vision_unavailable_fallback].
  const deskRes = await connector.call('get_desktop_screenshot', {}, ctx);
  strict.equal(deskRes.content.some(block => block.type === 'image'), false, 'non-vision model receives zero desktop image blocks');
  strict.ok(String(deskRes.content[0]?.text ?? '').includes(VISION_UNAVAILABLE_FALLBACK_TAG));
  strict.equal(deskRes.structuredContent?.visionFallback, true);

  // Vision-capable model receives the image block normally without fallback tag.
  supportsVision = true;
  const visionRes = await connector.call('get_app_state', { app: 'Notes', force_screenshot: true }, { ...ctx, turnId: 'turn-2' });
  strict.equal(visionRes.content.some(block => block.type === 'image'), true, 'vision model receives screenshot image block');
  strict.equal(String(visionRes.content[0]?.text ?? '').includes(VISION_UNAVAILABLE_FALLBACK_TAG), false);

  await connector.close();
});

h.test('fast-track AX screening uses feature_models.computer_use_fast and degrades cleanly on timeout', async () => {
  const root = freshRoot();
  const cancelled: string[] = [];

  // Unconfigured slot degrades immediately.
  const unconfigured = new ComputerUseFastTrack({
    configRoot: root,
    completeText: async () => { throw new Error('must not be called when unconfigured'); },
  });
  const skipped = await unconfigured.screenAccessibilityTargets({
    instruction: 'click submit',
    elementsSummary: '[1] Button Submit',
  });
  strict.equal(skipped.usedFastTrack, false);
  strict.equal(skipped.reason, 'unconfigured');

  // Configured slot parses structured JSON candidates.
  kvSet('feature_models.computer_use_fast', 'antigravity:gemini-2.5-flash', root);
  const fast = new ComputerUseFastTrack({
    configRoot: root,
    completeText: async req => ({
      source: req.source,
      modelId: req.modelId,
      text: '{"candidateIndices":["2","1"],"guidanceText":"Click Submit"}',
    }),
  });
  const ok = await fast.screenAccessibilityTargets({
    instruction: 'click submit',
    elementsSummary: '[1] Cancel\n[2] Submit',
    appName: 'Notes',
  });
  strict.equal(ok.usedFastTrack, true);
  strict.equal(ok.source, 'antigravity');
  strict.equal(ok.modelId, 'gemini-2.5-flash');
  strict.deepEqual(ok.candidateIndices, ['2', '1']);
  strict.equal(ok.guidanceText, 'Click Submit');

  // Slow fast-track call hits timeout, triggers cancellation, and degrades without throwing.
  const slow = new ComputerUseFastTrack({
    configRoot: root,
    defaultTimeoutMs: 250,
    completeText: async () => new Promise(() => {}),
    cancelTextCompletion: opId => { cancelled.push(opId); },
  });
  const timedOut = await slow.screenAccessibilityTargets({
    instruction: 'find search box',
    elementsSummary: '[1] Search',
    timeoutMs: 250,
  });
  strict.equal(timedOut.usedFastTrack, false);
  strict.equal(timedOut.reason, 'timeout');
  strict.equal(cancelled.length, 1, 'timed-out fast-track call cancels its operationId');
});

h.test('quota guard notifies 10-40%, pauses and mutes mic at 50%, respects empty fallback queue red line, and deduplicates 60-90% after continue', async () => {
  let usedPercent = 20;
  let resetsAt = '2026-12-27T12:00:00Z';
  let pausedCount = 0;
  let resumedCount = 0;
  let micMuted = false;
  const switched: string[] = [];
  const notices: QuotaGuardNoticeEvent[] = [];
  const prompts: QuotaGuardPromptEvent[] = [];
  let fallbackQueueEnabled = false;
  let fallbackQueue: string[] = [];

  const guard = new ComputerUseQuotaGuard({
    intervalMs: 60_000,
    policy: () => ({
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
      fallbackQueueEnabled,
      fallbackQueue,
    }),
    activeModel: () => ({ source: 'codex', modelId: 'gpt-5', supportsVision: true }),
    queryUsage: async (_sessionId, options) => {
      if (options.source === 'all') {
        return {
          sources: {
            codex: {
              loggedIn: true,
              provider: { state: 'ok', quotaAvailable: true, windows: [{ id: '5h', label: '5h', usedPercent, resetsAt }] },
            },
            subscription: {
              loggedIn: true,
              provider: { state: 'ok', quotaAvailable: true, windows: [{ id: '5h', label: '5h', usedPercent: 10, resetsAt }] },
            },
            antigravity: {
              loggedIn: true,
              provider: { state: 'ok', quotaAvailable: true, windows: [{ id: 'daily', label: 'Daily', usedPercent: 5, resetsAt }] },
            },
          },
        } as unknown as Json;
      }
      return {
        snapshot: {
          provider: { state: 'ok', quotaAvailable: true, windows: [{ id: '5h', label: '5h', usedPercent, resetsAt }] },
        },
      } as unknown as Json;
    },
    pauseControl: () => { pausedCount++; },
    resumeControl: () => { resumedCount++; },
    muteMicrophone: () => { micMuted = true; return true; },
    unmuteMicrophone: () => { micMuted = false; return true; },
    switchSessionModel: (_sid, ref) => { switched.push(ref); return true; },
    onNotice: n => notices.push(n),
    onPrompt: p => prompts.push(p),
  });

  // 20%: light notice only, never pauses.
  guard.startSession('s-q1', 't-1', true);
  await guard.checkSession('s-q1');
  strict.equal(pausedCount, 0);
  strict.equal(prompts.length, 0);
  strict.equal(notices.length, 1);
  strict.equal(notices[0]!.thresholdPercent, 20);

  // 50% with default empty fallback queue: MUST pause + mute mic + prompt with candidates, NEVER auto-switch!
  usedPercent = 50;
  await guard.checkSession('s-q1');
  strict.equal(pausedCount, 1);
  strict.equal(micMuted, true);
  strict.equal(switched.length, 0, 'empty fallback queue never silently switches models');
  strict.equal(prompts.length, 1);
  strict.equal(prompts[0]!.voiceMuted, true);
  strict.ok(prompts[0]!.candidates.some(c => c.source === 'antigravity' && c.remainingPercent === 95));
  strict.ok(prompts[0]!.candidates.some(c => c.source === 'subscription' && c.remainingPercent === 90));

  // User confirms continue_with_mic -> unmutes mic, resumes control, acknowledges cycle.
  await guard.respond({ promptId: prompts[0]!.promptId, decision: 'continue_with_mic' });
  strict.equal(micMuted, false);
  strict.equal(resumedCount, 1);

  // 60% and 80% in the SAME cycle only emit light notices and NEVER pause again.
  usedPercent = 60;
  await guard.checkSession('s-q1');
  usedPercent = 80;
  await guard.checkSession('s-q1');
  strict.equal(pausedCount, 1, 'acknowledged cycle does not pause again at 60%-90%');
  strict.equal(prompts.length, 1);
  strict.deepEqual(notices.slice(-2).map(n => n.thresholdPercent), [60, 80]);

  // New reset cycle + explicit opt-in fallback queue auto-switches to eligible vision candidate.
  resetsAt = '2026-12-27T17:00:00Z';
  fallbackQueueEnabled = true;
  fallbackQueue = ['antigravity:gemini-2.5-flash'];
  usedPercent = 55;
  await guard.checkSession('s-q1');
  strict.deepEqual(switched, ['antigravity:gemini-2.5-flash']);
  strict.equal(notices[notices.length - 1]!.kind, 'auto_switched');
  guard.close();
});

h.test('quota guard falls back to local session budget estimate for API-only sources without quota windows', async () => {
  let nowMs = 1_000_000;
  const prompts: QuotaGuardPromptEvent[] = [];
  const guard = new ComputerUseQuotaGuard({
    intervalMs: 60_000,
    now: () => nowMs,
    policy: () => ({
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
      fallbackQueueEnabled: false,
      fallbackQueue: [],
    }),
    activeModel: () => ({ source: 'custom', modelId: 'gpt-4o', supportsVision: true }),
    queryUsage: async () => ({ snapshot: { provider: { state: 'ok', quotaAvailable: false } } }) as unknown as Json,
    pauseControl: () => {},
    onPrompt: p => prompts.push(p),
  });
  strict.equal(extractTightestQuota({ provider: { state: 'ok', quotaAvailable: false } }).quotaAvailable, false);
  guard.startSession('s-api', 't-api', true);
  await new Promise(resolve => setImmediate(resolve));
  // 16 minutes out of 30 minutes = 53% local estimate -> triggers pause prompt with estimated=true.
  nowMs += 16 * 60_000;
  await guard.checkSession('s-api');
  strict.equal(prompts.length, 1);
  strict.equal(prompts[0]!.estimated, true);
  strict.ok(prompts[0]!.usedPercent >= 50);
  guard.close();
});

h.test('action ledger enforces create-only 0o700/0o600 permissions, redacts passwords/text/images, tracks previousFocusApp, and clears cleanly', async () => {
  const root = freshRoot();
  const freshLedgerDir = join(root, 'new-ledger-root');
  const ledger = new ComputerUseActionLedger(freshLedgerDir);
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes', 'Safari'] });

  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls, {
      elements: [
        {
          index: '1',
          path: '0/0',
          depth: 1,
          role: 'AXSecureTextField',
          name: 'Account Password',
          settable: true,
          focused: true,
          actions: [],
        },
        {
          index: '2',
          path: '0/1',
          depth: 1,
          role: 'AXTextField',
          name: 'Search Box',
          settable: true,
          focused: false,
          actions: [],
        },
      ],
    }),
    saveScreenshot: () => join(root, 'shot.jpg'),
    currentModelCapabilities: () => ({ source: 'codex', modelId: 'gpt-5', supportsVision: true }),
    onLedgerEntry: entry => { ledger.record(entry); },
  });
  connector.attachSession('s-led');
  const ctx = {
    sessionId: 's-led',
    turnId: 't-led',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  await connector.call('get_app_state', { app: 'Notes' }, ctx);
  await connector.call('type_text', { app: 'Notes', text: 'SuperSecretPass!99' }, ctx);
  await connector.call('set_value', { app: 'Notes', element_index: '2', value: 'hello world' }, ctx);
  await connector.call('get_app_state', { app: 'Safari' }, ctx);

  if (process.platform !== 'win32') {
    strict.equal(statSync(freshLedgerDir).mode & 0o077, 0, 'newly created action ledger directory uses 0o700');
    strict.equal(statSync(join(freshLedgerDir, COMPUTER_USE_ACTION_LEDGER_FILE)).mode & 0o077, 0, 'newly created action ledger file uses 0o600');
  }

  const rawDisk = readFileSync(ledger.filePath, 'utf8');
  strict.equal(rawDisk.includes('SuperSecretPass!99'), false, 'plaintext password never written to disk');
  strict.equal(rawDisk.includes('hello world'), false, 'plaintext typed text never written to disk');
  strict.equal(rawDisk.includes(VALID_2X2_JPEG_BASE64), false, 'base64 screenshot never written to disk');

  const entries = ledger.list({ sessionId: 's-led', limit: 10 });
  const passEntry = entries.find(e => e.toolName === 'type_text');
  strict.equal(passEntry?.redactedInput, true);
  strict.equal(passEntry?.targetSummary, 'redacted_password_input');
  strict.equal(passEntry?.undoHint, 'manual_only');

  const normalTextEntry = entries.find(e => e.toolName === 'set_value');
  strict.equal(normalTextEntry?.targetSummary, 'text(len=11)');
  strict.equal(normalTextEntry?.redactedInput, undefined);

  const switchEntry = entries.find(e => e.toolName === 'get_app_state' && e.appSelector === 'bundle:com.apple.Safari');
  strict.equal(switchEntry?.actionKind, 'app');
  strict.equal(switchEntry?.undoHint, 'restore_focus');
  strict.equal(switchEntry?.previousFocusApp, 'bundle:com.apple.Notes');

  // Helper unit checks.
  strict.equal(isSensitiveTargetElement({ role: 'AXSecureTextField' }), true);
  strict.deepEqual(summarizeTextInput('secret', true), { summary: 'redacted_password_input', redactedInput: true });
  strict.equal(sanitizeTargetSummary(`data:image/jpeg;base64,${VALID_2X2_JPEG_BASE64}`), '[image_omitted]');

  // Light undo restoreFocus activates the previous allowed app without sending Cmd/Ctrl+Z.
  const restored = await connector.restoreFocus('s-led', 'bundle:com.apple.Notes');
  strict.equal(restored.ok, true);
  strict.equal(calls.some(c => c.method === 'action' && String(c.args.key ?? '').toLowerCase().includes('z')), false, 'light undo never sends Cmd/Ctrl+Z');

  const cleared = ledger.clear();
  strict.equal(cleared.ok, true);
  strict.equal(cleared.removedFiles, 1);
  strict.deepEqual(ledger.list(), []);

  await connector.close();
});

h.test('custom rules enforce 32 KiB UTF-8 cap, inject once per revision, and reset without touching app policy', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'], blocked_apps: ['Terminal'] });

  const exactMax = 'a'.repeat(COMPUTER_USE_CUSTOM_RULES_MAX_BYTES);
  const okMax = await policy.setCustomRules({ text: exactMax });
  strict.equal(okMax.ok, true);
  strict.equal(okMax.settings.customRulesBytes, COMPUTER_USE_CUSTOM_RULES_MAX_BYTES);

  const tooLarge = 'a'.repeat(COMPUTER_USE_CUSTOM_RULES_MAX_BYTES + 1);
  await strict.rejects(
    async () => await policy.setCustomRules({ text: tooLarge }),
    (error: { code?: string }) => error?.code === 'CUSTOM_RULES_TOO_LARGE',
  );

  await policy.setCustomRules({ text: 'Never click Delete without asking.' });
  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls),
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-rules');
  const ctx = {
    sessionId: 's-rules',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  const first = await connector.call('get_app_state', { app: 'Notes' }, ctx);
  strict.ok(String(first.content[0]?.text ?? '').includes(`<${USER_RULES_WIRE_TAG}>`));
  strict.ok(String(first.content[0]?.text ?? '').includes('Never click Delete without asking.'));

  const second = await connector.call('get_app_state', { app: 'Notes' }, { ...ctx, turnId: 't-2' });
  strict.equal(String(second.content[0]?.text ?? '').includes(`<${USER_RULES_WIRE_TAG}>`), false, 'custom rules are injected once per revision');

  const reset = await policy.resetCustomRules();
  strict.equal(reset.settings.customRules, '');
  strict.equal(reset.settings.customRulesBytes, 0);
  strict.deepEqual(reset.settings.allowedApps, ['Notes'], 'reset custom rules preserves saved app approvals');
  strict.deepEqual(reset.settings.deniedApps, ['Terminal'], 'reset custom rules preserves blocked apps');

  await connector.close();
});

h.test('mid-drag physical yield immediately releases held left mouse button without stuck drag state', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'] });

  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls),
    desktopAvailable: true,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-drag');
  const ctx = {
    sessionId: 's-drag',
    turnId: 't-drag',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  await connector.call('get_desktop_screenshot', {}, ctx);
  await connector.call('desktop_drag_handle', { op: 'start', x: 1, y: 1 }, ctx);

  // Trigger physical takeover mid-drag.
  const paused = connector.pauseTurn('s-drag', 't-drag', 'mouse');
  strict.equal(paused, true);
  await connector.waitForDragRelease('s-drag');

  const mouseUps = calls.filter(c => c.method === 'desktopAction' && c.args.name === 'mouse_up');
  strict.equal(mouseUps.length, 1, 'physical takeover mid-drag sends desktopAction mouse_up to release left button');
  await connector.close();
});

h.test('get_app_state invokes fastTrack.screenAccessibilityTargets through the production connector and degrades cleanly on timeout', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'] });

  kvSet('feature_models.computer_use_fast', 'antigravity:gemini-2.5-flash', root);
  let completeCalls = 0;
  let shouldTimeout = false;
  const fastTrack = new ComputerUseFastTrack({
    configRoot: root,
    defaultTimeoutMs: 250,
    completeText: async req => {
      completeCalls++;
      if (shouldTimeout) {
        await new Promise(resolve => setTimeout(resolve, 400));
      }
      strict.ok(req.prompt.includes('Primary Action'));
      return {
        source: req.source,
        modelId: req.modelId,
        text: '{"candidateIndices":["1"],"guidanceText":"Click Primary Action button"}',
      };
    },
  });

  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls, {
      elements: [
        {
          index: '1',
          path: '0/0',
          depth: 1,
          role: 'AXButton',
          name: 'Primary Action',
          settable: false,
          focused: false,
          actions: [{ raw: 'AXPress', description: 'press' }],
        },
      ],
    }),
    saveScreenshot: () => join(root, 'shot.jpg'),
    fastTrack,
  });
  connector.attachSession('s-ft');
  const ctx = {
    sessionId: 's-ft',
    turnId: 't-ft-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  const first = await connector.call('get_app_state', { app: 'Notes' }, ctx);
  strict.equal(completeCalls, 1, 'production get_app_state entry invokes fastTrack completeText');
  const firstText = String(first.content[0]?.text ?? '');
  strict.ok(firstText.includes('[fast_track_screening candidates=1 guidance=Click Primary Action button]'));
  const firstMeta = (first._meta as { klaus?: { computerUse?: { fastTrack?: { used?: boolean; candidateIndices?: string[] } } } })?.klaus?.computerUse?.fastTrack;
  strict.equal(firstMeta?.used, true);
  strict.deepEqual(firstMeta?.candidateIndices, ['1']);

  // Timeout degrades seamlessly without failing get_app_state.
  shouldTimeout = true;
  const second = await connector.call('get_app_state', { app: 'Notes' }, { ...ctx, turnId: 't-ft-2' });
  strict.equal(completeCalls, 2);
  const secondText = String(second.content[0]?.text ?? '');
  strict.equal(secondText.includes('[fast_track_screening'), false);
  const secondMeta = (second._meta as { klaus?: { computerUse?: { fastTrack?: { used?: boolean; reason?: string } } } })?.klaus?.computerUse?.fastTrack;
  strict.equal(secondMeta?.used, false);
  strict.equal(secondMeta?.reason, 'timeout');

  await connector.close();
});

h.test('quota guard read-only same-source alternate account probe allows same-source continuity but enforces confirmation when no alternate has quota', async () => {
  // Pure read-only snapshot helper assertions.
  strict.equal(
    hasSameSourceAlternateAccountInSnapshot({
      snapshot: {
        provider: {
          state: 'ok',
          accounts: [
            { id: 'acct-1', isCurrent: true, state: 'ok', windows: [{ id: 'five_hour', usedPercent: 100 }] },
            { id: 'acct-2', isCurrent: false, state: 'ok', windows: [{ id: 'five_hour', usedPercent: 20 }] },
          ],
        },
      },
    }),
    true,
  );
  strict.equal(
    hasSameSourceAlternateAccountInSnapshot({
      snapshot: {
        provider: {
          state: 'ok',
          accounts: [
            { id: 'acct-1', isCurrent: true, state: 'ok', windows: [{ id: 'five_hour', usedPercent: 100 }] },
            { id: 'acct-2', isCurrent: false, state: 'ok', windows: [{ id: 'five_hour', usedPercent: 100 }] },
          ],
        },
      },
    }),
    false,
  );

  // Branch 1: same-source alternate account has remaining quota -> light notice, NO pause, NO cross-model prompt/switch.
  let alternateUsed = 25;
  let paused = 0;
  let switched: string[] = [];
  const notices: QuotaGuardNoticeEvent[] = [];
  const prompts: QuotaGuardPromptEvent[] = [];
  const guard = new ComputerUseQuotaGuard({
    intervalMs: 60_000,
    policy: () => ({
      quotaGuardEnabled: true,
      quotaPausePercent: 50,
      sessionBudgetMinutes: 30,
      fallbackQueueEnabled: false,
      fallbackQueue: [],
    }),
    activeModel: () => ({ source: 'subscription', modelId: 'claude-sonnet-4-5', supportsVision: true }),
    queryUsage: async () => ({
      snapshot: {
        provider: {
          state: 'ok',
          windows: [{ id: 'five_hour', usedPercent: 100, resetsAt: '2026-12-27T18:00:00Z' }],
          accounts: [
            { id: 'acct-1', isCurrent: true, state: 'ok', windows: [{ id: 'five_hour', usedPercent: 100 }] },
            { id: 'acct-2', isCurrent: false, state: 'ok', windows: [{ id: 'five_hour', usedPercent: alternateUsed }] },
          ],
        },
      },
      sources: {
        codex: { loggedIn: true, provider: { state: 'ok', windows: [{ id: '5h', usedPercent: 10 }] } },
      },
    }) as unknown as Json,
    hasSameSourceAlternateAccount: (_source, raw) => hasSameSourceAlternateAccountInSnapshot(raw),
    pauseControl: () => { paused++; },
    switchSessionModel: (_sid, ref) => { switched.push(ref); return true; },
    onNotice: n => notices.push(n),
    onPrompt: p => prompts.push(p),
  });

  guard.startSession('s-alt', 't-alt', true);
  await new Promise(resolve => setImmediate(resolve));
  await guard.checkSession('s-alt');
  strict.equal(paused, 0, 'same-source alternate with remaining quota avoids pausing for cross-model confirmation');
  strict.equal(prompts.length, 0);
  strict.equal(switched.length, 0);
  strict.equal(notices.some(n => n.kind === 'same_source_alternate'), true);

  // Branch 2: same-source alternate is also 100% exhausted -> MUST pause and prompt (zero silent cross-model switch).
  alternateUsed = 100;
  await guard.checkSession('s-alt');
  strict.equal(paused, 1, 'exhausted same-source pool pauses control and requests confirmation');
  strict.equal(prompts.length, 1);
  strict.equal(prompts[0]!.exhausted, true);
  strict.equal(switched.length, 0, 'never switches across models silently when fallback queue is disabled');
  guard.close();
});

h.test('private-file create-only policy preserves pre-existing directory and legacy file permissions without altering content', () => {
  if (process.platform === 'win32') return;
  const existingDir = freshRoot('klaus-cu-legacy-');
  chmodSync(existingDir, 0o755);
  const ledger = new ComputerUseActionLedger(existingDir);
  const legacyLine = `${JSON.stringify({ id: 'legacy-1', at: '2026-12-20T00:00:00.000Z', sessionId: 's0', actionKind: 'pointer', toolName: 'click', targetSummary: 'Legacy Button', durationMs: 5, status: 'completed', undoHint: 'manual_only' })}\n`;
  writeFileSync(ledger.filePath, legacyLine, { mode: 0o644 });
  chmodSync(ledger.filePath, 0o644);

  ledger.record({
    sessionId: 's1',
    turnId: 't1',
    actionKind: 'pointer',
    toolName: 'click',
    targetSummary: 'New Button',
    durationMs: 7,
    status: 'completed',
    undoHint: 'manual_only',
  });

  strict.equal(statSync(existingDir).mode & 0o777, 0o755, 'pre-existing directory permission bits remain untouched');
  strict.equal(statSync(ledger.filePath).mode & 0o777, 0o644, 'pre-existing legacy file permission bits remain untouched');
  const lines = readFileSync(ledger.filePath, 'utf8').trim().split('\n');
  strict.equal(lines.length, 2, 'existing legacy line is preserved and new line appended');
  strict.ok(lines[0]!.includes('legacy-1'));
  strict.ok(lines[1]!.includes('New Button'));
});

void h.finish(join(__dirname, 'computer-use-phase3-results.json'), 'computer-use-phase3').then(code => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  process.exitCode = code;
});
