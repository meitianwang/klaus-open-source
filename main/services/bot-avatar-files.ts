import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { IpcHandlerError } from '../ipc/registry';
import {
  BOT_AVATAR_FILENAMES,
  MAX_BOT_AVATAR_BYTES,
  botAvatarMimeForFilename,
  isSafeBotAvatarFilename,
  parseBotAvatarDataUrl,
  type BotAvatarFilename,
  type BotAvatarMime,
} from '../../shared/bots';

export interface AvatarDataCacheEntry {
  filename: BotAvatarFilename;
  mtimeMs: number;
  size: number;
  dataUrl: string;
}

export interface DecodedBotAvatar {
  filename: BotAvatarFilename;
  mime: BotAvatarMime;
  bytes: Buffer;
}

function atomicWriteBytes(filePath: string, bytes: Buffer): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, filePath);
}

export function hasValidBotAvatarMagicBytes(bytes: Buffer, mime: BotAvatarMime): boolean {
  if (mime === 'image/png') {
    return (
      bytes.length >= 8
      && bytes[0] === 0x89
      && bytes[1] === 0x50
      && bytes[2] === 0x4e
      && bytes[3] === 0x47
      && bytes[4] === 0x0d
      && bytes[5] === 0x0a
      && bytes[6] === 0x1a
      && bytes[7] === 0x0a
    );
  }
  if (mime === 'image/webp') {
    return (
      bytes.length >= 12
      && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
      && bytes.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (mime === 'image/jpeg') {
    return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  }
  if (mime === 'image/gif') {
    if (bytes.length < 6) return false;
    const header = bytes.subarray(0, 6).toString('ascii');
    return header === 'GIF87a' || header === 'GIF89a';
  }
  return false;
}

export function decodeValidatedBotAvatarDataUrl(rawDataUrl: unknown): DecodedBotAvatar {
  const parsed = parseBotAvatarDataUrl(rawDataUrl);
  if (!parsed) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Invalid avatar image format');
  }
  const bytes = Buffer.from(parsed.base64, 'base64');
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_BOT_AVATAR_BYTES) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Avatar image exceeds maximum size (512 KB)');
  }
  if (!hasValidBotAvatarMagicBytes(bytes, parsed.mime)) {
    throw new IpcHandlerError('INVALID_ARGUMENT', 'Invalid avatar image content');
  }
  return { filename: parsed.filename, mime: parsed.mime, bytes };
}

export function writeAvatarFilesInDir(
  cache: Map<string, AvatarDataCacheEntry>,
  cacheKey: string,
  dir: string,
  decoded: DecodedBotAvatar | null,
): BotAvatarFilename | null {
  mkdirSync(dir, { recursive: true });
  if (!decoded) {
    for (const candidate of BOT_AVATAR_FILENAMES) {
      rmSync(join(dir, candidate), { force: true });
    }
    cache.delete(cacheKey);
    return null;
  }
  const target = join(dir, decoded.filename);
  atomicWriteBytes(target, decoded.bytes);
  for (const candidate of BOT_AVATAR_FILENAMES) {
    if (candidate !== decoded.filename) {
      rmSync(join(dir, candidate), { force: true });
    }
  }
  try {
    const st = statSync(target);
    cache.set(cacheKey, {
      filename: decoded.filename,
      mtimeMs: st.mtimeMs,
      size: st.size,
      dataUrl: `data:${decoded.mime};base64,${decoded.bytes.toString('base64')}`,
    });
  } catch {
    cache.delete(cacheKey);
  }
  return decoded.filename;
}

export function resolveAvatarForDir(
  cache: Map<string, AvatarDataCacheEntry>,
  cacheKey: string,
  dir: string,
  rawAvatarFile: unknown,
): { avatarFile: BotAvatarFilename | null; avatarDataUrl: string | null } {
  let chosen: BotAvatarFilename | null = null;
  if (isSafeBotAvatarFilename(rawAvatarFile) && existsSync(join(dir, rawAvatarFile))) {
    chosen = rawAvatarFile;
  } else if (rawAvatarFile === undefined) {
    for (const candidate of BOT_AVATAR_FILENAMES) {
      if (existsSync(join(dir, candidate))) {
        chosen = candidate;
        break;
      }
    }
  }
  if (!chosen) {
    cache.delete(cacheKey);
    return { avatarFile: null, avatarDataUrl: null };
  }
  const fullPath = join(dir, chosen);
  const mime = botAvatarMimeForFilename(chosen);
  if (!mime) return { avatarFile: null, avatarDataUrl: null };
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_BOT_AVATAR_BYTES) {
      return { avatarFile: null, avatarDataUrl: null };
    }
    const cached = cache.get(cacheKey);
    if (
      cached
      && cached.filename === chosen
      && cached.mtimeMs === st.mtimeMs
      && cached.size === st.size
    ) {
      return { avatarFile: chosen, avatarDataUrl: cached.dataUrl };
    }
    const bytes = readFileSync(fullPath);
    if (!hasValidBotAvatarMagicBytes(bytes, mime)) {
      return { avatarFile: null, avatarDataUrl: null };
    }
    const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`;
    cache.set(cacheKey, {
      filename: chosen,
      mtimeMs: st.mtimeMs,
      size: st.size,
      dataUrl,
    });
    return { avatarFile: chosen, avatarDataUrl: dataUrl };
  } catch {
    return { avatarFile: null, avatarDataUrl: null };
  }
}
