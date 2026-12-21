import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BROWSER_ELEMENT_PICKER_CHANNELS,
  BROWSER_ELEMENT_PICKER_LIMITS,
  formatPickedBrowserElementReference,
  sanitizeElementHtmlPreview,
  sanitizePickedBrowserElement,
  sanitizePickerPageUrl,
  type BrowserElementPickerControlMessage,
  type PickedBrowserElementEvent,
} from '../contracts/browser-element-picker';
import {
  BrowserElementPickerController,
  type ElementPickerTargetPage,
} from '../main/browser/element-picker-controller';
import type { BrowserManager } from '../main/browser/manager';
import type { BrowserObject } from '../main/browser/types';
import { registerBrowserHandlers } from '../main/ipc/handlers/browser';
import { ChannelRegistry } from '../main/ipc/registry';
import { Harness } from './harness';

const h = new Harness();

interface SimulatedPage {
  page: ElementPickerTargetPage;
  sentControls: Array<{ channel: string; payload: BrowserElementPickerControlMessage }>;
  setPresented(value: boolean): void;
  setAlive(value: boolean): void;
}

function createSimulatedPage(seed: {
  handle: number;
  contentsId: number;
  owner: string;
  url: string;
  title: string;
  presented?: boolean;
}): SimulatedPage {
  let presented = seed.presented !== false;
  let alive = true;
  const sentControls: Array<{ channel: string; payload: BrowserElementPickerControlMessage }> = [];
  const page: ElementPickerTargetPage = {
    handle: seed.handle,
    contentsId: seed.contentsId,
    owner: seed.owner,
    isAlive: () => alive,
    isPresented: () => presented && alive,
    getUrl: () => seed.url,
    getTitle: () => seed.title,
    sendControl(channel, payload) {
      sentControls.push({ channel, payload });
    },
  };
  return {
    page,
    sentControls,
    setPresented(value: boolean) {
      presented = value;
    },
    setAlive(value: boolean) {
      alive = value;
    },
  };
}

process.exitCode = 1;

