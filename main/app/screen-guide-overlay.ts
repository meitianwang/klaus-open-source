import { BrowserWindow, screen } from 'electron';
import {
  annotationVisualBounds,
  SCREEN_GUIDE_FADE_MS,
  type ScreenGuideAnnotation,
  type ScreenGuideColor,
  type ScreenGuideDisplay,
  type ScreenGuideSemanticColor,
} from '../services/computer-use/screen-guide';
import type { Bounds } from '../services/computer-use/types';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';

/**
 * Window title registered in the macOS native click-through overlay allowlist
 * and pinned by the observation contract vectors.
 */
export const SCREEN_GUIDE_WINDOW_TITLE = 'Klaus Screen Guide';
const DISMISS_ACTION_PREFIX = 'https://klaus-guide.invalid/dismiss/';

export interface ScreenGuideOverlayDependencies {
  log(message: string): void;
  /** Called when displays are added, removed, or change scale/geometry so guides can re-anchor. */
  onDisplayTopologyChanged?(displays: ScreenGuideDisplay[]): void;
  /** Called when the user clicks a per-group dismiss pill on the screen guide overlay. */
  onDismissGroup?(groupId: string): void;
}

const COLOR_TOKENS: Record<ScreenGuideSemanticColor, { stroke: string; fill: string; badge: string; platter: string }> = {
  accent: { stroke: '#2563eb', fill: 'rgba(37, 99, 235, 0.14)', badge: '#2563eb', platter: 'rgba(37, 99, 235, 0.12)' },
  warning: { stroke: '#d97706', fill: 'rgba(217, 119, 6, 0.16)', badge: '#d97706', platter: 'rgba(217, 119, 6, 0.14)' },
  success: { stroke: '#16a34a', fill: 'rgba(22, 163, 74, 0.14)', badge: '#16a34a', platter: 'rgba(22, 163, 74, 0.12)' },
  danger: { stroke: '#dc2626', fill: 'rgba(220, 38, 38, 0.14)', badge: '#dc2626', platter: 'rgba(220, 38, 38, 0.14)' },
};

function resolveColorTokens(color: ScreenGuideColor): { stroke: string; fill: string; badge: string; platter: string } {
  if (color in COLOR_TOKENS) {
    return COLOR_TOKENS[color as ScreenGuideSemanticColor];
  }
  const hex = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(color) ? color : '#2563eb';
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return {
    stroke: hex,
    fill: `rgba(${r}, ${g}, ${b}, 0.16)`,
    badge: hex,
    platter: `rgba(${r}, ${g}, ${b}, 0.14)`,
  };
}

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

function describeSvgArc(cx: number, cy: number, rx: number, ry: number, startDeg: number, endDeg: number): string {
  const sweep = endDeg - startDeg;
  const clampedSweep = Math.abs(sweep) >= 360 ? (sweep > 0 ? 359.9 : -359.9) : sweep;
  const startRad = (startDeg * Math.PI) / 180;
  const endRad = ((startDeg + clampedSweep) * Math.PI) / 180;
  const x1 = cx + rx * Math.cos(startRad);
  const y1 = cy + ry * Math.sin(startRad);
  const x2 = cx + rx * Math.cos(endRad);
  const y2 = cy + ry * Math.sin(endRad);
  const largeArc = Math.abs(clampedSweep) > 180 ? 1 : 0;
  const sweepFlag = clampedSweep >= 0 ? 1 : 0;
  return `M ${num(x1)} ${num(y1)} A ${num(rx)} ${num(ry)} 0 ${largeArc} ${sweepFlag} ${num(x2)} ${num(y2)}`;
}

