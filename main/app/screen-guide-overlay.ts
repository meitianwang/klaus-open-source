import { BrowserWindow, screen } from 'electron';
import {
  annotationVisualBounds,
  SCREEN_GUIDE_FADE_MS,
  type ScreenGuideAnnotation,
  type ScreenGuideColor,
  type ScreenGuideDisplay,
} from '../services/computer-use/screen-guide';
import type { Bounds } from '../services/computer-use/types';
import { configureClickThroughOverlay } from './computer-use-overlay';

/**
 * Window title registered in the macOS native click-through overlay allowlist
 * and pinned by the observation contract vectors.
 */
export const SCREEN_GUIDE_WINDOW_TITLE = 'Klaus Screen Guide';

export interface ScreenGuideOverlayDependencies {
  log(message: string): void;
  /** Called when displays are added, removed, or change scale/geometry so stale annotations clear. */
  onDisplayTopologyChanged?(): void;
}

const COLOR_TOKENS: Record<ScreenGuideColor, { stroke: string; fill: string; badge: string }> = {
  accent: { stroke: '#2563eb', fill: 'rgba(37, 99, 235, 0.14)', badge: '#2563eb' },
  warning: { stroke: '#d97706', fill: 'rgba(217, 119, 6, 0.16)', badge: '#d97706' },
  success: { stroke: '#16a34a', fill: 'rgba(22, 163, 74, 0.14)', badge: '#16a34a' },
  danger: { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.14)', badge: '#dc2626' },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function rectIntersects(a: Bounds, b: Bounds): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function clamp(value: number, min: number, max: number): number {
  if (min > max) return min;
  return Math.max(min, Math.min(max, value));
}

function num(value: number): string {
  return Number.isFinite(value) ? value.toFixed(1) : '0';
}

/** Partition global DIP annotations onto the displays whose bounds they intersect. */
export function partitionAnnotationsByDisplay(
  displays: readonly ScreenGuideDisplay[],
  annotations: readonly ScreenGuideAnnotation[],
): Map<number, ScreenGuideAnnotation[]> {
  const result = new Map<number, ScreenGuideAnnotation[]>();
  for (const display of displays) {
    const matched = annotations.filter(annotation => rectIntersects(annotationVisualBounds(annotation), display.bounds));
    if (matched.length > 0) result.set(display.id, matched);
  }
  return result;
}

/**
 * Render one display's click-through SVG+CSS screen guide document.
 * Runs with JavaScript disabled in the overlay window; fade-out is pure CSS.
 */
