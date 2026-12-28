import { strict } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from './harness';
import { COMPANION_VEIL_PALETTE, companionScreenVeilHtml } from '../main/app/companion-screen-veil';
import { screenGuideOverlayHtml } from '../main/app/screen-guide-overlay';
import { desktopCanvasHtml } from '../main/app/desktop-canvas-windows';
import { aiCursorOverlayHtml } from '../main/app/ai-cursor-overlay';
import { confirmCardHtml, pacingReviewRingHtml, shouldDenyConfirmOnBlur } from '../main/app/computer-use-confirm-card';
import {
  computePermissionArrowBounds,
  parsePermissionCompanionNav,
  permissionArrowHtml,
  permissionCompanionHtml,
  permissionTransitionVeilHtml,
} from '../main/app/permission-companion-overlay';
import { ScreenGuideService } from '../main/services/computer-use/screen-guide';
import { ComputerUseTaskNotes } from '../main/services/computer-use/task-notes';
import { ComputerUseTaskLedger } from '../main/services/computer-use/task-ledger';
import { ComputerUseDiagnosticsCollector } from '../main/services/computer-use/diagnostics-trace';
import { ComputerUseSessionArchive } from '../main/services/computer-use/session-archive';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import type { ComputerUseBackend, ComputerUseContext, NativeRequest } from '../main/services/computer-use/types';

const h = new Harness();
const tempDir = mkdtempSync(join(tmpdir(), 'klaus-b3b-wiring-'));

function makePolicy(dir: string): ComputerUsePolicyService {
  return new ComputerUsePolicyService({
    configRoot: dir,
    availability: () => ({ available: true }),
    enabledChanged: async () => {},
  });
}

function makeCtx(sessionId: string, turnId: string): ComputerUseContext {
  const controller = new AbortController();
  return {
    sessionId,
    turnId,
    signal: controller.signal,
    elicit: async () => ({ action: 'accept', content: {} }),
  };
}

h.test('R2-06: companion veil palette distinguishes controlling, listening, paused, and guard accurately', () => {
  strict.ok(COMPANION_VEIL_PALETTE.controlling.primary.includes('16, 185, 129'), 'controlling is emerald green');
  strict.ok(COMPANION_VEIL_PALETTE.listening.primary.includes('6, 182, 212'), 'listening is cyan blue');
  strict.ok(COMPANION_VEIL_PALETTE.paused.primary.includes('245, 158, 11'), 'paused is amber');
  strict.ok(COMPANION_VEIL_PALETTE.guard.primary.includes('239, 68, 68'), 'guard is crimson');
  for (const phase of ['controlling', 'listening', 'paused', 'guard'] as const) {
    const html = companionScreenVeilHtml({ phase, style: 'glow' });
    strict.ok(html.includes(`data-phase="${phase}"`));
    strict.ok(html.includes(COMPANION_VEIL_PALETTE[phase].primary));
  }
});

