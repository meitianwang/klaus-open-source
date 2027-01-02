import strict from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputerUseActionLedger } from '../main/services/computer-use/action-ledger';
import { ComputerUseConnector } from '../main/services/computer-use/connector';
import { ComputerUseDiagnosticsCollector } from '../main/services/computer-use/diagnostics-trace';
import { ComputerUsePolicyService } from '../main/services/computer-use/policy';
import {
  ScreenGuideService,
  normalizeForegroundBoundsToLogical,
  type ScreenGuideDisplay,
} from '../main/services/computer-use/screen-guide';
import { ComputerUseSessionArchive } from '../main/services/computer-use/session-archive';
import { ComputerUseTaskNotes, countNoteWords } from '../main/services/computer-use/task-notes';
import type { ComputerUseBackend, ComputerUseContext } from '../main/services/computer-use/types';
import { diagnosticsHudHtml } from '../main/app/computer-use-diagnostics-hud';
import { createComputerUseRuntime, shouldShowComputerUseBanner } from '../main/app/computer-use-runtime';
import { kvSet } from '../main/services/settings';
import { applySessionThinkingSelection } from '../main/services/session-store';
import { permissionCompanionHtml } from '../main/app/permission-companion-overlay';
import { ChannelRegistry } from '../main/ipc/registry';
import {
  QuickInputRuntime,
  computeQuickInputBounds,
  computeQuickInputFormSize,
  extractQuickInputOffset,
  shouldShowQuickInputInactive,
  type QuickInputCompanionState,
  type QuickInputPositionOffset,
} from '../main/app/quick-input';
import { KLAUS_COMMANDS } from '../contracts/keybindings-commands';
import { DesktopShortcuts, diagnoseShortcutConflict } from '../main/app/shortcuts';
import { buildSessionInit, companionThinkingLevelForSpeed } from '../main/services/session-init';
import { SystemPermissions } from '../main/services/system-permissions';
import {
  AFTER_TCC_RESTART_FLAG,
  TCC_RESTART_STATE_FILE,
  buildTccRelaunchArgs,
  consumeTccRestartState,
  hasAfterTccRestartFlag,
  saveTccRestartState,
} from '../main/services/tcc-restart-recovery';
import { Harness } from './harness';

const h = new Harness();
const roots: string[] = [];
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'klaus-cu-b3-'));
  roots.push(dir);
  return dir;
};

// 1. P1-3: Permission Companion + TCC Restart Recovery + Microphone Check
h.test('P1-3: permission companion HTML renders zh/en badges and restart/close actions', () => {
  const zhHtml = permissionCompanionHtml({
    screenRecording: 'denied',
    accessibility: 'granted',
    microphone: 'unknown',
    focusedKind: 'screenRecording',
    language: 'zh',
  });
  strict.match(zhHtml, /录屏与系统录音/);
  strict.match(zhHtml, /已授权/);
  strict.match(zhHtml, /klaus-perm-guide:\/\/restart/);
  strict.match(zhHtml, /klaus-perm-guide:\/\/close/);
  const enHtml = permissionCompanionHtml({
    screenRecording: 'unknown',
    accessibility: 'denied',
    microphone: 'granted',
    language: 'en',
  });
  strict.match(enHtml, /Screen &amp; System Audio Recording/);
  strict.match(enHtml, /Restart &amp; Resume|Restart & Resume/);
});

h.test('P1-3: TCC restart recovery persists once with 0o600 mode, strips duplicate flags/protocol URLs, and rejects expired state', () => {
  const root = tempRoot();
  const args = buildTccRelaunchArgs(['/App/Klaus', '--foo', AFTER_TCC_RESTART_FLAG, 'klaus://open/123', '--bar'], 'klaus');
  strict.deepEqual(args, ['--foo', '--bar', AFTER_TCC_RESTART_FLAG]);
  strict.equal(hasAfterTccRestartFlag(args), true);
  strict.equal(hasAfterTccRestartFlag(['/App/Klaus', '--foo']), false);

  saveTccRestartState(root, { sessionId: 'sess-tcc-1', pendingPermissions: ['screenRecording', 'accessibility', 'screenRecording'], now: 1_000_000 });
  const statePath = join(root, TCC_RESTART_STATE_FILE);
  strict.equal(existsSync(statePath), true);
  if (process.platform !== 'win32') {
    strict.equal(statSync(statePath).mode & 0o077, 0);
  }
  const first = consumeTccRestartState(root, 1_010_000);
  strict.deepEqual(first, {
    sessionId: 'sess-tcc-1',
    pendingPermissions: ['screenRecording', 'accessibility'],
    createdAt: 1_000_000,
  });
  strict.equal(existsSync(statePath), false);
  strict.equal(consumeTccRestartState(root, 1_010_001), undefined);

  // Expired entry (> 5 min) must be rejected cleanly.
  saveTccRestartState(root, { sessionId: 'sess-expired', pendingPermissions: ['screenRecording'], now: 1_000_000 });
  strict.equal(consumeTccRestartState(root, 1_000_000 + 6 * 60_000), undefined);
  strict.equal(existsSync(statePath), false);
});

h.test('P1-3: SystemPermissions reports microphone status and triggers companion guide only for Computer Use panes', async () => {
  const companionCalls: string[] = [];
  const opened: string[] = [];
  const perms = new SystemPermissions({
    platform: 'darwin',
    preferences: {
      isTrustedAccessibilityClient: () => false,
      getMediaAccessStatus: kind => (kind === 'microphone' ? 'granted' : 'denied'),
    },
    openExternal: async url => { opened.push(url); },
    fullDiskAccess: async () => 'granted',
    showCompanionGuide: kind => { companionCalls.push(kind); return true; },
  });
  const snap = await perms.check() as { permissions: Record<string, string> };
  strict.equal(snap.permissions.microphone, 'granted');
  strict.equal(snap.permissions.screenRecording, 'denied');
  await perms.open('screenRecording');
  await perms.open('location');
  strict.deepEqual(companionCalls, ['screenRecording']);
  strict.equal(opened.length, 2);
});

// 2. P1-5: Task Shared Notes + Safe Clear Completed (Protecting Active/Paused Tasks) + Connector Tools
h.test('P1-5: task notes clamp Latin and CJK word counts, enforce note caps, and clearCompleted preserves active/paused sessions', () => {
  const root = tempRoot();
  let nowMs = 10_000_000;
  const store = new ComputerUseTaskNotes(root, { now: () => nowMs });
  store.updateConfig({ maxWordsPerNote: 50, maxNotesPerTask: 2, retentionDays: 7 });
  strict.equal(countNoteWords('hello world 你好世界'), 6);

  const saved = store.upsert({
    sessionId: 'sess-active',
    title: 'Checkout plan',
    content: Array.from({ length: 60 }, (_, idx) => `word${idx + 1}`).join(' '),
    author: 'model',
  });
  strict.equal(saved.truncated, true);
  strict.equal(saved.note.wordCount, 50);

  store.upsert({ sessionId: 'sess-active', title: 'Note 2', content: 'second note', author: 'user' });
  store.upsert({ sessionId: 'sess-active', title: 'Note 3', content: 'evicts oldest', author: 'user' });
  strict.equal(store.list('sess-active').length, 2);

  store.upsert({ sessionId: 'sess-done', title: 'Old completed', content: 'done work', author: 'model' });
  const cleared = store.clearCompleted(new Set(['sess-active']));
  strict.equal(cleared.removedNotes, 1);
  strict.equal(cleared.keptNotes, 2);
  strict.equal(store.list('sess-done').length, 0);
  strict.equal(store.list('sess-active').length, 2);

  // Retention expiry removes stale notes automatically.
  nowMs += 8 * 24 * 60 * 60 * 1000;
  strict.equal(store.list('sess-active').length, 0);
});

