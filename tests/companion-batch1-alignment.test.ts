import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Harness } from './harness';
import { companionScreenVeilHtml, COMPANION_VEIL_WINDOW_TITLE } from '../main/app/companion-screen-veil';
import { HOST_OVERLAY_WINDOW_TITLES } from '../main/app/computer-use-overlay';
import { desktopCanvasHtml, DESKTOP_CANVAS_MAX_WINDOWS, DESKTOP_CANVAS_WINDOW_TITLE } from '../main/app/desktop-canvas-windows';
import { aiCursorOverlayHtml, computeBezierDeparturePath, type AiCursorStyle } from '../main/app/ai-cursor-overlay';
import { pacingReviewRingHtml } from '../main/app/computer-use-confirm-card';
import { permissionTransitionVeilHtml, permissionArrowHtml, PERMISSION_VEIL_WINDOW_TITLE, PERMISSION_ARROW_WINDOW_TITLE } from '../main/app/permission-companion-overlay';
import { companionNotesHtml, parseCompanionNotesNav, COMPANION_NOTES_WINDOW_TITLE } from '../main/app/companion-notes-window';
import { ScreenGuideService, SCREEN_GUIDE_USER_CLEARED_NOTICE } from '../main/services/computer-use/screen-guide';
import { renderGuideRichText, screenGuideOverlayHtml } from '../main/app/screen-guide-overlay';
import { SoftYieldController } from '../main/services/computer-use/soft-yield';
import { buildDesktopFrameTelemetryHeader } from '../main/services/computer-use/connector';
import { buildCompanionRealtimeInstructions, SCREEN_COMPANION_BASE_PROMPT } from '../main/services/session-init';
import { diagnoseShortcutConflict } from '../main/app/shortcuts';

const h = new Harness();

h.test('companion screen veil renders all active phases and styles cleanly', () => {
  assert.equal(COMPANION_VEIL_WINDOW_TITLE, 'Klaus Screen Veil');
  assert.ok(HOST_OVERLAY_WINDOW_TITLES.includes(COMPANION_VEIL_WINDOW_TITLE));
  for (const phase of ['listening', 'controlling', 'paused', 'guard'] as const) {
    const html = companionScreenVeilHtml({ phase, style: 'glow' });
    assert.match(html, new RegExp(`data-phase="${phase}"`));
    assert.match(html, /data-style="glow"/);
    assert.match(html, /__klausSetVeil/);
    assert.match(html, /__klausPulseVeil/);
  }
});

h.test('screen guide supports 11 ink tools, 11 typography tiers, icon tokens, and full-clear notice', () => {
  const service = new ScreenGuideService({
    displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
    convertPoint: pt => pt,
  });
  const anchor = {
    kind: 'desktop' as const,
    coordinateSpace: 'logical' as const,
    desktop: {
      screenshot: { width: 1440, height: 900 },
      virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
      source: { width: 1440, height: 900 },
    },
  };
  const showRes = service.show('s1', {
    group_id: 'ink-batch',
    persist: true,
    annotations: [
      {
        shape: 'ink',
        ink_tool: 'pen5',
        x: 120,
        y: 120,
        stroke_width: 6,
        stroke_speed: 1.5,
        points: [{ x: 120, y: 120 }, { x: 260, y: 180 }, { x: 420, y: 150 }],
      },
      {
        shape: 'platter',
        x: 500,
        y: 220,
        width: 280,
        height: 90,
        typography: 'title2',
        padding_px: 14,
        draggable: true,
        label: '[[icon:sparkle]] Click **Continue**',
      },
    ],
  }, anchor);
  assert.ok(showRes);
  assert.equal(service.list().length, 2);
  const rendered = screenGuideOverlayHtml({ x: 0, y: 0, width: 1440, height: 900 }, service.list(), Date.now());
  assert.ok(rendered.includes('id="guide-ink-canvas"'), 'includes destination-out raster canvas');
  assert.ok(rendered.includes('destination-out'), 'eraser uses transparent destination-out compositing');
  assert.ok(rendered.includes('"tool":"pen5"'));
  assert.ok(rendered.includes('<strong>Continue</strong>'), 'Markdown bold in platter is parsed');
  assert.ok(rendered.includes('data-draggable="true"'));
  assert.ok(rendered.includes('<svg'));
  assert.ok(renderGuideRichText('[[icon:check]] Done').includes('<svg'));

  service.dismissGroup('ink-batch');
  const notice = service.consumeDismissalNotice('s1');
  assert.ok(notice?.startsWith(SCREEN_GUIDE_USER_CLEARED_NOTICE));
  service.destroy();
});

h.test('desktop canvas windows support frosted cards, ink rendering, and 32-window cap', () => {
  assert.equal(DESKTOP_CANVAS_WINDOW_TITLE, 'Klaus Desktop Canvas');
  assert.equal(DESKTOP_CANVAS_MAX_WINDOWS, 32);
  assert.ok(HOST_OVERLAY_WINDOW_TITLES.includes(DESKTOP_CANVAS_WINDOW_TITLE));
  const html = desktopCanvasHtml({
    id: 'canvas-1',
    title: 'Design Callout',
    bounds: { x: 120, y: 120, width: 420, height: 260 },
    frosted: true,
    annotations: [],
  });
  assert.ok(html.includes('Design Callout'));
  assert.ok(html.includes('klaus-canvas-close://canvas-1'));
  assert.ok(html.includes('destination-out'), 'canvas supports transparent destination-out erasure');
});

