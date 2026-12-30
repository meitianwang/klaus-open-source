import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  BrowserTabAudioController,
  type BrowserTabAudioTarget,
} from '../main/browser/tab-audio';
import type { BrowserManager, BrowserPage } from '../main/browser/manager';
import { BrowserOperations } from '../main/browser/operations';
import { BrowserError, type BrowserObject } from '../main/browser/types';
import { registerBrowserHandlers } from '../main/ipc/handlers/browser';
import { ChannelRegistry } from '../main/ipc/registry';
import { Harness } from './harness';

import { ParkedPages } from '../main/browser/parked-pages';

const h = new Harness();

h.test('parked pages suspend in LRU order and exclude protected and visible tabs', () => {
  let now = 0;
  const transitions: string[] = [];
  const pool = new ParkedPages<string>(page => page === 'login', async (page, frozen) => {
    transitions.push(page + (frozen ? ':sleep' : ':wake'));
  }, () => now);
  for (const page of ['login', 'a', 'b', 'c', 'd', 'e']) pool.park(page);
  pool.activate('a');
  pool.park('a');
  pool.sweep();
  assert.deepEqual(transitions, ['b:sleep']);
  pool.activate('b');
  pool.activate('a');
  pool.remove('d');
  now += 300_000;
  pool.sweep();
  assert.deepEqual(transitions, ['b:sleep', 'b:wake', 'c:sleep', 'e:sleep']);
  pool.dispose();
});

interface SimulatedAudioPage {
  target: BrowserTabAudioTarget;
  setAudible(value: boolean): void;
  setAlive(value: boolean): void;
  muteCalls: boolean[];
}

function createSimulatedAudioPage(handle: number, initialMuted = false): SimulatedAudioPage {
  let muted = initialMuted;
  let audible = false;
  let alive = true;
  const muteCalls: boolean[] = [];
  const target: BrowserTabAudioTarget = {
    handle,
    isAlive: () => alive,
    isAudioMuted: () => alive && muted,
    setAudioMuted(next: boolean) {
      if (!alive) return;
      muteCalls.push(next);
      muted = next;
    },
    isCurrentlyAudible: () => alive && audible,
  };
  return {
    target,
    muteCalls,
    setAudible(value: boolean) {
      audible = value;
    },
    setAlive(value: boolean) {
      alive = value;
    },
  };
}

process.exitCode = 1;