h.test('P1-5: actionLedger.clearCompleted protects active sessions and summarizeTurnReceipt aggregates steps', () => {
  const root = tempRoot();
  const ledger = new ComputerUseActionLedger(root);
  ledger.record({ sessionId: 'sess-run', turnId: 't1', toolName: 'get_app_state', actionKind: 'observe', appSelector: 'bundle:com.apple.Safari', targetSummary: 'Safari', durationMs: 120, status: 'completed', undoHint: 'none' });
  ledger.record({ sessionId: 'sess-run', turnId: 't1', toolName: 'click', actionKind: 'pointer', appSelector: 'bundle:com.apple.Safari', targetSummary: 'element:#2', durationMs: 80, status: 'completed', undoHint: 'none' });
  ledger.record({ sessionId: 'sess-old', turnId: 't0', toolName: 'click', actionKind: 'pointer', appSelector: 'bundle:com.apple.Notes', targetSummary: 'element:#1', durationMs: 50, status: 'completed', undoHint: 'none' });

  const receipt = ledger.summarizeTurnReceipt('sess-run', 't1');
  strict.ok(receipt);
  strict.equal(receipt!.stepCount, 2);
  strict.equal(receipt!.totalDurationMs, 200);
  const actionReceipt = ledger.summarizeTurnReceipt('sess-run', 't1', true);
  strict.equal(actionReceipt?.stepCount, 1);
  strict.equal(actionReceipt?.steps[0]?.toolName, 'click');
  strict.equal(receipt!.appName, 'bundle:com.apple.Safari');

  const cleared = ledger.clearCompleted(new Set(['sess-run']));
  strict.equal(cleared.removedEntries, 1);
  strict.equal(cleared.keptEntries, 2);
  strict.equal(ledger.list({ sessionId: 'sess-old' }).length, 0);
  strict.equal(ledger.list({ sessionId: 'sess-run' }).length, 2);
});

h.test('P1-5: connector write_task_note and read_task_notes persist shared notes and inject once on observation', async () => {
  const root = tempRoot();
  const taskNotes = new ComputerUseTaskNotes(root);
  taskNotes.upsert({ sessionId: 'sess-n', title: 'User constraint', content: 'Do not send emails automatically', author: 'user' });
  const policy = new ComputerUsePolicyService({ configRoot: root, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  await policy.addAllowedApp({ app: 'Fixture' });
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'resolve' || req.method === 'activate') {
        return { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: 42 };
      }
      if (req.method === 'state') {
        return {
          app: { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: 42 },
          windowId: 10,
          bounds: { x: 0, y: 0, width: 800, height: 600 },
          screenshot: {
            data: '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==',
            mimeType: 'image/jpeg',
            width: 1,
            height: 1,
          },
          elements: [],
          truncated: false,
        };
      }
      return {};
    },
  };
  const connector = new ComputerUseConnector({
    policy,
    backend,
    taskNotes,
    saveScreenshot: () => '/tmp/fake.jpg',
  });
  connector.attachSession('sess-n');
  const ctx: ComputerUseContext = {
    sessionId: 'sess-n',
    turnId: 't1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };
  const firstObs = await connector.call('get_app_state', { app: 'Fixture' }, ctx);
  strict.match(String(firstObs.content[0]?.text), /User constraint/);
  strict.match(String(firstObs.content[0]?.text), /Do not send emails automatically/);

  const wrote = await connector.call('write_task_note', { title: 'Progress', content: 'Draft prepared' }, ctx);
  strict.match(String(wrote.content[0]?.text), /Progress/);

  const readBack = await connector.call('read_task_notes', {}, ctx);
  strict.match(String(readBack.content[0]?.text), /Draft prepared/);
  await connector.close();
});

// 3. P2-2 + P2-3 + P2-5 + Independent Screen Companion: Policy Workspace Options Persistence & Defaults
h.test('workspace policy defaults stay safe (archive/HUD/trace OFF, keepActiveOnHide/companionEnabled ON), ignores legacy onboarding key, and persists updates', async () => {
  const root = tempRoot();
  // Legacy config stores may still contain the retired onboarding_completed key; reading must ignore it cleanly.
  kvSet('computer_use.onboarding_completed', '1', root);
  const policy = new ComputerUsePolicyService({ configRoot: root, availability: () => ({ available: true }), enabledChanged: async () => {} });
  const initial = policy.get();
  strict.equal(initial.companionEnabled, true);
  strict.equal(initial.keepActiveOnHide, true);
  strict.equal(initial.reviewRecordingEnabled, false);
  strict.equal(initial.diagnosticsHudEnabled, false);
  strict.equal(initial.drawingTraceEnabled, false);
  strict.equal('onboardingCompleted' in initial, false);

  const updated = await policy.setWorkspaceOptions({
    companionEnabled: false,
    keepActiveOnHide: false,
    reviewRecordingEnabled: true,
    reviewRecordingDir: '/tmp/custom-archives',
    reviewRecordingRetentionMinutes: 120,
    reviewRecordingMaxMb: 500,
    diagnosticsHudEnabled: true,
    drawingTraceEnabled: true,
  });
  strict.equal(updated.settings.companionEnabled, false);
  strict.equal(updated.settings.keepActiveOnHide, false);
  strict.equal(updated.settings.reviewRecordingEnabled, true);
  strict.equal(updated.settings.reviewRecordingDir, '/tmp/custom-archives');
  strict.equal(updated.settings.reviewRecordingRetentionMinutes, 120);
  strict.equal(updated.settings.reviewRecordingMaxMb, 500);
  strict.equal(updated.settings.diagnosticsHudEnabled, true);
  strict.equal(updated.settings.drawingTraceEnabled, true);
  strict.equal('onboardingCompleted' in updated.settings, false);
});

// 4. P2-2: Opt-in Privacy-Filtered Session Review Archive
h.test('P2-2: session archive defaults OFF, redacts password managers/sensitive frames without writing pixels, and prunes old sessions while protecting active ones', () => {
  const root = tempRoot();
  let nowMs = 20_000_000;
  const archive = new ComputerUseSessionArchive(root, { now: () => nowMs });

  // Default OFF writes nothing.
  const offRes = archive.recordFrame({
    sessionId: 's1',
    source: 'app',
    appName: 'Notes',
    imageBase64: Buffer.from('pixels').toString('base64'),
  });
  strict.equal(offRes.saved, false);
  strict.equal(archive.listSessions().length, 0);

  archive.configure({ enabled: true, retentionMinutes: 10, maxMb: 25 });

  // Protected password manager must be redacted (no image file written).
  const blocked = archive.recordFrame({
    sessionId: 's1',
    source: 'app',
    appName: '1Password',
    bundleId: 'com.1password.1password',
    imageBase64: Buffer.from('secret-pixels').toString('base64'),
  });
  strict.equal(blocked.saved, false);
  strict.equal(blocked.redacted, true);

  // Regular app frame writes image file & timeline entry.
  const ok = archive.recordFrame({
    sessionId: 's1',
    source: 'app',
    appName: 'Notes',
    bundleId: 'com.apple.Notes',
    imageBase64: Buffer.from('normal-pixels').toString('base64'),
    mimeType: 'image/jpeg',
    width: 640,
    height: 480,
  });
  strict.equal(ok.saved, true);
  strict.equal(ok.redacted, false);
  strict.ok(ok.filePath && existsSync(ok.filePath));

  // Second session recorded, then advance clock past retention: active s1 stays, old s2 gets pruned.
  archive.recordFrame({
    sessionId: 's2',
    source: 'app',
    appName: 'Notes',
    imageBase64: Buffer.from('old-pixels').toString('base64'),
  });
  strict.equal(archive.listSessions().length, 2);
  nowMs += 20 * 60_000;
  const pruned = archive.prune(new Set(['s1']));
  strict.equal(pruned.removedSessions, 1);
  strict.deepEqual(archive.listSessions().map(s => s.sessionId), ['s1']);
});

