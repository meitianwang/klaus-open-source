import strict from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Harness } from './harness';
import { kvSet } from '../main/services/settings';
import { NativeComputerUse } from '../main/native/computer-use';
import type { ComputerUseLedgerInput } from '../main/services/computer-use/action-ledger';
import {
  ComputerUseConnector,
  type ScreenGuideConnectorBridge,
} from '../main/services/computer-use/connector';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import {
  ComputerUseFastTrack,
  type FastTrackCompleteMultimodalRequest,
} from '../main/services/computer-use/fast-track';
import {
  evaluatePrivacyProtection,
  isPrivateBrowsingWindowTitle,
  PRIVACY_PASSWORD_MANAGER_BUNDLE_IDS,
  PRIVACY_TERMINAL_BUNDLE_IDS,
} from '../main/services/computer-use/privacy-guard';
import {
  isSymbolicHotkeyChord,
  segmentTextForPeriodGuard,
} from '../main/services/computer-use/keys';
import type { ScreenGuideAnchor } from '../main/services/computer-use/screen-guide';
import type { ComputerUseBackend, NativeRequest } from '../main/services/computer-use/types';

const h = new Harness();
const roots: string[] = [];

function freshRoot(prefix = 'klaus-cu-desktop-safety-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const VALID_2X2_JPEG_BASE64 = Buffer.from([
  0xff, 0xd8,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x02, 0x00, 0x02, 0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00,
  0xff, 0xd9,
]).toString('base64');

function makeAppPayload(overrides: Record<string, unknown> = {}) {
  return {
    app: {
      input: 'Notes',
      name: 'Notes',
      bundleId: 'com.apple.Notes',
      path: '/System/Applications/Notes.app',
      pid: 4242,
      windowTitle: 'Shopping List',
    },
    windowId: 42420,
    bounds: { x: 100, y: 120, width: 800, height: 600 },
    elements: [],
    screenshot: {
      data: VALID_2X2_JPEG_BASE64,
      mimeType: 'image/jpeg',
      width: 2,
      height: 2,
    },
    ...overrides,
  };
}

function makeDesktopPayload(overrides: Record<string, unknown> = {}) {
  return {
    app: {
      input: 'Notes',
      name: 'Notes',
      bundleId: 'com.apple.Notes',
      path: '/System/Applications/Notes.app',
      pid: 4242,
      windowTitle: 'Shopping List',
    },
    virtualBounds: { x: 0, y: 0, width: 1512, height: 982 },
    displays: [{ bounds: { x: 0, y: 0, width: 1512, height: 982 }, width: 1512, height: 982 }],
    sourceWidth: 1512,
    sourceHeight: 982,
    screenshot: {
      data: VALID_2X2_JPEG_BASE64,
      mimeType: 'image/jpeg',
      width: 2,
      height: 2,
    },
    ...overrides,
  };
}

function makeBackend(
  handler: (request: NativeRequest) => unknown,
  calls: NativeRequest[],
): ComputerUseBackend {
  return {
    availability: () => ({ available: true }),
    async request(request: NativeRequest): Promise<unknown> {
      calls.push(request);
      return handler(request);
    },
    async close(): Promise<{ complete: boolean }> {
      return { complete: true };
    },
  };
}

