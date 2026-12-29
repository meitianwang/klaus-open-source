import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { app, BrowserWindow, clipboard, nativeTheme, net, session, WebContentsView, type Session } from 'electron';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { APP_HOST, APP_SCHEME } from '../app/protocol';
import { preloadFor } from '../app/windows';
import type { Json } from '../ipc/contract';
import type { HandlerContext } from '../ipc/registry';
import { VisualCapabilityServer } from '../visuals/capability-server';
import { inside, message, readBounded, record, text, withCloseTimeout, type Data } from '../visuals/data';
import { canCaptureNativeViewSnapshot, captureNativeViewSnapshot } from '../utils/native-view-snapshot';
import { NovelStudioStore, type NovelStudioProject } from './store';
import { NOVEL_STUDIO_TOOL_FIELDS, novelStudioTools } from './tools';

interface ReadyWait {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface EditorView {
  id: string;
  owner: string;
  window: BrowserWindow;
  view: WebContentsView;
  partition: Session;
  ready: boolean;
  runtimeVersion: string;
  failure?: string;
  waits: Set<ReadyWait>;
  loading: Promise<void>;
  queue: Promise<unknown>;
  lastUsed: number;
  watcher?: FSWatcher;
  watchTimer?: ReturnType<typeof setTimeout>;
  suppressWatchUntilMs: number;
}

export interface NovelStudioOptions {
  configRoot: string;
  window: BrowserWindow;
  pluginRoot(): string | undefined;
  windowForOwner?(owner: string): BrowserWindow;
  windowForSender?(senderId: number): BrowserWindow | undefined;
  enabled?(): boolean;
  language?(): string;
  theme?(): 'light' | 'dark';
  readRoots(owner: string): string[];
  writeRoots?(owner: string): string[];
  registerRenderer(senderId: number, role: 'novel-studio'): void;
  unregisterRenderer(senderId: number): void;
  emit(channel: string, payload: Json, windowId?: number): void;
  log?(event: string, data: Data): void;
}

/** Live right-side Novel Studio workbench backed directly by the chat's Markdown workspace folder. */
export class NovelStudioService {
  readonly store: NovelStudioStore;
  private readonly mcp: VisualCapabilityServer;
  private readonly editors = new Map<string, EditorView>();
  private readonly openRequests = new Map<string, { windowId: number; resolve(result: Data): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly trackedWindows = new Map<number, { window: BrowserWindow; onResize: () => void }>();
  private readonly activeByWindow = new Map<number, string>();
  private readonly boundsByWindow = new Map<number, Data>();
  private readonly revisionByWindow = new Map<number, number>();
  private closed = false;
  private quiescing = false;
  private closePreparation: Promise<void> | undefined;
  private allocation: Promise<unknown> = Promise.resolve();

  constructor(readonly options: NovelStudioOptions) {
    this.store = new NovelStudioStore(options.configRoot);
    this.mcp = new VisualCapabilityServer(
      'klaus-novel',
      novelStudioTools,
      (owner, name, args) => this.call(owner, name, args),
      () => this.enabled(),
    );
    this.trackWindow(options.window);
    nativeTheme?.on?.('updated', this.refreshLanguage);
  }

  private enabled(): boolean {
    return !this.closed && !this.quiescing && (this.options.enabled?.() ?? true);
  }

  private appLanguage(): string {
    const saved = (this.options.language?.() ?? '').trim().toLowerCase();
    return /^zh/.test(saved) ? 'zh' : 'en';
  }

  private appTheme(): 'light' | 'dark' {
    const explicit = this.options.theme?.();
    if (explicit === 'dark' || explicit === 'light') return explicit;
    return nativeTheme?.shouldUseDarkColors ? 'dark' : 'light';
  }

  refreshLanguage = (): void => {
    const code = this.appLanguage();
    const theme = this.appTheme();
    for (const editor of this.editors.values()) {
      if (!editor.ready || editor.failure || editor.view.webContents.isDestroyed()) continue;
      void editor.view.webContents
        .executeJavaScript(
          `window.__klausNovelStudioRuntime?.setLanguage?.(${JSON.stringify(code)}); window.__klausNovelStudioRuntime?.setTheme?.(${JSON.stringify(theme)})`,
          true,
        )
        .catch(() => {});
    }
  };

  tools(): Data[] {
    return novelStudioTools();
  }

  hostCapabilities(owner: string): Promise<Data> {
    return this.mcp.hostCapabilities(owner);
  }

  private assertEnabled(): void {
    if (!this.enabled()) throw new Error('Novel Studio is disabled or has shut down.');
  }

  private log(event: string, data: Data): void {
    this.options.log?.(event, data);
  }

  private hostWindow(owner: string): BrowserWindow {
    const target = this.options.windowForOwner?.(owner) ?? this.options.window;
    this.trackWindow(target);
    return target;
  }

  private senderWindow(senderId: number): BrowserWindow | undefined {
    const target = this.options.windowForSender?.(senderId)
      ?? (senderId === this.options.window.webContents.id ? this.options.window : undefined);
    if (target) this.trackWindow(target);
    return target;
  }

  private trackWindow(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const id = win.webContents.id;
    if (this.trackedWindows.has(id)) return;
    const onResize = () => this.resizeWindow(id);
    win.on('resize', onResize);
    win.webContents.on('zoom-changed', onResize);
    win.once('closed', () => {
      this.trackedWindows.delete(id);
      this.activeByWindow.delete(id);
      this.boundsByWindow.delete(id);
      this.revisionByWindow.delete(id);
    });
    this.trackedWindows.set(id, { window: win, onResize });
  }

  private rectangle(win: BrowserWindow, input: unknown): Electron.Rectangle {
    const fields = record(input);
    if (
      ['x', 'y', 'width', 'height'].some(key => typeof fields[key] !== 'number' || !Number.isFinite(fields[key]))
      || Number(fields.width) <= 0
      || Number(fields.height) <= 0
    ) {
      throw new Error('Invalid novel-studio panel bounds.');
    }
    const zoom = win.webContents.getZoomFactor();
    const [width, height] = win.getContentSize();
    const x = Math.max(0, Math.min(width! - 1, Math.round(Number(fields.x) * zoom)));
    const y = Math.max(0, Math.min(height! - 1, Math.round(Number(fields.y) * zoom)));
    return {
      x,
      y,
      width: Math.max(1, Math.min(width! - x, Math.round(Number(fields.width) * zoom))),
      height: Math.max(1, Math.min(height! - y, Math.round(Number(fields.height) * zoom))),
    };
  }

  private resizeWindow(windowId: number): void {
    const tracked = this.trackedWindows.get(windowId);
    const activeId = this.activeByWindow.get(windowId);
    const bounds = this.boundsByWindow.get(windowId);
    if (this.closed || !tracked || tracked.window.isDestroyed() || !activeId || !bounds) return;
    const editor = this.editors.get(activeId);
    if (editor && editor.window === tracked.window && !editor.view.webContents.isDestroyed()) {
      editor.view.setBounds(this.rectangle(tracked.window, bounds));
    }
  }

  syncDisplayMetrics(window?: BrowserWindow): void {
    if (window) {
      this.resizeWindow(window.webContents.id);
      return;
    }
    for (const windowId of this.trackedWindows.keys()) this.resizeWindow(windowId);
  }

  private canonicalizePath(target: string): string {
    const resolved = resolve(target);
    const trailing: string[] = [];
    let current = resolved;
    while (!existsSync(current)) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      trailing.unshift(basename(current));
      current = parent;
    }
    try {
      return join(realpathSync(current), ...trailing);
    } catch {
      return resolved;
    }
  }