h.test('R2-07 & R2-19: guide overlay parses Markdown, uses destination-out eraser, honors preserveOnInterrupt, and persists platter drag', () => {
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }];
  const service = new ScreenGuideService({ displays: () => displays, now: () => 10_000 });
  const anchor = {
    kind: 'desktop' as const,
    coordinateSpace: 'logical' as const,
    desktop: {
      screenshot: { width: 1440, height: 900 },
      virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
      source: { width: 1440, height: 900 },
    },
  };
  service.show('s-b3b', {
    persist: true,
    group_id: 'grp-ink',
    annotations: [
      { shape: 'platter', x: 100, y: 80, width: 260, height: 110, draggable: true, preserve_on_interrupt: true, label: '**Bold Title** with `inline_code` [[icon:check]]' },
      { shape: 'ink', ink_tool: 'pen5', x: 120, y: 240, points: [{ x: 120, y: 240 }, { x: 260, y: 260 }], color: '#0ea5e9' },
      { shape: 'ink', ink_tool: 'eraser', x: 160, y: 245, points: [{ x: 160, y: 245 }, { x: 220, y: 255 }], stroke_width: 18 },
    ],
  }, anchor);
  const items = service.list('s-b3b');
  strict.equal(items.length, 3);
  const html = screenGuideOverlayHtml(displays[0]!.bounds, items, 10_000);
  strict.ok(html.includes('<strong>Bold Title</strong>'), 'Markdown bold is rendered to <strong>');
  strict.ok(html.includes('<code class="guide-inline-code">inline_code</code>'), 'Markdown inline code is rendered to <code>');
  strict.equal(html.includes('**Bold Title**'), false, 'raw Markdown stars never leak into platter HTML');
  strict.ok(html.includes('destination-out'), 'eraser uses transparent destination-out compositing');
  strict.ok(html.includes('https://klaus-guide.invalid/move/'), 'draggable platter emits move-platter URI');

  const platterId = items[0]!.id;
  strict.equal(service.updatePlatterOffset(platterId, 44, -18), true);
  const movedNotice = service.consumeDismissalNotice('s-b3b');
  strict.ok(movedNotice?.includes('[screen_guide_platter_moved]'));

  const removedOnInterrupt = service.clearSession('s-b3b', { preserveInterrupt: true });
  strict.equal(removedOnInterrupt, 2);
  strict.equal(service.list('s-b3b').length, 1);
  strict.equal(service.list('s-b3b')[0]?.preserveOnInterrupt, true);

  const canvasHtml = desktopCanvasHtml({
    id: 'c1',
    title: 'Overlay Sketch',
    bounds: { x: 100, y: 100, width: 480, height: 320 },
    frosted: true,
    annotations: items,
  });
  strict.ok(canvasHtml.includes('backdrop-filter'), 'desktop canvas uses translucent glass');
  strict.ok(canvasHtml.includes('destination-out'), 'desktop canvas eraser uses destination-out');
});

h.test('R2-08 & R2-16: confirm card never denies on blur, renders aligned footer & guardian mode, and 5 AI cursor styles differ', () => {
  strict.equal(shouldDenyConfirmOnBlur(false), false);
  const zhHtml = confirmCardHtml({
    requestId: 'req-1',
    actionLabel: 'Click Send',
    reason: 'External send requires confirmation',
    riskCategory: 'send',
    timeoutMs: 12000,
    mode: 'guardian',
    guardianState: 'blocked',
  }, 'zh');
  strict.ok(zhHtml.includes('点击 / Tab 确认 · 语音可放行 · Esc 取消'));
  strict.ok(zhHtml.includes('data-mode="guardian"'));
  strict.ok(zhHtml.includes('data-guardian-state="blocked"'));
  const ringHtml = pacingReviewRingHtml({
    requestId: 'req-2',
    actionLabel: 'Confirm step',
    reason: 'Pacing pause',
    riskCategory: 'explicit',
    timeoutMs: 3000,
  }, 'zh');
  strict.ok(ringHtml.includes('hover') || ringHtml.includes('paused'));

  const styles = (['companion', 'system', 'black', 'cua', 'clickEffects'] as const).map(style => aiCursorOverlayHtml({
    phase: 'clicking',
    rippleId: 1,
    style,
  }));
  strict.equal(new Set(styles).size, 5, 'all 5 AI cursor styles render distinct markup');
});

