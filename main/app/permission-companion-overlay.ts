import { BrowserWindow, screen } from 'electron';

export const PERMISSION_COMPANION_WINDOW_TITLE = 'Klaus Permission Guide';

export interface PermissionChecklistSnapshot {
  screenRecording: 'granted' | 'denied' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  microphone: 'granted' | 'denied' | 'unknown';
  focusedKind?: string;
  language: 'zh' | 'en';
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function allCorePermissionsGranted(snapshot: Pick<PermissionChecklistSnapshot, 'screenRecording' | 'accessibility' | 'microphone'>): boolean {
  return snapshot.screenRecording === 'granted'
    && snapshot.accessibility === 'granted'
    && snapshot.microphone === 'granted';
}

export function parsePermissionCompanionNav(url: string): 'restart' | 'close' | null {
  if (url.startsWith('klaus-perm-guide://restart')) return 'restart';
  if (url.startsWith('klaus-perm-guide://close')) return 'close';
  return null;
}

export function permissionCompanionHtml(snapshot: PermissionChecklistSnapshot): string {
  const zh = snapshot.language === 'zh';
  const title = zh ? '系统权限引导' : 'System Permission Guide';
  const subtitle = zh
    ? '请在左侧「系统设置」列表中打开 Klaus 开关：'
    : 'Enable Klaus in the System Settings list beside this card:';
  const items: Array<{ key: 'screenRecording' | 'accessibility' | 'microphone'; label: string; hint: string }> = [
    {
      key: 'screenRecording',
      label: zh ? '录屏与系统录音' : 'Screen & System Audio Recording',
      hint: zh ? '勾选后需重启生效' : 'Requires restart after enabling',
    },
    {
      key: 'accessibility',
      label: zh ? '辅助功能' : 'Accessibility',
      hint: zh ? '允许控屏点击与输入' : 'Allows pointer and keyboard control',
    },
    {
      key: 'microphone',
      label: zh ? '麦克风' : 'Microphone',
      hint: zh ? '用于悬浮条语音指令' : 'Used for quick voice commands',
    },
  ];
  const rows = items.map(item => {
    const granted = snapshot[item.key] === 'granted';
    const focused = snapshot.focusedKind === item.key;
    const statusText = granted ? (zh ? '已授权' : 'Ready') : (zh ? '待开启' : 'Pending');
    return `<div class="perm-row${focused ? ' is-focused' : ''}${granted ? ' is-granted' : ''}" data-perm="${item.key}" data-status="${snapshot[item.key]}">
      <span class="perm-check" aria-hidden="true">${granted ? '✓' : '○'}</span>
      <div class="perm-copy">
        <div class="perm-label">${escapeHtml(item.label)}</div>
        <div class="perm-hint">${escapeHtml(item.hint)}</div>
      </div>
      <span class="perm-badge">${escapeHtml(statusText)}</span>
    </div>`;
  }).join('');

  const restartLabel = zh ? '重启并恢复会话' : 'Restart & Resume';
  const closeLabel = zh ? '关闭' : 'Close';
  return `<!DOCTYPE html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 100%; height: 100%; background: transparent; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif; }
  .card {
    margin: 8px;
    padding: 14px 16px;
    border-radius: 14px;
    background: rgba(24, 25, 28, 0.94);
    color: #f4f4f5;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.34);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { font-size: 13px; font-weight: 600; }
  .arrow-hint { font-size: 11px; color: #93c5fd; }
  .subtitle { font-size: 12px; color: rgba(244, 244, 245, 0.72); line-height: 1.4; }
  .list { display: flex; flex-direction: column; gap: 6px; }
  .perm-row {
    display: flex; align-items: center; gap: 9px;
    padding: 7px 9px; border-radius: 9px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid transparent;
  }
  .perm-row.is-focused { border-color: rgba(96, 165, 250, 0.65); background: rgba(59, 130, 246, 0.14); }
  .perm-row.is-granted .perm-check { color: #34d399; font-weight: 700; }
  .perm-check { width: 16px; text-align: center; font-size: 13px; color: rgba(244, 244, 245, 0.48); }
  .perm-copy { flex: 1; min-width: 0; }
  .perm-label { font-size: 12px; font-weight: 500; }
  .perm-hint { font-size: 11px; color: rgba(244, 244, 245, 0.56); }
  .perm-badge { font-size: 11px; color: rgba(244, 244, 245, 0.7); white-space: nowrap; }
  .perm-row.is-granted .perm-badge { color: #34d399; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 28px; padding: 0 12px; border-radius: 8px;
    font-size: 12px; font-weight: 500; text-decoration: none;
    border: 1px solid rgba(255, 255, 255, 0.16); color: #f4f4f5;
    background: rgba(255, 255, 255, 0.08);
  }
  .btn.primary { background: #2563eb; border-color: #3b82f6; color: #ffffff; }
</style>
</head>
<body>
  <div class="card" role="dialog" aria-label="${escapeHtml(title)}">
    <div class="head">
      <div class="title">${escapeHtml(title)}</div>
      <div class="arrow-hint">← ${zh ? '系统设置' : 'System Settings'}</div>
    </div>
    <div class="subtitle">${escapeHtml(subtitle)}</div>
    <div class="list">${rows}</div>
    <div class="actions">
      <a class="btn" href="klaus-perm-guide://close">${escapeHtml(closeLabel)}</a>
      <a class="btn primary" href="klaus-perm-guide://restart">${escapeHtml(restartLabel)}</a>
    </div>
  </div>
</body>
</html>`;
}

export interface PermissionCompanionDependencies {
  checkPermissions(): Promise<{
    screenRecording: 'granted' | 'denied' | 'unknown';
    accessibility: 'granted' | 'denied' | 'unknown';
    microphone: 'granted' | 'denied' | 'unknown';
  }>;
  language(): 'zh' | 'en';
  onRestart(): void;
  log?(message: string): void;
}

/**
 * Lightweight always-on-top checklist window shown beside macOS System Settings
 * while the user grants Screen Recording / Accessibility / Microphone permissions.
 */
export class PermissionCompanionOverlay {
  private window: BrowserWindow | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private focusedKind: string | undefined;
  private destroyed = false;

