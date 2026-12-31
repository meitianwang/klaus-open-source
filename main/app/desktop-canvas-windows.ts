import type { NativeOverlayBridge } from './native-overlay-bridge';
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
  nativeOverlay?: NativeOverlayBridge;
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

function canvasDrawing(spec: DesktopCanvasSpec) {
  const w = Math.max(120, Math.round(spec.bounds.width));
  const h = Math.max(90, Math.round(spec.bounds.height));
  const svgParts: string[] = [];
  const rasterInkCommands: Array<{
    tool: ScreenGuideInkTool;
    color: string;
    width: number;
    opacity: number;
    dash?: number[];
    linecap: 'round' | 'square';
    points?: Array<{ x: number; y: number }>;
    rect?: { x: number; y: number; w: number; h: number; r: number };
    text?: { x: number; y: number; value: string; size: number };
  }> = [];

  for (const item of spec.annotations) {
    const stroke = resolveColor(item.color);
    const lx = item.x - spec.bounds.x;
    const ly = item.y - spec.bounds.y;
    if (item.shape === 'ink') {
      const tool: ScreenGuideInkTool = item.inkTool ?? 'pen';
      const style = INK_TOOL_STROKE_SPEC[tool] ?? INK_TOOL_STROKE_SPEC.pen;
      const sw = item.strokeWidthPx ?? style.width;
      const dash = style.dash ? style.dash.split(/\s+/).map(Number).filter(Number.isFinite) : undefined;
      if (tool === 'bg') {
        rasterInkCommands.push({
          tool,
          color: stroke,
          width: sw,
          opacity: style.opacity,
          linecap: style.linecap,
          rect: { x: lx, y: ly, w: item.width ?? w, h: item.height ?? h, r: item.radius ?? 14 },
        });
      } else if (tool === 'text1' && item.label) {
        rasterInkCommands.push({
          tool,
          color: stroke,
          width: sw,
          opacity: style.opacity,
          linecap: style.linecap,
          text: { x: lx, y: ly, value: item.label, size: Math.max(13, sw * 8) },
        });
      } else if (item.points && item.points.length >= 2) {
        rasterInkCommands.push({
          tool,
          color: stroke,
          width: sw,
          opacity: style.opacity,
          dash,
          linecap: style.linecap,
          points: item.points.map(p => ({ x: p.x - spec.bounds.x, y: p.y - spec.bounds.y })),
        });
        if (tool === 'selection') {
          const pts = item.points.map(p => `${num(p.x - spec.bounds.x)},${num(p.y - spec.bounds.y)}`).join(' ');
          svgParts.push(
            `<polyline class="canvas-marching-ants" points="${pts}" fill="none" stroke="${stroke}" stroke-width="${num(sw)}" stroke-dasharray="7 5" stroke-linecap="round" stroke-linejoin="round" />`,
          );
        }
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
        `<text x="${num(lx)}" y="${num(Math.max(18, ly - 8))}" fill="#f8fafc" stroke="rgba(15,23,42,0.72)" stroke-width="3" paint-order="stroke" font-size="13" font-weight="600">${escapeHtml(item.label)}</text>`,
      );
    }
  }

  return { w, h, svgParts, rasterInkCommands };
}

export function desktopCanvasHtml(spec: DesktopCanvasSpec): string {
  const { w, h, svgParts, rasterInkCommands } = canvasDrawing(spec);
  // Translucent frosted frame instead of an opaque white block so underlying desktop content stays legible.
  const frostedBg = spec.frosted !== false
    ? `background:${spec.tint ?? 'rgba(15, 23, 42, 0.16)'};backdrop-filter:blur(12px) saturate(145%);-webkit-backdrop-filter:blur(12px) saturate(145%);border:1px solid rgba(255,255,255,0.34);box-shadow:0 16px 40px rgba(15,23,42,0.28), inset 0 1px 0 rgba(255,255,255,0.28);`
    : 'background:transparent;border:1px dashed rgba(255,255,255,0.25);';
  const safeCommandsJson = JSON.stringify(rasterInkCommands).replace(/</g, '\\u003c');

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
    position: absolute; top: 8px; left: 10px; right: 10px; z-index: 3;
    display: flex; align-items: center; justify-content: space-between;
    -webkit-app-region: drag;
  }
  .canvas-title {
    font-size: 11px; font-weight: 600; color: rgba(248, 250, 252, 0.92);
    padding: 3px 9px; border-radius: 999px; background: rgba(15, 23, 42, 0.52);
    border: 1px solid rgba(255, 255, 255, 0.16);
  }
  .canvas-close {
    -webkit-app-region: no-drag;
    width: 22px; height: 22px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.25);
    background: rgba(15, 23, 42, 0.62); color: #f8fafc; font-size: 13px; line-height: 1;
    display: flex; align-items: center; justify-content: center; text-decoration: none;
    opacity: 0.35; transition: opacity 150ms ease, background 150ms ease;
  }
  .canvas-shell:hover .canvas-close, .canvas-close:focus {
    opacity: 1; background: rgba(239, 68, 68, 0.9); color: #ffffff;
  }
  canvas.canvas-ink-raster, svg.canvas-stage {
    position: absolute; inset: 0; width: 100%; height: 100%; display: block; pointer-events: none;
  }
  canvas.canvas-ink-raster { z-index: 1; }
  svg.canvas-stage { z-index: 2; }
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
  <div class="canvas-shell" data-canvas-id="${escapeHtml(spec.id)}" data-raster-eraser="destination-out">
    <div class="canvas-header">
      ${spec.title ? `<span class="canvas-title">${escapeHtml(spec.title)}</span>` : '<span></span>'}
      <a class="canvas-close" href="klaus-canvas-close://${encodeURIComponent(spec.id)}" aria-label="Close canvas">&times;</a>
    </div>
    <canvas id="canvas-ink-raster" class="canvas-ink-raster" width="${w}" height="${h}"></canvas>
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
  <script>
    (function() {
      var canvas = document.getElementById('canvas-ink-raster');
      if (!canvas) return;
      var ctx = canvas.getContext('2d');
      if (!ctx) return;
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      var w = ${w}, h = ${h};
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.scale(dpr, dpr);
      var commands = ${safeCommandsJson};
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
          ctx.font = '600 ' + cmd.text.size + 'px -apple-system, BlinkMacSystemFont, sans-serif';
          ctx.fillText(cmd.text.value, cmd.text.x, cmd.text.y);
        } else if (cmd.points && cmd.points.length >= 2 && cmd.tool !== 'selection') {
          ctx.beginPath();
          ctx.moveTo(cmd.points[0].x, cmd.points[0].y);
          for (var j = 1; j < cmd.points.length; j++) ctx.lineTo(cmd.points[j].x, cmd.points[j].y);
          ctx.stroke();
        }
        ctx.restore();
      }
    })();
  </script>
