import { realpathSync } from 'node:fs';
import { posix, win32 } from 'node:path';

export const INSTALLATION_DIRECTORY_ERROR_CODE = 'workspace_inside_installation_directory';
export const INSTALLATION_DIRECTORY_ERROR_MESSAGE =
  'Cannot use a folder inside the Klaus installation directory because app updates may overwrite or delete files there. Choose another folder.';

export interface InstallationDirectoryContext {
  packaged?: boolean;
  execPath?: string;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  realpath?: (target: string) => string;
}

/**
 * Strip Windows extended-length path prefixes (`\\?\C:\...` and `\\?\UNC\server\share\...`)
 * so lexical and containment checks treat standard and long paths identically.
 */
export function stripWindowsExtendedPrefix(raw: string): string {
  if (/^\\\\\?\\UNC\\/iu.test(raw)) {
    return '\\\\' + raw.slice('\\\\?\\UNC\\'.length);
  }
  return raw.replace(/^\\\\\?\\(?=[a-zA-Z]:(?:[/\\]|$))/u, '');
}

function isWindowsStylePath(raw: string): boolean {
  const stripped = stripWindowsExtendedPrefix(raw);
  return /^[a-zA-Z]:(?:[/\\]|$)/u.test(stripped) || stripped.startsWith('\\\\');
}

function readElectronRuntime(): { packaged: boolean; execPath?: string } {
  if (!process.versions.electron || process.type !== 'browser') {
    return { packaged: false };
  }
  try {
    const electron = require('electron') as typeof import('electron');
    const app = electron?.app;
    if (!app) return { packaged: false };
    let execPath: string | undefined;
    try { execPath = app.getPath('exe'); } catch { execPath = process.execPath; }
    return { packaged: Boolean(app.isPackaged), execPath };
  } catch {
    return { packaged: false };
  }
}

function resolveMacAppBundleRoot(candidate: string): string | undefined {
  const cleaned = candidate.trim();
  if (!cleaned || !posix.isAbsolute(cleaned)) return undefined;
  const resolved = posix.resolve(cleaned);
  const segments = resolved.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    if (!segment.toLowerCase().endsWith('.app')) continue;
    // Match either a bundle root itself (`/Applications/Klaus.app`) or an
    // executable/resource inside its `Contents/` directory.
    if (i === segments.length - 1 || segments[i + 1]?.toLowerCase() === 'contents') {
      const root = '/' + segments.slice(0, i + 1).join('/');
      return root !== '/' ? root : undefined;
    }
  }
  return undefined;
}

function resolveWindowsInstallRoot(candidate: string): string | undefined {
  const cleaned = stripWindowsExtendedPrefix(candidate.trim());
  if (!cleaned || !isWindowsStylePath(cleaned)) return undefined;
  const resolved = win32.resolve(cleaned);
  const parent = win32.dirname(resolved);
  // Never treat a bare drive or UNC share root as the client installation directory.
  if (!parent || parent === resolved || win32.dirname(parent) === parent) return undefined;
  // Versioned sub-directories (e.g. `app-1.2.3`) live inside the updater-managed
  // root folder; guard the enclosing installation directory when it is not a drive root.
  if (/^app-\d+(?:\.\d+)+$/iu.test(win32.basename(parent))) {
    const enclosing = win32.dirname(parent);
    if (enclosing && enclosing !== parent && win32.dirname(enclosing) !== enclosing) {
      return enclosing;
    }
  }
  return parent;
}

/**
 * Resolve the local installation directory of the packaged desktop client:
 * - Windows: the directory containing the installed executable (or enclosing versioned install root)
 * - macOS: the enclosing `.app` bundle root
 *
 * Returns `undefined` in unpackaged development and test runs unless an explicit
 * packaged context is supplied.
 */
export function resolveClientInstallationDirectory(context?: InstallationDirectoryContext): string | undefined {
  const platform = context?.platform ?? process.platform;
  if (platform !== 'win32' && platform !== 'darwin') return undefined;

  const runtime = context?.packaged === undefined ? readElectronRuntime() : undefined;
  const packaged = context?.packaged ?? runtime?.packaged ?? false;
  if (!packaged) return undefined;

  const execPath = context?.execPath ?? runtime?.execPath ?? process.execPath;
  const resourcesPath = context?.resourcesPath ?? process.resourcesPath;

  if (platform === 'darwin') {
    return (execPath ? resolveMacAppBundleRoot(execPath) : undefined)
      ?? (resourcesPath ? resolveMacAppBundleRoot(resourcesPath) : undefined);
  }
  return (execPath ? resolveWindowsInstallRoot(execPath) : undefined)
    ?? (resourcesPath ? resolveWindowsInstallRoot(resourcesPath) : undefined);
}

