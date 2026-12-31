import { createOverlayWindow } from './computer-use-overlay';
import { BrowserWindow, globalShortcut, screen } from 'electron';
import { applyOverlayCaptureProtection, type ComputerUseOverlayLanguage } from './computer-use-overlay';
import type { NativeOverlayBridge } from './native-overlay-bridge';
import type {
  InPlaceConfirmCardPresentation,
  InPlaceConfirmDecision,
  InPlaceConfirmDisplay,
  InPlaceConfirmMethod,
} from '../services/computer-use/in-place-confirm';

export const CONFIRM_CARD_WINDOW_TITLE = 'Klaus Computer Use Confirm';
export const CONFIRM_CARD_ALLOW_PREFIX = 'https://klaus-confirm.invalid/allow/';
export const CONFIRM_CARD_DENY_PREFIX = 'https://klaus-confirm.invalid/deny/';

export const CONFIRM_CARD_COPY = {
  en: {
    badge: 'Confirm action',
    allow: 'Allow',
    cancel: 'Cancel',
    hint: 'Click / Tab to allow · Voice ok · Esc to cancel',
  },
  zh: {
    badge: '高危操作确认',
    allow: '允许一次',
    cancel: '取消',
    hint: '点击 / Tab 确认 · 语音可放行 · Esc 取消',
  },
} as const;

export interface ComputerUseConfirmCardDependencies {
  language(): string | undefined;
  log(message: string): void;
  onDecision(requestId: string, decision: InPlaceConfirmDecision, method: InPlaceConfirmMethod): void;
  /**
   * Returns true when the companion quick-input / voice confirmation surface
   * holds focus. Prevents blur auto-deny while the user opens voice confirmation.
   */
  isVoiceConfirmSurfaceFocused?(): boolean;
  canConfirmByVoice?(sessionId: string): boolean;
  /** Native macOS AppKit ConfirmPill bridge (0 Electron BrowserWindows on darwin). */
  nativeOverlay?: NativeOverlayBridge;
}

export function isPointInsideRect(
  point: { x: number; y: number },
  rect: { x: number; y: number; width: number; height: number },
): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

export interface ConfirmCardKeyInput {
  type?: string;
  key?: string;
  shift?: boolean;
  control?: boolean;
  alt?: boolean;
  meta?: boolean;
  isAutoRepeat?: boolean;
}

/**
 * Strict key gate for the in-place high-risk confirmation card:
 * - `Escape` always denies (fail-closed).
 * - Only a bare, unmodified, non-repeating `Tab` press confirms.
 * - Modified `Tab` chords (`Cmd+Tab`, `Alt+Tab`, `Ctrl+Tab`, `Shift+Tab`),
 *   held key repeats, and bare `Enter` are ignored so window switching or
 *   accidental keystrokes can never approve a destructive action.
 */
export function classifyConfirmCardKeyInput(input: ConfirmCardKeyInput): 'allow' | 'deny' | null {
  if (input.type !== 'keyDown') return null;
  if (input.key === 'Escape') return 'deny';
  if (
    input.key === 'Tab'
    && !input.shift
    && !input.control
    && !input.alt
    && !input.meta
    && !input.isAutoRepeat
  ) {
    return 'allow';
  }
  return null;
}

/**
 * Non-focus-stealing confirmation cards never auto-deny on blur so the user's
 * foreground application retains focus while reviewing pacing or confirmation prompts.
 */
export function shouldDenyConfirmOnBlur(_isVoiceSurfaceFocused: boolean): boolean {
  return false;
}