// 5. P2-3: Diagnostics Collector + Drawing Trace + HUD HTML
h.test('P2-3: diagnostics collector tracks foreground, Secure Input, frame-gate hit rate, drawing trace persistence toggle, and HUD HTML', () => {
  const root = tempRoot();
  const diag = new ComputerUseDiagnosticsCollector(root);
  diag.recordForeground({ appName: 'Safari', secureInputActive: true, secureInputPid: 888 });
  diag.recordFrameGate(false);
  diag.recordFrameGate(true);
  diag.recordSoftYield('yielding:pointer');
  diag.recordDrawingTrace({ sessionId: 's1', kind: 'show', count: 2, summary: 'show desktop' });

  const tracePath = join(root, 'computer-use-diagnostics', 'drawing-traces.jsonl');
  strict.equal(existsSync(tracePath), false);

  diag.configure({ hudEnabled: true, drawingTraceEnabled: true });
  diag.recordDrawingTrace({ sessionId: 's1', kind: 'clear', count: 2, summary: 'clear desktop' });
  strict.equal(existsSync(tracePath), true);
  strict.match(readFileSync(tracePath, 'utf8'), /clear desktop/);

  const snap = diag.snapshot();
  strict.equal(snap.foregroundApp, 'Safari');
  strict.equal(snap.secureInputActive, true);
  strict.equal(snap.secureInputPid, 888);
  strict.equal(snap.frameGate.hitRatePct, 50);
  strict.equal(snap.softYieldState, 'yielding:pointer');

  const html = diagnosticsHudHtml(snap, 'zh');
  strict.match(html, /正在让行（指针移动）/);
  const idle = { ...snap, softYieldState: 'idle' };
  strict.match(diagnosticsHudHtml(idle, 'zh'), /id="diag-yield">待机</);
  strict.match(diagnosticsHudHtml(idle, 'en'), /id="diag-yield">idle</);
  strict.match(html, /Safari/);
  strict.match(html, /50%/);
  strict.match(html, /已锁定 \(PID 888\)/);
});

// 6. P2-4: Global Shortcut Conflict Detection & Safe Alternative Suggestions
h.test('P2-4: DesktopShortcuts detects registration conflict with safe alternatives and clears conflict on rebind', () => {
  const blockedKey = 'CommandOrControl+Shift+K';
  let currentKey = blockedKey;
  const registered = new Set<string>();
  const shortcuts = new DesktopShortcuts({
    shortcuts: {
      register: acc => {
        if (acc === blockedKey) return false;
        registered.add(acc);
        return true;
      },
      unregister: acc => { registered.delete(acc); },
    },
    read: setting => (setting === 'quick_input_shortcut' ? currentKey : ''),
    toggleMain: () => {},
    toggleQuickInput: () => {},
    toggleDesktopPet: () => {},
    toggleVoiceChat: () => {},
    log: () => {},
  });

  const failed = shortcuts.apply('quickInput');
  strict.equal(failed.active, null);
  strict.ok(failed.conflict);
  const conflict = failed.conflict!;
  strict.ok(conflict.suggestions.length >= 2);
  strict.equal(conflict.suggestions.includes(blockedKey), false);

  // Switch to one of the safe suggestions -> registers cleanly with no conflict.
  currentKey = conflict.suggestions[0]!;
  const fixed = shortcuts.apply('quickInput');
  strict.equal(fixed.active, currentKey);
  strict.equal(fixed.conflict, undefined);

  const direct = diagnoseShortcutConflict('CommandOrControl+Space', 'quickInput', { platform: 'darwin' });
  strict.equal(direct.source, 'spotlight');
  strict.equal(direct.suggestions.includes('CommandOrControl+Space'), false);
  strict.ok(direct.suggestions.length >= 2);
});

// 7. P2-5: Quick Input Drag Position Clamping & Keep-Active-On-Hide
h.test('P2-5: computeQuickInputBounds clamps saved drag offsets safely across screen resizes and negative secondary coordinates', () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const dragged = { x: 1200, y: 800, width: 680, height: 156 };
  const offset: QuickInputPositionOffset = extractQuickInputOffset(primary, dragged);
  strict.ok(offset.xRatio > 0.9 && offset.xRatio <= 1);

  // Moving to a smaller secondary monitor at negative x still stays strictly inside workArea.
  const secondary = { x: -1280, y: 0, width: 1280, height: 720 };
  const clamped = computeQuickInputBounds(secondary, { width: 680, height: 156 }, 'control-companion', offset);
  strict.ok(clamped.x >= secondary.x);
  strict.ok(clamped.x + clamped.width <= secondary.x + secondary.width);
  strict.ok(clamped.y >= secondary.y);
  strict.ok(clamped.y + clamped.height <= secondary.y + secondary.height);
});

h.test('P2-5: QuickInputRuntime hide honors keepActiveOnHide=true (no pause) vs keepActiveOnHide=false (pauses active control)', async () => {
  const pausedSessions: string[] = [];
  let companion: QuickInputCompanionState = {
    mode: 'control-companion',
    sessionId: 'sess-live',
    status: 'controlling',
    guideCount: 0,
    keepActiveOnHide: true,
  };
  let ownerId = 100;
  const fakeWindow = () => {
    const handlers = new Map<string, Array<() => void>>();
    const id = ++ownerId;
    let visible = false;
    return {
      isDestroyed: () => false,
      isVisible: () => visible,
      loadURL: async () => {},
      setBounds: () => {},
      getBounds: () => ({ x: 100, y: 100, width: 680, height: 156 }),
      show: () => { visible = true; },
      focus: () => {},
      hide: () => { visible = false; },
      destroy: () => {},
      on: (event: string, cb: () => void) => {
        const list = handlers.get(event) ?? [];
        list.push(cb);
        handlers.set(event, list);
      },
      webContents: {
        id,
        isDestroyed: () => false,
        on: () => {},
        once: () => {},
      },
    } as unknown as Electron.BrowserWindow;
  };
  const runtime = new QuickInputRuntime({
    createWindow: fakeWindow,
    pageUrl: 'http://127.0.0.1/quick-input.html',
    workArea: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
    language: () => 'zh',
    registerOwner: () => {},
    unregisterOwner: () => {},
    invalidateDelivery: () => {},
    attachVoiceOwner: () => {},
    detachVoiceOwner: async () => ({ complete: true }),
    deliverFocus: async () => {},
    companionState: () => companion,
    submitToMain: async () => {},
    onHidePauseRequested: sessionId => { pausedSessions.push(sessionId); },
    log: () => {},
  });

  await runtime.show();
  await runtime.hide();
  strict.deepEqual(pausedSessions, []);

  companion = { ...companion, keepActiveOnHide: false };
  await runtime.show();
  await runtime.hide();
  strict.deepEqual(pausedSessions, ['sess-live']);
  await runtime.shutdown();
});

