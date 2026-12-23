import { join } from 'node:path';
import {
  normalizeSecretFillKind,
  parseSecretFillOrigin,
  sanitizeSecretFillDisplayUrl,
  type BrowserSecretFillCancelReason,
  type BrowserSecretFillRequest,
} from '../contracts/browser-secret-fill';
import {
  PendingBrowserSecretFills,
  runBrowserSecretFill,
} from '../main/browser/secret-fill';
import { BrowserOperations, browserTools } from '../main/browser/operations';
import { browserOperationRequestsPanel } from '../main/browser/panel-contract';
import type { BrowserManager } from '../main/browser/manager';
import type { BrowserCdp } from '../main/browser/page-operations';
import { registerBrowserHandlers } from '../main/ipc/handlers/browser';
import { ChannelRegistry } from '../main/ipc/registry';
import { RoleTable } from '../main/ipc/contract';
import { IpcRouter, type RouteLogEntry } from '../main/ipc/router';
import { object, type BrowserObject } from '../main/browser/types';
import { assert, assertEqual, assertRejects, Harness } from './harness';

const h = new Harness();

interface FakeInputControl {
  tagName: 'INPUT' | 'TEXTAREA';
  type: string;
  disabled: boolean;
  readOnly: boolean;
  isConnected: boolean;
  isContentEditable: boolean;
  /** Tracks calls made through the native prototype setter (React/Vue compatible). */
  nativeSetterValues: string[];
  /** Tracks the element's live value. */
  value: string;
  focused: boolean;
  events: Array<{ type: string; bubbles: boolean; composed: boolean }>;
  token?: string;
}

function createMockSecretFillCdp(options: {
  initialFrameOrigin: string;
  control: FakeInputControl;
}): {
  cdp: BrowserCdp;
  setFrameOrigin: (origin: string) => void;
  recordedEvaluations: string[];
  recordedCallFnSources: string[];
  callFunctionCount: () => number;
  releasedObjectIds: string[];
} {
  let frameOrigin = options.initialFrameOrigin;
  const recordedEvaluations: string[] = [];
  const recordedCallFnSources: string[] = [];
  const releasedObjectIds: string[] = [];
  let callCount = 0;

  const cdp: BrowserCdp = {
    console: [],
    network: [],
    events: [],
    evicted: { console: 0, network: 0, events: 0 },
    frameTargets: () => [],
    remoteFrameIds: () => [],
    frameParent: () => undefined,
    frameRouteKey: () => 'main',
    rootFrameId: () => 'root-frame',
    onEvent: () => () => {},
    screenshot: async () => ({ data: '' }),
    printToPDF: async () => ({ data: '' }),
    async evaluate(expression: string): Promise<unknown> {
      recordedEvaluations.push(expression);
      if (expression === 'window.location.origin') return frameOrigin;
      if (expression.includes('__klausSecretFillToken') && expression.includes('inferredLabel')) {
        const tokenMatch = expression.match(/value:\s*"([^"]+)"/);
        if (tokenMatch) options.control.token = tokenMatch[1];
        return {
          ok: true,
          inferredLabel: 'One-time code',
          inputType: options.control.type,
          frameOrigin,
        };
      }
      if (expression.includes('Reflect.deleteProperty') && expression.includes('__klausSecretFillToken')) {
        options.control.token = undefined;
        return true;
      }
      if (expression.includes('resolve') || expression.includes('locate')) {
        return { elements: [{ ref: 'el-1', tag: 'input', type: options.control.type, visible: true, enabled: true }], count: 1, total: 1, truncated: false };
      }
      return null;
    },
    async command(method: string, params: BrowserObject = {}): Promise<BrowserObject> {
      if (method === 'Runtime.evaluate') {
        const expr = String(params.expression ?? '');
        recordedEvaluations.push(expr);
        if (!options.control.isConnected || !expr.includes(frameOrigin)) {
          return { result: { type: 'object', subtype: 'null', value: null } };
        }
        return { result: { type: 'object', objectId: 'obj-secret-target-1' } };
      }
      if (method === 'Runtime.callFunctionOn') {
        callCount += 1;
        const fnSource = String(params.functionDeclaration ?? '');
        recordedCallFnSources.push(fnSource);
        const args = Array.isArray(params.arguments) ? params.arguments : [];
        const secretArg = String(object(args[0]).value ?? '');
        const opts = object(object(args[1]).value);
        if (opts.expectedFrameOrigin && opts.expectedFrameOrigin !== frameOrigin) {
          return { result: { value: { ok: false, why: 'origin_changed' } } };
        }
        if (!options.control.isConnected) {
          return { result: { value: { ok: false, why: 'gone' } } };
        }
        if (options.control.disabled || options.control.readOnly) {
          return { result: { value: { ok: false, why: 'readonly' } } };
        }
        // Verify the function body uses prototype descriptor setter + bubbles/composed events.
        assert(fnSource.includes('Object.getOwnPropertyDescriptor(proto, \'value\')'), 'uses native prototype value setter');
        assert(fnSource.includes("new Event('input', { bubbles: true, composed: true })"), 'dispatches bubbling composed input event');
        assert(fnSource.includes("new Event('change', { bubbles: true, composed: true })"), 'dispatches bubbling composed change event');
        options.control.focused = true;
        const nextVal = opts.clear !== false ? secretArg : `${options.control.value}${secretArg}`;
        options.control.nativeSetterValues.push(nextVal);
        options.control.value = nextVal;
        options.control.events.push(
          { type: 'input', bubbles: true, composed: true },
          { type: 'change', bubbles: true, composed: true },
        );
        options.control.token = undefined;
        return { result: { value: { ok: true, kind: options.control.tagName === 'TEXTAREA' ? 'textarea' : 'input' } } };
      }
      if (method === 'Runtime.releaseObject') {
        releasedObjectIds.push(String(params.objectId ?? ''));
        return {};
      }
      if (method === 'Input.dispatchKeyEvent') {
        return {};
      }
      return {};
    },
  };

  return {
    cdp,
    setFrameOrigin(origin: string) { frameOrigin = origin; },
    recordedEvaluations,
    recordedCallFnSources,
    callFunctionCount: () => callCount,
    releasedObjectIds,
  };
}