  constructor(private readonly deps: PermissionCompanionDependencies) {}

  async show(focusedKind?: string): Promise<boolean> {
    if (this.destroyed || process.platform !== 'darwin') return false;
    this.focusedKind = focusedKind;
    const perms = await this.deps.checkPermissions();
    if (allCorePermissionsGranted(perms)) {
      this.hide();
      return false;
    }
    const win = this.ensureWindow();
    const area = screen.getPrimaryDisplay().workArea;
    const width = 336;
    const height = 278;
    const x = Math.round(area.x + area.width - width - 20);
    const y = Math.round(area.y + 44);
    win.setBounds({ x, y, width, height });
    this.render(win, { ...perms, focusedKind: this.focusedKind, language: this.deps.language() });
    win.showInactive();
    this.startPolling();
    return true;
  }

  hide(): void {
    this.stopPolling();
    if (this.window && !this.window.isDestroyed()) {
      this.window.hide();
    }
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPolling();
    if (this.window && !this.window.isDestroyed()) {
      try { this.window.destroy(); } catch { /* ignore */ }
    }
    this.window = undefined;
  }

  private startPolling(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (this.destroyed || !this.window || this.window.isDestroyed() || !this.window.isVisible()) {
        this.stopPolling();
        return;
      }
      void this.deps.checkPermissions().then(perms => {
        if (this.destroyed || !this.window || this.window.isDestroyed()) return;
        if (allCorePermissionsGranted(perms)) {
          this.hide();
          return;
        }
        this.render(this.window, { ...perms, focusedKind: this.focusedKind, language: this.deps.language() });
      }).catch(() => {});
    }, 1200);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = new BrowserWindow({
      title: PERMISSION_COMPANION_WINDOW_TITLE,
      width: 336,
      height: 278,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      focusable: true,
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
    win.setAlwaysOnTop(true, 'floating');
    win.setContentProtection(true);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      const action = parsePermissionCompanionNav(url);
      if (action) {
        event.preventDefault();
        if (action === 'close') this.hide();
        else if (action === 'restart') {
          this.hide();
          this.deps.onRestart();
        }
      } else if (!url.startsWith('data:text/html')) {
        event.preventDefault();
      }
    });
    win.on('closed', () => {
      this.stopPolling();
      if (this.window === win) this.window = undefined;
    });
    this.window = win;
    return win;
  }

  private render(win: BrowserWindow, snapshot: PermissionChecklistSnapshot): void {
    const html = permissionCompanionHtml(snapshot);
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(err => {
      this.deps.log?.(`permission-companion render failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
