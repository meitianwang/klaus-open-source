import type { NativeOverlayBridge } from './native-overlay-bridge';
import { BrowserWindow, screen, shell } from 'electron';
import type { ComputerUseDiagnosticsSnapshot } from '../services/computer-use/diagnostics-trace';

export const DIAGNOSTICS_HUD_WINDOW_TITLE = 'Klaus Computer Use Diagnostics';
export const DIAGNOSTICS_OPEN_LOGS_URL = 'https://klaus-diag.invalid/open-drawing-logs';

/**
 * Interactive hit zone for the diagnostics HUD header/action link (`绘图日志` / `Logs`).
 * Keeps the rest of the HUD fully click-through while letting the user click the link.
 */
export function isCursorOverHudInteractiveRegion(
  cursor: { x: number; y: number },
  winBounds: { x: number; y: number; width: number; height: number },
): boolean {
  const relX = cursor.x - winBounds.x;
  const relY = cursor.y - winBounds.y;
  return relX >= winBounds.width - 140 && relX <= winBounds.width && relY >= 0 && relY <= 38;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function yieldLabel(state: string, zh: boolean): string {
  if (!zh) return state;
  switch (state) {
    case 'idle': return '待机';
    case 'yielding:pointer': return '正在让行（指针移动）';
    case 'yielding:click': return '正在让行（点击）';
    case 'yielding:keyboard': return '正在让行（键盘）';
    case 'yielding:input': return '正在让行（用户输入）';
    default: return state;
  }
}

function diagnosticsLabels(snapshot: ComputerUseDiagnosticsSnapshot, language: 'zh' | 'en') {
  const zh = language === 'zh';
  const fgLabel = snapshot.foregroundApp
    ? `${snapshot.foregroundApp}${snapshot.foregroundWindowId ? ` (#${snapshot.foregroundWindowId})` : ''}`
    : (zh ? '未知' : 'Unknown');
  const boundsLabel = snapshot.foregroundWindowBounds
    ? `${Math.round(snapshot.foregroundWindowBounds.x)},${Math.round(snapshot.foregroundWindowBounds.y)} ${Math.round(snapshot.foregroundWindowBounds.width)}×${Math.round(snapshot.foregroundWindowBounds.height)}`
    : '—';
  const secureLabel = snapshot.secureInputActive
    ? `${zh ? '已锁定' : 'LOCKED'}${snapshot.secureInputPid ? ` (PID ${snapshot.secureInputPid})` : ''}`
    : snapshot.secureDesktopActive
      ? (zh ? '安全桌面' : 'SECURE DESKTOP')
      : (zh ? '正常' : 'Clear');
  const frameGateLabel = `${snapshot.frameGate.skippedFrames}/${snapshot.frameGate.totalFrames} (${snapshot.frameGate.hitRatePct}%)`;
  const guideLabel = snapshot.latestGuideMapping
    ? `${snapshot.latestGuideMapping.kind}: ${snapshot.latestGuideMapping.summary}`
    : (zh ? '无最近标注' : 'No recent guide');
  const virtualInputLabel = snapshot.virtualInputRoutingActive
    ? (zh ? '活跃 (盲打直达岛)' : 'Active (Routed)')
    : (zh ? '待机' : 'Standby');

  return { zh, fgLabel, boundsLabel, secureLabel, frameGateLabel, guideLabel, virtualInputLabel };
}

export function diagnosticsHudHtml(snapshot: ComputerUseDiagnosticsSnapshot, language: 'zh' | 'en' = 'en'): string {
  const { zh, fgLabel, boundsLabel, secureLabel, frameGateLabel, guideLabel, virtualInputLabel } = diagnosticsLabels(snapshot, language);
  return `<!DOCTYPE html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; pointer-events: none; user-select: none; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .hud {
    margin: 6px;
    padding: 9px 11px;
    border-radius: 10px;
    background: rgba(15, 23, 42, 0.88);
    color: #e2e8f0;
    border: 1px solid rgba(148, 163, 184, 0.28);
    font-size: 11px;
    line-height: 1.45;
  }
  .title-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 4px; }
  .title { font-weight: 700; color: #93c5fd; letter-spacing: 0.02em; }
  .logs-link {
    pointer-events: auto;
    font-size: 10px; font-weight: 600; color: #38bdf8; text-decoration: none;
    padding: 1px 6px; border-radius: 999px; border: 1px solid rgba(56, 189, 248, 0.4);
    background: rgba(56, 189, 248, 0.12);
  }
  .row { display: flex; justify-content: space-between; gap: 10px; }
  .k { color: #94a3b8; flex: none; }
  .v { color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
  .v.warn { color: #fbbf24; font-weight: 700; }
  .v.ok { color: #34d399; font-weight: 700; }
</style>
</head>
<body>
  <div class="hud" id="cu-diag-hud" data-secure-input="${snapshot.secureInputActive ? '1' : '0'}" data-virtual-input="${snapshot.virtualInputRoutingActive ? '1' : '0'}">
    <div class="title-bar">
      <div class="title">${escapeHtml(zh ? '控屏诊断 HUD' : 'Computer Use Diagnostics HUD')}</div>
      <a class="logs-link" id="diag-open-logs" href="${DIAGNOSTICS_OPEN_LOGS_URL}">${escapeHtml(zh ? '绘图日志' : 'Drawing Logs')}</a>
    </div>
    <div class="row"><span class="k">${zh ? '前台窗口' : 'Foreground'}</span><span class="v" id="diag-fg">${escapeHtml(fgLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '窗口边界' : 'Bounds'}</span><span class="v" id="diag-bounds">${escapeHtml(boundsLabel)}</span></div>
    <div class="row"><span class="k">Secure Input</span><span class="v${snapshot.secureInputActive || snapshot.secureDesktopActive ? ' warn' : ''}" id="diag-secure">${escapeHtml(secureLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '虚拟输入路由' : 'Virtual Input'}</span><span class="v${snapshot.virtualInputRoutingActive ? ' ok' : ''}" id="diag-virtual-input">${escapeHtml(virtualInputLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '帧门控跳过' : 'Frame Gate'}</span><span class="v" id="diag-frame">${escapeHtml(frameGateLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '让权状态' : 'Yield'}</span><span class="v" id="diag-yield">${escapeHtml(yieldLabel(snapshot.softYieldState, zh))}</span></div>
    <div class="row"><span class="k">${zh ? '绘图追踪' : 'Draw Trace'}</span><span class="v" id="diag-trace">${escapeHtml(snapshot.drawingTraceEnabled ? (zh ? '已开启' : 'On') : (zh ? '关闭' : 'Off'))}</span></div>
    <div class="row"><span class="k">${zh ? '最近标注' : 'Guide'}</span><span class="v" id="diag-guide">${escapeHtml(guideLabel)}</span></div>
  </div>
  <script>
    window.__klausUpdateDiagHud = function(d) {
      var set = function(id, text, cls) {
        var el = document.getElementById(id);
        if (!el) return;
        el.textContent = text;
        if (typeof cls === 'string') el.className = cls;
      };
      set('diag-fg', d.fgLabel);
      set('diag-bounds', d.boundsLabel);
      set('diag-secure', d.secureLabel, d.secureWarn ? 'v warn' : 'v');
      set('diag-virtual-input', d.virtualInputLabel, d.virtualInputActive ? 'v ok' : 'v');
      set('diag-frame', d.frameGateLabel);
      set('diag-yield', d.softYieldState);
      set('diag-trace', d.traceLabel);
      set('diag-guide', d.guideLabel);
    };
  </script>
</body>
</html>`;
}

/**
 * Click-through, screenshot-excluded floating developer HUD showing live
 * foreground window, Secure Input PID, frame-gate hit rate, and guide mapping.
 */
export class ComputerUseDiagnosticsHud {
  private window: BrowserWindow | undefined;
  private windowReady = false;
  private destroyed = false;
  private lastHtml = '';
  private lastDiagnosticsDir = '';
  private hoverPoller: NodeJS.Timeout | undefined;
  private mouseInteractive = false;

  private nativeVisible = false;
  private readonly unsubscribe?: () => void;
  constructor(private readonly deps: { nativeOverlay?: NativeOverlayBridge; language(): 'zh' | 'en'; log?(message: string): void; onOpenDrawingLogs?: () => void }) {
    this.unsubscribe = deps.nativeOverlay?.onAction(event => {
      if (!this.nativeVisible || event.surface !== 'diagnostics' || event.action !== 'logs') return;
      if (deps.onOpenDrawingLogs) deps.onOpenDrawingLogs();
      else if (this.lastDiagnosticsDir) void shell.openPath(this.lastDiagnosticsDir).catch(() => {});
    });
  }

  update(snapshot: ComputerUseDiagnosticsSnapshot): void {
    if (this.destroyed) return;
    this.lastDiagnosticsDir = snapshot.diagnosticsDir;
    if (!snapshot.hudEnabled) {
      this.hide();
      return;
    }
    if (process.platform === 'darwin') {
      if (!this.deps.nativeOverlay?.available) {
        this.deps.log?.('Native diagnostics panel unavailable');
        return;
      }
      const language = this.deps.language();
      this.nativeVisible = true;
      void this.deps.nativeOverlay.utility('diagnostics', true, {
        ...diagnosticsLabels(snapshot, language), language, softYield: yieldLabel(snapshot.softYieldState, language === 'zh'),
        trace: snapshot.drawingTraceEnabled, warning: snapshot.secureInputActive || snapshot.secureDesktopActive,
      });
      return;
    }
    const win = this.ensureWindow();
    const area = screen.getPrimaryDisplay().workArea;
    const width = 342;
    const height = 168;
    win.setBounds({
      x: Math.round(area.x + 14),
      y: Math.round(area.y + area.height - height - 14),
      width,
      height,
    });
    const lang = this.deps.language();
    const zh = lang === 'zh';
    if (!this.windowReady) {
      const html = diagnosticsHudHtml(snapshot, lang);
      if (html !== this.lastHtml) {
        this.lastHtml = html;
        void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(err => {
          this.deps.log?.(`diagnostics-hud render failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } else {
      const payload = {
        fgLabel: snapshot.foregroundApp
          ? `${snapshot.foregroundApp}${snapshot.foregroundWindowId ? ` (#${snapshot.foregroundWindowId})` : ''}`
          : (zh ? '未知' : 'Unknown'),
        boundsLabel: snapshot.foregroundWindowBounds
          ? `${Math.round(snapshot.foregroundWindowBounds.x)},${Math.round(snapshot.foregroundWindowBounds.y)} ${Math.round(snapshot.foregroundWindowBounds.width)}×${Math.round(snapshot.foregroundWindowBounds.height)}`
          : '—',
        secureLabel: snapshot.secureInputActive
          ? `${zh ? '已锁定' : 'LOCKED'}${snapshot.secureInputPid ? ` (PID ${snapshot.secureInputPid})` : ''}`
          : snapshot.secureDesktopActive
            ? (zh ? '安全桌面' : 'SECURE DESKTOP')
            : (zh ? '正常' : 'Clear'),
        secureWarn: Boolean(snapshot.secureInputActive || snapshot.secureDesktopActive),
        virtualInputLabel: snapshot.virtualInputRoutingActive
          ? (zh ? '活跃 (盲打直达岛)' : 'Active (Routed)')
          : (zh ? '待机' : 'Standby'),
        virtualInputActive: Boolean(snapshot.virtualInputRoutingActive),
        frameGateLabel: `${snapshot.frameGate.skippedFrames}/${snapshot.frameGate.totalFrames} (${snapshot.frameGate.hitRatePct}%)`,
        softYieldState: yieldLabel(snapshot.softYieldState, zh),
        traceLabel: snapshot.drawingTraceEnabled ? (zh ? '已开启' : 'On') : (zh ? '关闭' : 'Off'),
        guideLabel: snapshot.latestGuideMapping
          ? `${snapshot.latestGuideMapping.kind}: ${snapshot.latestGuideMapping.summary}`
          : (zh ? '无最近标注' : 'No recent guide'),
      };
      void win.webContents.executeJavaScript(
        `window.__klausUpdateDiagHud && window.__klausUpdateDiagHud(${JSON.stringify(payload)});`,
        false,
      ).catch(() => {});
    }
    if (!win.isVisible()) win.showInactive();
    this.startHoverPoller();
  }

  hide(): void {
    this.stopHoverPoller();
    if (this.window && !this.window.isDestroyed()) {
      try { this.window.destroy(); } catch { /* ignore */ }
    }
    this.window = undefined;
    if (this.nativeVisible) void this.deps.nativeOverlay?.utility('diagnostics', false);
    this.nativeVisible = false;
  }

  destroy(): void {
    this.destroyed = true;
    this.unsubscribe?.();
    this.hide();
  }

  private startHoverPoller(): void {
    if (this.hoverPoller) return;
    this.hoverPoller = setInterval(() => {
      const win = this.window;
      if (!win || win.isDestroyed() || !win.isVisible()) {
        this.stopHoverPoller();
        return;
      }
      try {
        const cursor = screen.getCursorScreenPoint();
        const bounds = win.getBounds();
        const overInteractive = isCursorOverHudInteractiveRegion(cursor, bounds);
        if (overInteractive !== this.mouseInteractive) {
          this.mouseInteractive = overInteractive;
          win.setIgnoreMouseEvents(!overInteractive, { forward: true });
        }
      } catch {
        /* ignore cursor query error */
      }
    }, 80);
    this.hoverPoller.unref?.();
  }

  private stopHoverPoller(): void {
    if (this.hoverPoller) {
      clearInterval(this.hoverPoller);
      this.hoverPoller = undefined;
    }
    if (this.mouseInteractive && this.window && !this.window.isDestroyed()) {
      try { this.window.setIgnoreMouseEvents(true, { forward: true }); } catch { /* ignore */ }
    }
    this.mouseInteractive = false;
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      title: DIAGNOSTICS_HUD_WINDOW_TITLE,
      width: 342,
      height: 168,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        javascript: true,
      },
    });
    win.setIgnoreMouseEvents(true, { forward: true });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection(true);
    win.webContents.on('did-finish-load', () => {
      this.windowReady = true;
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (url !== DIAGNOSTICS_OPEN_LOGS_URL) return;
      event.preventDefault();
      if (this.deps.onOpenDrawingLogs) {
        this.deps.onOpenDrawingLogs();
      } else if (this.lastDiagnosticsDir) {
        void shell.openPath(this.lastDiagnosticsDir).catch(() => {});
      }
    });
    win.on('closed', () => {
      if (this.window === win) {
        this.window = undefined;
        this.windowReady = false;
      }
    });
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      if (!url.startsWith('data:text/html')) event.preventDefault();
    });
    win.on('closed', () => {
      if (this.window === win) this.window = undefined;
    });
    this.window = win;
    return win;
  }
}