</body>
</html>`;
}

export class DesktopCanvasWindowManager {
  private readonly windows = new Map<string, BrowserWindow>();
  private readonly specs = new Map<string, DesktopCanvasSpec>();
  private disposed = false;

  private readonly unsubscribe?: () => void;
  constructor(private readonly deps: DesktopCanvasManagerDependencies) {
    this.unsubscribe = deps.nativeOverlay?.onAction(event => {
      if (event.surface === 'canvas' && event.action === 'close' && event.requestId && this.closeCanvas(event.requestId)) {
        deps.onCanvasClosed?.(event.requestId);
      }
    });
  }

  get count(): number {
    return this.specs.size;
  }

  listIds(): string[] {
    return [...this.specs.keys()];
  }

  upsert(spec: DesktopCanvasSpec): void {
    if (this.disposed || (!this.deps.nativeOverlay?.available && (!BrowserWindow || !screen))) return;
    if (!this.specs.has(spec.id) && this.specs.size >= DESKTOP_CANVAS_MAX_WINDOWS) {
      const oldest = this.specs.keys().next().value;
      if (oldest) this.closeCanvas(oldest);
    }
    if (process.platform !== 'darwin') this.specs.set(spec.id, spec);
    const clamped = this.clampToDisplays(spec.bounds);
    if (process.platform === 'darwin') {
      if (!this.deps.nativeOverlay?.available) {
        this.deps.log?.('Native canvas panel unavailable');
        return;
      }
      this.specs.set(spec.id, spec);
      const { w, h, rasterInkCommands } = canvasDrawing({ ...spec, bounds: clamped });
      const shapes = spec.annotations.filter(a => a.shape !== 'ink').map(a => ({
        shape: a.shape, color: resolveColor(a.color), label: a.label, width: a.width, height: a.height, radius: a.radius,
        x: a.x - clamped.x, y: a.y - clamped.y, toX: (a.toX ?? a.x) - clamped.x, toY: (a.toY ?? a.y) - clamped.y,
      }));
      void this.deps.nativeOverlay.utility('canvas', true, {
        id: spec.id, title: spec.title, x: clamped.x, y: clamped.y, width: w, height: h, shapes,
        frosted: spec.frosted !== false, tint: spec.tint && resolveColor(spec.tint), ink: rasterInkCommands,
        captureVisible: this.deps.allowCapture?.() === true,
      }).then(result => { if (!result && this.specs.get(spec.id) === spec) this.specs.delete(spec.id); });
      return;
    }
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
        if (this.windows.get(spec.id) === win) {
          this.windows.delete(spec.id);
          this.specs.delete(spec.id);
        }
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
    const existed = this.specs.delete(canvasId);
    if (existed && this.deps.nativeOverlay?.available) {
      void this.deps.nativeOverlay.utility('canvas', false, { id: canvasId });
      return true;
    }
    const win = this.windows.get(canvasId);
    if (!win) return false;
    this.windows.delete(canvasId);
    if (!win.isDestroyed()) {
      try { win.destroy(); } catch { /* already gone */ }
    }
    return true;
  }

  clearAll(): void {
    for (const id of this.specs.keys()) this.closeCanvas(id);
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch { /* already gone */ }
      }
    }
    this.windows.clear();
  }

  destroy(): void {
    this.disposed = true;
    this.unsubscribe?.();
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