function makePolicy(configRoot: string): ComputerUsePolicyService {
  return new ComputerUsePolicyService({
    configRoot,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
}

function makeScreenGuideSpy(): { bridge: ScreenGuideConnectorBridge; anchors: ScreenGuideAnchor[] } {
  const anchors: ScreenGuideAnchor[] = [];
  const bridge: ScreenGuideConnectorBridge = {
    show(_sessionId, _args, anchor) {
      anchors.push(anchor);
      return { ids: ['g-1'], count: 1, expiresAtMs: Date.now() + 12_000, clipped: false, text: 'Shown 1 guide annotation.' };
    },
    clear() {
      return { clearedCount: 1, remainingCount: 0, text: 'Cleared 1 guide annotation.' };
    },
    clearSession() {},
  };
  return { bridge, anchors };
}

h.test('P0-1: macOS desktop surface supports full-desktop capture, click duration, desktop batch_actions, and logical screen guide anchors', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const backend = makeBackend(request => {
    if (request.method === 'desktopState') return makeDesktopPayload();
    if (request.method === 'desktopAction') return { applied: true };
    throw new Error(`Unexpected method ${request.method}`);
  }, calls);
  const policy = makePolicy(root);
  const guideSpy = makeScreenGuideSpy();
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    screenGuide: guideSpy.bridge,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-desktop-mac');

  const ctx = {
    sessionId: 's-desktop-mac',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };
  const shot = await connector.call('get_desktop_screenshot', {}, ctx);
  strict.ok(shot.content.length > 0);
  strict.ok(calls.some(c => c.method === 'desktopState'));

  await connector.call('show_screen_guide', {
    source: 'desktop',
    annotations: [{ shape: 'box', label: 'Target', x: 1, y: 1, width: 1, height: 1 }],
  }, ctx);
  strict.equal(guideSpy.anchors.length, 1);
  strict.equal(guideSpy.anchors[0]?.kind, 'desktop');
  strict.equal(guideSpy.anchors[0]?.coordinateSpace, 'logical');

  await connector.call('desktop_click', {
    x: 1,
    y: 1,
    mouse_button: 'left',
    duration: 1.25,
  }, ctx);
  const clickCall = calls.find(c => c.method === 'desktopAction' && c.args.name === 'click');
  strict.ok(clickCall);
  strict.equal(clickCall.args.duration, 1.25);

  await connector.call('batch_actions', {
    mode: 'desktop',
    steps: [
      { action: 'desktop_click', x: 1, y: 1, duration: 0.5 },
      { action: 'desktop_type_text', text: 'hello  world' },
    ],
  }, ctx);
  const typeCall = calls.find(c => c.method === 'desktopAction' && c.args.name === 'type_text');
  strict.ok(typeCall);
  strict.equal(typeCall.args.preventDoubleSpacePeriod, true);
  await connector.close();
});

h.test('P0-1 negative: unsupported platform refuses desktop tools without sending native input', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const backend = makeBackend(() => ({ applied: true }), calls);
  const policy = makePolicy(root);
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: false,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-desktop-linux');
  const ctx = {
    sessionId: 's-desktop-linux',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };

  await strict.rejects(
    () => connector.call('get_desktop_screenshot', {}, ctx),
    /macOS and Windows/i,
  );
  await strict.rejects(
    () => connector.call('desktop_click', { x: 10, y: 10 }, ctx),
    /macOS and Windows/i,
  );
  strict.equal(calls.length, 0);
  await connector.close();
});

h.test('P0-2: privacy guard blocks 10 password managers, 8 terminals, iPhone Mirroring, and multi-language private windows while allowing ordinary apps', async () => {
  strict.equal(PRIVACY_PASSWORD_MANAGER_BUNDLE_IDS.length, 10);
  strict.equal(PRIVACY_TERMINAL_BUNDLE_IDS.length, 8);

  // All 10 password managers, iPhone Mirroring, all 8 terminals, and DuckDuckGo.
  for (const bundleId of [
    ...PRIVACY_PASSWORD_MANAGER_BUNDLE_IDS,
    'com.apple.ScreenContinuity',
    ...PRIVACY_TERMINAL_BUNDLE_IDS,
    'com.duckduckgo.macos.browser',
  ]) {
    const verdict = evaluatePrivacyProtection({ bundleId, name: bundleId, path: `/Applications/${bundleId}.app` });
    strict.ok(verdict, `Expected bundle blocked: ${bundleId}`);
  }

  // Windows terminal and password manager executable names.
  for (const exePath of [
    'C:\\Program Files\\WindowsApps\\WindowsTerminal.exe',
    'C:\\Windows\\System32\\cmd.exe',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Users\\user\\AppData\\Local\\1Password\\1Password.exe',
    'C:\\Program Files\\KeePassXC\\KeePassXC.exe',
  ]) {
    const verdict = evaluatePrivacyProtection({ path: exePath, name: 'App' });
    strict.ok(verdict, `Expected exe blocked: ${exePath}`);
  }

  // Multi-language private browsing window titles.
  for (const title of [
    'Google Chrome - Incognito',
    'Microsoft Edge [InPrivate]',
    'Mozilla Firefox (Private Browsing)',
    'Safari - 无痕浏览',
    'Chrome - 無痕模式',
    'Safari — プライベートブラウズ',
    'Chrome - 시크릿 모드',
    'Firefox - Navigation privée',
    'Firefox - Privates Surfen',
    'Chrome — Режим инкогнито',
  ]) {
    strict.equal(
      isPrivateBrowsingWindowTitle(title, { bundleId: 'com.google.Chrome' }),
      true,
      `Expected private title blocked: ${title}`,
    );
  }

  // Ordinary non-private apps and browser tabs are allowed.
  strict.equal(
    evaluatePrivacyProtection({
      bundleId: 'com.apple.Notes',
      name: 'Notes',
      path: '/System/Applications/Notes.app',
      windowTitle: 'Meeting Notes',
    }),
    null,
  );
  strict.equal(
    evaluatePrivacyProtection({
      bundleId: 'com.google.Chrome',
      name: 'Google Chrome',
      path: '/Applications/Google Chrome.app',
      windowTitle: 'GitHub - Pull Requests',
    }),
    null,
  );

  // Policy refuses saving protected apps into always_allowed_apps, while blocked_apps stays allowed.
  const root = freshRoot();
  const policy = makePolicy(root);
  strict.throws(
    () => policy.setAppPolicy({ always_allowed_apps: ['com.1password.1password'], blocked_apps: [] }),
    /privacy|protected/i,
  );
  strict.throws(
    () => policy.addAllowedApp({ app: 'com.apple.Terminal' }),
    /blocked|terminal|privacy|protected/i,
  );
  const updated = await policy.setAppPolicy({ always_allowed_apps: [], blocked_apps: ['Terminal'] });
  strict.deepEqual(updated.settings.deniedApps, ['Terminal']);
});