void (async () => {
  await h.test('single-tab mute and unmute control isolates tabs and publishes state changes', () => {
    const pages = new Map<number, SimulatedAudioPage>([
      [1, createSimulatedAudioPage(1, false)],
      [2, createSimulatedAudioPage(2, false)],
    ]);
    let publishCount = 0;
    const controller = new BrowserTabAudioController({
      resolvePage: handle => pages.get(handle)?.target,
      onStateChange: () => { publishCount++; },
    });

    assert.deepEqual(controller.getState(1), { muted: false, audible: false });
    assert.deepEqual(controller.getState(2), { muted: false, audible: false });

    assert.equal(controller.setMuted(1, true, 'user'), true);
    assert.equal(publishCount, 1);
    assert.deepEqual(controller.getState(1), { muted: true, audible: false });
    assert.deepEqual(controller.getState(2), { muted: false, audible: false });

    // Redundant mute does not emit a duplicate state push.
    assert.equal(controller.setMuted(1, true, 'user'), false);
    assert.equal(publishCount, 1);

    // Unmuting tab 1 restores audio and records explicit user unmute intent.
    assert.equal(controller.setMuted(1, false, 'user'), true);
    assert.equal(publishCount, 2);
    assert.deepEqual(controller.getState(1), { muted: false, audible: false });
    assert.equal(controller.hasUserUnmuted(1), true);
    assert.equal(controller.hasUserUnmuted(2), false);
  });

  await h.test('audio-state-changed and media playback transitions synchronize audible state without false positives', () => {
    const tab = createSimulatedAudioPage(7, false);
    let publishCount = 0;
    const controller = new BrowserTabAudioController({
      resolvePage: handle => (handle === 7 ? tab.target : undefined),
      onStateChange: () => { publishCount++; },
    });

    // Silent media playback (e.g. muted background video) keeps audible false.
    assert.equal(controller.onMediaPlaybackChanged(7), false);
    assert.equal(publishCount, 0);
    assert.deepEqual(controller.getState(7), { muted: false, audible: false });

    // Real audible playback updates state and notifies listeners.
    tab.setAudible(true);
    assert.equal(controller.onAudioStateChanged(7, true), true);
    assert.equal(publishCount, 1);
    assert.deepEqual(controller.getState(7), { muted: false, audible: true });

    // Repeated audible event is deduplicated.
    assert.equal(controller.onAudioStateChanged(7, true), false);
    assert.equal(publishCount, 1);

    // Pausing audible media clears audible flag and publishes.
    tab.setAudible(false);
    assert.equal(controller.onMediaPlaybackChanged(7), true);
    assert.equal(publishCount, 2);
    assert.deepEqual(controller.getState(7), { muted: false, audible: false });

    // Closing/forgetting a dead tab clears tracked state cleanly.
    controller.forget(7);
    tab.setAlive(false);
    assert.deepEqual(controller.getState(7), { muted: false, audible: false });
  });

  await h.test('agent auto-mute defaults to muted, respects manual user unmute, and re-enables after manual re-mute', () => {
    const tab1 = createSimulatedAudioPage(1, false);
    const tab2 = createSimulatedAudioPage(2, false);
    const pages = new Map<number, SimulatedAudioPage>([[1, tab1], [2, tab2]]);
    let publishCount = 0;
    const controller = new BrowserTabAudioController({
      resolvePage: handle => pages.get(handle)?.target,
      onStateChange: () => { publishCount++; },
    });

    // Agent takeover mutes an unmuted tab by default.
    assert.equal(controller.applyAgentAutoMute(1), true);
    assert.equal(controller.getState(1).muted, true);
    assert.equal(publishCount, 1);

    // User manually unmutes tab 1.
    assert.equal(controller.setMuted(1, false, 'user'), true);
    assert.equal(controller.getState(1).muted, false);
    assert.equal(controller.hasUserUnmuted(1), true);
    assert.equal(publishCount, 2);

    // Subsequent agent operations must not override the user's explicit unmute.
    assert.equal(controller.applyAgentAutoMute(1), false);
    assert.equal(controller.setMuted(1, true, 'agent'), false);
    assert.equal(controller.getState(1).muted, false);
    assert.equal(publishCount, 2);

    // Another tab is unaffected and still auto-muted by the agent.
    assert.equal(controller.applyAgentAutoMute(2), true);
    assert.equal(controller.getState(2).muted, true);
    assert.equal(publishCount, 3);

    // User manually re-muting tab 1 clears the unmute override.
    assert.equal(controller.setMuted(1, true, 'user'), true);
    assert.equal(controller.hasUserUnmuted(1), false);
    assert.equal(controller.getState(1).muted, true);
    assert.equal(publishCount, 4);

    // Forgetting a closed tab clears any leftover override for reused handles.
    controller.setMuted(1, false, 'user');
    assert.equal(controller.hasUserUnmuted(1), true);
    controller.forget(1);
    assert.equal(controller.hasUserUnmuted(1), false);
    assert.equal(controller.applyAgentAutoMute(1), true);
    assert.equal(controller.getState(1).muted, true);
  });

  await h.test('browser-use:tabs mute action validates payloads, enforces window ownership, and returns updated tabs', async () => {
    const tab = createSimulatedAudioPage(11, false);
    const controller = new BrowserTabAudioController({
      resolvePage: handle => (handle === 11 ? tab.target : undefined),
      onStateChange: () => {},
    });
    const calls: Array<{ sessionId: string; tabId: string | number; muted: boolean; source: string }> = [];
    const manager = {
      windowId: 101,
      conversationId: 'session-alpha',
      state: () => ({
        enabled: true,
        visible: true,
        conversationId: 'session-alpha',
        focusRevision: 1,
        url: 'https://example.com',
        title: 'Example',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        browserUseActive: false,
        tabId: 'iab-11',
        tabs: [{ id: 'iab-11', active: true, url: 'https://example.com', title: 'Example', loading: false, ...controller.getState(11) }],
      }),
      ok: () => ({ ok: true, state: manager.state() }),
      setTabMuted: (sessionId: string, tabId: string | number, muted: boolean, source: 'user' | 'agent' = 'user') => {
        if (tabId !== 'iab-11') throw new BrowserError('stale_tab', `Tab ${String(tabId)} does not exist.`);
        calls.push({ sessionId, tabId, muted, source });
        controller.setMuted(11, muted, source);
        return manager.ok();
      },
    } as unknown as BrowserManager;

    const registry = new ChannelRegistry();
    registerBrowserHandlers(registry, { manager });
    const handler = registry.lookup('browser-use:tabs')!;
    const callTabs = (senderId: number, payload: BrowserObject) => handler({
      channel: 'browser-use:tabs',
      senderId,
      role: 'main' as const,
      args: [payload],
    }) as Promise<BrowserObject>;

    const mutedResult = await callTabs(101, { action: 'mute', tabId: 'iab-11', muted: true });
    assert.equal(mutedResult.ok, true);
    assert.deepEqual(calls, [{ sessionId: 'session-alpha', tabId: 'iab-11', muted: true, source: 'user' }]);
    assert.equal((mutedResult.tabs as Array<{ muted?: boolean }>)[0]?.muted, true);

    const unmutedResult = await callTabs(101, { action: 'mute', tabId: 'iab-11', muted: false });
    assert.equal(unmutedResult.ok, true);
    assert.equal((unmutedResult.tabs as Array<{ muted?: boolean }>)[0]?.muted, false);
    assert.equal(controller.hasUserUnmuted(11), true);

    const badMuted = await callTabs(101, { action: 'mute', tabId: 'iab-11', muted: 'yes' });
    assert.equal(badMuted.ok, false);
    assert.equal(badMuted.code, 'invalid_request');

    const missingTab = await callTabs(101, { action: 'mute', muted: true });
    assert.equal(missingTab.ok, false);
    assert.equal(missingTab.code, 'invalid_request');

    const staleTab = await callTabs(101, { action: 'mute', tabId: 'iab-999', muted: true });
    assert.equal(staleTab.ok, false);
    assert.equal(staleTab.code, 'stale_tab');

    const foreignWindow = await callTabs(202, { action: 'mute', tabId: 'iab-11', muted: true });
    assert.equal(foreignWindow.ok, false);
    assert.equal(foreignWindow.code, 'FORBIDDEN_CHANNEL');
  });

  await h.test('BrowserOperations auto-mutes agent-created and agent-selected tabs while respecting user unmute override', async () => {
    const pages = new Map<number, SimulatedAudioPage>();
    const fakePages = new Map<number, BrowserPage>();
    let nextHandle = 1;
    const controller = new BrowserTabAudioController({
      resolvePage: handle => pages.get(handle)?.target,
      onStateChange: () => {},
    });

    const makePage = (handle: number, url: string, agent: boolean): BrowserPage => {
      const sim = createSimulatedAudioPage(handle, false);
      pages.set(handle, sim);
      if (agent) controller.applyAgentAutoMute(handle, { publish: false });
      const fake = {
        handle,
        id: `iab-${handle}`,
        owner: 'session-ops',
        ready: Promise.resolve(),
        view: {
          webContents: {
            getURL: () => url,
            getTitle: () => `Page ${handle}`,
            isLoading: () => false,
            isDestroyed: () => false,
          },
        },
        cdp: { targetId: `target-${handle}` },
      } as unknown as BrowserPage;
      fakePages.set(handle, fake);
      return fake;
    };

    const userTab = makePage(nextHandle++, 'https://user.example', false);
    let activeHandle = userTab.handle;

    const manager = {
      isEnabled: () => true,
      beginOperation: () => () => {},
      authorize: async () => {},
      createTab: async (_sid: string, url: unknown, _activate = true, _signal?: AbortSignal, options: { agent?: boolean } = {}) => {
        const created = makePage(nextHandle++, String(url || 'about:blank'), options.agent === true);
        activeHandle = created.handle;
        return created;
      },
      ensurePage: async (_sid: string, _signal?: AbortSignal, options: { agent?: boolean } = {}) => {
        const existing = fakePages.get(activeHandle);
        if (existing) return existing;
        const created = makePage(nextHandle++, 'about:blank', options.agent === true);
        activeHandle = created.handle;
        return created;
      },
      selectTab: (_sid: string, handle: number) => {
        activeHandle = handle;
      },
      page: (_sid: string, handle: number) => {
        const found = fakePages.get(handle);
        if (!found) throw new BrowserError('stale_tab', 'missing');
        return found;
      },
      activePage: () => fakePages.get(activeHandle),
      listPages: () => [...fakePages.values()],
      applyAgentAutoMute: (page: BrowserPage) => controller.applyAgentAutoMute(page.handle),
      state: () => ({ visible: true, tabId: `iab-${activeHandle}` }),
      surface: () => ({ kind: 'browserUse', backend: 'iab', sessionId: 'session-ops' }),
      requestPanel: async () => {},
      hide: () => {},
    } as unknown as BrowserManager;

    const ops = new BrowserOperations(manager);

    // 1. Agent creates a new tab -> muted by default.
    const createdRes = await ops.execute('session-ops', 'new_tab', { url: 'https://video.example' });
    assert.notEqual(createdRes.isError, true);
    assert.equal(controller.getState(2).muted, true);

    // 2. Agent selects the pre-existing unmuted user tab -> muted on takeover.
    assert.equal(controller.getState(1).muted, false);
    const selectRes = await ops.execute('session-ops', 'tabs', { action: 'select', tabId: 1 });
    assert.notEqual(selectRes.isError, true);
    assert.equal(controller.getState(1).muted, true);

    // 3. User manually unmutes tab 1 -> subsequent agent select/visibility keeps it unmuted.
    controller.setMuted(1, false, 'user');
    assert.equal(controller.getState(1).muted, false);
    await ops.execute('session-ops', 'tabs', { action: 'select', tabId: 1 });
    await ops.execute('session-ops', 'visibility', { action: 'set', visible: true });
    assert.equal(controller.getState(1).muted, false);

    // 4. Listing tabs does not touch mute state on unrelated tabs.
    const thirdUserTab = makePage(nextHandle++, 'https://music.example', false);
    assert.equal(controller.getState(thirdUserTab.handle).muted, false);
    const listRes = await ops.execute('session-ops', 'tabs', { action: 'list' });
    assert.notEqual(listRes.isError, true);
    assert.equal(controller.getState(thirdUserTab.handle).muted, false);
  });

  process.exitCode = await h.finish(join(__dirname, 'browser-tab-audio-result.json'), 'browser-tab-audio');
})();