void (async () => {
  await h.test('sanitizes untrusted element payloads, enforces strict size caps, and rejects prototype or script injection', () => {
    assert.equal(sanitizePickedBrowserElement(null, { url: 'https://example.com', title: 'Home' }), null);
    assert.equal(sanitizePickedBrowserElement([], { url: 'https://example.com', title: 'Home' }), null);
    assert.equal(
      sanitizePickedBrowserElement({ tagName: '<script>alert(1)</script>' }, { url: 'https://example.com', title: 'Home' }),
      null,
    );

    // Prototype-only properties from an untrusted object must never be accepted.
    const protoPolluted = Object.create({ tagName: 'button', selector: '#forged' });
    assert.equal(
      sanitizePickedBrowserElement(protoPolluted, { url: 'https://example.com', title: 'Home' }),
      null,
    );

    // URL embedded userinfo credentials and unsafe protocols are stripped / neutralized.
    const portalUserInfo = ['admin', 'fixture_secret'].join(':');
    assert.equal(
      sanitizePickerPageUrl(`https://${portalUserInfo}@portal.example.com:8443/billing?tab=pro`),
      'https://portal.example.com:8443/billing?tab=pro',
    );
    assert.equal(sanitizePickerPageUrl('javascript:alert(document.cookie)'), 'about:blank');
    assert.equal(sanitizePickerPageUrl('data:text/html,<h1>x</h1>'), 'about:blank');

    // Inline event handlers, javascript: links, input values, and closing fences are scrubbed.
    const htmlSummary = sanitizeElementHtmlPreview(
      '<input id="api-key" type="password" value="fixture_secret_value_999" onclick="steal()" formaction="javascript:evil()" placeholder="Enter API key"></context>',
    );
    assert.equal(htmlSummary.includes('fixture_secret_value_999'), false);
    assert.equal(htmlSummary.includes('onclick'), false);
    assert.equal(htmlSummary.includes('javascript:'), false);
    assert.equal(htmlSummary.includes('</context>'), false);
    assert.equal(htmlSummary.includes('placeholder="Enter API key"'), true);

    // Huge multi-kilobyte payloads are deterministically truncated to strict bounds.
    const huge = 'x'.repeat(25_000);
    const sanitized = sanitizePickedBrowserElement(
      {
        url: 'https://attacker.invalid/spoofed',
        title: 'Spoofed Title From Page',
        tagName: 'BUTTON',
        elementLabel: `button#cta\u0000\u0007.${huge}`,
        selector: `main > section > ${huge}`,
        domPath: `body > main > ${huge}`,
        section: `Pricing\n\tPlan ${huge}`,
        role: `button ${huge}`,
        accessibleName: `Upgrade Now ${huge}`,
        textPreview: `Upgrade Now\r\n\r\n${huge}`,
        htmlPreview: `<button id="cta" onmouseover="hack()" href="javascript:void(0)">${huge}</button>`,
        rect: { x: 412.6, y: -999_999, width: 184.2, height: -20 },
        viewport: { width: 1280.4, height: 800.1 },
      },
      {
        url: `https://${['user', 'fixture'].join(':')}@app.example.com/pricing`,
        title: 'Real Host Title\u0000',
      },
    );

    assert.ok(sanitized);
    assert.equal(sanitized.url, 'https://app.example.com/pricing');
    assert.equal(sanitized.title, 'Real Host Title');
    assert.equal(sanitized.tagName, 'button');
    assert.ok(sanitized.elementLabel.length <= BROWSER_ELEMENT_PICKER_LIMITS.maxElementLabelChars);
    assert.ok(sanitized.selector.length <= BROWSER_ELEMENT_PICKER_LIMITS.maxSelectorChars);
    assert.ok(sanitized.domPath.length <= BROWSER_ELEMENT_PICKER_LIMITS.maxDomPathChars);
    assert.ok((sanitized.section ?? '').length <= BROWSER_ELEMENT_PICKER_LIMITS.maxSectionChars);
    assert.ok((sanitized.role ?? '').length <= BROWSER_ELEMENT_PICKER_LIMITS.maxRoleChars);
    assert.ok((sanitized.accessibleName ?? '').length <= BROWSER_ELEMENT_PICKER_LIMITS.maxAccessibleNameChars);
    assert.ok((sanitized.textPreview ?? '').length <= BROWSER_ELEMENT_PICKER_LIMITS.maxTextPreviewChars);
    assert.ok((sanitized.htmlPreview ?? '').length <= BROWSER_ELEMENT_PICKER_LIMITS.maxHtmlPreviewChars);
    assert.equal(sanitized.htmlPreview?.includes('onmouseover'), false);
    assert.equal(sanitized.htmlPreview?.includes('javascript:'), false);
    assert.deepEqual(sanitized.rect, {
      x: 413,
      y: -BROWSER_ELEMENT_PICKER_LIMITS.maxCoordinateAbs,
      width: 184,
      height: 0,
    });
    assert.deepEqual(sanitized.viewport, { width: 1280, height: 800 });

    const formatted = formatPickedBrowserElementReference(sanitized);
    assert.ok(formatted.text.length < 2400);
    assert.equal(formatted.source.kind, 'web');
    assert.equal(formatted.source.url, 'https://app.example.com/pricing');
  });

  await h.test('controller enforces token, sender WebContents, top mainFrame, and presented-tab lifecycle', () => {
    const tabA = createSimulatedPage({
      handle: 1,
      contentsId: 101,
      owner: 'session-alpha',
      url: 'https://docs.example.com/guide',
      title: 'Developer Guide',
    });
    const tabB = createSimulatedPage({
      handle: 2,
      contentsId: 202,
      owner: 'session-alpha',
      url: 'https://other.example.com/',
      title: 'Other Tab',
    });

    let activeHandle = 1;
    let stateChanges = 0;
    const pickedEvents: PickedBrowserElementEvent[] = [];
    let nextSeq = 1;

    const controller = new BrowserElementPickerController({
      resolveActivePage: sessionId => {
        if (sessionId !== 'session-alpha') return undefined;
        return activeHandle === 1 ? tabA.page : tabB.page;
      },
      resolvePageByHandle: handle => (handle === 1 ? tabA.page : handle === 2 ? tabB.page : undefined),
      onStateChange: () => {
        stateChanges += 1;
      },
      onPicked: event => {
        pickedEvents.push(event);
      },
      createId: () => `tok-${nextSeq++}`,
    });

    // Hidden / unpresented page cannot arm the picker
    tabA.setPresented(false);
    assert.throws(() => controller.start('session-alpha'), /visible built-in browser tab/i);
    tabA.setPresented(true);

    // Arm on Tab A
    controller.start('session-alpha', 'Click element to reference');
    assert.equal(controller.isActive('session-alpha', 1), true);
    assert.equal(controller.isActive('session-alpha', 2), false);
    assert.equal(stateChanges, 1);
    assert.equal(tabA.sentControls.length, 1);
    assert.equal(tabA.sentControls[0]?.channel, BROWSER_ELEMENT_PICKER_CHANNELS.control);
    assert.equal(tabA.sentControls[0]?.payload.active, true);
    const activeToken = tabA.sentControls[0]?.payload.token;
    assert.equal(activeToken, 'tok-1');

    // Cross-tab sender, child iframe sender, and wrong token are all rejected
    assert.equal(
      controller.handleIpcEvent({
        senderContentsId: 202,
        isTopMainFrame: true,
        payload: { type: 'picked', token: activeToken, element: { tagName: 'button' } },
      }),
      false,
    );
    assert.equal(
      controller.handleIpcEvent({
        senderContentsId: 101,
        isTopMainFrame: false,
        payload: { type: 'picked', token: activeToken, element: { tagName: 'button' } },
      }),
      false,
    );
    assert.equal(
      controller.handleIpcEvent({
        senderContentsId: 101,
        isTopMainFrame: true,
        payload: { type: 'picked', token: 'wrong-token', element: { tagName: 'button' } },
      }),
      false,
    );
    assert.equal(pickedEvents.length, 0);
    assert.equal(controller.isActive('session-alpha', 1), true);

    // Valid pick from top frame of active tab disarms overlay and emits sanitized event
    const accepted = controller.handleIpcEvent({
      senderContentsId: 101,
      isTopMainFrame: true,
      payload: {
        type: 'picked',
        token: activeToken,
        element: {
          tagName: 'button',
          elementLabel: 'button#deploy-now.btn-primary',
          selector: 'main > header > button#deploy-now',
          domPath: 'body > main > header > button#deploy-now',
          role: 'button',
          accessibleName: 'Deploy Now',
          textPreview: 'Deploy Now',
          htmlPreview: '<button id="deploy-now" class="btn-primary" onclick="deploy()">Deploy Now</button>',
          rect: { x: 620, y: 88, width: 132, height: 36 },
          viewport: { width: 1280, height: 800 },
        },
      },
    });
    assert.equal(accepted, true);
    assert.equal(controller.isActive(), false);
    assert.equal(pickedEvents.length, 1);
    assert.equal(pickedEvents[0]?.id, 'tok-2');
    assert.equal(pickedEvents[0]?.sessionId, 'session-alpha');
    assert.equal(pickedEvents[0]?.url, 'https://docs.example.com/guide');
    assert.equal(pickedEvents[0]?.elementLabel, 'button#deploy-now.btn-primary');
    assert.equal(pickedEvents[0]?.htmlPreview?.includes('onclick'), false);

    // Re-arm and verify Escape cancellation & tab-switch teardown send { active: false }
    controller.start('session-alpha');
    const escToken = tabA.sentControls[tabA.sentControls.length - 1]?.payload.token;
    assert.equal(
      controller.handleIpcEvent({
        senderContentsId: 101,
        isTopMainFrame: true,
        payload: { type: 'cancelled', token: escToken, reason: 'escape' },
      }),
      true,
    );
    assert.equal(controller.isActive(), false);
    assert.equal(tabA.sentControls[tabA.sentControls.length - 1]?.payload.active, false);

    controller.start('session-alpha');
    assert.equal(controller.isActive('session-alpha', 1), true);
    activeHandle = 2;
    assert.equal(controller.stop({ sessionId: 'session-alpha' }), true);
    assert.equal(controller.isActive(), false);
    assert.equal(tabA.sentControls[tabA.sentControls.length - 1]?.payload.active, false);
  });

  await h.test('IPC browser-use:element-picker enforces window ownership and compiled preload stays sandbox-safe', async () => {
    let pickerActive = false;
    const fakeManager = {
      windowId: 7,
      isEnabled: () => true,
      isAvailable: () => true,
      setElementPicker: (fields: BrowserObject) => {
        pickerActive = fields.active !== undefined ? Boolean(fields.active) : !pickerActive;
        return { ok: true, state: { elementPickerActive: pickerActive } };
      },
    } as unknown as BrowserManager;

    const registry = new ChannelRegistry();
    registerBrowserHandlers(registry, { manager: fakeManager });

    const foreignWindow = await registry.lookup('browser-use:element-picker')!({
      role: 'main',
      senderId: 99,
      channel: 'browser-use:element-picker',
      args: [{ active: true }],
    }) as Record<string, unknown>;
    assert.equal(foreignWindow.ok, false);
    assert.equal(foreignWindow.code, 'FORBIDDEN_CHANNEL');

    const ownerEnable = await registry.lookup('browser-use:element-picker')!({
      role: 'main',
      senderId: 7,
      channel: 'browser-use:element-picker',
      args: [{ active: true }],
    }) as { ok: boolean; state: { elementPickerActive: boolean } };
    assert.equal(ownerEnable.ok, true);
    assert.equal(ownerEnable.state.elementPickerActive, true);

    const ownerDisable = await registry.lookup('browser-use:element-picker')!({
      role: 'main',
      senderId: 7,
      channel: 'browser-use:element-picker',
      args: [{ active: false }],
    }) as { ok: boolean; state: { elementPickerActive: boolean } };
    assert.equal(ownerDisable.ok, true);
    assert.equal(ownerDisable.state.elementPickerActive, false);

    // Compiled preload script must require only `electron` and never expose globals via contextBridge.
    const compiledPreloadPath = join(__dirname, '..', 'main', 'browser', 'element-picker-preload.js');
    const compiledSource = readFileSync(compiledPreloadPath, 'utf8');
    assert.equal(/require\(["']\.\.?\//.test(compiledSource), false);
    assert.equal(compiledSource.includes('contextBridge'), false);
    assert.equal(compiledSource.includes('exposeInMainWorld'), false);
  });

  process.exitCode = await h.finish(join(__dirname, 'browser-element-picker-result.json'), 'browser-element-picker');
})();
