import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLOSED_BROWSER_TAB_LIMIT,
  CLOSED_WINDOW_STACK_LIMIT,
  clampWindowBoundsToDisplays,
  sanitizeBrowserWindowTabState,
  sanitizeClosedWindowSnapshot,
  sanitizeRestorableBrowserUrl,
  type ClosedWindowSnapshot,
} from '../contracts/window-restore';
import { ClosedWindowStore, WindowRestoreCoordinator } from '../main/app/window-restore';
import { BrowserClosedTabHistory } from '../main/browser/tab-history';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

function makeSnapshot(id: string, overrides: Partial<ClosedWindowSnapshot> = {}): ClosedWindowSnapshot {
  return {
    windowId: id,
    closedAtMs: 1_700_000_000_000,
    bounds: { x: 120, y: 80, width: 1100, height: 760 },
    activeSessionId: 'session-alpha',
    workdir: '/tmp/project-a',
    workspaceId: null,
    sidebarCollapsed: false,
    sidebarWidth: 260,
    rightPanelCollapsed: false,
    rightPanelWidth: 420,
    rightPanelMode: 'browser',
    rightPanelTabs: ['browser', 'files'],
    draftKey: `klaus.window.${id}.klaus_welcome_draft`,
    ...overrides,
  };
}

describe('window-restore contract sanitization and bounds clamping', () => {
  it('accepts only http(s) URLs with a host and rejects unsafe or empty URLs', () => {
    assert.equal(sanitizeRestorableBrowserUrl('https://example.com/docs?q=1'), 'https://example.com/docs?q=1');
    assert.equal(sanitizeRestorableBrowserUrl('http://127.0.0.1:8080/page'), 'http://127.0.0.1:8080/page');
    assert.equal(sanitizeRestorableBrowserUrl(''), null);
    assert.equal(sanitizeRestorableBrowserUrl('   '), null);
    assert.equal(sanitizeRestorableBrowserUrl('about:blank'), null);
    assert.equal(sanitizeRestorableBrowserUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeRestorableBrowserUrl('file:///etc/passwd'), null);
    assert.equal(sanitizeRestorableBrowserUrl('data:text/html,<h1>hi</h1>'), null);
    assert.equal(sanitizeRestorableBrowserUrl('chrome://settings'), null);
    assert.equal(sanitizeRestorableBrowserUrl('https://' + 'a'.repeat(9000) + '.com'), null);
  });

  it('clamps bounds onto the display with largest overlap and rescues disconnected off-screen windows', () => {
    const primary = { x: 0, y: 25, width: 1440, height: 875 };
    const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };

    // Normal window inside secondary display stays on secondary display.
    const onSecondary = clampWindowBoundsToDisplays(
      { x: 1600, y: 120, width: 1000, height: 700 },
      [primary, secondary],
    );
    assert.deepEqual(onSecondary, { x: 1600, y: 120, width: 1000, height: 700 });

    // Partially overflowing right/bottom edges are clamped back inside secondary workArea.
    const edgeOverflow = clampWindowBoundsToDisplays(
      { x: 2800, y: 700, width: 1000, height: 700 },
      [primary, secondary],
    );
    assert.deepEqual(edgeOverflow, { x: 2360, y: 380, width: 1000, height: 700 });

    // Completely off-screen (e.g. disconnected external monitor at x=4000, y=2000)
    // is centered safely inside the primary display workArea.
    const disconnected = clampWindowBoundsToDisplays(
      { x: 4000, y: 2000, width: 1200, height: 800, maximized: true },
      [primary],
    );
    assert.equal(disconnected.x, 120);
    assert.equal(disconnected.y, 63);
    assert.equal(disconnected.width, 1200);
    assert.equal(disconnected.height, 800);
    assert.equal(disconnected.maximized, true);

    // Oversized window shrinks to display workArea and respects minimum dimensions.
    const oversized = clampWindowBoundsToDisplays(
      { x: -100, y: -100, width: 3000, height: 2000 },
      [primary],
    );
    assert.deepEqual(oversized, { x: 0, y: 25, width: 1440, height: 875 });
  });

  it('enforces per-conversation boundary when sanitizing browser snapshots', () => {
    const cleaned = sanitizeBrowserWindowTabState({
      conversationId: 'conv-a',
      visible: true,
      tabs: [
        { url: 'https://example.com/a', title: 'Page A', active: true },
        { url: 'about:blank', title: 'Blank' },
        { url: 'javascript:void(0)', title: 'Bad' },
      ],
      closedTabs: [
        { url: 'https://example.com/closed-a', title: 'Closed A', closedAtMs: 100, conversationId: 'conv-a' },
        { url: 'https://evil.example/leak', title: 'Other conv', closedAtMs: 200, conversationId: 'conv-b' },
        { url: 'file:///tmp/secret', title: 'File', closedAtMs: 300, conversationId: 'conv-a' },
      ],
    });
    assert(cleaned);
    assert.equal(cleaned.conversationId, 'conv-a');
    assert.equal(cleaned.tabs.length, 1);
    assert.equal(cleaned.tabs[0]?.url, 'https://example.com/a');
    assert.equal(cleaned.closedTabs.length, 1);
    assert.equal(cleaned.closedTabs[0]?.url, 'https://example.com/closed-a');
  });

  it('rejects snapshots with invalid windowId or degenerate bounds', () => {
    assert.equal(sanitizeClosedWindowSnapshot({ windowId: 'not-a-uuid', bounds: { x: 0, y: 0, width: 800, height: 600 } }), null);
    assert.equal(sanitizeClosedWindowSnapshot({ windowId: UUID_1, bounds: { x: 0, y: 0, width: 0, height: 600 } }), null);
  });
});