  private writeRoots(owner: string): string[] {
    const roots = this.options.writeRoots ? this.options.writeRoots(owner) : this.options.readRoots(owner).slice(0, -1);
    const effective = roots.length ? roots : this.options.readRoots(owner).slice(0, 1);
    return effective.map(candidate => this.canonicalizePath(candidate));
  }

  private resolveProjectDir(owner: string, requestedDir?: unknown): string {
    const roots = this.writeRoots(owner);
    const primaryRoot = roots[0];
    if (!primaryRoot) throw new Error('This chat has no active workspace folder.');
    if (requestedDir === undefined || requestedDir === null || requestedDir === '') {
      mkdirSync(primaryRoot, { recursive: true });
      return primaryRoot;
    }
    let raw = String(requestedDir).trim();
    if (!raw || raw === '.') {
      mkdirSync(primaryRoot, { recursive: true });
      return primaryRoot;
    }
    const home = (() => {
      try { return app.getPath('home'); } catch { return homedir(); }
    })();
    if (raw === '~') raw = home;
    else if (raw.startsWith('~/') || raw.startsWith('~\\')) raw = join(home, raw.slice(2));
    const candidate = isAbsolute(raw) ? resolve(raw) : resolve(primaryRoot, raw);
    const realCandidate = this.canonicalizePath(candidate);
    if (!roots.some(root => root === realCandidate || inside(root, realCandidate))) {
      throw new Error(`project_dir must stay inside the chat workspace (${primaryRoot}). Omit project_dir to use the active chat directory.`);
    }
    mkdirSync(realCandidate, { recursive: true });
    return realCandidate;
  }

  private readDiscoveredNovelTitle(projectDir: string): string | undefined {
    try {
      const manifestPath = join(projectDir, '.novel', 'novel.json');
      if (!existsSync(manifestPath)) return undefined;
      const parsed = record(JSON.parse(readBounded(manifestPath)));
      return typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : undefined;
    } catch {
      return undefined;
    }
  }

  private discoverSessionProjects(owner: string): NovelStudioProject[] {
    if (!owner || owner.startsWith('__') || owner.startsWith('draft:')) {
      return this.store.list(owner);
    }
    try {
      for (const root of this.writeRoots(owner)) {
        if (!root || !existsSync(join(root, '.novel', 'novel.json'))) continue;
        const discoveredTitle = this.readDiscoveredNovelTitle(root);
        const existing = this.store.list(owner).find(item => item.projectDir === root);
        if (!existing) {
          this.store.open(owner, { projectDir: root, title: discoveredTitle });
        } else if (discoveredTitle && existing.title === basename(root) && existing.title !== discoveredTitle) {
          this.store.open(owner, { id: existing.id, projectDir: root, title: discoveredTitle });
        }
      }
    } catch {
      /* Passive discovery must never break session listing. */
    }
    return this.store.list(owner);
  }

