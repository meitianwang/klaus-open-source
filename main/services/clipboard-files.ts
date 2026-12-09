import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface FileClipboardItem {
  readonly types: readonly string[];
  getType(type: string): Promise<unknown>;
}
export type DragClipboardImage = {
  readonly name: string;
  readonly type: string;
  readonly base64: string;
  readonly size: number;
};
export type DragClipboardSnapshot = {
  readonly changeCount: number;
  readonly paths: string[];
  readonly images: DragClipboardImage[];
  readonly text: string;
};
export type DragClipboardResult = Omit<DragClipboardSnapshot, 'changeCount'>;

interface Bytes { readonly size: number; arrayBuffer(): Promise<ArrayBuffer> }
const MAX_BYTES = 2 * 1024 * 1024, MAX_ITEMS = 1024, MAX_PATHS = 4096;
const MAX_DRAG_IMAGE_BYTES = 10 * 1024 * 1024;
const MAC_DRAG_PASTEBOARD_SCRIPT = `
ObjC.import("AppKit");
ObjC.import("Foundation");
function run(argv) {
  const boardName = (!argv.length || argv[0] === "drag") ? $.NSPasteboardNameDrag : $(String(argv[0]));
  const pb = $.NSPasteboard.pasteboardWithName(boardName);
  if (!pb || pb.isNil()) return JSON.stringify({ changeCount: -1, paths: [], images: [], text: "" });
  const changeCount = Number(pb.changeCount);
  const items = pb.pasteboardItems;
  const count = items && !items.isNil() ? Math.min(Number(items.count), 32) : 0;
  const paths = [];
  const images = [];
  const texts = [];
  for (let i = 0; i < count; i++) {
    const it = items.objectAtIndex(i);
    if (!it || it.isNil()) continue;
    let hasFileUrl = false;
    const fileUrlStr = it.stringForType($("public.file-url"));
    if (fileUrlStr && !fileUrlStr.isNil()) {
      const nsUrl = $.NSURL.URLWithString(fileUrlStr);
      if (nsUrl && !nsUrl.isNil() && nsUrl.isFileURL) {
        const filePathUrl = nsUrl.filePathURL;
        const resolved = (filePathUrl && !filePathUrl.isNil()) ? filePathUrl : nsUrl;
        const p = ObjC.unwrap(resolved.path);
        if (typeof p === "string" && p.length > 0) {
          paths.push(p);
          hasFileUrl = true;
        }
      }
    }
    if (hasFileUrl) continue;
    let imgData = it.dataForType($("public.png"));
    let mime = "image/png", ext = "png";
    if (!imgData || imgData.isNil()) {
      const jpg = it.dataForType($("public.jpeg"));
      if (jpg && !jpg.isNil()) {
        imgData = jpg; mime = "image/jpeg"; ext = "jpg";
      }
    }
    if (!imgData || imgData.isNil()) {
      const tiff = it.dataForType($("public.tiff"));
      if (tiff && !tiff.isNil() && Number(tiff.length) <= 40 * 1024 * 1024) {
        const rep = $.NSBitmapImageRep.imageRepWithData(tiff);
        if (rep && !rep.isNil()) {
          imgData = rep.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary);
        }
      }
    }
    if (imgData && !imgData.isNil()) {
      const byteLen = Number(imgData.length);
      if (byteLen > 0 && byteLen <= ${MAX_DRAG_IMAGE_BYTES}) {
        const b64 = ObjC.unwrap(imgData.base64EncodedStringWithOptions(0));
        if (typeof b64 === "string" && b64.length > 0) {
          images.push({ name: "dropped-image-" + (images.length + 1) + "." + ext, type: mime, base64: b64, size: byteLen });
          continue;
        }
      }
    }
    const plain = it.stringForType($("public.utf8-plain-text"));
    if (plain && !plain.isNil()) {
      const unwrapped = ObjC.unwrap(plain);
      if (typeof unwrapped === "string" && unwrapped.trim()) texts.push(unwrapped);
    }
  }
  return JSON.stringify({ changeCount, paths, images, text: texts.join("\\n") });
}
`;