h.test('P0-2: Secure Input blocks keyboard actions and redaction counts surface in desktop observations', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  let desktopRedacted = 2;
  let desktopSecureInput = true;
  const backend = makeBackend(request => {
    if (request.method === 'desktopState') {
      return makeDesktopPayload({
        secureInputActive: desktopSecureInput,
        secureInputPid: 999,
        redactedWindowCount: desktopRedacted,
      });
    }
    if (request.method === 'desktopAction') return { applied: true };
    throw new Error(`Unexpected method ${request.method}`);
  }, calls);
  const policy = makePolicy(root);
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-secure-input');
  const ctx = {
    sessionId: 's-secure-input',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };

  const shot = await connector.call('get_desktop_screenshot', {}, ctx);
  const shotText = JSON.stringify(shot.content);
  strict.match(shotText, /2 protected window/i);
  strict.match(shotText, /Secure Input/i);

  // Keyboard actions are blocked before sending OS input when secureInputActive is true.
  await strict.rejects(
    () => connector.call('desktop_type_text', { text: 'secret-token' }, ctx),
    /Secure Input/i,
  );
  await strict.rejects(
    () => connector.call('desktop_press_key', { key: 'a' }, ctx),
    /Secure Input/i,
  );
  await strict.rejects(
    () => connector.call('desktop_paste', { text: 'secret' }, ctx),
    /Secure Input/i,
  );
  strict.equal(calls.filter(c => c.method === 'desktopAction').length, 0);

  // When Secure Input clears on fresh capture, typing works normally.
  desktopSecureInput = false;
  desktopRedacted = 0;
  await connector.call('get_desktop_screenshot', { force_screenshot: true }, ctx);
  await connector.call('desktop_type_text', { text: 'hello' }, ctx);
  strict.equal(calls.filter(c => c.method === 'desktopAction' && c.args.name === 'type_text').length, 1);
  await connector.close();
});

