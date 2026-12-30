import { mediaInputMime, MEDIA_INPUT_FILE_LIMIT } from '../../shared/media-input';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, lstat, mkdir, open, realpath, rename, rm, stat as fsStat, writeFile, type FileHandle } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Json } from '../ipc/contract';
import { BINARY_KEY, decodeBinary } from '../ipc/binary';
import { IpcHandlerError } from '../ipc/registry';
import { expandHomePrefix } from '../paths';
import { isSpecialWindowsPath } from './windows-file-target';
import { managedPath } from './extensions/file-store';
import { object, string, type JsonObject } from './service-types';
import type { WorkspaceStore } from './workspaces';

const execFileAsync = promisify(execFile);
const nodeRequire = createRequire(__filename);

export const IMAGE_UPLOAD_LIMIT = 10 * 1024 * 1024;
export const FILE_UPLOAD_LIMIT = 45 * 1024 * 1024;
const INLINE_TOTAL_LIMIT = 45 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };
const IMAGE_ALIASES: Record<string, string> = { 'image/jpg': 'image/jpeg', 'image/x-png': 'image/png' };
const TRANSCODABLE_IMAGE_TYPES: Record<string, string> = {
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  heic: 'image/heic',
  heif: 'image/heif',
};
const TRANSCODABLE_IMAGE_ALIASES: Record<string, string> = {
  'image/x-ms-bmp': 'image/bmp',
};
const CONTAINER_IMAGE_EXTENSIONS = new Set(['pic', 'pic_hd']);
const TEXT_EXTENSIONS = new Set('md markdown txt log json jsonl csv tsv xml html htm js ts tsx jsx py rs java c cpp h yaml yml toml sh css'.split(' '));
const mimeBase = (mime: string): string => mime.split(';', 1)[0]!.trim().toLowerCase();
const extension = (name: string): string => extname(name.split(/[/\\]/).at(-1) ?? '').slice(1).toLowerCase();
const imageMime = (mime: string): string | undefined => IMAGE_ALIASES[mime] ?? (Object.values(IMAGE_TYPES).includes(mime) ? mime : undefined);
const transcodableImageMime = (mime: string): string | undefined =>
  TRANSCODABLE_IMAGE_ALIASES[mime] ?? (Object.values(TRANSCODABLE_IMAGE_TYPES).includes(mime) ? mime : undefined);

interface DetectedRasterFormat {
  readonly mime: string;
  readonly ext: string;
  readonly transcode: boolean;
}

export function detectRasterMagic(header: Uint8Array): DetectedRasterFormat | undefined {
  if (header.length >= 8
      && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
      && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return { mime: 'image/png', ext: 'png', transcode: false };
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg', transcode: false };
  }
  if (header.length >= 6
      && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38
      && (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
    return { mime: 'image/gif', ext: 'gif', transcode: false };
  }
  if (header.length >= 12
      && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46
      && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
    return { mime: 'image/webp', ext: 'webp', transcode: false };
  }
  if (header.length >= 2 && header[0] === 0x42 && header[1] === 0x4d) {
    return { mime: 'image/bmp', ext: 'bmp', transcode: true };
  }
  if (header.length >= 4
      && ((header[0] === 0x49 && header[1] === 0x49 && header[2] === 0x2a && header[3] === 0x00)
        || (header[0] === 0x4d && header[1] === 0x4d && header[2] === 0x00 && header[3] === 0x2a))) {
    return { mime: 'image/tiff', ext: 'tiff', transcode: true };
  }
  if (header.length >= 12
      && header[4] === 0x66 && header[5] === 0x74 && header[6] === 0x79 && header[7] === 0x70) {
    const brand = Buffer.from(header.subarray(8, 12)).toString('ascii').toLowerCase();
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return { mime: 'image/heic', ext: 'heic', transcode: true };
    }
  }
  return undefined;
}

function replaceExtensionWith(name: string, nextExt: string): string {
  const base = basename(name) || 'image';
  const dot = base.lastIndexOf('.');
  const stem = dot > 0 ? base.slice(0, dot) : base;
  return `${stem}.${nextExt}`;
}