// 8. Windows High-DPI Occlusion Normalization Note
h.test('Windows high-DPI occlusion: normalizeForegroundBoundsToLogical scales physical GetWindowRect bounds by monitor scaleFactor', () => {
  const displays: ScreenGuideDisplay[] = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
  ];
  // Physical rect covering logical (100, 100, 400, 300) at 1.5x scale -> (150, 150, 600, 450).
  const normalized = normalizeForegroundBoundsToLogical(
    { x: 150, y: 150, width: 600, height: 450 },
    displays,
    'physical',
  );
  strict.deepEqual(normalized, { x: 100, y: 100, width: 400, height: 300 });

  // Logical bounds pass through untouched.
  const logical = normalizeForegroundBoundsToLogical(
    { x: 150, y: 150, width: 600, height: 450 },
    displays,
    'logical',
  );
  strict.deepEqual(logical, { x: 150, y: 150, width: 600, height: 450 });

  // End-to-end ScreenGuideService occlusion detection with physical foreground bounds on 1.5x display:
  const guide = new ScreenGuideService({ displays: () => displays });
  guide.show('s-win', {
    annotations: [{ shape: 'rect', x: 200, y: 200, width: 100, height: 80 }],
  }, {
    kind: 'app',
    coordinateSpace: 'logical',
    snapshot: {
      app: { input: 'AppA', name: 'AppA', path: 'C:\\AppA.exe', bundleId: 'com.test.appa', pid: 101 },
      windowId: 11,
      bounds: { x: 0, y: 0, width: 1200, height: 800 },
      screenshot: { data: '', mimeType: 'image/jpeg', width: 1200, height: 800 },
      elements: [],
    },
  });
  // Unrelated window covering (150..750, 150..600) physical = (100..500, 100..400) logical overlaps the annotation at (200, 200)!
  const changed = guide.updateWindowOcclusion({
    windowId: 99,
    pid: 999,
    bundleId: 'com.test.other',
    bounds: { x: 150, y: 150, width: 600, height: 450 },
    coordinateSpace: 'physical',
  });
  strict.equal(changed, true);
  strict.equal(guide.list('s-win')[0]?.obscured, true);
  guide.destroy();
});

// 9. Screen Companion Independent Surface & Onboarding Removal Verification
h.test('Screen Companion works independently when Computer Use is OFF (read-only guides & openCompanion allowed, writes & privacy targets blocked, onboarding IPC removed)', async () => {
  const root = tempRoot();
  const registry = new ChannelRegistry();
  let openCompanionCalls = 0;
  const runtime = await createComputerUseRuntime(registry, {
    configRoot: root,
    currentTurn: () => 'turn1',
    pip: () => undefined,
    enabledChanged: async () => {},
    createRecorderWindow: () => { throw new Error('No GUI may be created by this fixture'); },
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    openCompanion: async () => { openCompanionCalls += 1; return { ok: true }; },
    log: () => {},
  });
  try {
    // Removed onboarding IPC channel must not be registered.
    strict.equal(registry.lookup('computer-use:onboarding:preview-guide'), undefined);

    const setEnabled = registry.lookup('settings:computer-use:set-enabled')!;
    const setWorkspace = registry.lookup('settings:computer-use:set-workspace-options')!;
    const openCompanion = registry.lookup('computer-use:open-companion')!;
    const controlState = registry.lookup('computer-use:control-state')!;

    // Case A: Computer Use OFF + Screen Companion ON -> companion opens and exposes only read-only companion MCP tools.
    await setEnabled({ role: 'main', senderId: 1, channel: 'settings:computer-use:set-enabled', args: [{ enabled: false }] });
    await setWorkspace({ role: 'main', senderId: 1, channel: 'settings:computer-use:set-workspace-options', args: [{ companionEnabled: true }] });
    const openRes = await openCompanion({ role: 'main', senderId: 1, channel: 'computer-use:open-companion', args: [] }) as { ok: boolean };
    strict.equal(openRes.ok, true);
    strict.equal(openCompanionCalls, 1);
    const stateA = await controlState({ role: 'main', senderId: 1, channel: 'computer-use:control-state', args: [] }) as { companionEnabled?: boolean };
    strict.equal(stateA.companionEnabled, true);

    // Case B: Computer Use OFF + Screen Companion OFF -> openCompanion refused and hostCapabilities empty.
    await setWorkspace({ role: 'main', senderId: 1, channel: 'settings:computer-use:set-workspace-options', args: [{ companionEnabled: false }] });
    const closedRes = await openCompanion({ role: 'main', senderId: 1, channel: 'computer-use:open-companion', args: [] }) as { ok: boolean; error?: string };
    strict.equal(closedRes.ok, false);
    strict.match(closedRes.error ?? '', /disabled/i);
    const capsOff = await runtime.hostCapabilities('sess-off');
    strict.deepEqual(capsOff, { mcpServers: [], runtimeCapabilityRoots: [] });
  } finally {
    await runtime.shutdown();
  }

  // Connector-level bidirectional check: enabled=false + companionEnabled=true allows get_desktop_screenshot & show_screen_guide while rejecting desktop_click and enforcing privacy guard!
  const validJpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
  const connRoot = tempRoot();
  const policy = new ComputerUsePolicyService({ configRoot: connRoot, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: false });
  await policy.setWorkspaceOptions({ companionEnabled: true });

  let servePrivateApp = false;
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'desktopState') {
        return {
          app: servePrivateApp
            ? { input: '1Password', name: '1Password', path: '/Applications/1Password.app', bundleId: 'com.1password.1password', pid: 500, windowTitle: 'Vault' }
            : { input: 'Safari', name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 310, windowTitle: 'Docs' },
          screenshot: { data: validJpeg, mimeType: 'image/jpeg', width: 1, height: 1 },
          virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
          displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
          sourceWidth: 1440,
          sourceHeight: 900,
          foregroundWindowId: 100,
          foregroundWindowBounds: { x: 0, y: 0, width: 1440, height: 900 },
          secureInputActive: false,
        };
      }
      return {};
    },
  };
  const guide = new ScreenGuideService({
    displays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
  });
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    screenGuide: guide,
    saveScreenshot: () => '/tmp/companion-only.jpg',
  });
  connector.attachSession('sess-comp');
  const ctx: ComputerUseContext = {
    sessionId: 'sess-comp',
    turnId: 't-comp',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'decline' }),
  };

  // Read-only desktop observation and screen guide succeed when only Screen Companion is enabled.
  const shot = await connector.call('get_desktop_screenshot', {}, ctx);
  strict.ok(shot);
  const guided = await connector.call('show_screen_guide', {
    annotations: [{ shape: 'rect', x: 0, y: 0, width: 1, height: 1, color: 'accent', label: 'Click here' }],
  }, ctx);
  strict.ok(guided);
  strict.equal(guide.list('sess-comp').length, 1);

  // Active desktop write actions MUST remain strictly blocked while Computer Use is OFF!
  await strict.rejects(
    () => connector.call('desktop_click', { x: 120, y: 120 }, ctx),
    /unavailable or disabled/i,
  );

  // Privacy guard STILL blocks password managers even in companion-only read-only mode!
  servePrivateApp = true;
  await strict.rejects(
    () => connector.call('get_desktop_screenshot', {}, ctx),
    /password|privacy|blocked/i,
  );

  // Turning Screen Companion OFF as well blocks show_screen_guide cleanly.
  await policy.setWorkspaceOptions({ companionEnabled: false });
  await strict.rejects(
    () => connector.call('show_screen_guide', {
      annotations: [{ shape: 'rect', x: 10, y: 10, width: 50, height: 50, color: 'accent' }],
    }, ctx),
    /disabled/i,
  );
  guide.destroy();
  await connector.close();
});