/** Parse the dismiss-group sentinel navigation URL used by interactive dismiss pills. */
export function parseGuideDismissNavigation(url: string): string | null {
  if (!url.startsWith(DISMISS_ACTION_PREFIX)) return null;
  const encoded = url.slice(DISMISS_ACTION_PREFIX.length);
  if (!encoded) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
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

export interface GuideDismissPillPlacement {
  groupId: string;
  bounds: Bounds;
  color: string;
}

/** Compute compact top-right dismiss pill positions (in global DIP coordinates) per visible group on a display. */
export function computeGroupDismissPills(
  displayBounds: Bounds,
  annotations: readonly ScreenGuideAnnotation[],
): GuideDismissPillPlacement[] {
  const groups = new Map<string, { bounds: Bounds; color: string }>();
  for (const item of annotations) {
    if (item.obscured) continue;
    const visual = annotationVisualBounds(item);
    const gid = item.groupId ?? item.id;
    const existing = groups.get(gid);
    if (!existing) {
      groups.set(gid, { bounds: { ...visual }, color: resolveColorTokens(item.color).stroke });
    } else {
      const minX = Math.min(existing.bounds.x, visual.x);
      const minY = Math.min(existing.bounds.y, visual.y);
      const maxX = Math.max(existing.bounds.x + existing.bounds.width, visual.x + visual.width);
      const maxY = Math.max(existing.bounds.y + existing.bounds.height, visual.y + visual.height);
      existing.bounds = { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
    }
  }
  const pillW = 28;
  const pillH = 28;
  const placements: GuideDismissPillPlacement[] = [];
  for (const [groupId, info] of groups) {
    const x = clamp(info.bounds.x + info.bounds.width - pillW, displayBounds.x + 8, displayBounds.x + displayBounds.width - pillW - 8);
    const y = clamp(info.bounds.y - 4, displayBounds.y + 8, displayBounds.y + displayBounds.height - pillH - 8);
    placements.push({
      groupId,
      color: info.color,
      bounds: { x: Math.round(x), y: Math.round(y), width: pillW, height: pillH },
    });
  }
  return placements;
}

/** HTML for a single hover-revealed clickable dismiss pill window (JS disabled). */
export function guideDismissPillHtml(groupId: string, strokeColor: string): string {
  const href = `${DISMISS_ACTION_PREFIX}${encodeURIComponent(groupId)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    display: flex; align-items: center; justify-content: center;
  }
  a.dismiss-pill {
    width: 24px; height: 24px; border-radius: 999px;
    display: inline-flex; align-items: center; justify-content: center;
    background: rgba(17, 20, 25, 0.72); color: #f8fafc; text-decoration: none;
    border: 1.5px solid ${escapeHtml(strokeColor)};
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    font-size: 13px; font-weight: 700; line-height: 1;
    opacity: 0.45; transition: opacity 140ms ease, transform 140ms ease, background 140ms ease;
    cursor: pointer;
  }
  a.dismiss-pill:hover, a.dismiss-pill:focus-visible {
    opacity: 1; transform: scale(1.08); background: rgba(17, 20, 25, 0.94); outline: none;
  }
  @media (prefers-reduced-motion: reduce) {
    a.dismiss-pill { transition: none !important; transform: none !important; }
  }
</style>
</head>
<body>
  <a class="dismiss-pill" data-dismiss-group="${escapeHtml(groupId)}" href="${escapeHtml(href)}" aria-label="Dismiss guide">×</a>
</body>
</html>`;
}

/**
 * Render one display's click-through SVG+CSS screen guide document.
 * Runs with JavaScript disabled in the overlay window; stroke entrance and
 * timed fade-out are pure CSS and respect `prefers-reduced-motion`.
 */
export function screenGuideOverlayHtml(
  displayBounds: Bounds,
  annotations: readonly ScreenGuideAnnotation[],
  nowMs: number,
): string {
  const width = Math.max(1, Math.round(displayBounds.width));
  const height = Math.max(1, Math.round(displayBounds.height));
  const platterParts: string[] = [];
  const svgParts: string[] = [];
  const labelParts: string[] = [];

  for (const item of annotations) {
    const tokens = resolveColorTokens(item.color);
    const obscuredClass = item.obscured ? ' is-obscured' : '';
    const persistentAttr = item.persistent ? ' data-persistent="true"' : '';
    let fadeStyle = '';
    if (!item.persistent && Number.isFinite(item.expiresAtMs)) {
      const remainingMs = Math.max(0, item.expiresAtMs - nowMs);
      const fadeDurationMs = Math.min(SCREEN_GUIDE_FADE_MS, Math.max(100, remainingMs));
      const fadeDelayMs = Math.max(0, remainingMs - fadeDurationMs);
      fadeStyle = `animation: guide-fade-out ${fadeDurationMs}ms ease-out ${fadeDelayMs}ms forwards;`;
    }

    const gid = escapeHtml(item.groupId ?? item.id);
    const lx = item.x - displayBounds.x;
    const ly = item.y - displayBounds.y;
    let anchorX = lx;
    let anchorY = ly;

    if (item.shape === 'platter') {
      const rw = Math.max(8, item.width ?? 120);
      const rh = Math.max(8, item.height ?? 64);
      const cornerRadius = Math.max(0, Math.min(48, item.radius ?? 14));
      const tintTokens = item.tint ? resolveColorTokens(item.tint) : tokens;
      platterParts.push(
        `<div class="guide-platter${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr}` +
          ` style="left:${num(lx)}px;top:${num(ly)}px;width:${num(rw)}px;height:${num(rh)}px;border-radius:${num(cornerRadius)}px;background:${tintTokens.platter};border-color:${tokens.stroke};${fadeStyle}"></div>`,
      );
      anchorX = lx + 12;
      anchorY = ly + 10;
    } else if (item.shape === 'circle') {
      const rx = Math.max(8, (item.width ?? 48) / 2);
      const ry = Math.max(8, (item.height ?? 48) / 2);
      svgParts.push(
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<ellipse class="guide-stroke-halo" pathLength="100" cx="${num(lx)}" cy="${num(ly)}" rx="${num(rx)}" ry="${num(ry)}" fill="${tokens.fill}" stroke="rgba(255,255,255,0.9)" stroke-width="6" />` +
          `<ellipse class="guide-stroke-draw" pathLength="100" cx="${num(lx)}" cy="${num(ly)}" rx="${num(rx)}" ry="${num(ry)}" fill="none" stroke="${tokens.stroke}" stroke-width="3" />` +
        `</g>`,
      );
      anchorX = lx - rx;
      anchorY = ly - ry - 10;
    } else if (item.shape === 'rect') {
      const rw = Math.max(2, item.width ?? 48);
      const rh = Math.max(2, item.height ?? 32);
      const cr = Math.max(0, Math.min(32, item.radius ?? 8));
      svgParts.push(
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<rect class="guide-stroke-halo" pathLength="100" x="${num(lx)}" y="${num(ly)}" width="${num(rw)}" height="${num(rh)}" rx="${num(cr)}" ry="${num(cr)}" fill="${tokens.fill}" stroke="rgba(255,255,255,0.9)" stroke-width="6" />` +
          `<rect class="guide-stroke-draw" pathLength="100" x="${num(lx)}" y="${num(ly)}" width="${num(rw)}" height="${num(rh)}" rx="${num(cr)}" ry="${num(cr)}" fill="none" stroke="${tokens.stroke}" stroke-width="3" />` +
        `</g>`,
      );
      anchorX = lx;
      anchorY = ly - 10;
    } else if (item.shape === 'line') {
      const ltx = (item.toX ?? item.x) - displayBounds.x;
      const lty = (item.toY ?? item.y) - displayBounds.y;
      svgParts.push(
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<line class="guide-stroke-halo" pathLength="100" x1="${num(lx)}" y1="${num(ly)}" x2="${num(ltx)}" y2="${num(lty)}" stroke="rgba(255,255,255,0.92)" stroke-width="7" stroke-linecap="round" />` +
          `<line class="guide-stroke-draw" pathLength="100" x1="${num(lx)}" y1="${num(ly)}" x2="${num(ltx)}" y2="${num(lty)}" stroke="${tokens.stroke}" stroke-width="3.5" stroke-linecap="round" />` +
        `</g>`,
      );
      anchorX = (lx + ltx) / 2;
      anchorY = Math.min(ly, lty) - 10;
    } else if (item.shape === 'polyline' && item.points && item.points.length >= 2) {
      const pts = item.points.map(pt => `${num(pt.x - displayBounds.x)},${num(pt.y - displayBounds.y)}`).join(' ');
      svgParts.push(
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<polyline class="guide-stroke-halo" pathLength="100" points="${pts}" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="7" stroke-linecap="round" stroke-linejoin="round" />` +
          `<polyline class="guide-stroke-draw" pathLength="100" points="${pts}" fill="none" stroke="${tokens.stroke}" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" />` +
        `</g>`,
      );
      anchorX = item.points[0]!.x - displayBounds.x;
      anchorY = item.points[0]!.y - displayBounds.y - 10;
    } else if (item.shape === 'arc') {
      const rx = Math.max(8, (item.width ?? (item.radius ?? 36) * 2) / 2);
      const ry = Math.max(8, (item.height ?? (item.radius ?? 36) * 2) / 2);
      const d = describeSvgArc(lx, ly, rx, ry, item.startAngle ?? 0, item.endAngle ?? 270);
      svgParts.push(
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<path class="guide-stroke-halo" pathLength="100" d="${d}" fill="none" stroke="rgba(255,255,255,0.92)" stroke-width="7" stroke-linecap="round" />` +
          `<path class="guide-stroke-draw" pathLength="100" d="${d}" fill="none" stroke="${tokens.stroke}" stroke-width="3.5" stroke-linecap="round" />` +
        `</g>`,
      );
      anchorX = lx - rx;
      anchorY = ly - ry - 10;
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
        `<g class="guide-item${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="${fadeStyle}">` +
          `<line class="guide-stroke-halo" pathLength="100" x1="${num(lx)}" y1="${num(ly)}" x2="${num(lineEndX)}" y2="${num(lineEndY)}" stroke="rgba(255,255,255,0.92)" stroke-width="7" stroke-linecap="round" />` +
          `<line class="guide-stroke-draw" pathLength="100" x1="${num(lx)}" y1="${num(ly)}" x2="${num(lineEndX)}" y2="${num(lineEndY)}" stroke="${tokens.stroke}" stroke-width="3.5" stroke-linecap="round" />` +
          `<polygon points="${points}" class="guide-arrow-head" fill="${tokens.stroke}" stroke="rgba(255,255,255,0.92)" stroke-width="1.5" stroke-linejoin="round" />` +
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
        `<div class="guide-tag${badgeOnlyClass}${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}"${persistentAttr} style="left:${num(clampedLeft)}px;top:${num(clampedTop)}px;border-color:${tokens.stroke};${fadeStyle}">` +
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
  .guide-platter {
    position: fixed;
    border: 1.5px solid #2563eb;
    backdrop-filter: blur(12px) saturate(140%);
    -webkit-backdrop-filter: blur(12px) saturate(140%);
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.22);
    pointer-events: none;
    transition: opacity 180ms ease-out;
  }
  svg.guide-canvas {
    position: fixed; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none;
  }
  .guide-item {
    transition: opacity 180ms ease-out;
  }
  .guide-stroke-halo, .guide-stroke-draw {
    stroke-dasharray: 100;
    stroke-dashoffset: 0;
    animation: guide-draw-in 320ms cubic-bezier(0.22, 1, 0.36, 1) backwards;
  }
  .guide-arrow-head {
    animation: guide-pop-in 240ms ease-out 140ms backwards;
  }
  .is-obscured {
    opacity: 0 !important;
    visibility: hidden;
  }
  .guide-tag {
    position: fixed; display: inline-flex; align-items: center; gap: 7px;
    max-width: 270px; padding: 5px 10px; border-radius: 999px;
    background: rgba(17, 20, 25, 0.88); color: #f8fafc;
    border: 1.5px solid #2563eb; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28);
    font-size: 12.5px; font-weight: 600; line-height: 1.3; pointer-events: none;
    transition: opacity 180ms ease-out;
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
  @keyframes guide-draw-in {
    from { stroke-dashoffset: 100; }
    to { stroke-dashoffset: 0; }
  }
  @keyframes guide-pop-in {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes guide-fade-out {
    from { opacity: 1; }
    to { opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .guide-stroke-halo, .guide-stroke-draw, .guide-arrow-head {
      animation: none !important;
      stroke-dasharray: none !important;
      stroke-dashoffset: 0 !important;
    }
    .guide-platter, .guide-item, .guide-tag {
      transition: none !important;
    }
  }
</style>
</head>
<body>
  ${platterParts.join('\n  ')}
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
 * display that holds at least one visual guide annotation, plus compact hover-revealed
 * dismiss pills per annotation group so the user can manually dismiss any group without
 * stealing window focus.
 */
export class ScreenGuideOverlay {
  private readonly windows = new Map<number, BrowserWindow>();
  private readonly dismissWindows = new Map<string, BrowserWindow>();
  private destroyed = false;
  private topologyBound = false;
  private readonly handleTopologyChange = (): void => {
    if (this.destroyed) return;
    this.destroyAllWindows();
    this.deps.onDisplayTopologyChanged?.(this.displays());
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
      const activeDismissKeys = new Set<string>();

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

        if (this.deps.onDismissGroup) {
          const pills = computeGroupDismissPills(display.bounds, items);
          for (const pill of pills) {
            const key = `${display.id}:${pill.groupId}`;
            activeDismissKeys.add(key);
            const pillWindow = this.ensureDismissWindow(key, pill.bounds);
            pillWindow.setBounds(pill.bounds);
            const pillHtml = guideDismissPillHtml(pill.groupId, pill.color);
            void pillWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pillHtml)}`);
            if (!pillWindow.isVisible()) pillWindow.showInactive();
          }
        }
      }

      for (const [key, win] of [...this.dismissWindows.entries()]) {
        if (!activeDismissKeys.has(key)) {
          if (!win.isDestroyed()) { try { win.destroy(); } catch { /* already gone */ } }
          this.dismissWindows.delete(key);
        }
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
    this.destroyDismissWindows();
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
      applyOverlayCaptureProtection(window, message => this.deps.log(message));
      window.on('closed', () => {
        if (this.windows.get(display.id) === window) this.windows.delete(display.id);
      });
      this.windows.set(display.id, window);
    }
    return window;
  }

  private ensureDismissWindow(key: string, bounds: Bounds): BrowserWindow {
    let win = this.dismissWindows.get(key);
    if (win && win.isDestroyed()) {
      this.dismissWindows.delete(key);
      win = undefined;
    }
    if (!win) {
      win = new BrowserWindow(guideWindowOptions(bounds));
      try { win.setAlwaysOnTop(true, 'screen-saver'); } catch { /* fallback */ }
      try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch { /* best-effort */ }
      applyOverlayCaptureProtection(win, message => this.deps.log(message));
      try { win.setContentProtection(true); } catch { /* best-effort */ }
      win.webContents.on('will-navigate', (event, url) => {
        const groupId = parseGuideDismissNavigation(url);
        if (!groupId) return;
        event.preventDefault();
        this.deps.onDismissGroup?.(groupId);
      });
      win.on('closed', () => {
        if (this.dismissWindows.get(key) === win) this.dismissWindows.delete(key);
      });
      this.dismissWindows.set(key, win);
    }
    return win;
  }

  private destroyDismissWindows(): void {
    for (const win of this.dismissWindows.values()) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch { /* already gone */ }
      }
    }
    this.dismissWindows.clear();
  }

  private destroyAllWindows(): void {
    this.destroyDismissWindows();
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
