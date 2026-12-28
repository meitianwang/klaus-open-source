import { BrowserWindow, screen } from 'electron';
import type { Bounds } from '../services/computer-use/types';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';

/**
 * Window title registered in the macOS native click-through overlay allowlist
 * and pinned by the observation contract vectors.
 */
export const AI_CURSOR_WINDOW_TITLE = 'Klaus Computer Use Cursor';
export const AI_CURSOR_WINDOW_SIZE = 72;
export const AI_CURSOR_HOTSPOT_OFFSET_X = 24;
export const AI_CURSOR_HOTSPOT_OFFSET_Y = 20;

export interface AiCursorOverlayDependencies {
  log(message: string): void;
  /** Optional override for screen DIP conversion (used in tests). */
  convertPoint?(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number };
}

export interface AiCursorRenderState {
  phase: 'idle' | 'moving' | 'clicking' | 'dragging';
  button?: 'left' | 'right' | 'middle';
  rippleId: number;
}

/**
 * Compute logarithmic / ease-out trajectory waypoints between two DIP points.
 * Short distances take fewer steps; long distances use a smooth logarithmic
 * progression so cursor motion feels natural and legible without sluggishness.
 */
export function computeLogarithmicPointerPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  options?: { speedPtsPerSec?: number; maxSteps?: number },
): Array<{ x: number; y: number; delayMs: number }> {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist <= 2) {
    return [{ x: to.x, y: to.y, delayMs: 0 }];
  }
  const speed = Math.max(120, Math.min(6000, options?.speedPtsPerSec ?? 1600));
  const rawSteps = Math.round(4 + Math.log2(1 + dist / 40) * 3.5);
  const steps = Math.max(3, Math.min(options?.maxSteps ?? 16, rawSteps));
  const totalMs = Math.max(45, Math.min(380, Math.round((dist / speed) * 1000)));
  const stepDelayMs = Math.max(8, Math.round(totalMs / steps));
  const points: Array<{ x: number; y: number; delayMs: number }> = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    // Cubic ease-out for crisp landing on target.
    const eased = 1 - Math.pow(1 - t, 3);
    points.push({
      x: from.x + dx * eased,
      y: from.y + dy * eased,
      delayMs: i === steps ? 0 : stepDelayMs,
    });
  }
  return points;
}

/** Position the cursor overlay window so its SVG pointer tip lands exactly at `(x, y)`. */
export function computeCursorWindowBounds(tipDip: { x: number; y: number }): Bounds {
  return {
    x: Math.round(tipDip.x - AI_CURSOR_HOTSPOT_OFFSET_X),
    y: Math.round(tipDip.y - AI_CURSOR_HOTSPOT_OFFSET_Y),
    width: AI_CURSOR_WINDOW_SIZE,
    height: AI_CURSOR_WINDOW_SIZE,
  };
}

/**
 * Self-contained SVG+CSS document for the independent non-system AI visual cursor layer.
 * Loaded once into an isolated, sandboxed, click-through overlay window excluded from
 * OS screen capture, then updated in place via `window.__klausSetCursor` without
 * per-frame `loadURL` reloads.
 */