// 10. P2-3 Fixup Regression: Real connector calls propagate windowId, bounds, secureInputPid, and secureDesktopActive to diagnostics HUD
h.test('P2-3 fixup: connector desktop and app observations propagate windowId, bounds, secureInputPid, and clear stale PID on unlock', async () => {
  const root = tempRoot();
  const validJpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
  const diagnostics = new ComputerUseDiagnosticsCollector(root);
  const policy = new ComputerUsePolicyService({ configRoot: root, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  await policy.addAllowedApp({ app: 'Fixture' });

  let desktopCalls = 0;
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'resolve' || req.method === 'activate') {
        return { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: 42 };
      }
      if (req.method === 'desktopState') {
        desktopCalls += 1;
        return {
          app: { input: 'Safari', name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 310, windowTitle: 'Sign In' },
          screenshot: { data: validJpeg, mimeType: 'image/jpeg', width: 1, height: 1 },
          virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
          displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
          sourceWidth: 1440,
          sourceHeight: 900,
          foregroundWindowId: 777,
          foregroundWindowBounds: { x: 120, y: 90, width: 1024, height: 700 },
          secureInputActive: true,
          secureInputPid: 4321,
          secureDesktopActive: desktopCalls === 1,
        };
      }
      if (req.method === 'state') {
        return {
          app: { input: 'Fixture', name: 'Fixture', path: '/Applications/Fixture.app', bundleId: 'test.fixture', pid: 42, windowTitle: 'Editor' },
          windowId: 55,
          bounds: { x: 40, y: 60, width: 800, height: 500 },
          screenshot: { data: validJpeg, mimeType: 'image/jpeg', width: 1, height: 1 },
          elements: [],
          secureInputActive: false,
        };
      }
      return {};
    },
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    diagnostics,
    saveScreenshot: () => '/tmp/fake.jpg',
  });
  connector.attachSession('sess-diag');
  const ctx: ComputerUseContext = {
    sessionId: 'sess-diag',
    turnId: 't-diag',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept' }),
  };

  // Call 1: Secure Desktop active throws while still recording secureDesktopActive in diagnostics HUD.
  await strict.rejects(() => connector.call('get_desktop_screenshot', {}, ctx), /Secure Desktop/i);
  strict.equal(diagnostics.snapshot().secureDesktopActive, true);

  // Call 2: Normal desktop observation records windowId, bounds, secureInputPid, and resets secureDesktopActive.
  await connector.call('get_desktop_screenshot', {}, ctx);
  const desktopSnap = diagnostics.snapshot();
  strict.equal(desktopSnap.foregroundApp, 'Safari');
  strict.equal(desktopSnap.foregroundWindowId, 777);
  strict.deepEqual(desktopSnap.foregroundWindowBounds, { x: 120, y: 90, width: 1024, height: 700 });
  strict.equal(desktopSnap.secureInputActive, true);
  strict.equal(desktopSnap.secureInputPid, 4321);
  strict.equal(desktopSnap.secureDesktopActive, false);
  const hudDesktopHtml = diagnosticsHudHtml(desktopSnap, 'zh');
  strict.match(hudDesktopHtml, /120,90 1024×700/);
  strict.match(hudDesktopHtml, /已锁定 \(PID 4321\)/);

  // Subsequent app observation with Secure Input released must update bounds & windowId and clear stale PID.
  await connector.call('get_app_state', { app: 'Fixture' }, ctx);
  const appSnap = diagnostics.snapshot();
  strict.equal(appSnap.foregroundApp, 'Fixture');
  strict.equal(appSnap.foregroundWindowId, 55);
  strict.deepEqual(appSnap.foregroundWindowBounds, { x: 40, y: 60, width: 800, height: 500 });
  strict.equal(appSnap.secureInputActive, false);
  strict.equal(appSnap.secureInputPid, undefined);

  await connector.close();
});

// 11. Round 4 Alignment: P0-1/P0-2 isolated companion session init, open_app atomic tool, P1-1 batch steer preemption, P1-4 foreground context privacy filter, P0-3/P0-4/P1-5
h.test('Round 4 P0-1/P0-2: companion session init isolates role, tools, prompt and permissions while keeping ordinary sessions strict', async () => {
  const root = tempRoot();
  const prevConfigDir = process.env.KLAUS_CONFIG_DIR;
  process.env.KLAUS_CONFIG_DIR = root;
  try {
    const fakeAuth = {
      kind: 'available' as const,
      source: 'codex-subscription',
      selection: 'codex-subscription:gpt-5.3-codex',
      model: 'gpt-5.3-codex',
      provider: 'codex-subscription',
      config: { model: 'gpt-5.3-codex', provider: 'codex-subscription' },
    };
    const companionRes = buildSessionInit({
      rendererId: 'test',
      cwd: root,
      configRoot: root,
      resolvedAuth: fakeAuth as any,
      screenCompanion: true,
    });
    strict.equal(companionRes.ok, true);
    if (companionRes.ok) {
      const init = companionRes.init as any;
      strict.equal(init.sessionRole, 'companion');
      strict.deepEqual(init.dynamicTools, []);
      strict.ok(String(init.baseInstructions ?? '').includes('open_app'));
      strict.ok(Array.isArray(init.config?.allow) && init.config.allow.includes('mcp__computer-use__*'));
      strict.equal(init.inlineVisualizationDir, undefined);
    }

    const normalRes = buildSessionInit({
      rendererId: 'test',
      cwd: root,
      configRoot: root,
      resolvedAuth: fakeAuth as any,
      screenCompanion: false,
    });
    strict.equal(normalRes.ok, true);
    if (normalRes.ok) {
      const init = normalRes.init as any;
      strict.equal(init.sessionRole, undefined);
      strict.ok(!Array.isArray(init.config?.allow) || !init.config.allow.includes('mcp__computer-use__*'));
    }
  } finally {
    if (prevConfigDir === undefined) delete process.env.KLAUS_CONFIG_DIR;
    else process.env.KLAUS_CONFIG_DIR = prevConfigDir;
  }
});