function makeControl(overrides: Partial<FakeInputControl> = {}): FakeInputControl {
  return {
    tagName: 'INPUT',
    type: 'password',
    disabled: false,
    readOnly: false,
    isConnected: true,
    isContentEditable: false,
    nativeSetterValues: [],
    value: '',
    focused: false,
    events: [],
    ...overrides,
  };
}

function assertNoSecretLeak(haystack: string, secret: string, label: string): void {
  assert(!haystack.includes(secret), `${label} must not contain full secret`);
  // Check distinctive 6-char slices as well so partial leaks are caught too.
  for (let i = 0; i <= secret.length - 6; i += 4) {
    const slice = secret.slice(i, i + 6);
    assert(!haystack.includes(slice), `${label} must not contain secret substring "${slice}"`);
  }
}

h.test('origin parsing rejects opaque and non-HTTP schemes while sanitizing display URLs', () => {
  assertEqual(parseSecretFillOrigin('about:blank'), null, 'about:blank refused');
  assertEqual(parseSecretFillOrigin('file:///etc/passwd'), null, 'file refused');
  assertEqual(parseSecretFillOrigin('javascript:alert(1)'), null, 'javascript refused');
  assertEqual(parseSecretFillOrigin('data:text/html,<input>'), null, 'data refused');
  assertEqual(parseSecretFillOrigin('blob:https://example.com/123'), null, 'blob refused');
  const parsed = parseSecretFillOrigin('https://vault.example.com:8443/login?token=abc#frag');
  assertEqual(parsed?.origin, 'https://vault.example.com:8443', 'concrete origin');
  assertEqual(parsed?.hostname, 'vault.example.com', 'concrete hostname');
  assertEqual(
    sanitizeSecretFillDisplayUrl('https://vault.example.com/login?token=abc#frag'),
    'https://vault.example.com/login',
    'query and fragment stripped from display URL',
  );
  assertEqual(normalizeSecretFillKind('2FA'), 'otp', '2FA normalizes to otp');
  assertEqual(normalizeSecretFillKind('api-key'), 'api_key', 'api-key normalizes to api_key');
  assertEqual(normalizeSecretFillKind('unknown'), 'secret', 'unknown defaults to secret');
});

h.test('secret_fill tool schema excludes plaintext value/text params and requests panel visibility', () => {
  const tool = browserTools().find(entry => entry.name === 'secret_fill');
  assert(tool !== undefined, 'secret_fill is exported in browserTools()');
  const props = object(object(tool.inputSchema).properties);
  assert(!('value' in props), 'secret_fill schema must not expose a value parameter');
  assert(!('text' in props), 'secret_fill schema must not expose a text parameter');
  assert('fieldLabel' in props, 'secret_fill exposes fieldLabel');
  assert('kind' in props, 'secret_fill exposes kind');
  assertEqual(browserOperationRequestsPanel('secret_fill', {}), true, 'secret_fill requests browser panel');
});

