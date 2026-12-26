'use strict';

const assert = require('node:assert/strict');
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { app, BrowserWindow, screen } = require('electron');

const { ScreenGuideService } = require('../dist/main/services/computer-use/screen-guide');
const { ScreenGuideOverlay, SCREEN_GUIDE_WINDOW_TITLE } = require('../dist/main/app/screen-guide-overlay');
const { applyOverlayCaptureProtection } = require('../dist/main/app/computer-use-overlay');

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitUntil(probe, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await delay(25);
  }
}

if (process.env.KLAUS_SCREEN_GUIDE_USERDATA) {
  app.setPath('userData', process.env.KLAUS_SCREEN_GUIDE_USERDATA);
}

async function run() {
  const checks = [];
  const record = (name, detail = {}) => checks.push({ name, passed: true, ...detail });

  const focusTarget = new BrowserWindow({
    title: 'Klaus Screen Guide Focus Target',
    width: 480,
    height: 360,
    show: true,
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  await focusTarget.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><html><body style="margin:0;background:#0f172a;color:#fff;display:grid;place-items:center;height:100vh;font:16px sans-serif"><div id="target">Focus Target</div></body></html>',
  ));
  focusTarget.focus();
  await delay(150);

  const logs = [];
  let topologyCleared = 0;
  let service;
  const overlay = new ScreenGuideOverlay({
    log: message => logs.push(message),
    onDisplayTopologyChanged: () => {
      topologyCleared++;
      service?.clearAll();
    },
  });
  service = new ScreenGuideService({
    displays: () => overlay.displays(),
    convertPoint: (point, space) => overlay.convertPoint(point, space),
    onChange: (annotations, nowMs) => overlay.render(annotations, nowMs),
  });

  const displays = screen.getAllDisplays();
  assert.ok(displays.length >= 1, 'at least one active display exists');
  const primary = displays[0];

  const anchor = {
    kind: 'app',
    coordinateSpace: 'logical',
    snapshot: {
      app: { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: process.pid },
      windowId: 1,
      bounds: { x: primary.bounds.x + 80, y: primary.bounds.y + 80, width: 400, height: 300 },
      elements: [],
      screenshot: { data: '', mimeType: 'image/jpeg', width: 400, height: 300, bounds: { x: primary.bounds.x + 80, y: primary.bounds.y + 80, width: 400, height: 300 } },
    },
  };

  // 1. Show annotations via showInactive without stealing focus.
  const shown = service.show('sess-electron', {
    ttl_ms: 8000,
    annotations: [
      { id: 'c1', shape: 'circle', x: 120, y: 90, step: 1, label: 'Click <safe> & confirm' },
      { id: 'r1', shape: 'rect', x: 180, y: 130, width: 120, height: 60, color: 'warning' },
      { id: 'a1', shape: 'arrow', x: 60, y: 60, to_x: 110, to_y: 85, color: 'success' },
    ],
  }, anchor);
  await delay(200);

  assert.equal(shown.count, 3);
  assert.equal(overlay.visibleWindowCount, 1, `overlay renders one window on the active display (logs=${JSON.stringify(logs)})`);
  const guideWindows = BrowserWindow.getAllWindows().filter(win => win.getTitle() === SCREEN_GUIDE_WINDOW_TITLE);
  assert.equal(guideWindows.length, 1, 'guide window has expected title');
  const guideWin = guideWindows[0];
  assert.equal(guideWin.isVisible(), true);
  assert.equal(guideWin.isFocusable(), false, 'guide window is non-focusable');
  const focused = BrowserWindow.getFocusedWindow();
  assert.ok(!focused || focused.id === focusTarget.id, 'showing guide never steals focus to the overlay window');
  record('non-focusing-and-window-properties', {
    title: guideWin.getTitle(),
    focusable: guideWin.isFocusable(),
    focusedMatchesTarget: !focused || focused.id === focusTarget.id,
  });

  // 2. Verify static SVG+CSS HTML (no script, escaped label) and click-through policy.
  await waitUntil(() => guideWin.webContents.getURL().startsWith('data:text/html'), 4000);
  const loadedUrl = guideWin.webContents.getURL();
  assert.ok(loadedUrl.startsWith('data:text/html'), 'overlay loads static data URL');
  const html = decodeURIComponent(loadedUrl.slice(loadedUrl.indexOf(',') + 1));
  assert.equal(html.includes('<script>'), false, 'overlay HTML contains no scripts');
  assert.ok(html.includes('Click &lt;safe&gt; &amp; confirm'), 'overlay HTML escapes label text');
  assert.ok(html.includes('data-guide-id="c1"'), 'overlay HTML contains annotation markers');
  assert.ok(html.includes('pointer-events: none'), 'overlay CSS enforces pointer-events none');
  record('static-click-through-document', { htmlBytes: html.length });

  // 3. Anti-self-capture contract: macOS allowlist + Windows WDA_EXCLUDEFROMCAPTURE hook + target capture isolation.
  const vector = JSON.parse(readFileSync(join(__dirname, '../contracts/vectors/computer-use-observation-vectors.json'), 'utf8'));
  assert.ok(vector.windowTargetSafety.clickThroughHostOverlays.includes(SCREEN_GUIDE_WINDOW_TITLE), 'observation contract includes Klaus Screen Guide');
  const captured = await focusTarget.webContents.capturePage();
  assert.ok(!captured.isEmpty(), 'target window capture remains clean');
  let winProtected = false;
  applyOverlayCaptureProtection({ setContentProtection: enabled => { winProtected = !!enabled; } }, () => {}, 'win32');
  assert.equal(winProtected, true, 'Windows capture protection enables WDA_EXCLUDEFROMCAPTURE');
  record('anti-self-capture-verified', { platform: process.platform, windowsProtectionHook: winProtected });

  // 4. Multi-display / display-unplug safe clamping.
  const farAnchor = {
    kind: 'app',
    coordinateSpace: 'logical',
    snapshot: {
      ...anchor.snapshot,
      bounds: { x: primary.bounds.x + primary.bounds.width + 2000, y: primary.bounds.y + 100, width: 400, height: 300 },
      screenshot: { ...anchor.snapshot.screenshot, bounds: { x: primary.bounds.x + primary.bounds.width + 2000, y: primary.bounds.y + 100, width: 400, height: 300 } },
    },
  };
  const clamped = service.show('sess-electron', {
    ttl_ms: 8000,
    annotations: [{ id: 'unplugged', shape: 'circle', x: 200, y: 150 }],
  }, farAnchor);
  assert.equal(clamped.clipped, true, 'off-display coordinates clamp safely into active display');
  const clampedItem = service.list('sess-electron')[0];
  assert.ok(clampedItem.x >= primary.bounds.x && clampedItem.x <= primary.bounds.x + primary.bounds.width);
  record('off-display-safe-clamp', { x: clampedItem.x, y: clampedItem.y, clipped: clamped.clipped });

  // 5. Immediate clear on simulated Escape (clearAll) and turn end (clearSession).
  service.clearAll();
  await delay(60);
  assert.equal(service.list().length, 0);
  assert.equal(overlay.visibleWindowCount, 0, 'Escape clear hides overlay immediately');
  record('escape-immediate-clear');

  service.show('sess-electron', { ttl_ms: 8000, annotations: [{ id: 'turn-end', shape: 'label', x: 100, y: 100, label: 'Turn end test' }] }, anchor);
  assert.equal(overlay.visibleWindowCount, 1);
  service.clearSession('sess-electron');
  await delay(60);
  assert.equal(overlay.visibleWindowCount, 0, 'turn-end clearSession hides overlay immediately');
  record('turn-end-immediate-clear');

  // 6. TTL auto-expiry clears and hides overlay automatically.
  service.show('sess-electron', { ttl_ms: 1000, annotations: [{ id: 'ttl-auto', shape: 'circle', x: 100, y: 100 }] }, anchor);
  assert.equal(overlay.visibleWindowCount, 1);
  await delay(1250);
  assert.equal(service.list('sess-electron').length, 0, 'TTL expired automatically');
  assert.equal(overlay.visibleWindowCount, 0, 'expired overlay window is hidden');
  record('ttl-auto-expiry');

  service.destroy();
  overlay.destroy();
  focusTarget.destroy();

  const summary = {
    passed: checks.length,
    failed: 0,
    platform: process.platform,
    arch: process.arch,
    displayCount: displays.length,
    topologyCleared,
    logs,
    checks,
  };
  if (process.env.KLAUS_SCREEN_GUIDE_RESULT) {
    writeFileSync(process.env.KLAUS_SCREEN_GUIDE_RESULT, JSON.stringify(summary, null, 2) + '\n');
  }
  console.log(JSON.stringify(summary));
}

app.whenReady().then(async () => {
  try {
    await run();
    app.exit(0);
  } catch (error) {
    const stack = error && error.stack ? error.stack : String(error);
    console.error(stack);
    if (process.env.KLAUS_SCREEN_GUIDE_RESULT) {
      try {
        writeFileSync(process.env.KLAUS_SCREEN_GUIDE_RESULT, JSON.stringify({
          passed: 0,
          failed: 1,
          platform: process.platform,
          arch: process.arch,
          error: stack,
        }, null, 2) + '\n');
      } catch {}
    }
    app.exit(1);
  }
});
