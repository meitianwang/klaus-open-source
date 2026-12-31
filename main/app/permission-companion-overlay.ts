import { createOverlayWindow } from './computer-use-overlay';
import { app, BrowserWindow, nativeImage, powerMonitor, screen, shell } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';
import type { NativeOverlayBridge } from './native-overlay-bridge';

export const DEFAULT_MAC_BUNDLE_ID = 'ai.klaus.desktop';

/**
 * Resolve the macOS bundle identifier for TCC resets.
 * Precedence: explicit KLAUS_BUNDLE_ID env -> packaged Info.plist CFBundleIdentifier -> 'ai.klaus.desktop'.
 */
export function resolveMacTccBundleId(options?: { execPath?: string; env?: NodeJS.ProcessEnv }): string {
  const env = options?.env ?? process.env;
  const fromEnv = typeof env.KLAUS_BUNDLE_ID === 'string' ? env.KLAUS_BUNDLE_ID.trim() : '';
  if (fromEnv) return fromEnv;
  const execPath = options?.execPath ?? process.execPath;
  const appMarker = '.app/Contents/MacOS/';
  const markerIdx = execPath.indexOf(appMarker);
  if (markerIdx > 0) {
    const plistPath = `${execPath.slice(0, markerIdx)}.app/Contents/Info.plist`;
    try {
      if (existsSync(plistPath)) {
        const xml = readFileSync(plistPath, 'utf8');
        const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
        const plistId = match?.[1]?.trim();
        if (plistId && plistId !== 'com.github.Electron') return plistId;
      }
    } catch { /* fallback below */ }
  }
  return DEFAULT_MAC_BUNDLE_ID;
}

export const PERMISSION_COMPANION_WINDOW_TITLE = 'Klaus Permission Guide';
export const PERMISSION_VEIL_WINDOW_TITLE = 'Klaus Permission Veil';
export const PERMISSION_ARROW_WINDOW_TITLE = 'Klaus Permission Arrow';