h.test('P0-6: multimodal fast-track enforces same-source redline, supports visual target screening, and degrades cleanly on timeout', async () => {
  const root = freshRoot();
  const calls: FastTrackCompleteMultimodalRequest[] = [];
  const cancellations: string[] = [];

  // 1. Cross-source feature_models.computer_use_fast is explicitly blocked without making any RPC.
  kvSet('feature_models.computer_use_fast', 'codex:gpt-5.4-mini', root);
  const redlineTrack = new ComputerUseFastTrack({
    configRoot: root,
    completeText: async () => ({ source: 'claude', modelId: 'claude-haiku-4-5', text: '{"candidateIndices":[]}' }),
    async completeMultimodal(req) {
      calls.push(req);
      return { source: req.source, modelId: req.modelId, text: '{"targets":[{"x":10,"y":20,"label":"OK"}]}' };
    },
  });
  const blockedCrossSource = await redlineTrack.screenVisualTargets({
    instruction: 'Find OK button',
    images: [{ mimeType: 'image/jpeg', base64: VALID_2X2_JPEG_BASE64, detail: 'low' }],
    activeSource: 'claude',
    activeModelId: 'claude-sonnet-4-5',
  });
  strict.equal(blockedCrossSource.usedFastTrack, false);
  strict.equal(blockedCrossSource.reason, 'cross_source_blocked');
  strict.equal(calls.length, 0, 'Cross-source override must be blocked without issuing any RPC');

  // 2. Without availableModels or same-source override, skip redundant RPC to the heavy active model.
  const sameRoot = freshRoot();
  const sameCalls: FastTrackCompleteMultimodalRequest[] = [];
  const sameSourceTrack = new ComputerUseFastTrack({
    configRoot: sameRoot,
    completeText: async () => ({ source: 'claude', modelId: 'claude-haiku-4-5', text: '{"candidateIndices":[]}' }),
    async completeMultimodal(req) {
      sameCalls.push(req);
      return {
        source: req.source,
        modelId: req.modelId,
        text: JSON.stringify({
          targets: [
            { label: 'Submit Button', x: 750, y: 500, confidence: 0.94 },
          ],
          guidanceText: 'Form dialog with Submit button',
        }),
      };
    },
  });
  strict.equal(sameSourceTrack.hasMultimodalTrack(), true);
  const noFastTier = await sameSourceTrack.screenVisualTargets({
    instruction: 'Find Submit button',
    images: [{ mimeType: 'image/jpeg', base64: VALID_2X2_JPEG_BASE64, detail: 'low' }],
    activeSource: 'claude',
    activeModelId: 'claude-sonnet-4-5',
    appName: 'Notes',
  });
  strict.equal(noFastTier.usedFastTrack, false);
  strict.equal(noFastTier.reason, 'unconfigured');
  strict.equal(sameCalls.length, 0, 'Must not redundantly invoke the active heavy model when no fast tier exists');

  // 2b. Same-source catalog fast-tier succeeds and returns parsed targets.
  const availableSubscriptionModels = [
    { source: 'subscription', modelId: 'claude-sonnet-4-5', supportsVision: true },
    { source: 'subscription', modelId: 'claude-haiku-4-5', supportsVision: true },
  ];
  const okResult = await sameSourceTrack.screenVisualTargets({
    instruction: 'Find Submit button',
    images: [{ mimeType: 'image/jpeg', base64: VALID_2X2_JPEG_BASE64, detail: 'low' }],
    activeSource: 'subscription',
    activeModelId: 'claude-sonnet-4-5',
    availableModels: availableSubscriptionModels,
    appName: 'Notes',
  });
  strict.equal(okResult.usedFastTrack, true);
  strict.equal(okResult.reason, 'ok');
  strict.equal(okResult.routingReason, 'same_source_fast_tier');
  strict.equal(okResult.targets?.length, 1);
  strict.equal(okResult.targets?.[0]?.label, 'Submit Button');
  strict.equal(okResult.guidanceText, 'Form dialog with Submit button');
  strict.equal(sameCalls.length, 1);
  strict.equal(sameCalls[0]?.images.length, 1);
  strict.equal(sameCalls[0]?.source, 'subscription');
  strict.equal(sameCalls[0]?.modelId, 'claude-haiku-4-5');

  // 3. Timeout triggers cancellation and graceful fallback.
  const slowTrack = new ComputerUseFastTrack({
    configRoot: sameRoot,
    completeText: async () => ({ source: 'subscription', modelId: 'claude-haiku-4-5', text: '{"candidateIndices":[]}' }),
    async completeMultimodal(req) {
      await new Promise(resolve => setTimeout(resolve, 450));
      return { source: req.source, modelId: req.modelId, text: '{"targets":[]}' };
    },
    async cancelMultimodalCompletion(operationId) {
      cancellations.push(operationId);
    },
  });
  const timedOut = await slowTrack.screenVisualTargets({
    instruction: 'Find button',
    images: [{ mimeType: 'image/jpeg', base64: VALID_2X2_JPEG_BASE64, detail: 'low' }],
    activeSource: 'subscription',
    activeModelId: 'claude-sonnet-4-5',
    availableModels: availableSubscriptionModels,
    timeoutMs: 250,
  });
  strict.equal(timedOut.usedFastTrack, false);
  strict.equal(timedOut.reason, 'timeout');
  strict.equal(cancellations.length, 1);

  // 4. Connector passes availableModelsForSource into visual screening on both desktop and app screenshots.
  const connRoot = freshRoot();
  const nativeCalls: NativeRequest[] = [];
  const backend = makeBackend(request => {
    if (request.method === 'desktopState') return makeDesktopPayload();
    if (request.method === 'resolve') {
      return { input: 'Notes', name: 'Notes', bundleId: 'com.apple.Notes', path: '/System/Applications/Notes.app', pid: 4242 };
    }
    if (request.method === 'activate') return request.args.app;
    if (request.method === 'state') {
      const appPayload = makeAppPayload();
      return { ...appPayload, elements: [] };
    }
    throw new Error(`Unexpected method ${request.method}`);
  }, nativeCalls);
  const policy = makePolicy(connRoot);
  const queriedSources: string[] = [];
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    fastTrack: sameSourceTrack,
    currentModelCapabilities: () => ({ source: 'subscription', modelId: 'claude-sonnet-4-5', supportsVision: true }),
    availableModelsForSource: source => {
      queriedSources.push(source);
      return availableSubscriptionModels;
    },
    saveScreenshot: () => join(connRoot, 'shot.jpg'),
  });
  connector.attachSession('s-fast-track');
  const ctx = {
    sessionId: 's-fast-track',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };

  await connector.call('get_desktop_screenshot', {}, ctx);
  strict.equal(sameCalls.length, 1, 'Ordinary screenshot must not invoke multimodal fast-track');

  const screened = await connector.call('get_desktop_screenshot', {
    force_screenshot: true,
    screen_targets: true,
  }, ctx);
  strict.equal(sameCalls.length, 2);
  strict.equal(sameCalls[1]?.modelId, 'claude-haiku-4-5');
  strict.match(JSON.stringify(screened.content), /Submit Button/);

  const appScreened = await connector.call('get_app_state', {
    app: 'Notes',
    force_screenshot: true,
    screen_targets: true,
  }, ctx);
  strict.equal(sameCalls.length, 3);
  strict.equal(sameCalls[2]?.modelId, 'claude-haiku-4-5');
  strict.match(JSON.stringify(appScreened.content), /Submit Button/);
  strict.deepEqual(queriedSources, ['subscription', 'subscription']);
  await connector.close();
});