async function transcodeRasterToPng(sourcePath: string, outputPngPath: string): Promise<void> {
  try {
    const electron = nodeRequire('electron') as { nativeImage?: { createFromPath(path: string): { isEmpty(): boolean; toPNG(): Buffer } } };
    if (electron && typeof electron === 'object' && electron.nativeImage?.createFromPath) {
      const decoded = electron.nativeImage.createFromPath(sourcePath);
      if (!decoded.isEmpty()) {
        const pngBytes = decoded.toPNG();
        if (pngBytes.length > 0) {
          await writeFile(outputPngPath, pngBytes, { mode: 0o600 });
          return;
        }
      }
    }
  } catch {
    // Electron nativeImage is unavailable under bare Node test runners or lacks codec support (e.g. HEIC).
  }
  if (process.platform === 'darwin') {
    await execFileAsync('/usr/bin/sips', ['-s', 'format', 'png', sourcePath, '--out', outputPngPath], {
      timeout: 15_000,
    });
    await chmod(outputPngPath, 0o600);
    return;
  }
  throw new IpcHandlerError('UNSUPPORTED_ATTACHMENT', 'Unable to transcode raster image format to PNG');
}

export function uploadMime(name: string, declared = ''): string {
  const type = mimeBase(declared);
  if (type && type !== 'application/octet-stream') return TRANSCODABLE_IMAGE_ALIASES[type] ?? type;
  const ext = extension(name);
  if (type) return IMAGE_TYPES[ext] ?? TRANSCODABLE_IMAGE_TYPES[ext] ?? type;
  return IMAGE_TYPES[ext] ?? TRANSCODABLE_IMAGE_TYPES[ext] ?? ({ svg: 'image/svg+xml', pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain', log: 'text/plain',
    json: 'application/json', csv: 'text/csv', html: 'text/html', htm: 'text/html', xml: 'application/xml' } as Record<string, string>)[ext] ?? 'application/octet-stream';
}
export function uploadLimit(name: string, mime: string): number {
  const type = mimeBase(mime);
  return (type
    ? (imageMime(type) ?? transcodableImageMime(type))
    : (IMAGE_TYPES[extension(name)] ?? TRANSCODABLE_IMAGE_TYPES[extension(name)]))
    ? IMAGE_UPLOAD_LIMIT
    : FILE_UPLOAD_LIMIT;
}
function textLike(name: string, mime: string): boolean {
  const type = mimeBase(mime);
  return type.startsWith('text/') || ['application/json', 'application/xml'].includes(type) || TEXT_EXTENSIONS.has(extension(name));
}
function countLines(bytes: Uint8Array, previous: number): number {
  for (const byte of bytes) if (byte === 10) previous++;
  return previous;
}
function localPath(value: unknown, baseDir?: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /^[a-z][a-z0-9+.-]*:\/\//i.test(value)) throw new IpcHandlerError('BAD_REQUEST', 'A local file path is required');
  const path = expandHomePrefix(value.trim(), homedir())!;
  if (process.platform === 'win32' && (isSpecialWindowsPath(path) || (baseDir && isSpecialWindowsPath(baseDir)))) {
    throw new IpcHandlerError('BAD_REQUEST', 'A local file path is required');
  }
  return resolve(baseDir ?? process.cwd(), path);
}
async function regularFile(path: string): Promise<FileHandle> {
  const file = await open(await realpath(path), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try { if (!(await file.stat()).isFile()) throw new Error('not_file'); return file; }
  catch (error) { await file.close(); throw error; }
}
async function readInline(path: string, limit: number): Promise<Buffer> {
  const file = await regularFile(path);
  try {
    const before = await file.stat();
    if (!before.size || before.size > limit) throw new Error(`Attachment must contain 1 to ${limit} bytes`);
    const chunks: Buffer[] = []; let size = 0;
    while (size <= limit) {
      const chunk = Buffer.alloc(Math.min(256 * 1024, limit + 1 - size));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break; size += bytesRead; chunks.push(chunk.subarray(0, bytesRead));
    }
    const after = await file.stat();
    if (size > limit || before.size !== size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('Attachment changed while being read');
    return Buffer.concat(chunks, size);
  } finally { await file.close(); }
}

/** A single invalid attachment rejects the entire message before any turn is submitted. */
export async function buildMessageInput(text: string, media: Json[], mediaInputMimeTypes: readonly string[] = []): Promise<Json> {
  if (Buffer.byteLength(text) > 1024 * 1024) throw new IpcHandlerError('BAD_REQUEST', 'The message is too large');
  if (!media.length) return text;
  if (media.length > 20) throw new IpcHandlerError('UNSUPPORTED_ATTACHMENT', 'At most 20 inline attachments are supported');
  const parts: Json[] = text ? [{ type: 'text', text }] : [];
  let total = 0;
  for (const item of media) {
    const file = object(item), name = string(file.name) || string(file.fileName) || basename(string(file.path)) || 'attachment';
    try {
      const declaredMedia = mediaInputMime(name, string(file.mimeType) || string(file.type));
      if (file.type === 'media') {
        if (!declaredMedia) throw new Error('Invalid audio or video MIME type');
        // The path reference stays in the request when this model cannot consume the bytes,
        // or when a referenced local media file exceeds the inline wire budget.
        if (!mediaInputMimeTypes.includes(declaredMedia)) continue;
        const resolved = localPath(file.path), budget = Math.min(MEDIA_INPUT_FILE_LIMIT, INLINE_TOTAL_LIMIT - total);
        const rawPath = string(file.path);
        if (rawPath && text.includes(rawPath)) {
          const source = await regularFile(resolved);
          const size = await source.stat().then(info => info.size).finally(() => source.close());
          if (size > budget) continue;
        }
        const bytes = await readInline(resolved, budget);
        total += bytes.length;
        parts.push({ type: 'media', base64: bytes.toString('base64'), mimeType: declaredMedia, filename: name });
        continue;
      }
      const declared = mimeBase(string(file.mimeType) || string(file.type)), ext = extension(name);
      const pdf = declared === 'application/pdf' || ext === 'pdf', mime = pdf ? 'application/pdf' : imageMime(declared) ?? IMAGE_TYPES[ext];
      if (!mime) throw new Error('Use JPEG, PNG, GIF, WebP or PDF for inline content; attach other files as path references');
      const rawInlineBase64 = !string(file.path) && !pdf && typeof file.inlineBase64 === 'string' ? file.inlineBase64.trim() : '';
      if (rawInlineBase64) {
        if (!/^[A-Za-z0-9+/]+=*$/.test(rawInlineBase64) || rawInlineBase64.length % 4 !== 0) {
          throw new Error('Invalid inline image base64 payload');
        }
        const decodedSize = Buffer.byteLength(rawInlineBase64, 'base64');
        const budget = Math.min(25 * 1024 * 1024, INLINE_TOTAL_LIMIT - total);
        if (decodedSize <= 0) throw new Error('Inline image attachment is empty');
        if (decodedSize > budget) throw new Error('Inline image attachment exceeds size limit');
        total += decodedSize;
        parts.push({ type: 'image', base64: rawInlineBase64, mimeType: mime });
        continue;
      }
      const bytes = await readInline(localPath(file.path), Math.min(pdf ? 20 * 1024 * 1024 : 25 * 1024 * 1024, INLINE_TOTAL_LIMIT - total));
      total += bytes.length;
      parts.push({ type: pdf ? 'document' : 'image', base64: bytes.toString('base64'), mimeType: mime, ...(pdf ? { filename: name } : {}) });
    } catch (error) { throw new IpcHandlerError('UNSUPPORTED_ATTACHMENT', `Cannot attach ${name}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return parts.length === (text ? 1 : 0) ? text : parts;
}

export interface StagedDelegationAttachment { path: string; name: string; mimeType: string; size: number }

export function delegatedInlineMediaDescriptor(file: { path: string; name: string; mimeType?: string; size?: number }): JsonObject | null {
  const mime = uploadMime(file.name, file.mimeType), size = file.size ?? 0;
  const image = imageMime(mime), fields = { path: file.path, name: file.name };
  if (image) return size <= IMAGE_UPLOAD_LIMIT ? { type: 'image', ...fields, mimeType: image } : null;
  if (mime === 'application/pdf' || extension(file.name) === 'pdf') return size <= 20 * 1024 * 1024 ? { type: 'document', ...fields, mimeType: 'application/pdf' } : null;
  const nativeMedia = mediaInputMime(file.name, file.mimeType ?? '');
  return nativeMedia && size <= MEDIA_INPUT_FILE_LIMIT ? { type: 'media', ...fields, mimeType: nativeMedia } : null;
}

/** Upload caches are host-owned, bounded and only published after a complete write. */
export class AttachmentService {
  private closed = false;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly uploadedMetadata = new Map<string, { name: string; mimeType: string }>();
  constructor(private readonly workspaces: WorkspaceStore) {}
  private run<T>(paths: string[], operation: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new IpcHandlerError('SERVICE_CLOSED', 'Attachment service is closed'));
    if (this.pending.size >= 4) return Promise.reject(new IpcHandlerError('BUSY', 'Too many attachment operations are in progress'));
    const pending = this.workspaces.withDirectoryOperation(async () => [...paths, join(this.workspaces.configRoot, 'uploads')], operation);
    this.pending.add(pending); return pending.finally(() => { this.pending.delete(pending); });
  }
  private async rememberUpload(path: string, name: string, mimeType: string): Promise<void> {
    const canonical = await realpath(path).catch(() => undefined);
    for (const key of new Set([resolve(path), canonical])) {
      if (!key) continue;
      this.uploadedMetadata.set(key, { name, mimeType });
      if (this.uploadedMetadata.size > 1024) this.uploadedMetadata.delete(this.uploadedMetadata.keys().next().value!);
    }
  }
  stageDelegatedFile(rawPath: string, baseDir?: string): Promise<StagedDelegationAttachment> {
    const resolved = localPath(rawPath, baseDir);
    return this.run([resolved], async () => {
      const canonical = await realpath(resolved);
      const root = await realpath(join(this.workspaces.configRoot, 'uploads')).catch(() => '');
      const reuse = !!root && resolve(root, basename(canonical)) === canonical;
      const metadata = reuse ? this.uploadedMetadata.get(canonical) ?? this.uploadedMetadata.get(resolved) : undefined;
      const name = metadata?.name ?? basename(resolved), mimeType = metadata?.mimeType ?? uploadMime(name);
      const source = await regularFile(canonical);
      try {
        const { size } = await source.stat(), limit = uploadLimit(name, mimeType);
        if (size < 1 || size > limit) throw new Error(`Attachment must contain 1 to ${limit} bytes`);
        if (reuse) return { path: canonical, name, mimeType, size };
        const stored = await this.store(name, mimeType, source);
        return { path: string(stored.path), name, mimeType, size: Number(stored.size) };
      } finally { await source.close(); }
    });
  }
  verifyUploadedAttachment(rawPath: string, rawName: string, declaredMime = ''): Promise<StagedDelegationAttachment> {
    const resolved = localPath(rawPath);
    return this.run([resolved], async () => {
      const dir = await managedPath(this.workspaces.configRoot, 'uploads', true);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const root = await realpath(dir), canonical = await realpath(resolved);
      if (resolve(root, basename(canonical)) !== canonical) throw new Error('Attachment is not in the uploads directory');
      const name = basename(rawName.trim()) || basename(canonical), mimeType = uploadMime(name, declaredMime);
      const source = await regularFile(canonical);
      try {
        const { size } = await source.stat(), limit = uploadLimit(name, mimeType);
        if (size < 1 || size > limit) throw new Error(`Attachment must contain 1 to ${limit} bytes`);
        await this.rememberUpload(canonical, name, mimeType);
        return { path: canonical, name, mimeType, size };
      } finally { await source.close(); }
    });
  }
  input(text: string, media: Json[], mediaInputMimeTypes: readonly string[] = []): Promise<Json> {
    const diskPaths = media.flatMap(value => {
      const item = object(value);
      if (!string(item.path) && typeof item.inlineBase64 === 'string' && item.inlineBase64.trim()) return [];
      return [localPath(item.path)];
    });
    return this.run(diskPaths, () => buildMessageInput(text, media, mediaInputMimeTypes));
  }
  async answerAttachments(groups: JsonObject): Promise<JsonObject> {
    const entries = Object.entries(groups);
    if (entries.length > 4 || entries.some(([, files]) => !Array.isArray(files))) throw new IpcHandlerError('BAD_REQUEST', 'Invalid question attachments');
    const files = entries.flatMap(([question, rows]) => (rows as Json[]).map(value => ({ question, file: object(value) })));
    if (files.length > 20) throw new IpcHandlerError('BAD_REQUEST', 'At most 20 question attachments are supported');
    const paths = files.map(({ file }) => localPath(file.path));
    return this.run(paths, async () => {
      const root = await realpath(join(this.workspaces.configRoot, 'uploads'));
      const images: Array<{ question: string; file: JsonObject }> = [];
      for (const { question, file } of files) {
        const path = await realpath(localPath(file.path));
        if (resolve(root, basename(path)) !== path) throw new IpcHandlerError('BAD_REQUEST', 'Question attachments must be uploaded first');
        const name = string(file.name) || basename(path), declared = mimeBase(string(file.type) || string(file.mimeType));
        const mime = imageMime(uploadMime(name, declared));
        const source = await regularFile(path);
        try {
          const size = (await source.stat()).size;
          if (size > (mime ? IMAGE_UPLOAD_LIMIT : FILE_UPLOAD_LIMIT)) throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
        } finally { await source.close(); }
        if (mime) images.push({ question, file: { path, name, mimeType: mime } });
      }
      if (!images.length) return {};
      const parts = await buildMessageInput('', images.map(row => row.file)) as Json[];
      return Object.fromEntries(entries.flatMap(([question]) => {
        const media = images.flatMap((row, index) => row.question === question ? [parts[index]!] : []);
        return media.length ? [[question, media]] : [];
      }));
    });
  }
  private async store(name: string, mime: string, source: Uint8Array | FileHandle): Promise<JsonObject> {
    const limit = uploadLimit(name, mime), dir = await managedPath(this.workspaces.configRoot, 'uploads', true);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const id = randomUUID(), ext = extension(name), fallback = Object.entries(IMAGE_TYPES).find(([, type]) => type === imageMime(mimeBase(mime)))?.[0] ?? (mimeBase(mime) === 'application/pdf' ? 'pdf' : '');
    const suffix = /^[\p{L}\p{N}_-]{1,24}$/u.test(ext) ? '.' + ext : fallback ? '.' + fallback : '';
    const path = join(dir, id + suffix), temporary = join(dir, '.' + id + '.tmp'), pngTemporary = join(dir, '.' + id + '.png.tmp'), output = await open(temporary, 'wx', 0o600);
    let size = 0, lines = 0, last: number | undefined;
    const header = Buffer.alloc(32);
    let headerFilled = 0;
    const textual = textLike(name, mime);
    try {
      const before = source instanceof Uint8Array ? undefined : await source.stat();
      if (before && before.size > limit) throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
      let offset = 0;
      while (true) {
        let bytes: Uint8Array;
        if (source instanceof Uint8Array) {
          bytes = source.subarray(offset, offset + 256 * 1024); offset += bytes.length;
        } else {
          const chunk = Buffer.alloc(256 * 1024), result = await source.read(chunk, 0, chunk.length, null);
          bytes = chunk.subarray(0, result.bytesRead);
        }
        if (!bytes.length) break;
        if (headerFilled < header.length) {
          const take = Math.min(header.length - headerFilled, bytes.length);
          header.set(bytes.subarray(0, take), headerFilled);
          headerFilled += take;
        }
        size += bytes.length; if (size > limit) throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
        if (textual) lines = countLines(bytes, lines); last = bytes.at(-1);
        await output.writeFile(bytes);
      }
      if (before && !(source instanceof Uint8Array)) {
        const after = await source.stat();
        if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new IpcHandlerError('UPLOAD_CHANGED', 'The source file changed while uploading');
      }
      await output.sync(); await output.close();
      const baseMime = mimeBase(mime);
      const magic = detectRasterMagic(header.subarray(0, headerFilled));
      const declaredTranscodable = Boolean(transcodableImageMime(baseMime) || TRANSCODABLE_IMAGE_TYPES[ext]);
      const isContainerCandidate = CONTAINER_IMAGE_EXTENSIONS.has(ext) && (!baseMime || baseMime === 'application/octet-stream');
      if (declaredTranscodable || (isContainerCandidate && magic?.transcode)) {
        if (size < 1) throw new IpcHandlerError('UNSUPPORTED_ATTACHMENT', 'Empty raster image cannot be transcoded');
        await transcodeRasterToPng(temporary, pngTemporary);
        const pngInfo = await fsStat(pngTemporary);
        if (pngInfo.size < 1 || pngInfo.size > IMAGE_UPLOAD_LIMIT) {
          throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
        }
        const pngPath = join(dir, id + '.png');
        const pngName = replaceExtensionWith(name, 'png');
        await rename(pngTemporary, pngPath);
        await rm(temporary, { force: true });
        await this.rememberUpload(pngPath, pngName, 'image/png');
        return { path: pngPath, id, name: pngName, type: 'image/png', size: pngInfo.size, lineCount: null };
      }
      if (isContainerCandidate && magic && !magic.transcode) {
        if (size > IMAGE_UPLOAD_LIMIT) throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
        const promotedPath = join(dir, `${id}.${magic.ext}`);
        const promotedName = replaceExtensionWith(name, magic.ext);
        await rename(temporary, promotedPath);
        await this.rememberUpload(promotedPath, promotedName, magic.mime);
        return { path: promotedPath, id, name: promotedName, type: magic.mime, size, lineCount: null };
      }
      await rename(temporary, path);
      await this.rememberUpload(path, name, mime);
      return { path, id, name, type: mime, size, lineCount: textual ? size ? lines + (last === 10 ? 0 : 1) : 0 : null };
    } finally { await output.close(); await rm(temporary, { force: true }); await rm(pngTemporary, { force: true }); }
  }
  upload(payload: JsonObject): Promise<Json> {
    const name = string(payload.name) || 'upload', mime = uploadMime(name, string(payload.type)), limit = uploadLimit(name, mime);
    if (name.length > 1024 || mime.length > 256) throw new IpcHandlerError('BAD_REQUEST', 'Invalid attachment name or MIME type');
    const value = payload.buffer, encoded = typeof value === 'string' ? value : object(value)[BINARY_KEY];
    if (typeof encoded === 'string' && encoded.length > Math.ceil(limit / 3) * 4 || Array.isArray(value) && value.length > limit) throw new IpcHandlerError('UPLOAD_TOO_LARGE', 'file_too_large');
    return this.run([], async () => {
      const bytes = decodeBinary(value, limit);
      if (!bytes) throw new IpcHandlerError('BAD_REQUEST', 'A valid binary buffer within the upload limit is required');
      return this.store(name, mime, bytes);
    });
  }
  private async referencePath(path: string): Promise<JsonObject> {
    const canonical = await realpath(path), info = await lstat(canonical);
    const name = basename(path) || basename(canonical) || 'attachment';
    if (info.isDirectory()) {
      return { path: /[/\\]$/.test(path) ? path : `${path}/`, name, type: 'inode/directory', size: 0, lineCount: null };
    }
    if (!info.isFile()) throw new Error('not_file');
    const mime = uploadMime(name), base = mimeBase(mime), ext = extension(name);
    if (imageMime(base) || transcodableImageMime(base)) {
      const source = await regularFile(path);
      try { return await this.store(name, mime, source); }
      finally { await source.close(); }
    }
    if (CONTAINER_IMAGE_EXTENSIONS.has(ext) && info.size >= 3 && info.size <= IMAGE_UPLOAD_LIMIT) {
      const probe = await regularFile(path);
      let isMagicRaster = false;
      try {
        const header = Buffer.alloc(32);
        const { bytesRead } = await probe.read(header, 0, header.length, 0);
        isMagicRaster = Boolean(detectRasterMagic(header.subarray(0, bytesRead)));
      } finally {
        await probe.close();
      }
      if (isMagicRaster) {
        const source = await regularFile(path);
        try { return await this.store(name, mime, source); }
        finally { await source.close(); }
      }
    }
    let lineCount: number | null = null;
    if (textLike(name, mime) && info.size <= 256 * 1024) {
      if (info.size === 0) lineCount = 0;
      else {
        const source = await regularFile(path);
        try {
          const buf = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < buf.length) {
            const { bytesRead } = await source.read(buf, offset, buf.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          const bytes = buf.subarray(0, offset);
          lineCount = bytes.length ? countLines(bytes, 0) + (bytes.at(-1) === 10 ? 0 : 1) : 0;
        } finally { await source.close(); }
      }
    }
    return { path, name, type: mime, size: info.size, lineCount };
  }
  async uploadPath(payload: JsonObject): Promise<Json> {
    try {
      const path = localPath(payload.path);
      return await this.run([path], async () => {
        if (payload.reference === true) return { ok: true, ...await this.referencePath(path) };
        const source = await regularFile(path);
        try { return { ok: true, ...await this.store(basename(path), uploadMime(path), source) }; }
        finally { await source.close(); }
      });
    } catch (error) { return { ok: false, error: error instanceof IpcHandlerError && error.code === 'UPLOAD_TOO_LARGE' ? 'file_too_large' : error instanceof Error ? error.message : String(error) }; }
  }
  async close(): Promise<void> { this.closed = true; await Promise.allSettled([...this.pending]); }
}
