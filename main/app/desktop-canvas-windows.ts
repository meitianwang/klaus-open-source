import { BrowserWindow, screen } from 'electron';
import type { Bounds } from '../services/computer-use/types';
import type { ScreenGuideAnnotation, ScreenGuideInkTool } from '../services/computer-use/screen-guide';
import { applyOverlayCaptureProtection } from './computer-use-overlay';

/**
 * Independent floating desktop canvas windows (up to 32 concurrent canvases).
 * Each canvas hosts frosted-glass backdrops, vector guides, and 11-tool hand-drawn
 * ink sketches that can be moved or dismissed independently without cluttering the
 * full-screen overlay layer.
 */
export const DESKTOP_CANVAS_WINDOW_TITLE = 'Klaus Desktop Canvas';
export const DESKTOP_CANVAS_MAX_WINDOWS = 32;

export interface DesktopCanvasSpec {
  id: string;
  title?: string;
  bounds: Bounds;
  frosted?: boolean;
  tint?: string;
  annotations: readonly ScreenGuideAnnotation[];
}

export interface DesktopCanvasManagerDependencies {
  log(message: string): void;
  onCanvasClosed?(canvasId: string): void;
  allowCapture?: () => boolean;
}

const INK_TOOL_STROKE_SPEC: Record<ScreenGuideInkTool, { width: number; opacity: number; dash?: string; filter?: string; linecap: 'round' | 'square' }> = {
  pen: { width: 3.2, opacity: 0.96, linecap: 'round' },
  pen2: { width: 5.5, opacity: 0.92, linecap: 'round' },
  pen3: { width: 2.2, opacity: 0.85, dash: '2 2.5', linecap: 'round' },
  pen4: { width: 12, opacity: 0.36, linecap: 'square' },
  pen5: { width: 7.5, opacity: 0.82, filter: 'url(#canvas-glow)', linecap: 'round' },
  pen6: { width: 4.5, opacity: 0.78, dash: '8 3 2 3', linecap: 'round' },
  pen7: { width: 9.5, opacity: 0.64, linecap: 'round' },
  eraser: { width: 16, opacity: 0.9, linecap: 'round' },
  selection: { width: 2.2, opacity: 0.95, dash: '7 5', linecap: 'round' },
  bg: { width: 0, opacity: 0.22, linecap: 'round' },
  text1: { width: 1.5, opacity: 0.96, linecap: 'round' },
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function num(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '0';
}

function resolveColor(color: string): string {
  switch (color) {
    case 'accent': return '#2563eb';
    case 'warning': return '#d97706';
    case 'success': return '#059669';
    case 'danger': return '#dc2626';
    default: return color.startsWith('#') ? color : '#2563eb';
  }
}

export function desktopCanvasHtml(spec: DesktopCanvasSpec): string {
  const w = Math.max(120, Math.round(spec.bounds.width));
  const h = Math.max(90, Math.round(spec.bounds.height));
  const svgParts: string[] = [];

  for (const item of spec.annotations) {
    const stroke = resolveColor(item.color);
    const lx = item.x - spec.bounds.x;
    const ly = item.y - spec.bounds.y;
    if (item.shape === 'ink') {
      const tool: ScreenGuideInkTool = item.inkTool ?? 'pen';
      const style = INK_TOOL_STROKE_SPEC[tool] ?? INK_TOOL_STROKE_SPEC.pen;
      const sw = item.strokeWidthPx ?? style.width;
      if (tool === 'bg') {
        svgParts.push(
          `<rect x="${num(lx)}" y="${num(ly)}" width="${num(item.width ?? w)}" height="${num(item.height ?? h)}" rx="14" fill="${stroke}" fill-opacity="${style.opacity}" />`,
        );
      } else if (tool === 'text1' && item.label) {
        svgParts.push(
          `<text x="${num(lx)}" y="${num(ly)}" fill="${stroke}" font-size="${num(Math.max(13, sw * 8))}" font-weight="600" font-family="-apple-system, BlinkMacSystemFont, sans-serif">${escapeHtml(item.label)}</text>`,
        );
      } else if (item.points && item.points.length >= 2) {
        const pts = item.points.map(p => `${num(p.x - spec.bounds.x)},${num(p.y - spec.bounds.y)}`).join(' ');
        const dashAttr = style.dash ? ` stroke-dasharray="${style.dash}"` : '';
        const filterAttr = style.filter ? ` filter="${style.filter}"` : '';
        const animClass = tool === 'selection' ? ' class="canvas-marching-ants"' : '';
        const strokeColor = tool === 'eraser' ? 'rgba(255,255,255,0.88)' : stroke;
        svgParts.push(
          `<polyline${animClass} points="${pts}" fill="none" stroke="${strokeColor}" stroke-width="${num(sw)}" stroke-opacity="${style.opacity}" stroke-linecap="${style.linecap}" stroke-linejoin="round"${dashAttr}${filterAttr} />`,
        );
      }
    } else if (item.shape === 'rect') {
      svgParts.push(
        `<rect x="${num(lx)}" y="${num(ly)}" width="${num(item.width ?? 80)}" height="${num(item.height ?? 50)}" rx="${num(item.radius ?? 10)}" fill="${stroke}" fill-opacity="0.14" stroke="${stroke}" stroke-width="2.5" />`,
      );
    } else if (item.shape === 'circle') {
      svgParts.push(
        `<ellipse cx="${num(lx)}" cy="${num(ly)}" rx="${num((item.width ?? 48) / 2)}" ry="${num((item.height ?? 48) / 2)}" fill="${stroke}" fill-opacity="0.14" stroke="${stroke}" stroke-width="2.5" />`,
      );
    } else if (item.shape === 'arrow' || item.shape === 'line') {
      const tx = (item.toX ?? item.x) - spec.bounds.x;
      const ty = (item.toY ?? item.y) - spec.bounds.y;
      svgParts.push(
        `<line x1="${num(lx)}" y1="${num(ly)}" x2="${num(tx)}" y2="${num(ty)}" stroke="${stroke}" stroke-width="3" stroke-linecap="round" />`,
      );
    }
    if (item.label && item.shape !== 'ink') {
      svgParts.push(
        `<text x="${num(lx)}" y="${num(Math.max(18, ly - 8))}" fill="#0f172a" font-size="13" font-weight="600">${escapeHtml(item.label)}</text>`,
      );
    }
  }

  const frostedBg = spec.frosted !== false
    ? `background:${spec.tint ?? 'rgba(255, 255, 255, 0.72)'};backdrop-filter:blur(24px) saturate(180%);-webkit-backdrop-filter:blur(24px) saturate(180%);border:1px solid rgba(255,255,255,0.58);box-shadow:0 18px 46px rgba(15,23,42,0.22);`
    : 'background:transparent;';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  }
  .canvas-shell {
    position: relative; width: 100%; height: 100%; border-radius: 18px; overflow: hidden;
    ${frostedBg}
  }
  .canvas-header {
    position: absolute; top: 8px; left: 10px; right: 10px; z-index: 2;
    display: flex; align-items: center; justify-content: space-between;
    -webkit-app-region: drag;
  }
  .canvas-title {
    font-size: 11px; font-weight: 600; color: rgba(15, 23, 42, 0.72);
    padding: 3px 9px; border-radius: 999px; background: rgba(255, 255, 255, 0.65);
  }
  .canvas-close {
    -webkit-app-region: no-drag;
    width: 22px; height: 22px; border-radius: 999px; border: 1px solid rgba(15,23,42,0.12);
    background: rgba(255, 255, 255, 0.84); color: #334155; font-size: 13px; line-height: 1;
    display: flex; align-items: center; justify-content: center; text-decoration: none;
    opacity: 0.25; transition: opacity 150ms ease, background 150ms ease;
  }
  .canvas-shell:hover .canvas-close, .canvas-close:focus {
    opacity: 1; background: rgba(239, 68, 68, 0.14); color: #dc2626;
  }
  svg.canvas-stage {
    position: absolute; inset: 0; width: 100%; height: 100%; display: block;
  }
  .canvas-marching-ants {
    animation: canvas-ants 700ms linear infinite;
  }
  @keyframes canvas-ants {
    from { stroke-dashoffset: 0; }
    to { stroke-dashoffset: -24; }
  }
</style>
</head>
<body>
  <div class="canvas-shell" data-canvas-id="${escapeHtml(spec.id)}">
    <div class="canvas-header">
      ${spec.title ? `<span class="canvas-title">${escapeHtml(spec.title)}</span>` : '<span></span>'}
      <a class="canvas-close" href="klaus-canvas-close://${encodeURIComponent(spec.id)}" aria-label="Close canvas">&times;</a>
    </div>
    <svg class="canvas-stage" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <filter id="canvas-glow" x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="3.5" result="blur" />
          <feMerge><feMergeNode in="blur" /><feMergeNode in="SourceGraphic" /></feMerge>
        </filter>
      </defs>
      ${svgParts.join('')}
    </svg>
  </div>
</body>
</html>`;
}

export class DesktopCanvasWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly specs = new Map<string, DesktopCanvasSpec>();
  private disposed = false;

  constructor(private readonly deps: DesktopCanvasManagerDependencies) {}

  get count(): number {
    return this.windows.size;
  }

  listIds(): string[] {
    return [...this.specs.keys()];
  }

  upsert(spec: DesktopCanvasSpec): void {
    if (this.disposed || !BrowserWindow || !screen) return;
    if (!this.windows.has(spec.id) && this.windows.size >= DESKTOP_CANVAS_MAX_WINDOWS) {
      const oldest = this.windows.keys().next().value;
      if (oldest) this.closeCanvas(oldest);
    }
    this.specs.set(spec.id, spec);
    const clamped = this.clampToDisplays(spec.bounds);
    let win = this.windows.get(spec.id);
    if (!win || win.isDestroyed()) {
      win = new BrowserWindow({
        title: DESKTOP_CANVAS_WINDOW_TITLE,
        x: Math.round(clamped.x),
        y: Math.round(clamped.y),
        width: Math.max(120, Math.round(clamped.width)),
        height: Math.max(90, Math.round(clamped.height)),
        show: false,
        frame: false,
        transparent: true,
        resizable: false,
        movable: true,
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
      applyOverlayCaptureProtection(win, this.deps.log, process.platform, { allowCapture: this.deps.allowCapture?.() === true });
      win.webContents.on('will-navigate', (event, url) => {
        if (!url.startsWith('klaus-canvas-close://')) return;
        event.preventDefault();
        const id = decodeURIComponent(url.slice('klaus-canvas-close://'.length));
        this.closeCanvas(id);
        this.deps.onCanvasClosed?.(id);
      });
      win.on('closed', () => {
        if (this.windows.get(spec.id) === win) this.windows.delete(spec.id);
      });
      this.windows.set(spec.id, win);
    } else {
      win.setBounds({
        x: Math.round(clamped.x),
        y: Math.round(clamped.y),
        width: Math.max(120, Math.round(clamped.width)),
        height: Math.max(90, Math.round(clamped.height)),
      });
    }
    const html = desktopCanvasHtml({ ...spec, bounds: clamped });
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    if (!win.isVisible()) win.showInactive();
  }

  closeCanvas(canvasId: string): boolean {
    this.specs.delete(canvasId);
    const win = this.windows.get(canvasId);
    if (!win) return false;
    this.windows.delete(canvasId);
    if (!win.isDestroyed()) {
      try { win.destroy(); } catch { /* already gone */ }
    }
    return true;
  }

  clearAll(): void {
    this.specs.clear();
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch { /* already gone */ }
      }
    }
    this.windows.clear();
  }

  destroy(): void {
    this.disposed = true;
    this.clearAll();
  }

  private clampToDisplays(bounds: Bounds): Bounds {
    try {
      const display = screen.getDisplayNearestPoint({
        x: Math.round(bounds.x + bounds.width / 2),
        y: Math.round(bounds.y + bounds.height / 2),
      });
      const area = display.workArea;
      const w = Math.min(bounds.width, Math.max(120, area.width - 16));
      const h = Math.min(bounds.height, Math.max(90, area.height - 16));
      const x = Math.max(area.x + 8, Math.min(area.x + area.width - w - 8, bounds.x));
      const y = Math.max(area.y + 8, Math.min(area.y + area.height - h - 8, bounds.y));
      return { x, y, width: w, height: h };
    } catch {
      return bounds;
    }
  }
}