h.test('Round 4 P0-2/P1-1/P1-4/P1-5: open_app resolves localized alias, batch_actions preempts on steer, foreground context filters private apps, and companion prefs persist', async () => {
  const root = tempRoot();
  const policy = new ComputerUsePolicyService({ configRoot: root, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  policy.markCompanionSession('sess-r4');

  // P1-5: companion settings defaults + persistence round-trip
  strict.equal(policy.get().companionModelSpeed, 'fast');
  strict.equal(policy.get().companionDefaultInput, 'voice');
  strict.equal(policy.get().companionAutoVoice, true);
  strict.equal(policy.get().companionSoundCue, true);
  strict.equal(policy.get().companionTtsSummary, false);
  strict.equal(policy.get().companionFocusLock, true);
  await policy.setWorkspaceOptions({
    companionModelSpeed: 'balanced',
    companionDefaultInput: 'text',
    companionAutoVoice: false,
    companionSoundCue: false,
    companionTtsSummary: true,
    companionFocusLock: false,
  });
  strict.equal(policy.get().companionModelSpeed, 'balanced');
  strict.equal(policy.get().companionDefaultInput, 'text');
  strict.equal(policy.get().companionAutoVoice, false);
  strict.equal(policy.get().companionSoundCue, false);
  strict.equal(policy.get().companionTtsSummary, true);
  strict.equal(policy.get().companionFocusLock, false);

  let desktopPrivate = false;
  let staleWindow = false;
  let ready = true;
  let observedAt = 0;
  let desktopClickCount = 0;
  let resolveQueries: string[] = [];
  const validJpeg = '/9j/4AAQSkZJRgABAgAAAQABAAD/2wBDABALChAYKDM9DAwOExo6PDcODRAYKDlFOA4RFh0zV1A+EhYlOERtZ00YIzdAUWhxXDFATldneXhlSFxfYnBkZ2P/wAALCAABAAEBAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/ACv/2Q==';
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'resolve') {
        const q = String((req.args as any)?.input ?? (req.args as any)?.query ?? (req.args as any)?.app ?? '');
        resolveQueries.push(q);
        if (/1password/i.test(q)) {
          return { input: q, name: '1Password', path: '/Applications/1Password.app', bundleId: 'com.1password.1password', pid: 901 };
        }
        if (/wechat/i.test(q)) {
          return { input: q, name: 'WeChat', path: '/Applications/WeChat.app', bundleId: 'com.tencent.xinWeChat', pid: 902 };
        }
        throw new Error(`Application not found: ${q}`);
      }
      if (req.method === 'activate') {
        return { ...(req.args as any)?.app, windowReady: ready };
      }
      if (req.method === 'foregroundWindow') {
        return desktopPrivate
          ? { appName: '1Password', bundleId: 'com.1password.1password', windowTitle: 'Vault', secureInputActive: false }
          : { appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Docs', secureInputActive: false };
      }
      if (req.method === 'desktopState') {
        observedAt = Number(req.args.waitTimestampMs);
        return {
          app: desktopPrivate
            ? { input: '1Password', name: '1Password', path: '/Applications/1Password.app', bundleId: 'com.1password.1password', pid: 901, windowTitle: 'Vault' }
            : staleWindow ? { input: 'Safari', name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 310, windowTitle: 'Docs' }
              : { input: 'WeChat', name: 'WeChat', path: '/Applications/WeChat.app', bundleId: 'com.tencent.xinWeChat', pid: 902 },
          screenshot: { data: validJpeg, mimeType: 'image/jpeg', width: 1, height: 1 },
          virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
          displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
          sourceWidth: 1440,
          sourceHeight: 900,
          secureInputActive: false,
        };
      }
      if (req.method === 'desktopAction') {
        desktopClickCount += 1;
        return { ok: true };
      }
      return {};
    },
  };

  let elicitCalls = 0;
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    saveScreenshot: () => '/tmp/r4-shot.jpg',
  });
  connector.attachSession('sess-r4');
  const compCtx: ComputerUseContext = {
    sessionId: 'sess-r4',
    turnId: 't-r4',
    signal: new AbortController().signal,
    elicit: async () => { elicitCalls += 1; return { action: 'decline' }; },
  };

  // P0-2: open_app resolves localized alias '微信' -> 'WeChat', skips invisible main-window elicit for companion session, succeeds!
  const openRes = await connector.call('open_app', { app: '微信' }, compCtx);
  strict.match(String(openRes.content[0]?.text ?? ''), /Opened and focused WeChat/i);
  strict.equal(elicitCalls, 0);
  strict.ok(resolveQueries.includes('WeChat'));
  strict.ok(observedAt > 0);
  staleWindow = true;
  const stale = await connector.call('open_app', { app: '微信' }, compCtx);
  strict.match(String(stale.content[0]?.text), /not available for observation/);
  strict.equal(stale.content.some(item => item.type === 'image'), false);
  ready = false;
  observedAt = 0;
  const opening = await connector.call('open_app', { app: '微信' }, compCtx);
  strict.match(String(opening.content[0]?.text), /no stable window/);
  strict.equal(observedAt, 0);
  ready = true;

  // P0-2 negative: companion session STILL refuses privacy-protected apps like 1Password!
  await strict.rejects(() => connector.call('open_app', { app: '1Password' }, compCtx), /password|privacy|protected/i);

  // P0-2 negative: ordinary non-companion session STILL triggers elicit and declines when user declines!
  connector.attachSession('sess-normal-r4');
  const normalCtx: ComputerUseContext = {
    sessionId: 'sess-normal-r4',
    turnId: 't-norm',
    signal: new AbortController().signal,
    elicit: async () => { elicitCalls += 1; return { action: 'decline' }; },
  };
  await strict.rejects(() => connector.call('open_app', { app: 'WeChat' }, normalCtx), /decline|denied/i);
  strict.equal(elicitCalls, 1);

  // P1-4: captureForegroundContext returns safe app and filters private apps
  const safeFg = await connector.captureForegroundContext();
  strict.equal(safeFg?.appName, 'Safari');
  strict.equal(safeFg?.windowTitle, 'Docs');
  desktopPrivate = true;
  const blockedFg = await connector.captureForegroundContext();
  strict.equal(blockedFg, undefined);
  desktopPrivate = false;

  // P1-1: preemptBatch stops in-flight desktop batch_actions cleanly with steer_preempted
  await connector.call('get_desktop_screenshot', {}, compCtx);
  desktopClickCount = 0;
  const batchPromise = connector.call('batch_actions', {
    mode: 'desktop',
    steps: [
      { action: 'desktop_click', x: 0, y: 0 },
      { action: 'wait', duration_ms: 800 },
      { action: 'desktop_click', x: 0, y: 0 },
    ],
  }, compCtx);
  setTimeout(() => { connector.preemptBatch('sess-r4', 't-r4'); }, 80);
  const batchRes = await batchPromise;
  strict.match(String(batchRes.content[0]?.text ?? ''), /steer_preempted/i);
  strict.equal(desktopClickCount, 1);

  // P0-3 & P0-4: compact island sizes and zero default Alt+Space collision between screenCompanion and desktopPet
  strict.equal(computeQuickInputFormSize({ form: 'collapsed' }).width, 452);
  const compCmd = KLAUS_COMMANDS.find(c => c.id === 'toggleScreenCompanion');
  const petCmd = KLAUS_COMMANDS.find(c => c.id === 'toggleDesktopPet');
  const compKey = compCmd?.platformDefaultKeybindings?.macOS?.[0]?.key ?? compCmd?.defaultKeybindings?.[0]?.key;
  const petKey = petCmd?.platformDefaultKeybindings?.macOS?.[0]?.key ?? petCmd?.defaultKeybindings?.[0]?.key;
  strict.equal(compKey, 'Alt+Space');
  strict.equal(petKey, 'Alt+Shift+Space');
  strict.notEqual(compKey, petKey);

  await connector.close();
});