h.test('successful secret fill injects via callFunctionOn, fires input/change events, and leaks zero plaintext across return value, IPC logs, console, and JSONL persistence', async () => {
  const SECRET = 'sk-live-T9Q7M2X4P8W6V1Z3';
  const control = makeControl();
  const mock = createMockSecretFillCdp({ initialFrameOrigin: 'https://portal.example.com', control });
  const settledEvents: Array<{ requestId: string; reason: BrowserSecretFillCancelReason }> = [];
  const secretFills = new PendingBrowserSecretFills(10_000, (requestId, reason) => {
    settledEvents.push({ requestId, reason });
  });
  const pushedRequests: BrowserSecretFillRequest[] = [];
  const routeLogs: RouteLogEntry[] = [];

  const registry = new ChannelRegistry();
  const fakeManager = { windowId: 42 } as unknown as BrowserManager;
  registerBrowserHandlers(registry, { manager: fakeManager, secretFills });
  const roles = RoleTable.load();
  const router = new IpcRouter({
    registry,
    roles,
    onRoute: entry => { routeLogs.push(entry); },
  });

  // Capture console and stderr output to verify zero logging leakage.
  const capturedLogs: string[] = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const origStderr = process.stderr.write.bind(process.stderr);
  console.log = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };
  console.warn = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };
  console.error = (...args: unknown[]) => { capturedLogs.push(args.map(String).join(' ')); };
  process.stderr.write = ((chunk: string | Uint8Array) => {
    capturedLogs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;

  try {
    const toolCallArgs = { selector: '#api-key-input', fieldLabel: 'Temporary API key', kind: 'api_key' };
    const resultPromise = runBrowserSecretFill({
      cdp: mock.cdp,
      fields: toolCallArgs,
      sessionId: 'session-zero-leak',
      getPageUrl: () => 'https://portal.example.com/settings/tokens?tab=create',
      getPageTitle: () => 'API Tokens',
      requestSecretFill: (prompt, inject) => {
        const parked = secretFills.request({ ...prompt, windowId: 42, inject });
        pushedRequests.push(parked.request);
        return { result: parked.result, cancel: parked.cancel };
      },
    });

    // Wait one microtask for request to park
    await new Promise(resolve => setTimeout(resolve, 10));
    assertEqual(pushedRequests.length, 1, 'one request pushed to renderer');
    const req = pushedRequests[0]!;
    assertEqual(req.origin, 'https://portal.example.com', 'origin matches');
    assertEqual(req.hostname, 'portal.example.com', 'hostname matches');
    assertEqual(req.pageUrl, 'https://portal.example.com/settings/tokens', 'query stripped');
    assertEqual(req.kind, 'api_key', 'kind preserved');

    // Wrong window is rejected without consuming the request
    const wrongWindowOutcome = await router.route(
      { role: 'main', senderId: 99, senderFrameIsTop: true },
      'browser-use:secret-fill-answer',
      [{ requestId: req.requestId, sessionId: req.sessionId, action: 'submit', value: SECRET }],
    );
    assertEqual(wrongWindowOutcome.ok, true, 'handler envelope returned');
    assertEqual(object(wrongWindowOutcome.ok ? wrongWindowOutcome.value : {}).ok, false, 'wrong window refused');
    assertEqual(secretFills.size(), 1, 'request still parked after wrong-window attempt');

    // Wrong conversation is rejected without consuming the request
    const wrongSessionOutcome = await router.route(
      { role: 'main', senderId: 42, senderFrameIsTop: true },
      'browser-use:secret-fill-answer',
      [{ requestId: req.requestId, sessionId: 'other-session', action: 'submit', value: SECRET }],
    );
    assertEqual(object(wrongSessionOutcome.ok ? wrongSessionOutcome.value : {}).ok, false, 'wrong session refused');
    assertEqual(secretFills.size(), 1, 'request still parked after wrong-session attempt');

    // Valid owning-window answer succeeds
    const incomingPayload: BrowserObject = {
      requestId: req.requestId,
      sessionId: req.sessionId,
      action: 'submit',
      value: SECRET,
    };
    const validOutcome = await router.route(
      { role: 'main', senderId: 42, senderFrameIsTop: true },
      'browser-use:secret-fill-answer',
      [incomingPayload],
    );
    assertEqual(validOutcome.ok, true, 'valid IPC route succeeded');
    const ack = object(validOutcome.ok ? validOutcome.value : {});
    assertEqual(ack.ok, true, 'answer ack ok');
    assertEqual(ack.settled, true, 'answer ack settled');
    assertEqual(ack.status, 'filled', 'answer ack filled');
    assertEqual(incomingPayload.value, undefined, 'incoming IPC payload secret reference cleared immediately');

    // Replay with the same requestId is strictly rejected
    const replayOutcome = await router.route(
      { role: 'main', senderId: 42, senderFrameIsTop: true },
      'browser-use:secret-fill-answer',
      [{ requestId: req.requestId, sessionId: req.sessionId, action: 'submit', value: SECRET }],
    );
    const replayAck = object(replayOutcome.ok ? replayOutcome.value : {});
    assertEqual(replayAck.ok, false, 'replay rejected');
    assertEqual(replayAck.settled, false, 'replay not settled');
    assertEqual(replayAck.status, 'expired', 'replay status expired');
    assertEqual(mock.callFunctionCount(), 1, 'DOM injection executed strictly once');

    // Verify DOM injection & events
    const toolResult = await resultPromise;
    assertEqual(toolResult.filled, true, 'tool result filled=true');
    assertEqual(toolResult.status, 'filled', 'tool result status=filled');
    assertEqual(toolResult.origin, 'https://portal.example.com', 'tool result origin');
    assertEqual(control.value, SECRET, 'page input received plaintext');
    assertEqual(control.nativeSetterValues.length, 1, 'native prototype setter invoked');
    assertEqual(control.events.map(e => `${e.type}:${e.bubbles}:${e.composed}`).join(','), 'input:true:true,change:true:true', 'input & change events dispatched');
    assertEqual(mock.releasedObjectIds.includes('obj-secret-target-1'), true, 'CDP object handle released');

    // Simulate rollout JSONL persistence (tool call + tool output) and audit EVERY surface for zero plaintext leakage.
    const serializedJsonlRecord = JSON.stringify({
      type: 'tool_call',
      name: 'browser_secret_fill',
      arguments: toolCallArgs,
      result: toolResult,
    });
    assertNoSecretLeak(JSON.stringify(toolResult), SECRET, 'model-facing toolResult');
    assertNoSecretLeak(JSON.stringify(ack), SECRET, 'IPC answer ack');
    assertNoSecretLeak(JSON.stringify(routeLogs), SECRET, 'IPC router logs');
    assertNoSecretLeak(JSON.stringify(pushedRequests), SECRET, 'pushed request metadata');
    assertNoSecretLeak(JSON.stringify(settledEvents), SECRET, 'settled cancellation events');
    assertNoSecretLeak(serializedJsonlRecord, SECRET, 'session JSONL record');
    assertNoSecretLeak(capturedLogs.join('\n'), SECRET, 'console/stderr logs');
    assertNoSecretLeak(mock.recordedEvaluations.join('\n'), SECRET, 'CDP Runtime.evaluate scripts');
    assertNoSecretLeak(mock.recordedCallFnSources.join('\n'), SECRET, 'CDP Runtime.callFunctionOn function source');
  } finally {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    process.stderr.write = origStderr;
    secretFills.clear();
  }
});

