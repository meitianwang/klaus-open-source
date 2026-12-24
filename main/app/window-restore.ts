// Host-owned closed-window snapshot stack and live window-state registry.
//
// Secondary windows carry a stable UUID `logicalWindowId` so reopening a closed
// window reconnects to its persisted `windowStateKey(...)` layout and drafts in
// localStorage while restoring its bounds, active session, workspace, and
// associated built-in browser tabs.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  CLOSED_WINDOW_STACK_LIMIT,
  isValidLogicalWindowId,
  sanitizeClosedWindowSnapshot,
  type ClosedWindowSnapshot,
  type WindowConsumeRestoreReply,
  type WindowRendererStateReport,
  type WindowRestoreBootstrap,
} from '../../contracts/window-restore';

const FILE_NAME = 'closed-windows.json';
const SCHEMA_VERSION = 1;
const MAX_PENDING_EVICTED_IDS = 50;

interface PersistedClosedWindowsFile {
  version: number;
  stack: ClosedWindowSnapshot[];
  evictedWindowIds?: string[];
}

export interface ClosedWindowStoreOptions {
  configRoot: string;
  limit?: number;
  log?: (detail: string) => void;
}

export class ClosedWindowStore {
  private readonly filePath: string;
  private readonly limit: number;
  private readonly log?: (detail: string) => void;
  private stack: ClosedWindowSnapshot[] = [];
  private evictedWindowIds: string[] = [];