h.test('Round 5 P0-1/P0-2/P1-1/P1-2/P1-4/P1-5: open_app records previousFocusApp for undo, 75% context rotation triggers via getSessionContextPercent, new turn clears stale receipt, focusLock keeps inactive, and fallback shortcuts avoid desktopPet', async () => {
  const root = tempRoot();
  const policy = new ComputerUsePolicyService({ configRoot: root, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  policy.markCompanionSession('sess-r5');

  const ledger = new ComputerUseActionLedger(root);
  const activatedApps: string[] = [];
  let fgMode: 'safari' | 'private' = 'safari';
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'resolve') {
        const q = String((req.args as any)?.input ?? '');
        if (/safari/i.test(q)) return { input: q, name: 'Safari', path: '/Applications/Safari.app', bundleId: 'com.apple.Safari', pid: 401 };
        if (/wechat/i.test(q)) return { input: q, name: 'WeChat', path: '/Applications/WeChat.app', bundleId: 'com.tencent.xinWeChat', pid: 402 };
        if (/notes/i.test(q)) return { input: q, name: 'Notes', path: '/Applications/Notes.app', bundleId: 'com.apple.Notes', pid: 403 };
        throw new Error(`Application not found: ${q}`);
      }
      if (req.method === 'activate') {
        const appObj = (req.args as any)?.app ?? {};
        activatedApps.push(String(appObj.bundleId ?? appObj.name ?? ''));
        return appObj;
      }
      if (req.method === 'foregroundWindow') {
        return fgMode === 'private'
          ? { appName: '1Password', bundleId: 'com.1password.1password', windowTitle: 'Vault', secureInputActive: false }
          : { appName: 'Safari', bundleId: 'com.apple.Safari', windowTitle: 'Docs', secureInputActive: false };
      }
      return {};
    },
  };

  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    saveScreenshot: () => '/tmp/r5-shot.jpg',
    onLedgerEntry: entry => { ledger.record(entry); },
  });
  connector.attachSession('sess-r5');
  const ctx: ComputerUseContext = {
    sessionId: 'sess-r5',
    turnId: 't-r5-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'decline' }),
  };

  // P1-2 positive: open_app captures Safari as previousFocusApp -> undoHint === 'restore_focus' -> restoreFocus activates Safari!
  await connector.call('open_app', { app: 'WeChat' }, ctx);
  const rows = ledger.list({ sessionId: 'sess-r5', limit: 1 });
  strict.equal(rows.length, 1);
  strict.equal(rows[0]!.toolName, 'open_app');
  strict.equal(rows[0]!.undoHint, 'restore_focus');
  strict.equal(rows[0]!.previousFocusApp, 'bundle:com.apple.Safari');
  const restored = await connector.restoreFocus('sess-r5', rows[0]!.previousFocusApp!);
  strict.equal(restored.ok, true);
  strict.equal(activatedApps[activatedApps.length - 1], 'com.apple.Safari');

  // P1-2 negative: when foreground app is a privacy-protected app (1Password), never record it as previousFocusApp.
  policy.markCompanionSession('sess-r5-priv');
  fgMode = 'private';
  const privLedger = new ComputerUseActionLedger(tempRoot());
  const privConnector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    saveScreenshot: () => '/tmp/r5-priv.jpg',
    onLedgerEntry: entry => { privLedger.record(entry); },
  });
  privConnector.attachSession('sess-r5-priv');
  await privConnector.call('open_app', { app: 'Notes' }, { ...ctx, sessionId: 'sess-r5-priv', turnId: 't-priv' });
  const privRows = privLedger.list({ sessionId: 'sess-r5-priv', limit: 1 });
  strict.equal(privRows[0]!.undoHint, 'none');
  strict.equal(privRows[0]!.previousFocusApp, undefined);
  await privConnector.close();
  await connector.close();

  // P1-4: shouldShowQuickInputInactive respects companionFocusLock (true => stays inactive, false => focuses).
  strict.equal(shouldShowQuickInputInactive({ inactive: true, isCompanion: true, companionFocusLock: true }), true);
  strict.equal(shouldShowQuickInputInactive({ inactive: true, isCompanion: true, companionFocusLock: undefined }), true);
  strict.equal(shouldShowQuickInputInactive({ inactive: true, isCompanion: true, companionFocusLock: false }), false);
  strict.equal(shouldShowQuickInputInactive({ inactive: false, isCompanion: true, companionFocusLock: true }), false);

  // P1-5: Screen Companion conflict suggestions never propose Alt+Shift+Space (macOS desktopPet default).
  const conflict = diagnoseShortcutConflict('Alt+Space', 'screenCompanion', { platform: 'darwin' });
  strict.ok(conflict.suggestions.length > 0);
  strict.ok(!conflict.suggestions.includes('Alt+Shift+Space'));

  // P0-1, P0-2, P1-1: createComputerUseRuntime tests (protectedSessions passed to onClearCompletedHistory,
  // real getSessionContextPercent 75% rotation, and new turn clearing stale receipt).
  const rtRoot = tempRoot();
  const registry = new ChannelRegistry();
  let mockContextPct = 60;
  const clearedProtectedSets: ReadonlySet<string>[] = [];
  const rt = await createComputerUseRuntime(registry, {
    configRoot: rtRoot,
    currentTurn: () => undefined,
    pip: () => undefined,
    enabledChanged: async () => {},
    createRecorderWindow: () => ({} as never),
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    onClearCompletedHistory: protectedIds => { clearedProtectedSets.push(new Set(protectedIds)); },
    getSessionContextPercent: async () => mockContextPct,
    log: () => {},
  });
  await rt.policy.setEnabled({ enabled: true });

  // Register companion session, complete turn at 60% (< 75%): receipt appears, NO rotation triggered.
  rt.registerCompanionSession('sess-rot');
  rt.observe([
    { type: 'stream_mode', sessionId: 'sess-rot', turnId: 'turn-1', mode: 'requesting' },
    { type: 'text_delta', sessionId: 'sess-rot', turnId: 'turn-1', text: 'Done opening app.' },
    { type: 'done', sessionId: 'sess-rot', turnId: 'turn-1' },
  ]);
  await new Promise(resolve => setTimeout(resolve, 25));
  strict.equal(rt.consumeContextResetNeeded('sess-rot'), false);
  const doneState = rt.controlState('sess-rot');
  strict.equal(doneState.mode, 'new-conversation');
  strict.equal(doneState.lastReceipt?.summaryText, 'Done opening app.');

  // P0-2: starting a new companion turn clears stale receipt immediately and never shows receipt alongside active controlling!
  rt.registerCompanionSession('sess-rot');
  const activeState = rt.controlState('sess-rot');
  strict.equal(activeState.mode, 'control-companion');
  strict.equal(activeState.lastReceipt, undefined);

  // P0-1: clearCompletedHistory passes active companion session in protectedSessions!
  const clearHandler = registry.lookup('computer-use:history:clear-completed');
  strict.ok(clearHandler);
  await clearHandler!({ role: 'main', senderId: 1, channel: 'computer-use:history:clear-completed', args: [] });
  strict.equal(clearedProtectedSets.length, 1);
  strict.equal(clearedProtectedSets[0]!.has('sess-rot'), true);

  // P1-1: finishing turn at 78% (>= 75%) marks session for context rotation (and consumes once)!
  mockContextPct = 78;
  rt.observe([
    { type: 'stream_mode', sessionId: 'sess-rot', turnId: 'turn-2', mode: 'requesting' },
    { type: 'done', sessionId: 'sess-rot', turnId: 'turn-2' },
  ]);
  await new Promise(resolve => setTimeout(resolve, 25));
  strict.equal(rt.consumeContextResetNeeded('sess-rot'), true);
  strict.equal(rt.consumeContextResetNeeded('sess-rot'), false);

  await rt.shutdown();
});

