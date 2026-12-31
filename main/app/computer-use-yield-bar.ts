import { createOverlayWindow } from './computer-use-overlay';
import { BrowserWindow, screen } from 'electron';
import { applyOverlayCaptureProtection, type ComputerUseOverlayLanguage } from './computer-use-overlay';

/**
 * Interactive floating pill shown while collaborative screen control is
 * soft-paused after physical keyboard/mouse input (or a local pause command).
 *
 * Non-activating (`focusable: false`, `showInactive()`) so it never pulls focus
 * away from the window the person just grabbed. Zero JavaScript and zero preload:
 * the Resume and Stop buttons are static anchors whose navigations are
 * intercepted synchronously in the main process via `will-navigate`.
 */

export const COMPUTER_USE_YIELD_BAR_COPY = {
  en: {
    title: 'Paused — you have control',
    resume: 'Resume',
    stop: 'Stop',
  },
  zh: {
    title: '已检测到你的操作，已暂停控制',
    resume: '继续',
    stop: '停止',
  },
} as const;

export const YIELD_BAR_RESUME_URL = 'https://klaus-yield.invalid/resume';
export const YIELD_BAR_STOP_URL = 'https://klaus-yield.invalid/stop';

export interface ComputerUseYieldBarDependencies {
  nativeOverlay?: { available: boolean };
  language(): string | undefined;
  log(message: string): void;
  onResume(): void;
  onStop(): void;
}

const BAR_WIDTH = 440;
const BAR_HEIGHT = 54;
const BAR_TOP_MARGIN = 12;

export function yieldBarBounds(area: { x: number; y: number; width: number; height: number }): { x: number; y: number; width: number; height: number } {
  return {
    x: Math.round(area.x + (area.width - BAR_WIDTH) / 2),
    y: area.y + BAR_TOP_MARGIN,
    width: BAR_WIDTH,
    height: BAR_HEIGHT,
  };
}