h.test('P1-6: click duration validates bounds on desktop tools and Secure Desktop blocks desktop observation', async () => {
  const root = freshRoot();
  const calls: NativeRequest[] = [];
  let secureDesktop = false;
  const backend = makeBackend(request => {
    if (request.method === 'desktopState') {
      return makeDesktopPayload({ secureDesktopActive: secureDesktop });
    }
    if (request.method === 'desktopAction') return { applied: true };
    if (request.method === 'resolve') {
      return { input: 'Notes', name: 'Notes', bundleId: 'com.apple.Notes', path: '/System/Applications/Notes.app', pid: 4242 };
    }
    if (request.method === 'activate') return request.args.app;
    if (request.method === 'state') return makeAppPayload();
    if (request.method === 'action') return { applied: true };
    throw new Error(`Unexpected method ${request.method}`);
  }, calls);
  const policy = makePolicy(root);
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'physical',
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-win-parity');
  const ctx = {
    sessionId: 's-win-parity',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };

  await connector.call('get_desktop_screenshot', {}, ctx);

  // Invalid durations rejected before native call.
  await strict.rejects(
    () => connector.call('desktop_click', { x: 1, y: 1, duration: -1 }, ctx),
  );
  await strict.rejects(
    () => connector.call('desktop_click', { x: 1, y: 1, duration: 31 }, ctx),
  );
  strict.equal(calls.filter(c => c.method === 'desktopAction').length, 0);

  // Valid duration forwarded.
  await connector.call('desktop_click', { x: 1, y: 1, duration: 2.5 }, ctx);
  const clickAction = calls.find(c => c.method === 'desktopAction' && c.args.name === 'click');
  strict.ok(clickAction);
  strict.equal(clickAction.args.duration, 2.5);

  // Secure Desktop blocks observation cleanly.
  secureDesktop = true;
  await strict.rejects(
    () => connector.call('get_desktop_screenshot', { force_screenshot: true }, ctx),
    /Secure Desktop/i,
  );
  await connector.close();
});