h.test('R2-13 & R2-NEW-06: permission overlay computes dynamic arrow bounds, renders vibrancy cutout & drag-app URI', () => {
  const display = { x: 0, y: 0, width: 1440, height: 900 };
  const settings = { x: 120, y: 110, width: 720, height: 640 };
  const arrowA = computePermissionArrowBounds(display, { x: 1060, y: 44 }, settings, 'screenRecording');
  const arrowB = computePermissionArrowBounds(display, { x: 1060, y: 44 }, settings, 'microphone');
  strict.equal(arrowA.x, 852, 'arrow anchors strictly outside live System Settings right edge (840 + 12)');
  strict.ok(arrowB.y > arrowA.y, 'arrow vertical anchor shifts per focused permission row');
  strict.equal(parsePermissionCompanionNav('klaus-perm-guide://drag-app'), 'drag-app');
  strict.equal(parsePermissionCompanionNav('klaus-perm-guide://reveal-app'), 'reveal-app');

  const veilHtml = permissionTransitionVeilHtml('zh', 'screenRecording', settings, display);
  strict.ok(veilHtml.includes('data-vibrancy="under-window"'));
  strict.ok(veilHtml.includes('data-replicant-cutout="true"'));
  const cardHtml = permissionCompanionHtml({
    screenRecording: 'denied',
    accessibility: 'granted',
    microphone: 'granted',
    focusedKind: 'screenRecording',
    language: 'zh',
  });
  strict.ok(cardHtml.includes('draggable="true"'));
  strict.ok(cardHtml.includes('klaus-perm-guide://drag-app'));
  strict.ok(permissionArrowHtml('zh', 'accessibility').includes('辅助功能'));
});

h.test('R2-23, R2-NEW-04, R2-NEW-05 & R2-04: task notes toggleDone, Blossom policy knobs, hourly stats, and video archive audio hooks', async () => {
  const notes = new ComputerUseTaskNotes(join(tempDir, 'notes.json'));
  const created = notes.upsert({ sessionId: 's1', title: 'Checklist', content: 'Verify payment', author: 'model' });
  strict.equal(Boolean(created.note.done), false);
  const toggled = notes.toggleDone(created.note.id);
  strict.equal(toggled?.done, true);
  const notesReload = new ComputerUseTaskNotes(join(tempDir, 'notes.json'));
  strict.equal(notesReload.list('s1')[0]?.done, true, 'note done state persists on disk');

  const policy = makePolicy(tempDir);
  await policy.setWorkspaceOptions({
    companionBlossomBrightenMs: 180,
    companionBlossomDimMs: 640,
    companionWaveformFallSpeed: 0.85,
    companionCaptureFps: 10,
  });
  const saved = policy.get();
  strict.equal(saved.companionBlossomBrightenMs, 180);
  strict.equal(saved.companionBlossomDimMs, 640);
  strict.equal(saved.companionWaveformFallSpeed, 0.85);
  strict.equal(saved.companionCaptureFps, 10);

  const ledger = new ComputerUseTaskLedger(join(tempDir, 'ledger.sqlite3'));
  ledger.recordInputStat('clicks', 3);
  ledger.recordInputStat('batches', 2);
  ledger.recordInputStat('yields', 1);
  const stats = ledger.getHourlyStats(12);
  strict.ok(stats.length >= 1);
  strict.equal(stats[0]!.clicks, 3);
  strict.equal(stats[0]!.batches, 2);
  strict.equal(stats[0]!.yields, 1);
  ledger.clearHourlyStats();
  strict.equal(ledger.getHourlyStats(12).length, 0);
  ledger.close();

  const trace = new ComputerUseDiagnosticsCollector(tempDir);
  trace.recordVirtualInputRouting(true);
  strict.equal(trace.snapshot().virtualInputRoutingActive, true);

  let audioCalls = 0;
  let startCalls = 0;
  let frameCalls = 0;
  let stopCalls = 0;
  const archive = new ComputerUseSessionArchive(tempDir, {
    initialConfig: { enabled: true, directory: join(tempDir, 'recordings'), retentionMinutes: 60, maxMb: 50 },
    videoRecorder: {
      start: async () => { startCalls++; return { ok: true, path: join(tempDir, 'seg.mp4') }; },
      appendFrame: async () => { frameCalls++; return true; },
      appendAudio: async () => { audioCalls++; return true; },
      stop: async () => { stopCalls++; return { ok: true, path: join(tempDir, 'seg.mp4'), frameCount: frameCalls }; },
    },
  });
  archive.recordFrame({
    sessionId: 's-vid',
    source: 'desktop',
    imageBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
    width: 640,
    height: 360,
  });
  await new Promise(r => setTimeout(r, 30));
  const appended = await archive.appendVideoAudio('s-vid', Buffer.alloc(1600).toString('base64'), { sampleRate: 16000, channels: 1 });
  strict.equal(appended, true);
  await archive.stopVideoSegment('s-vid');
  strict.equal(startCalls, 1);
  strict.equal(frameCalls, 1);
  strict.equal(audioCalls, 1);
  strict.equal(stopCalls, 1);
});

