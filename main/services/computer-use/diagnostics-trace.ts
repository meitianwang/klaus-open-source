import { join } from 'node:path';
import { appendPrivateJsonLine, ensurePrivateDirectory } from './private-file';
import type { Bounds } from './types';

export const DIAGNOSTICS_TRACE_FILE = 'drawing-traces.jsonl';
export const DIAGNOSTICS_TRACE_MAX_BYTES = 2 * 1024 * 1024;

export interface GuideMappingDiagnostic {
  at: string;
  kind: 'show' | 'occlude' | 'dismiss' | 'reanchor' | 'clear';
  sessionId: string;
  count: number;
  summary: string;
}

export interface ComputerUseDiagnosticsSnapshot {
  hudEnabled: boolean;
  drawingTraceEnabled: boolean;
  diagnosticsDir: string;
  foregroundApp?: string;
  foregroundWindowId?: number;
  foregroundWindowBounds?: Bounds;
  secureInputActive: boolean;
  secureInputPid?: number;
  secureDesktopActive: boolean;
  frameGate: {
    totalFrames: number;
    skippedFrames: number;
    hitRatePct: number;
  };
  softYieldState: string;
  virtualInputRoutingActive?: boolean;
  latestGuideMapping?: GuideMappingDiagnostic;
  recentTraces: GuideMappingDiagnostic[];
}

/**
 * Collects live Computer Use input/frame/guide diagnostics for the developer
 * HUD and writes bounded drawing traces to disk when explicitly enabled.
 */
export class ComputerUseDiagnosticsCollector {
  readonly diagnosticsDir: string;
  private readonly tracePath: string;
  private readonly now: () => number;
  private readonly listeners = new Set<(snapshot: ComputerUseDiagnosticsSnapshot) => void>();
  private hudEnabled = false;
  private drawingTraceEnabled = false;
  private foregroundApp?: string;
  private foregroundWindowId?: number;
  private foregroundWindowBounds?: Bounds;
  private secureInputActive = false;
  private secureInputPid?: number;
  private secureDesktopActive = false;
  private totalFrames = 0;
  private skippedFrames = 0;
  private softYieldState = 'idle';
  private virtualInputRoutingActive = false;
  private recentTraces: GuideMappingDiagnostic[] = [];

  constructor(configRoot: string, options?: { now?: () => number }) {
    this.diagnosticsDir = join(configRoot, 'computer-use-diagnostics');
    this.tracePath = join(this.diagnosticsDir, DIAGNOSTICS_TRACE_FILE);
    this.now = options?.now ?? (() => Date.now());
  }

  configure(options: { hudEnabled?: boolean; drawingTraceEnabled?: boolean }): ComputerUseDiagnosticsSnapshot {
    if (typeof options.hudEnabled === 'boolean') this.hudEnabled = options.hudEnabled;
    if (typeof options.drawingTraceEnabled === 'boolean') this.drawingTraceEnabled = options.drawingTraceEnabled;
    this.emit();
    return this.snapshot();
  }

  subscribe(listener: (snapshot: ComputerUseDiagnosticsSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  directory(): string {
    ensurePrivateDirectory(this.diagnosticsDir);
    return this.diagnosticsDir;
  }

  recordForeground(info: {
    appName?: string;
    bundleId?: string;
    windowTitle?: string;
    pid?: number;
    windowId?: number;
    bounds?: Bounds;
    secureInputActive?: boolean;
    secureInputPid?: number;
    secureDesktopActive?: boolean;
  }): void {
    const resolvedApp = info.appName ?? info.bundleId;
    if (resolvedApp !== undefined) this.foregroundApp = resolvedApp;
    if (info.windowId !== undefined) this.foregroundWindowId = info.windowId;
    if (info.bounds !== undefined) this.foregroundWindowBounds = { ...info.bounds };
    if (typeof info.secureInputActive === 'boolean') {
      this.secureInputActive = info.secureInputActive;
      if (!info.secureInputActive && info.secureInputPid === undefined) {
        this.secureInputPid = undefined;
      }
    }
    if (info.secureInputPid !== undefined) this.secureInputPid = info.secureInputPid;
    if (typeof info.secureDesktopActive === 'boolean') this.secureDesktopActive = info.secureDesktopActive;
    this.emit();
  }

  recordFrameGate(skipped: boolean): void {
    this.totalFrames++;
    if (skipped) this.skippedFrames++;
    this.emit();
  }

  recordSoftYield(stateLabel: string): void {
    if (this.softYieldState === stateLabel) return;
    this.softYieldState = stateLabel;
    this.emit();
  }

  recordVirtualInputRouting(active: boolean): void {
    if (this.virtualInputRoutingActive === active) return;
    this.virtualInputRoutingActive = active;
    this.emit();
  }

  drawingTracePath(): string {
    ensurePrivateDirectory(this.diagnosticsDir);
    return this.tracePath;
  }

  recordDrawingTrace(entry: Omit<GuideMappingDiagnostic, 'at'> & { detail?: Record<string, unknown> }): void {
    const item: GuideMappingDiagnostic = {
      at: new Date(this.now()).toISOString(),
      kind: entry.kind,
      sessionId: entry.sessionId,
      count: entry.count,
      summary: entry.summary.slice(0, 180),
    };
    this.recentTraces.push(item);
    if (this.recentTraces.length > 30) this.recentTraces.shift();

    if (this.drawingTraceEnabled) {
      try {
        ensurePrivateDirectory(this.diagnosticsDir);
        appendPrivateJsonLine(this.diagnosticsDir, this.tracePath, `${JSON.stringify({
          ...item,
          ...(entry.detail ? { detail: entry.detail } : {}),
        })}\n`, DIAGNOSTICS_TRACE_MAX_BYTES);
      } catch {
        // Diagnostics trace logging is best-effort and never breaks control flow.
      }
    }
    this.emit();
  }

  snapshot(): ComputerUseDiagnosticsSnapshot {
    const hitRatePct = this.totalFrames > 0
      ? Math.round((this.skippedFrames / this.totalFrames) * 1000) / 10
      : 0;
    return {
      hudEnabled: this.hudEnabled,
      drawingTraceEnabled: this.drawingTraceEnabled,
      diagnosticsDir: this.diagnosticsDir,
      ...(this.foregroundApp ? { foregroundApp: this.foregroundApp } : {}),
      ...(this.foregroundWindowId !== undefined ? { foregroundWindowId: this.foregroundWindowId } : {}),
      ...(this.foregroundWindowBounds ? { foregroundWindowBounds: { ...this.foregroundWindowBounds } } : {}),
      secureInputActive: this.secureInputActive,
      ...(this.secureInputPid !== undefined ? { secureInputPid: this.secureInputPid } : {}),
      secureDesktopActive: this.secureDesktopActive,
      frameGate: {
        totalFrames: this.totalFrames,
        skippedFrames: this.skippedFrames,
        hitRatePct,
      },
      softYieldState: this.softYieldState,
      virtualInputRoutingActive: this.virtualInputRoutingActive,
      ...(this.recentTraces.length ? { latestGuideMapping: { ...this.recentTraces[this.recentTraces.length - 1]! } } : {}),
      recentTraces: this.recentTraces.map(item => ({ ...item })),
    };
  }

  private emit(): void {
    if (!this.listeners.size) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try { listener(snap); } catch { /* ignore listener errors */ }
    }
  }
}