h.test('P1-7: symbolic hotkeys are gated by default, blocked during active drag, and text input forwards pacing and period guard', async () => {
  for (const chord of ['super+space', 'cmd+space', 'ctrl+super+q', 'super+tab', 'super+shift+4', 'ctrl+up', 'alt+super+esc']) {
    strict.equal(isSymbolicHotkeyChord(chord).symbolic, true, `Expected symbolic chord: ${chord}`);
  }
  for (const chord of ['super+c', 'super+v', 'super+a', 'super+z', 'ctrl+c', 'return', 'escape', 'shift+a']) {
    strict.equal(isSymbolicHotkeyChord(chord).symbolic, false, `Expected ordinary chord: ${chord}`);
  }

  // Double-space period guard segmentation preserves text intact and never splits consecutive spaces or surrogate pairs.
  const sample = 'Hello  world   😀  end';
  const segments = segmentTextForPeriodGuard(sample);
  strict.equal(segments.join(''), sample);
  strict.ok(segments.length >= 2);

  const root = freshRoot();
  const calls: NativeRequest[] = [];
  const backend = makeBackend(request => {
    if (request.method === 'desktopState') return makeDesktopPayload();
    if (request.method === 'desktopAction') return { applied: true };
    throw new Error(`Unexpected method ${request.method}`);
  }, calls);
  const policy = makePolicy(root);
  strict.equal(policy.symbolicHotkeysEnabled(), false);
  strict.equal(policy.textEventDelayMs(), 0.25);

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    saveScreenshot: () => join(root, 'shot.jpg'),
  });
  connector.attachSession('s-symbolic');
  const ctx = {
    sessionId: 's-symbolic',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };
  await connector.call('get_desktop_screenshot', {}, ctx);

  // Blocked by default.
  await strict.rejects(
    () => connector.call('desktop_press_key', { key: 'super+space' }, ctx),
    /symbolic hotkey/i,
  );
  strict.equal(calls.filter(c => c.method === 'desktopAction').length, 0);

  // Ordinary shortcut passes even when symbolic hotkeys are disabled.
  await connector.call('desktop_press_key', { key: 'super+c' }, ctx);

  // Enable symbolic hotkeys via policy -> allowed when idle.
  await policy.setSymbolicHotkeysEnabled({ enabled: true });
  strict.equal(policy.symbolicHotkeysEnabled(), true);
  await connector.call('desktop_press_key', { key: 'super+space' }, ctx);
  const hkCall = calls.find(c => c.method === 'desktopAction' && c.args.name === 'press_key' && c.args.key === 'super+space');
  strict.ok(hkCall);
  strict.equal(hkCall.args.allowSymbolicHotkeys, true);

  // While a desktop drag is held (desktop_drag_handle start), symbolic hotkeys must still be refused.
  await connector.call('desktop_drag_handle', { op: 'start', x: 1, y: 1 }, ctx);
  await strict.rejects(
    () => connector.call('desktop_press_key', { key: 'super+space' }, ctx),
    /mouse button is held|drag/i,
  );
  await connector.call('desktop_drag_handle', { op: 'end' }, ctx);

  // Text event delay configuration & forwarding.
  strict.throws(() => policy.setTextEventDelayMs({ textEventDelayMs: -1 }));
  strict.throws(() => policy.setTextEventDelayMs({ textEventDelayMs: 100 }));
  await policy.setTextEventDelayMs({ textEventDelayMs: 1.5 });
  strict.equal(policy.textEventDelayMs(), 1.5);
  await connector.call('desktop_type_text', { text: 'a  b' }, ctx);
  const typeCall = calls.find(c => c.method === 'desktopAction' && c.args.name === 'type_text');
  strict.ok(typeCall);
  strict.equal(typeCall.args.textEventDelayMs, 1.5);
  strict.equal(typeCall.args.preventDoubleSpacePeriod, true);
  await connector.close();
});