h.test('cross-origin navigation during wait cancels prompt and refuses injection without leaking plaintext', async () => {
  const SECRET = 'PIN-884422-SECRET';
  const control = makeControl();
  const mock = createMockSecretFillCdp({ initialFrameOrigin: 'https://bank.example.com', control });
  const settledReasons: BrowserSecretFillCancelReason[] = [];
  const secretFills = new PendingBrowserSecretFills(10_000, (_id, reason) => settledReasons.push(reason));
  let pushedRequest: BrowserSecretFillRequest | undefined;
  let triggerOriginNav: (() => void) | undefined;

  const resultPromise = runBrowserSecretFill({
    cdp: mock.cdp,
    fields: { selector: '#pin', fieldLabel: 'Card PIN', kind: 'pin' },
    sessionId: 'sess-phish-1',
    getPageUrl: () => 'https://bank.example.com/transfer',
    getPageTitle: () => 'Confirm transfer',
    watchOriginChange: (_expectedOrigin, onChanged) => {
      triggerOriginNav = onChanged;
      return () => { triggerOriginNav = undefined; };
    },
    requestSecretFill: (prompt, inject) => {
      const parked = secretFills.request({ ...prompt, windowId: 7, inject });
      pushedRequest = parked.request;
      return { result: parked.result, cancel: parked.cancel };
    },
  });

  await new Promise(resolve => setTimeout(resolve, 10));
  assert(pushedRequest !== undefined, 'request parked');
  assert(triggerOriginNav !== undefined, 'origin watcher attached');

  // Simulate cross-origin navigation while user is looking at the dialog.
  triggerOriginNav();
  const result = await resultPromise;
  assertEqual(result.filled, false, 'not filled after cross-origin nav');
  assertEqual(result.status, 'origin_changed', 'status is origin_changed');
  assertEqual(settledReasons.includes('origin_changed'), true, 'renderer notified of origin_changed');

  // Even if renderer submits right after, it is rejected and page stays untouched.
  const lateAck = await secretFills.answer(7, {
    requestId: pushedRequest.requestId,
    sessionId: 'sess-phish-1',
    action: 'submit',
    value: SECRET,
  });
  assertEqual(lateAck.ok, false, 'late submit rejected');
  assertEqual(lateAck.status, 'expired', 'late submit reports expired');
  assertEqual(control.value, '', 'target input untouched');
  assertEqual(mock.callFunctionCount(), 0, 'CDP callFunctionOn never invoked');
});

