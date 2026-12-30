import { deepEqual as assertDeepEqual, equal as assertEqual } from 'node:assert/strict';
import { join } from 'node:path';
import {
  createDisplayMetricsCoordinator,
  type DisplayLike,
  type DisplayMetricsPayload,
  type DisplayMetricsScreenLike,
  type DisplayMetricsWindowLike,
} from '../main/app/display-metrics';
import { Harness } from './harness';

class MockScreen implements DisplayMetricsScreenLike {
  private readonly listeners = new Set<(event: unknown, display: DisplayLike, changedMetrics: string[]) => void>();
  public displayResolver: (rect: Electron.Rectangle) => DisplayLike = () => ({ id: 1, scaleFactor: 1.25 });

  getDisplayMatching(rect: Electron.Rectangle): DisplayLike {
    return this.displayResolver(rect);
  }

  on(
    _event: 'display-metrics-changed',
    listener: (event: unknown, display: DisplayLike, changedMetrics: string[]) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeListener(
    _event: 'display-metrics-changed',
    listener: (event: unknown, display: DisplayLike, changedMetrics: string[]) => void,
  ): void {
    this.listeners.delete(listener);
  }

  emit(display: DisplayLike, changedMetrics: string[]): void {
    for (const listener of [...this.listeners]) listener({}, display, changedMetrics);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }
}

class MockWindow implements DisplayMetricsWindowLike {
  public destroyed = false;
  public bounds: Electron.Rectangle = { x: 0, y: 0, width: 1200, height: 800 };
  private readonly winListeners = new Map<string, Set<() => void>>();
  private readonly wcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  private readonly rawWebContents: DisplayMetricsWindowLike['webContents'];

  constructor(public readonly id: number) {
    this.rawWebContents = {
      id: this.id,
      isDestroyed: () => this.destroyed,
      on: (event: 'zoom-changed', listener: (...args: unknown[]) => void) => {
        if (!this.wcListeners.has(event)) this.wcListeners.set(event, new Set());
        this.wcListeners.get(event)!.add(listener);
      },
      removeListener: (event: 'zoom-changed', listener: (...args: unknown[]) => void) => {
        this.wcListeners.get(event)?.delete(listener);
      },
    };
  }

  get webContents(): DisplayMetricsWindowLike['webContents'] {
    if (this.destroyed) {
      throw new TypeError('Object has been destroyed');
    }
    return this.rawWebContents;
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }

  getBounds(): Electron.Rectangle {
    return this.bounds;
  }

  on(event: 'moved' | 'resized' | 'closed', listener: () => void): void {
    if (!this.winListeners.has(event)) this.winListeners.set(event, new Set());
    this.winListeners.get(event)!.add(listener);
  }

  removeListener(event: 'moved' | 'resized' | 'closed', listener: () => void): void {
    this.winListeners.get(event)?.delete(listener);
  }

  emit(event: 'moved' | 'resized' | 'closed'): void {
    for (const fn of [...(this.winListeners.get(event) ?? [])]) fn();
  }

  emitZoomChanged(): void {
    for (const fn of [...(this.wcListeners.get('zoom-changed') ?? [])]) fn();
  }

  listenerCount(event: string): number {
    return this.winListeners.get(event)?.size ?? 0;
  }

  wcListenerCount(event: string): number {
    return this.wcListeners.get(event)?.size ?? 0;
  }
}

const h = new Harness();
void (async () => {
  await h.test('broadcasts display-metrics-changed for matching display scaleFactor changes across 100%-250%', () => {
    const screen = new MockScreen();
    const win = new MockWindow(1);
    const events: DisplayMetricsPayload[] = [];
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: (_w, payload) => events.push(payload),
    });
    coordinator.attachWindow(win);

    for (const scaleFactor of [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5]) {
      screen.displayResolver = () => ({ id: 1, scaleFactor });
      screen.emit({ id: 1, scaleFactor }, ['scaleFactor']);
    }

    assertEqual(events.length, 7);
    assertDeepEqual(events.map(e => e.scaleFactor), [1, 1.25, 1.5, 1.75, 2, 2.25, 2.5]);
    assertEqual(events.every(e => e.reason === 'display-metrics-changed'), true);
    coordinator.dispose();
    assertEqual(screen.listenerCount, 0);
  });

  await h.test('ignores unrelated display metrics such as rotation-only changes', () => {
    const screen = new MockScreen();
    const win = new MockWindow(2);
    const events: DisplayMetricsPayload[] = [];
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: (_w, payload) => events.push(payload),
    });
    coordinator.attachWindow(win);