export async function readMacDragPasteboard(pasteboardName = 'drag'): Promise<DragClipboardSnapshot> {
  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', MAC_DRAG_PASTEBOARD_SCRIPT, pasteboardName], {
    timeout: 4000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const parsed = JSON.parse(stdout.trim() || '{}') as Partial<DragClipboardSnapshot>;
  const changeCount = typeof parsed.changeCount === 'number' && Number.isFinite(parsed.changeCount) ? parsed.changeCount : -1;
  const paths = Array.isArray(parsed.paths) ? parsed.paths.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
  const images = Array.isArray(parsed.images)
    ? parsed.images.filter((img): img is DragClipboardImage =>
      !!img && typeof img.name === 'string' && typeof img.type === 'string'
      && typeof img.base64 === 'string' && img.base64.length > 0
      && typeof img.size === 'number' && img.size > 0 && img.size <= MAX_DRAG_IMAGE_BYTES)
    : [];
  const text = typeof parsed.text === 'string' ? parsed.text : '';
  return { changeCount, paths, images, text };
}

/** Electron 44 maps native copied-file lists to text/uri-list on all three platforms. */
export function clipboardPaths(text: string, platform: NodeJS.Platform = process.platform): string[] {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('clipboard-file-list-too-large');
  const result = new Map<string, string>();
  for (let line of text.split(/[\r\n\0]+/)) {
    line = line.trim();
    if (!line || line.startsWith('#') || line === 'copy' || line === 'cut') continue;
    if (line.length >= 2 && ['"', "'"].includes(line[0]!) && line.at(-1) === line[0]) line = line.slice(1, -1);
    let path: string;
    try {
      if (/^file:\/\//i.test(line)) {
        const url = new URL(line);
        // A paste must not cause network-share access or authenticate to a remote host.
        if (url.hostname && url.hostname.toLowerCase() !== 'localhost' || url.username || url.password || url.search || url.hash) continue;
        path = fileURLToPath(url, { windows: platform === 'win32' });
      } else if (platform === 'win32' ? /^[a-z]:[\\/]/i.test(line) : line.startsWith('/')) path = line;
      else continue;
      if (path.includes('\0') || path.length > 32768) continue;
      if (platform === 'win32') {
        if (!/^[a-z]:[\\/]/i.test(path) || path.slice(2).includes(':')) continue;
        path = win32.normalize(path);
      } else path = posix.normalize(path);
      const key = platform === 'win32' ? path.toLowerCase() : path;
      if (!result.has(key)) result.set(key, path);
      if (result.size > MAX_PATHS) throw new Error('clipboard-file-count-exceeded');
    } catch (error) {
      if (error instanceof Error && error.message === 'clipboard-file-count-exceeded') throw error;
      // Invalid or non-local file URLs do not become filesystem paths.
    }
  }
  return [...result.values()];
}

function fileFormat(type: string): boolean {
  if (type === 'text/uri-list' || type === 'x-special/gnome-copied-files') return true;
  const raw = /^electron application\/osclipboard;format="([^"]+)"$/.exec(type)?.[1]?.toLowerCase();
  return raw === 'public.file-url' || raw === 'public.url' || raw === 'nsurlpboardtype';
}

/** Read only file formats; ordinary text, images and bookmark payloads are never opened. */
export class ClipboardFiles {
  private active: Promise<string[]> | undefined;
  private activeDrag: Promise<DragClipboardResult> | undefined;
  private lastConsumedDragChangeCount: number | null = null;
  private closing = false;
  constructor(private readonly deps: {
    read(): Promise<readonly FileClipboardItem[]>;
    platform?: NodeJS.Platform;
    isFile?(path: string): Promise<boolean>;
    readDragPasteboard?(): Promise<DragClipboardSnapshot>;
  }) {}

  read(): Promise<string[]> {
    if (this.closing) return Promise.reject(new Error('clipboard-service-closed'));
    // Coalesce concurrent IPC calls instead of accumulating native clipboard requests.
    if (this.active) return this.active;
    const done = this.collect().then(paths => {
      if (this.closing) throw new Error('clipboard-service-closed');
      return paths;
    }).finally(() => { if (this.active === done) this.active = undefined; });
    this.active = done; return done;
  }