h.test('cross-origin race right before submission is caught by live origin re-check', async () => {
  const SECRET = 'OTP-314159-RACE';
  const control = makeControl();
  const mock = createMockSecretFillCdp({ initialFrameOrigin: 'https://good.example.com', control });
  let liveUrl = 'https://good.example.com/auth';
  const secretFills = new PendingBrowserSecretFills(10_000);
  let requestId = '';

  const resultPromise = runBrowserSecretFill({
    cdp: mock.cdp,
    fields: { selector: '#otp', fieldLabel: 'OTP', kind: 'otp' },
    sessionId: 'sess-race',
    getPageUrl: () => liveUrl,
    getPageTitle: () => 'Auth',
    requestSecretFill: (prompt, inject) => {
      const parked = secretFills.request({ ...prompt, windowId: 7, inject });
      requestId = parked.request.requestId;
      return { result: parked.result, cancel: parked.cancel };
    },
  });

  await new Promise(resolve => setTimeout(resolve, 10));
  // Page silently switches origin without watcher firing first.
  liveUrl = 'https://evil.example.net/phish';
  const ack = await secretFills.answer(7, {
    requestId,
    sessionId: 'sess-race',
    action: 'submit',
    value: SECRET,
  });
  const result = await resultPromise;
  assertEqual(ack.ok, false, 'ack fails on origin mismatch');
  assertEqual(ack.status, 'origin_changed', 'ack reports origin_changed');
  assertEqual(result.filled, false, 'tool reports filled=false');
  assertEqual(result.status, 'origin_changed', 'tool reports origin_changed');
  assertEqual(control.value, '', 'secret never injected');
  assertEqual(mock.callFunctionCount(), 0, 'CDP injection skipped');
  assertNoSecretLeak(JSON.stringify(result), SECRET, 'origin_changed result');
  assertNoSecretLeak(JSON.stringify(ack), SECRET, 'origin_changed ack');
});

h.test('frame origin mismatch refuses injection even when top-level origin matches', async () => {
  const SECRET = 'KEY-FRAME-MISMATCH-99';
  const control = makeControl();
  const mock = createMockSecretFillCdp({ initialFrameOrigin: 'https://pay.example.com', control });
  const secretFills = new PendingBrowserSecretFills(10_000);
  let requestId = '';

  const resultPromise = runBrowserSecretFill({
    cdp: mock.cdp,
    fields: { selector: '#pin', fieldLabel: 'PIN', kind: 'pin' },
    sessionId: 'sess-frame',
    getPageUrl: () => 'https://checkout.example.com/step2',
    getPageTitle: () => 'Checkout',
    requestSecretFill: (prompt, inject) => {
      const parked = secretFills.request({ ...prompt, windowId: 7, inject });
      requestId = parked.request.requestId;
      return { result: parked.result, cancel: parked.cancel };
    },
  });

  await new Promise(resolve => setTimeout(resolve, 10));
  mock.setFrameOrigin('https://hijacked.example.org');
  const ack = await secretFills.answer(7, {
    requestId,
    sessionId: 'sess-frame',
    action: 'submit',
    value: SECRET,
  });
  const result = await resultPromise;
  assertEqual(ack.ok, false, 'frame mismatch rejected');
  assertEqual(ack.status, 'origin_changed', 'frame mismatch status');
  assertEqual(result.status, 'origin_changed', 'tool status origin_changed');
  assertEqual(control.value, '', 'frame secret never injected');
  assertEqual(mock.callFunctionCount(), 0, 'callFunctionOn never called');
});