export function screenGuideOverlayHtml(
  displayBounds: Bounds,
  annotations: readonly ScreenGuideAnnotation[],
  nowMs: number,
): string {
  const width = Math.max(1, Math.round(displayBounds.width));
  const height = Math.max(1, Math.round(displayBounds.height));
  const svgParts: string[] = [];
  const labelParts: string[] = [];

  for (const item of annotations) {
    const tokens = COLOR_TOKENS[item.color] ?? COLOR_TOKENS.accent;
    const remainingMs = Math.max(0, item.expiresAtMs - nowMs);
    const fadeDurationMs = Math.min(SCREEN_GUIDE_FADE_MS, Math.max(100, remainingMs));
    const fadeDelayMs = Math.max(0, remainingMs - fadeDurationMs);
    const animStyle = `animation: guide-fade-out ${fadeDurationMs}ms ease-out ${fadeDelayMs}ms forwards;`;

    const lx = item.x - displayBounds.x;
    const ly = item.y - displayBounds.y;
    let anchorX = lx;
    let anchorY = ly;

    if (item.shape === 'circle') {
      const rx = Math.max(8, (item.width ?? 48) / 2);
      const ry = Math.max(8, (item.height ?? 48) / 2);
      svgParts.push(
        `<g class="guide-item" data-guide-id="${escapeHtml(item.id)}" style="${animStyle}">` +
          `<ellipse cx="${num(lx)}" cy="${num(ly)}" rx="${num(rx)}" ry="${num(ry)}" fill="${tokens.fill}" stroke="rgba(255,255,255,0.9)" stroke-width="6" />` +
          `<ellipse cx="${num(lx)}" cy="${num(ly)}" rx="${num(rx)}" ry="${num(ry)}" fill="none" stroke="${tokens.stroke}" stroke-width="3" />` +
        `</g>`,
      );
      anchorX = lx - rx;
      anchorY = ly - ry - 10;
    } else if (item.shape === 'rect') {
      const rw = Math.max(2, item.width ?? 48);
      const rh = Math.max(2, item.height ?? 32);
      svgParts.push(
        `<g class="guide-item" data-guide-id="${escapeHtml(item.id)}" style="${animStyle}">` +
          `<rect x="${num(lx)}" y="${num(ly)}" width="${num(rw)}" height="${num(rh)}" rx="8" ry="8" fill="${tokens.fill}" stroke="rgba(255,255,255,0.9)" stroke-width="6" />` +
          `<rect x="${num(lx)}" y="${num(ly)}" width="${num(rw)}" height="${num(rh)}" rx="8" ry="8" fill="none" stroke="${tokens.stroke}" stroke-width="3" />` +
        `</g>`,
      );
      anchorX = lx;
      anchorY = ly - 10;
    } else if (item.shape === 'arrow') {
      const ltx = (item.toX ?? item.x) - displayBounds.x;
      const lty = (item.toY ?? item.y) - displayBounds.y;
      const dx = ltx - lx;
      const dy = lty - ly;
      const len = Math.hypot(dx, dy);
      const ux = len > 0.001 ? dx / len : 1;
      const uy = len > 0.001 ? dy / len : 0;
      const headLen = Math.min(18, Math.max(10, len * 0.35));
      const headWidth = 7;
      const tipX = ltx;
      const tipY = lty;
      const baseX = ltx - ux * headLen;
      const baseY = lty - uy * headLen;
      const leftX = baseX - uy * headWidth;
      const leftY = baseY + ux * headWidth;
      const rightX = baseX + uy * headWidth;
      const rightY = baseY - ux * headWidth;
      const lineEndX = len > headLen ? baseX : ltx;
      const lineEndY = len > headLen ? baseY : lty;
      const points = `${num(tipX)},${num(tipY)} ${num(leftX)},${num(leftY)} ${num(rightX)},${num(rightY)}`;
      svgParts.push(
        `<g class="guide-item" data-guide-id="${escapeHtml(item.id)}" style="${animStyle}">` +
          `<line x1="${num(lx)}" y1="${num(ly)}" x2="${num(lineEndX)}" y2="${num(lineEndY)}" stroke="rgba(255,255,255,0.92)" stroke-width="7" stroke-linecap="round" />` +
          `<line x1="${num(lx)}" y1="${num(ly)}" x2="${num(lineEndX)}" y2="${num(lineEndY)}" stroke="${tokens.stroke}" stroke-width="3.5" stroke-linecap="round" />` +
          `<polygon points="${points}" fill="${tokens.stroke}" stroke="rgba(255,255,255,0.92)" stroke-width="1.5" stroke-linejoin="round" />` +
        `</g>`,
      );
      anchorX = lx;
      anchorY = ly - 10;
    }

    if (item.step !== undefined || item.label) {
      const clampedLeft = clamp(anchorX, 10, Math.max(10, width - 280));
      const clampedTop = anchorY < 42
        ? clamp(anchorY + 46, 10, Math.max(10, height - 42))
        : clamp(anchorY - 30, 10, Math.max(10, height - 42));
      const stepMarkup = item.step !== undefined
        ? `<span class="guide-step" style="background:${tokens.badge};">${item.step}</span>`
        : '';
      const textMarkup = item.label
        ? `<span class="guide-text">${escapeHtml(item.label)}</span>`
        : '';
      const badgeOnlyClass = !item.label ? ' guide-badge-only' : '';
      labelParts.push(
        `<div class="guide-tag${badgeOnlyClass}" data-guide-id="${escapeHtml(item.id)}" style="left:${num(clampedLeft)}px;top:${num(clampedTop)}px;border-color:${tokens.stroke};${animStyle}">` +
          `${stepMarkup}${textMarkup}` +
        `</div>`,
      );
    }
  }

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    -webkit-user-select: none; user-select: none; pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif;
  }
  svg.guide-canvas {
    position: fixed; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none;
  }
  .guide-tag {
    position: fixed; display: inline-flex; align-items: center; gap: 7px;
    max-width: 270px; padding: 5px 10px; border-radius: 999px;
    background: rgba(17, 20, 25, 0.88); color: #f8fafc;
    border: 1.5px solid #2563eb; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
    font-size: 12.5px; font-weight: 600; line-height: 1.3; pointer-events: none;
  }
  .guide-tag.guide-badge-only {
    padding: 2px; border: none; background: transparent; box-shadow: none;
  }
  .guide-step {
    flex: none; min-width: 22px; height: 22px; padding: 0 6px; border-radius: 999px;
    display: inline-flex; align-items: center; justify-content: center;
    color: #ffffff; font-size: 12px; font-weight: 700;
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.92);
  }
  .guide-text {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  @keyframes guide-fade-out {
    from { opacity: 1; }
    to { opacity: 0; }
  }
</style>
</head>
<body>
  <svg class="guide-canvas" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    ${svgParts.join('\n    ')}
  </svg>
  ${labelParts.join('\n  ')}
</body>
</html>`;
}

function guideWindowOptions(bounds: Bounds) {
  return {
    title: SCREEN_GUIDE_WINDOW_TITLE,
    x: Math.round(bounds.x),
    y: Math.round(bounds.y),
    width: Math.max(1, Math.round(bounds.width)),
    height: Math.max(1, Math.round(bounds.height)),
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
      javascript: false,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      devTools: false,
    },
  };
}

/**
 * Manages one click-through, non-activating full-display overlay window per active
 * display that holds at least one visual guide annotation. Unused displays stay hidden.
 */
export class ScreenGuideOverlay {
  private readonly windows = new Map<number, BrowserWindow>();
  private destroyed = false;
  private topologyBound = false;
  private readonly handleTopologyChange = (): void => {
    if (this.destroyed) return;
    this.destroyAllWindows();
    this.deps.onDisplayTopologyChanged?.();
  };
  private readonly handleMetricsChange = (_event: unknown, _display: unknown, changedMetrics?: string[]): void => {
    if (this.destroyed) return;
    if (Array.isArray(changedMetrics) && !changedMetrics.some(metric => metric === 'bounds' || metric === 'scaleFactor' || metric === 'rotation')) {
      return;
    }
    this.handleTopologyChange();
  };

  constructor(private readonly deps: ScreenGuideOverlayDependencies) {}

  get visibleWindowCount(): number {
    let count = 0;
    for (const window of this.windows.values()) {
      if (!window.isDestroyed() && window.isVisible()) count++;
    }
    return count;
  }

  /** Return all currently active displays in Electron DIP coordinates. */
  displays(): ScreenGuideDisplay[] {
    try {
      return screen.getAllDisplays().map(display => ({
        id: display.id,
        bounds: { ...display.bounds },
        scaleFactor: display.scaleFactor,
      }));
    } catch (error) {
      this.deps.log(`screen guide display query failed: ${String(error)}`);
      return [];
    }
  }

  /** Convert a point from physical or logical coordinates into Electron DIP coordinates. */
  convertPoint(point: { x: number; y: number }, space: 'logical' | 'physical'): { x: number; y: number } {
    if (space === 'logical' || process.platform !== 'win32') return point;
    try {
      return screen.screenToDipPoint({ x: Math.round(point.x), y: Math.round(point.y) });
    } catch (error) {
      this.deps.log(`screen guide DPI conversion failed: ${String(error)}`);
      return point;
    }
  }

  render(annotations: readonly ScreenGuideAnnotation[], nowMs: number = Date.now()): void {
    if (this.destroyed) return;
    this.bindTopologyListeners();
    if (annotations.length === 0) {
      this.hideAll();
      return;
    }
    try {
      const activeDisplays = this.displays();
      const byDisplay = partitionAnnotationsByDisplay(activeDisplays, annotations);
      const validIds = new Set(activeDisplays.map(display => display.id));

      for (const [displayId, window] of [...this.windows.entries()]) {
        if (!validIds.has(displayId) || window.isDestroyed()) {
          if (!window.isDestroyed()) { try { window.destroy(); } catch { /* already gone */ } }
          this.windows.delete(displayId);
        } else if (!byDisplay.has(displayId)) {
          try { if (window.isVisible()) window.hide(); }
          catch (error) { this.deps.log(`screen guide overlay hide failed: ${String(error)}`); }
        }
      }

      for (const display of activeDisplays) {
        const items = byDisplay.get(display.id);
        if (!items || items.length === 0) continue;
        const window = this.ensureWindow(display);
        const bounds = {
          x: Math.round(display.bounds.x),
          y: Math.round(display.bounds.y),
          width: Math.max(1, Math.round(display.bounds.width)),
          height: Math.max(1, Math.round(display.bounds.height)),
        };
        window.setBounds(bounds);
        const html = screenGuideOverlayHtml(display.bounds, items, nowMs);
        void window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        if (!window.isVisible()) window.showInactive();
      }
    } catch (error) {
      this.deps.log(`screen guide overlay render failed: ${String(error)}`);
    }
  }

  hideAll(): void {
    for (const window of this.windows.values()) {
      if (window.isDestroyed()) continue;
      try { if (window.isVisible()) window.hide(); }
      catch (error) { this.deps.log(`screen guide overlay hide failed: ${String(error)}`); }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.unbindTopologyListeners();
    this.destroyAllWindows();
  }

  private ensureWindow(display: ScreenGuideDisplay): BrowserWindow {
    let window = this.windows.get(display.id);
    if (window && window.isDestroyed()) {
      this.windows.delete(display.id);
      window = undefined;
    }
    if (!window) {
      window = new BrowserWindow(guideWindowOptions(display.bounds));
      configureClickThroughOverlay(window, message => this.deps.log(message));
      window.on('closed', () => {
        if (this.windows.get(display.id) === window) this.windows.delete(display.id);
      });
      this.windows.set(display.id, window);
    }
    return window;
  }

  private destroyAllWindows(): void {
    for (const window of this.windows.values()) {
      if (!window.isDestroyed()) {
        try { window.destroy(); } catch { /* already gone */ }
      }
    }
    this.windows.clear();
  }

  private bindTopologyListeners(): void {
    if (this.topologyBound || this.destroyed) return;
    try {
      screen.on('display-added', this.handleTopologyChange);
      screen.on('display-removed', this.handleTopologyChange);
      screen.on('display-metrics-changed', this.handleMetricsChange);
      this.topologyBound = true;
    } catch (error) {
      this.deps.log(`screen guide topology listener setup failed: ${String(error)}`);
    }
  }

  private unbindTopologyListeners(): void {
    if (!this.topologyBound) return;
    this.topologyBound = false;
    try {
      screen.removeListener('display-added', this.handleTopologyChange);
      screen.removeListener('display-removed', this.handleTopologyChange);
      screen.removeListener('display-metrics-changed', this.handleMetricsChange);
    } catch { /* screen unavailable during shutdown */ }
  }
}