  private async runEngineCli(command: string, projectDir: string, input: Data = {}): Promise<Data> {
    const root = this.options.pluginRoot();
    if (!root) throw new Error('The novel-studio plugin is not installed.');
    const inputPath = join(this.store.root, `${randomUUID()}.input.json`);
    try {
      writeFileSync(inputPath, JSON.stringify(input), { mode: 0o600, flag: 'wx' });
      const { stdout } = await promisify(execFile)(
        process.execPath,
        [join(root, 'engine', 'cli.cjs'), command, '--project-dir', projectDir, '--input', inputPath],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
          timeout: 60_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      return record(JSON.parse(stdout));
    } finally {
      rmSync(inputPath, { force: true });
    }
  }

  private async buildPayload(project: NovelStudioProject): Promise<Data> {
    const doc = await this.runEngineCli('build-workbench', project.projectDir, {
      chapter: project.chapter ?? null,
    });
    const bookTitle = typeof record(doc.meta).title === 'string' && String(record(doc.meta).title).trim()
      ? String(record(doc.meta).title).trim()
      : project.title;
    return {
      doc,
      version: project.version,
      theme: this.appTheme(),
      locale: this.appLanguage(),
      view: project.view ?? null,
      chapter: project.chapter ?? null,
      title: bookTitle,
    };
  }

  private async pushLiveState(editor: EditorView): Promise<void> {
    if (!editor.ready || editor.failure || editor.view.webContents.isDestroyed()) return;
    if (!this.store.exists(editor.id, editor.owner)) return;
    const project = this.store.load(editor.id, editor.owner);
    const payload = await this.buildPayload(project);
    if (editor.view.webContents.isDestroyed()) return;
    await editor.view.webContents
      .executeJavaScript(`window.__klausNovelStudioRuntime?.pushState?.(${JSON.stringify(payload)})`, true)
      .catch(() => {});
  }

  private attachDirectoryWatcher(editor: EditorView, projectDir: string): void {
    this.stopDirectoryWatcher(editor);
    if (!existsSync(projectDir)) return;
    try {
      editor.watcher = watch(projectDir, { recursive: true }, (_event, filename) => {
        if (Date.now() < editor.suppressWatchUntilMs) return;
        const name = typeof filename === 'string' ? filename : '';
        if (name.includes('.git') || name.includes('node_modules') || name.includes('.tmp-')) return;
        if (editor.watchTimer) clearTimeout(editor.watchTimer);
        editor.watchTimer = setTimeout(() => {
          editor.watchTimer = undefined;
          void this.pushLiveState(editor);
        }, 320);
      });
    } catch {
      /* Recursive watch unsupported on some filesystems; explicit refresh still works. */
    }
  }

  private stopDirectoryWatcher(editor: EditorView): void {
    if (editor.watchTimer) {
      clearTimeout(editor.watchTimer);
      editor.watchTimer = undefined;
    }
    if (editor.watcher) {
      try { editor.watcher.close(); } catch {}
      editor.watcher = undefined;
    }
  }

  private waitUntilReady(editor: EditorView): Promise<void> {
    if (editor.failure) return Promise.reject(new Error(editor.failure));
    if (editor.ready) return Promise.resolve();
    return new Promise((resolveReady, reject) => {
      const wait: ReadyWait = {
        resolve: resolveReady,
        reject,
        timer: setTimeout(() => {
          editor.waits.delete(wait);
          reject(new Error('Novel Studio is still initializing. Retry once it finishes starting.'));
        }, 60_000),
      };
      editor.waits.add(wait);
    });
  }

  private fail(editor: EditorView, error: string): void {
    editor.ready = false;
    editor.failure = error;
    for (const wait of editor.waits) {
      clearTimeout(wait.timer);
      wait.reject(new Error(error));
    }
    editor.waits.clear();
    this.log('novel-studio-runtime-error', { id: editor.id, error });
  }

  private attachEditorToWindow(editor: EditorView, targetWindow: BrowserWindow): void {
    this.trackWindow(targetWindow);
    if (editor.window === targetWindow) return;
    if (!editor.window.isDestroyed()) {
      try { editor.window.contentView.removeChildView(editor.view); } catch {}
    }
    editor.window = targetWindow;
    if (!targetWindow.isDestroyed()) {
      targetWindow.contentView.addChildView(editor.view);
    }
  }

  private async editor(project: NovelStudioProject, targetWindow?: BrowserWindow, bounds?: Electron.Rectangle): Promise<EditorView> {
    const win = targetWindow ?? this.hostWindow(project.sessionId);
    const current = this.editors.get(project.id);
    if (current) {
      this.assertEnabled();
      if (current.owner !== project.sessionId) throw new Error('This Novel Studio workbench belongs to another chat.');
      this.attachEditorToWindow(current, win);
      current.lastUsed = Date.now();
      await current.loading;
      await this.waitUntilReady(current);
      return current;
    }
    const next = this.allocation.then(() => this.createEditor(project, win, bounds));
    this.allocation = next.then(() => undefined, () => undefined);
    return next;
  }

  private async removeEditor(editor: EditorView): Promise<void> {
    this.stopDirectoryWatcher(editor);
    if (!editor.window.isDestroyed()) {
      try { editor.window.contentView.removeChildView(editor.view); } catch {}
    }
    if (!editor.view.webContents.isDestroyed()) {
      editor.view.webContents.close({ waitForBeforeUnload: false });
    }
    this.editors.delete(editor.id);
    for (const [winId, activeId] of this.activeByWindow) {
      if (activeId === editor.id) this.activeByWindow.delete(winId);
    }
    editor.partition.protocol.unhandle(APP_SCHEME);
    await editor.partition.closeAllConnections();
    await editor.partition.clearStorageData();
  }

  private async createEditor(project: NovelStudioProject, targetWindow: BrowserWindow, bounds?: Electron.Rectangle): Promise<EditorView> {
    this.assertEnabled();
    const existing = this.editors.get(project.id);
    if (existing) {
      this.attachEditorToWindow(existing, targetWindow);
      await existing.loading;
      await this.waitUntilReady(existing);
      return existing;
    }
    if (this.editors.size >= 6) {
      const oldest = [...this.editors.values()]
        .filter(entry => !entry.view.getVisible() && entry.ready && !entry.failure)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (oldest) {
        await this.flushEditorView(oldest);
        await this.removeEditor(oldest);
      }
    }
    const pluginRoot = this.options.pluginRoot();
    if (!pluginRoot) throw new Error('The novel-studio plugin is not installed.');
    const root = realpathSync(join(pluginRoot, 'runtime', 'dist'));
    const manifest = record(JSON.parse(readBounded(join(root, 'runtime-manifest.json'))));
    if (
      manifest.bridgeVersion !== 1
      || typeof manifest.version !== 'string'
      || !Array.isArray(manifest.assets)
      || !manifest.assets.includes('index.html')
    ) {
      throw new Error('The novel-studio runtime package is incomplete.');
    }
    const assets = new Set(manifest.assets.filter((asset): asset is string => typeof asset === 'string'));
    const partition = session.fromPartition(`novel-studio-${randomUUID()}`, { cache: false });
    partition.setPermissionCheckHandler(() => false);
    partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    partition.protocol.handle(APP_SCHEME, async request => {
      try {
        const url = new URL(request.url);
        if (url.hostname !== APP_HOST || url.username || url.password || url.port || !url.pathname.startsWith('/novel-studio/')) {
          return new Response('Forbidden', { status: 403 });
        }
        const asset = decodeURIComponent(url.pathname.slice('/novel-studio/'.length));
        if (!assets.has(asset)) return new Response('Not found', { status: 404 });
        const assetPath = realpathSync(join(root, asset));
        if (!inside(root, assetPath) || !lstatSync(assetPath).isFile()) {
          return new Response('Forbidden', { status: 403 });
        }
        const response = await net.fetch(pathToFileURL(assetPath).href);
        const headers = new Headers(response.headers);
        const mime = {
          '.html': 'text/html; charset=utf-8',
          '.js': 'text/javascript; charset=utf-8',
          '.css': 'text/css; charset=utf-8',
          '.json': 'application/json; charset=utf-8',
          '.svg': 'image/svg+xml',
          '.png': 'image/png',
        }[extname(assetPath).toLowerCase()];
        if (mime) headers.set('Content-Type', mime);
        headers.set('X-Content-Type-Options', 'nosniff');
        headers.set('Cache-Control', 'no-store');
        headers.set(
          'Content-Security-Policy',
          "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        );
        return new Response(response.body, { status: response.status, headers });
      } catch {
        return new Response('Runtime asset not found', { status: 404 });
      }
    });

    this.trackWindow(targetWindow);
    const view = new WebContentsView({
      webPreferences: {
        session: partition,
        preload: preloadFor('novel-studio')!,
        additionalArguments: ['--klaus-role=novel-studio'],
        devTools: !app.isPackaged,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        backgroundThrottling: false,
      },
    });
    const entry: EditorView = {
      id: project.id,
      owner: project.sessionId,
      window: targetWindow,
      view,
      partition,
      ready: false,
      runtimeVersion: String(manifest.version),
      waits: new Set(),
      loading: Promise.resolve(),
      queue: Promise.resolve(),
      lastUsed: Date.now(),
      suppressWatchUntilMs: 0,
    };
    this.editors.set(project.id, entry);
    const contents = view.webContents;
    this.options.registerRenderer(contents.id, 'novel-studio');
    const url = `${APP_SCHEME}://${APP_HOST}/novel-studio/index.html?${new URLSearchParams({ id: project.id })}`;
    contents.on('will-navigate', (event, destination) => {
      if (destination !== url) event.preventDefault();
      else entry.ready = false;
    });
    contents.on('will-redirect', event => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('render-process-gone', (_event, details) => this.fail(entry, `Novel Studio stopped: ${details.reason}.`));
    contents.once('destroyed', () => {
      this.stopDirectoryWatcher(entry);
      this.options.unregisterRenderer(contents.id);
      this.fail(entry, 'Novel Studio has closed.');
      if (this.editors.get(project.id) === entry) this.editors.delete(project.id);
    });
    view.setBounds(bounds ?? { x: 0, y: 0, width: 960, height: 780 });
    view.setVisible(false);
    targetWindow.contentView.addChildView(view);
    entry.loading = contents.loadURL(url).catch(error => {
      this.fail(entry, message(error));
      throw error;
    });
    try {
      await entry.loading;
      await this.waitUntilReady(entry);
      this.attachDirectoryWatcher(entry, project.projectDir);
      return entry;
    } catch (error) {
      if (!entry.ready && this.editors.get(project.id) === entry) {
        await this.removeEditor(entry).catch(() => {});
      }
      throw error;
    }
  }

  private success(value: Data, artifact?: Data): Data {
    const payload = artifact ? { ...value, artifact } : value;
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
      structuredContent: payload,
    };
  }

  async call(owner: string, name: string, fields: Data): Promise<Data> {
    this.assertEnabled();
    const allowed = NOVEL_STUDIO_TOOL_FIELDS[name];
    if (!allowed || Object.keys(fields).some(key => !allowed.includes(key))) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown Novel Studio tool or argument: ${name}` }],
      };
    }
    const view = typeof fields.view === 'string' && ['manuscript', 'world', 'plot', 'prose'].includes(fields.view)
      ? (fields.view as 'manuscript' | 'world' | 'plot' | 'prose')
      : undefined;
    const chapter = typeof fields.chapter === 'string' && fields.chapter.trim() ? fields.chapter.trim() : undefined;

    try {
      if (name === 'novel_open') {
        const projectDir = this.resolveProjectDir(owner, fields.project_dir);
        const titleInput = typeof fields.title === 'string' && fields.title.trim() ? fields.title.trim() : undefined;
        let project = this.store.open(owner, { id: fields.id, projectDir, title: titleInput, view, chapter });
        const payload = await this.buildPayload(project);
        const resolvedTitle = String(payload.title || project.title);
        if (resolvedTitle !== project.title) {
          project = this.store.bump(project.id, owner, { title: resolvedTitle, view, chapter });
        }
        const existingEditor = this.editors.get(project.id);
        if (existingEditor?.ready) {
          await this.pushLiveState(existingEditor);
        }
        void this.openPanel({ id: project.id, sessionId: owner }).catch(() => {});
        return this.success(
          {
            id: project.id,
            title: project.title,
            projectDir: project.projectDir,
            stats: record(record(payload.doc).stats),
          },
          {
            kind: 'novel-studio',
            id: project.id,
            title: project.title,
            ready: Boolean(record(payload.doc).initialized),
          },
        );
      }

      this.discoverSessionProjects(owner);
      const id = this.store.resolveId(owner, fields.id);
      let project = this.store.load(id, owner);

      if (name === 'novel_refresh') {
        project = this.store.bump(project.id, owner, { view, chapter });
        const payload = await this.buildPayload(project);
        const existingEditor = this.editors.get(project.id);
        if (existingEditor?.ready) {
          await this.pushLiveState(existingEditor);
        }
        return this.success({
          id: project.id,
          version: project.version,
          title: String(payload.title || project.title),
          stats: record(record(payload.doc).stats),
        });
      }

      if (name === 'novel_inspect') {
        const payload = await this.buildPayload(project);
        const editor = this.editors.get(project.id);
        const live = editor?.ready && !editor.view.webContents.isDestroyed()
          ? record(await editor.view.webContents.executeJavaScript('window.__klausNovelStudioRuntime?.inspect?.() || {}', true).catch(() => ({})))
          : {};
        return this.success({
          id: project.id,
          title: String(payload.title || project.title),
          projectDir: project.projectDir,
          live,
          meta: record(record(payload.doc).meta),
          stats: record(record(payload.doc).stats),
          foreshadowCounts: record(record(payload.doc).foreshadowCounts),
        });
      }

      if (name === 'novel_preview') {
        if (view || chapter) {
          project = this.store.bump(project.id, owner, { view, chapter });
        }
        const editor = await this.editor(project);
        await this.pushLiveState(editor);
        await editor.view.webContents.executeJavaScript('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))', true);
        const pngBytes = (await editor.view.webContents.capturePage()).toPNG();
        const outDir = join(project.projectDir, '.novel');
        mkdirSync(outDir, { recursive: true });
        const outPath = typeof fields.output_path === 'string' && fields.output_path.trim()
          ? resolve(project.projectDir, fields.output_path.trim())
          : join(outDir, 'workbench-preview.png');
        if (!this.writeRoots(owner).some(root => inside(root, outPath))) {
          throw new Error('output_path must stay inside the chat workspace.');
        }
        const tmp = join(dirname(outPath), `.tmp-${process.pid}-${randomUUID()}`);
        writeFileSync(tmp, pngBytes);
        renameSync(tmp, outPath);
        return this.success({ id: project.id, path: outPath, bytes: pngBytes.length });
      }

      return {
        isError: true,
        content: [{ type: 'text', text: `Unsupported Novel Studio tool: ${name}` }],
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: message(err) }],
      };
    }
  }

  private async runtimeAction(editor: EditorView, fields: Data): Promise<Data> {
    if (this.closed) throw new Error('Novel Studio service is closed.');
    const { id, owner } = editor;
    const project = this.store.load(id, owner);

    switch (fields.type) {
      case 'ready':
        if (fields.bridgeVersion !== 1 || fields.version !== editor.runtimeVersion) {
          throw new Error('Novel Studio runtime version mismatch.');
        }
        editor.ready = true;
        for (const wait of editor.waits) {
          clearTimeout(wait.timer);
          wait.resolve();
        }
        editor.waits.clear();
        this.refreshLanguage();
        return { ok: true };

      case 'error':
        this.fail(editor, String(fields.error ?? 'Novel Studio failed to initialize.'));
        return { ok: true };

      case 'load':
      case 'refresh': {
        const payload = await this.buildPayload(project);
        if (fields.type === 'refresh') {
          await editor.view.webContents
            .executeJavaScript(`window.__klausNovelStudioRuntime?.pushState?.(${JSON.stringify(payload)})`, true)
            .catch(() => {});
        }
        return payload;
      }

      case 'scaffold': {
        editor.suppressWatchUntilMs = Date.now() + 500;
        await this.runEngineCli('scaffold', project.projectDir, fields);
        const updated = this.store.bump(id, owner, {
          title: typeof fields.title === 'string' ? fields.title : undefined,
          view: 'manuscript',
        });
        this.attachDirectoryWatcher(editor, updated.projectDir);
        const payload = await this.buildPayload(updated);
        await editor.view.webContents
          .executeJavaScript(`window.__klausNovelStudioRuntime?.pushState?.(${JSON.stringify(payload)})`, true)
          .catch(() => {});
        return { ok: true };
      }

      case 'select-chapter': {
        const chapter = typeof fields.chapterKey === 'string' ? fields.chapterKey : undefined;
        this.store.bump(id, owner, { chapter });
        return { ok: true };
      }

      case 'save-chapter': {
        editor.suppressWatchUntilMs = Date.now() + 800;
        return this.runEngineCli('save-chapter', project.projectDir, fields);
      }

      case 'save-chapter-meta': {
        editor.suppressWatchUntilMs = Date.now() + 800;
        const res = await this.runEngineCli('save-chapter-meta', project.projectDir, fields);
        await this.pushLiveState(editor);
        return res;
      }

      case 'save-markdown-doc': {
        editor.suppressWatchUntilMs = Date.now() + 800;
        const res = await this.runEngineCli('save-markdown-doc', project.projectDir, fields);
        await this.pushLiveState(editor);
        return res;
      }

      case 'save-graph-layout': {
        editor.suppressWatchUntilMs = Date.now() + 600;
        return this.runEngineCli('save-graph-layout', project.projectDir, fields);
      }

      case 'create-chapter': {
        editor.suppressWatchUntilMs = Date.now() + 800;
        const created = await this.runEngineCli('create-chapter', project.projectDir, fields);
        const nextProject = this.store.bump(id, owner, {
          chapter: typeof created.chapterKey === 'string' ? created.chapterKey : undefined,
        });
        const payload = await this.buildPayload(nextProject);
        await editor.view.webContents
          .executeJavaScript(`window.__klausNovelStudioRuntime?.pushState?.(${JSON.stringify(payload)})`, true)
          .catch(() => {});
        return created;
      }

      case 'create-volume': {
        editor.suppressWatchUntilMs = Date.now() + 800;
        const created = await this.runEngineCli('create-volume', project.projectDir, fields);
        const nextProject = this.store.bump(id, owner, {
          chapter: typeof created.chapterKey === 'string' ? created.chapterKey : undefined,
        });
        const payload = await this.buildPayload(nextProject);
        await editor.view.webContents
          .executeJavaScript(`window.__klausNovelStudioRuntime?.pushState?.(${JSON.stringify(payload)})`, true)
          .catch(() => {});
        return created;
      }

      case 'set-chapter-status': {
        editor.suppressWatchUntilMs = Date.now() + 600;
        const res = await this.runEngineCli('set-chapter-status', project.projectDir, fields);
        await this.pushLiveState(editor);
        return res;
      }

      case 'toggle-foreshadow': {
        editor.suppressWatchUntilMs = Date.now() + 600;
        const res = await this.runEngineCli('toggle-foreshadow', project.projectDir, fields);
        await this.pushLiveState(editor);
        return res;
      }

      case 'ignore-prose-hit': {
        editor.suppressWatchUntilMs = Date.now() + 600;
        const res = await this.runEngineCli('ignore-prose-hit', project.projectDir, fields);
        await this.pushLiveState(editor);
        return res;
      }

      case 'prose-stats':
        return this.runEngineCli('prose-stats', project.projectDir, fields);

      case 'copy-chapter': {
        const res = await this.runEngineCli('export-file', project.projectDir, {
          presetId: fields.presetId ?? 'qidian',
          scope: { mode: 'chapter', chapterKey: fields.chapterKey ?? null },
          clipboardOnly: true,
        });
        if (typeof res.text === 'string') {
          clipboard.writeText(res.text);
          return { ok: true, copied: true, wordCount: res.wordCount ?? 0 };
        }
        return { ok: false };
      }

      case 'export-preview':
        return this.runEngineCli('export-preview', project.projectDir, fields);

      case 'export-copy': {
        const res = await this.runEngineCli('export-file', project.projectDir, {
          presetId: fields.presetId ?? 'qidian',
          scope: fields.scope ?? { mode: 'all' },
          clipboardOnly: true,
        });
        if (typeof res.text === 'string') {
          clipboard.writeText(res.text);
          return { ok: true, copied: true, chapterCount: res.chapterCount ?? 0, wordCount: res.wordCount ?? 0 };
        }
        return { ok: false };
      }

      case 'export-file': {
        const presetId = String(fields.presetId || 'qidian');
        const ext = presetId === 'kdp-epub' ? 'epub' : 'txt';
        const exportDir = join(project.projectDir, 'exports');
        mkdirSync(exportDir, { recursive: true });
        const safeTitle = (project.title || 'novel').replace(/[\\/:*?"<>|\s]+/g, '-');
        const outPath = join(exportDir, `${safeTitle}-${presetId}.${ext}`);
        editor.suppressWatchUntilMs = Date.now() + 800;
        const res = await this.runEngineCli('export-file', project.projectDir, {
          presetId,
          scope: fields.scope ?? { mode: 'all' },
          outputPath: outPath,
        });
        return {
          ...res,
          relativePath: relative(project.projectDir, outPath),
        };
      }

      case 'chat-prompt': {
        const prompt = typeof fields.prompt === 'string' ? fields.prompt.trim() : '';
        if (!prompt) return { ok: false };
        this.options.emit(
          'novel-studio:host-action',
          { kind: 'chat-prompt', sessionId: owner, id, prompt },
          editor.window.webContents.id,
        );
        return { ok: true };
      }

      case 'open-in-files': {
        const rel = typeof fields.relativePath === 'string' ? fields.relativePath.trim() : '';
        const absPath = rel ? join(project.projectDir, rel) : project.projectDir;
        this.options.emit(
          'novel-studio:host-action',
          { kind: 'open-in-files', sessionId: owner, id, path: absPath, relativePath: rel },
          editor.window.webContents.id,
        );
        return { ok: true };
      }

      case 'open-changes': {
        this.options.emit(
          'novel-studio:host-action',
          { kind: 'open-changes', sessionId: owner, id },
          editor.window.webContents.id,
        );
        return { ok: true };
      }

      default:
        throw new Error(`Unknown Novel Studio runtime action: ${String(fields.type)}`);
    }
  }

  private async present(win: BrowserWindow, fields: Data): Promise<Data> {
    const owner = text(fields.sessionId, 'novel-studio session');
    const project = this.store.load(fields.id, owner);
    const bounds = this.rectangle(win, fields.bounds);
    const winId = win.webContents.id;
    const revision = (this.revisionByWindow.get(winId) ?? 0) + 1;
    this.revisionByWindow.set(winId, revision);
    const editor = await this.editor(project, win, bounds);
    if (this.revisionByWindow.get(winId) !== revision || this.closed || win.isDestroyed()) {
      return { ok: false, error: 'The Novel Studio presentation request is stale.' };
    }
    for (const entry of this.editors.values()) {
      if (entry.window === win) entry.view.setVisible(false);
    }
    this.activeByWindow.set(winId, project.id);
    this.boundsByWindow.set(winId, record(fields.bounds));
    editor.view.setBounds(bounds);
    editor.view.setVisible(true);
    this.nudge(win, editor);
    return { ok: true };
  }

  private nudge(win: BrowserWindow, editor: EditorView): void {
    const winId = win.webContents.id;
    const savedBounds = this.boundsByWindow.get(winId);
    if (this.closed || !savedBounds || win.isDestroyed() || editor.view.webContents.isDestroyed()) return;
    try {
      const bounds = this.rectangle(win, savedBounds);
      editor.view.setBounds({ ...bounds, width: Math.max(1, bounds.width - 1) });
      setTimeout(() => {
        const currentBounds = this.boundsByWindow.get(winId);
        if (this.closed || this.activeByWindow.get(winId) !== editor.id || win.isDestroyed() || editor.view.webContents.isDestroyed() || !currentBounds) {
          return;
        }
        try { editor.view.setBounds(this.rectangle(win, currentBounds)); } catch {}
      }, 40);
    } catch {}
  }

  private hideWindow(winId: number): Data {
    this.revisionByWindow.set(winId, (this.revisionByWindow.get(winId) ?? 0) + 1);
    const activeId = this.activeByWindow.get(winId);
    const active = activeId ? this.editors.get(activeId) : undefined;
    if (active) active.view.setVisible(false);
    return { ok: true };
  }

  private async hideWindowWithSnapshot(winId: number): Promise<Data> {
    const revision = (this.revisionByWindow.get(winId) ?? 0) + 1;
    this.revisionByWindow.set(winId, revision);
    const activeId = this.activeByWindow.get(winId);
    const active = activeId ? this.editors.get(activeId) : undefined;
    if (active && canCaptureNativeViewSnapshot(active.view)) {
      const snapshotDataUrl = await captureNativeViewSnapshot(active.view);
      if (this.revisionByWindow.get(winId) === revision && this.activeByWindow.get(winId) === activeId) {
        active.view.setVisible(false);
      }
      return snapshotDataUrl ? { ok: true, snapshotDataUrl } : { ok: true };
    }
    active?.view.setVisible(false);
    return { ok: true };
  }

  private async openPanel(fields: Data, explicitWindow?: BrowserWindow): Promise<Data> {
    const owner = text(fields.sessionId, 'novel-studio session');
    const requestedId = typeof fields.id === 'string' && fields.id.trim() ? fields.id.trim() : undefined;
    const project = requestedId
      ? this.store.load(requestedId, owner)
      : (this.discoverSessionProjects(owner)[0]
        ?? (() => {
          const dir = this.resolveProjectDir(owner);
          return this.store.open(owner, { projectDir: dir, title: this.readDiscoveredNovelTitle(dir) });
        })());
    const targetWindow = explicitWindow ?? this.hostWindow(owner);
    const windowId = targetWindow.webContents.id;
    const requestId = randomUUID();
    const result = new Promise<Data>(resolveOpen => {
      const timer = setTimeout(() => {
        this.openRequests.delete(requestId);
        resolveOpen({ ok: false, error: 'The Novel Studio panel did not acknowledge the open request.' });
      }, 60_000);
      this.openRequests.set(requestId, { windowId, resolve: resolveOpen, timer });
    });
    this.options.emit(
      'novel-studio:open-panel',
      { requestId, id: project.id, title: project.title, sessionId: owner },
      windowId,
    );
    return result;
  }

  async invoke(context: HandlerContext): Promise<Data> {
    const fields = record(context.args[0]);
    if (context.role === 'novel-studio' && context.channel === 'novel-studio:runtime-action') {
      const editor = [...this.editors.values()].find(
        entry => entry.view.webContents.id === context.senderId && !entry.view.webContents.isDestroyed(),
      );
      if (!editor) throw new Error('This Novel Studio workbench is no longer active.');
      return this.runtimeAction(editor, record(fields.action));
    }
    this.assertEnabled();
    const senderWin = context.role === 'main' ? this.senderWindow(context.senderId) : undefined;
    if (!senderWin) throw new Error('Novel Studio belongs to another window.');
    const winId = senderWin.webContents.id;
    switch (context.channel) {
      case 'novel-studio:list':
        return {
          novelWorkspaces: this.discoverSessionProjects(text(fields.sessionId, 'novel-studio session'))
            .map(project => ({ id: project.id, title: project.title })) as unknown as Json,
        };
      case 'novel-studio:open':
        return this.openPanel(fields, senderWin);
      case 'novel-studio:open-result': {
        const requestId = text(fields.requestId, 'request id');
        const request = this.openRequests.get(requestId);
        if (!request || request.windowId !== winId) return { ok: false, error: 'The open request expired.' };
        clearTimeout(request.timer);
        this.openRequests.delete(requestId);
        request.resolve(fields.ok === true ? { ok: true } : { ok: false, error: fields.error ?? 'The Novel Studio panel could not open.' });
        return { ok: true };
      }
      case 'novel-studio:panel-show':
        return this.present(senderWin, fields);
      case 'novel-studio:panel-set-bounds':
        this.boundsByWindow.set(winId, record(fields.bounds));
        this.resizeWindow(winId);
        return { ok: true };
      case 'novel-studio:panel-hide':
        return this.hideWindowWithSnapshot(winId);
      case 'novel-studio:panel-close':
        this.hideWindow(winId);
        this.activeByWindow.delete(winId);
        this.boundsByWindow.delete(winId);
        return { ok: true };
      default:
        throw new Error(`Unknown novel-studio channel: ${context.channel}`);
    }
  }

  private async flushEditorView(editor: EditorView): Promise<void> {
    if (editor.view.webContents.isDestroyed() || !editor.ready || editor.failure) return;
    await withCloseTimeout(
      editor.view.webContents.executeJavaScript('window.__klausNovelStudioRuntime?.flushSave?.()', true),
      6_000,
      'Novel Studio timed out while flushing pending edits.',
    ).catch(() => {});
  }

  async releaseSession(owner: string, options?: { deleted?: boolean }): Promise<void> {
    this.mcp.releaseSession(owner);
    this.store.releaseSession(owner);
    for (const editor of [...this.editors.values()]) {
      if (editor.owner !== owner) continue;
      if (!options?.deleted && editor.view.getVisible()) continue;
      await this.flushEditorView(editor);
      await this.removeEditor(editor).catch(error => this.log('novel-studio-release', { error: message(error) }));
    }
  }

  prepareToClose(): Promise<void> {
    return this.closePreparation ??= (async () => {
      this.quiescing = true;
      for (const editor of [...this.editors.values()]) {
        await this.flushEditorView(editor);
      }
    })();
  }

  abortClosePreparation(): void {
    this.quiescing = false;
    this.closePreparation = undefined;
  }

  dispose(_final = false): void {
    this.closed = true;
    nativeTheme?.off?.('updated', this.refreshLanguage);
    for (const request of this.openRequests.values()) {
      clearTimeout(request.timer);
      request.resolve({ ok: false, error: 'Novel Studio is shutting down.' });
    }
    this.openRequests.clear();
    for (const editor of [...this.editors.values()]) {
      void this.removeEditor(editor);
    }
  }
}