/**
 * Check whether `candidate` equals `root` or lies strictly inside `root`,
 * enforcing path-segment boundaries (so sibling prefixes like `Klaus2` or
 * `Klaus.app.bak` are never matched) and platform case sensitivity
 * (case-insensitive on Windows and macOS).
 */
export function isPathInsideDirectory(
  candidate: string,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const rawCandidate = candidate.trim();
  const rawRoot = root.trim();
  if (!rawCandidate || !rawRoot || rawCandidate.startsWith('ssh://') || rawRoot.startsWith('ssh://')) {
    return false;
  }

  const cleanCandidate = stripWindowsExtendedPrefix(rawCandidate);
  const cleanRoot = stripWindowsExtendedPrefix(rawRoot);
  const winCandidate = isWindowsStylePath(cleanCandidate);
  const winRoot = isWindowsStylePath(cleanRoot);
  if (winCandidate !== winRoot) return false;

  if (winCandidate || platform === 'win32') {
    if (!winCandidate || !winRoot) return false;
    const normRoot = win32.resolve(cleanRoot).toLowerCase();
    const normCandidate = win32.resolve(cleanCandidate).toLowerCase();
    const rel = win32.relative(normRoot, normCandidate);
    return rel === '' || (!win32.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\'));
  }

  if (!posix.isAbsolute(cleanCandidate) || !posix.isAbsolute(cleanRoot)) return false;
  let normRoot = posix.resolve(cleanRoot);
  let normCandidate = posix.resolve(cleanCandidate);
  if (platform === 'darwin') {
    normRoot = normRoot.toLowerCase();
    normCandidate = normCandidate.toLowerCase();
  }
  const rel = posix.relative(normRoot, normCandidate);
  return rel === '' || (!posix.isAbsolute(rel) && rel !== '..' && !rel.startsWith('../'));
}

function resolveRealPathWithExistingAncestor(
  target: string,
  isWin: boolean,
  realpathFn: (candidate: string) => string,
): string | undefined {
  const pathApi = isWin ? win32 : posix;
  const cleaned = stripWindowsExtendedPrefix(target.trim());
  if (!cleaned) return undefined;
  const resolved = pathApi.resolve(cleaned);
  const tail: string[] = [];
  let current = resolved;
  for (let depth = 0; depth < 128; depth += 1) {
    try {
      const realAncestor = stripWindowsExtendedPrefix(realpathFn(current));
      return tail.length ? pathApi.resolve(realAncestor, ...tail) : realAncestor;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code && code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
      const parent = pathApi.dirname(current);
      if (parent === current) return undefined;
      tail.unshift(pathApi.basename(current));
      current = parent;
    }
  }
  return undefined;
}

/**
 * Return `true` when `candidate` resolves to the packaged client's installation
 * directory or any path inside it (lexically or after resolving symlinks on the
 * nearest existing ancestor).
 */
export function isPathInsideInstallationDirectory(
  candidate: string,
  context?: InstallationDirectoryContext,
): boolean {
  const raw = candidate.trim();
  if (!raw || raw.startsWith('ssh://')) return false;
  const installDir = resolveClientInstallationDirectory(context);
  if (!installDir) return false;

  const platform = context?.platform ?? process.platform;
  if (isPathInsideDirectory(raw, installDir, platform)) return true;

  const isWin = platform === 'win32' || isWindowsStylePath(installDir);
  // Skip live filesystem realpath calls when evaluating synthetic Windows paths on POSIX hosts
  // unless an explicit realpath resolver was supplied by the caller.
  if (isWin && process.platform !== 'win32' && !context?.realpath) return false;

  const realpathFn = context?.realpath ?? realpathSync;
  const realCandidate = resolveRealPathWithExistingAncestor(raw, isWin, realpathFn);
  const realInstallDir = resolveRealPathWithExistingAncestor(installDir, isWin, realpathFn);

  if (realCandidate && isPathInsideDirectory(realCandidate, installDir, platform)) return true;
  if (realInstallDir && isPathInsideDirectory(raw, realInstallDir, platform)) return true;
  if (realCandidate && realInstallDir && isPathInsideDirectory(realCandidate, realInstallDir, platform)) return true;
  return false;
}