function resolveLanguage(value: string | undefined): ComputerUseOverlayLanguage {
  return typeof value === 'string' && value.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function yieldBarHtml(language: ComputerUseOverlayLanguage): string {
  const copy = COMPUTER_USE_YIELD_BAR_COPY[language];
  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>
  :root {
    --bg: rgba(255, 255, 255, 0.94);
    --fg: #18181b;
    --border: rgba(24, 24, 27, 0.14);
    --dot: #d97706;
    --resume-bg: #18181b;
    --resume-fg: #fafafa;
    --stop-bg: rgba(220, 38, 38, 0.12);
    --stop-fg: #b91c1c;
    --shadow: 0 8px 24px rgba(0, 0, 0, 0.14), 0 1px 3px rgba(0, 0, 0, 0.08);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: rgba(28, 28, 30, 0.94);
      --fg: #f4f4f5;
      --border: rgba(255, 255, 255, 0.15);
      --dot: #f59e0b;
      --resume-bg: #f4f4f5;
      --resume-fg: #18181b;
      --stop-bg: rgba(248, 113, 113, 0.18);
      --stop-fg: #fca5a5;
      --shadow: 0 10px 28px rgba(0, 0, 0, 0.45), 0 1px 3px rgba(0, 0, 0, 0.3);
    }
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    user-select: none; -webkit-user-select: none;
  }
  body { display: flex; align-items: center; justify-content: center; padding: 4px 8px; }
  .pill {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 7px 10px 7px 14px; border-radius: 999px;
    background: var(--bg); color: var(--fg);
    border: 1px solid var(--border); box-shadow: var(--shadow);
    backdrop-filter: blur(18px); -webkit-backdrop-filter: blur(18px);
    white-space: nowrap; font-size: 13px; line-height: 1;
  }
  .dot {
    width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto;
    background: var(--dot);
  }
  .title { font-weight: 500; letter-spacing: -0.01em; }
  .actions { display: inline-flex; align-items: center; gap: 6px; margin-left: 4px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 26px; padding: 0 11px; border-radius: 999px;
    font-size: 12px; font-weight: 600; text-decoration: none; cursor: pointer;
    transition: opacity 0.12s ease;
  }
  .btn:hover { opacity: 0.88; }
  .btn-resume { background: var(--resume-bg); color: var(--resume-fg); }
  .btn-stop { background: var(--stop-bg); color: var(--stop-fg); }
</style>
</head>
<body>
  <div class="pill" role="status" aria-live="polite">
    <span class="dot" aria-hidden="true"></span>
    <span class="title">${escapeHtml(copy.title)}</span>
    <span class="actions">
      <a id="yield-resume" class="btn btn-resume" href="${YIELD_BAR_RESUME_URL}">${escapeHtml(copy.resume)}</a>
      <a id="yield-stop" class="btn btn-stop" href="${YIELD_BAR_STOP_URL}">${escapeHtml(copy.stop)}</a>
    </span>
  </div>
</body>
</html>`;
}

export class ComputerUseYieldBar {
  private window?: BrowserWindow;
  private renderedLanguage?: ComputerUseOverlayLanguage;
  private visible = false;
  private destroyed = false;

  constructor(private readonly deps: ComputerUseYieldBarDependencies) {}

  get isVisible(): boolean {
    return this.visible && !!this.window && !this.window.isDestroyed() && this.window.isVisible();
  }

  /** Exposed for Electron GUI verification harnesses. */
  getWindow(): BrowserWindow | undefined {
    return this.window && !this.window.isDestroyed() ? this.window : undefined;
  }

  show(): void {
    if (process.platform === 'darwin' && this.deps.nativeOverlay?.available) return;
    if (this.destroyed) return;
    this.visible = true;
    const language = resolveLanguage(this.deps.language());
    const win = this.ensureWindow(language);
    if (!win) return;
    try {
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      win.setBounds(yieldBarBounds(display.workArea));
    } catch {
      try {
        win.setBounds(yieldBarBounds(screen.getPrimaryDisplay().workArea));
      } catch (error) {
        this.deps.log(`yield bar bounds failed: ${String(error)}`);
      }
    }
    try {
      win.showInactive();
      win.setAlwaysOnTop(true, 'screen-saver');
    } catch (error) {
      this.deps.log(`yield bar show failed: ${String(error)}`);
    }
  }

  hide(): void {
    this.visible = false;
    if (this.window && !this.window.isDestroyed()) {
      try { this.window.hide(); } catch { /* window already tearing down */ }
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    const win = this.window;
    this.window = undefined;
    if (win && !win.isDestroyed()) {
      try { win.destroy(); } catch { /* already destroyed */ }
    }
  }

  private ensureWindow(language: ComputerUseOverlayLanguage): BrowserWindow | undefined {
    if (!this.window || this.window.isDestroyed()) {
      const win = createOverlayWindow(this.deps.nativeOverlay, {
        title: 'Klaus Computer Use Yield',
        width: BAR_WIDTH,
        height: BAR_HEIGHT,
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
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => {
        if (url === YIELD_BAR_RESUME_URL) {
          event.preventDefault();
          this.hide();
          this.deps.onResume();
          return;
        }
        if (url === YIELD_BAR_STOP_URL) {
          event.preventDefault();
          this.hide();
          this.deps.onStop();
          return;
        }
        if (!url.startsWith('data:text/html')) {
          event.preventDefault();
        }
      });
      applyOverlayCaptureProtection(win, this.deps.log);
      win.on('closed', () => {
        if (this.window === win) {
          this.window = undefined;
          this.renderedLanguage = undefined;
        }
      });
      this.window = win;
      this.renderedLanguage = undefined;
    }
    if (this.renderedLanguage !== language) {
      this.renderedLanguage = language;
      const html = yieldBarHtml(language);
      void this.window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(error => {
        this.deps.log(`yield bar load failed: ${String(error)}`);
      });
    }
    return this.window;
  }
}
