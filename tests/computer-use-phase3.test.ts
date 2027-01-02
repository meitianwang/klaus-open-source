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
  SAME_SOURCE_VISION_FAST_CANDIDATES,
  resolveModelVisionCapability,
  resolveSameSourceVisionFastTier,
} from '../main/services/computer-use/fast-track';
import {
  ComputerUseQuotaGuard,
  extractTightestQuota,
  hasSameSourceAlternateAccountInSnapshot,
  type QuotaGuardNoticeEvent,
  type QuotaGuardPromptEvent,
} from '../main/services/computer-use/quota-guard';
import { USER_RULES_WIRE_TAG } from '../main/services/computer-use/app-guides';
import {
  FastCommandPretranscriptionDeduplicator,
  PRETRANSCRIPTION_DEDUP_COOLDOWN_MS,
  PRETRANSCRIPTION_MIN_SILENCE_MS,
  matchPretranscriptionFastCommand,
} from '../main/services/computer-use/fast-commands';
import { NativeComputerUse } from '../main/native/computer-use';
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

h.test('resolveModelVisionCapability covers all 16 sources and honors explicit custom supportsVision', () => {
  strict.equal(MODEL_SOURCES.length, 16);
  strict.equal(resolveModelVisionCapability('gemini', 'gemini-2.5-flash')?.supportsVision, true);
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

h.test('get_app_state skips blocking fastTrack on vision models and invokes it for text-only fallback or explicit screen_targets with timeout degradation', async () => {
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

  let supportsVision = true;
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
    currentModelCapabilities: () => ({ source: 'codex', modelId: 'gpt-6.2-sol', supportsVision }),
    fastTrack,
  });
  connector.attachSession('s-ft');
  const ctx = {
    sessionId: 's-ft',
    turnId: 't-ft-0',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  // Vision-capable model: get_app_state does NOT synchronously block on fastTrack.
  const visionRes = await connector.call('get_app_state', { app: 'Notes' }, ctx);
  strict.equal(completeCalls, 0, 'vision-capable get_app_state must not synchronously block on fastTrack');
  strict.equal(String(visionRes.content[0]?.text ?? '').includes('[fast_track_screening'), false);

  // Explicit opt-in screen_targets=true invokes fastTrack.
  const first = await connector.call('get_app_state', { app: 'Notes', screen_targets: true }, { ...ctx, turnId: 't-ft-1' });
  strict.equal(completeCalls, 1, 'opt-in screen_targets invokes fastTrack completeText');
  const firstText = String(first.content[0]?.text ?? '');
  strict.ok(firstText.includes('[fast_track_screening candidates=1 guidance=Click Primary Action button]'));
  const firstMeta = (first._meta as { klaus?: { computerUse?: { fastTrack?: { used?: boolean; candidateIndices?: string[] } } } })?.klaus?.computerUse?.fastTrack;
  strict.equal(firstMeta?.used, true);
  strict.deepEqual(firstMeta?.candidateIndices, ['1']);

  // Text-only fallback (supportsVision=false) invokes fastTrack and degrades cleanly on timeout.
  supportsVision = false;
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

h.test('A1: image_detail and crop_region preserve exact mapping and zero coordinate drift', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'] });

  const baseBackend = fakeBackend(calls);
  const cropAwareBackend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async (req, signal) => {
      const res = await baseBackend.request(req, signal) as Record<string, unknown>;
      if (req.method === 'state' && req.args.cropFraction) {
        const cf = req.args.cropFraction as { x: number; y: number; width: number; height: number };
        const winBounds = res.bounds as { x: number; y: number; width: number; height: number };
        const shot = res.screenshot as Record<string, unknown>;
        shot.bounds = {
          x: winBounds.x + cf.x * winBounds.width,
          y: winBounds.y + cf.y * winBounds.height,
          width: cf.width * winBounds.width,
          height: cf.height * winBounds.height,
        };
      }
      return res;
    },
  };

  const connector = new ComputerUseConnector({
    policy,
    backend: cropAwareBackend,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-crop');
  const ctx = (turnId: string) => ({
    sessionId: 's-crop',
    turnId,
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  });

  // crop_region without a prior screenshot is rejected.
  await strict.rejects(
    connector.call('get_app_state', { app: 'Notes', crop_region: { x: 0, y: 0, width: 2, height: 2 } }, ctx('t-c0')),
    /crop_region requires a previous screenshot/,
  );

  // Full capture first (fake screenshot is 2x2 covering bounds 0,0,800,600).
  const initial = await connector.call('get_app_state', { app: 'Notes', image_detail: 'fast' }, ctx('t-c1'));
  const stateCall1 = calls.find(c => c.method === 'state');
  strict.equal(stateCall1?.args.imageDetail, 'fast');
  const obs1 = (initial._meta as { klaus?: { computerUse?: { observation?: Record<string, unknown> } } })?.klaus?.computerUse?.observation;
  strict.equal(obs1?.imageDetail, 'fast');
  strict.equal(typeof obs1?.scaleX, 'number');
  strict.equal(typeof obs1?.scaleY, 'number');

  // Crop bottom-right quadrant of 2x2 screenshot: x=1, y=1, width=1, height=1 -> source x=400..800, y=300..600.
  const cropped = await connector.call('get_app_state', {
    app: 'Notes',
    image_detail: 'original',
    crop_region: { x: 1, y: 1, width: 1, height: 1 },
  }, ctx('t-c2'));
  const cu2 = (cropped._meta as { klaus?: { computerUse?: { mapping?: Record<string, unknown>; observation?: Record<string, unknown> } } })?.klaus?.computerUse;
  strict.equal(cu2?.observation?.imageDetail, 'original');
  strict.deepEqual(cu2?.observation?.cropOffset, { x: 400, y: 300 });
  strict.equal(cu2?.mapping?.screenshotScreenX, 400);
  strict.equal(cu2?.mapping?.screenshotScreenY, 300);
  strict.equal(cu2?.mapping?.screenshotScreenWidth, 400);
  strict.equal(cu2?.mapping?.screenshotScreenHeight, 300);

  // Clicking center (1, 1) of the 2x2 cropped screenshot must land on (600, 450) in window space.
  await connector.call('click', { app: 'Notes', x: 1, y: 1 }, ctx('t-c2'));
  const clickCall = calls.find(c => c.method === 'action' && c.args.name === 'click');
  const point = clickCall?.args.point as { x: number; y: number } | undefined;
  strict.ok(point && Math.abs(point.x - 600) < 0.01 && Math.abs(point.y - 450) < 0.01, `expected (600,450), got ${JSON.stringify(point)}`);

  await connector.close();
});

h.test('A2: resolveSameSourceVisionFastTier covers all 13 mapped sources, enforces vision capability, and never silently switches sources', () => {
  const expectedMappedSources = [
    'codex', 'subscription', 'antigravity', 'gemini', 'cursor', 'qoder', 'qwenwork',
    'workbuddy', 'kimi', 'zhipu', 'minimax', 'ark', 'bailian',
  ];
  strict.deepEqual(Object.keys(SAME_SOURCE_VISION_FAST_CANDIDATES).sort(), [...expectedMappedSources].sort());

  const geminiPick = resolveSameSourceVisionFastTier({
    source: 'gemini',
    currentModelId: 'gemini-2.5-pro',
    availableModels: [
      { source: 'antigravity', modelId: 'gemini-2.5-flash', capabilities: { vision: true } },
      { source: 'gemini', modelId: 'gemini-2.5-flash', capabilities: { vision: true } },
    ],
  });
  strict.equal(geminiPick.source, 'gemini');
  strict.equal(geminiPick.modelId, 'gemini-2.5-flash');
  strict.equal(geminiPick.reason, 'same_source_fast_tier');

  // Codex picks gpt-6.1-terra over gpt-6-luna when both support vision.
  const codexPick = resolveSameSourceVisionFastTier({
    source: 'codex',
    currentModelId: 'gpt-6.2-sol',
    availableModels: [
      { source: 'codex', modelId: 'gpt-6.2-sol', capabilities: { vision: true } },
      { source: 'codex', modelId: 'gpt-6-luna', capabilities: { vision: true } },
      { source: 'codex', modelId: 'gpt-6.1-terra', capabilities: { vision: true } },
      { source: 'antigravity', modelId: 'gemini-2.5-flash', capabilities: { vision: true } },
    ],
  });
  strict.equal(codexPick.source, 'codex');
  strict.equal(codexPick.modelId, 'gpt-6.1-terra');
  strict.equal(codexPick.sameSource, true);
  strict.equal(codexPick.reason, 'same_source_fast_tier');

  // Text-only fast candidate is skipped in favor of next vision-capable same-source candidate.
  const skipTextOnly = resolveSameSourceVisionFastTier({
    source: 'bailian',
    currentModelId: 'qwen3.8-max',
    availableModels: [
      { source: 'bailian', modelId: 'qwen3.8-flash', capabilities: { vision: false } },
      { source: 'bailian', modelId: 'qwen3.6-flash', capabilities: { vision: true } },
    ],
  });
  strict.equal(skipTextOnly.source, 'bailian');
  strict.equal(skipTextOnly.modelId, 'qwen3.6-flash');

  // Unmapped source (custom) uses dynamic same-source vision filter and ignores cross-source models.
  const customPick = resolveSameSourceVisionFastTier({
    source: 'custom',
    currentModelId: 'my-heavy-vlm',
    availableModels: [
      { source: 'codex', modelId: 'gpt-6.1-terra', capabilities: { vision: true } },
      { source: 'custom', modelId: 'my-mini-vision', supportsVision: true },
    ],
  });
  strict.equal(customPick.source, 'custom');
  strict.equal(customPick.modelId, 'my-mini-vision');
  strict.equal(customPick.reason, 'dynamic_vision_fast_tier');

  // Cross-source configured override is refused unless explicitly allowed; falls back to current model.
  const noSilentCrossSource = resolveSameSourceVisionFastTier({
    source: 'subscription',
    currentModelId: 'claude-opus-5-5',
    availableModels: [],
    configuredOverride: { source: 'antigravity', modelId: 'gemini-2.5-flash' },
  });
  strict.equal(noSilentCrossSource.source, 'subscription');
  strict.equal(noSilentCrossSource.modelId, 'claude-opus-5-5');
  strict.equal(noSilentCrossSource.sameSource, true);
  strict.equal(noSilentCrossSource.reason, 'current_model_fallback');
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

h.test('Batch B: batch_actions executes multi-step AX form fill in one call with shared batchId, redaction, and single post-observation', async () => {
  const root = freshRoot('klaus-cu-batch-ax-');
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'] });
  const ledger = new ComputerUseActionLedger(root);
  const elements = [
    { index: '1', path: '0/0', depth: 1, role: 'AXTextField', name: 'Username', settable: true, focused: false, actions: [{ raw: 'AXPress', description: 'press' }] },
    { index: '2', path: '0/1', depth: 1, role: 'AXSecureTextField', name: 'Password', settable: true, focused: true, isPassword: true, actions: [{ raw: 'AXPress', description: 'press' }] },
    { index: '3', path: '0/2', depth: 1, role: 'AXButton', name: 'Submit', settable: false, focused: false, actions: [{ raw: 'AXPress', description: 'press' }] },
  ];
  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls, { elements }),
    saveScreenshot: () => join(root, 'shot.jpg'),
    onLedgerEntry: entry => { ledger.record(entry); },
  });
  connector.attachSession('s-batch-ax');
  const ctx = {
    sessionId: 's-batch-ax',
    turnId: 't-batch-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  await connector.call('get_app_state', { app: 'Notes' }, ctx);
  const stateCallsBefore = calls.filter(c => c.method === 'state').length;

  const res = await connector.call('batch_actions', {
    mode: 'ax',
    app: 'Notes',
    observe_after: true,
    steps: [
      { action: 'click', element_index: '1' },
      { action: 'type_text', text: 'alice-user' },
      { action: 'click', element_index: '2' },
      { action: 'type_text', text: 'SuperSecretPass!99' },
      { action: 'click', element_index: '3' },
    ],
  }, ctx);

  const sc = res.structuredContent as {
    batchId: string;
    completedCount: number;
    totalCount: number;
    stopReason: string;
    executed: Array<{ index: number; action: string; status: string; summary?: string; redactedInput?: boolean }>;
  };
  strict.equal(sc.completedCount, 5);
  strict.equal(sc.totalCount, 5);
  strict.equal(sc.stopReason, 'completed', 'submit button as the final step completes cleanly');
  strict.equal(sc.executed.length, 5);
  const actionCalls = calls.filter(c => c.method === 'action');
  strict.equal(actionCalls.length, 5);
  strict.equal(calls.filter(c => c.method === 'state').length, stateCallsBefore + 1, 'exactly one post-batch state observation');

  // Verify zero plaintext leakage in response text, structuredContent, and on-disk ledger.
  const fullText = String(res.content[0]?.text ?? '');
  strict.equal(fullText.includes('SuperSecretPass!99'), false);
  strict.equal(fullText.includes('alice-user'), false);
  const rawLedger = readFileSync(ledger.filePath, 'utf8');
  strict.equal(rawLedger.includes('SuperSecretPass!99'), false);
  strict.equal(rawLedger.includes('alice-user'), false);
  const batchEntries = ledger.list({ sessionId: 's-batch-ax' }).filter(e => e.batchId === sc.batchId);
  strict.equal(batchEntries.length, 5);
  strict.deepEqual(batchEntries.map(e => e.batchStepIndex).sort((a, b) => (a ?? 0) - (b ?? 0)), [0, 1, 2, 3, 4]);
  strict.equal(batchEntries.some(e => e.redactedInput === true), true, 'sensitive field typing marked redactedInput=true');

  await connector.close();
});

h.test('Screen Companion sessions skip default quota auto-pause and local keyword/shortcut popups while honoring explicit confirm_reason and manual quota settings', async () => {
  const root = freshRoot('klaus-cu-companion-confirm-');
  const calls: NativeRequest[] = [];
  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setEnabled({ enabled: true });
  policy.markCompanionSession('s-companion');

  // 1) Quota guard: Screen Companion does not pause or mute microphone at 50% quota, 30 min, or 200k tokens by default.
  let nowMs = 1_000_000;
  let paused = 0;
  let micMuted = false;
  const prompts: QuotaGuardPromptEvent[] = [];
  const guard = new ComputerUseQuotaGuard({
    intervalMs: 60_000,
    now: () => nowMs,
    policy: sid => policy.quotaGuardSnapshot({ companionSession: Boolean(sid && policy.isCompanionSession(sid)) }),
    activeModel: () => ({ source: 'custom', modelId: 'gpt-4o', supportsVision: true }),
    queryUsage: async () => ({ snapshot: { provider: { state: 'ok', quotaAvailable: false } } }) as unknown as Json,
    pauseControl: () => { paused += 1; },
    muteMicrophone: () => { micMuted = true; return true; },
    onPrompt: p => prompts.push(p),
  });
  guard.startSession('s-companion', 't-c1', true);
  guard.noteEstimatedTokens('s-companion', 220_000);
  nowMs += 35 * 60_000;
  await guard.checkSession('s-companion');
  strict.equal(paused, 0, 'Screen Companion does not auto-pause by default even past 30 min and 200k tokens');
  strict.equal(micMuted, false, 'Screen Companion microphone is never muted by default quota guard');
  strict.equal(prompts.length, 0);

  // Manual configuration in Computer Use settings activates quota guard for Screen Companion too.
  await policy.setQuotaGuard({ pausePercent: 50, sessionBudgetMinutes: 30 });
  await guard.checkSession('s-companion');
  strict.equal(paused, 1, 'manual Computer Use quota setting enables protection for Screen Companion');
  strict.equal(prompts.length, 1);
  guard.close();

  // 2) Connector AX/shortcut actions: Screen Companion skips local keyword & shortcut popups unless confirm_reason is explicit.
  let confirmCount = 0;
  const elements = [
    { index: '1', path: '0/0', depth: 1, role: 'AXButton', name: 'Delete Permanently', settable: false, focused: false, bounds: { x: 100, y: 100, width: 80, height: 28 }, actions: [{ raw: 'AXPress', description: 'press' }] },
    { index: '2', path: '0/1', depth: 1, role: 'AXButton', name: '确认支付', settable: false, focused: false, bounds: { x: 200, y: 100, width: 80, height: 28 }, actions: [{ raw: 'AXPress', description: 'press' }] },
  ];
  const connector = new ComputerUseConnector({
    policy,
    backend: fakeBackend(calls, { elements }),
    saveScreenshot: () => join(root, 'shot.jpg'),
    requestInPlaceConfirm: async req => {
      confirmCount += 1;
      return { decision: 'allow', method: 'click', requestId: `req-${req.turnId}` };
    },
  });
  connector.attachSession('s-companion');
  const companionCtx = {
    sessionId: 's-companion',
    turnId: 't-comp-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };
  await connector.call('get_app_state', { app: 'Notes' }, companionCtx);
  await connector.call('click', { app: 'Notes', element_index: '1' }, companionCtx);
  await connector.call('click', { app: 'Notes', element_index: '2' }, companionCtx);
  await connector.call('press_key', { app: 'Notes', key: 'cmd+backspace' }, companionCtx);
  await connector.call('press_key', { app: 'Notes', key: 'cmd+w' }, companionCtx);
  await connector.call('press_key', { app: 'Notes', key: 'cmd+return' }, companionCtx);
  strict.equal(confirmCount, 0, 'Screen Companion skips local AX keyword and shortcut popups');

  await connector.call('click', { app: 'Notes', element_index: '1', confirm_reason: 'Confirm permanent file deletion' }, companionCtx);
  strict.equal(confirmCount, 1, 'Screen Companion still prompts when explicit confirm_reason is supplied');

  await connector.close();
});

h.test('Batch B: batch_actions enforces allowlist, mode isolation, 16-step cap, and early-stops on focus change, risky boundary, and physical yield', async () => {
  const root = freshRoot('klaus-cu-batch-guard-');
  const calls: NativeRequest[] = [];
  let triggerFocusChangeOnStep = -1;
  let triggerYieldOnStep = -1;
  let actionCount = 0;

  const policy = new ComputerUsePolicyService({
    configRoot: root,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
  await policy.setAppPolicy({ always_allowed_apps: ['Notes'] });

  let connectorRef: ComputerUseConnector | undefined;
  const baseBackend = fakeBackend(calls);
  const customBackend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async (req, signal) => {
      if (req.method === 'action' || req.method === 'desktopAction') {
        calls.push(req);
        const idx = actionCount++;
        if (idx === triggerYieldOnStep) {
          connectorRef?.pauseTurn('s-guard', 't-g4', 'mouse');
        }
        if (idx === triggerFocusChangeOnStep) {
          return { ok: true, focusChanged: true };
        }
        return { ok: true };
      }
      return baseBackend.request(req, signal);
    },
  };

  const connector = new ComputerUseConnector({
    policy,
    backend: customBackend,
    desktopAvailable: true,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connectorRef = connector;
  connector.attachSession('s-guard');
  const ctx = (turnId: string) => ({
    sessionId: 's-guard',
    turnId,
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  });

  await connector.call('get_app_state', { app: 'Notes' }, ctx('t-g1'));

  // Standalone tools, mode mismatches and steps beyond the batch limits
  // must reject before any native input. AX now supports coordinate drags.
  await strict.rejects(
    connector.call('batch_actions', { mode: 'ax', app: 'Notes', steps: [{ action: 'open_url', url: 'https://example.org' }] }, ctx('t-g1')),
    /Disallowed batch_actions step/,
  );
  await strict.rejects(
    connector.call('batch_actions', { mode: 'ax', app: 'Notes', steps: [{ action: 'desktop_click', x: 1, y: 1 }] }, ctx('t-g1')),
    /Disallowed batch_actions step/,
  );
  await strict.rejects(
    connector.call('batch_actions', {
      mode: 'ax',
      app: 'Notes',
      steps: Array.from({ length: 17 }, () => ({ action: 'wait', duration_ms: 10 })),
    }, ctx('t-g1')),
    /between 1 and 16/,
  );
  await strict.rejects(
    connector.call('batch_actions', { mode: 'ax', app: 'Notes', steps: [{ action: 'wait', duration_ms: 5001 }] }, ctx('t-g1')),
    /duration_ms/,
  );
  strict.equal(actionCount, 0, 'invalid batches must never execute native input');
  await connector.call('batch_actions', {
    mode: 'ax', app: 'Notes', observe_after: false,
    steps: [{ action: 'drag', from_x: 0, from_y: 0, to_x: 1, to_y: 1 }],
  }, ctx('t-g1'));
  strict.equal(actionCount, 1, 'a valid coordinate drag executes exactly once');
  actionCount = 0;

  // 2. Risky key boundary (Enter followed by type_text) stops immediately after Enter.
  const riskyRes = await connector.call('batch_actions', {
    mode: 'ax',
    app: 'Notes',
    observe_after: false,
    steps: [
      { action: 'click', x: 1, y: 1 },
      { action: 'press_key', key: 'Return' },
      { action: 'type_text', text: 'must-not-run' },
    ],
  }, ctx('t-g1'));
  const riskySc = riskyRes.structuredContent as { completedCount: number; stoppedAtIndex?: number; stopReason: string };
  strict.equal(riskySc.completedCount, 2);
  strict.equal(riskySc.stoppedAtIndex, 1);
  strict.equal(riskySc.stopReason, 'risky_boundary');
  strict.equal(actionCount, 2, 'typing after Return must not execute');

  // 3. Focus change mid-batch stops immediately before remaining steps.
  actionCount = 0;
  triggerFocusChangeOnStep = 0;
  const focusRes = await connector.call('batch_actions', {
    mode: 'ax',
    app: 'Notes',
    observe_after: false,
    steps: [
      { action: 'click', x: 1, y: 1 },
      { action: 'type_text', text: 'blocked-by-focus-change' },
      { action: 'click', x: 1, y: 1 },
    ],
  }, ctx('t-g1'));
  const focusSc = focusRes.structuredContent as { completedCount: number; stoppedAtIndex?: number; stopReason: string };
  strict.equal(focusSc.completedCount, 1);
  strict.equal(focusSc.stoppedAtIndex, 0);
  strict.equal(focusSc.stopReason, 'focus_changed');
  strict.equal(actionCount, 1);
  triggerFocusChangeOnStep = -1;

  // 4. Desktop mode batch with wait step succeeds in 1 call.
  await connector.call('get_desktop_screenshot', {}, ctx('t-g3'));
  actionCount = 0;
  const deskRes = await connector.call('batch_actions', {
    mode: 'desktop',
    observe_after: true,
    steps: [
      { action: 'desktop_click', x: 1, y: 1 },
      { action: 'wait', duration_ms: 10 },
      { action: 'desktop_type_text', text: 'hello-desktop' },
    ],
  }, ctx('t-g3'));
  const deskSc = deskRes.structuredContent as { completedCount: number; totalCount: number; stopReason: string };
  strict.equal(deskSc.completedCount, 3);
  strict.equal(deskSc.totalCount, 3);
  strict.equal(deskSc.stopReason, 'completed');
  strict.equal(actionCount, 2);

  // 5. Physical yield mid-batch (during wait between steps) stops immediately before step 2 and skips post-observation.
  await connector.call('get_app_state', { app: 'Notes' }, ctx('t-g4'));
  actionCount = 0;
  triggerYieldOnStep = -1;
  const yieldTimer = setTimeout(() => { connector.pauseTurn('s-guard', 't-g4', 'mouse'); }, 20);
  const yieldRes = await connector.call('batch_actions', {
    mode: 'ax',
    app: 'Notes',
    observe_after: true,
    steps: [
      { action: 'click', x: 1, y: 1 },
      { action: 'wait', duration_ms: 250 },
      { action: 'type_text', text: 'must-not-run-after-yield' },
    ],
  }, ctx('t-g4'));
  clearTimeout(yieldTimer);
  const yieldSc = yieldRes.structuredContent as { completedCount: number; stoppedAtIndex?: number; stopReason: string; saved?: boolean };
  strict.equal(yieldSc.completedCount, 1);
  strict.equal(yieldSc.stoppedAtIndex, 1);
  strict.equal(yieldSc.stopReason, 'yield_paused');
  strict.equal(yieldSc.saved, undefined, 'post-observation skipped when paused by user takeover');
  strict.equal(actionCount, 1);

  await connector.close();
});

h.test('Batch C1: NativeComputerUse reuses persistent session helper across requests and shuts down cleanly', async () => {
  const root = freshRoot('klaus-cu-c1-');
  const scriptPath = join(root, 'mock-persistent-helper.cjs');
  writeFileSync(scriptPath, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let loopMode = false;
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'capabilities') {
    process.stdout.write(JSON.stringify({
      resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence,
      ok: true, result: { version: 1, supported: true, persistentSession: true, autoUnlock: false, audio: false },
    }));
    process.exit(0);
  }
  if (req.method === 'sessionLoop') {
    loopMode = true;
    process.stdout.write(JSON.stringify({ ok: true, event: 'sessionReady' }) + '\\n');
    return;
  }
  if (loopMode) {
    if (req.method === 'shutdown') {
      process.stdout.write(JSON.stringify({
        resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence,
        ok: true, result: { stopped: true },
      }) + '\\n');
      process.exit(0);
    }
    if (req.method === 'invalidateCapture') {
      process.stdout.write(JSON.stringify({
        resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence,
        ok: true, result: { invalidated: true },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence,
      ok: true, result: { pid: process.pid, method: req.method, seq: req.sequence },
    }) + '\\n');
  }
});
`);

  const native = new NativeComputerUse({
    platform: 'darwin',
    command: { executable: process.execPath, args: [scriptPath] },
  });
  await native.initialize();
  strict.equal(native.availability().available, true);

  const r1 = await native.request({ resourceId: 'r1', operationId: 'op1', generation: 1, sequence: 1, method: 'resolve', args: { input: 'Notes' } }, new AbortController().signal) as { pid: number; seq: number };
  const r2 = await native.request({ resourceId: 'r1', operationId: 'op2', generation: 1, sequence: 2, method: 'listApps', args: {} }, new AbortController().signal) as { pid: number; seq: number };
  strict.equal(r1.pid, r2.pid, 'sequential calls reuse the same persistent helper process');
  strict.equal(r1.seq, 1);
  strict.equal(r2.seq, 2);

  native.invalidateCapture();
  const closed = await native.close(3000);
  strict.equal(closed.complete, true, 'persistent session shuts down cleanly on close()');
});

h.test('Batch C2: pretranscription fast commands enforce >=300ms VAD silence, narrow exact allowlist, and 800ms/utteranceId deduplication', () => {
  const active = { controlActive: true, guidesVisible: false };
  const inactive = { controlActive: false, guidesVisible: false };

  // Below 300ms VAD silence or inactive session never triggers.
  strict.equal(matchPretranscriptionFastCommand('停', { ...active, silenceMs: PRETRANSCRIPTION_MIN_SILENCE_MS - 1 }), null);
  strict.equal(matchPretranscriptionFastCommand('停', { ...inactive, silenceMs: 500 }), null);

  // Exact narrow allowlist matches at >= 300ms silence.
  strict.equal(matchPretranscriptionFastCommand('停', { ...active, silenceMs: 300 })?.kind, 'stop');
  strict.equal(matchPretranscriptionFastCommand('停止。', { ...active, silenceMs: 320 })?.kind, 'stop');
  strict.equal(matchPretranscriptionFastCommand('STOP!', { ...active, silenceMs: 350 })?.kind, 'stop');
  strict.equal(matchPretranscriptionFastCommand('暂停', { ...active, silenceMs: 300 })?.kind, 'pause');
  strict.equal(matchPretranscriptionFastCommand('pause', { ...active, silenceMs: 300 })?.kind, 'pause');
  strict.equal(matchPretranscriptionFastCommand('清除标注', { ...active, silenceMs: 300 })?.kind, 'clear_guides');
  strict.equal(matchPretranscriptionFastCommand('清空标注', { ...active, silenceMs: 300 })?.kind, 'clear_guides');
  strict.equal(matchPretranscriptionFastCommand('clear guides', { ...active, silenceMs: 300 })?.kind, 'clear_guides');
  strict.equal(matchPretranscriptionFastCommand('向上滚', { ...active, silenceMs: 300 })?.kind, 'scroll_up');
  strict.equal(matchPretranscriptionFastCommand('scroll up', { ...active, silenceMs: 300 })?.kind, 'scroll_up');
  strict.equal(matchPretranscriptionFastCommand('向下滚', { ...active, silenceMs: 300 })?.kind, 'scroll_down');
  strict.equal(matchPretranscriptionFastCommand('scroll down', { ...active, silenceMs: 300 })?.kind, 'scroll_down');

  // Substrings, longer phrases, questions, and negations never false-trigger.
  strict.equal(matchPretranscriptionFastCommand('停一下帮我看看', { ...active, silenceMs: 500 }), null);
  strict.equal(matchPretranscriptionFastCommand('不要停', { ...active, silenceMs: 500 }), null);
  strict.equal(matchPretranscriptionFastCommand('pause the video', { ...active, silenceMs: 500 }), null);
  strict.equal(matchPretranscriptionFastCommand('暂停吗？', { ...active, silenceMs: 500 }), null);

  // Deduplicator suppresses duplicate final transcript by utteranceId and 800ms cooldown.
  const dedup = new FastCommandPretranscriptionDeduplicator(PRETRANSCRIPTION_DEDUP_COOLDOWN_MS);
  dedup.record({ utteranceId: 'utt-1', sessionId: 's1', action: 'pause', nowMs: 1000 });
  strict.equal(dedup.isDuplicate({ utteranceId: 'utt-1', sessionId: 's1', action: 'pause', nowMs: 1200 }), true);
  strict.equal(dedup.isDuplicate({ sessionId: 's1', action: 'pause', nowMs: 1600 }), true, 'same session+action within 800ms cooldown is deduplicated');
  strict.equal(dedup.isDuplicate({ sessionId: 's1', action: 'pause', nowMs: 1900 }), false, 'after 800ms cooldown a fresh utterance is allowed');
  strict.equal(dedup.isDuplicate({ utteranceId: 'utt-1', sessionId: 's1', action: 'pause', nowMs: 1900 }), true, 'exact utteranceId remains deduplicated even after 800ms');
});

h.test('Batch C2: VoiceService partial transcription invokes onPartialTranscript in parallel when VAD silence >= 300ms', async () => {
  const { VoiceService } = await import('../main/services/voice/service');
  const root = freshRoot('klaus-cu-c2-voice-');
  const fired: Array<{ text: string; utteranceId: string; sessionId?: string; silenceMs: number }> = [];
  const service = new VoiceService({
    configRoot: root,
    micPermission: async () => ({ granted: true }),
    deliver: async () => {},
    listModels: async () => [],
    readModelCredential: async () => null,
    completeText: async () => '',
    transcribeAudio: async () => '暂停',
    transcriptionAvailable: async () => true,
    onPartialTranscript: async event => {
      fired.push(event);
      return { handled: true, action: 'pause', feedback: '已暂停控制' };
    },
  });
  service.attachOwner(1);
  kvSet('voice.input.source', 'antigravity', root);

  // Below 300ms silence -> does NOT trigger onPartialTranscript.
  const quiet = await service.transcribe(1, {
    source: 'antigravity',
    partial: true,
    silenceMs: 120,
    durationMs: 400,
    data: [1, 2, 3, 4],
    mime: 'audio/wav',
    chatSessionId: 's-voice-1',
    utteranceId: 'utt-quiet',
  });
  strict.equal(quiet.ok, true);
  strict.equal(fired.length, 0);

  // >= 300ms silence -> invokes onPartialTranscript in parallel and returns fastCommand metadata.
  const paused = await service.transcribe(1, {
    source: 'antigravity',
    partial: true,
    silenceMs: 320,
    durationMs: 400,
    data: [1, 2, 3, 4],
    mime: 'audio/wav',
    chatSessionId: 's-voice-1',
    utteranceId: 'utt-pause',
  });
  strict.equal(paused.ok, true);
  strict.equal(fired.length, 1);
  strict.equal(fired[0]!.text, '暂停');
  strict.equal(fired[0]!.utteranceId, 'utt-pause');
  strict.equal(fired[0]!.sessionId, 's-voice-1');
  strict.equal(fired[0]!.silenceMs, 320);
  strict.deepEqual(paused.fastCommand, { handled: true, action: 'pause', feedback: '已暂停控制' });

  await service.shutdown(2000);
});

void h.finish(join(__dirname, 'computer-use-phase3-results.json'), 'computer-use-phase3').then(code => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
  process.exitCode = code;
});
