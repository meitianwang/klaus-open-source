import { BrowserWindow, screen } from 'electron';
import type { Bounds } from '../services/computer-use/types';
import { applyOverlayCaptureProtection, configureClickThroughOverlay } from './computer-use-overlay';

/**
 * Full-screen ambient visual veil overlay for Screen Companion.
 * Renders a click-through, non-activating perimeter glow and soft focus vignette
 * so the user always knows at a glance when the companion is listening, controlling,
 * paused, or reviewing a high-risk action — without blocking clicks or polluting
 * model screenshots.
 */
export const COMPANION_VEIL_WINDOW_TITLE = 'Klaus Screen Veil';

export type CompanionVeilPhase = 'idle' | 'listening' | 'controlling' | 'paused' | 'guard';
export type CompanionVeilStyle = 'glow' | 'subtle' | 'off';

export interface CompanionVeilState {
  phase: CompanionVeilPhase;
  style: CompanionVeilStyle;
  /** Optional target display ID (`'auto'` or undefined applies across all displays). */
  targetDisplayId?: string;
  /** Allow screen capture to include this veil only when explicitly opted in. */
  allowCapture?: boolean;
}

export interface CompanionVeilPulse {
  /** Display-local DIP coordinates for transient click/action spotlight pulse. */
  x: number;
  y: number;
  kind?: 'click' | 'focus' | 'guard';
  id: number;
}

export interface CompanionVeilDependencies {
  log(message: string): void;
}

export const COMPANION_VEIL_PALETTE: Record<Exclude<CompanionVeilPhase, 'idle'>, {
  primary: string;
  secondary: string;
  tertiary: string;
  vignette: string;
  speedSec: number;
}> = {
  listening: {
    primary: 'rgba(6, 182, 212, 0.94)',
    secondary: 'rgba(59, 130, 246, 0.86)',
    tertiary: 'rgba(56, 189, 248, 0.82)',
    vignette: 'rgba(6, 182, 212, 0.09)',
    speedSec: 5.0,
  },
  controlling: {
    primary: 'rgba(16, 185, 129, 0.95)',
    secondary: 'rgba(5, 150, 105, 0.88)',
    tertiary: 'rgba(52, 211, 153, 0.82)',
    vignette: 'rgba(16, 185, 129, 0.09)',
    speedSec: 3.4,
  },
  paused: {
    primary: 'rgba(245, 158, 11, 0.94)',
    secondary: 'rgba(217, 119, 6, 0.86)',
    tertiary: 'rgba(251, 191, 36, 0.80)',
    vignette: 'rgba(245, 158, 11, 0.09)',
    speedSec: 6.0,
  },
  guard: {
    primary: 'rgba(239, 68, 68, 0.96)',
    secondary: 'rgba(249, 115, 22, 0.92)',
    tertiary: 'rgba(251, 191, 36, 0.84)',
    vignette: 'rgba(220, 38, 38, 0.12)',
    speedSec: 2.2,
  },
};

const PHASE_PALETTE = COMPANION_VEIL_PALETTE;