export interface RectBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PermissionChecklistSnapshot {
  screenRecording: 'granted' | 'denied' | 'unknown';
  accessibility: 'granted' | 'denied' | 'unknown';
  microphone: 'granted' | 'denied' | 'unknown';
  focusedKind?: string;
  language: 'zh' | 'en';
  appBundlePath?: string;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function resolveAppBundlePath(execPath: string = process.execPath): string {
  const idx = execPath.indexOf('.app/');
  if (idx > 0) return execPath.slice(0, idx + 4);
  if (existsSync('/Applications/Klaus.app')) return '/Applications/Klaus.app';
  return resolve(dirname(execPath));
}

export function computePermissionArrowBounds(
  displayBounds: RectBounds,
  cardOrigin: { x: number; y: number },
  settingsBounds?: RectBounds | null,
  focusedKind?: string,
): RectBounds {
  const width = 188;
  const height = 38;
  const rowOffset = focusedKind === 'accessibility' ? 168 : focusedKind === 'microphone' ? 212 : 126;
  if (settingsBounds && settingsBounds.width > 120 && settingsBounds.height > 120) {
    const rightEdge = settingsBounds.x + settingsBounds.width;
    const displayRight = displayBounds.x + displayBounds.width;
    const fitsRight = rightEdge + 12 + width <= displayRight - 12;
    const x = fitsRight
      ? Math.round(rightEdge + 12)
      : Math.max(displayBounds.x + 12, Math.round(settingsBounds.x - width - 12));
    const y = Math.min(
      displayBounds.y + displayBounds.height - height - 12,
      Math.max(displayBounds.y + 32, Math.round(settingsBounds.y + Math.min(rowOffset, settingsBounds.height * 0.52))),
    );
    return { x, y, width, height };
  }
  return {
    x: Math.max(displayBounds.x + 12, Math.round(cardOrigin.x - width - 12)),
    y: Math.max(displayBounds.y + 36, Math.round(cardOrigin.y + (focusedKind === 'accessibility' ? 132 : focusedKind === 'microphone' ? 176 : 92))),
    width,
    height,
  };
}

export function permissionTransitionVeilHtml(
  language: 'zh' | 'en',
  focusedKind?: string,
  cutout?: RectBounds | null,
  displayBounds?: RectBounds,
): string {
  const zh = language === 'zh';
  const focusLabel = focusedKind === 'accessibility'
    ? (zh ? '辅助功能' : 'Accessibility')
    : focusedKind === 'microphone'
      ? (zh ? '麦克风' : 'Microphone')
      : (zh ? '录屏与系统录音' : 'Screen Recording');
  const w = Math.max(320, Math.round(displayBounds?.width ?? 1440));
  const h = Math.max(240, Math.round(displayBounds?.height ?? 900));
  const relCutout = cutout
    ? {
        x: Math.max(0, Math.round(cutout.x - (displayBounds?.x ?? 0)) - 10),
        y: Math.max(0, Math.round(cutout.y - (displayBounds?.y ?? 0)) - 10),
        width: Math.max(120, Math.round(cutout.width) + 20),
        height: Math.max(120, Math.round(cutout.height) + 20),
      }
    : null;
  const cutoutInitial = relCutout ?? { x: 0, y: 0, width: 0, height: 0 };
  const cutoutSvg = `<svg class="perm-cutout-svg" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" data-replicant-cutout="${relCutout ? 'true' : 'pending'}" style="${relCutout ? '' : 'display:none;'}">
        <defs>
          <mask id="settings-spotlight-mask">
            <rect x="0" y="0" width="${w}" height="${h}" fill="white" />
            <rect x="${cutoutInitial.x}" y="${cutoutInitial.y}" width="${cutoutInitial.width}" height="${cutoutInitial.height}" rx="18" ry="18" fill="black" />
          </mask>
        </defs>
        <rect x="0" y="0" width="${w}" height="${h}" fill="rgba(15, 23, 42, 0.22)" mask="url(#settings-spotlight-mask)" />
        <rect x="${cutoutInitial.x}" y="${cutoutInitial.y}" width="${cutoutInitial.width}" height="${cutoutInitial.height}" rx="18" ry="18" fill="none" stroke="rgba(96, 165, 250, 0.72)" stroke-width="2" />
      </svg>`;

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent; pointer-events: none;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
  }
  .perm-veil {
    position: fixed; inset: 0;
    background: ${relCutout ? 'transparent' : 'radial-gradient(circle at 38% 42%, rgba(56, 189, 248, 0.06) 0%, rgba(15, 23, 42, 0.22) 100%)'};
    backdrop-filter: ${relCutout ? 'none' : 'blur(4px) saturate(118%)'};
    -webkit-backdrop-filter: ${relCutout ? 'none' : 'blur(4px) saturate(118%)'};
    display: flex; align-items: flex-start; justify-content: center; padding-top: 28px;
  }
  .perm-cutout-svg { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .perm-banner {
    position: relative; z-index: 2;
    padding: 8px 16px; border-radius: 999px;
    background: rgba(24, 28, 38, 0.78);
    border: 1px solid rgba(147, 197, 253, 0.42);
    color: #f8fafc; font-size: 12px; font-weight: 500;
    backdrop-filter: blur(22px) saturate(160%);
    -webkit-backdrop-filter: blur(22px) saturate(160%);
    box-shadow: 0 12px 32px rgba(2, 6, 23, 0.34);
  }
</style>
</head>
<body>
  <div class="perm-veil" data-permission-veil="true" data-vibrancy="under-window">
    ${cutoutSvg}
    <div class="perm-banner">${escapeHtml(zh ? `请在「系统设置」中开启 ${focusLabel} 权限` : `Enable ${focusLabel} in System Settings`)}</div>
  </div>
  <script>
    window.__klausUpdateCutout = function(rect) {
      var svg = document.querySelector('.perm-cutout-svg');
      var veil = document.querySelector('.perm-veil');
      var maskRect = document.querySelector('#settings-spotlight-mask rect[fill="black"]');
      var strokeRect = document.querySelector('.perm-cutout-svg > rect[fill="none"]');
      if (!rect || !svg || !maskRect || !strokeRect) return;
      svg.style.display = 'block';
      svg.setAttribute('data-replicant-cutout', 'true');
      if (veil) {
        veil.style.background = 'transparent';
        veil.style.backdropFilter = 'none';
        veil.style.webkitBackdropFilter = 'none';
      }
      maskRect.setAttribute('x', String(rect.x));
      maskRect.setAttribute('y', String(rect.y));
      maskRect.setAttribute('width', String(rect.width));
      maskRect.setAttribute('height', String(rect.height));
      strokeRect.setAttribute('x', String(rect.x));
      strokeRect.setAttribute('y', String(rect.y));
      strokeRect.setAttribute('width', String(rect.width));
      strokeRect.setAttribute('height', String(rect.height));
    };
  </script>
</body>
</html>`;
}

export function permissionArrowHtml(language: 'zh' | 'en', focusedKind?: string): string {
  const zh = language === 'zh';
  const suffix = focusedKind === 'accessibility'
    ? (zh ? '辅助功能' : 'Accessibility')
    : focusedKind === 'microphone'
      ? (zh ? '麦克风' : 'Microphone')
      : (zh ? '录屏权限' : 'Screen Recording');
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body { width: 100%; height: 100%; overflow: hidden; background: transparent; pointer-events: none; display: flex; align-items: center; justify-content: center; }
  .arrow-chip {
    display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
    background: rgba(37, 99, 235, 0.94); color: #ffffff;
    font: 600 12px/1 -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
    box-shadow: 0 8px 22px rgba(37, 99, 235, 0.42);
    animation: perm-nudge 1.4s ease-in-out infinite;
    white-space: nowrap;
  }
  @keyframes perm-nudge { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(-6px); } }
</style>
</head>
<body>
  <div class="arrow-chip" data-permission-arrow="true" data-focused-kind="${escapeHtml(focusedKind ?? 'screenRecording')}">&larr; ${escapeHtml(zh ? `勾选 Klaus（${suffix}）` : `Enable Klaus (${suffix})`)}</div>
</body>
</html>`;
}

export function allCorePermissionsGranted(snapshot: Pick<PermissionChecklistSnapshot, 'screenRecording' | 'accessibility' | 'microphone'>): boolean {
  return snapshot.screenRecording === 'granted'
    && snapshot.accessibility === 'granted'
    && snapshot.microphone === 'granted';
}

export function parsePermissionCompanionNav(url: string): 'restart' | 'close' | 'drag-app' | 'reveal-app' | null {
  if (url.startsWith('klaus-perm-guide://restart')) return 'restart';
  if (url.startsWith('klaus-perm-guide://close')) return 'close';
  if (url.startsWith('klaus-perm-guide://drag-app')) return 'drag-app';
  if (url.startsWith('klaus-perm-guide://reveal-app')) return 'reveal-app';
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
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<style>
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
    user-select: none; -webkit-user-select: none;
  }
  .card {
    width: 100%; height: 100%;
    border-radius: 16px;
    background: rgba(24, 27, 36, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.2);
    backdrop-filter: blur(28px) saturate(185%);
    -webkit-backdrop-filter: blur(28px) saturate(185%);
    box-shadow: 0 20px 52px rgba(2, 6, 23, 0.42), inset 0 1px 0 rgba(255, 255, 255, 0.22);
    color: #f4f4f5;
    padding: 15px 16px 14px;
    display: flex; flex-direction: column; gap: 10px;
  }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .title { font-size: 13px; font-weight: 600; }
  .arrow-hint {
    font-size: 11px; color: #93c5fd;
    background: rgba(59, 130, 246, 0.18);
    border: 1px solid rgba(96, 165, 250, 0.4);
    border-radius: 999px; padding: 2px 8px;
  }
  .subtitle { font-size: 11.5px; color: rgba(244, 244, 245, 0.78); line-height: 1.4; }
  .list { display: flex; flex-direction: column; gap: 7px; flex: 1; }
  .perm-row {
    display: flex; align-items: center; gap: 9px;
    padding: 8px 10px; border-radius: 10px;
    background: rgba(255, 255, 255, 0.07);
    border: 1px solid transparent;
  }
  .perm-row.is-focused { border-color: rgba(96, 165, 250, 0.7); background: rgba(59, 130, 246, 0.16); }
  .perm-row.is-granted .perm-check { color: #34d399; font-weight: 700; }
  .perm-check { width: 16px; text-align: center; font-size: 13px; color: rgba(244, 244, 245, 0.48); }
  .perm-copy { flex: 1; min-width: 0; }
  .perm-label { font-size: 12px; font-weight: 500; }
  .perm-hint { font-size: 11px; color: rgba(244, 244, 245, 0.6); }
  .perm-badge { font-size: 11px; color: rgba(244, 244, 245, 0.75); white-space: nowrap; }
  .perm-row.is-granted .perm-badge { color: #34d399; }
  .actions { display: flex; justify-content: flex-end; gap: 8px; padding-top: 2px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 28px; padding: 0 12px; border-radius: 8px;
    font-size: 12px; font-weight: 500; text-decoration: none;
    border: 1px solid rgba(255, 255, 255, 0.18); color: #f4f4f5;
    background: rgba(255, 255, 255, 0.09);
  }
  .btn.primary { background: #2563eb; border-color: #3b82f6; color: #ffffff; }
  .drag-app-chip {
    display: flex; align-items: center; gap: 10px;
    padding: 8px 10px; border-radius: 10px;
    background: linear-gradient(135deg, rgba(59, 130, 246, 0.22), rgba(147, 51, 234, 0.16));
    border: 1px dashed rgba(147, 197, 253, 0.65);
    color: inherit; text-decoration: none; cursor: grab;
  }
  .drag-app-chip:active { cursor: grabbing; }
  .drag-app-icon {
    width: 28px; height: 28px; border-radius: 7px; flex: none;
    background: linear-gradient(135deg, #2563eb, #6366f1); color: #ffffff;
    display: inline-flex; align-items: center; justify-content: center; font-weight: 800; font-size: 14px;
    box-shadow: 0 4px 12px rgba(37, 99, 235, 0.36);
  }
  .drag-app-copy { flex: 1; min-width: 0; font-size: 11px; color: rgba(244, 244, 245, 0.9); line-height: 1.35; }
  .drag-app-tag {
    font-size: 10px; font-weight: 600; color: #bfdbfe;
    background: rgba(37, 99, 235, 0.3); border-radius: 6px; padding: 2px 6px; white-space: nowrap;
  }
</style>
</head>
<body>
  <div class="card" role="dialog" aria-label="${escapeHtml(title)}" data-vibrancy="under-window">
    <div class="head">
      <div class="title">${escapeHtml(title)}</div>
      <div class="arrow-hint">← ${zh ? '系统设置' : 'System Settings'}</div>
    </div>
    <div class="subtitle">${escapeHtml(subtitle)}</div>
    <a class="drag-app-chip" id="klaus-drag-app-chip" draggable="true" data-draggable-app="true" href="klaus-perm-guide://reveal-app">
      <span class="drag-app-icon" aria-hidden="true">K</span>
      <div class="drag-app-copy">${escapeHtml(zh ? '拖拽此处 Klaus.app 到系统设置列表，或点击定位安装包' : 'Drag Klaus.app from here into System Settings, or click to reveal')}</div>
      <span class="drag-app-tag">${escapeHtml(zh ? '可拖拽' : 'Drag')}</span>
    </a>
    <div class="list">${rows}</div>
    <div class="actions">
      <a class="btn" href="klaus-perm-guide://close">${escapeHtml(closeLabel)}</a>
      <a class="btn primary" href="klaus-perm-guide://restart">${escapeHtml(restartLabel)}</a>
    </div>
  </div>
  <script>
    (function () {
      var chip = document.getElementById('klaus-drag-app-chip');
      if (chip) {
        chip.addEventListener('dragstart', function (ev) {
          ev.preventDefault();
          window.location.href = 'klaus-perm-guide://drag-app';
        });
      }
      window.__klausUpdatePermissionGuide = function (state) {
        if (!state || typeof state !== 'object') return;
        var zh = state.language === 'zh';
        ['screenRecording', 'accessibility', 'microphone'].forEach(function (key) {
          var row = document.querySelector('.perm-row[data-perm="' + key + '"]');
          if (!row) return;
          var granted = state[key] === 'granted';
          row.setAttribute('data-status', String(state[key] || 'unknown'));
          row.classList.toggle('is-granted', granted);
          var check = row.querySelector('.perm-check');
          if (check) check.textContent = granted ? '✓' : '○';
          var badge = row.querySelector('.perm-badge');
          if (badge) badge.textContent = granted ? (zh ? '已授权' : 'Ready') : (zh ? '待开启' : 'Pending');
        });
      };
    })();
  </script>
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
  onAllGranted?(): void;
  getSystemSettingsBounds?(): Promise<RectBounds | null | undefined>;
  log?(message: string): void;
  /** Native macOS AppKit spring PermissionGuide bridge (replaces 3 Electron HTML windows on darwin). */
  nativeOverlay?: NativeOverlayBridge;
}

function createDragAppIcon(): Electron.NativeImage {
  const w = 32;
  const h = 32;
  const buf = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf[i] = 235;
      buf[i + 1] = 99;
      buf[i + 2] = 37;
      buf[i + 3] = 240;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: w, height: h, scaleFactor: 2 });
}

/**
 * Permission transition companion: multi-display vibrancy veil with live
 * System Settings spotlight cutout + dynamically anchored pointing arrow
 * + draggable Klaus.app liquid-glass checklist card.
 */
export class PermissionCompanionOverlay {
  private window: BrowserWindow | undefined;
  private cardLoaded = false;
  private veilWindows = new Map<number, BrowserWindow>();
  private veilLoadedIds = new Set<number>();
  private arrowWindow: BrowserWindow | undefined;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private eventUnsubs: Array<() => void> = [];
  private focusedKind: string | undefined;
  private destroyed = false;
  private nativeVisible = false;
  private nativeUnsub?: () => void;

  constructor(private readonly deps: PermissionCompanionDependencies) {
    if (deps.nativeOverlay) {
      this.nativeUnsub = deps.nativeOverlay.onAction(ev => {
        if (ev.surface !== 'permissionGuide') return;
        if (ev.action === 'dismiss') {
          this.nativeVisible = false;
          this.stopPolling();
        } else if (ev.action === 'restart') {
          this.hide();
          this.deps.onRestart();
        }
      });
    }
  }

  async show(focusedKind?: string): Promise<boolean> {
    if (this.destroyed || process.platform !== 'darwin') return false;
    this.focusedKind = focusedKind;
    const perms = await this.deps.checkPermissions();
    if (allCorePermissionsGranted(perms)) {
      this.hide();
      return false;
    }
    const settingsBounds = await this.deps.getSystemSettingsBounds?.().catch(() => null) ?? null;
    const lang = this.deps.language();
    if (this.deps.nativeOverlay?.available) {
      this.nativeVisible = true;
      const shown = await this.deps.nativeOverlay.permissionGuide({
        visible: true,
        focusedKind: this.focusedKind,
        language: lang,
        appBundlePath: resolveAppBundlePath(),
        screenRecording: perms.screenRecording,
        accessibility: perms.accessibility,
        microphone: perms.microphone,
        settingsBounds,
      });
      if (!shown || shown.visible === false || !this.nativeVisible || this.destroyed) {
        this.nativeVisible = false;
        return false;
      }
      this.startPolling();
      return true;
    }
    const win = this.ensureWindow();
    const display = settingsBounds
      ? screen.getDisplayMatching(settingsBounds)
      : screen.getPrimaryDisplay();
    const area = display.workArea;
    const width = 352;
    const height = 342;
    const x = Math.round(area.x + area.width - width - 20);
    const y = Math.round(area.y + 44);
    win.setBounds({ x, y, width, height });
    this.showVeilsAndArrow(display.bounds, { x, y }, lang, this.focusedKind, settingsBounds);
    this.render(win, { ...perms, focusedKind: this.focusedKind, language: lang, appBundlePath: resolveAppBundlePath() });
    win.showInactive();
    this.startPolling();
    return true;
  }

  hide(): void {
    this.stopPolling();
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.permissionGuide({ visible: false });
    }
    if (this.window && !this.window.isDestroyed()) this.window.hide();
    for (const veil of this.veilWindows.values()) {
      if (!veil.isDestroyed()) veil.hide();
    }
    if (this.arrowWindow && !this.arrowWindow.isDestroyed()) this.arrowWindow.hide();
  }

  destroy(): void {
    this.destroyed = true;
    this.stopPolling();
    this.nativeUnsub?.();
    this.nativeUnsub = undefined;
    if (this.deps.nativeOverlay?.available && this.nativeVisible) {
      this.nativeVisible = false;
      void this.deps.nativeOverlay.permissionGuide({ visible: false });
    }
    for (const win of [this.window, ...this.veilWindows.values(), this.arrowWindow]) {
      if (win && !win.isDestroyed()) {
        try { win.destroy(); } catch { /* ignore */ }
      }
    }
    this.window = undefined;
    this.veilWindows.clear();
    this.arrowWindow = undefined;
  }

  private showVeilsAndArrow(
    primaryBounds: RectBounds,
    cardOrigin: { x: number; y: number },
    language: 'zh' | 'en',
    focusedKind?: string,
    settingsBounds?: RectBounds | null,
  ): void {
    try {
      const displays = screen.getAllDisplays();
      const activeIds = new Set<number>();
      for (const disp of displays) {
        activeIds.add(disp.id);
        let veil = this.veilWindows.get(disp.id);
        if (!veil || veil.isDestroyed()) {
          veil = createOverlayWindow(this.deps.nativeOverlay, {
            title: PERMISSION_VEIL_WINDOW_TITLE,
            x: disp.bounds.x,
            y: disp.bounds.y,
            width: disp.bounds.width,
            height: disp.bounds.height,
            show: false,
            frame: false,
            transparent: true,
            resizable: false,
            movable: false,
            focusable: false,
            skipTaskbar: true,
            hasShadow: false,
            alwaysOnTop: true,
            backgroundColor: '#00000000',
            ...(process.platform === 'darwin'
              ? { type: 'panel' as const, vibrancy: 'under-window' as const, visualEffectState: 'active' as const }
              : {}),
            webPreferences: { javascript: true, contextIsolation: true, sandbox: true, nodeIntegration: false },
          });
          configureClickThroughOverlay(veil, msg => this.deps.log?.(msg));
          veil.setAlwaysOnTop(true, 'floating');
          veil.webContents.on('will-navigate', (ev, url) => {
            if (!url.startsWith('data:text/html')) ev.preventDefault();
          });
          this.veilWindows.set(disp.id, veil);
        }
        veil.setBounds(disp.bounds);
        const cutout = settingsBounds && disp.bounds.x <= settingsBounds.x + settingsBounds.width && settingsBounds.x <= disp.bounds.x + disp.bounds.width
          ? settingsBounds
          : null;
        if (!this.veilLoadedIds.has(disp.id)) {
          this.veilLoadedIds.add(disp.id);
          void veil.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(permissionTransitionVeilHtml(language, focusedKind, cutout, disp.bounds))}`).catch(() => {});
        } else if (cutout) {
          const relCutout = {
            x: Math.max(0, Math.round(cutout.x - disp.bounds.x) - 10),
            y: Math.max(0, Math.round(cutout.y - disp.bounds.y) - 10),
            width: Math.max(120, Math.round(cutout.width) + 20),
            height: Math.max(120, Math.round(cutout.height) + 20),
          };
          void veil.webContents.executeJavaScript(`window.__klausUpdateCutout && window.__klausUpdateCutout(${JSON.stringify(relCutout)})`, true).catch(() => {});
        }
        veil.showInactive();
      }
      for (const [id, veil] of this.veilWindows.entries()) {
        if (!activeIds.has(id)) {
          if (!veil.isDestroyed()) {
            try { veil.destroy(); } catch { /* ignore */ }
          }
          this.veilWindows.delete(id);
        }
      }

      if (!this.arrowWindow || this.arrowWindow.isDestroyed()) {
        const arrow = createOverlayWindow(this.deps.nativeOverlay, {
          title: PERMISSION_ARROW_WINDOW_TITLE,
          width: 188,
          height: 38,
          show: false,
          frame: false,
          transparent: true,
          resizable: false,
          movable: false,
          focusable: false,
          skipTaskbar: true,
          hasShadow: false,
          alwaysOnTop: true,
          backgroundColor: '#00000000',
          ...(process.platform === 'darwin' ? { type: 'panel' as const } : {}),
          webPreferences: { javascript: false, contextIsolation: true, sandbox: true, nodeIntegration: false },
        });
        configureClickThroughOverlay(arrow, msg => this.deps.log?.(msg));
        this.arrowWindow = arrow;
      }
      const arrowBounds = computePermissionArrowBounds(primaryBounds, cardOrigin, settingsBounds, focusedKind);
      this.arrowWindow.setBounds(arrowBounds);
      void this.arrowWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(permissionArrowHtml(language, focusedKind))}`).catch(() => {});
      this.arrowWindow.showInactive();
    } catch (err) {
      this.deps.log?.(`permission veil/arrow render failed: ${String(err)}`);
    }
  }

  private refreshNow(): void {
    const hasNative = Boolean(this.deps.nativeOverlay?.available && this.nativeVisible);
    const hasElectron = Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
    if (this.destroyed || (!hasNative && !hasElectron)) {
      this.stopPolling();
      return;
    }
    void Promise.all([
      this.deps.checkPermissions(),
      this.deps.getSystemSettingsBounds?.().catch(() => null) ?? Promise.resolve(null),
    ]).then(([perms, settingsBounds]) => {
      if (this.destroyed) return;
      if (allCorePermissionsGranted(perms)) {
        this.hide();
        this.deps.onAllGranted?.();
        return;
      }
      if (hasNative && this.nativeVisible && this.deps.nativeOverlay?.available) {
        void this.deps.nativeOverlay.permissionGuide({
          visible: true,
          focusedKind: this.focusedKind,
          language: this.deps.language(),
          appBundlePath: resolveAppBundlePath(),
          screenRecording: perms.screenRecording,
          accessibility: perms.accessibility,
          microphone: perms.microphone,
          settingsBounds,
        });
        return;
      }
      if (!this.window || this.window.isDestroyed()) return;
      if (settingsBounds && this.arrowWindow && !this.arrowWindow.isDestroyed()) {
        const display = screen.getDisplayMatching(settingsBounds);
        const cardBounds = this.window.getBounds();
        this.arrowWindow.setBounds(
          computePermissionArrowBounds(display.bounds, { x: cardBounds.x, y: cardBounds.y }, settingsBounds, this.focusedKind),
        );
        const veil = this.veilWindows.get(display.id);
        if (veil && !veil.isDestroyed() && this.veilLoadedIds.has(display.id)) {
          const relCutout = {
            x: Math.max(0, Math.round(settingsBounds.x - display.bounds.x) - 10),
            y: Math.max(0, Math.round(settingsBounds.y - display.bounds.y) - 10),
            width: Math.max(120, Math.round(settingsBounds.width) + 20),
            height: Math.max(120, Math.round(settingsBounds.height) + 20),
          };
          void veil.webContents.executeJavaScript(`window.__klausUpdateCutout && window.__klausUpdateCutout(${JSON.stringify(relCutout)})`, true).catch(() => {});
        }
      }
      this.render(this.window, { ...perms, focusedKind: this.focusedKind, language: this.deps.language(), appBundlePath: resolveAppBundlePath() });
    }).catch(() => {});
  }

  private startPolling(): void {
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => this.refreshNow(), 1200);
      this.pollTimer.unref?.();
    }
    if (this.eventUnsubs.length === 0) {
      const onTrigger = () => this.refreshNow();
      const onLock = () => {
        for (const veil of this.veilWindows.values()) {
          if (!veil.isDestroyed()) veil.hide();
        }
      };
      try {
        powerMonitor?.on?.('lock-screen', onLock);
        powerMonitor?.on?.('unlock-screen', onTrigger);
        powerMonitor?.on?.('user-did-become-active', onTrigger);
        powerMonitor?.on?.('resume', onTrigger);
        app?.on?.('browser-window-focus', onTrigger);
        this.eventUnsubs.push(() => {
          try { powerMonitor?.off?.('lock-screen', onLock); } catch { /* ignore */ }
          try { powerMonitor?.off?.('unlock-screen', onTrigger); } catch { /* ignore */ }
          try { powerMonitor?.off?.('user-did-become-active', onTrigger); } catch { /* ignore */ }
          try { powerMonitor?.off?.('resume', onTrigger); } catch { /* ignore */ }
          try { app?.off?.('browser-window-focus', onTrigger); } catch { /* ignore */ }
        });
      } catch {
        // Ignore in headless unit tests where Electron powerMonitor/app are mocked.
      }
    }
  }

  private stopPolling(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    for (const unsub of this.eventUnsubs.splice(0)) {
      try { unsub(); } catch { /* ignore */ }
    }
  }

  private ensureWindow(): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const win = createOverlayWindow(this.deps.nativeOverlay, {
      title: PERMISSION_COMPANION_WINDOW_TITLE,
      width: 352,
      height: 342,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      focusable: true,
      skipTaskbar: true,
      hasShadow: false,
      show: false,
      ...(process.platform === 'darwin'
        ? { vibrancy: 'under-window' as const, visualEffectState: 'active' as const }
        : {}),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        javascript: true,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    applyOverlayCaptureProtection(win, msg => this.deps.log?.(msg));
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
        } else if (action === 'drag-app') {
          const appPath = resolveAppBundlePath();
          try {
            win.webContents.startDrag({ file: appPath, icon: createDragAppIcon() });
          } catch {
            shell.showItemInFolder(appPath);
          }
        } else if (action === 'reveal-app') {
          shell.showItemInFolder(resolveAppBundlePath());
        }
      } else if (!url.startsWith('data:text/html')) {
        event.preventDefault();
      }
    });
    win.on('closed', () => {
      this.stopPolling();
      this.cardLoaded = false;
      if (this.window === win) this.window = undefined;
    });
    this.window = win;
    return win;
  }

  private render(win: BrowserWindow, snapshot: PermissionChecklistSnapshot): void {
    if (this.cardLoaded) {
      const payload = {
        screenRecording: snapshot.screenRecording,
        accessibility: snapshot.accessibility,
        microphone: snapshot.microphone,
        language: snapshot.language,
      };
      void win.webContents.executeJavaScript(
        `window.__klausUpdatePermissionGuide && window.__klausUpdatePermissionGuide(${JSON.stringify(payload)})`,
        true,
      ).catch(() => {});
      return;
    }
    this.cardLoaded = true;
    const html = permissionCompanionHtml(snapshot);
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(err => {
      this.cardLoaded = false;
      this.deps.log?.(`permission-companion render failed: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