    screen.emit({ id: 1, scaleFactor: 1.25 }, ['rotation']);
    assertEqual(events.length, 0);
    coordinator.dispose();
  });

  await h.test('notifies when a window moves across monitors with different scaleFactor and suppresses same-DPI moves', () => {
    const screen = new MockScreen();
    screen.displayResolver = rect => (rect.x >= 1920 ? { id: 2, scaleFactor: 2.0 } : { id: 1, scaleFactor: 1.25 });
    const win = new MockWindow(3);
    const events: DisplayMetricsPayload[] = [];
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: (_w, payload) => events.push(payload),
    });
    coordinator.attachWindow(win);

    // Move within monitor 1 (1.25 -> 1.25): silent
    win.bounds = { x: 200, y: 100, width: 1200, height: 800 };
    win.emit('moved');
    assertEqual(events.length, 0);

    // Move onto monitor 2 (1.25 -> 2.0): emits once
    win.bounds = { x: 2000, y: 100, width: 1200, height: 800 };
    win.emit('moved');
    assertEqual(events.length, 1);
    assertDeepEqual(events[0], { scaleFactor: 2.0, reason: 'window-display-changed' });

    // Resize on monitor 2 (2.0 -> 2.0): silent
    win.emit('resized');
    assertEqual(events.length, 1);

    // Ctrl+/Ctrl- zoom change emits zoom-changed
    win.emitZoomChanged();
    assertEqual(events.length, 2);
    assertDeepEqual(events[1], { scaleFactor: 2.0, reason: 'zoom-changed' });

    coordinator.dispose();
  });

  await h.test('detaches window listeners cleanly on close and ignores destroyed windows', () => {
    const screen = new MockScreen();
    const win = new MockWindow(4);
    const events: DisplayMetricsPayload[] = [];
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: (_w, payload) => events.push(payload),
    });
    coordinator.attachWindow(win);
    assertEqual(win.listenerCount('moved'), 1);

    win.emit('closed');
    assertEqual(win.listenerCount('moved'), 0);

    screen.displayResolver = () => ({ id: 1, scaleFactor: 2.0 });
    screen.emit({ id: 1, scaleFactor: 2.0 }, ['scaleFactor']);
    assertEqual(events.length, 0);
    coordinator.dispose();
    assertEqual(screen.listenerCount, 0);
  });

  await h.test('does not throw on closed after window destruction and allows subsequent closed listeners to run', () => {
    const screen = new MockScreen();
    const win = new MockWindow(5);
    const events: DisplayMetricsPayload[] = [];
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: (_w, payload) => events.push(payload),
    });
    const detach = coordinator.attachWindow(win);

    let subsequentClosedRan = false;
    win.on('closed', () => {
      subsequentClosedRan = true;
    });

    // Simulate Electron BrowserWindow.destroy(): window is destroyed before 'closed' fires.
    win.destroyed = true;
    win.emit('closed');
    assertEqual(subsequentClosedRan, true);

    // Explicit detach and dispose after destruction remain idempotent and safe.
    detach();
    coordinator.dispose();
    coordinator.dispose();
    assertEqual(screen.listenerCount, 0);
    assertEqual(events.length, 0);
  });

  await h.test('dispose is idempotent on already-destroyed windows and removes screen listener on normal exit', () => {
    const screen = new MockScreen();
    const destroyedWin = new MockWindow(6);
    const liveWin = new MockWindow(7);
    const coordinator = createDisplayMetricsCoordinator({
      screen,
      onDisplayMetricsChanged: () => {},
    });
    coordinator.attachWindow(destroyedWin);
    coordinator.attachWindow(liveWin);
    assertEqual(screen.listenerCount, 1);
    assertEqual(liveWin.listenerCount('moved'), 1);
    assertEqual(liveWin.listenerCount('resized'), 1);
    assertEqual(liveWin.listenerCount('closed'), 1);
    assertEqual(liveWin.wcListenerCount('zoom-changed'), 1);

    destroyedWin.destroyed = true;

    coordinator.dispose();
    coordinator.dispose();

    assertEqual(screen.listenerCount, 0);
    assertEqual(liveWin.listenerCount('moved'), 0);
    assertEqual(liveWin.listenerCount('resized'), 0);
    assertEqual(liveWin.listenerCount('closed'), 0);
    assertEqual(liveWin.wcListenerCount('zoom-changed'), 0);
  });

  process.exitCode = await h.finish(join(__dirname, 'display-metrics.result.json'), 'display-metrics');
})();
