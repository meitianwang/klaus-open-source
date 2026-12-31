import { createOverlayWindow } from './computer-use-overlay';
import { BrowserWindow, screen } from 'electron';
import {
  annotationVisualBounds,
  SCREEN_GUIDE_FADE_MS,
  type ScreenGuideAnnotation,
  type ScreenGuideColor,
  type ScreenGuideDisplay,
  type ScreenGuideInkTool,
  type ScreenGuideSemanticColor,
  type ScreenGuideTypographyStyle,
} from '../services/computer-use/screen-guide';
import type { Bounds } from '../services/computer-use/types';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';
import type { NativeOverlayBridge } from './native-overlay-bridge';

/**
 * Window title registered in the macOS native click-through overlay allowlist
 * and pinned by the observation contract vectors.
 */
export const SCREEN_GUIDE_WINDOW_TITLE = 'Klaus Screen Guide';
const DISMISS_ACTION_PREFIX = 'https://klaus-guide.invalid/dismiss/';
const MOVE_PLATTER_ACTION_PREFIX = 'https://klaus-guide.invalid/move/';

export interface ScreenGuideOverlayDependencies {
  log(message: string): void;
  /** Called when displays are added, removed, or change scale/geometry so guides can re-anchor. */
  onDisplayTopologyChanged?(displays: ScreenGuideDisplay[]): void;
  /** Called when the user clicks a per-group hover-revealed dismiss pill on the screen guide overlay. */
  onDismissGroup?(groupId: string): void;
  /** Called when the user drags a frosted platter to a new screen offset. */
  onMovePlatter?(id: string, dx: number, dy: number): void;
  /** Native macOS AppKit/Metal overlay bridge (0 Electron BrowserWindows on darwin). */
  nativeOverlay?: NativeOverlayBridge;
}

const TYPOGRAPHY_CSS: Record<ScreenGuideTypographyStyle, { size: number; weight: number; tracking: string }> = {
  largeTitle: { size: 28, weight: 700, tracking: '-0.02em' },
  title: { size: 22, weight: 700, tracking: '-0.015em' },
  title2: { size: 19, weight: 650, tracking: '-0.01em' },
  title3: { size: 17, weight: 650, tracking: '-0.005em' },
  headline: { size: 15, weight: 650, tracking: '0' },
  subheadline: { size: 14, weight: 500, tracking: '0' },
  body: { size: 14, weight: 450, tracking: '0' },
  callout: { size: 13.5, weight: 550, tracking: '0' },
  footnote: { size: 12, weight: 500, tracking: '0.005em' },
  caption: { size: 11.5, weight: 550, tracking: '0.01em' },
  caption2: { size: 10.5, weight: 550, tracking: '0.015em' },
};

const INK_TOOL_RENDER: Record<ScreenGuideInkTool, { width: number; opacity: number; dash?: string; filter?: string; linecap: 'round' | 'square' }> = {
  pen: { width: 3.4, opacity: 0.96, linecap: 'round' },
  pen2: { width: 6.2, opacity: 0.92, linecap: 'round' },
  pen3: { width: 2.2, opacity: 0.84, dash: '2.5 2.5', linecap: 'round' },
  pen4: { width: 13, opacity: 0.34, linecap: 'square' },
  pen5: { width: 7.2, opacity: 0.86, filter: 'url(#guide-ink-glow)', linecap: 'round' },
  pen6: { width: 4.4, opacity: 0.78, dash: '8 3 2 3', linecap: 'round' },
  pen7: { width: 9.6, opacity: 0.62, linecap: 'round' },
  eraser: { width: 16, opacity: 0.88, linecap: 'round' },
  selection: { width: 2.4, opacity: 0.96, dash: '7 5', linecap: 'round' },
  bg: { width: 0, opacity: 0.2, linecap: 'round' },
  text1: { width: 1.5, opacity: 0.96, linecap: 'round' },
};

