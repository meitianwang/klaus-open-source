import { createOverlayWindow } from './computer-use-overlay';
import { BrowserWindow, screen } from 'electron';
import type { Bounds } from '../services/computer-use/types';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';
import type { NativeOverlayBridge } from './native-overlay-bridge';

/**
 * Window title registered in the macOS native click-through overlay allowlist
 * and pinned by the observation contract vectors.
 */
export const AI_CURSOR_WINDOW_TITLE = 'Klaus Computer Use Cursor';
export const AI_CURSOR_WINDOW_SIZE = 72;
export const AI_CURSOR_HOTSPOT_OFFSET_X = 24;
export const AI_CURSOR_HOTSPOT_OFFSET_Y = 20;

export type AiCursorStyle = 'companion' | 'system' | 'black' | 'cua' | 'clickEffects';
export const AI_CURSOR_STYLES: readonly AiCursorStyle[] = ['companion', 'system', 'black', 'cua', 'clickEffects'];

export interface AiCursorOverlayDependencies {
  log(message: string): void;
  /** Optional override for screen DIP conversion (used in tests). */
  convertPoint?(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number };
  /** Optional dynamic provider for the active cursor visual style. */
  style?(): AiCursorStyle;
  /** Native macOS AppKit/Metal overlay bridge (0 Electron BrowserWindows on darwin). */
  nativeOverlay?: NativeOverlayBridge;
}

export interface AiCursorRenderState {
  phase: 'idle' | 'moving' | 'clicking' | 'dragging';
  button?: 'left' | 'right' | 'middle';
  rippleId: number;
  style?: AiCursorStyle;
  tiltDeg?: number;
}

/**
 * Compute logarithmic / ease-out trajectory waypoints between two DIP points.
 * Short distances take fewer steps; long distances use a smooth logarithmic
 * progression so cursor motion feels natural and legible without sluggishness.
 */
export const POINTER_SPEED_PTS_PER_SEC = {
  fast: Infinity,
  balanced: 5200,
  deliberate: 2600,
} as const;

export function computeLogarithmicPointerPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  options?: { speedPtsPerSec?: number; maxSteps?: number; preset?: 'fast' | 'balanced' | 'deliberate' },
): Array<{ x: number; y: number; delayMs: number }> {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist <= 2 || options?.preset === 'fast' || options?.speedPtsPerSec === Infinity) {
    return [{ x: to.x, y: to.y, delayMs: 0 }];
  }
  const presetSpeed = options?.preset ? POINTER_SPEED_PTS_PER_SEC[options.preset] : undefined;
  const speed = Math.max(200, Math.min(10000, options?.speedPtsPerSec ?? presetSpeed ?? POINTER_SPEED_PTS_PER_SEC.balanced));
  const rawSteps = Math.round(3 + Math.log2(1 + dist / 60) * 2.5);
  const steps = Math.max(2, Math.min(options?.maxSteps ?? 12, rawSteps));
  const totalMs = Math.max(16, Math.min(260, Math.round((dist / speed) * 1000)));
  const stepDelayMs = Math.max(4, Math.round(totalMs / steps));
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

/**
 * Compute a smooth quadratic Bezier flight arc for departing from or returning to
 * the top Screen Companion island.
 */
export function computeBezierDeparturePath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  options?: { steps?: number; durationMs?: number },
): Array<{ x: number; y: number; delayMs: number; tiltDeg: number }> {
  const dist = Math.hypot(to.x - from.x, to.y - from.y);
  if (!Number.isFinite(dist) || dist <= 4) {
    return [{ x: to.x, y: to.y, delayMs: 0, tiltDeg: 0 }];
  }
  const steps = Math.max(6, Math.min(20, options?.steps ?? 14));
  const durationMs = Math.max(120, Math.min(360, options?.durationMs ?? 240));
  const delayMs = Math.max(8, Math.round(durationMs / steps));
  const midX = (from.x + to.x) / 2;
  const midY = (from.y + to.y) / 2;
  const arcOffset = Math.min(120, Math.max(40, dist * 0.28));
  const ctrlX = midX + (to.x >= from.x ? -arcOffset * 0.42 : arcOffset * 0.42);
  const ctrlY = midY - arcOffset * 0.78;
  const points: Array<{ x: number; y: number; delayMs: number; tiltDeg: number }> = [];
  let prevX = from.x;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const u = 1 - Math.pow(1 - t, 2.4);
    const inv = 1 - u;
    const x = inv * inv * from.x + 2 * inv * u * ctrlX + u * u * to.x;
    const y = inv * inv * from.y + 2 * inv * u * ctrlY + u * u * to.y;
    const vx = x - prevX;
    prevX = x;
    const tiltDeg = i === steps ? 0 : Math.max(-16, Math.min(16, Math.round(vx * 0.35 * 10) / 10));
    points.push({ x, y, delayMs: i === steps ? 0 : delayMs, tiltDeg });
  }
  return points;
}