export function companionScreenVeilHtml(options: {
  phase: CompanionVeilPhase;
  style: CompanionVeilStyle;
  pulse?: CompanionVeilPulse;
}): string {
  const activePhase = options.phase === 'idle' ? 'listening' : options.phase;
  const palette = PHASE_PALETTE[activePhase];
  const visible = options.phase !== 'idle' && options.style !== 'off';
  const pulse = options.pulse;
  const pulseMarkup = pulse
    ? `<div id="veil-pulse" class="veil-pulse is-active" data-kind="${pulse.kind ?? 'click'}" data-pulse-id="${pulse.id}" style="left:${Math.round(pulse.x)}px;top:${Math.round(pulse.y)}px;"></div>`
    : `<div id="veil-pulse" class="veil-pulse" data-kind="click" data-pulse-id="0"></div>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  @property --veil-angle {
    syntax: '<angle>';
    initial-value: 0deg;
    inherits: false;
  }
  * { margin: 0; padding: 0; box-sizing: border-box; }
  html, body {
    width: 100%; height: 100%; overflow: hidden; background: transparent;
    pointer-events: none; user-select: none; -webkit-user-select: none;
  }
  #veil-root {
    position: fixed; inset: 0;
    opacity: ${visible ? '1' : '0'};
    transition: opacity 220ms cubic-bezier(0.22, 1, 0.36, 1);
    --c1: ${palette.primary};
    --c2: ${palette.secondary};
    --c3: ${palette.tertiary};
    --vig: ${palette.vignette};
    --speed: ${palette.speedSec}s;
    --rim: ${options.style === 'subtle' ? '2px' : '4px'};
    --blur: ${options.style === 'subtle' ? '6px' : '18px'};
  }
  #veil-root[data-phase="idle"],
  #veil-root[data-style="off"] {
    opacity: 0;
  }
  #veil-root[data-style="subtle"] {
    --rim: 2px;
    --blur: 6px;
  }
  .veil-vignette {
    position: absolute; inset: 0;
    background:
      radial-gradient(ellipse at center, transparent 62%, var(--vig) 100%),
      linear-gradient(180deg, var(--vig) 0%, transparent 11%, transparent 89%, var(--vig) 100%);
    animation: veil-breathe var(--speed) ease-in-out infinite;
  }
  #veil-root[data-style="subtle"] .veil-vignette {
    opacity: 0.35;
  }
  .veil-rim {
    position: absolute; inset: 0;
    padding: var(--rim);
    background: conic-gradient(from var(--veil-angle), var(--c1), var(--c2), var(--c3), var(--c1));
    -webkit-mask: linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0);
    -webkit-mask-composite: xor;
    mask-composite: exclude;
    animation: veil-orbit var(--speed) linear infinite, veil-breathe calc(var(--speed) * 0.85) ease-in-out infinite;
  }
  .veil-glow {
    position: absolute; inset: 0;
    box-shadow:
      inset 0 0 var(--blur) var(--c1),
      inset 0 0 calc(var(--blur) * 2.2) var(--vig);
    animation: veil-breathe var(--speed) ease-in-out infinite;
  }
  .veil-pulse {
    position: fixed;
    width: 68px; height: 68px;
    margin-left: -34px; margin-top: -34px;
    border-radius: 999px;
    border: 2.5px solid var(--c1);
    background: radial-gradient(circle, rgba(255,255,255,0.22) 0%, transparent 68%);
    box-shadow: 0 0 22px var(--c1);
    opacity: 0;
    transform: scale(0.35);
    pointer-events: none;
  }
  .veil-pulse.is-active {
    animation: veil-spot-pulse 520ms cubic-bezier(0.22, 1, 0.36, 1) forwards;
  }
  @keyframes veil-orbit {
    from { --veil-angle: 0deg; }
    to { --veil-angle: 360deg; }
  }
  @keyframes veil-breathe {
    0%, 100% { opacity: 0.72; }
    50% { opacity: 1; }
  }
  @keyframes veil-spot-pulse {
    0% { opacity: 0.95; transform: scale(0.35); }
    65% { opacity: 0.55; transform: scale(1.25); }
    100% { opacity: 0; transform: scale(1.65); }
  }
  @media (prefers-reduced-motion: reduce) {
    .veil-vignette, .veil-rim, .veil-glow, .veil-pulse { animation: none !important; }
  }
</style>
</head>
<body>
  <div id="veil-root" data-phase="${options.phase}" data-style="${options.style}">
    <div class="veil-vignette"></div>
    <div class="veil-glow"></div>
    <div class="veil-rim"></div>
    ${pulseMarkup}
  </div>
  <script>
    (function() {
      var palettes = ${JSON.stringify(PHASE_PALETTE)};
      window.__klausSetVeil = function(phase, style) {
        var root = document.getElementById('veil-root');
        if (!root) return;
        root.setAttribute('data-phase', String(phase || 'idle'));
        root.setAttribute('data-style', String(style || 'glow'));
        var p = palettes[phase] || palettes.listening;
        root.style.setProperty('--c1', p.primary);
        root.style.setProperty('--c2', p.secondary);
        root.style.setProperty('--c3', p.tertiary);
        root.style.setProperty('--vig', p.vignette);
        root.style.setProperty('--speed', p.speedSec + 's');
        root.style.opacity = (phase === 'idle' || style === 'off') ? '0' : '1';
      };
      window.__klausPulseVeil = function(x, y, kind, id) {
        var el = document.getElementById('veil-pulse');
        if (!el) return;
        el.classList.remove('is-active');
        el.style.left = Math.round(x) + 'px';
        el.style.top = Math.round(y) + 'px';
        el.setAttribute('data-kind', String(kind || 'click'));
        el.setAttribute('data-pulse-id', String(id || 0));
        void el.offsetWidth;
        el.classList.add('is-active');
      };
    })();
  </script>
</body>
</html>`;
}

export class CompanionScreenVeil {
  private readonly windows = new Map<number, { window: BrowserWindow; bounds: Bounds; ready: boolean }>();
  private state: CompanionVeilState = { phase: 'idle', style: 'glow' };
  private pulseSeq = 0;
  private disposed = false;

  constructor(private readonly deps: CompanionVeilDependencies) {}

  currentState(): CompanionVeilState {
    return { ...this.state };
  }