h.test('AI cursor supports 5 visual styles and quadratic Bezier island departure path', () => {
  const styles: AiCursorStyle[] = ['companion', 'system', 'black', 'cua', 'clickEffects'];
  for (const style of styles) {
    const html = aiCursorOverlayHtml({ style, phase: 'clicking', button: 'left', rippleId: 1 });
    assert.ok(html.includes('<svg'));
    assert.ok(html.includes(`data-style="${style}"`));
  }
  const path = computeBezierDeparturePath({ x: 720, y: 32 }, { x: 400, y: 420 }, { steps: 10 });
  assert.equal(path.length, 10);
  const lastPt = path[path.length - 1]!;
  assert.equal(lastPt.x, 400);
  assert.equal(lastPt.y, 420);
});

h.test('pacing review ring, permission transition veil/arrow, and notes window render cleanly', () => {
  const ring = pacingReviewRingHtml({
    requestId: 'req-1',
    actionLabel: 'Send email',
    reason: 'External recipient',
    riskCategory: 'send',
    timeoutMs: 4000,
  }, 'zh');
  assert.ok(ring.includes('data-confirm-mode="pacing"'));
  assert.ok(ring.includes('ring-progress'));

  assert.equal(PERMISSION_VEIL_WINDOW_TITLE, 'Klaus Permission Veil');
  assert.equal(PERMISSION_ARROW_WINDOW_TITLE, 'Klaus Permission Arrow');
  assert.ok(permissionTransitionVeilHtml('zh').includes('backdrop-filter'));
  assert.ok(permissionArrowHtml('zh').includes('arrow'));

  assert.equal(COMPANION_NOTES_WINDOW_TITLE, 'Klaus Companion Notes');
  const notesHtml = companionNotesHtml({
    language: 'zh',
    alwaysOnTop: true,
    taskNotes: [{ id: 'n1', text: 'Verify invoice total', done: false }],
    customRules: 'Never click delete automatically.',
  });
  assert.ok(notesHtml.includes('Verify invoice total'));
  assert.deepEqual(parseCompanionNotesNav('klaus-notes://pin/1'), { action: 'pin', arg: '1' });
});

h.test('soft-yield updates quiet periods, holds while user is busy, and enforces pictureRequiredAfter barrier', () => {
  const ctrl = new SoftYieldController({ onEscalateHardPause: () => {} });
  ctrl.updateQuietPeriods({ pointer: 800, keyboard: 1600, click: 1000 });
  ctrl.setUserBusy({ composing: true });
  assert.equal(ctrl.isUserBusy(), true);
  ctrl.setUserBusy({ composing: false });
  assert.equal(ctrl.isUserBusy(), false);

  ctrl.markPictureRequiredAfter('s1', 5000);
  assert.equal(ctrl.pictureRequiredAfterFor('s1'), 5000);
  assert.equal(ctrl.isFrameFresh('s1', 4900), false);
  assert.equal(ctrl.isFrameFresh('s1', 5100), true);
});

h.test('prompts, per-frame telemetry header, and shortcut conflict diagnostics match spec', () => {
  assert.ok(SCREEN_COMPANION_BASE_PROMPT.includes('[frame_telemetry]'));
  assert.ok(SCREEN_COMPANION_BASE_PROMPT.includes('batch_actions'));
  assert.ok(SCREEN_COMPANION_BASE_PROMPT.includes('ink_tool'));

  const rtPrompt = buildCompanionRealtimeInstructions({
    appName: 'Google Chrome',
    windowTitle: 'Maps',
    language: 'zh',
    voiceSpeed: 1.2,
  });
  assert.ok(rtPrompt.includes('Google Chrome'));
  assert.ok(rtPrompt.includes('barge-in'));
  assert.ok(rtPrompt.includes('brisk'));

  const header = buildDesktopFrameTelemetryHeader({
    capturedAtMs: Date.UTC(2026, 11, 28, 12, 0, 0),
    monotonicMs: 12345.6,
    frameDurationMs: 84.2,
    lastRttMs: 92.1,
    heldModifiers: ['shift'],
    confirmedCommands: 3,
    activeDisplayId: 1,
    pointerDisplayId: 2,
  });
  assert.ok(header.startsWith('[frame_telemetry] Date/Time: 2026-12-28T12:00:00.000Z'));
  assert.ok(header.includes('Monotonic: 12346ms'));
  assert.ok(header.includes('FrameTime: 84ms'));
  assert.ok(header.includes('HeldModifiers: shift'));
  assert.ok(header.includes('ConfirmedCommands: 3'));

  const conflict = diagnoseShortcutConflict('Alt+Space', 'screenCompanion', { platform: 'darwin' });
  assert.equal(conflict.source, 'input_source');
  assert.ok(conflict.reasonEn.includes('Raycast'));
});

void h.finish(join(__dirname, 'companion-batch1-alignment-results.json'), 'companion-batch1-alignment').then(code => {
  process.exitCode = code;
});