h.test('Screen Companion fast execution: single-island banner suppression, lowest reasoning effort, open_app inline frame sync, companion batch_actions without redundant screenshots, and pointer metadata', async () => {
  // 1. Single-island banner suppression & fallback when island hides
  strict.equal(shouldShowComputerUseBanner({ isCompanionSession: true, isCompanionIslandVisible: true }), false);
  strict.equal(shouldShowComputerUseBanner({ isCompanionSession: true, isCompanionIslandVisible: false }), true);
  strict.equal(shouldShowComputerUseBanner({ isCompanionSession: false, isCompanionIslandVisible: true }), true);

  // 2. Lowest reasoning effort mapping & buildSessionInit effort='none' for fast companion sessions
  strict.equal(companionThinkingLevelForSpeed('fast'), 'off');
  strict.equal(companionThinkingLevelForSpeed('balanced'), 'low');
  strict.equal(companionThinkingLevelForSpeed('deliberate'), 'medium');
  const root = tempRoot();
  const prevCfg = process.env.KLAUS_CONFIG_DIR;
  process.env.KLAUS_CONFIG_DIR = root;
  try {
    applySessionThinkingSelection('sess-fast-comp', 'off', root, undefined, { updateDefaults: false });
    const built = buildSessionInit({
      rendererId: 'sess-fast-comp',
      cwd: root,
      screenCompanion: true,
      configRoot: root,
      resolvedAuth: {
        kind: 'ready',
        source: 'codex',
        selection: 'codex:gpt-5.4',
        nativeThinkingLevel: 'high',
        supportsFastMode: true,
      } as any,
    });
    strict.equal(built.ok, true);
    if (built.ok) {
      const cfg = built.init.config as Record<string, unknown>;
      strict.equal(cfg.thinking, false);
      strict.equal(cfg.effort, 'none');
      strict.equal(cfg.fastMode, true);
      const prompt = String(built.init.baseInstructions ?? '');
      strict.match(prompt, /batch_actions/);
      strict.match(prompt, /open_app/);
      strict.match(prompt, /mouse cursor/i);
    }
  } finally {
    if (prevCfg === undefined) delete process.env.KLAUS_CONFIG_DIR;
    else process.env.KLAUS_CONFIG_DIR = prevCfg;
  }

  // 3. open_app inline frame + desktop snapshot sync -> immediate batch_actions without get_desktop_screenshot
  const cuRoot = tempRoot();
  const policy = new ComputerUsePolicyService({ configRoot: cuRoot, availability: () => ({ available: true }), enabledChanged: async () => {} });
  await policy.setEnabled({ enabled: true });
  policy.markCompanionSession('sess-fast-cu');
  const validJpeg = Buffer.from([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]).toString('base64');
  let desktopStateCalls = 0;
  let lastIncludeCursor: unknown;
  let currentApp = { input: 'Google Chrome', name: 'Google Chrome', path: '/Applications/Google Chrome.app', bundleId: 'com.google.Chrome', pid: 501, windowTitle: 'New Tab' };
  const actionsSent: string[] = [];
  const backend: ComputerUseBackend = {
    availability: () => ({ available: true }),
    close: async () => ({ complete: true }),
    request: async req => {
      if (req.method === 'resolve') return currentApp;
      if (req.method === 'activate') return currentApp;
      if (req.method === 'foregroundWindow') {
        return { appName: currentApp.name, bundleId: currentApp.bundleId, windowTitle: currentApp.windowTitle, secureInputActive: false };
      }
      if (req.method === 'desktopState') {
        desktopStateCalls += 1;
        lastIncludeCursor = (req.args as any)?.includeCursor;
        return {
          app: currentApp,
          screenshot: { data: validJpeg, mimeType: 'image/jpeg', width: 1, height: 1 },
          virtualBounds: { x: 0, y: 0, width: 1440, height: 900 },
          displays: [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, width: 1440, height: 900, scaleFactor: 2, isPrimary: true }],
          sourceWidth: 1440,
          sourceHeight: 900,
          pointer: { screenX: 420, screenY: 180, pixelX: 300, pixelY: 120, composited: lastIncludeCursor !== false },
          secureInputActive: false,
        };
      }
      if (req.method === 'desktopAction') {
        actionsSent.push(String((req.args as any)?.name ?? ''));
        return { ok: true };
      }
      return {};
    },
  };
  const connector = new ComputerUseConnector({
    policy,
    backend,
    desktopAvailable: true,
    saveScreenshot: () => '/tmp/fast-comp.jpg',
  });
  connector.attachSession('sess-fast-cu');
  const ctx: ComputerUseContext = {
    sessionId: 'sess-fast-cu',
    turnId: 'turn-fast-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'decline' }),
  };

  // open_app with default observe_after=true returns inline image + pointer + syncs desktop snapshot
  const openRes = await connector.call('open_app', { app: 'Google Chrome' }, ctx);
  strict.equal(desktopStateCalls, 1);
  strict.equal(lastIncludeCursor, true);
  strict.equal(openRes.content.some(c => c.type === 'image'), true);
  strict.match(String(openRes.content[0]?.text ?? ''), /Mouse cursor is at screenshot pixel \(300, 120\) \(rendered on image\)/);
  strict.equal((openRes.structuredContent as any)?.desktopSynced, true);

  // Immediately run desktop batch_actions (⌘T + paste + Return) WITHOUT calling get_desktop_screenshot first!
  const batchRes = await connector.call('batch_actions', {
    mode: 'desktop',
    steps: [
      { action: 'desktop_press_key', key: 'super+t' },
      { action: 'desktop_paste', text: '附近车管所' },
      { action: 'desktop_press_key', key: 'Return' },
    ],
  }, ctx);
  strict.deepEqual(actionsSent, ['press_key', 'paste', 'press_key']);
  strict.equal((batchRes.structuredContent as any)?.completedCount, 3);
  strict.equal((batchRes.structuredContent as any)?.desktopSynced, true);
  strict.equal(desktopStateCalls, 2);

  // Companion single-step desktop action omits the redundant screenshot nudge
  const singleRes = await connector.call('desktop_press_key', { key: 'Return' }, ctx);
  strict.equal(String(singleRes.content[0]?.text ?? ''), 'Applied desktop_press_key.');

  // Non-companion session preserves the screenshot reminder
  connector.attachSession('sess-normal-cu');
  const normalCtx: ComputerUseContext = {
    sessionId: 'sess-normal-cu',
    turnId: 'turn-norm-1',
    signal: new AbortController().signal,
    elicit: async () => ({ action: 'accept', content: { decision: 'session' } }),
  };
  await connector.call('get_desktop_screenshot', { include_cursor: false }, normalCtx);
  strict.equal(lastIncludeCursor, false);
  const normalSingle = await connector.call('desktop_press_key', { key: 'Return' }, normalCtx);
  strict.match(String(normalSingle.content[0]?.text ?? ''), /Call get_desktop_screenshot to observe the result/);

  // open_app with observe_after: false skips desktopState capture
  const beforeCalls = desktopStateCalls;
  const skipObsRes = await connector.call('open_app', { app: 'Google Chrome', observe_after: false }, ctx);
  strict.equal(desktopStateCalls, beforeCalls);
  strict.equal(skipObsRes.content.some(c => c.type === 'image'), false);

  await connector.close();
});

h.test('createComputerUseRuntime triggers enabledChanged only when master enabled or companionEnabled flags change', async () => {
  const rtRoot = tempRoot();
  const registry = new ChannelRegistry();
  let enabledChangedCalls = 0;
  const rt = await createComputerUseRuntime(registry, {
    configRoot: rtRoot,
    currentTurn: () => undefined,
    pip: () => undefined,
    enabledChanged: async () => { enabledChangedCalls += 1; },
    createRecorderWindow: () => ({} as never),
    registerRecorderOwner: () => {},
    unregisterRecorderOwner: () => {},
    recordingEnded: async () => {},
    log: () => {},
  });

  const setWorkspaceOptionsHandler = registry.lookup('settings:computer-use:set-workspace-options');
  const setEnabledHandler = registry.lookup('settings:computer-use:set-enabled');
  const resetOnboardingHandler = registry.lookup('computer-use:reset-onboarding-tcc');
  strict.ok(setWorkspaceOptionsHandler);
  strict.ok(setEnabledHandler);
  strict.ok(resetOnboardingHandler);

  const callWorkspaceOptions = (patch: Record<string, import('../main/ipc/contract').Json>) =>
    setWorkspaceOptionsHandler!({
      role: 'main',
      senderId: 1,
      channel: 'settings:computer-use:set-workspace-options',
      args: [patch],
    });
  const callSetEnabled = (enabled: boolean) =>
    setEnabledHandler!({
      role: 'main',
      senderId: 1,
      channel: 'settings:computer-use:set-enabled',
      args: [{ enabled }],
    });

  // Sub-option updates must not refresh MCP bindings or broadcast computer_use.enabled.
  await callWorkspaceOptions({ companionVoiceSpeed: 1.25 });
  await callWorkspaceOptions({ companionCaptureFps: 60, companionCursorStyle: 'cua' });
  await callWorkspaceOptions({ keepActiveOnHide: false, companionAutoVoice: false, companionDefaultInput: 'text' });
  await resetOnboardingHandler!({
    role: 'main',
    senderId: 1,
    channel: 'computer-use:reset-onboarding-tcc',
    args: [],
  });
  await new Promise(resolve => setTimeout(resolve, 15));
  strict.equal(enabledChangedCalls, 0);

  // Toggling companionEnabled off -> on triggers enabledChanged once per real transition, ignoring no-op repeats.
  await callWorkspaceOptions({ companionEnabled: false });
  await new Promise(resolve => setTimeout(resolve, 15));
  strict.equal(enabledChangedCalls, 1);

  await callWorkspaceOptions({ companionEnabled: false, companionVoiceSpeed: 1.1 });
  await new Promise(resolve => setTimeout(resolve, 15));
  strict.equal(enabledChangedCalls, 1);

  await callWorkspaceOptions({ companionEnabled: true });
  await new Promise(resolve => setTimeout(resolve, 15));
  strict.equal(enabledChangedCalls, 2);

  // Toggling Computer Use master enabled off -> on triggers enabledChanged once per real transition, ignoring no-op repeats.
  await callSetEnabled(false);
  strict.equal(enabledChangedCalls, 3);

  await callSetEnabled(false);
  strict.equal(enabledChangedCalls, 3);

  await callSetEnabled(true);
  strict.equal(enabledChangedCalls, 4);

  await rt.shutdown();
});

const resultDir = tempRoot();
void h.finish(join(resultDir, 'result.json'), 'computer-use-batch3')
  .then(code => {
    for (const dir of roots) rmSync(dir, { recursive: true, force: true });
    process.exitCode = code;
  });