describe('ClosedWindowStore and WindowRestoreCoordinator', () => {
  it('persists LIFO stack to disk, deduplicates by logical windowId, and evicts oldest past limit', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-window-restore-test-'));
    try {
      const store = new ClosedWindowStore({ configRoot: dir, limit: 2 });
      assert.equal(store.size(), 0);
      assert.equal(store.pop(), null);

      store.push(makeSnapshot(UUID_1, { activeSessionId: 's1' }));
      store.push(makeSnapshot(UUID_2, { activeSessionId: 's2' }));
      // Re-pushing UUID_1 moves it to the top instead of duplicating.
      store.push(makeSnapshot(UUID_1, { activeSessionId: 's1-updated' }));
      assert.equal(store.size(), 2);
      assert.equal(store.peek()?.windowId, UUID_1);
      assert.equal(store.peek()?.activeSessionId, 's1-updated');

      // Pushing a 3rd distinct window evicts the oldest (UUID_2).
      const { evictedWindowIds } = store.push(makeSnapshot(UUID_3, { activeSessionId: 's3' }));
      assert.deepEqual(evictedWindowIds, [UUID_2]);
      assert.equal(store.size(), 2);

      // Reload from disk to verify persistence across restarts.
      const reloaded = new ClosedWindowStore({ configRoot: dir, limit: 2 });
      assert.equal(reloaded.size(), 2);
      const firstPop = reloaded.pop();
      assert.equal(firstPop?.windowId, UUID_3);
      assert.equal(firstPop?.activeSessionId, 's3');
      const secondPop = reloaded.pop();
      assert.equal(secondPop?.windowId, UUID_1);
      assert.equal(secondPop?.activeSessionId, 's1-updated');
      assert.equal(reloaded.pop(), null);

      // Evicted IDs survive restart until consumed once.
      assert.deepEqual(reloaded.consumeEvictedWindowIds(), [UUID_2]);
      assert.deepEqual(reloaded.consumeEvictedWindowIds(), []);

      // Verify on-disk file stays valid JSON and default stack limit constant is 10.
      const persisted = JSON.parse(readFileSync(join(dir, 'closed-windows.json'), 'utf8'));
      assert.equal(persisted.version, 1);
      assert.equal(CLOSED_WINDOW_STACK_LIMIT, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers gracefully from corrupt closed-windows.json without throwing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-window-restore-corrupt-'));
    try {
      writeFileSync(join(dir, 'closed-windows.json'), '{not valid json', 'utf8');
      const logs: string[] = [];
      const store = new ClosedWindowStore({ configRoot: dir, log: detail => logs.push(detail) });
      assert.equal(store.size(), 0);
      assert.equal(logs.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stages one-shot window bootstrap by reused logical windowId and delivers evicted IDs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klaus-window-coord-test-'));
    try {
      const store = new ClosedWindowStore({ configRoot: dir, limit: 1 });
      store.push(makeSnapshot(UUID_1, { activeSessionId: 's1' }));
      store.push(makeSnapshot(UUID_2, { activeSessionId: 's2' }));
      const coordinator = new WindowRestoreCoordinator(store);

      const snapshot = store.pop()!;
      assert.equal(snapshot.windowId, UUID_2);
      coordinator.registerWindow(42, snapshot.windowId, false);
      coordinator.stageBootstrap(snapshot);
      assert.equal(coordinator.findLiveWebContentsIdByLogicalId(UUID_2), 42);

      const firstConsume = coordinator.consumeRestoreForWindow(42);
      assert.equal(firstConsume.bootstrap?.windowId, UUID_2);
      assert.equal(firstConsume.bootstrap?.activeSessionId, 's2');
      assert.deepEqual(firstConsume.evictedWindowIds, [UUID_1]);

      // One-shot: second consume returns null bootstrap and empty evicted list.
      const secondConsume = coordinator.consumeRestoreForWindow(42);
      assert.equal(secondConsume.bootstrap, null);
      assert.deepEqual(secondConsume.evictedWindowIds, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('BrowserClosedTabHistory', () => {
  it('isolates closed tabs per conversation, filters unsafe/disallowed URLs, and pops LIFO', () => {
    const history = new BrowserClosedTabHistory(3);
    assert.equal(CLOSED_BROWSER_TAB_LIMIT, 20);

    // Rejects non-http(s) and policy-blocked URLs.
    assert.equal(history.record('conv-1', 'about:blank', 'Blank'), null);
    assert.equal(history.record('conv-1', 'javascript:alert(1)', 'Bad'), null);
    assert.equal(
      history.record('conv-1', 'https://blocked.example/x', 'Blocked', {
        navigationAllowed: url => !url.includes('blocked.example'),
      }),
      null,
    );

    history.record('conv-1', 'https://example.com/1', 'One', { closedAtMs: 10 });
    history.record('conv-1', 'https://example.com/2', 'Two', { closedAtMs: 20 });
    // Consecutive duplicate collapses.
    history.record('conv-1', 'https://example.com/2', 'Two Updated', { closedAtMs: 25 });
    history.record('conv-2', 'https://other.example/a', 'Other A', { closedAtMs: 30 });

    assert.equal(history.has('conv-1'), true);
    assert.equal(history.has('conv-2'), true);
    assert.equal(history.has('conv-3'), false);

    // Popping conv-1 never sees conv-2's closed tabs.
    assert.equal(history.pop('conv-1')?.url, 'https://example.com/2');
    assert.equal(history.pop('conv-1')?.url, 'https://example.com/1');
    assert.equal(history.pop('conv-1'), null);
    assert.equal(history.has('conv-1'), false);
    assert.equal(history.pop('conv-2')?.url, 'https://other.example/a');
  });

  it('re-checks navigationAllowed on pop and ignores foreign conversation entries on restore', () => {
    const history = new BrowserClosedTabHistory(5);
    history.restore('conv-a', [
      { url: 'https://allowed.example/1', title: 'Allowed', closedAtMs: 1, conversationId: 'conv-a' },
      { url: 'https://blocked-later.example/2', title: 'Blocked Later', closedAtMs: 2, conversationId: 'conv-a' },
      { url: 'https://foreign.example/3', title: 'Foreign', closedAtMs: 3, conversationId: 'conv-b' },
    ]);
    assert.equal(history.snapshot('conv-a').length, 2);

    const popped = history.pop('conv-a', url => !url.includes('blocked-later.example'));
    assert.equal(popped?.url, 'https://allowed.example/1');
    assert.equal(history.pop('conv-a'), null);
  });
});