const INLINE_ICON_SVG: Record<string, string> = {
  check: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.2 8.4l3 3.1 6.6-6.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  'checkmark.circle': '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5.2 8.2l2 2 3.8-4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  arrow: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3 8h9.5M8.8 4.2L12.8 8l-4 3.8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  sparkle: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 1.5l1.6 4.9L14.5 8l-4.9 1.6L8 14.5l-1.6-4.9L1.5 8l4.9-1.6z" fill="currentColor"/></svg>',
  warn: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M8 2.2l6.2 11.2H1.8z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M8 6.4v3.4M8 11.7v.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  lock: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="3.5" y="7" width="9" height="6.8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M5.5 7V5.2a2.5 2.5 0 0 1 5 0V7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  info: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 7.3v4.2M8 4.8v.4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  pin: '<svg class="guide-inline-icon" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M5.5 2.5h5l-.8 4.2 2.3 2v1.1H8.7v3.7h-1.4V9.8H4V8.7l2.3-2z" fill="currentColor"/></svg>',
};

/** Safely escape text, render inline Markdown (`**bold**`, `*italic*`, `` `code` ``), and expand `[[icon:name]]`/`[[sf:name]]` tokens into pure SVG icons. */
export function renderGuideRichText(text: string): string {
  let html = escapeHtml(text);
  html = html.replace(/`([^`\n]+)`/g, '<code class="guide-inline-code">$1</code>');
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  html = html.replace(/\n/g, '<br />');
  return html.replace(/\[\[(?:icon|sf):([a-zA-Z0-9._-]+)\]\]/g, (_match, rawName: string) => {
    const key = rawName.toLowerCase();
    return INLINE_ICON_SVG[key] ?? INLINE_ICON_SVG[key.split('.')[0] ?? ''] ?? INLINE_ICON_SVG.sparkle!;
  });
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

/** Parse a dragged frosted-platter move sentinel URL into `{ id, dx, dy }`. */
export function parseGuideMoveNavigation(url: string): { id: string; dx: number; dy: number } | null {
  if (!url.startsWith(MOVE_PLATTER_ACTION_PREFIX)) return null;
  const rest = url.slice(MOVE_PLATTER_ACTION_PREFIX.length);
  const [rawId, query = ''] = rest.split('?');
  if (!rawId) return null;
  let id = '';
  try { id = decodeURIComponent(rawId); } catch { return null; }
  const params = new URLSearchParams(query);
  const dx = Number(params.get('dx'));
  const dy = Number(params.get('dy'));
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  return { id, dx: Math.round(dx), dy: Math.round(dy) };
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
  groupBounds: Bounds;
  color: string;
}

/** Compute compact top-right hover-reveal erase pill positions (in global DIP coordinates) per visible group on a display. */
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
  const pillW = 30;
  const pillH = 30;
  const placements: GuideDismissPillPlacement[] = [];
  for (const [groupId, info] of groups) {
    // Place the close pill outside the top-right corner so it never overlaps platter body copy.
    const x = clamp(info.bounds.x + info.bounds.width + 6, displayBounds.x + 8, displayBounds.x + displayBounds.width - pillW - 8);
    const y = clamp(info.bounds.y - 10, displayBounds.y + 8, displayBounds.y + displayBounds.height - pillH - 8);
    placements.push({
      groupId,
      color: info.color,
      groupBounds: info.bounds,
      bounds: { x: Math.round(x), y: Math.round(y), width: pillW, height: pillH },
    });
  }
  return placements;
}

/** HTML for a hover-revealed frosted-glass dismiss pill window (JS disabled). */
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
    width: 26px; height: 26px; border-radius: 999px;
    display: inline-flex; align-items: center; justify-content: center;
    background: rgba(255, 255, 255, 0.78); color: #0f172a; text-decoration: none;
    backdrop-filter: blur(18px) saturate(180%); -webkit-backdrop-filter: blur(18px) saturate(180%);
    border: 1.25px solid ${escapeHtml(strokeColor)};
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.22);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    font-size: 14px; font-weight: 600; line-height: 1;
    opacity: 0.92; transition: opacity 140ms ease, transform 140ms ease, background 140ms ease, color 140ms ease;
    cursor: pointer;
  }
  a.dismiss-pill:hover, a.dismiss-pill:focus-visible {
    opacity: 1; transform: scale(1.08); background: rgba(239, 68, 68, 0.92); color: #ffffff; border-color: rgba(255,255,255,0.65); outline: none;
  }
  @media (prefers-reduced-motion: reduce) {
    a.dismiss-pill { transition: none !important; transform: none !important; }
  }
</style>
</head>
<body>
  <a class="dismiss-pill" data-dismiss-group="${escapeHtml(groupId)}" href="${escapeHtml(href)}" aria-label="Erase guide group">&times;</a>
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
  const rasterInkCommands: Array<{
    tool: ScreenGuideInkTool;
    color: string;
    width: number;
    opacity: number;
    dash?: number[];
    linecap: 'round' | 'square';
    points?: Array<{ x: number; y: number }>;
    rect?: { x: number; y: number; w: number; h: number; r: number };
    text?: { x: number; y: number; value: string; size: number; weight: number };
  }> = [];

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
      const cornerRadius = Math.max(0, Math.min(48, item.radius ?? 16));
      const pad = item.paddingPx ?? 14;
      const typo = item.typography ? TYPOGRAPHY_CSS[item.typography] : TYPOGRAPHY_CSS.callout;
      const tintTokens = item.tint ? resolveColorTokens(item.tint) : tokens;
      const dragGrip = item.draggable !== false ? '<span class="guide-platter-grip" aria-hidden="true"></span>' : '';
      const stepBadge = item.step !== undefined ? `<span class="guide-step" style="background:${tokens.badge};">${item.step}</span>` : '';
      const bodyText = item.label
        ? `<div class="guide-platter-body" style="font-size:${typo.size}px;font-weight:${typo.weight};letter-spacing:${typo.tracking};">${stepBadge}<span>${renderGuideRichText(item.label)}</span></div>`
        : '';
      platterParts.push(
        `<div class="guide-platter${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}" data-draggable="${item.draggable !== false ? 'true' : 'false'}"${persistentAttr}` +
          ` style="left:${num(lx)}px;top:${num(ly)}px;width:${num(rw)}px;min-height:${num(rh)}px;padding:${pad}px;border-radius:${num(cornerRadius)}px;background:linear-gradient(145deg, rgba(255,255,255,0.78), ${tintTokens.platter});border-color:${tokens.stroke};${fadeStyle}">${dragGrip}${bodyText}</div>`,
      );
      // Platter already embeds its own formatted label + step so skip duplicate floating tag.
      continue;
    } else if (item.shape === 'ink') {
      const tool: ScreenGuideInkTool = item.inkTool ?? 'pen';
      const spec = INK_TOOL_RENDER[tool] ?? INK_TOOL_RENDER.pen;
      const strokeWidth = item.strokeWidthPx ?? spec.width;
      const dashNums = spec.dash ? spec.dash.split(/\s+/).map(Number).filter(Number.isFinite) : undefined;
      if (tool === 'bg') {
        const bw = Math.max(12, item.width ?? 160);
        const bh = Math.max(12, item.height ?? 90);
        rasterInkCommands.push({
          tool,
          color: tokens.stroke,
          width: strokeWidth,
          opacity: spec.opacity,
          linecap: spec.linecap,
          rect: { x: lx, y: ly, w: bw, h: bh, r: item.radius ?? 14 },
        });
      } else if (tool === 'text1' && item.label) {
        const typo = item.typography ? TYPOGRAPHY_CSS[item.typography] : TYPOGRAPHY_CSS.title3;
        rasterInkCommands.push({
          tool,
          color: tokens.stroke,
          width: strokeWidth,
          opacity: spec.opacity,
          linecap: spec.linecap,
          text: { x: lx, y: ly, value: item.label, size: typo.size, weight: typo.weight },
        });
        continue;
      } else if (item.points && item.points.length >= 2) {
        const localPts = item.points.map(pt => ({ x: pt.x - displayBounds.x, y: pt.y - displayBounds.y }));
        if (tool === 'selection') {
          const pts = localPts.map(pt => `${num(pt.x)},${num(pt.y)}`).join(' ');
          svgParts.push(
            `<g class="guide-item guide-ink-selection${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}" data-ink-tool="selection"${persistentAttr} style="${fadeStyle}">` +
              `<polyline class="guide-marching-ants" points="${pts}" fill="none" stroke="${tokens.stroke}" stroke-width="${num(strokeWidth)}" stroke-opacity="${spec.opacity}" stroke-linecap="round" stroke-linejoin="round" stroke-dasharray="7 5" />` +
            `</g>`,
          );
        } else {
          // Rasterized on <canvas class="guide-ink-canvas"> so eraser uses true destination-out alpha erasure.
          rasterInkCommands.push({
            tool,
            color: tokens.stroke,
            width: strokeWidth,
            opacity: spec.opacity,
            dash: dashNums,
            linecap: spec.linecap,
            points: localPts,
          });
        }
        anchorX = localPts[0]!.x;
        anchorY = localPts[0]!.y - 10;
      } else if (item.width !== undefined && item.height !== undefined) {
        const rw = Math.max(8, item.width);
        const rh = Math.max(8, item.height);
        const dashAttr = spec.dash ? ` stroke-dasharray="${spec.dash}"` : '';
        svgParts.push(
          `<g class="guide-item${tool === 'selection' ? ' guide-ink-selection' : ''}${obscuredClass}" data-guide-id="${escapeHtml(item.id)}" data-guide-group="${gid}" data-ink-tool="${tool}"${persistentAttr} style="${fadeStyle}">` +
            `<rect class="${tool === 'selection' ? 'guide-marching-ants' : 'guide-stroke-draw'}" x="${num(lx)}" y="${num(ly)}" width="${num(rw)}" height="${num(rh)}" rx="${num(item.radius ?? 8)}" fill="${tool === 'selection' ? tokens.fill : 'none'}" stroke="${tokens.stroke}" stroke-width="${num(strokeWidth)}" stroke-opacity="${spec.opacity}"${dashAttr} />` +
          `</g>`,
        );
        anchorX = lx;
        anchorY = ly - 10;
      }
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
      const typo = item.typography ? TYPOGRAPHY_CSS[item.typography] : undefined;
      const textStyle = typo ? ` style="font-size:${typo.size}px;font-weight:${typo.weight};letter-spacing:${typo.tracking};"` : '';
      const textMarkup = item.label
        ? `<span class="guide-text"${textStyle}>${renderGuideRichText(item.label)}</span>`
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
    border: 1px solid rgba(255, 255, 255, 0.65);
    backdrop-filter: blur(22px) saturate(180%);
    -webkit-backdrop-filter: blur(22px) saturate(180%);
    box-shadow: 0 14px 36px rgba(15, 23, 42, 0.22), inset 0 1px 0 rgba(255, 255, 255, 0.72);
    color: #0f172a;
    pointer-events: auto;
    cursor: grab;
    z-index: 4;
    transition: opacity 180ms ease-out;
  }
  .guide-platter.is-dragging { cursor: grabbing; }
  .guide-platter[data-draggable="false"] { pointer-events: none; cursor: default; }
  .guide-platter-grip {
    display: block; width: 28px; height: 3.5px; border-radius: 999px;
    margin: 0 auto 8px; background: rgba(15, 23, 42, 0.24);
  }
  .guide-platter-body {
    display: flex; align-items: flex-start; gap: 8px; line-height: 1.42;
  }
  .guide-platter-body strong { font-weight: 700; color: #0b1220; }
  .guide-inline-code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.88em; padding: 2px 7px; border-radius: 6px;
    display: inline-block; white-space: nowrap; vertical-align: baseline;
    background: rgba(15, 23, 42, 0.88); color: #7dd3fc;
    border: 1px solid rgba(125, 211, 252, 0.36);
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.08);
  }
  .guide-tag .guide-inline-code {
    background: rgba(255, 255, 255, 0.16); color: #e0f2fe;
    border-color: rgba(186, 230, 253, 0.34);
  }
  canvas.guide-ink-canvas {
    position: fixed; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none; z-index: 2;
  }
  .guide-inline-icon {
    display: inline-block; vertical-align: -2px; margin-right: 3px; flex-shrink: 0;
  }
  .guide-marching-ants {
    animation: guide-ants 700ms linear infinite;
  }
  @keyframes guide-ants {
    from { stroke-dashoffset: 0; }
    to { stroke-dashoffset: -24; }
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
  <canvas id="guide-ink-canvas" class="guide-ink-canvas" data-raster-eraser="destination-out" width="${width}" height="${height}"></canvas>
  <svg class="guide-canvas" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <filter id="guide-ink-glow" x="-30%" y="-30%" width="160%" height="160%">
        <feGaussianBlur stdDeviation="3.2" result="blur" />
        <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
      </filter>
    </defs>
    ${svgParts.join('\n    ')}
  </svg>
  ${platterParts.join('\n  ')}
  ${labelParts.join('\n  ')}
  <script data-klaus-guide-runtime="1">
    (function() {
      var canvas = document.getElementById('guide-ink-canvas');
      if (canvas) {
        var ctx = canvas.getContext('2d');
        if (ctx) {
          var dpr = Math.min(2, window.devicePixelRatio || 1);
          var w = ${width}, h = ${height};
          canvas.width = Math.round(w * dpr);
          canvas.height = Math.round(h * dpr);
          ctx.scale(dpr, dpr);
          var commands = ${JSON.stringify(rasterInkCommands).replace(/</g, '\\u003c')};
          for (var i = 0; i < commands.length; i++) {
            var cmd = commands[i];
            ctx.save();
            if (cmd.tool === 'eraser') {
              ctx.globalCompositeOperation = 'destination-out';
              ctx.globalAlpha = 1;
              ctx.strokeStyle = 'rgba(0,0,0,1)';
            } else {
              ctx.globalCompositeOperation = 'source-over';
              ctx.globalAlpha = cmd.opacity;
              ctx.strokeStyle = cmd.color;
              ctx.fillStyle = cmd.color;
            }
            ctx.lineWidth = cmd.width;
            ctx.lineCap = cmd.linecap;
            ctx.lineJoin = 'round';
            if (cmd.dash && cmd.dash.length) ctx.setLineDash(cmd.dash);
            if (cmd.tool === 'pen5') { ctx.shadowColor = cmd.color; ctx.shadowBlur = 10; }
            if (cmd.rect) {
              ctx.beginPath();
              ctx.roundRect(cmd.rect.x, cmd.rect.y, cmd.rect.w, cmd.rect.h, cmd.rect.r);
              ctx.fill();
            } else if (cmd.text) {
              ctx.font = cmd.text.weight + ' ' + cmd.text.size + 'px -apple-system, BlinkMacSystemFont, sans-serif';
              ctx.lineWidth = 3.5;
              ctx.strokeStyle = 'rgba(255,255,255,0.92)';
              ctx.strokeText(cmd.text.value, cmd.text.x, cmd.text.y);
              ctx.fillText(cmd.text.value, cmd.text.x, cmd.text.y);
            } else if (cmd.points && cmd.points.length >= 2) {
              ctx.beginPath();
              ctx.moveTo(cmd.points[0].x, cmd.points[0].y);
              for (var j = 1; j < cmd.points.length; j++) ctx.lineTo(cmd.points[j].x, cmd.points[j].y);
              ctx.stroke();
            }
            ctx.restore();
          }
        }
      }
      var platters = document.querySelectorAll('.guide-platter[data-draggable="true"]');
      for (var p = 0; p < platters.length; p++) {
        (function(el) {
          var dragging = false, startX = 0, startY = 0, origLeft = 0, origTop = 0;
          el.addEventListener('pointerdown', function(ev) {
            dragging = true;
            startX = ev.screenX;
            startY = ev.screenY;
            origLeft = parseFloat(el.style.left) || 0;
            origTop = parseFloat(el.style.top) || 0;
            el.classList.add('is-dragging');
            window.location.href = 'https://klaus-guide.invalid/drag-start/';
            try { el.setPointerCapture(ev.pointerId); } catch (_) {}
          });
          el.addEventListener('pointermove', function(ev) {
            if (!dragging) return;
            var dx = ev.screenX - startX;
            var dy = ev.screenY - startY;
            el.style.left = (origLeft + dx) + 'px';
            el.style.top = (origTop + dy) + 'px';
          });
          function finishDrag(ev) {
            if (!dragging) return;
            dragging = false;
            el.classList.remove('is-dragging');
            var dx = Math.round(ev.screenX - startX);
            var dy = Math.round(ev.screenY - startY);
            if (Math.abs(dx) >= 2 || Math.abs(dy) >= 2) {
              var id = el.getAttribute('data-guide-id') || '';
              if (id) window.location.href = '${MOVE_PLATTER_ACTION_PREFIX}' + encodeURIComponent(id) + '?dx=' + dx + '&dy=' + dy;
              else window.location.href = 'https://klaus-guide.invalid/drag-end/';
            } else {
              window.location.href = 'https://klaus-guide.invalid/drag-end/';
            }
          }
          el.addEventListener('pointerup', finishDrag);
          el.addEventListener('pointercancel', finishDrag);
        })(platters[p]);
      }
    })();
  </script>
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
      javascript: true,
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
  private readonly dismissRegions = new Map<string, { groupBounds: Bounds; pillBounds: Bounds }>();
  private readonly platterRegions = new Map<number, Bounds[]>();
  private readonly platterInteractive = new Map<number, boolean>();
  private readonly draggingDisplays = new Set<number>();
  private hoverPollTimer?: NodeJS.Timeout;
  private destroyed = false;
  private nativeVisible = false;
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
    if (this.deps.nativeOverlay?.available) return this.nativeVisible ? 1 : 0;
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
    if (this.deps.nativeOverlay?.available) {
      if (annotations.length === 0) {
        this.hideAll();
        return;
      }
      const items = annotations
        .filter(item => !item.obscured)
        .map(item => {
          const color = resolveColorTokens(item.color).stroke;
          const isBroadPen = item.inkTool === 'pen6' || item.inkTool === 'pen7' || item.inkTool === 'bg';
          const symbol = item.shape === 'arrow'
            ? 'arrow.up.right'
            : item.shape === 'circle' || item.shape === 'arc'
              ? 'hand.tap.fill'
              : 'sparkles';
          const extra = {
            ...(item.expiresAtMs !== undefined ? { expiresAtMs: item.expiresAtMs } : {}),
            symbol,
          };
          if (item.points && item.points.length >= 2) {
            return {
              kind: item.shape === 'arrow' ? 'arrow' : 'stroke',
              points: item.points.map(pt => ({ x: pt.x, y: pt.y })),
              color,
              width: item.strokeWidthPx ?? (isBroadPen ? 14 : 4.5),
              opacity: isBroadPen ? 0.42 : 0.95,
              ...extra,
              ...(item.label ? { label: item.label, labelX: item.points[0]!.x, labelY: item.points[0]!.y - 26 } : {}),
            };
          }
          if (item.shape === 'circle' || item.shape === 'arc') {
            const w = item.width ?? (item.radius ? item.radius * 2 : 48);
            const h = item.height ?? w;
            return {
              kind: 'ring',
              x: item.x,
              y: item.y,
              radius: item.radius ?? Math.max(18, Math.max(w, h) / 2),
              color,
              width: item.strokeWidthPx ?? 4.0,
              ...extra,
              ...(item.label ? { label: item.label, labelX: item.x, labelY: Math.max(12, item.y - 36) } : {}),
            };
          }
          return {
            kind: 'box',
            x: item.x,
            y: item.y,
            width: Math.max(24, item.width ?? 120),
            height: Math.max(24, item.height ?? 44),
            color,
            strokeWidth: item.strokeWidthPx ?? 3.5,
            ...extra,
            ...(item.label ? { label: item.label, labelX: item.x, labelY: Math.max(12, item.y - 36) } : {}),
          };
        });
      this.nativeVisible = items.length > 0;
      void this.deps.nativeOverlay.guide({ visible: this.nativeVisible, items });
      return;
    }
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
        if (!items || items.length === 0) {
          this.platterRegions.delete(display.id);
          continue;
        }
        const window = this.ensureWindow(display);
        const draggableBoxes = items
          .filter(item => item.shape === 'platter' && item.draggable !== false && !item.obscured)
          .map(item => annotationVisualBounds(item));
        if (draggableBoxes.length > 0) this.platterRegions.set(display.id, draggableBoxes);
        else this.platterRegions.delete(display.id);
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
            this.dismissRegions.set(key, { groupBounds: pill.groupBounds, pillBounds: pill.bounds });
            const pillWindow = this.ensureDismissWindow(key, pill.bounds);
            pillWindow.setBounds(pill.bounds);
            const pillHtml = guideDismissPillHtml(pill.groupId, pill.color);
            void pillWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pillHtml)}`);
            // Hover-reveal: only show the dismiss pill while the pointer hovers near this group.
            this.syncDismissPillVisibility(key, pillWindow);
          }
        }
      }

      for (const [key, win] of [...this.dismissWindows.entries()]) {
        if (!activeDismissKeys.has(key)) {
          if (!win.isDestroyed()) { try { win.destroy(); } catch { /* already gone */ } }
          this.dismissWindows.delete(key);
          this.dismissRegions.delete(key);
        }
      }
      this.ensureHoverPoll(activeDismissKeys.size > 0 || this.platterRegions.size > 0);
    } catch (error) {
      this.deps.log(`screen guide overlay render failed: ${String(error)}`);
    }
  }

  hideAll(): void {
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.guide({ visible: false, clear: true });
    }
    for (const window of this.windows.values()) {
      if (window.isDestroyed()) continue;
      try { if (window.isVisible()) window.hide(); }
      catch (error) { this.deps.log(`screen guide overlay hide failed: ${String(error)}`); }
    }
    this.destroyDismissWindows();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.guide({ visible: false, clear: true });
    }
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
      window = createOverlayWindow(this.deps.nativeOverlay, guideWindowOptions(display.bounds));
      configureClickThroughOverlay(window, message => this.deps.log(message));
      applyOverlayCaptureProtection(window, message => this.deps.log(message));
      window.webContents.on('will-navigate', (event, url) => {
        if (url.startsWith('https://klaus-guide.invalid/drag-start/')) {
          event.preventDefault();
          this.draggingDisplays.add(display.id);
          this.platterInteractive.set(display.id, true);
          window?.setIgnoreMouseEvents(false);
          return;
        }
        if (url.startsWith('https://klaus-guide.invalid/drag-end/')) {
          event.preventDefault();
          this.draggingDisplays.delete(display.id);
          return;
        }
        const moved = parseGuideMoveNavigation(url);
        if (!moved) return;
        event.preventDefault();
        this.draggingDisplays.delete(display.id);
        this.deps.onMovePlatter?.(moved.id, moved.dx, moved.dy);
      });
      window.on('closed', () => {
        if (this.windows.get(display.id) === window) this.windows.delete(display.id);
        this.platterRegions.delete(display.id);
        this.platterInteractive.delete(display.id);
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
      win = createOverlayWindow(this.deps.nativeOverlay, guideWindowOptions(bounds));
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

  private syncDismissPillVisibility(key: string, win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const region = this.dismissRegions.get(key);
    if (!region) return;
    try {
      const pt = screen.getCursorScreenPoint();
      const pad = 44;
      const inGroup =
        pt.x >= region.groupBounds.x - pad
        && pt.x <= region.groupBounds.x + region.groupBounds.width + pad
        && pt.y >= region.groupBounds.y - pad
        && pt.y <= region.groupBounds.y + region.groupBounds.height + pad;
      const inPill =
        pt.x >= region.pillBounds.x - 16
        && pt.x <= region.pillBounds.x + region.pillBounds.width + 16
        && pt.y >= region.pillBounds.y - 16
        && pt.y <= region.pillBounds.y + region.pillBounds.height + 16;
      if (inGroup || inPill) {
        if (!win.isVisible()) win.showInactive();
      } else if (win.isVisible()) {
        win.hide();
      }
    } catch {
      // Ignore transient cursor query errors on headless environments.
    }
  }

  private ensureHoverPoll(active: boolean): void {
    if (!active) {
      if (this.hoverPollTimer) {
        clearInterval(this.hoverPollTimer);
        this.hoverPollTimer = undefined;
      }
      return;
    }
    if (this.hoverPollTimer) return;
    this.hoverPollTimer = setInterval(() => {
      if (this.destroyed || (this.dismissWindows.size === 0 && this.platterRegions.size === 0)) {
        this.ensureHoverPoll(false);
        return;
      }
      for (const [key, win] of this.dismissWindows.entries()) {
        this.syncDismissPillVisibility(key, win);
      }
      try {
        const pt = screen.getCursorScreenPoint();
        for (const [displayId, boxes] of this.platterRegions.entries()) {
          const win = this.windows.get(displayId);
          if (!win || win.isDestroyed()) continue;
          const overPlatter = this.draggingDisplays.has(displayId) || boxes.some(b =>
            pt.x >= b.x && pt.x <= b.x + b.width && pt.y >= b.y && pt.y <= b.y + b.height,
          );
          if (this.platterInteractive.get(displayId) !== overPlatter) {
            this.platterInteractive.set(displayId, overPlatter);
            win.setIgnoreMouseEvents(!overPlatter, overPlatter ? undefined : { forward: true });
          }
        }
      } catch {
        // Ignore transient cursor query errors on headless environments.
      }
    }, 90);
    this.hoverPollTimer.unref?.();
  }

  private destroyDismissWindows(): void {
    this.ensureHoverPoll(false);
    this.dismissRegions.clear();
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
