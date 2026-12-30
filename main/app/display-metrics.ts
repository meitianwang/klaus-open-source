import type { Rectangle } from 'electron';

export type DisplayMetricsChangeReason =
  | 'display-metrics-changed'
  | 'window-display-changed'
  | 'zoom-changed';

export interface DisplayMetricsPayload {
  scaleFactor: number;
  reason: DisplayMetricsChangeReason;
  changedMetrics?: string[];
}

export interface DisplayLike {
  id: number;
  scaleFactor: number;
}

export interface DisplayMetricsScreenLike {
  getDisplayMatching(rect: Rectangle): DisplayLike;
  on(
    event: 'display-metrics-changed',
    listener: (event: unknown, display: DisplayLike, changedMetrics: string[]) => void,
  ): unknown;
  removeListener(
    event: 'display-metrics-changed',
    listener: (event: unknown, display: DisplayLike, changedMetrics: string[]) => void,
  ): unknown;
}

export interface DisplayMetricsWindowLike {
  isDestroyed(): boolean;
  getBounds(): Rectangle;
  on(event: 'moved' | 'resized' | 'closed', listener: () => void): unknown;
  removeListener(event: 'moved' | 'resized' | 'closed', listener: () => void): unknown;
  webContents: {
    id: number;
    isDestroyed(): boolean;
    on?(event: 'zoom-changed', listener: (...args: unknown[]) => void): unknown;
    removeListener?(event: 'zoom-changed', listener: (...args: unknown[]) => void): unknown;
  };
}

const RELEVANT_DISPLAY_METRICS = new Set(['scaleFactor', 'bounds', 'workArea']);
const SCALE_EPSILON = 1e-4;

function normalizeScaleFactor(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 1;
}

function readWindowDisplay(
  screen: DisplayMetricsScreenLike,
  win: DisplayMetricsWindowLike,
): DisplayLike | null {
  if (win.isDestroyed()) return null;
  try {
    const display = screen.getDisplayMatching(win.getBounds());
    return {
      id: display.id,
      scaleFactor: normalizeScaleFactor(display.scaleFactor),
    };
  } catch {
    return null;
  }
}

export interface DisplayMetricsCoordinator<TWindow extends DisplayMetricsWindowLike = DisplayMetricsWindowLike> {
  attachWindow(win: TWindow): () => void;
  dispose(): void;
}

/**
 * Coordinates dynamic DPI / monitor scale changes across main BrowserWindows.
 *
 * Subscribes once to Electron's `screen` `display-metrics-changed` event and tracks
 * per-window `moved`, `resized`, and `zoom-changed` transitions so embedded
 * WebContentsViews resync their bounds and renderer floating layers reposition
 * without requiring an app restart.
 */
export function createDisplayMetricsCoordinator<TWindow extends DisplayMetricsWindowLike>(options: {
  screen: DisplayMetricsScreenLike;
  onDisplayMetricsChanged: (win: TWindow, payload: DisplayMetricsPayload) => void;
}): DisplayMetricsCoordinator<TWindow> {
  const { screen, onDisplayMetricsChanged } = options;
  const lastScaleByWindow = new Map<TWindow, number>();
  const detachByWindow = new Map<TWindow, () => void>();
  let disposed = false;

  const notify = (win: TWindow, payload: DisplayMetricsPayload): void => {
    if (disposed || win.isDestroyed() || win.webContents.isDestroyed()) return;
    onDisplayMetricsChanged(win, payload);
  };

  const onScreenMetricsChanged = (
    _event: unknown,
    display: DisplayLike,
    changedMetrics: string[],
  ): void => {
    if (disposed) return;
    const metrics = Array.isArray(changedMetrics) ? changedMetrics : [];
    if (metrics.length > 0 && !metrics.some(metric => RELEVANT_DISPLAY_METRICS.has(metric))) {
      return;
    }
    for (const [win, prevScale] of [...lastScaleByWindow.entries()]) {
      if (win.isDestroyed()) {
        detachByWindow.get(win)?.();
        continue;
      }
      const current = readWindowDisplay(screen, win);
      if (!current) continue;
      const scaleChanged = Math.abs(current.scaleFactor - prevScale) > SCALE_EPSILON;
      if (current.id !== display.id && !scaleChanged) continue;
      lastScaleByWindow.set(win, current.scaleFactor);
      notify(win, {
        scaleFactor: current.scaleFactor,
        reason: 'display-metrics-changed',
        changedMetrics: metrics.length > 0 ? metrics : undefined,
      });
    }
  };

  screen.on('display-metrics-changed', onScreenMetricsChanged);

  const attachWindow = (win: TWindow): (() => void) => {
    if (disposed || win.isDestroyed()) return () => {};
    const existing = detachByWindow.get(win);
    if (existing) return existing;

    const wc = win.webContents;
    const initial = readWindowDisplay(screen, win);
    lastScaleByWindow.set(win, initial?.scaleFactor ?? 1);

    const checkWindowDisplay = (): void => {
      if (disposed || win.isDestroyed()) return;
      const current = readWindowDisplay(screen, win);
      if (!current) return;
      const prev = lastScaleByWindow.get(win) ?? 1;
      if (Math.abs(current.scaleFactor - prev) <= SCALE_EPSILON) return;
      lastScaleByWindow.set(win, current.scaleFactor);
      notify(win, {
        scaleFactor: current.scaleFactor,
        reason: 'window-display-changed',
      });
    };

    const onZoomChanged = (): void => {
      if (disposed || win.isDestroyed() || wc.isDestroyed()) return;
      const current = readWindowDisplay(screen, win);
      const scaleFactor = current?.scaleFactor ?? lastScaleByWindow.get(win) ?? 1;
      lastScaleByWindow.set(win, scaleFactor);
      notify(win, {
        scaleFactor,
        reason: 'zoom-changed',
      });
    };

    let detached = false;
    const detach = (): void => {
      if (detached) return;
      detached = true;
      detachByWindow.delete(win);
      lastScaleByWindow.delete(win);
      if (!win.isDestroyed()) {
        win.removeListener('moved', checkWindowDisplay);
        win.removeListener('resized', checkWindowDisplay);
        win.removeListener('closed', detach);
      }
      if (!wc.isDestroyed()) {
        wc.removeListener?.('zoom-changed', onZoomChanged);
      }
    };

    win.on('moved', checkWindowDisplay);
    win.on('resized', checkWindowDisplay);
    win.on('closed', detach);
    if (!wc.isDestroyed()) {
      wc.on?.('zoom-changed', onZoomChanged);
    }
    detachByWindow.set(win, detach);
    return detach;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    screen.removeListener('display-metrics-changed', onScreenMetricsChanged);
    for (const detach of [...detachByWindow.values()]) detach();
    detachByWindow.clear();
    lastScaleByWindow.clear();
  };

  return { attachWindow, dispose };
}
