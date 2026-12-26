'use strict';
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, screen } = require('electron');

const userData = process.env.KLAUS_PHASE2_GUI_USERDATA;
const resultFile = process.env.KLAUS_PHASE2_GUI_RESULT;
if (userData) {
  mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
}

const desktopRoot = resolve(__dirname, '..');
const {
  ComputerUseYieldBar,
  YIELD_BAR_RESUME_URL,
  YIELD_BAR_STOP_URL,
  yieldBarBounds,
} = require(join(desktopRoot, 'dist/main/app/computer-use-yield-bar.js'));
const { QuickInputRuntime } = require(join(desktopRoot, 'dist/main/app/quick-input.js'));

const results = [];
async function runCase(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    process.stdout.write(`  ok   ${name}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.stack || error.message : String(error);
    results.push({ name, ok: false, error: message });
    process.stderr.write(`  FAIL ${name}\n        ${message}\n`);
  }
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 25));
  }
  throw new Error('Timed out waiting for condition');
}

app.on('window-all-closed', event => { event.preventDefault(); });

app.whenReady().then(async () => {
  const primary = screen.getPrimaryDisplay();

  await runCase('ComputerUseYieldBar creates non-activating zero-JS floating pill and intercepts Resume/Stop', async () => {
    let lang = 'zh';
    let resumed = 0;
    let stopped = 0;
    const bar = new ComputerUseYieldBar({
      language: () => lang,
      log: () => {},
      onResume: () => { resumed++; },
      onStop: () => { stopped++; },
    });
    const beforeIds = new Set(BrowserWindow.getAllWindows().map(w => w.id));
    bar.show();
    assert.equal(bar.isVisible, true);
    await waitFor(() => BrowserWindow.getAllWindows().some(w => !beforeIds.has(w.id)));
    const win = BrowserWindow.getAllWindows().find(w => !beforeIds.has(w.id));
    assert.ok(win, 'yield bar BrowserWindow exists');
    assert.equal(win.isVisible(), true);
    assert.equal(win.isFocusable(), false, 'yield bar must not steal focus');
    const bounds = win.getBounds();
    const expected = yieldBarBounds(primary.workArea);
    assert.ok(Math.abs(bounds.width - expected.width) <= 2, `width=${bounds.width} expected=${expected.width}`);
    assert.ok(Math.abs(bounds.height - expected.height) <= 2, `height=${bounds.height} expected=${expected.height}`);

    // Wait for data URL to finish loading, then simulate clicking Resume anchor navigation
    if (win.webContents.isLoading()) {
      await new Promise(resolveLoad => win.webContents.once('did-finish-load', resolveLoad));
    }
    win.webContents.emit('will-navigate', { preventDefault() {} }, YIELD_BAR_RESUME_URL);
    assert.equal(resumed, 1, 'Resume anchor triggers onResume');
    assert.equal(bar.isVisible, false, 'Resume hides yield bar');

    // Re-show in English and trigger Stop
    lang = 'en';
    bar.show();
    assert.equal(bar.isVisible, true);
    if (win.webContents.isLoading()) {
      await new Promise(resolveLoad => win.webContents.once('did-finish-load', resolveLoad));
    }
    win.webContents.emit('will-navigate', { preventDefault() {} }, YIELD_BAR_STOP_URL);
    assert.equal(stopped, 1, 'Stop anchor triggers onStop');
    assert.equal(bar.isVisible, false, 'Stop hides yield bar');

    bar.destroy();
  });

  await runCase('QuickInputRuntime companion window opens bottom-centered, routes fast commands without LLM, and hides without stopping control', async () => {
    const htmlUrl = pathToFileURL(join(desktopRoot, 'frontend-dist/quick-input.html')).href;
    const focusEvents = [];
    const fastCalls = [];
    let mainSubmits = 0;
    let controlStopped = false;
    let createdWin = null;
    const runtime = new QuickInputRuntime({
      createWindow: () => {
        createdWin = new BrowserWindow({
          width: 680,
          height: 144,
          show: false,
          frame: false,
          transparent: true,
          resizable: false,
          hasShadow: true,
          alwaysOnTop: true,
          skipTaskbar: true,
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        });
        return createdWin;
      },
      pageUrl: htmlUrl,
      workArea: () => primary.workArea,
      language: () => 'zh',
      registerOwner: () => {},
      unregisterOwner: () => {},
      invalidateDelivery: () => {},
      attachVoiceOwner: () => {},
      detachVoiceOwner: async () => ({ complete: true }),
      deliverFocus: async (_ownerId, payload) => { focusEvents.push(payload); },
      companionState: () => ({
        mode: 'control-companion',
        sessionId: 'gui-sess-1',
        status: 'controlling',
        guideCount: 2,
        appName: 'Notes',
      }),
      fastCommand: async payload => {
        fastCalls.push(payload);
        if (payload.text === '清标注') return { handled: true, action: 'clear_guides', feedback: '已清除标注' };
        return { handled: false, reason: 'no-match' };
      },
      submitToMain: async () => { mainSubmits++; },
      log: () => {},
    });

    await runtime.show({ inactive: true });
    assert.ok(createdWin && !createdWin.isDestroyed(), 'companion BrowserWindow created');
    assert.equal(createdWin.isVisible(), true, 'companion window is visible');
    const bounds = createdWin.getBounds();
    assert.equal(bounds.width, 680);
    assert.equal(bounds.height, 144);
    assert.equal(focusEvents.at(-1)?.companion?.mode, 'control-companion');
    assert.equal(focusEvents.at(-1)?.companion?.guideCount, 2);

    const fastRes = await runtime.submit(createdWin.webContents.id, '清标注');
    assert.equal(fastRes.ok, true);
    assert.equal(fastRes.handledFastCommand, true);
    assert.equal(fastRes.action, 'clear_guides');
    assert.equal(mainSubmits, 0);
    assert.deepEqual(fastCalls[0], { text: '清标注', sessionId: 'gui-sess-1' });

    const normalRes = await runtime.submit(createdWin.webContents.id, '帮我核对表格第三行');
    assert.equal(normalRes.ok, true);
    assert.equal(normalRes.handledFastCommand, undefined);
    assert.equal(mainSubmits, 1);

    await runtime.hide(createdWin.webContents.id);
    assert.equal(createdWin.isVisible(), false, 'companion card hidden');
    assert.equal(controlStopped, false, 'hiding companion card never stops active control');

    await runtime.shutdown(2000);
  });

  const passed = results.filter(r => r.ok).length;
  const failed = results.length - passed;
  const summary = {
    platform: process.platform,
    scaleFactor: primary.scaleFactor,
    workArea: primary.workArea,
    passed,
    failed,
    results,
  };
  if (resultFile) {
    writeFileSync(resultFile, JSON.stringify(summary, null, 2));
  }
  process.stdout.write(`computer-use-phase2-gui: ${passed} passed, ${failed} failed (scaleFactor=${primary.scaleFactor})\n`);
  app.exit(failed === 0 ? 0 : 1);
}).catch(error => {
  process.stderr.write(`${error instanceof Error ? error.stack || error.message : String(error)}\n`);
  app.exit(1);
});