  readDrag(): Promise<DragClipboardResult> {
    if (this.closing) return Promise.reject(new Error('clipboard-service-closed'));
    if (this.activeDrag) return this.activeDrag;
    const done = this.collectDrag().then(result => {
      if (this.closing) throw new Error('clipboard-service-closed');
      return result;
    }).finally(() => { if (this.activeDrag === done) this.activeDrag = undefined; });
    this.activeDrag = done;
    return done;
  }

  private async collectDrag(): Promise<DragClipboardResult> {
    const platform = this.deps.platform ?? process.platform;
    const reader = this.deps.readDragPasteboard ?? (platform === 'darwin' ? () => readMacDragPasteboard('drag') : undefined);
    if (!reader) return { paths: [], images: [], text: '' };
    let snapshot: DragClipboardSnapshot;
    try {
      snapshot = await reader();
    } catch {
      return { paths: [], images: [], text: '' };
    }
    if (this.closing) throw new Error('clipboard-service-closed');
    if (snapshot.changeCount < 0 || snapshot.changeCount === this.lastConsumedDragChangeCount) {
      return { paths: [], images: [], text: '' };
    }
    this.lastConsumedDragChangeCount = snapshot.changeCount;
    const normalizedCandidates = snapshot.paths.length
      ? clipboardPaths(snapshot.paths.join('\n'), platform)
      : [];
    const isFile = this.deps.isFile ?? (async (path: string) => (await stat(path)).isFile());
    const validPaths: string[] = [];
    for (let offset = 0; offset < normalizedCandidates.length; offset += 16) {
      if (this.closing) throw new Error('clipboard-service-closed');
      const part = normalizedCandidates.slice(offset, offset + 16);
      const accepted = await Promise.all(part.map(path => isFile(path).catch(() => false)));
      part.forEach((path, index) => { if (accepted[index]) validPaths.push(path); });
    }
    return {
      paths: validPaths,
      images: snapshot.images.slice(0, 20),
      text: validPaths.length === 0 && snapshot.images.length === 0 ? snapshot.text.slice(0, MAX_BYTES) : '',
    };
  }
  private async collect(): Promise<string[]> {
    const items = await this.deps.read();
    if (this.closing) throw new Error('clipboard-service-closed');
    if (items.length > MAX_ITEMS) throw new Error('clipboard-file-count-exceeded');
    const candidates = new Map<string, string>(), platform = this.deps.platform ?? process.platform;
    let total = 0;
    for (const item of items) {
      if (item.types.length > 128) throw new Error('clipboard-format-count-exceeded');
      // The standard format already includes every native copied file in the item.
      const types = item.types.includes('text/uri-list') ? ['text/uri-list'] : item.types.filter(fileFormat);
      for (const type of types) {
        if (this.closing) throw new Error('clipboard-service-closed');
        const payload = await item.getType(type) as Partial<Bytes> | null;
        if (!payload || !Number.isSafeInteger(payload.size) || payload.size! < 0 || typeof payload.arrayBuffer !== 'function') throw new Error('clipboard-file-format-invalid');
        total += payload.size!;
        if (total > MAX_BYTES) throw new Error('clipboard-file-list-too-large');
        const bytes = await payload.arrayBuffer();
        if (bytes.byteLength !== payload.size) throw new Error('clipboard-file-format-invalid');
        for (const path of clipboardPaths(Buffer.from(bytes).toString('utf8'), platform)) {
          candidates.set(platform === 'win32' ? path.toLowerCase() : path, path);
          if (candidates.size > MAX_PATHS) throw new Error('clipboard-file-count-exceeded');
        }
      }
    }
    const paths: string[] = [];
    const isFile = this.deps.isFile ?? (async (path: string) => (await stat(path)).isFile());
    // Bound filesystem concurrency and preserve the source order.
    const list = [...candidates.values()];
    for (let offset = 0; offset < list.length; offset += 16) {
      if (this.closing) throw new Error('clipboard-service-closed');
      const part = list.slice(offset, offset + 16);
      const accepted = await Promise.all(part.map(path => isFile(path).catch(() => false)));
      part.forEach((path, index) => { if (accepted[index]) paths.push(path); });
    }
    return paths;
  }
  async close(deadlineMs = 5000): Promise<void> {
    this.closing = true;
    const pending = [this.active, this.activeDrag].filter(Boolean);
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([Promise.allSettled(pending), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Clipboard access did not finish before the shutdown deadline')), deadlineMs);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }
}