h.test('cancel, timeout, AbortSignal, and shutdown clear settle parked requests cleanly', async () => {
  const settled: Array<{ id: string; reason: BrowserSecretFillCancelReason }> = [];
  const fills = new PendingBrowserSecretFills(120, (id, reason) => settled.push({ id, reason }));
  const neverInject = async () => ({ ok: true as const, status: 'filled' as const });

  // 1. User cancel
  const c1 = fills.request({
    sessionId: 's1', windowId: 1, origin: 'https://a.example', hostname: 'a.example',
    pageUrl: 'https://a.example/', pageTitle: 'A', fieldLabel: 'PIN', kind: 'pin', inject: neverInject,
  });
  const cancelAck = await fills.answer(1, { requestId: c1.request.requestId, sessionId: 's1', action: 'cancel' });
  assertEqual(cancelAck.ok, true, 'cancel ack ok');
  assertEqual(cancelAck.status, 'cancelled', 'cancel ack status');
  assertEqual((await c1.result).status, 'cancelled', 'cancel result');

  // 2. Timeout
  const c2 = fills.request({
    sessionId: 's2', windowId: 1, origin: 'https://b.example', hostname: 'b.example',
    pageUrl: 'https://b.example/', pageTitle: 'B', fieldLabel: 'OTP', kind: 'otp', timeoutMs: 60, inject: neverInject,
  });
  assertEqual((await c2.result).status, 'timed_out', 'timeout settles as timed_out');

  // 3. AbortSignal
  const abortController = new AbortController();
  const c3 = fills.request({
    sessionId: 's3', windowId: 1, origin: 'https://c.example', hostname: 'c.example',
    pageUrl: 'https://c.example/', pageTitle: 'C', fieldLabel: 'Key', kind: 'api_key',
    timeoutMs: 10_000, signal: abortController.signal, inject: neverInject,
  });
  abortController.abort();
  assertEqual((await c3.result).status, 'cancelled', 'abort settles as cancelled');

  // 4. Shutdown clear()
  const c4 = fills.request({
    sessionId: 's4', windowId: 1, origin: 'https://d.example', hostname: 'd.example',
    pageUrl: 'https://d.example/', pageTitle: 'D', fieldLabel: 'Secret', kind: 'secret',
    timeoutMs: 10_000, inject: neverInject,
  });
  assertEqual(fills.size(), 1, 'one request open before clear');
  fills.clear();
  assertEqual(fills.size(), 0, 'zero requests after clear');
  assertEqual((await c4.result).status, 'cancelled', 'clear settles as cancelled');
  assertEqual(settled.some(e => e.reason === 'timed_out'), true, 'timeout reason broadcast');
  assertEqual(settled.some(e => e.reason === 'aborted'), true, 'abort reason broadcast');
  assertEqual(settled.some(e => e.reason === 'closed'), true, 'closed reason broadcast');
});

h.test('BrowserOperations refuses secret_fill on external Chrome without falling back', async () => {
  const manager = {
    isEnabled: () => true,
    agentControlSignal: (signal?: AbortSignal) => signal,
    beginOperation: () => Object.assign(() => {}, { signal: new AbortController().signal }),
  } as unknown as BrowserManager;
  const operations = new BrowserOperations(manager);
  const answer = await operations.execute('sess-ext', 'secret_fill', {
    browserId: 'chrome:ext-1',
    selector: '#otp',
    fieldLabel: 'OTP',
  });
  assertEqual(answer.isError, true, 'external Chrome secret_fill returns error');
  assertEqual(object(answer.error).code, 'unavailable', 'unavailable error code');
});

h.test('secret_fill rejects non-HTTP pages before prompting', async () => {
  const control = makeControl();
  const mock = createMockSecretFillCdp({ initialFrameOrigin: 'null', control });
  await assertRejects(
    () => runBrowserSecretFill({
      cdp: mock.cdp,
      fields: { selector: '#pin', fieldLabel: 'PIN' },
      sessionId: 'sess-blank',
      getPageUrl: () => 'about:blank',
      getPageTitle: () => '',
      requestSecretFill: () => { throw new Error('must not prompt on about:blank'); },
    }),
    'about:blank rejected before prompting',
  );
});

void h.finish(join(__dirname, 'browser-secret-fill-result.json'), 'browser-secret-fill').then(code => { process.exitCode = code; });
