import { app, dialog, Menu, MessageChannelMain, session, shell, WebContentsView, type BrowserWindow, type Session, type DownloadItem } from 'electron';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, isAbsolute, join } from 'node:path';
import type { Json } from '../ipc/contract';
import type { HandlerContext } from '../ipc/registry';
import { APP_SCHEME, APP_HOST } from '../app/protocol';
import { preloadFor } from '../app/windows';
import { HOST_CHANNELS } from '../ipc/host-channels';
import { decodeBinary } from '../ipc/binary';
import { VisualCapabilityServer } from '../visuals/capability-server';
import { inside, message, record, text, withCloseTimeout, type Data } from '../visuals/data';
import { canCaptureNativeViewSnapshot, captureNativeViewSnapshot } from '../utils/native-view-snapshot';
import { PptStore, presentationContentType, type PptCommentAnchor, type PptCommentThread, type PptDocument, type PptFile, type PptValidationRecord } from './store';
import { PptRuntime } from './runtime';
import { pptTools } from './tools';
import { presentationAuthoringActivityScript } from './authoring-activity';
import { authoringResult, authoringValidator, type AuthoringCandidate, type AuthoringIssue, type AuthoringResult } from './authoring';

const SHELL_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const CONTENT_SUFFIX = '.ppt-content';
const ASSET_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/svg+xml',
  'video/mp4', 'video/webm', 'audio/mpeg', 'audio/ogg', 'audio/wav',
  'font/woff', 'font/woff2', 'font/ttf', 'font/otf',
]);
type IssueLike = { message: string; path?: string; line?: number; col?: number; severity?: string };
const issueList = (issues: IssueLike[]): Data[] => issues.map(issue => ({ message: issue.message, ...(issue.path ? { path: issue.path } : {}), ...(issue.line ? { line: issue.line } : {}), ...(issue.col ? { col: issue.col } : {}), ...(issue.severity ? { severity: issue.severity } : {}) }));
interface ExportWait { request: string; path: string; resolve(value: Data): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
interface Editor { id: string; owner: string; window: BrowserWindow; view: WebContentsView; partition: Session; locale: string; loading: Promise<void>; failure?: string; exporting?: boolean; exportWait?: ExportWait; download?: (event: Electron.Event, item: DownloadItem) => void }
export interface PptOptions {
  configRoot: string;
  window: BrowserWindow;
  pluginRoot(): string | undefined;
  windowForOwner?(owner: string): BrowserWindow;
  windowForSender?(senderId: number): BrowserWindow | undefined;
  enabled?(): boolean;
  /** The application's language choice; the isolated editor UI follows it. */
  language?(): string;
  readRoots(owner: string): string[];
  registerRenderer(id: number, role: 'ppt'): void;
  unregisterRenderer(id: number): void;
  emit(channel: string, payload: Json, windowId?: number): void;
  log?(event: string, data: Data): void;
  chooseExportPath?(name: string): Promise<string | undefined>;
}

/** One revision service per chat, with isolated native views for its presentations. */
export class PptService {
  readonly store: PptStore;
  private readonly runtime: PptRuntime;
  private readonly editors = new Map<string, Editor>();
  private readonly recent = new Map<string, string>();
  private readonly operations = new Map<string, Set<Promise<unknown>>>();
  private readonly retiring = new Set<string>();
  private readonly openRequests = new Map<string, { windowId: number; resolve(value: Data): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly mcp: VisualCapabilityServer;
  private readonly windows = new Map<number, BrowserWindow>();
  private readonly windowIds = new WeakMap<BrowserWindow, number>();
  private readonly active = new Map<number, Editor>();
  private readonly bounds = new Map<number, Data>();
  private readonly revisions = new Map<number, number>();
  private authoringOwners = new Set<string>();
  private closed = false;
  private closing = false;
  constructor(readonly options: PptOptions) {
    this.store = new PptStore(options.configRoot);
    this.runtime = new PptRuntime(this.store, options.pluginRoot, (event, data) => this.log(event, data), () => this.appLanguage());
    this.mcp = new VisualCapabilityServer('klaus-ppt', pptTools, (owner, name, args) => this.call(owner, name, args), () => this.enabled());
    this.trackWindow(options.window);
  }
  private trackWindow(window: BrowserWindow): BrowserWindow {
    if (window.isDestroyed()) throw new Error('The presentation window has closed.');
    const id = window.webContents.id;
    this.windowIds.set(window, id);
    if (!this.windows.has(id)) {
      this.windows.set(id, window); window.on('resize', this.resize); window.webContents.on('zoom-changed', this.resize);
      window.once('closed', () => { void this.closeWindow(id).catch(error => this.log('ppt-window-close-error', { error: message(error) })); });
    }
    return window;
  }
  private windowId(window: BrowserWindow): number { return this.windowIds.get(window) ?? window.webContents.id; }
  /** The client ships two locales; anything else falls back to English like the rest of the UI. */
  private appLanguage(): string {
    const saved = this.options.language?.() ?? '';
    return /^zh(?:[-_]|$)/i.test(saved) ? 'zh-Hans' : 'en-US';
  }
  private shellUrl(id: string): string { return `${SHELL_ORIGIN}/code/artifact/${id}`; }
  /** Reload live editors so an open panel follows an application language change. */
  refreshLanguage(): void {
    const locale = this.appLanguage();
    for (const editor of [...this.editors.values()]) {
      if (editor.view.webContents.isDestroyed() || editor.locale === locale) continue;
      editor.locale = locale;
      void (async () => {
        try { await this.flush(editor); }
        catch (error) { this.log('ppt-language-flush-skipped', { id: editor.id, error: message(error) }); }
        if (editor.view.webContents.isDestroyed()) return;
        const url = this.shellUrl(editor.id);
        editor.loading = editor.view.webContents.loadURL(url).catch(error => { editor.failure = message(error); throw error; });
        void editor.loading.then(() => { void this.postAuthoringActivity(editor, this.authoringOwners.has(editor.owner)); }, () => {});
        editor.loading.catch(() => {});
      })();
    }
  }
  private async closeWindow(id: number): Promise<void> {
    if (this.closed) return;
    const window = this.windows.get(id); this.windows.delete(id); this.active.delete(id); this.bounds.delete(id); this.revisions.delete(id);
    const owners = new Set<string>();
    for (const editor of [...this.editors.values()].filter(editor => editor.window === window)) {
      try {
        await Promise.allSettled([...(this.operations.get(editor.owner) ?? [])]);
        if (editor.window !== window) continue;
        await this.flush(editor); await this.removeEditor(editor); owners.add(editor.owner);
      }
      catch (error) { this.log('ppt-recovery-kept', { id: editor.id, error: message(error) }); }
    }
    for (const owner of owners) if (![...this.editors.values()].some(editor => editor.owner === owner) && !this.operations.has(owner)) {
      this.runtime.release(owner);
    }
  }
  private hostWindow(owner: string): BrowserWindow { return this.trackWindow(this.options.windowForOwner?.(owner) ?? this.options.window); }
  private callerWindow(senderId: number): BrowserWindow {
    const window = this.options.windowForSender?.(senderId) ?? (!this.options.window.isDestroyed() && this.options.window.webContents.id === senderId ? this.options.window : undefined);
    if (!window) throw new Error('This main window does not own a presentation surface.');
    return this.trackWindow(window);
  }
  private enabled(): boolean { return !this.closed && !this.closing && (this.options.enabled?.() ?? true); }
  private assertEnabled(): void { if (!this.enabled()) throw new Error('The PPT plugin is disabled or has closed.'); }
  private log(event: string, data: Data): void { this.options.log?.(event, data); }
  hostCapabilities(owner: string): Promise<Data> { return this.mcp.hostCapabilities(owner); }
  toolSpecs(): Data[] { return pptTools(); }
  private directory(owner: string): string { return join(this.options.configRoot, 'ppt', createHash('sha256').update(owner).digest('hex')); }
  private async resolve(owner: string, id: unknown): Promise<{ row: PptDocument; id: string }> {
    this.assertEnabled(); text(owner, 'presentation chat');
    if (this.retiring.has(owner)) throw new Error('The presentation chat is closing.');
    const wanted = typeof id === 'string' && id ? id : this.recent.get(owner);
    if (!wanted) throw new Error('Open a presentation in this chat first.');
    const row = this.store.get(owner, wanted);
    return { row, id: row.id };
  }
  private readRoots(owner: string): string[] {
    return this.options.readRoots(owner).flatMap(root => { try { return [realpathSync(root)]; } catch { return []; } });
  }
  private workspaceFile(owner: string, input: string): { path: string; bytes: Uint8Array; size: number } {
    if (!isAbsolute(input)) throw new Error('Presentation source files require absolute paths.');
    const path = realpathSync(input);
    if (!this.readRoots(owner).some(root => inside(root, path)) || !statSync(path).isFile()) throw new Error('The presentation file is outside the chat workspace.');
    return { path, bytes: new Uint8Array(readFileSync(path)), size: statSync(path).size };
  }
  private candidate(owner: string, id: string, writes: { path: string; bytes: Uint8Array; contentType?: string }[], remove: string[]): AuthoringCandidate {
    const entries = new Map<string, { path: string; bytes: Uint8Array; contentType: string }>();
    for (const file of this.store.files(owner, id)) entries.set(file.path, { path: file.path, bytes: this.store.read(owner, id, file.path), contentType: file.contentType });
    for (const write of writes) entries.set(write.path, { path: write.path, bytes: write.bytes, contentType: write.contentType ?? presentationContentType(write.path) });
    for (const path of remove) entries.delete(path);
    return { files: [...entries.values()].sort((left, right) => left.path.localeCompare(right.path)).map(file => {
      const text = /^(?:text\/|application\/(?:json|javascript|xml)|image\/svg\+xml)/i.test(file.contentType);
      return { path: file.path, contentType: file.contentType, size: file.bytes.byteLength, sha256: createHash('sha256').update(file.bytes).digest('hex'), ...(text ? { content: new TextDecoder().decode(file.bytes) } : {}) };
    }) };
  }
  private validatePublish(owner: string, id: string, writes: { path: string; bytes: Uint8Array; contentType?: string }[], remove: string[]): { candidate: AuthoringCandidate; result?: AuthoringResult } {
    const validate = authoringValidator(this.options.pluginRoot());
    const candidate = this.candidate(owner, id, writes, remove);
    if (!validate) {
      this.log('ppt-validation-skipped', { id, reason: 'authoring validator missing' });
      return { candidate };
    }
    return { candidate, result: authoringResult(validate(candidate)) };
  }
  private snapshotHash(candidate: AuthoringCandidate): string {
    return createHash('sha256').update(JSON.stringify(candidate.files.map(file => [file.path, file.sha256]))).digest('hex');
  }
  private validationRecord(version: string, candidate: AuthoringCandidate, result: AuthoringResult): PptValidationRecord {
    return {
      version,
      contentHash: result.contentHash ?? this.snapshotHash(candidate),
      shas: Object.fromEntries(candidate.files.map(file => [file.path, file.sha256])),
      errors: result.errors,
      warnings: result.warnings,
      at: new Date().toISOString(),
      ...(result.slides !== undefined ? { slides: result.slides } : {}),
    };
  }
  private diagnosticsContext(owner: string, id: string): { files: PptFile[]; result?: AuthoringResult; record?: PptValidationRecord; valid: boolean; source: string } {
    const document = this.store.get(owner, id), files = this.store.files(owner, id);
    const fresh = this.validatePublish(owner, id, [], []);
    let record = this.store.validation(owner, id);
    if (fresh.result) {
      record = this.validationRecord(document.version, fresh.candidate, fresh.result);
      try { this.store.recordValidation(owner, id, record); }
      catch (error) { this.log('ppt-validation-record-error', { id, error: message(error) }); }
    }
    const matches = record !== undefined && record.version === document.version
      && files.length === Object.keys(record.shas).length
      && files.every(file => record!.shas[file.path] === file.sha256);
    const valid = fresh.result ? fresh.result.valid && fresh.result.errors.length === 0 : matches && record!.errors.length === 0;
    return { files, result: fresh.result, record: matches ? record : undefined, valid, source: fresh.result ? 'snapshot' : matches ? 'cached' : 'none' };
  }
  private diagnostics(owner: string, id: string): Data {
    const context = this.diagnosticsContext(owner, id), document = this.store.get(owner, id);
    const record = context.record, result = context.result;
    const errors = result ? result.errors : (record?.errors ?? []);
    const warnings = result ? result.warnings : (record?.warnings ?? []);
    const slides = result?.slides ?? record?.slides;
    const contentHash = result?.contentHash ?? record?.contentHash;
    const assetRows = this.store.assets(owner, id).map(asset => ({ id: asset.id, url: asset.url, contentType: asset.type, name: asset.name, sizeBytes: asset.sizeBytes, ...(asset.sha256 ? { sha256: asset.sha256 } : {}), ...(asset.createdAt !== undefined ? { createdAt: new Date(asset.createdAt).toISOString() } : {}) }));
    return {
      version: document.version,
      saved: true,
      validated: context.valid,
      source: context.source,
      ...(record ? { validationVersion: record.version, validatedAt: record.at } : {}),
      ...(contentHash ? { contentHash } : {}),
      errors: issueList(errors),
      warnings: issueList(warnings),
      ...(slides !== undefined ? { slides: slides as Json } : {}),
      files: context.files.map(file => ({ path: file.path, saved: true, validated: context.source !== 'none' && !errors.some(issue => issue.path === undefined || issue.path === file.path), sha256: file.sha256, size: file.size, contentType: file.contentType })),
      assets: assetRows,
    };
  }
  private fileDiagnostics(owner: string, id: string, file: PptFile): Data {
    const context = this.diagnosticsContext(owner, id), record = context.record, result = context.result;
    const errors = (result ? result.errors : (record?.errors ?? [])).filter(issue => issue.path === undefined || issue.path === file.path);
    const warnings = (result ? result.warnings : (record?.warnings ?? [])).filter(issue => issue.path === undefined || issue.path === file.path);
    const contentHash = result?.contentHash ?? record?.contentHash;
    return {
      path: file.path,
      saved: true,
      validated: context.source !== 'none' && errors.length === 0,
      source: context.source,
      ...(record ? { validationVersion: record.version, validatedAt: record.at } : {}),
      ...(contentHash ? { contentHash } : {}),
      errors: issueList(errors),
      warnings: issueList(warnings),
    };
  }
  private resolveAnchorSlideFile(owner: string, id: string, anchor: PptCommentAnchor | Data | undefined): string | undefined {
    if (!anchor) return undefined;
    const explicit = typeof anchor.file === 'string' ? anchor.file.trim() : '';
    if (explicit && explicit !== 'index.html') return explicit;
    const detail = typeof anchor.detail === 'string' ? anchor.detail : '';
    const match = /#([A-Za-z0-9._-]+)(?=\s*:|\b)/.exec(detail);
    if (!match) return explicit || undefined;
    const candidate = `project/slides/${match[1]}.html`;
    try {
      if (this.store.files(owner, id).some(file => file.path === candidate)) return candidate;
    } catch { /* ignore */ }
    return explicit || undefined;
  }
  private formatComments(owner: string, id: string, threads: PptCommentThread[], includeResolved = false): Data[] {
    return threads
      .filter(thread => includeResolved || !thread.resolved_at)
      .map(thread => {
        const resolvedFile = this.resolveAnchorSlideFile(owner, id, thread.anchor);
        return {
          id: thread.id,
          resolved: Boolean(thread.resolved_at),
          ...(thread.resolved_at ? { resolved_at: thread.resolved_at } : {}),
          ...(thread.resolved_by ? { resolved_by: thread.resolved_by } : {}),
          ...(thread.anchor ? {
            anchor: {
              ...(thread.anchor.label ? { label: thread.anchor.label } : {}),
              ...(thread.anchor.detail ? { detail: thread.anchor.detail } : {}),
              ...(resolvedFile ? { file: resolvedFile } : {}),
              ...(thread.anchor.path ? { path: thread.anchor.path } : {}),
              ...(thread.anchor.span?.quote ? { quote: thread.anchor.span.quote } : {}),
              ...(thread.anchor.region ? { region: thread.anchor.region } : {}),
            },
          } : {}),
          comments: thread.comments.map(comment => ({
            id: comment.id,
            author: comment.author?.role === 'assistant' ? 'assistant' : 'user',
            text: comment.text,
            created_at: comment.created_at,
            ...(comment.to_claude_at ? { sent_at: comment.to_claude_at } : {}),
          })),
        };
      });
  }
  private describeAnchor(owner: string, id: string, anchor: PptCommentAnchor | Data | undefined): string[] {
    if (!anchor) return [];
    const lines: string[] = [];
    const label = typeof anchor.label === 'string' && anchor.label.trim() ? anchor.label.trim() : undefined;
    const detail = typeof anchor.detail === 'string' && anchor.detail.trim() ? anchor.detail.trim() : undefined;
    if (label && detail) lines.push(`Target: ${label} — ${detail}`);
    else if (label) lines.push(`Target: ${label}`);
    else if (detail) lines.push(`Target: ${detail}`);
    const resolvedFile = this.resolveAnchorSlideFile(owner, id, anchor);
    if (resolvedFile) lines.push(`Slide file: ${resolvedFile}`);
    if (typeof anchor.path === 'string' && anchor.path.trim()) lines.push(`Element selector: ${anchor.path.trim()}`);
    const spanQuote = typeof (anchor as PptCommentAnchor).span?.quote === 'string'
      ? (anchor as PptCommentAnchor).span!.quote
      : typeof (anchor as Data).quote === 'string'
        ? String((anchor as Data).quote)
        : undefined;
    if (spanQuote && spanQuote.trim()) lines.push(`Selected text: "${spanQuote.trim()}"`);
    return lines;
  }
  private formatCommentSummon(owner: string, id: string, data: Data): string {
    const threads = this.store.comments(owner, id);
    if (data.source === 'send_all' || data.threadId === null) {
      const open = threads.filter(thread => !thread.resolved_at);
      if (!open.length) return `Presentation ${id}\n\nReview the open presentation comments with ppt_comment (action: "list").`;
      const blocks = open.map((thread, index) => {
        const target = this.describeAnchor(owner, id, thread.anchor);
        const body = thread.comments.map(item => `${item.author?.role === 'assistant' ? 'Klaus' : 'Comment'}: ${item.text}`).join('\n');
        return [`${index + 1}. Thread ${thread.id}`, ...target, body].join('\n');
      });
      return `Presentation ${id} — ${open.length} open comment thread(s):\n\n${blocks.join('\n\n')}\n\nInspect target slide files with ppt_inspect, publish requested edits with ppt_publish, and reply to or resolve each handled thread with ppt_comment.`;
    }
    const threadId = typeof data.threadId === 'string' ? data.threadId.toLowerCase() : '';
    const thread = threads.find(item => item.id === threadId);
    const targetLines = this.describeAnchor(owner, id, thread?.anchor ?? record(data.anchor));
    const latestText = typeof data.comment === 'string' && data.comment.trim()
      ? data.comment.trim()
      : (thread?.comments.at(-1)?.text ?? '');
    const prior = thread && thread.comments.length > 1
      ? thread.comments.slice(0, -1).map(item => `${item.author?.role === 'assistant' ? 'Klaus' : 'User'}: ${item.text}`).join('\n')
      : '';
    const header = [`Presentation ${id}${threadId ? ` — Comment thread ${threadId}` : ''}`, ...targetLines].join('\n');
    const historyBlock = prior ? `\n\nEarlier in thread:\n${prior}\n\nNew comment:\n${latestText}` : `\n\n${latestText}`;
    const tail = threadId
      ? `\n\nInspect the slide with ppt_inspect if needed, publish requested presentation edits with ppt_publish, and reply to or resolve thread ${threadId} with ppt_comment.`
      : '';
    return `${header}${historyBlock}${tail}`;
  }
  private inspect(owner: string, id: string, args: Data = {}): Data {
    const document = this.store.get(owner, id), files = this.store.files(owner, id);
    const includeDiagnostics = args.diagnostics === true;
    const includeComments = args.comments === true || includeDiagnostics;
    if (args.path === undefined) {
      const threads = this.store.comments(owner, id);
      const openCommentCount = threads.filter(thread => !thread.resolved_at).length;
      return {
        slug: id,
        version: document.version,
        open_comment_count: openCommentCount,
        files: files.map(file => ({ path: file.path, sha256: file.sha256, size: file.size, content_type: file.contentType })),
        ...(includeDiagnostics ? { diagnostics: this.diagnostics(owner, id) } : {}),
        ...(includeComments ? { comments: this.formatComments(owner, id, threads) } : {}),
      };
    }
    const path = text(args.path, 'presentation file path'), entry = files.find(file => file.path === path);
    if (!entry) throw new Error('The presentation file does not exist.');
    if (!/^(?:text\/|application\/(?:json|javascript|xml)|image\/svg\+xml)/.test(entry.contentType)) throw new Error('Only presentation text files can be inspected.');
    const offset = args.offset ?? 1, limit = args.limit ?? 0;
    if (!Number.isSafeInteger(offset) || Number(offset) < 1 || !Number.isSafeInteger(limit) || Number(limit) < 0) throw new Error('Invalid presentation file range.');
    const content = new TextDecoder().decode(this.store.read(owner, id, path)), lines = content.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    if (Number(offset) > Math.max(1, lines.length)) throw new Error('The presentation file range is outside the file.');
    const selected: string[] = []; let size = 0;
    for (const line of lines.slice(Number(offset) - 1)) {
      if (Number(limit) > 0 && selected.length >= Number(limit) || size + Buffer.byteLength(line) > 1024 * 1024) break;
      selected.push(line); size += Buffer.byteLength(line);
    }
    if (!selected.length && lines.length && Number(offset) <= lines.length) throw new Error('This presentation line is too large to inspect.');
    const next = Number(offset) - 1 + selected.length < lines.length ? Number(offset) + selected.length : undefined;
    return { slug: id, version: document.version, path, content_type: entry.contentType, size: entry.size, total_lines: lines.length, content: selected.join(''), ...(args.offset !== undefined ? { offset: Number(offset) } : {}), ...(next !== undefined ? { next_offset: next } : {}), ...(includeDiagnostics ? { diagnostics: this.fileDiagnostics(owner, id, entry) } : {}) };
  }
  private rectangle(value: unknown, window: BrowserWindow): Electron.Rectangle {
    const fields = record(value);
    if (['x', 'y', 'width', 'height'].some(key => typeof fields[key] !== 'number' || !Number.isFinite(fields[key])) || Number(fields.width) <= 0 || Number(fields.height) <= 0) throw new Error('Invalid PPT panel bounds.');
    const zoom = window.webContents.getZoomFactor(), [width, height] = window.getContentSize();
    const x = Math.max(0, Math.min(width! - 1, Math.round(Number(fields.x) * zoom))), y = Math.max(0, Math.min(height! - 1, Math.round(Number(fields.y) * zoom)));
    return { x, y, width: Math.max(1, Math.min(width! - x, Math.round(Number(fields.width) * zoom))), height: Math.max(1, Math.min(height! - y, Math.round(Number(fields.height) * zoom))) };
  }
  private readonly resize = (): void => { for (const [id, editor] of this.active) { const bounds = this.bounds.get(id); if (bounds && !editor.window.isDestroyed()) editor.view.setBounds(this.rectangle(bounds, editor.window)); } };
  syncDisplayMetrics(): void { this.resize(); }
  private key(owner: string, id: string): string { return `${owner}:${id}`; }
  private async editor(owner: string, id: string): Promise<Editor> {
    const key = this.key(owner, id), current = this.editors.get(key);
    if (current) { await current.loading; if (current.failure) throw new Error(current.failure); return current; }
    await this.resolve(owner, id);
    this.assertEnabled();
    // Recheck after async ownership resolution so concurrent opens share one view.
    const raced = this.editors.get(key); if (raced) { await raced.loading; return raced; }
    const partition = session.fromPartition(`persist:ppt-${createHash('sha256').update(`${this.options.configRoot}:${owner}:${id}`).digest('hex')}`, { cache: false });
    partition.setPermissionCheckHandler(() => false);
    partition.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    partition.protocol.handle(APP_SCHEME, async request => {
      try {
        const url = new URL(request.url);
        if (url.username || url.password || url.port || ![APP_HOST, `${id}${CONTENT_SUFFIX}`].includes(url.hostname)) return new Response('Forbidden', { status: 403 });
        const response = await this.runtime.page(owner, id, request);
        this.log('ppt-page', { url: `${url.protocol}//${url.host}${url.pathname}`, status: response.status });
        return response;
      } catch (error) { this.log('ppt-page-error', { error: message(error), url: request.url }); return new Response('Presentation page unavailable.', { status: 500 }); }
    });
    const view = new WebContentsView({ webPreferences: { session: partition, preload: preloadFor('ppt')!, additionalArguments: ['--klaus-role=ppt'], devTools: !app.isPackaged, contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, webviewTag: false, backgroundThrottling: false } });
    const url = this.shellUrl(id);
    const editor: Editor = { owner, id, window: this.hostWindow(owner), view, partition, locale: this.appLanguage(), loading: Promise.resolve() };
    this.editors.set(key, editor);
    this.options.registerRenderer(view.webContents.id, 'ppt');
    view.webContents.on('context-menu', (_event, params) => {
      const selected = params.selectionText?.trim();
      const windowId = this.windowId(editor.window);
      if (!selected || this.active.get(windowId) !== editor || !view.getVisible()) return;
      const zh = this.appLanguage().startsWith('zh');
      Menu.buildFromTemplate([{ role: 'copy', label: zh ? '复制' : 'Copy' }, {
        id: 'ppt-add-to-chat', label: zh ? '添加到会话' : 'Add to chat', click: () => {
          if (this.active.get(windowId) !== editor || view.webContents.isDestroyed() || !view.getVisible()) return;
          this.options.emit('ppt:chat-request', { requestId: randomUUID(), sessionId: owner, id, text: selected, submit: false, acknowledge: false,
            quote: { text: selected, source: { kind: 'ppt', presentationId: id, title: this.store.get(owner, id).title } } }, windowId);
        },
      }]).popup({ window: editor.window });
    });
    view.webContents.on('will-navigate', (event, destination) => { if (destination !== url) event.preventDefault(); });
    view.webContents.on('will-redirect', event => { if (event.isMainFrame) event.preventDefault(); });
    view.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//.test(url)) void shell.openExternal(url); return { action: 'deny' }; });
    view.webContents.on('console-message', event => { if (event.level === 'warning' || event.level === 'error') this.log('ppt-console', { id, level: event.level, message: event.message }); });
    view.webContents.on('render-process-gone', (_event, details) => { editor.failure = `The PPT editor stopped: ${details.reason}.`; this.rejectExport(editor, new Error(editor.failure)); });
    const senderId = view.webContents.id;
    view.webContents.once('destroyed', () => {
      this.options.unregisterRenderer(senderId);
      if (editor.download) { partition.removeListener('will-download', editor.download); editor.download = undefined; }
      if (this.editors.get(key) === editor) this.editors.delete(key);
      for (const [id, active] of this.active) if (active === editor) { this.active.delete(id); this.bounds.delete(id); }
      this.rejectExport(editor, new Error('The presentation editor closed.'));
    });
    editor.download = (_event, item) => { void this.download(editor, item); };
    partition.on('will-download', editor.download);
    view.setBounds({ x: 0, y: 0, width: 1440, height: 1000 }); view.setVisible(false);
    editor.window.contentView.addChildView(view);
    editor.loading = view.webContents.loadURL(url).catch(error => { editor.failure = message(error); throw error; });
    try {
      await editor.loading;
      void this.postAuthoringActivity(editor, this.authoringOwners.has(owner));
      return editor;
    } catch (error) {
      if (this.editors.get(key) === editor) await this.removeEditor(editor).catch(() => {});
      throw error;
    }
  }
  /** Tell open editors whether their chat is still writing, so unpublished ordered slides can show a waiting page. */
  setAuthoringActivity(runningOwners: readonly string[]): void {
    this.authoringOwners = new Set(runningOwners);
    for (const editor of this.editors.values()) void this.postAuthoringActivity(editor, this.authoringOwners.has(editor.owner));
  }
  private async postAuthoringActivity(editor: Editor, working: boolean): Promise<void> {
    if (this.closed || editor.view.webContents.isDestroyed()) return;
    try {
      await editor.loading;
      if (this.closed || editor.view.webContents.isDestroyed() || this.authoringOwners.has(editor.owner) !== working) return;
      await editor.view.webContents.executeJavaScript(presentationAuthoringActivityScript(working), true);
    } catch (error) { this.log('ppt-authoring-activity-skipped', { id: editor.id, error: message(error) }); }
  }
  private async download(editor: Editor, item: DownloadItem): Promise<void> {
    item.pause();
    try {
      const name = basename(item.getFilename()).replace(/[\x00-\x1f:?*"<>|]/g, '_').slice(0, 180) || 'Presentation';
      const path = this.options.chooseExportPath ? await this.options.chooseExportPath(name) : (await dialog.showSaveDialog(editor.window, { defaultPath: name })).filePath;
      if (!path) { item.cancel(); return; }
      item.setSavePath(path);
      item.once('done', (_event, state) => { if (state !== 'completed') this.log('ppt-download-error', { id: editor.id, state }); });
      item.resume();
    } catch (error) { item.cancel(); this.log('ppt-download-error', { id: editor.id, error: message(error) }); }
  }
  private async saveFile(senderId: number, args: Data): Promise<Data> {
    const editor = [...this.editors.values()].find(editor => editor.view.webContents.id === senderId);
    if (!editor || editor.view.webContents.isDestroyed()) throw new Error('Unknown presentation save request.');
    const request = args.request;
    if (request !== undefined && (typeof request !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(request))) throw new Error('Invalid presentation export request.');
    const name = basename(text(args.filename, 'export filename')).replace(/[\x00-\x1f:?*"<>|]/g, '_').slice(0, 180);
    if (!['.pptx', '.pdf', '.png', '.html', '.zip'].includes(extname(name).toLowerCase())) throw new Error('Unsupported presentation file type.');
    const bytes = decodeBinary(args.bytes, 200 * 1024 * 1024);
    if (!bytes?.length) throw new Error('Empty or invalid presentation export bytes.');
    const pending = editor.exportWait;
    if (args.tool !== undefined && (typeof request !== 'string' || !pending || args.tool !== pending.request)) throw new Error('This presentation export is no longer active.');
    if (pending && args.tool === pending.request && extname(pending.path) !== extname(name)) throw new Error('The presentation export format did not match the request.');
    const path = pending && args.tool === pending.request ? pending.path : this.options.chooseExportPath ? await this.options.chooseExportPath(name) : (await dialog.showSaveDialog(editor.window, { defaultPath: name })).filePath;
    if (!path) return { ok: false, cancelled: true, error: 'The presentation export was cancelled.' };
    if (args.tool !== undefined && editor.exportWait !== pending) throw new Error('This presentation export expired before saving.');
    writeFileSync(path, bytes, { mode: 0o600, ...(args.tool !== undefined ? { flag: 'wx' } : {}) });
    if (pending && args.tool === pending.request && editor.exportWait === pending) {
      clearTimeout(pending.timer); editor.exportWait = undefined;
      pending.resolve({ id: editor.id, path, bytes: statSync(path).size });
    }
    return { ok: true };
  }
  private async transport(senderId: number): Promise<Data> {
    const editor = [...this.editors.values()].find(editor => editor.view.webContents.id === senderId);
    if (!editor || editor.view.webContents.isDestroyed()) throw new Error('Unknown presentation transport.');
    const { port1, port2 } = new MessageChannelMain();
    try { this.runtime.connect(editor.owner, editor.id, port1); editor.view.webContents.postMessage(HOST_CHANNELS.pptTransportPort, null, [port2]); }
    catch (error) { port1.close(); port2.close(); throw error; }
    return { ok: true };
  }
  private async export(owner: string, id: string, format: string, variant?: string): Promise<Data> {
    if (!['pdf', 'pptx', 'png', 'html'].includes(format) || variant && !['current', 'basic', 'pictures'].includes(variant)) throw new Error('Unsupported presentation export.');
    const editor = await this.editor(owner, id);
    if (editor.exporting) throw new Error('This presentation is already exporting.');
    editor.exporting = true;
    try {
    const report = await this.waitForReport(editor);
    const exports = Array.isArray(report.exports) ? report.exports.map(record) : [];
    const entry = exports.find(entry => entry.format === format);
    const variants = Array.isArray(entry?.variants) ? entry.variants.map(record) : [];
    const selectedVariant = variant ?? (variants.some(value => value.id === 'current') ? 'current' : undefined);
    const selected = selectedVariant === undefined ? undefined : variants.find(value => value.id === selectedVariant);
    if (!entry || entry.disabled === true || selectedVariant !== undefined && (!selected || selected.disabled === true)) throw new Error('This export is not currently available in the presentation editor.');
    const directory = join(this.directory(owner), 'exports'); mkdirSync(directory, { recursive: true });
    const path = join(directory, `${randomUUID()}.${format}`), request = randomUUID().replaceAll('-', '');
    const result = new Promise<Data>((resolve, reject) => {
      const pending: ExportWait = { request, path, resolve, reject, timer: setTimeout(() => {
        if (editor.exportWait === pending) editor.exportWait = undefined;
        reject(new Error('The presentation export did not finish.'));
      }, 120_000) };
      editor.exportWait = pending;
    });
    try {
      this.log('ppt-export-state', record(await editor.view.webContents.executeJavaScript('({controller:window.__klausPresentationController?.hostState(),downloads:window.__klausPresentationDownloadState?.(),dialogs:[...document.querySelectorAll("[role=dialog]")].map(node=>node.textContent?.slice(0,240))})')));
      const queue = record(await editor.view.webContents.executeJavaScript('window.__klausPresentationController?.hostState() ?? null'));
      if (queue.pending === true) throw new Error('The presentation editor is already exporting a file.');
      const pause = Math.min(250, Math.max(0, Number(queue.lastAt) + 250 - Number(queue.now)));
      if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
      const outcome = record(await editor.view.webContents.executeJavaScript(`(async () => {
        const controller = window.__klausPresentationController;
        if (!controller) throw Error('The presentation export controller is not ready.');
        window.__klausPresentationToolExport = ${JSON.stringify(request)};
        try { return await controller.download(${JSON.stringify(format)}, false, ${JSON.stringify(selectedVariant)}, false, 'claude'); }
        finally { if (window.__klausPresentationToolExport === ${JSON.stringify(request)}) delete window.__klausPresentationToolExport; }
      })()`, true));
      if (outcome.ok !== true) this.rejectExport(editor, new Error(`Presentation export failed: ${String(outcome.reason ?? 'not saved')}.`));
    } catch (error) { this.rejectExport(editor, error); }
    return await result;
    } finally { editor.exporting = false; }
  }
  private async waitForReport(editor: Editor): Promise<Data> {
    const deadline = Date.now() + 45_000;
    while (!this.closed && !editor.view.webContents.isDestroyed() && Date.now() < deadline) {
      if (editor.failure) throw new Error(editor.failure);
      const report = record(await editor.view.webContents.executeJavaScript('window.__klausPresentationReport ?? null'));
      if (Array.isArray(report.exports) && report.exports.length > 0) return report;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The presentation editor did not finish initializing.');
  }
  private rejectExport(editor: Editor, error: unknown): void {
    const pending = editor.exportWait;
    if (pending) { clearTimeout(pending.timer); editor.exportWait = undefined; pending.reject(error instanceof Error ? error : new Error(message(error))); }
  }
  private success(data: Data, artifact?: Data): Data { const result = artifact ? { ...data, artifact } : data; return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }; }
  private failure(data: Data): Data { return { isError: true, content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data }; }
  async call(owner: string, name: string, args: Data): Promise<Data> {
    if (this.retiring.has(owner)) return { isError: true, content: [{ type: 'text', text: 'The presentation chat is closing.' }] };
    const operation = this.performCall(owner, name, args);
    let active = this.operations.get(owner);
    if (!active) this.operations.set(owner, active = new Set());
    active.add(operation);
    try { return await operation; } finally { active.delete(operation); if (!active.size) this.operations.delete(owner); }
  }
  private async performCall(owner: string, name: string, args: Data): Promise<Data> {
    try {
      this.assertEnabled();
      const spec = pptTools().find(tool => tool.name === name), properties = record(record(spec?.inputSchema).properties);
      if (!spec || Object.keys(args).some(key => !(key in properties))) throw new Error('Unknown presentation operation or parameter.');
      if (name === 'ppt_open') {
        let id = args.id;
        if (!id) id = this.store.open(owner, typeof args.title === 'string' && args.title.trim() ? args.title : 'Presentation').id;
        const found = await this.resolve(owner, id); this.recent.set(owner, found.id);
        const files = this.inspect(owner, found.id);
        this.options.emit('ppt:open-panel', { id: found.id, title: found.row.title ?? 'Presentation', sessionId: owner }, this.hostWindow(owner).webContents.id);
        return this.success({ id: found.id, ...files }, { kind: 'ppt', id: found.id, title: found.row.title ?? 'Presentation', ...(args.id ? {} : { ready: false }) });
      }
      const found = await this.resolve(owner, args.id); this.recent.set(owner, found.id);
      if (name === 'ppt_inspect') {
        if (args.path === undefined && (args.offset !== undefined || args.limit !== undefined)) throw new Error('A file path is required for a partial read.');
        if (args.diagnostics !== undefined && typeof args.diagnostics !== 'boolean') throw new Error('Presentation diagnostics must be a boolean.');
        if (args.comments !== undefined && typeof args.comments !== 'boolean') throw new Error('Presentation comments flag must be a boolean.');
        return this.success({ id: found.id, ...this.inspect(owner, found.id, args) });
      }
      if (name === 'ppt_comment') {
        const action = text(args.action, 'comment action');
        if (action === 'list') {
          const all = this.store.comments(owner, found.id);
          return this.success({
            id: found.id,
            open_count: all.filter(item => !item.resolved_at).length,
            threads: this.formatComments(owner, found.id, all, args.include_resolved === true),
          });
        }
        if (action === 'reply') {
          const threadId = text(args.thread_id, 'comment thread id');
          const replyText = text(args.text, 'comment reply text');
          let updated = this.store.replyCommentThread(owner, found.id, threadId, { text: replyText, role: 'assistant', source: 'agent' });
          if (args.resolved === true) {
            const resolved = this.store.resolveCommentThread(owner, found.id, threadId, true, true);
            updated = { ...updated, threads: resolved.threads };
          }
          this.runtime.commentsChanged(owner, found.id);
          const thread = updated.threads.find(item => item.id === updated.threadId);
          return this.success({
            id: found.id,
            thread_id: updated.threadId,
            comment_id: updated.commentId,
            resolved: Boolean(thread?.resolved_at),
            thread: thread ? this.formatComments(owner, found.id, [thread], true)[0] ?? null : null,
          });
        }
        if (action === 'resolve') {
          const threadId = text(args.thread_id, 'comment thread id');
          if (typeof args.text === 'string' && args.text.trim()) {
            this.store.replyCommentThread(owner, found.id, threadId, { text: args.text, role: 'assistant', source: 'agent' });
          }
          const resolvedFlag = args.resolved === undefined ? true : Boolean(args.resolved);
          const updated = this.store.resolveCommentThread(owner, found.id, threadId, resolvedFlag, true);
          this.runtime.commentsChanged(owner, found.id);
          const thread = updated.threads.find(item => item.id === updated.threadId);
          return this.success({
            id: found.id,
            thread_id: updated.threadId,
            resolved: Boolean(thread?.resolved_at),
            thread: thread ? this.formatComments(owner, found.id, [thread], true)[0] ?? null : null,
          });
        }
        throw new Error('Unsupported presentation comment action.');
      }
      if (name === 'ppt_publish') {
        if (!Array.isArray(args.files) || args.files.length + (Array.isArray(args.remove) ? args.remove.length : 0) > 256) throw new Error('Publish at most 256 files at once.');
        let total = 0;
        const files = args.files.map(value => {
          const file = record(value), input = text(file.path, 'local file path'), as = text(file.as, 'presentation path');
          const source = this.workspaceFile(owner, input);
          total += source.size; if (total > 256 * 1024 * 1024) throw new Error('Presentation files exceed 256 MB.');
          return { path: as, bytes: source.bytes };
        });
        const remove = args.remove !== undefined ? args.remove as string[] : [];
        const validation = this.validatePublish(owner, found.id, files, remove);
        if (validation.result) {
          const valid = validation.result.valid && validation.result.errors.length === 0;
          if (!valid) return this.failure({ id: found.id, version: found.row.version, saved: false, validated: false, errors: issueList(validation.result.errors), warnings: issueList(validation.result.warnings), ...(validation.result.slides !== undefined ? { slides: validation.result.slides as Json } : {}), ...(validation.result.contentHash !== undefined ? { contentHash: validation.result.contentHash } : {}) });
        }
        const result = this.store.publish(owner, found.id, { baseVersion: text(args.base_version, 'presentation version'), writes: files, ...(args.remove !== undefined ? { remove: args.remove as string[] } : {}) });
        if (validation.result) {
          try { this.store.recordValidation(owner, found.id, this.validationRecord(result.version, validation.candidate, validation.result)); }
          catch (error) { this.log('ppt-validation-record-error', { id: found.id, error: message(error) }); }
        }
        this.runtime.changed(owner, found.id);
        return this.success({ id: found.id, slug: found.id, saved: true, validated: validation.result !== undefined, ...(validation.result ? { contentHash: validation.result.contentHash, warnings: issueList(validation.result.warnings), ...(validation.result.slides !== undefined ? { slides: validation.result.slides as Json } : {}) } : {}), ...result }, { kind: 'ppt', id: found.id, title: found.row.title ?? 'Presentation' });
      }
      if (name === 'ppt_import_asset') {
        const source = this.workspaceFile(owner, text(args.path, 'asset path'));
        const contentType = presentationContentType(source.path);
        if (!ASSET_TYPES.has(contentType)) throw new Error(`Unsupported presentation asset type: ${contentType}.`);
        const name = basename(source.path).slice(0, 180) || 'Asset';
        const asset = this.store.putAsset(owner, found.id, source.bytes, contentType, name);
        return this.success({ id: found.id, saved: true, assetId: asset.id, url: asset.url, sizeBytes: asset.sizeBytes, contentType, name, sha256: createHash('sha256').update(source.bytes).digest('hex') }, { kind: 'ppt', id: found.id, title: found.row.title ?? 'Presentation' });
      }
      if (name === 'ppt_export') return this.success(await this.export(owner, found.id, text(args.format, 'export format'), typeof args.variant === 'string' ? args.variant : undefined));
      throw new Error('Unknown presentation operation.');
    } catch (error) { return { isError: true, content: [{ type: 'text', text: message(error) }] }; }
  }
  private async chatRequest(senderId: number, args: Data): Promise<Data> {
    this.assertEnabled();
    const editor = [...this.editors.values()].find(editor => editor.view.webContents.id === senderId);
    if (!editor || this.active.get(this.windowId(editor.window)) !== editor || !editor.view.getVisible() || args.uuid !== editor.id) throw new Error('This presentation is not active in its owning chat.');
    const data = record(args.data), serialized = JSON.stringify(data);
    const isCommentSummon = data.kind === 'comment_summon';
    const maxBytes = isCommentSummon ? 32 * 1024 : 4096;
    if (Buffer.byteLength(serialized) > maxBytes || !['send', 'stage'].includes(String(args.deliver))) throw new Error('Invalid presentation chat request.');
    if (args.deliver === 'send' && args.senderActivated !== true) throw new Error('Sending a presentation request requires a viewer action.');
    let promptText: string;
    if (isCommentSummon) {
      promptText = this.formatCommentSummon(editor.owner, editor.id, data);
    } else {
      const request = typeof data.request === 'string' ? data.request : serialized;
      const selected = typeof data.selectedText === 'string' ? `\n\nSelected content:\n${data.selectedText}` : '';
      promptText = `Presentation ${editor.id}\n\n${request}${selected}`;
    }
    const requestId = randomUUID();
    const result = new Promise<Data>(resolve => { this.openRequests.set(requestId, { windowId: this.windowId(editor.window), resolve, timer: setTimeout(() => { this.openRequests.delete(requestId); resolve({ ok: false, error: 'The chat did not acknowledge the presentation request.' }); }, 60_000) }); });
    const positive = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
    const slide = positive(data.slideNumber) ?? (typeof data.slideIndex === 'number' ? positive(data.slideIndex + 1) : undefined);
    const totalSlides = positive(data.totalSlides);
    const quote = args.deliver === 'stage' ? {
      text: (typeof data.selectedText === 'string' && data.selectedText.trim()) || (typeof data.request === 'string' && data.request.trim()) || promptText,
      source: { kind: 'ppt', presentationId: editor.id, title: typeof data.title === 'string' ? data.title : this.store.get(editor.owner, editor.id).title,
        ...(slide ? { slide } : {}), ...(totalSlides ? { totalSlides } : {}), ...(typeof data.elementLabel === 'string' ? { elementLabel: data.elementLabel } : {}) },
    } : undefined;
    this.options.emit('ppt:chat-request', { ...(quote ? { quote } : {}), requestId, sessionId: editor.owner, id: editor.id, text: promptText, submit: args.deliver === 'send' }, this.windowId(editor.window));
    const outcome = await result;
    if (isCommentSummon && outcome.ok !== true) {
      try {
        if (data.source === 'send_all' || data.threadId === null) {
          this.store.rollbackLastOpenCommentsBatch(editor.owner, editor.id);
        } else if (typeof data.threadId === 'string') {
          this.store.rollbackThreadSummon(editor.owner, editor.id, data.threadId, typeof data.commentId === 'string' ? data.commentId : undefined);
        }
        this.runtime.commentsChanged(editor.owner, editor.id);
      } catch (error) {
        this.log('ppt-comment-rollback-error', { id: editor.id, error: message(error) });
      }
    }
    return outcome;
  }
  async invoke(context: HandlerContext): Promise<Json> {
    if (!['ppt:list', 'ppt:open', 'ppt:panel-show'].includes(context.channel)) return this.performInvoke(context);
    this.assertEnabled();
    const owner = text(record(context.args[0]).sessionId, 'chat');
    if (this.retiring.has(owner)) throw new Error('The presentation chat is closing.');
    const operation = this.performInvoke(context);
    let active = this.operations.get(owner);
    if (!active) this.operations.set(owner, active = new Set());
    active.add(operation);
    try { return await operation; } finally { active.delete(operation); if (!active.size) this.operations.delete(owner); }
  }
  private async performInvoke(context: HandlerContext): Promise<Json> {
    if (context.channel === 'ppt:save-file') { if (context.role !== 'ppt') throw new Error('Only the presentation shell can save an export.'); return this.saveFile(context.senderId, record(context.args[0])); }
    if (context.channel === 'ppt:chat-request') { if (context.role !== 'ppt') throw new Error('Only the presentation shell can request chat input.'); return this.chatRequest(context.senderId, record(context.args[0])); }
    if (context.channel === 'ppt:transport-ready') { if (context.role !== 'ppt') throw new Error('Only the presentation shell can connect.'); return this.transport(context.senderId); }
    if (context.role !== 'main') throw new Error('Only the main window can present slides.');
    const window = this.callerWindow(context.senderId), windowId = window.webContents.id;
    const args = record(context.args[0]);
    if (context.channel === 'ppt:list') return { presentations: this.store.list(text(args.sessionId, 'chat')).map(row => ({ id: row.id, title: row.title })) };
    if (context.channel === 'ppt:open') {
      const found = await this.resolve(text(args.sessionId, 'chat'), args.id), requestId = randomUUID();
      const result = new Promise<Data>(resolve => { this.openRequests.set(requestId, { windowId, resolve, timer: setTimeout(() => { this.openRequests.delete(requestId); resolve({ ok: false, error: 'The PPT panel did not acknowledge opening.' }); }, 60_000) }); });
      this.options.emit('ppt:open-panel', { id: found.id, title: found.row.title ?? 'Presentation', sessionId: String(args.sessionId), requestId }, windowId); return result;
    }
    if (context.channel === 'ppt:open-result' || context.channel === 'ppt:chat-result') { const pending = this.openRequests.get(String(args.requestId)); if (pending) { if (pending.windowId !== windowId) throw new Error('This window does not own the presentation request.'); this.openRequests.delete(String(args.requestId)); clearTimeout(pending.timer); pending.resolve({ ok: args.ok === true, ...(typeof args.error === 'string' ? { error: args.error } : {}) }); } return { ok: true }; }
    if (context.channel === 'ppt:panel-show') {
      const revision = (this.revisions.get(windowId) ?? 0) + 1; this.revisions.set(windowId, revision);
      const bounds = this.rectangle(args.bounds, window), editor = await this.editor(text(args.sessionId, 'chat'), text(args.id, 'presentation id'));
      if (revision !== this.revisions.get(windowId) || this.closed) return { ok: false, error: 'The presentation request is stale.' };
      if (editor.window !== window) {
        const previous = this.windowId(editor.window);
        if (!editor.window.isDestroyed()) editor.window.contentView.removeChildView(editor.view);
        if (this.active.get(previous) === editor) this.active.delete(previous);
        editor.window = window; window.contentView.addChildView(editor.view);
      }
      this.active.get(windowId)?.view.setVisible(false); this.active.set(windowId, editor); this.bounds.set(windowId, record(args.bounds)); editor.view.setBounds(bounds); editor.view.setVisible(true); return { ok: true };
    }
    if (context.channel === 'ppt:panel-set-bounds') { const editor = this.active.get(windowId); if (editor) { this.bounds.set(windowId, record(args.bounds)); editor.view.setBounds(this.rectangle(args.bounds, window)); } return { ok: true }; }
    if (context.channel === 'ppt:panel-hide' || context.channel === 'ppt:panel-close') {
      const revision = (this.revisions.get(windowId) ?? 0) + 1;
      this.revisions.set(windowId, revision);
      const active = this.active.get(windowId);
      if (context.channel === 'ppt:panel-hide' && active && canCaptureNativeViewSnapshot(active.view)) {
        const snapshotDataUrl = await captureNativeViewSnapshot(active.view);
        if (this.revisions.get(windowId) === revision && this.active.get(windowId) === active) active.view.setVisible(false);
        return snapshotDataUrl ? { ok: true, snapshotDataUrl } : { ok: true };
      }
      active?.view.setVisible(false);
      if (context.channel === 'ppt:panel-close') this.active.delete(windowId);
      return { ok: true };
    }
    throw new Error('Unknown presentation channel.');
  }
  async releaseSession(owner: string, options?: { deleted?: boolean }): Promise<void> {
    this.mcp.releaseSession(owner);
    this.retiring.add(owner);
    try {
      await Promise.allSettled([...(this.operations.get(owner) ?? [])]);
      for (const editor of [...this.editors.values()].filter(editor => editor.owner === owner)) {
        if (!options?.deleted && editor.view.getVisible()) continue;
        try { await this.flush(editor); }
        catch (error) { this.log('ppt-release-flush-error', { id: editor.id, error: message(error) }); }
        await this.removeEditor(editor).catch(error => this.log('ppt-release-remove-error', { id: editor.id, error: message(error) }));
      }
      if (![...this.editors.values()].some(editor => editor.owner === owner)) this.runtime.release(owner);
    } finally { this.retiring.delete(owner); }
  }
  private async removeEditor(editor: Editor): Promise<void> {
    if (!editor.window.isDestroyed()) editor.window.contentView.removeChildView(editor.view);
    for (const [id, active] of this.active) if (active === editor) { this.active.delete(id); this.bounds.delete(id); }
    this.editors.delete(this.key(editor.owner, editor.id));
    this.runtime.release(editor.owner, editor.id);
    if (editor.download) { editor.partition.removeListener('will-download', editor.download); editor.download = undefined; }
    if (!editor.view.webContents.isDestroyed()) editor.view.webContents.close({ waitForBeforeUnload: false });
    editor.partition.protocol.unhandle(APP_SCHEME);
    await editor.partition.closeAllConnections();
  }
  private async flush(editor: Editor): Promise<void> {
    await withCloseTimeout(editor.loading.catch(() => {}), 10_000, 'The presentation editor is still loading.').catch(() => {});
    if (editor.failure || editor.view.webContents.isDestroyed()) return;
    if (!this.store.exists(editor.owner, editor.id) || this.store.files(editor.owner, editor.id).length === 0) return;
    const probe = record(await withCloseTimeout(
      editor.view.webContents.executeJavaScript('({ report: window.__klausPresentationReport ?? null, hasController: Boolean(window.__klausPresentationController) })'),
      5_000,
      'The presentation editor did not respond.',
    ).catch(() => ({})));
    if (!probe.report || !probe.hasController) return;
    await withCloseTimeout(
      editor.view.webContents.executeJavaScript("window.__klausPresentationController?.command('save_now')", true),
      10_000,
      'The presentation has not finished saving. Its editor and recovery data were kept.',
    );
    const deadline = Date.now() + 15_000;
    let saved = 0;
    while (Date.now() < deadline && !editor.view.webContents.isDestroyed()) {
      if (!this.store.exists(editor.owner, editor.id)) return;
      const report = record(await withCloseTimeout(
        editor.view.webContents.executeJavaScript('window.__klausPresentationReport ?? null'),
        5_000,
        'The presentation has not finished saving. Its editor and recovery data were kept.',
      ));
      saved = report.saved === 'saved' ? saved + 1 : 0;
      if (saved >= 3) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (editor.view.webContents.isDestroyed() || !this.store.exists(editor.owner, editor.id)) return;
    throw new Error('The presentation has not finished saving. Its editor and recovery data were kept.');
  }
  async prepareToClose(): Promise<void> {
    this.closing = true;
    try {
      await Promise.allSettled([...this.operations.values()].flatMap(active => [...active]));
      for (const editor of this.editors.values()) await this.flush(editor);
    }
    catch (error) { this.closing = false; throw error; }
  }
  abortClosePreparation(): void {
    if (!this.closed) this.closing = false;
  }
  async dispose(force = false): Promise<void> {
    if (this.closed) return;
    if (!this.closing && !force) await this.prepareToClose();
    this.closed = true;
    for (const window of this.windows.values()) {
      if (!window.isDestroyed()) {
        window.removeListener('resize', this.resize);
        if (!window.webContents.isDestroyed()) window.webContents.removeListener('zoom-changed', this.resize);
      }
    }
    this.windows.clear(); this.active.clear(); this.bounds.clear(); this.revisions.clear();
    for (const pending of this.openRequests.values()) { clearTimeout(pending.timer); pending.resolve({ ok: false, error: 'The PPT service closed.' }); } this.openRequests.clear();
    for (const editor of [...this.editors.values()]) {
      if (editor.exportWait) { clearTimeout(editor.exportWait.timer); editor.exportWait.reject(new Error('The PPT service closed.')); }
      await this.removeEditor(editor);
    }
    this.editors.clear();
    this.runtime.release(); await this.mcp.shutdown();
  }
}
