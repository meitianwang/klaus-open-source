import { strict } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clampAnnotationToDisplays,
  parseClearScreenGuideArgs,
  parseShowScreenGuideArgs,
  SCREEN_GUIDE_DEFAULT_TTL_MS,
  SCREEN_GUIDE_MAX_GLOBAL,
  SCREEN_GUIDE_MAX_PER_SESSION,
  SCREEN_GUIDE_MAX_TTL_MS,
  SCREEN_GUIDE_MIN_TTL_MS,
  ScreenGuideService,
  type ScreenGuideAnchor,
  type ScreenGuideDisplay,
} from '../main/services/computer-use/screen-guide';
import {
  partitionAnnotationsByDisplay,
  screenGuideOverlayHtml,
  SCREEN_GUIDE_WINDOW_TITLE,
} from '../main/app/screen-guide-overlay';
import { applyOverlayCaptureProtection, COMPUTER_USE_OVERLAY_COPY } from '../main/app/computer-use-overlay';
import { Harness } from './harness';

const h = new Harness();
const temporary = mkdtempSync(join(tmpdir(), 'klaus-screen-guide-test-'));

function appAnchor(overrides?: { bounds?: { x: number; y: number; width: number; height: number }; coordinateSpace?: 'logical' | 'physical' }): ScreenGuideAnchor {
  const bounds = overrides?.bounds ?? { x: 100, y: 50, width: 800, height: 600 };
  return {
    kind: 'app',
    coordinateSpace: overrides?.coordinateSpace ?? 'logical',
    snapshot: {
      app: { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: 42 },
      windowId: 101,
      bounds,
      elements: [],
      screenshot: { data: '', mimeType: 'image/jpeg', width: 400, height: 300, bounds },
    },
  };
}

h.test('parses defaults, clamps TTL range, and rejects malformed annotations', () => {
  const parsed = parseShowScreenGuideArgs({
    annotations: [{ shape: 'circle', x: 100, y: 80, label: 'Start here', step: 1 }],
  });
  strict.equal(parsed.mode, 'replace');
  strict.equal(parsed.ttlMs, SCREEN_GUIDE_DEFAULT_TTL_MS);
  strict.equal(parsed.annotations[0]!.color, 'accent');

  strict.equal(parseShowScreenGuideArgs({ ttl_ms: 100, annotations: [{ shape: 'circle', x: 1, y: 1 }] }).ttlMs, SCREEN_GUIDE_MIN_TTL_MS);
  strict.equal(parseShowScreenGuideArgs({ ttl_ms: 99_999, annotations: [{ shape: 'circle', x: 1, y: 1 }] }).ttlMs, SCREEN_GUIDE_MAX_TTL_MS);

  strict.throws(() => parseShowScreenGuideArgs({ annotations: [] }), /between 1 and 12/);
  strict.throws(() => parseShowScreenGuideArgs({
    annotations: Array.from({ length: SCREEN_GUIDE_MAX_PER_SESSION + 1 }, (_, i) => ({ shape: 'circle', x: i, y: i })),
  }), /between 1 and 12/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'rect', x: 10, y: 10 }] }), /requires width and height/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'arrow', x: 10, y: 10 }] }), /requires to_x and to_y/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'label', x: 10, y: 10 }] }), /requires label or step/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'label', x: 10, y: 10, label: 'x'.repeat(81) }] }));
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'triangle', x: 10, y: 10 }] }), /Invalid screen guide shape/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'circle', x: 10, y: 10, color: 'purple' }] }), /Invalid screen guide color/);
  strict.throws(() => parseShowScreenGuideArgs({ annotations: [{ shape: 'circle', x: 10, y: 10, step: 100 }] }));
  strict.deepEqual(parseClearScreenGuideArgs({}), { id: undefined, all: true });
  strict.deepEqual(parseClearScreenGuideArgs({ id: 'g1' }), { id: 'g1', all: false });
});

h.test('maps coordinates across multi-display high-DPI layouts and safely clamps unplugged display targets', () => {
  const displays: ScreenGuideDisplay[] = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
  ];
  let now = 1_000;
  const service = new ScreenGuideService({
    displays: () => displays,
    convertPoint: (point, space) => space === 'physical' ? { x: point.x / 1.5, y: point.y / 1.5 } : point,
    now: () => now,
  });

  // Physical Windows desktop anchor scaled through convertPoint (1.5x DPI -> DIP).
  const desktopAnchor: ScreenGuideAnchor = {
    kind: 'desktop',
    coordinateSpace: 'physical',
    desktop: {
      screenshot: { width: 1000, height: 500 },
      virtualBounds: { x: -2880, y: 0, width: 4320, height: 1620 },
      source: { width: 4320, height: 1620 },
    },
  };
  const shown = service.show('s1', {
    annotations: [{ id: 'hi-dpi', shape: 'rect', x: 500, y: 250, width: 100, height: 50, label: 'Scaled box' }],
  }, desktopAnchor);
  strict.equal(shown.clipped, false);
  const entry = service.list('s1')[0]!;
  // Physical x = -2880 + 0.5 * 4320 = -720 -> DIP -480
  strict.equal(Math.round(entry.x), -480);
  strict.equal(Math.round(entry.y), 540);
  strict.equal(Math.round(entry.width!), 288);
  strict.equal(Math.round(entry.height!), 108);

  const byDisplay = partitionAnnotationsByDisplay(displays, [entry]);
  strict.equal(byDisplay.has(2), true);
  strict.equal(byDisplay.has(1), false);

  // Unplug display 2 -> coordinates targeting the removed monitor clamp safely into display 1.
  const remaining: ScreenGuideDisplay[] = [displays[0]!];
  const clamped = clampAnnotationToDisplays(entry, remaining);
  strict.equal(clamped.clipped, true);
  strict.ok(clamped.x >= remaining[0]!.bounds.x && clamped.x <= remaining[0]!.bounds.x + remaining[0]!.bounds.width);
  strict.ok(clamped.y >= remaining[0]!.bounds.y && clamped.y <= remaining[0]!.bounds.y + remaining[0]!.bounds.height);
  service.destroy();
});