export function aiCursorOverlayHtml(state: AiCursorRenderState): string {
  const accent = state.button === 'right' ? '#d97706' : state.phase === 'dragging' ? '#16a34a' : '#2563eb';
  const showRipple = state.phase === 'clicking';
  const rippleSvg = showRipple
    ? `<circle id="cursor-ripple" class="cursor-ripple" data-ripple-id="${state.rippleId}" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="7" fill="none" stroke="${accent}" stroke-width="2.5" />`
    : `<circle id="cursor-ripple" class="cursor-ripple is-hidden" data-ripple-id="${state.rippleId}" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="7" fill="none" stroke="${accent}" stroke-width="2.5" />`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    pointer-events: none; user-select: none; -webkit-user-select: none;
  }
  svg.ai-cursor-svg { width: 100%; height: 100%; display: block; overflow: visible; }
  .cursor-halo {
    fill: ${accent}; opacity: 0.22;
    transform-origin: ${AI_CURSOR_HOTSPOT_OFFSET_X}px ${AI_CURSOR_HOTSPOT_OFFSET_Y}px;
    animation: ai-cursor-breathe 1.8s ease-in-out infinite;
  }
  .cursor-ripple {
    transform-origin: ${AI_CURSOR_HOTSPOT_OFFSET_X}px ${AI_CURSOR_HOTSPOT_OFFSET_Y}px;
    animation: ai-cursor-ripple 380ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  .cursor-ripple.is-hidden { display: none; animation: none; }
  @keyframes ai-cursor-breathe {
    0%, 100% { opacity: 0.16; transform: scale(0.92); }
    50% { opacity: 0.3; transform: scale(1.1); }
  }
  @keyframes ai-cursor-ripple {
    0% { opacity: 0.92; transform: scale(0.5); stroke-width: 3; }
    100% { opacity: 0; transform: scale(2.8); stroke-width: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cursor-halo, .cursor-ripple { animation: none !important; }
  }
</style>
</head>
<body>
  <svg id="ai-cursor-svg" class="ai-cursor-svg" data-phase="${state.phase}" data-ripple-id="${state.rippleId}" viewBox="0 0 ${AI_CURSOR_WINDOW_SIZE} ${AI_CURSOR_WINDOW_SIZE}" width="${AI_CURSOR_WINDOW_SIZE}" height="${AI_CURSOR_WINDOW_SIZE}" xmlns="http://www.w3.org/2000/svg">
    <circle id="cursor-halo" class="cursor-halo" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="9" />
    ${rippleSvg}
    <g transform="translate(${AI_CURSOR_HOTSPOT_OFFSET_X}, ${AI_CURSOR_HOTSPOT_OFFSET_Y})">
      <path id="cursor-arrow" d="M 0 0 L 0 21 L 5.6 15.8 L 9.8 24.4 L 13.2 22.8 L 9.0 14.3 L 16.2 14.3 Z"
        fill="${accent}" stroke="#ffffff" stroke-width="2" stroke-linejoin="round" />
      <circle id="cursor-badge" cx="15" cy="21" r="4" fill="#ffffff" stroke="${accent}" stroke-width="1.6" />
    </g>
  </svg>
  <script>
    window.__klausSetCursor = function(phase, button, rippleId) {
      var accent = button === 'right' ? '#d97706' : phase === 'dragging' ? '#16a34a' : '#2563eb';
      var svg = document.getElementById('ai-cursor-svg');
      var halo = document.getElementById('cursor-halo');
      var arrow = document.getElementById('cursor-arrow');
      var badge = document.getElementById('cursor-badge');
      var ripple = document.getElementById('cursor-ripple');
      if (svg) {
        svg.setAttribute('data-phase', String(phase));
        svg.setAttribute('data-ripple-id', String(rippleId));
      }
      if (halo) halo.style.fill = accent;
      if (arrow) arrow.setAttribute('fill', accent);
      if (badge) badge.setAttribute('stroke', accent);
      if (ripple) {
        ripple.setAttribute('stroke', accent);
        ripple.setAttribute('data-ripple-id', String(rippleId));
        if (phase === 'clicking') {
          ripple.classList.remove('is-hidden');
          ripple.style.animation = 'none';
          void ripple.getBoundingClientRect();
          ripple.style.animation = '';
        } else {
          ripple.classList.add('is-hidden');
        }
      }
    };
  </script>
</body>
</html>`;
}

/**
 * Independent, non-activating, click-through AI cursor overlay excluded from
 * screen captures on both macOS and Windows. Moves smoothly along a logarithmic
 * ease-out curve and emits click ripples at interaction targets.
 */
export class AiCursorOverlay {
  private window?: BrowserWindow;
  private windowReady = false;
  private destroyed = false;
  private position?: { x: number; y: number };
  private rippleCounter = 0;
  private lastVisualKey = '';
  private pendingVisualState?: AiCursorRenderState;
  private moveTimer?: NodeJS.Timeout;
  private hideTimer?: NodeJS.Timeout;

  constructor(private readonly deps: AiCursorOverlayDependencies) {}

  get visible(): boolean {
    return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  get currentPosition(): { x: number; y: number } | undefined {
    return this.position ? { ...this.position } : undefined;
  }

  /** Smoothly animate a drag gesture from `from` to `to` in the green `dragging` phase. */
  animateDrag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    options?: { space?: 'logical' | 'physical'; speedPtsPerSec?: number },
  ): void {
    if (this.destroyed) return;
    const space = options?.space ?? 'logical';
    const startDip = this.toDip(from, space);
    const endDip = this.toDip(to, space);
    this.cancelTimers();
    this.placeAndRender(startDip, 'dragging', 'left');
    const path = computeLogarithmicPointerPath(startDip, endDip, { speedPtsPerSec: options?.speedPtsPerSec });
    let idx = 0;
    const step = (): void => {
      if (this.destroyed) return;
      const wp = path[idx++];
      if (!wp) return;
      const isLast = idx >= path.length;
      this.placeAndRender({ x: wp.x, y: wp.y }, 'dragging', 'left');
      if (!isLast) {
        this.moveTimer = setTimeout(step, wp.delayMs);
        this.moveTimer.unref?.();
      } else {
        this.scheduleAutoHide();
      }
    };
    step();
  }

  /** Smoothly glide the independent AI cursor to `(x, y)` and optionally pulse a click ripple. */
  showAt(
    point: { x: number; y: number },
    options?: {
      space?: 'logical' | 'physical';
      phase?: AiCursorRenderState['phase'];
      button?: 'left' | 'right' | 'middle';
      speedPtsPerSec?: number;
    },
  ): void {
    if (this.destroyed) return;
    const tip = this.toDip(point, options?.space ?? 'logical');
    const phase = options?.phase ?? 'moving';
    const button = options?.button;
    this.cancelTimers();
    const start = this.position;
    if (!start || Math.hypot(tip.x - start.x, tip.y - start.y) <= 6) {
      this.placeAndRender(tip, phase, button);
      this.scheduleAutoHide();
      return;
    }
    const path = computeLogarithmicPointerPath(start, tip, { speedPtsPerSec: options?.speedPtsPerSec });
    let idx = 0;
    const step = (): void => {
      if (this.destroyed) return;
      const wp = path[idx++];
      if (!wp) return;
      const isLast = idx >= path.length;
      this.placeAndRender({ x: wp.x, y: wp.y }, isLast ? phase : 'moving', isLast ? button : undefined);
      if (!isLast) {
        this.moveTimer = setTimeout(step, wp.delayMs);
        this.moveTimer.unref?.();
      } else {
        this.scheduleAutoHide();
      }
    };
    step();
  }

  hide(): void {
    this.cancelTimers();
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    try { if (win.isVisible()) win.hide(); } catch { /* already hidden */ }
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelTimers();
    const win = this.window;
    this.window = undefined;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* already gone */ }
    }
  }

  private toDip(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number } {
    if (this.deps.convertPoint) return this.deps.convertPoint(point, space);
    if (space === 'logical' || process.platform !== 'win32') return point;
    try {
      return screen.screenToDipPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    } catch {
      return point;
    }
  }

  private placeAndRender(tip: { x: number; y: number }, phase: AiCursorRenderState['phase'], button?: 'left' | 'right' | 'middle'): void {
    try {
      const win = this.ensureWindow();
      this.position = { ...tip };
      const bounds = computeCursorWindowBounds(tip);
      win.setBounds(bounds);
      if (phase === 'clicking') this.rippleCounter++;
      const state: AiCursorRenderState = { phase, button, rippleId: this.rippleCounter };
      const visualKey = `${state.phase}:${state.button ?? ''}:${state.rippleId}`;
      if (visualKey !== this.lastVisualKey) {
        this.lastVisualKey = visualKey;
        this.applyVisualState(win, state);
      }
      if (!win.isVisible()) win.showInactive();
    } catch (error) {
      this.deps.log(`ai cursor overlay render failed: ${String(error)}`);
    }
  }

  private applyVisualState(win: BrowserWindow, state: AiCursorRenderState): void {
    if (!this.windowReady) {
      this.pendingVisualState = state;
      return;
    }
    const script = `window.__klausSetCursor && window.__klausSetCursor(${JSON.stringify(state.phase)}, ${JSON.stringify(state.button ?? '')}, ${Number(state.rippleId)})`;
    void win.webContents.executeJavaScript(script, true).catch(() => {});
  }

  private scheduleAutoHide(): void {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = setTimeout(() => { this.hide(); }, 4_500);
    this.hideTimer.unref?.();
  }

  private cancelTimers(): void {
    if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = undefined; }
    if (this.hideTimer) { clearTimeout(this.hideTimer); this.hideTimer = undefined; }
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      title: AI_CURSOR_WINDOW_TITLE,
      width: AI_CURSOR_WINDOW_SIZE,
      height: AI_CURSOR_WINDOW_SIZE,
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
        javascript: true,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        devTools: false,
      },
    });
    configureClickThroughOverlay(win, message => this.deps.log(message));
    applyOverlayCaptureProtection(win, message => this.deps.log(message));
    try { win.setContentProtection(true); } catch { /* best-effort capture exclusion on all platforms */ }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => { event.preventDefault(); });
    this.windowReady = false;
    win.webContents.once('did-finish-load', () => {
      if (this.destroyed || win.isDestroyed() || this.window !== win) return;
      this.windowReady = true;
      const pending = this.pendingVisualState;
      this.pendingVisualState = undefined;
      if (pending) this.applyVisualState(win, pending);
    });
    const initialHtml = aiCursorOverlayHtml({ phase: 'moving', rippleId: 0 });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(initialHtml)}`).catch(() => {});
    win.on('closed', () => {
      if (this.window === win) {
        this.window = undefined;
        this.windowReady = false;
        this.lastVisualKey = '';
      }
    });
    this.window = win;
    return win;
  }
}