h.test('R2-08 & R2-20: connector batch_actions supports pacing confirm step and injects selectedText', async () => {
  const pDir = mkdtempSync(join(tempDir, 'conn-'));
  const policy = makePolicy(pDir);
  await policy.setEnabled({ enabled: true });
  const confirmModes: string[] = [];
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    request: async (req: NativeRequest) => {
      if (req.method === 'desktopState') {
        return {
          app: { input: 'Notes', name: 'Notes', path: '/System/Applications/Notes.app', bundleId: 'com.apple.Notes', pid: 55 },
          screenshot: {
            data: Buffer.from([
              0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20,
              0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x00, 0x03, 0x11, 0x00, 0xff, 0xd9,
            ]).toString('base64'),
            mimeType: 'image/jpeg',
            width: 800,
            height: 600,
          },
          virtualBounds: { x: 0, y: 0, width: 800, height: 600 },
          displays: [{ id: 1, index: 0, bounds: { x: 0, y: 0, width: 800, height: 600 }, width: 800, height: 600, scaleFactor: 2, isPrimary: true, isPointerDisplay: true }],
          sourceWidth: 800,
          sourceHeight: 600,
          selectedText: 'Quarterly budget $12,400',
        };
      }
      if (req.method === 'desktopAction' || req.method === 'batchExecute') return { applied: true, completedCount: 1 };
      return { ok: true };
    },
    close: async () => ({ complete: true }),
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuideCoordinateSpace: 'logical',
    saveScreenshot: () => join(pDir, 'shot.jpg'),
    requestInPlaceConfirm: async opts => {
      confirmModes.push(opts.mode ?? 'confirm');
      return { requestId: 'r-pace', decision: 'allow', method: 'timeout' };
    },
  });

  const ctx = makeCtx('s-pace', 't-pace');
  connector.attachSession('s-pace');
  const obs = await connector.call('get_desktop_screenshot', {}, ctx);
  const obsText = obs.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text).join('\n');
  strict.ok(obsText.includes('[selected_text]'), 'selectedText from foreground app is injected into observation');
  strict.ok(obsText.includes('Quarterly budget $12,400'));

  const batch = await connector.call('batch_actions', {
    mode: 'desktop',
    steps: [
      { action: 'confirm', reason: 'Pause before submitting', countdown_ms: 2500, auto_approve: true },
      { action: 'wait', duration_ms: 10 },
    ],
    observe_after: false,
  }, ctx);
  strict.ok(batch.content.length > 0);
  strict.deepEqual(confirmModes, ['pacing'], 'batch_actions confirm step invokes pacing review ring');
  await connector.close();
});

h.test('R2-NEW-01: all 6 studio audio assets exist and are non-empty m4a files', () => {
  const dir = join(__dirname, '..', '..', 'frontend', 'assets', 'companion-audio');
  for (const name of ['start.m4a', 'end.m4a', 'confirm.m4a', 'pause.m4a', 'complete.m4a', 'dead-air.m4a']) {
    const file = join(dir, name);
    strict.equal(existsSync(file), true, `${name} exists`);
    strict.ok(readFileSync(file).length > 1000, `${name} has real encoded audio payload`);
  }
});

void h.finish(join(tempDir, 'result.json'), 'companion-batch3b-wiring').then(code => {
  rmSync(tempDir, { recursive: true, force: true });
  process.exit(code);
});