h.test('enforces replace/append caps, global cap, TTL auto-expiry, and session/global clear', async () => {
  let now = 5_000;
  const updates: number[] = [];
  const service = new ScreenGuideService({
    displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
    now: () => now,
    onChange: items => { updates.push(items.length); },
  });

  service.show('s1', {
    mode: 'replace',
    ttl_ms: 1_000,
    annotations: Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, shape: 'circle', x: 10 + i * 5, y: 20 })),
  }, appAnchor());
  strict.equal(service.list('s1').length, 10);

  // Append 5 more -> capped at 12 per session, keeping newest.
  service.show('s1', {
    mode: 'append',
    ttl_ms: 2_000,
    annotations: Array.from({ length: 5 }, (_, i) => ({ id: `b${i}`, shape: 'circle', x: 100 + i * 5, y: 40 })),
  }, appAnchor());
  const s1Ids = service.list('s1').map(item => item.id);
  strict.equal(s1Ids.length, SCREEN_GUIDE_MAX_PER_SESSION);
  strict.equal(s1Ids.includes('b4'), true);
  strict.equal(s1Ids.includes('a0'), false);

  // Add two other sessions with 10 each -> global total capped at 24.
  service.show('s2', {
    annotations: Array.from({ length: 10 }, (_, i) => ({ id: `s2-${i}`, shape: 'circle', x: 20 + i, y: 20 })),
  }, appAnchor());
  service.show('s3', {
    annotations: Array.from({ length: 10 }, (_, i) => ({ id: `s3-${i}`, shape: 'circle', x: 30 + i, y: 30 })),
  }, appAnchor());
  strict.equal(service.list().length, SCREEN_GUIDE_MAX_GLOBAL);

  // Advance clock past 1s TTL -> expired annotations prune cleanly.
  now += 1_500;
  const afterHalf = service.list('s1');
  strict.equal(afterHalf.every(item => item.expiresAtMs > now), true);

  // Clear one session leaves others intact; clearAll removes everything.
  service.clearSession('s2');
  strict.equal(service.list('s2').length, 0);
  strict.ok(service.list('s3').length > 0);
  service.clearAll();
  strict.equal(service.list().length, 0);
  strict.equal(updates.at(-1), 0);
  service.destroy();
});

h.test('renders static click-through SVG+CSS overlay with strict HTML escaping and capture protection hooks', () => {
  strict.equal(SCREEN_GUIDE_WINDOW_TITLE, 'Klaus Screen Guide');
  strict.equal(COMPUTER_USE_OVERLAY_COPY.en.title, 'Klaus is using your computer');
  strict.equal(COMPUTER_USE_OVERLAY_COPY.zh.hint, '按 Esc 停止');

  const html = screenGuideOverlayHtml(
    { x: 0, y: 0, width: 1280, height: 800 },
    [
      {
        id: 'xss"id',
        sessionId: 's1',
        shape: 'circle',
        x: 200,
        y: 150,
        width: 56,
        height: 56,
        step: 1,
        label: '<script>alert("xss")</script> & click',
        color: 'danger',
        createdAtMs: 1_000,
        expiresAtMs: 9_000,
        clipped: false,
      },
      {
        id: 'arr1',
        sessionId: 's1',
        shape: 'arrow',
        x: 100,
        y: 100,
        toX: 300,
        toY: 220,
        color: 'success',
        createdAtMs: 1_000,
        expiresAtMs: 9_000,
        clipped: false,
      },
    ],
    1_000,
  );
  strict.equal(html.includes('<script>'), false, 'rendered guide document never contains unescaped script tags');
  strict.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; click'));
  strict.ok(html.includes('data-guide-id="xss&quot;id"'));
  strict.ok(html.includes('<polygon points='));
  strict.ok(html.includes('guide-fade-out'));

  let protectedCalls = 0;
  applyOverlayCaptureProtection({ setContentProtection: enabled => { if (enabled) protectedCalls++; } }, () => {}, 'win32');
  strict.equal(protectedCalls, 1, 'Windows overlay applies WDA_EXCLUDEFROMCAPTURE protection');
  applyOverlayCaptureProtection({ setContentProtection: enabled => { if (enabled) protectedCalls++; } }, () => {}, 'darwin');
  strict.equal(protectedCalls, 2, 'macOS overlay also enables NSWindowSharingNone capture exclusion by default');
  applyOverlayCaptureProtection({ setContentProtection: enabled => { if (enabled) protectedCalls++; } }, () => {}, 'darwin', { allowCapture: true });
  strict.equal(protectedCalls, 2, 'allowCapture opt-in disables capture exclusion when explicitly requested');
});

void h.finish(join(temporary, 'result.json'), 'screen-guide').then(code => {
  rmSync(temporary, { recursive: true, force: true });
  process.exit(code);
});