  constructor(options: ClosedWindowStoreOptions) {
    this.filePath = join(options.configRoot, FILE_NAME);
    this.limit = Math.max(1, options.limit ?? CLOSED_WINDOW_STACK_LIMIT);
    this.log = options.log;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedClosedWindowsFile> | null;
      if (!raw || typeof raw !== 'object') return;
      const entries = Array.isArray(raw.stack) ? raw.stack : [];
      const seen = new Set<string>();
      const valid: ClosedWindowSnapshot[] = [];
      for (const entry of entries) {
        const sanitized = sanitizeClosedWindowSnapshot(entry);
        if (!sanitized || seen.has(sanitized.windowId)) continue;
        seen.add(sanitized.windowId);
        valid.push(sanitized);
      }
      this.stack = valid.slice(-this.limit);
      if (Array.isArray(raw.evictedWindowIds)) {
        this.evictedWindowIds = raw.evictedWindowIds
          .filter(id => isValidLogicalWindowId(id) && !seen.has(id))
          .slice(-MAX_PENDING_EVICTED_IDS);
      }
    } catch (error) {
      this.log?.(`failed to read ${FILE_NAME}: ${error instanceof Error ? error.message : String(error)}`);
      this.stack = [];
      this.evictedWindowIds = [];
    }
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.filePath), { recursive: true });
      const payload: PersistedClosedWindowsFile = {
        version: SCHEMA_VERSION,
        stack: this.stack,
        ...(this.evictedWindowIds.length > 0 ? { evictedWindowIds: this.evictedWindowIds } : {}),
      };
      const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
      renameSync(tmpPath, this.filePath);
    } catch (error) {
      this.log?.(`failed to save ${FILE_NAME}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  push(snapshot: ClosedWindowSnapshot): { evictedWindowIds: string[] } {
    const sanitized = sanitizeClosedWindowSnapshot(snapshot);
    if (!sanitized) return { evictedWindowIds: [] };
    this.stack = this.stack.filter(entry => entry.windowId !== sanitized.windowId);
    this.evictedWindowIds = this.evictedWindowIds.filter(id => id !== sanitized.windowId);
    this.stack.push(sanitized);
    const evicted: string[] = [];
    while (this.stack.length > this.limit) {
      const removed = this.stack.shift();
      if (removed) evicted.push(removed.windowId);
    }
    if (evicted.length > 0) {
      for (const id of evicted) {
        if (!this.evictedWindowIds.includes(id)) this.evictedWindowIds.push(id);
      }
      if (this.evictedWindowIds.length > MAX_PENDING_EVICTED_IDS) {
        this.evictedWindowIds = this.evictedWindowIds.slice(-MAX_PENDING_EVICTED_IDS);
      }
    }
    this.save();
    return { evictedWindowIds: evicted };
  }

  pop(): ClosedWindowSnapshot | null {
    const next = this.stack.pop() ?? null;
    if (next) this.save();
    return next;
  }

  peek(): ClosedWindowSnapshot | null {
    return this.stack.length > 0 ? this.stack[this.stack.length - 1]! : null;
  }

  list(): ClosedWindowSnapshot[] {
    return [...this.stack];
  }

  size(): number {
    return this.stack.length;
  }

  removeByWindowId(windowId: string): boolean {
    const before = this.stack.length;
    this.stack = this.stack.filter(entry => entry.windowId !== windowId);
    if (this.stack.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  consumeEvictedWindowIds(): string[] {
    if (this.evictedWindowIds.length === 0) return [];
    const ids = [...this.evictedWindowIds];
    this.evictedWindowIds = [];
    this.save();
    return ids;
  }

  clear(): void {
    if (this.stack.length === 0 && this.evictedWindowIds.length === 0) return;
    this.stack = [];
    this.evictedWindowIds = [];
    this.save();
  }
}

export interface LiveWindowRecord {
  webContentsId: number;
  logicalWindowId: string;
  primary: boolean;
  rendererState: WindowRendererStateReport;
}

export class WindowRestoreCoordinator {
  private readonly liveWindows = new Map<number, LiveWindowRecord>();
  private readonly pendingBootstraps = new Map<string, WindowRestoreBootstrap>();

  constructor(readonly store: ClosedWindowStore) {}

  registerWindow(webContentsId: number, logicalWindowId: string, primary: boolean): void {
    this.liveWindows.set(webContentsId, {
      webContentsId,
      logicalWindowId,
      primary,
      rendererState: { activeSessionId: null },
    });
  }

  unregisterWindow(webContentsId: number): void {
    const record = this.liveWindows.get(webContentsId);
    this.liveWindows.delete(webContentsId);
    if (record && !record.primary) {
      this.pendingBootstraps.delete(record.logicalWindowId);
    }
  }

  getWindowRecord(webContentsId: number): LiveWindowRecord | undefined {
    return this.liveWindows.get(webContentsId);
  }

  findLiveWebContentsIdByLogicalId(logicalWindowId: string): number | undefined {
    for (const record of this.liveWindows.values()) {
      if (record.logicalWindowId === logicalWindowId) return record.webContentsId;
    }
    return undefined;
  }

  reportRendererState(webContentsId: number, report: WindowRendererStateReport): boolean {
    const record = this.liveWindows.get(webContentsId);
    if (!record) return false;
    record.rendererState = report;
    return true;
  }

  stageBootstrap(snapshot: ClosedWindowSnapshot): void {
    this.pendingBootstraps.set(snapshot.windowId, {
      windowId: snapshot.windowId,
      activeSessionId: snapshot.activeSessionId,
      workdir: snapshot.workdir ?? null,
      workspaceId: snapshot.workspaceId ?? null,
      ...(typeof snapshot.sidebarCollapsed === 'boolean' ? { sidebarCollapsed: snapshot.sidebarCollapsed } : {}),
      sidebarWidth: snapshot.sidebarWidth ?? null,
      ...(typeof snapshot.rightPanelCollapsed === 'boolean' ? { rightPanelCollapsed: snapshot.rightPanelCollapsed } : {}),
      rightPanelWidth: snapshot.rightPanelWidth ?? null,
      rightPanelMode: snapshot.rightPanelMode ?? null,
      ...(snapshot.rightPanelTabs ? { rightPanelTabs: [...snapshot.rightPanelTabs] } : {}),
      draftKey: snapshot.draftKey ?? null,
      ...(snapshot.browser ? { browser: snapshot.browser } : {}),
    });
  }

  consumeRestoreForWindow(webContentsId: number): WindowConsumeRestoreReply {
    const record = this.liveWindows.get(webContentsId);
    const evictedWindowIds = this.store.consumeEvictedWindowIds();
    if (!record) return { bootstrap: null, evictedWindowIds };
    const bootstrap = this.pendingBootstraps.get(record.logicalWindowId) ?? null;
    if (bootstrap) this.pendingBootstraps.delete(record.logicalWindowId);
    return { bootstrap, evictedWindowIds };
  }
}