h.test('Batch 1 fixup regressions: logical coordinate label, list_apps privacy filter, batch Secure Input ledger flag, long space runs, and persistent desktopAction', async () => {
  // 1. Coordinate-space label matches macOS logical points vs Windows physical pixels.
  const logicalRoot = freshRoot();
  const logicalConnector = new ComputerUseConnector({
    policy: makePolicy(logicalRoot),
    backend: makeBackend(request => {
      if (request.method === 'desktopState') return makeDesktopPayload();
      if (request.method === 'listApps') {
        return {
          apps: [
            { name: 'Notes', path: '/System/Applications/Notes.app', bundleId: 'com.apple.Notes', running: true },
            { name: '1Password', path: '/Applications/1Password.app', bundleId: 'com.1password.1password', running: true },
            { name: 'Terminal', path: '/System/Applications/Utilities/Terminal.app', bundleId: 'com.apple.Terminal', running: true },
            { name: 'Ghostty', path: '/Applications/Ghostty.app', bundleId: 'com.mitchellh.ghostty', running: true },
            { name: 'Finder', path: '/System/Library/CoreServices/Finder.app', bundleId: 'com.apple.finder', running: true },
          ],
        };
      }
      throw new Error(`Unexpected method ${request.method}`);
    }, []),
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => join(logicalRoot, 'shot.jpg'),
  });
  logicalConnector.attachSession('s-fixup-logical');
  const logicalCtx = {
    sessionId: 's-fixup-logical',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };
  const logicalShot = await logicalConnector.call('get_desktop_screenshot', {}, logicalCtx);
  const logicalText = JSON.stringify(logicalShot.content);
  strict.match(logicalText, /1512x982 logical points/);
  strict.doesNotMatch(logicalText, /physical pixels/);

  // 2. list_apps hides privacy-protected password managers and terminals while keeping normal apps.
  const appsResult = await logicalConnector.call('list_apps', {}, logicalCtx);
  const appsText = JSON.stringify(appsResult.content);
  strict.match(appsText, /Notes/);
  strict.match(appsText, /Finder/);
  strict.doesNotMatch(appsText, /1Password/);
  strict.doesNotMatch(appsText, /Terminal/);
  strict.doesNotMatch(appsText, /Ghostty/);
  await logicalConnector.close();

  // Physical coordinate space retains "physical pixels" label.
  const physicalRoot = freshRoot();
  const physicalConnector = new ComputerUseConnector({
    policy: makePolicy(physicalRoot),
    backend: makeBackend(request => {
      if (request.method === 'desktopState') return makeDesktopPayload();
      throw new Error(`Unexpected method ${request.method}`);
    }, []),
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'physical',
    saveScreenshot: () => join(physicalRoot, 'shot.jpg'),
  });
  physicalConnector.attachSession('s-fixup-physical');
  const physicalShot = await physicalConnector.call('get_desktop_screenshot', {}, {
    sessionId: 's-fixup-physical',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  });
  strict.match(JSON.stringify(physicalShot.content), /1512x982 physical pixels/);
  await physicalConnector.close();

  // 3. batch_actions(mode="desktop") sets ledger sensitiveElement=true when Secure Input blocks keyboard input.
  const batchRoot = freshRoot();
  const ledgerEntries: ComputerUseLedgerInput[] = [];
  const batchConnector = new ComputerUseConnector({
    policy: makePolicy(batchRoot),
    backend: makeBackend(request => {
      if (request.method === 'desktopState') return makeDesktopPayload({ secureInputActive: true });
      if (request.method === 'desktopAction') return { applied: true };
      throw new Error(`Unexpected method ${request.method}`);
    }, []),
    desktopAvailable: true,
    onLedgerEntry: entry => { ledgerEntries.push(entry); },
    saveScreenshot: () => join(batchRoot, 'shot.jpg'),
  });
  batchConnector.attachSession('s-fixup-batch-secure');
  const batchCtx = {
    sessionId: 's-fixup-batch-secure',
    turnId: 't-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' as const }),
  };
  await batchConnector.call('get_desktop_screenshot', {}, batchCtx);
  await strict.rejects(
    () => batchConnector.call('batch_actions', {
      mode: 'desktop',
      steps: [{ action: 'desktop_press_key', key: 'return' }],
    }, batchCtx),
    /Secure Input/i,
  );
  const failedBatchStep = ledgerEntries.find(e => e.toolName === 'batch_actions');
  strict.ok(failedBatchStep, 'Expected a ledger entry for the Secure-Input-blocked batch_actions call');
  strict.equal(failedBatchStep.redactedInput, true);
  await batchConnector.close();

  // 4. segmentTextForPeriodGuard never degenerates >20 consecutive spaces to length-1 chunks and never splits surrogate pairs.
  const spaces25 = ' '.repeat(25);
  const spaceSegments = segmentTextForPeriodGuard(spaces25, 20);
  strict.deepEqual(spaceSegments, [' '.repeat(20), ' '.repeat(5)]);

  const mixedSpaces = `abc${' '.repeat(25)}def`;
  const mixedSegments = segmentTextForPeriodGuard(mixedSpaces, 20);
  strict.equal(mixedSegments.join(''), mixedSpaces);
  strict.equal(mixedSegments[0], 'abc');
  strict.equal(mixedSegments[1], ' '.repeat(20));
  strict.equal(mixedSegments[2], `${' '.repeat(5)}def`);
  strict.ok(mixedSegments.every(seg => seg.length > 1 || seg !== ' '), 'Must never emit degenerated single-space chunks');

  const emojiBoundary = `${'a'.repeat(19)}🚀b`;
  const emojiSegments = segmentTextForPeriodGuard(emojiBoundary, 20);
  strict.equal(emojiSegments.join(''), emojiBoundary);
  strict.equal(emojiSegments[0], 'a'.repeat(19));
  strict.equal(emojiSegments[1], '🚀b');

  // 5. Persistent NativeComputerUse propagates computerUseActionStarted on desktopAction errors and allows held duration.
  const helperDir = freshRoot('klaus-cu-fake-helper-');
  const fakeHelperPath = join(helperDir, 'fake-helper.cjs');
  writeFileSync(fakeHelperPath, [
    'const readline = require("node:readline");',
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'let loopMode = false;',
    'rl.on("line", line => {',
    '  if (!line.trim()) return;',
    '  const req = JSON.parse(line);',
    '  if (req.method === "capabilities") {',
    '    process.stdout.end(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: true, result: { version: 1, supported: true, persistentSession: true, desktop: true, autoUnlock: false, audio: false } }) + "\\n");',
    '    return;',
    '  }',
    '  if (req.method === "sessionLoop") {',
    '    loopMode = true;',
    '    process.stdout.write(JSON.stringify({ ok: true, event: "sessionReady" }) + "\\n");',
    '    return;',
    '  }',
    '  if (loopMode) {',
    '    if (req.method === "shutdown") {',
    '      process.stdout.write(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: true, result: { stopped: true } }) + "\\n");',
    '      process.exit(0);',
    '    }',
    '    if (req.method === "desktopAction" && req.args && req.args.failStarted) {',
    '      process.stdout.write(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: false, actionStarted: true, error: "simulated mid-action failure" }) + "\\n");',
    '      return;',
    '    }',
    '    process.stdout.write(JSON.stringify({ resourceId: req.resourceId, operationId: req.operationId, generation: req.generation, sequence: req.sequence, ok: true, result: { applied: true, duration: req.args.duration } }) + "\\n");',
    '  }',
    '});',
  ].join('\n'));
  const nativeClient = new NativeComputerUse({
    platform: 'darwin',
    command: { executable: process.execPath, args: [fakeHelperPath] },
  });
  await nativeClient.initialize();
  const okDesktop = await nativeClient.request({
    method: 'desktopAction',
    resourceId: 'r1',
    operationId: 'op1',
    generation: 1,
    sequence: 1,
    args: { name: 'click', x: 10, y: 10, duration: 25, click_count: 2 },
  }, new AbortController().signal);
  strict.equal((okDesktop as Record<string, unknown>).applied, true);
  await strict.rejects(
    () => nativeClient.request({
      method: 'desktopAction',
      resourceId: 'r1',
      operationId: 'op2',
      generation: 1,
      sequence: 2,
      args: { name: 'click', x: 10, y: 10, failStarted: true },
    }, new AbortController().signal),
    (err: unknown) => err instanceof Error && (err as { computerUseActionStarted?: boolean }).computerUseActionStarted === true,
  );
  const closed = await nativeClient.close(3000);
  strict.equal(closed.complete, true);

  // 6. Native helper source contracts stay aligned across macOS and Windows.
  const desktopRoot = resolve(__dirname, '../..');
  const winHelper = readFileSync(join(desktopRoot, 'native/computer-use/windows-helper.cpp'), 'utf8');
  for (const terminalExe of ['L"ghostty"', 'L"rio"', 'L"waveterm"']) {
    strict.ok(winHelper.includes(terminalExe), `Windows helper missing privacy terminal ${terminalExe}`);
  }
  const macHelper = readFileSync(join(desktopRoot, 'native/computer-use/klaus-computer-use-helper.m'), 'utf8');
  strict.ok(macHelper.includes('GuardDesktopIdentity(args, frontBefore)'));
  strict.ok(macHelper.includes('GuardNoMouseHeld()'));
  strict.ok(macHelper.includes('IsPrivateBrowsingTitleForBundle(fgTitle, frontBefore.bundleIdentifier)'));
  // Redaction now consumes ordered window-server rows, not SCWindow layers.
  // A floating password prompt must still be protected while a desktop background is ignored.
  if (process.platform === 'darwin') {
    const native = new NativeComputerUse({
      command: { executable: join(desktopRoot, 'resources/computer-use', `darwin-${process.arch}`, 'klaus-computer-use-helper') },
      autoUnlockEnabled: () => false,
    });
    try {
      await native.initialize();
      const redacted = await native.request({
        resourceId: 'desktop-privacy', operationId: 'layers', generation: 1, sequence: 1,
        method: 'evaluatePrivacyRedaction',
        args: { windows: [-1, 0, 10].map((layer, index) => ({
          ownerPid: 90001 + index, bundleId: 'com.apple.passwords', layer,
          bounds: { x: index * 180, y: 40, width: 120, height: 100 },
        })) },
      }, AbortSignal.timeout(3000)) as { protectedWindowCount: number; rects: { x: number }[] };
      strict.equal(redacted.protectedWindowCount, 2);
      strict.deepEqual(redacted.rects.map(rect => rect.x).sort((a, b) => a - b), [180, 360]);
    } finally {
      strict.equal((await native.close()).complete, true);
    }
  }
  strict.ok(macHelper.includes('CGEventSourceFlagsState(kCGEventSourceStateHIDSystemState)'));
  strict.ok(macHelper.includes('CGEventSourceKeyState(kCGEventSourceStateHIDSystemState, kc)'));
  strict.ok(macHelper.includes('BOOL unlocked = isRelease ? NO : GuardInteraction(args);'));
});

void h.finish(join(__dirname, 'computer-use-desktop-safety-results.json'), 'computer-use-desktop-safety').then(code => {
  for (const dir of roots) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.exitCode = code;
});
