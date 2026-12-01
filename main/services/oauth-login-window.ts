import type { BrowserWindow, BrowserWindowConstructorOptions, MenuItemConstructorOptions, Session } from 'electron';

export type OAuthSource = 'subscription' | 'antigravity';
export type OAuthOpenOptions = { source: OAuthSource; url: string; onUserClosed: () => void };
export interface OAuthWindowHooks {
  checkSourceEgress?: (source: OAuthSource) => Promise<{ allowed: boolean; hasIsolatedProxy: boolean; error?: string }>;
  openOAuthWindow?: (options: OAuthOpenOptions) => Promise<{ handled: boolean }>;
  closeOAuthWindow?: (source: OAuthSource) => void;
}

export function sanitizeOAuthUserAgent(rawUa: string): string {
  return rawUa.replace(/(^|\s)(?:Electron\/\S+|Klaus(?:\/\S+)?)(?=\s|$)/g, '').trim();
}

export function extractLoopbackCallbackOrigin(authUrl: string): Set<string> {
  try {
    const callback = new URL(new URL(authUrl).searchParams.get('redirect_uri') ?? '');
    if (callback.protocol === 'http:' && !callback.username && !callback.password &&
        ['localhost', '127.0.0.1'].includes(callback.hostname)) {
      const port = callback.port ? `:${callback.port}` : '';
      return new Set([`http://localhost${port}`, `http://127.0.0.1${port}`]);
    }
  } catch { /* The authorization URL has no usable callback. */ }
  return new Set();
}

export function isAllowedOAuthNavigation(targetUrl: string, callbacks: ReadonlySet<string>): boolean {
  try {
    const url = new URL(targetUrl);
    return !url.username && !url.password && (url.protocol === 'https:' ||
      (url.protocol === 'http:' && callbacks.has(url.origin)));
  } catch { return false; }
}

interface WindowDeps {
  getSession(partition: string): Session;
  createWindow(options: BrowserWindowConstructorOptions): BrowserWindow;
  openExternal(url: string): Promise<void>;
  copy(url: string): void;
  menu(items: MenuItemConstructorOptions[]): Electron.Menu;
}

export class OAuthLoginWindowManager {
  private readonly filtered = new WeakSet<Session>();
  private readonly active = new Map<OAuthSource, { session: Session; win?: BrowserWindow; silent: boolean }>();
  constructor(private readonly injected?: WindowDeps) {}

  activeSessions() {
    return [...this.active].map(([source, entry]) => ({ source, session: entry.session }));
  }

  async open(options: OAuthOpenOptions & { language?: () => string; applyProxy: (session: Session, source: OAuthSource) => Promise<void> }): Promise<{ handled: boolean }> {
    const callbacks = extractLoopbackCallbackOrigin(options.url);
    if (!isAllowedOAuthNavigation(options.url, new Set())) throw new Error('Invalid OAuth authorization URL');
    const deps: WindowDeps = this.injected ?? await import('electron').then(e => ({
      getSession: (partition: string) => e.session.fromPartition(partition),
      createWindow: (config: BrowserWindowConstructorOptions) => new e.BrowserWindow(config),
      openExternal: (url: string) => e.shell.openExternal(url),
      copy: (url: string) => e.clipboard.writeText(url),
      menu: (items: MenuItemConstructorOptions[]) => e.Menu.buildFromTemplate(items),
    }));
    this.close(options.source);
    const session = deps.getSession(`persist:klaus-oauth-${options.source}`);
    const entry: { session: Session; win?: BrowserWindow; silent: boolean } = { session, silent: false };
    this.active.set(options.source, entry);
    try {
      await options.applyProxy(session, options.source);
      if (entry.silent) return { handled: true };
      session.setUserAgent(sanitizeOAuthUserAgent(session.getUserAgent()));
      if (!this.filtered.has(session)) {
        session.webRequest.onBeforeSendHeaders((details, callback) => {
          const headers = details.requestHeaders;
          for (const key of Object.keys(headers)) {
            if (/^sec-ch-ua(?:-full-version-list)?$/i.test(key)) {
              headers[key] = headers[key]!.split(',').filter(item => !/^\s*"Electron"/i.test(item)).join(',');
            }
          }
          callback({ requestHeaders: headers });
        });
        this.filtered.add(session);
      }
      const win = deps.createWindow({ width: 520, height: 700, autoHideMenuBar: false,
        webPreferences: { session, contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } });
      entry.win = win;
      win.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      const guard = (event: Electron.Event, url: string) => {
        if (!isAllowedOAuthNavigation(url, callbacks)) event.preventDefault();
      };
      win.webContents.on('will-navigate', guard);
      win.webContents.on('will-redirect', guard);
      win.webContents.setWindowOpenHandler(({ url }) => {
        if (isAllowedOAuthNavigation(url, callbacks)) void win.loadURL(url).catch(() => {});
        return { action: 'deny' };
      });
      const zh = options.language?.().startsWith('zh');
      const items: MenuItemConstructorOptions[] = [{
        label: zh ? '在系统浏览器中打开' : 'Open in System Browser',
        click: () => {
          entry.silent = true;
          void deps.openExternal(options.url).then(() => { if (!win.isDestroyed()) win.close(); }, () => { entry.silent = false; });
        },
      }, { label: zh ? '复制登录链接' : 'Copy Login Link', click: () => deps.copy(options.url) }];
      win.setMenu(deps.menu([{ label: zh ? '登录' : 'Login', submenu: items }]));
      win.webContents.on('context-menu', () => deps.menu(items).popup({ window: win }));
      win.on('closed', () => {
        if (this.active.get(options.source) === entry) this.active.delete(options.source);
        if (!entry.silent) options.onUserClosed();
      });
      await win.loadURL(options.url);
      return { handled: true };
    } catch (error) {
      if (this.active.get(options.source) !== entry) return { handled: true };
      this.close(options.source);
      throw error;
    }
  }

  close(source: OAuthSource): void {
    const entry = this.active.get(source);
    if (!entry) return;
    this.active.delete(source);
    entry.silent = true;
    entry.win?.close();
  }

  closeAll(): void {
    for (const source of this.active.keys()) this.close(source);
  }
}