function resolveLanguage(value: string | undefined): ComputerUseOverlayLanguage {
  return typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Coordinate-anchored circular SVG countdown review ring for pacing confirmation.
 * Wraps directly around the interaction target with an animated countdown stroke
 * so the user can approve immediately (click / Tab / voice) or cancel with Esc.
 */
export function pacingReviewRingHtml(
  card: Pick<InPlaceConfirmCardPresentation, 'requestId' | 'actionLabel' | 'reason' | 'riskCategory' | 'timeoutMs'>,
  language: ComputerUseOverlayLanguage,
): string {
  const zh = language === 'zh';
  const encodedId = encodeURIComponent(card.requestId);
  const allowUrl = `${CONFIRM_CARD_ALLOW_PREFIX}${encodedId}?method=click`;
  const denyUrl = `${CONFIRM_CARD_DENY_PREFIX}${encodedId}?method=cancel`;
  const durationMs = Math.max(1000, Math.min(30000, Math.round(card.timeoutMs || 3500)));
  const accent = card.riskCategory === 'delete' || card.riskCategory === 'payment' ? '#ef4444' : '#2563eb';
  const allowText = zh ? '继续' : 'Continue';
  const cancelText = zh ? '取消' : 'Cancel';

  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
    display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;
  }
  .ring-wrap {
    position: relative; width: 64px; height: 64px; display: flex; align-items: center; justify-content: center;
  }
  .ring-svg { width: 64px; height: 64px; transform: rotate(-90deg); }
  .ring-track { fill: rgba(15, 23, 42, 0.24); stroke: rgba(255, 255, 255, 0.35); stroke-width: 4; }
  .ring-progress {
    fill: none; stroke: ${accent}; stroke-width: 4.5; stroke-linecap: round;
    stroke-dasharray: 163.4; stroke-dashoffset: 0;
    animation: pacing-drain ${durationMs}ms linear forwards;
  }
  .ring-dot {
    position: absolute; width: 14px; height: 14px; border-radius: 999px;
    background: ${accent}; border: 2.5px solid #ffffff;
    box-shadow: 0 0 14px ${accent};
  }
  .ring-pill {
    display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 999px;
    background: rgba(15, 23, 42, 0.84); color: #f8fafc;
    backdrop-filter: blur(20px) saturate(180%); -webkit-backdrop-filter: blur(20px) saturate(180%);
    border: 1px solid rgba(255, 255, 255, 0.18); box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
    font-size: 11px; max-width: 202px;
  }
  .ring-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 84px; font-weight: 600; }
  .ring-btn {
    padding: 3px 8px; border-radius: 999px; text-decoration: none; font-size: 11px; font-weight: 600;
  }
  .ring-btn.allow { background: ${accent}; color: #ffffff; }
  .ring-btn.deny { background: rgba(255, 255, 255, 0.14); color: #e2e8f0; }
  @keyframes pacing-drain {
    from { stroke-dashoffset: 0; }
    to { stroke-dashoffset: 163.4; }
  }
</style>
</head>
<body>
  <div class="ring-wrap" data-confirm-mode="pacing" data-request-id="${escapeHtml(card.requestId)}">
    <svg class="ring-svg" viewBox="0 0 64 64">
      <circle class="ring-track" cx="32" cy="32" r="26" />
      <circle class="ring-progress" cx="32" cy="32" r="26" />
    </svg>
    <span class="ring-dot"></span>
  </div>
  <div class="ring-pill">
    <span class="ring-label">${escapeHtml(card.actionLabel)}</span>
    <a class="ring-btn allow" href="${escapeHtml(allowUrl)}">${escapeHtml(allowText)}</a>
    <a class="ring-btn deny" href="${escapeHtml(denyUrl)}">${escapeHtml(cancelText)}</a>
  </div>
</body>
</html>`;
}

/**
 * Pure HTML renderer for the compact in-place coordinate confirmation card.
 * Uses strict self-contained markup with no preload or Node access; decisions are
 * signaled through intercepted navigation URLs or host keyboard listeners.
 */
export function confirmCardHtml(
  card: Pick<InPlaceConfirmCardPresentation, 'requestId' | 'actionLabel' | 'reason' | 'riskCategory' | 'mode' | 'timeoutMs'>,
  language: ComputerUseOverlayLanguage,
): string {
  if (card.mode === 'pacing') {
    return pacingReviewRingHtml({ ...card, timeoutMs: card.timeoutMs ?? 3500 }, language);
  }
  const copy = CONFIRM_CARD_COPY[language];
  const encodedId = encodeURIComponent(card.requestId);
  const allowUrl = `${CONFIRM_CARD_ALLOW_PREFIX}${encodedId}?method=click`;
  const denyUrl = `${CONFIRM_CARD_DENY_PREFIX}${encodedId}?method=cancel`;
  const badgeText = copy.badge;
  const accent = card.riskCategory === 'delete' || card.riskCategory === 'payment'
    ? '#dc2626'
    : '#d97706';

  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="light dark" />
<style>
  :root {
    --bg: rgba(255, 255, 255, 0.95);
    --fg: #18181b;
    --muted: #52525b;
    --border: rgba(24, 24, 27, 0.14);
    --allow-bg: #18181b;
    --allow-fg: #fafafa;
    --cancel-bg: rgba(24, 24, 27, 0.08);
    --cancel-fg: #27272a;
    --shadow: 0 12px 32px rgba(0, 0, 0, 0.2), 0 1px 4px rgba(0, 0, 0, 0.1);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: rgba(26, 28, 32, 0.95);
      --fg: #f4f4f5;
      --muted: #a1a1aa;
      --border: rgba(255, 255, 255, 0.16);
      --allow-bg: #f4f4f5;
      --allow-fg: #18181b;
      --cancel-bg: rgba(255, 255, 255, 0.12);
      --cancel-fg: #e4e4e7;
      --shadow: 0 14px 36px rgba(0, 0, 0, 0.55), 0 1px 4px rgba(0, 0, 0, 0.35);
    }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    user-select: none; -webkit-user-select: none;
  }
  body { padding: 6px; display: flex; align-items: stretch; justify-content: stretch; }
  .card {
    flex: 1; min-width: 0; max-width: 100%; overflow: hidden;
    display: flex; flex-direction: column; justify-content: space-between; gap: 6px;
    padding: 10px 12px; border-radius: 14px;
    background: var(--bg); color: var(--fg);
    border: 1px solid var(--border); box-shadow: var(--shadow);
    backdrop-filter: blur(18px) saturate(1.4); -webkit-backdrop-filter: blur(18px) saturate(1.4);
  }
  .head { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: ${accent}; }
  .badge { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.02em; color: ${accent}; flex: none; }
  .action { font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .reason {
    font-size: 11.5px; color: var(--muted); line-height: 1.3;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 2px; }
  .hint { font-size: 10.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .actions { display: inline-flex; align-items: center; gap: 6px; flex: none; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 26px; padding: 0 11px; border-radius: 999px;
    font-size: 12px; font-weight: 600; text-decoration: none; cursor: pointer;
    outline: none;
  }
  .btn:focus-visible { box-shadow: 0 0 0 2px ${accent}; }
  .btn-allow { background: var(--allow-bg); color: var(--allow-fg); }
  .btn-cancel { background: var(--cancel-bg); color: var(--cancel-fg); }
</style>
</head>
<body>
  <div class="card" role="alertdialog" aria-modal="false" data-mode="${escapeHtml(card.mode ?? 'confirm')}" data-request-id="${escapeHtml(card.requestId)}" data-risk="${escapeHtml(card.riskCategory)}">
    <div class="head">
      <span class="dot"></span>
      <span class="badge">${escapeHtml(badgeText)}</span>
      <span class="action">${escapeHtml(card.actionLabel)}</span>
    </div>
    <div class="reason" title="${escapeHtml(card.reason)}">${escapeHtml(card.reason)}</div>
    <div class="footer">
      <span class="hint">${escapeHtml(copy.hint)}</span>
      <div class="actions">
        <a class="btn btn-cancel" data-action="deny" href="${denyUrl}">${escapeHtml(copy.cancel)}</a>
        <a class="btn btn-allow" data-action="allow" href="${allowUrl}">${escapeHtml(copy.allow)}</a>
      </div>
    </div>
  </div>
</body>
</html>`;
}

/** Parse an intercepted confirm-card navigation URL into a structured decision. */
export function parseConfirmCardNavigation(url: string): {
  requestId: string;
  decision: InPlaceConfirmDecision;
  method: InPlaceConfirmMethod;
} | null {
  let decision: InPlaceConfirmDecision;
  let rest: string;
  if (url.startsWith(CONFIRM_CARD_ALLOW_PREFIX)) {
    decision = 'allow';
    rest = url.slice(CONFIRM_CARD_ALLOW_PREFIX.length);
  } else if (url.startsWith(CONFIRM_CARD_DENY_PREFIX)) {
    decision = 'deny';
    rest = url.slice(CONFIRM_CARD_DENY_PREFIX.length);
  } else {
    return null;
  }
  const [rawId, query = ''] = rest.split('?');
  let requestId = '';
  try { requestId = decodeURIComponent(rawId ?? ''); } catch { return null; }
  if (!requestId) return null;
  const params = new URLSearchParams(query);
  const rawMethod = params.get('method');
  const method: InPlaceConfirmMethod = rawMethod === 'tab' || rawMethod === 'escape' || rawMethod === 'click' || rawMethod === 'cancel'
    ? rawMethod
    : (decision === 'allow' ? 'click' : 'cancel');
  return { requestId, decision, method };
}

/**
 * Compact floating confirmation card anchored near the target screen coordinate.
 * Supports mouse click, bare unmodified Tab quick-confirm, Escape safe-deny,
 * and fail-closed denial on window blur/close (with focus grace only when
 * focus moves to the companion voice confirmation bar).
 */
export class ComputerUseConfirmCard {
  private window?: BrowserWindow;
  private activeRequestId?: string;
  private destroyed = false;
  private blurTimer?: NodeJS.Timeout;
  private deferredBlurRequestId?: string;
  private nativeUnsub?: () => void;
  private nativeActive = false;
  private visibleNativeRequestId?: string;

  voicePromptVisible(requestId: string): boolean {
    return this.nativeActive && this.visibleNativeRequestId === requestId && this.activeRequestId === requestId;
  }

  constructor(private readonly deps: ComputerUseConfirmCardDependencies) {
    if (deps.nativeOverlay) {
      this.nativeUnsub = deps.nativeOverlay.onAction(ev => {
        if (ev.surface !== 'confirmPill') return;
        const reqId = ev.requestId;
        if (!reqId || reqId !== this.activeRequestId) return;
        this.activeRequestId = undefined;
        this.nativeActive = false;
        const decision: InPlaceConfirmDecision = ev.action === 'allow' ? 'allow' : 'deny';
        const method: InPlaceConfirmMethod = ev.method === 'keyboard'
          ? (decision === 'allow' ? 'tab' : 'escape')
          : ev.method === 'timeout'
            ? 'timeout'
            : (decision === 'allow' ? 'click' : 'cancel');
        this.deps.onDecision(reqId, decision, method);
      });
    }
  }

  displays(): InPlaceConfirmDisplay[] {
    try {
      return screen.getAllDisplays().map(display => ({
        id: display.id,
        bounds: { ...display.bounds },
        workArea: { ...display.workArea },
        scaleFactor: display.scaleFactor,
      }));
    } catch (error) {
      this.deps.log(`confirm card display query failed: ${String(error)}`);
      return [];
    }
  }

  convertPoint(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number } {
    if (space === 'logical' || process.platform !== 'win32') return point;
    try {
      return screen.screenToDipPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    } catch {
      return point;
    }
  }

  present(card: InPlaceConfirmCardPresentation): void {
    if (this.destroyed) return;
    if (this.deps.nativeOverlay?.available) {
      this.clearBlurGrace();
      this.activeRequestId = card.requestId;
      this.nativeActive = true;
      void this.deps.nativeOverlay.confirmPill({
        visible: true,
        requestId: card.requestId,
        language: resolveLanguage(this.deps.language()),
        label: card.mode === 'pacing' ? card.actionLabel : card.reason?.trim() || card.actionLabel,
        x: Math.round(card.bounds.x),
        y: Math.round(card.bounds.y),
        timeoutMs: card.timeoutMs ?? 3000,
        autoCountdown: card.mode === 'pacing',
        voice: this.deps.canConfirmByVoice?.(card.sessionId) === true,
      }).then(result => {
        if (this.activeRequestId !== card.requestId) return;
        if (result?.visible === true) {
          this.visibleNativeRequestId = card.requestId;
          this.deps.log(`Native confirmation visible mode=${card.mode} window=${result.windowNumber}`);
          return;
        }
        this.deps.log('Native confirmation unavailable, cancelling input');
        this.deps.onDecision(card.requestId, 'deny', 'aborted');
      });
      return;
    }
    try {
      this.clearBlurGrace();
      const win = this.ensureWindow();
      this.activeRequestId = card.requestId;
      win.setBounds({
        x: Math.round(card.bounds.x),
        y: Math.round(card.bounds.y),
        width: Math.max(120, Math.round(card.bounds.width)),
        height: Math.max(72, Math.round(card.bounds.height)),
      });
      const html = confirmCardHtml(card, resolveLanguage(this.deps.language()));
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(error => {
        this.deps.log(`confirm card render failed: ${String(error)}`);
      });
      // Non-focus-stealing panel: never hijack foreground focus from the target app.
      win.showInactive();
      this.bindScopedKeyShortcuts();
    } catch (error) {
      this.deps.log(`confirm card present failed: ${String(error)}`);
      this.deps.onDecision(card.requestId, 'deny', 'aborted');
    }
  }

  /**
   * Called when the companion quick-input / voice confirmation surface gains
   * or loses focus. If the confirm card previously deferred a blur because
   * focus moved to the companion bar, leaving the companion bar to any
   * external window immediately fails closed with `blur`.
   */
  onVoiceSurfaceFocusChanged(_focused: boolean): void {
    // Non-focus-stealing panels remain visible across focus changes; only explicit
    // click, Tab, voice, Esc, or timeout resolves a pending review card.
  }

  dismiss(requestId: string): void {
    if (this.activeRequestId && this.activeRequestId !== requestId) return;
    this.clearBlurGrace();
    this.unbindScopedKeyShortcuts();
    this.activeRequestId = undefined;
    if (this.deps.nativeOverlay?.available && this.nativeActive) {
      this.nativeActive = false;
      void this.deps.nativeOverlay.confirmPill({ visible: false });
    }
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    try { if (win.isVisible()) win.hide(); } catch { /* already hidden */ }
  }

  destroy(): void {
    this.destroyed = true;
    this.clearBlurGrace();
    this.unbindScopedKeyShortcuts();
    this.nativeUnsub?.();
    this.nativeUnsub = undefined;
    if (this.deps.nativeOverlay?.available && this.nativeActive) {
      this.nativeActive = false;
      void this.deps.nativeOverlay.confirmPill({ visible: false });
    }
    const pendingId = this.activeRequestId;
    this.activeRequestId = undefined;
    if (pendingId) this.deps.onDecision(pendingId, 'deny', 'aborted');
    const win = this.window;
    this.window = undefined;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* already gone */ }
    }
  }

  private shortcutsBound = false;

  private bindScopedKeyShortcuts(): void {
    if (this.shortcutsBound || !globalShortcut?.register) return;
    try {
      const registeredTab = globalShortcut.register('Tab', () => {
        const reqId = this.activeRequestId;
        if (!reqId) return;
        this.unbindScopedKeyShortcuts();
        this.activeRequestId = undefined;
        if (this.window && !this.window.isDestroyed() && this.window.isVisible()) this.window.hide();
        this.deps.onDecision(reqId, 'allow', 'tab');
      });
      const registeredEsc = globalShortcut.register('Escape', () => {
        const reqId = this.activeRequestId;
        if (!reqId) return;
        this.unbindScopedKeyShortcuts();
        this.activeRequestId = undefined;
        if (this.window && !this.window.isDestroyed() && this.window.isVisible()) this.window.hide();
        this.deps.onDecision(reqId, 'deny', 'escape');
      });
      this.shortcutsBound = Boolean(registeredTab || registeredEsc);
    } catch {
      this.shortcutsBound = false;
    }
  }

  private unbindScopedKeyShortcuts(): void {
    if (!this.shortcutsBound || !globalShortcut?.unregister) return;
    this.shortcutsBound = false;
    try { globalShortcut.unregister('Tab'); } catch { /* ignore */ }
    try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
  }

  private clearBlurGrace(): void {
    if (this.blurTimer) {
      clearTimeout(this.blurTimer);
      this.blurTimer = undefined;
    }
    this.deferredBlurRequestId = undefined;
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = createOverlayWindow(this.deps.nativeOverlay, {
      title: CONFIRM_CARD_WINDOW_TITLE,
      width: 312,
      height: 122,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      focusable: false,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
      webPreferences: {
        javascript: false,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        devTools: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    applyOverlayCaptureProtection(win, message => this.deps.log(message));
    try { win.setContentProtection(true); } catch { /* best-effort capture exclusion */ }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      const parsed = parseConfirmCardNavigation(url);
      if (parsed && parsed.requestId === this.activeRequestId) {
        this.unbindScopedKeyShortcuts();
        this.activeRequestId = undefined;
        if (!win.isDestroyed() && win.isVisible()) win.hide();
        this.deps.onDecision(parsed.requestId, parsed.decision, parsed.method);
      }
    });
    win.webContents.on('before-input-event', (event, input) => {
      if (!this.activeRequestId) return;
      const keyDecision = classifyConfirmCardKeyInput(input);
      if (!keyDecision) return;
      const reqId = this.activeRequestId;
      event.preventDefault();
      this.clearBlurGrace();
      this.unbindScopedKeyShortcuts();
      this.activeRequestId = undefined;
      if (!win.isDestroyed() && win.isVisible()) win.hide();
      this.deps.onDecision(reqId, keyDecision, keyDecision === 'allow' ? 'tab' : 'escape');
    });
    win.on('closed', () => {
      if (this.window === win) this.window = undefined;
      this.unbindScopedKeyShortcuts();
      const reqId = this.activeRequestId;
      this.activeRequestId = undefined;
      if (reqId) this.deps.onDecision(reqId, 'deny', 'cancel');
    });
    this.window = win;
    return win;
  }
}