function cursorBodySvg(style: AiCursorStyle, accent: string): string {
  if (style === 'clickEffects') {
    return `<g id="cursor-body" data-style="clickEffects">
      <circle cx="0" cy="0" r="10.5" fill="none" stroke="#f59e0b" stroke-width="2" stroke-opacity="0.72" />
      <circle cx="0" cy="0" r="5" fill="#f59e0b" stroke="#ffffff" stroke-width="1.8" />
    </g>`;
  }
  if (style === 'system') {
    return `<g id="cursor-body" data-style="system">
      <path id="cursor-arrow" d="M 0 0 L 0 20.5 L 5.2 15.6 L 9.0 23.8 L 12.1 22.4 L 8.3 14.2 L 15.2 14.2 Z"
        fill="#111827" stroke="#ffffff" stroke-width="2" stroke-linejoin="round" />
    </g>`;
  }
  if (style === 'black') {
    return `<g id="cursor-body" data-style="black">
      <path id="cursor-arrow" d="M 0 0 L 17.5 11.2 L 9.8 13.0 L 6.4 21.8 Z"
        fill="#050608" stroke="#f8fafc" stroke-width="2.1" stroke-linejoin="round" />
      <rect id="cursor-badge" x="11.5" y="15.5" width="7.2" height="7.2" rx="2" fill="#f59e0b" stroke="#050608" stroke-width="1.2" />
    </g>`;
  }
  if (style === 'cua') {
    return `<g id="cursor-body" data-style="cua">
      <circle cx="0" cy="0" r="10.5" fill="rgba(16,185,129,0.14)" stroke="#10b981" stroke-width="2" stroke-dasharray="4 2.5" />
      <line x1="-14" y1="0" x2="-4.5" y2="0" stroke="#10b981" stroke-width="2" stroke-linecap="round" />
      <line x1="4.5" y1="0" x2="14" y2="0" stroke="#10b981" stroke-width="2" stroke-linecap="round" />
      <line x1="0" y1="-14" x2="0" y2="-4.5" stroke="#10b981" stroke-width="2" stroke-linecap="round" />
      <line x1="0" y1="4.5" x2="0" y2="14" stroke="#10b981" stroke-width="2" stroke-linecap="round" />
      <circle id="cursor-badge" cx="0" cy="0" r="3.2" fill="#10b981" stroke="#ffffff" stroke-width="1.4" />
    </g>`;
  }
  return `<g id="cursor-body" data-style="companion">
    <defs>
      <linearGradient id="companion-grad" x1="0%" y1="0%" x2="100%" y2="100%">
        <stop offset="0%" stop-color="#06b6d4" />
        <stop offset="55%" stop-color="${accent}" />
        <stop offset="100%" stop-color="#6366f1" />
      </linearGradient>
    </defs>
    <path id="cursor-arrow" d="M 0 0 L 1.2 20.8 Q 2.2 21.8 4.0 20.0 L 7.4 16.4 L 11.4 24.0 Q 12.6 24.4 13.8 23.6 Q 14.8 22.8 14.2 21.6 L 10.4 14.4 L 16.8 13.6 Q 18.0 12.6 16.8 11.2 Z"
      fill="url(#companion-grad)" stroke="#ffffff" stroke-width="2.1" stroke-linejoin="round" />
    <circle id="cursor-badge" cx="16" cy="21" r="4.6" fill="#ffffff" stroke="#06b6d4" stroke-width="1.8" />
    <path d="M 16 18.4 L 16.8 20.2 L 18.6 21 L 16.8 21.8 L 16 23.6 L 15.2 21.8 L 13.4 21 L 15.2 20.2 Z" fill="#2563eb" />
  </g>`;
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
  const style: AiCursorStyle = state.style ?? 'companion';
  const tilt = Number.isFinite(state.tiltDeg) ? state.tiltDeg! : 0;
  const accent = state.button === 'right' ? '#d97706' : state.phase === 'dragging' ? '#16a34a' : '#2563eb';
  const showRipple = state.phase === 'clicking';
  const rippleClass = showRipple ? 'cursor-ripple' : 'cursor-ripple is-hidden';
  const rippleOuterClass = showRipple ? 'cursor-ripple-outer' : 'cursor-ripple-outer is-hidden';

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
  #ai-cursor-anchor {
    position: fixed; left: 0; top: 0;
    width: ${AI_CURSOR_WINDOW_SIZE}px; height: ${AI_CURSOR_WINDOW_SIZE}px;
    will-change: transform;
    pointer-events: none;
    overflow: visible;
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
  .cursor-ripple-outer {
    transform-origin: ${AI_CURSOR_HOTSPOT_OFFSET_X}px ${AI_CURSOR_HOTSPOT_OFFSET_Y}px;
    animation: ai-cursor-ripple-outer 480ms cubic-bezier(0.22, 1, 0.36, 1) 60ms forwards;
  }
  .cursor-ripple.is-hidden, .cursor-ripple-outer.is-hidden { display: none; animation: none; }
  #cursor-transform { transition: transform 60ms ease-out; }
  @keyframes ai-cursor-breathe {
    0%, 100% { opacity: 0.16; transform: scale(0.92); }
    50% { opacity: 0.3; transform: scale(1.1); }
  }
  @keyframes ai-cursor-ripple {
    0% { opacity: 0.92; transform: scale(0.5); stroke-width: 3; }
    100% { opacity: 0; transform: scale(2.8); stroke-width: 1; }
  }
  @keyframes ai-cursor-ripple-outer {
    0% { opacity: 0.65; transform: scale(0.65); stroke-width: 2; }
    100% { opacity: 0; transform: scale(3.5); stroke-width: 0.7; }
  }
  @media (prefers-reduced-motion: reduce) {
    .cursor-halo, .cursor-ripple, .cursor-ripple-outer { animation: none !important; }
  }
</style>
</head>
<body>
  <div id="ai-cursor-anchor" data-fullscreen-layer="true">
  <svg id="ai-cursor-svg" class="ai-cursor-svg" data-phase="${state.phase}" data-style="${style}" data-ripple-id="${state.rippleId}" viewBox="0 0 ${AI_CURSOR_WINDOW_SIZE} ${AI_CURSOR_WINDOW_SIZE}" width="${AI_CURSOR_WINDOW_SIZE}" height="${AI_CURSOR_WINDOW_SIZE}" xmlns="http://www.w3.org/2000/svg">
    <circle id="cursor-halo" class="cursor-halo" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="${style === 'clickEffects' ? 11 : 9}" />
    <circle id="cursor-ripple" class="${rippleClass}" data-ripple-id="${state.rippleId}" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="7" fill="none" stroke="${accent}" stroke-width="2.5" />
    <circle id="cursor-ripple-outer" class="${rippleOuterClass}" data-ripple-id="${state.rippleId}" cx="${AI_CURSOR_HOTSPOT_OFFSET_X}" cy="${AI_CURSOR_HOTSPOT_OFFSET_Y}" r="9" fill="none" stroke="${accent}" stroke-width="1.5" />
    <g id="cursor-transform" transform="translate(${AI_CURSOR_HOTSPOT_OFFSET_X}, ${AI_CURSOR_HOTSPOT_OFFSET_Y}) rotate(${tilt})">
      ${cursorBodySvg(style, accent)}
    </g>
  </svg>
  </div>
  <script>
    window.__klausMoveCursor = function(relX, relY) {
      var anchor = document.getElementById('ai-cursor-anchor');
      if (anchor) {
        anchor.style.transform = 'translate3d(' + Math.round(relX) + 'px,' + Math.round(relY) + 'px,0)';
      }
    };
    window.__klausSetCursor = function(phase, button, rippleId, tiltDeg) {
      var accent = button === 'right' ? '#d97706' : phase === 'dragging' ? '#16a34a' : '#2563eb';
      var svg = document.getElementById('ai-cursor-svg');
      var halo = document.getElementById('cursor-halo');
      var arrow = document.getElementById('cursor-arrow');
      var badge = document.getElementById('cursor-badge');
      var ripple = document.getElementById('cursor-ripple');
      var rippleOuter = document.getElementById('cursor-ripple-outer');
      var transformG = document.getElementById('cursor-transform');
      var curStyle = svg ? svg.getAttribute('data-style') : 'companion';
      if (svg) {
        svg.setAttribute('data-phase', String(phase));
        svg.setAttribute('data-ripple-id', String(rippleId));
      }
      if (transformG && typeof tiltDeg === 'number' && isFinite(tiltDeg)) {
        transformG.setAttribute('transform', 'translate(${AI_CURSOR_HOTSPOT_OFFSET_X}, ${AI_CURSOR_HOTSPOT_OFFSET_Y}) rotate(' + tiltDeg + ')');
      }
      if (halo) halo.style.fill = accent;
      if (arrow && curStyle === 'companion') arrow.setAttribute('fill', accent);
      if (badge) {
        if (curStyle === 'black' || curStyle === 'cua') badge.setAttribute('fill', accent);
        else badge.setAttribute('stroke', accent);
      }
      [ripple, rippleOuter].forEach(function(r) {
        if (!r) return;
        r.setAttribute('stroke', accent);
        r.setAttribute('data-ripple-id', String(rippleId));
        if (phase === 'clicking') {
          r.classList.remove('is-hidden');
          r.style.animation = 'none';
          void r.getBoundingClientRect();
          r.style.animation = '';
        } else {
          r.classList.add('is-hidden');
        }
      });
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
  private nativeVisible = false;
  private displayBounds: { x: number; y: number; width: number; height: number } = { x: 0, y: 0, width: 1440, height: 900 };
  private activeStyle: AiCursorStyle = 'companion';
  private rippleCounter = 0;
  private lastVisualKey = '';
  private pendingVisualState?: AiCursorRenderState;
  private pendingPosition?: { relX: number; relY: number };
  private moveTimer?: NodeJS.Timeout;
  private hideTimer?: NodeJS.Timeout;

  constructor(private readonly deps: AiCursorOverlayDependencies) {
    if (deps.style) this.activeStyle = deps.style();
  }

  get visible(): boolean {
    if (this.deps.nativeOverlay?.available) return this.nativeVisible;
    return Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  get currentPosition(): { x: number; y: number } | undefined {
    return this.position ? { ...this.position } : undefined;
  }

  get style(): AiCursorStyle {
    return this.deps.style ? this.deps.style() : this.activeStyle;
  }

  setStyle(style: AiCursorStyle): void {
    if (this.activeStyle === style) return;
    this.activeStyle = style;
    if (this.window && !this.window.isDestroyed()) {
      this.windowReady = false;
      this.lastVisualKey = '';
      const html = aiCursorOverlayHtml({ phase: 'idle', rippleId: this.rippleCounter, style });
      void this.window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {});
    }
  }

  /** Smoothly launch the AI cursor along a curved Bezier flight arc from the top island to the first target. */
  departFromIsland(
    islandOrigin: { x: number; y: number },
    target: { x: number; y: number },
    options?: {
      space?: 'logical' | 'physical';
      phase?: AiCursorRenderState['phase'];
      button?: 'left' | 'right' | 'middle';
      pointerSpeed?: 'slow' | 'medium' | 'fast';
    },
  ): void {
    if (this.destroyed) return;
    const space = options?.space ?? 'logical';
    const startDip = this.toDip(islandOrigin, space);
    const endDip = this.toDip(target, space);
    const phase = options?.phase ?? 'moving';
    this.cancelTimers();
    if (this.deps.nativeOverlay?.available) {
      this.position = { ...endDip };
      this.nativeVisible = true;
      void this.deps.nativeOverlay.pointer({
        visible: true,
        fromX: startDip.x,
        fromY: startDip.y,
        x: endDip.x,
        y: endDip.y,
        pointerSpeed: options?.pointerSpeed ?? 'medium',
        style: this.style,
        phase,
        ripple: phase === 'clicking',
      });
      this.scheduleAutoHide();
      return;
    }
    if (options?.pointerSpeed === 'fast') {
      this.placeAndRender(endDip, phase, options?.button, 0);
      this.scheduleAutoHide();
      return;
    }
    const durationMs = options?.pointerSpeed === 'slow' ? 240 : 120;
    const path = computeBezierDeparturePath(startDip, endDip, { durationMs });
    let idx = 0;
    const step = (): void => {
      if (this.destroyed) return;
      const wp = path[idx++];
      if (!wp) return;
      const isLast = idx >= path.length;
      this.placeAndRender({ x: wp.x, y: wp.y }, isLast ? phase : 'moving', isLast ? options?.button : undefined, wp.tiltDeg);
      if (!isLast) {
        this.moveTimer = setTimeout(step, wp.delayMs);
        this.moveTimer.unref?.();
      } else {
        this.scheduleAutoHide();
      }
    };
    step();
  }

  /** Fly the AI cursor gently back into the top island and hide upon arrival. */
  returnToIsland(islandOrigin: { x: number; y: number }): void {
    if (this.destroyed) return;
    const start = this.position;
    if (!start || !this.visible) {
      this.hide();
      return;
    }
    this.cancelTimers();
    if (this.deps.nativeOverlay?.available) {
      void this.deps.nativeOverlay.pointer({
        visible: true,
        fromX: start.x,
        fromY: start.y,
        x: islandOrigin.x,
        y: islandOrigin.y,
        pointerSpeed: 'medium',
        style: this.style,
        phase: 'moving',
      });
      this.moveTimer = setTimeout(() => this.hide(), 190);
      this.moveTimer.unref?.();
      return;
    }
    const path = computeBezierDeparturePath(start, islandOrigin, { steps: 10, durationMs: 180 });
    let idx = 0;
    const step = (): void => {
      if (this.destroyed) return;
      const wp = path[idx++];
      if (!wp) {
        this.hide();
        return;
      }
      const isLast = idx >= path.length;
      this.placeAndRender({ x: wp.x, y: wp.y }, 'moving', undefined, wp.tiltDeg);
      if (!isLast) {
        this.moveTimer = setTimeout(step, wp.delayMs);
        this.moveTimer.unref?.();
      } else {
        this.hide();
      }
    };
    step();
  }

  /** Smoothly animate a drag gesture from `from` to `to` in the green `dragging` phase. */
  animateDrag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    options?: { space?: 'logical' | 'physical'; speedPtsPerSec?: number; pointerSpeed?: 'slow' | 'medium' | 'fast' },
  ): void {
    if (this.destroyed) return;
    const space = options?.space ?? 'logical';
    const startDip = this.toDip(from, space);
    const endDip = this.toDip(to, space);
    this.cancelTimers();
    if (this.deps.nativeOverlay?.available) {
      this.position = { ...endDip };
      this.nativeVisible = true;
      void this.deps.nativeOverlay.pointer({
        visible: true,
        fromX: startDip.x,
        fromY: startDip.y,
        x: endDip.x,
        y: endDip.y,
        pointerSpeed: options?.pointerSpeed ?? 'medium',
        style: this.style,
        phase: 'dragging',
      });
      this.scheduleAutoHide();
      return;
    }
    if (options?.pointerSpeed === 'fast') {
      this.placeAndRender(endDip, 'dragging', 'left');
      this.scheduleAutoHide();
      return;
    }
    this.placeAndRender(startDip, 'dragging', 'left');
    const resolvedSpeed = options?.speedPtsPerSec ?? (options?.pointerSpeed === 'slow' ? 2600 : 5200);
    const path = computeLogarithmicPointerPath(startDip, endDip, { speedPtsPerSec: resolvedSpeed });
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
      pointerSpeed?: 'slow' | 'medium' | 'fast';
    },
  ): void {
    if (this.destroyed) return;
    const tip = this.toDip(point, options?.space ?? 'logical');
    const phase = options?.phase ?? 'moving';
    const button = options?.button;
    this.cancelTimers();
    const start = this.position;
    if (this.deps.nativeOverlay?.available) {
      this.position = { ...tip };
      this.nativeVisible = true;
      void this.deps.nativeOverlay.pointer({
        visible: true,
        ...(start ? { fromX: start.x, fromY: start.y } : {}),
        x: tip.x,
        y: tip.y,
        pointerSpeed: options?.pointerSpeed ?? 'medium',
        style: this.style,
        phase,
        ripple: phase === 'clicking',
      });
      this.scheduleAutoHide();
      return;
    }
    if (options?.pointerSpeed === 'fast' || !start || Math.hypot(tip.x - start.x, tip.y - start.y) <= 6) {
      this.placeAndRender(tip, phase, button);
      this.scheduleAutoHide();
      return;
    }
    const resolvedSpeed = options?.speedPtsPerSec ?? (options?.pointerSpeed === 'slow' ? 2600 : 5200);
    const path = computeLogarithmicPointerPath(start, tip, { speedPtsPerSec: resolvedSpeed });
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
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.pointer({ visible: false });
    }
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    try { if (win.isVisible()) win.hide(); } catch { /* already hidden */ }
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelTimers();
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.pointer({ visible: false });
    }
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

  private placeAndRender(
    tip: { x: number; y: number },
    phase: AiCursorRenderState['phase'],
    button?: 'left' | 'right' | 'middle',
    tiltDeg = 0,
  ): void {
    try {
      const desiredStyle = this.style;
      if (desiredStyle !== this.activeStyle) this.setStyle(desiredStyle);
      const targetDisplay = (() => {
        try {
          return screen.getDisplayNearestPoint({ x: Math.round(tip.x), y: Math.round(tip.y) }).bounds;
        } catch {
          return this.displayBounds;
        }
      })();
      const win = this.ensureWindow(targetDisplay);
      if (
        targetDisplay.x !== this.displayBounds.x
        || targetDisplay.y !== this.displayBounds.y
        || targetDisplay.width !== this.displayBounds.width
        || targetDisplay.height !== this.displayBounds.height
      ) {
        this.displayBounds = { ...targetDisplay };
        win.setBounds(this.displayBounds);
      }
      this.position = { ...tip };
      const localBounds = computeCursorWindowBounds(tip);
      const relX = localBounds.x - this.displayBounds.x;
      const relY = localBounds.y - this.displayBounds.y;
      this.applyPosition(win, relX, relY);
      if (phase === 'clicking') this.rippleCounter++;
      const state: AiCursorRenderState = { phase, button, rippleId: this.rippleCounter, style: this.activeStyle, tiltDeg };
      const visualKey = `${state.phase}:${state.button ?? ''}:${state.rippleId}:${state.style}:${Math.round(tiltDeg)}`;
      if (visualKey !== this.lastVisualKey) {
        this.lastVisualKey = visualKey;
        this.applyVisualState(win, state);
      }
      if (!win.isVisible()) win.showInactive();
    } catch (error) {
      this.deps.log(`ai cursor overlay render failed: ${String(error)}`);
    }
  }

  private applyPosition(win: BrowserWindow, relX: number, relY: number): void {
    if (!this.windowReady) {
      this.pendingPosition = { relX, relY };
      return;
    }
    const script = `window.__klausMoveCursor && window.__klausMoveCursor(${Math.round(relX)}, ${Math.round(relY)})`;
    void win.webContents.executeJavaScript(script, true).catch(() => {});
  }

  private applyVisualState(win: BrowserWindow, state: AiCursorRenderState): void {
    if (!this.windowReady) {
      this.pendingVisualState = state;
      return;
    }
    const script = `window.__klausSetCursor && window.__klausSetCursor(${JSON.stringify(state.phase)}, ${JSON.stringify(state.button ?? '')}, ${Number(state.rippleId)}, ${Number(state.tiltDeg ?? 0)})`;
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

  private ensureWindow(initialDisplay?: { x: number; y: number; width: number; height: number }): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const bounds = initialDisplay ?? (() => {
      try {
        return screen.getPrimaryDisplay().bounds;
      } catch {
        return { x: 0, y: 0, width: 1440, height: 900 };
      }
    })();
    this.displayBounds = { ...bounds };
    const win = createOverlayWindow(this.deps.nativeOverlay, {
      title: AI_CURSOR_WINDOW_TITLE,
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(AI_CURSOR_WINDOW_SIZE, Math.round(bounds.width)),
      height: Math.max(AI_CURSOR_WINDOW_SIZE, Math.round(bounds.height)),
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
      enableLargerThanScreen: true,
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
    win.webContents.on('did-finish-load', () => {
      if (this.destroyed || win.isDestroyed() || this.window !== win) return;
      this.windowReady = true;
      const pendingPos = this.pendingPosition;
      this.pendingPosition = undefined;
      if (pendingPos) this.applyPosition(win, pendingPos.relX, pendingPos.relY);
      const pending = this.pendingVisualState;
      this.pendingVisualState = undefined;
      if (pending) this.applyVisualState(win, pending);
    });
    const initialHtml = aiCursorOverlayHtml({ phase: 'moving', rippleId: 0, style: this.activeStyle });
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
