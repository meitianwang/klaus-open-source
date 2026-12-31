import type { NativeOverlayBridge } from './native-overlay-bridge';
import { BrowserWindow, screen } from 'electron';
import { applyOverlayCaptureProtection } from './computer-use-overlay';

/**
 * Standalone always-on-top Screen Companion Notes window.
 * Surfaces active task notes alongside persistent custom rules/memory with pin
 * toggle, live search filtering, inline add/edit/delete, and clear-completed.
 */
export const COMPANION_NOTES_WINDOW_TITLE = 'Klaus Companion Notes';

export interface CompanionNoteEntry {
  id: string;
  text: string;
  done?: boolean;
  pinned?: boolean;
  updatedAtMs?: number;
}

export interface CompanionNotesState {
  language: 'zh' | 'en';
  alwaysOnTop: boolean;
  sessionTitle?: string;
  taskNotes: readonly CompanionNoteEntry[];
  customRules: string;
}

export interface CompanionNotesWindowDependencies {
  nativeOverlay?: NativeOverlayBridge;
  log(message: string): void;
  getState(): CompanionNotesState;
  onAddNote(text: string): void;
  onToggleNote(id: string): void;
  onDeleteNote(id: string): void;
  onClearCompleted(): void;
  onSaveCustomRules(rules: string): void;
  onToggleAlwaysOnTop(pinned: boolean): void;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function parseCompanionNotesNav(url: string): { action: string; arg?: string } | null {
  if (!url.startsWith('klaus-notes://')) return null;
  const rest = url.slice('klaus-notes://'.length);
  const slash = rest.indexOf('/');
  if (slash === -1) return { action: rest };
  return {
    action: rest.slice(0, slash),
    arg: decodeURIComponent(rest.slice(slash + 1)),
  };
}

export function companionNotesHtml(state: CompanionNotesState): string {
  const zh = state.language === 'zh';
  const title = zh ? '屏幕协作笔记' : 'Companion Notes';
  const pinLabel = state.alwaysOnTop ? (zh ? '已置顶' : 'Pinned') : (zh ? '置顶' : 'Pin');
  const clearDoneLabel = zh ? '清理已完成' : 'Clear done';
  const addPlaceholder = zh ? '添加一条任务备忘，回车保存…' : 'Add a task note, press Enter…';
  const rulesLabel = zh ? '持久化规则与记忆' : 'Persistent Rules & Memory';
  const rulesPlaceholder = zh ? '记录屏幕协作需要长期记住的偏好或规避事项…' : 'Preferences or guardrails to remember across tasks…';
  const saveRulesLabel = zh ? '保存记忆' : 'Save memory';
  const emptyText = zh ? '暂无任务笔记。控屏过程中记录的要点会显示在这里。' : 'No task notes yet. Notes captured during tasks appear here.';

  const noteItems = state.taskNotes.length
    ? state.taskNotes.map(note => {
        const checked = note.done ? '✓' : '';
        return `<div class="note-row${note.done ? ' is-done' : ''}" data-note-id="${escapeHtml(note.id)}">
          <a class="note-check" href="klaus-notes://toggle/${encodeURIComponent(note.id)}" aria-label="Toggle">${checked}</a>
          <span class="note-text">${escapeHtml(note.text)}</span>
          <a class="note-del" href="klaus-notes://delete/${encodeURIComponent(note.id)}" aria-label="Delete">&times;</a>
        </div>`;
      }).join('')
    : `<div class="note-empty">${escapeHtml(emptyText)}</div>`;

  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}">
<head>
<meta charset="utf-8" />
<meta name="color-scheme" content="light dark" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%; height: 100%; background: transparent; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif;
    color: #0f172a;
  }
  .notes-shell {
    width: 100%; height: 100%; display: flex; flex-direction: column;
    border-radius: 16px; overflow: hidden;
    background: rgba(250, 251, 254, 0.86);
    backdrop-filter: blur(26px) saturate(180%); -webkit-backdrop-filter: blur(26px) saturate(180%);
    border: 1px solid rgba(15, 23, 42, 0.14);
    box-shadow: 0 20px 54px rgba(15, 23, 42, 0.24), inset 0 1px 0 rgba(255, 255, 255, 0.85);
  }
  .notes-head {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 11px 14px; border-bottom: 1px solid rgba(15, 23, 42, 0.08);
    -webkit-app-region: drag;
  }
  .notes-title { font-size: 13px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
  .notes-dot { width: 8px; height: 8px; border-radius: 999px; background: #2563eb; }
  .notes-actions { display: flex; align-items: center; gap: 6px; -webkit-app-region: no-drag; }
  .chip-btn {
    padding: 4px 9px; border-radius: 999px; font-size: 11px; font-weight: 600;
    border: 1px solid rgba(15, 23, 42, 0.12); background: rgba(255, 255, 255, 0.72);
    color: #334155; text-decoration: none; cursor: pointer;
  }
  .chip-btn.is-pinned { background: rgba(37, 99, 235, 0.14); border-color: rgba(37, 99, 235, 0.45); color: #1d4ed8; }
  .chip-btn:hover { background: rgba(15, 23, 42, 0.08); }
  .notes-body {
    flex: 1; min-height: 0; overflow-y: auto; padding: 12px 14px; display: flex; flex-direction: column; gap: 12px;
  }
  .notes-search, .notes-add-input {
    width: 100%; padding: 7px 10px; border-radius: 10px;
    border: 1px solid rgba(15, 23, 42, 0.12); background: rgba(255, 255, 255, 0.78);
    font-size: 12px; color: #0f172a; outline: none;
  }
  .notes-search:focus, .notes-add-input:focus, .rules-area:focus {
    border-color: rgba(37, 99, 235, 0.65); box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.12);
  }
  .notes-list { display: flex; flex-direction: column; gap: 6px; }
  .note-row {
    display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px;
    border-radius: 10px; background: rgba(255, 255, 255, 0.74);
    border: 1px solid rgba(15, 23, 42, 0.07);
  }
  .note-row.is-done { opacity: 0.56; }
  .note-row.is-done .note-text { text-decoration: line-through; }
  .note-check {
    flex: none; width: 17px; height: 17px; margin-top: 1px; border-radius: 5px;
    border: 1.5px solid #2563eb; display: inline-flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 700; color: #ffffff; text-decoration: none;
    background: transparent;
  }
  .note-row.is-done .note-check { background: #2563eb; }
  .note-text { flex: 1; font-size: 12.5px; line-height: 1.45; word-break: break-word; }
  .note-del { color: #94a3b8; text-decoration: none; font-size: 15px; line-height: 1; padding: 0 3px; }
  .note-del:hover { color: #dc2626; }
  .note-empty { font-size: 12px; color: #64748b; padding: 10px 4px; text-align: center; }
  .section-bar { display: flex; align-items: center; justify-content: space-between; font-size: 11px; font-weight: 700; color: #475569; text-transform: uppercase; letter-spacing: 0.03em; }
  .rules-area {
    width: 100%; min-height: 82px; resize: vertical; padding: 8px 10px; border-radius: 10px;
    border: 1px solid rgba(15, 23, 42, 0.12); background: rgba(255, 255, 255, 0.78);
    font-size: 12px; line-height: 1.45; color: #0f172a; font-family: inherit; outline: none;
  }
  .rules-footer { display: flex; justify-content: flex-end; }
  .save-btn {
    padding: 5px 12px; border-radius: 8px; border: none; background: #2563eb; color: #ffffff;
    font-size: 12px; font-weight: 600; cursor: pointer;
  }
</style>
</head>
<body>
  <div class="notes-shell" data-pinned="${state.alwaysOnTop ? 'true' : 'false'}">
    <div class="notes-head">
      <div class="notes-title"><span class="notes-dot"></span>${escapeHtml(title)}</div>
      <div class="notes-actions">
        <a class="chip-btn${state.alwaysOnTop ? ' is-pinned' : ''}" href="klaus-notes://pin/${state.alwaysOnTop ? '0' : '1'}">${escapeHtml(pinLabel)}</a>
        <a class="chip-btn" href="klaus-notes://clear-done">${escapeHtml(clearDoneLabel)}</a>
        <a class="chip-btn" href="klaus-notes://close" aria-label="Close">&times;</a>
      </div>
    </div>
    <div class="notes-body">
      <input id="notes-search" class="notes-search" type="search" placeholder="${zh ? '筛选笔记…' : 'Filter notes…'}" />
      <form id="notes-add-form">
        <input id="notes-add-input" class="notes-add-input" type="text" placeholder="${escapeHtml(addPlaceholder)}" />
      </form>
      <div id="notes-list" class="notes-list">${noteItems}</div>
      <div class="section-bar"><span>${escapeHtml(rulesLabel)}</span></div>
      <textarea id="rules-area" class="rules-area" placeholder="${escapeHtml(rulesPlaceholder)}">${escapeHtml(state.customRules)}</textarea>
      <div class="rules-footer">
        <button id="save-rules-btn" class="save-btn" type="button">${escapeHtml(saveRulesLabel)}</button>
      </div>
    </div>
  </div>
  <script>
    (function() {
      var search = document.getElementById('notes-search');
      var list = document.getElementById('notes-list');
      if (search && list) {
        search.addEventListener('input', function() {
          var q = search.value.trim().toLowerCase();
          list.querySelectorAll('.note-row').forEach(function(row) {
            var text = (row.textContent || '').toLowerCase();
            row.style.display = !q || text.indexOf(q) !== -1 ? '' : 'none';
          });
        });
      }
      var form = document.getElementById('notes-add-form');
      var input = document.getElementById('notes-add-input');
      if (form && input) {
        form.addEventListener('submit', function(e) {
          e.preventDefault();
          var v = input.value.trim();
          if (!v) return;
          location.href = 'klaus-notes://add/' + encodeURIComponent(v);
        });
      }
      var saveBtn = document.getElementById('save-rules-btn');
      var rules = document.getElementById('rules-area');
      if (saveBtn && rules) {
        saveBtn.addEventListener('click', function() {
          location.href = 'klaus-notes://rules/' + encodeURIComponent(rules.value);
        });
      }
    })();
  </script>
</body>
</html>`;
}

export class CompanionNotesWindow {
  private window?: BrowserWindow;
  private disposed = false;

  private nativeVisible = false;
  private readonly unsubscribe?: () => void;

  constructor(private readonly deps: CompanionNotesWindowDependencies) {
    this.unsubscribe = deps.nativeOverlay?.onAction(event => {
      if (!this.nativeVisible || event.surface !== 'notes') return;
      switch (event.action) {
        case 'close': this.hide(); break;
        case 'add': if (event.text) deps.onAddNote(event.text); break;
        case 'rules': if (event.text !== undefined) deps.onSaveCustomRules(event.text); break;
        case 'toggle': if (event.requestId) deps.onToggleNote(event.requestId); break;
        case 'delete': if (event.requestId) deps.onDeleteNote(event.requestId); break;
        case 'pin': deps.onToggleAlwaysOnTop(!deps.getState().alwaysOnTop); break;
        case 'clear-done': deps.onClearCompleted(); break;
      }
    });
  }

  get visible(): boolean {
    return this.nativeVisible || Boolean(this.window && !this.window.isDestroyed() && this.window.isVisible());
  }

  toggle(): boolean {
    if (this.visible) {
      this.hide();
      return false;
    }
    this.show();
    return this.visible;
  }

  show(): void {
    if (this.disposed) return;
    if (process.platform === 'darwin') {
      if (!this.deps.nativeOverlay?.available) {
        this.deps.log?.('Native notes panel unavailable');
        return;
      }
      this.nativeVisible = true;
      this.refresh();
      return;
    }
    if (!BrowserWindow || !screen) return;
    const state = this.deps.getState();
    const win = this.ensureWindow(state.alwaysOnTop);
    win.setAlwaysOnTop(state.alwaysOnTop, 'floating');
    this.render(win, state);
    if (!win.isVisible()) win.show();
    else win.focus();
  }

  refresh(): void {
    if (this.nativeVisible) {
      void this.deps.nativeOverlay?.utility('notes', true, { ...this.deps.getState() }).then(result => {
        if (!result) this.nativeVisible = false;
      });
      return;
    }
    if (this.disposed || !this.window || this.window.isDestroyed() || !this.window.isVisible()) return;
    const state = this.deps.getState();
    this.window.setAlwaysOnTop(state.alwaysOnTop, 'floating');
    this.render(this.window, state);
  }

  hide(): void {
    if (this.window && !this.window.isDestroyed()) {
      try { this.window.destroy(); } catch { /* ignore */ }
    }
    this.window = undefined;
    if (this.nativeVisible) void this.deps.nativeOverlay?.utility('notes', false);
    this.nativeVisible = false;
  }

  destroy(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.hide();
  }

  private ensureWindow(alwaysOnTop: boolean): BrowserWindow {
    if (this.window && !this.window.isDestroyed()) return this.window;
    const area = screen.getPrimaryDisplay().workArea;
    const width = 340;
    const height = 430;
    const x = Math.round(area.x + area.width - width - 24);
    const y = Math.round(area.y + 64);
    const win = new BrowserWindow({
      title: COMPANION_NOTES_WINDOW_TITLE,
      x,
      y,
      width,
      height,
      minWidth: 280,
      minHeight: 300,
      show: false,
      frame: false,
      transparent: true,
      resizable: true,
      movable: true,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop,
      backgroundColor: '#00000000',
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
    applyOverlayCaptureProtection(win, this.deps.log);
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, url) => {
      const parsed = parseCompanionNotesNav(url);
      if (!parsed) {
        if (!url.startsWith('data:text/html')) event.preventDefault();
        return;
      }
      event.preventDefault();
      if (parsed.action === 'close') {
        this.hide();
        return;
      }
      if (parsed.action === 'pin') {
        const pinned = parsed.arg === '1';
        this.deps.onToggleAlwaysOnTop(pinned);
        this.refresh();
        return;
      }
      if (parsed.action === 'add' && parsed.arg) {
        this.deps.onAddNote(parsed.arg);
        this.refresh();
        return;
      }
      if (parsed.action === 'toggle' && parsed.arg) {
        this.deps.onToggleNote(parsed.arg);
        this.refresh();
        return;
      }
      if (parsed.action === 'delete' && parsed.arg) {
        this.deps.onDeleteNote(parsed.arg);
        this.refresh();
        return;
      }
      if (parsed.action === 'clear-done') {
        this.deps.onClearCompleted();
        this.refresh();
        return;
      }
      if (parsed.action === 'rules') {
        this.deps.onSaveCustomRules(parsed.arg ?? '');
        this.refresh();
      }
    });
    win.on('closed', () => {
      if (this.window === win) this.window = undefined;
    });
    this.window = win;
    return win;
  }

  private render(win: BrowserWindow, state: CompanionNotesState): void {
    const html = companionNotesHtml(state);
    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(err => {
      this.deps.log(`companion notes render failed: ${String(err)}`);
    });
  }
}