  setState(next: Partial<CompanionVeilState>): void {
    if (this.disposed) return;
    const prevAllow = this.state.allowCapture;
    this.state = {
      ...this.state,
      ...next,
    };
    if (this.state.phase === 'idle' || this.state.style === 'off') {
      this.hideAll();
      return;
    }
    this.syncWindows(prevAllow !== this.state.allowCapture);
  }

  pulseAt(pointDip: { x: number; y: number }, kind: 'click' | 'focus' | 'guard' = 'click'): void {
    if (this.disposed || this.state.phase === 'idle' || this.state.style === 'off') return;
    const id = ++this.pulseSeq;
    for (const entry of this.windows.values()) {
      const { bounds, window, ready } = entry;
      if (window.isDestroyed() || !ready) continue;
      if (
        pointDip.x >= bounds.x
        && pointDip.x <= bounds.x + bounds.width
        && pointDip.y >= bounds.y
        && pointDip.y <= bounds.y + bounds.height
      ) {
        const localX = pointDip.x - bounds.x;
        const localY = pointDip.y - bounds.y;
        void window.webContents.executeJavaScript(
          `window.__klausPulseVeil && window.__klausPulseVeil(${JSON.stringify(localX)}, ${JSON.stringify(localY)}, ${JSON.stringify(kind)}, ${JSON.stringify(id)});`,
          false,
        ).catch(() => {});
      }
    }
  }

  hide(): void {
    this.state = { ...this.state, phase: 'idle' };
    this.hideAll();
  }

  close(): void {
    this.disposed = true;
    for (const entry of this.windows.values()) {
      if (!entry.window.isDestroyed()) entry.window.destroy();
    }
    this.windows.clear();
  }

  destroy(): void {
    this.close();
  }

  private hideAll(): void {
    for (const entry of this.windows.values()) {
      if (!entry.window.isDestroyed() && entry.window.isVisible()) {
        entry.window.hide();
      }
    }
  }

  private resolveTargetDisplays(): Array<{ id: number; bounds: Bounds }> {
    if (!screen || typeof screen.getAllDisplays !== 'function') return [];
    const all = screen.getAllDisplays().map(d => ({
      id: d.id,
      bounds: { x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height },
    }));
    const target = this.state.targetDisplayId;
    if (target && target !== 'auto') {
      const numeric = Number(target);
      const matched = all.filter(d => String(d.id) === target || (Number.isFinite(numeric) && d.id === numeric));
      if (matched.length > 0) return matched;
    }
    return all;
  }

  private syncWindows(protectionChanged: boolean): void {
    if (!BrowserWindow || !screen) return;
    const targets = this.resolveTargetDisplays();
    const activeIds = new Set(targets.map(t => t.id));
    for (const [id, entry] of [...this.windows.entries()]) {
      if (!activeIds.has(id) || entry.window.isDestroyed()) {
        if (!entry.window.isDestroyed()) entry.window.destroy();
        this.windows.delete(id);
      }
    }

    for (const display of targets) {
      let entry = this.windows.get(display.id);
      if (!entry || entry.window.isDestroyed()) {
        const win = new BrowserWindow({
          title: COMPANION_VEIL_WINDOW_TITLE,
          x: display.bounds.x,
          y: display.bounds.y,
          width: display.bounds.width,
          height: display.bounds.height,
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
            javascript: true,
            contextIsolation: true,
            sandbox: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            webviewTag: false,
            devTools: false,
          },
        });
        configureClickThroughOverlay(win, this.deps.log, { allowCapture: this.state.allowCapture === true });
        entry = { window: win, bounds: display.bounds, ready: false };
        this.windows.set(display.id, entry);
        const captured = entry;
        const html = companionScreenVeilHtml({ phase: this.state.phase, style: this.state.style });
        void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
          if (this.disposed || win.isDestroyed()) return;
          captured.ready = true;
          if (this.state.phase !== 'idle' && this.state.style !== 'off') {
            win.showInactive();
          }
        }).catch(error => {
          this.deps.log(`companion screen veil load failed: ${String(error)}`);
        });
        continue;
      }

      if (protectionChanged) {
        applyOverlayCaptureProtection(entry.window, this.deps.log, process.platform, { allowCapture: this.state.allowCapture === true });
      }
      entry.bounds = display.bounds;
      entry.window.setBounds(display.bounds, false);
      if (entry.ready) {
        void entry.window.webContents.executeJavaScript(
          `window.__klausSetVeil && window.__klausSetVeil(${JSON.stringify(this.state.phase)}, ${JSON.stringify(this.state.style)});`,
          false,
        ).catch(() => {});
        if (!entry.window.isVisible()) entry.window.showInactive();
      }
    }
  }
}
