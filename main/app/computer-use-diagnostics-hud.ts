import { BrowserWindow, screen } from 'electron';
import type { ComputerUseDiagnosticsSnapshot } from '../services/computer-use/diagnostics-trace';

export const DIAGNOSTICS_HUD_WINDOW_TITLE = 'Klaus Computer Use Diagnostics';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function diagnosticsHudHtml(snapshot: ComputerUseDiagnosticsSnapshot, language: 'zh' | 'en' = 'en'): string {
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
  .title { font-weight: 700; color: #93c5fd; margin-bottom: 4px; letter-spacing: 0.02em; }
  .row { display: flex; justify-content: space-between; gap: 10px; }
  .k { color: #94a3b8; flex: none; }
  .v { color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: right; }
  .v.warn { color: #fbbf24; font-weight: 700; }
</style>
</head>
<body>
  <div class="hud" id="cu-diag-hud" data-secure-input="${snapshot.secureInputActive ? '1' : '0'}">
    <div class="title">${escapeHtml(zh ? '控屏诊断 HUD' : 'Computer Use Diagnostics HUD')}</div>
    <div class="row"><span class="k">${zh ? '前台窗口' : 'Foreground'}</span><span class="v" id="diag-fg">${escapeHtml(fgLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '窗口边界' : 'Bounds'}</span><span class="v" id="diag-bounds">${escapeHtml(boundsLabel)}</span></div>
    <div class="row"><span class="k">Secure Input</span><span class="v${snapshot.secureInputActive || snapshot.secureDesktopActive ? ' warn' : ''}" id="diag-secure">${escapeHtml(secureLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '帧门控跳过' : 'Frame Gate'}</span><span class="v" id="diag-frame">${escapeHtml(frameGateLabel)}</span></div>
    <div class="row"><span class="k">${zh ? '让权状态' : 'Yield'}</span><span class="v" id="diag-yield">${escapeHtml(snapshot.softYieldState)}</span></div>
    <div class="row"><span class="k">${zh ? '绘图追踪' : 'Draw Trace'}</span><span class="v" id="diag-trace">${escapeHtml(snapshot.drawingTraceEnabled ? (zh ? '已开启' : 'On') : (zh ? '关闭' : 'Off'))}</span></div>
    <div class="row"><span class="k">${zh ? '最近标注' : 'Guide'}</span><span class="v" id="diag-guide">${escapeHtml(guideLabel)}</span></div>
  </div>
</body>
</html>`;
}

/**
 * Click-through, screenshot-excluded floating developer HUD showing live
 * foreground window, Secure Input PID, frame-gate hit rate, and guide mapping.
 */
export class ComputerUseDiagnosticsHud {
  private window: BrowserWindow | undefined;
  private destroyed = false;
  private lastHtml = '';

  constructor(private readonly deps: { language(): 'zh' | 'en'; log?(message: string): void }) {}

  update(snapshot: ComputerUseDiagnosticsSnapshot): void {
    if (this.destroyed) return;
    if (!snapshot.hudEnabled) {
      this.hide();
      return;
    }
    const win = this.ensureWindow();
    const area = screen.getPrimaryDisplay().workArea;
    const width = 330;
    const height = 148;
    win.setBounds({
      x: Math.round(area.x + 14),
      y: Math.round(area.y + area.height - height - 14),
      width,
      height,
    });
    const html = diagnosticsHudHtml(snapshot, this.deps.language());
    if (html !== this.lastHtml) {
      this.lastHtml = html;
      void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(err => {
        this.deps.log?.(`diagnostics-hud render failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    if (!win.isVisible()) win.showInactive();
  }

  hide(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  destroy(): void {
    this.destroyed = true;
    if (this.window && !this.window.isDestroyed()) {
      try { this.window.destroy(); } catch { /* ignore */ }
    }
    this.window = undefined;
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      title: DIAGNOSTICS_HUD_WINDOW_TITLE,
      width: 330,
      height: 148,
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
        javascript: false,
      },
    });
    win.setIgnoreMouseEvents(true);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setContentProtection(true);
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
