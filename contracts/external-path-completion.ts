/**
 * Shared prefix classification and query splitting for single-directory `@`
 * external path completion (`~/`, `./`, `../`, `/abs`, and Windows drive roots).
 *
 * Kept free of Node built-ins so both the main process and the browser renderer
 * bundle can share the exact same prefix rules.
 */

export const MAX_EXTERNAL_PATH_SCAN_ENTRIES = 4_096;
export const DEFAULT_EXTERNAL_PATH_RESULT_LIMIT = 40;
export const MAX_EXTERNAL_PATH_RESULT_LIMIT = 100;
export const EXTERNAL_PATH_CACHE_TTL_MS = 2_500;
export const EXTERNAL_PATH_CACHE_MAX_DIRS = 64;

export type ExternalPathQueryKind = 'home' | 'relative' | 'posix-abs' | 'windows-drive';

export interface SplitExternalPathQuery {
  kind: ExternalPathQueryKind;
  /** Directory portion relative to the kind's anchor (`home`, `baseDir`, `/`, or drive root). */
  dirPart: string;
  /** Unfinished final segment used for single-layer prefix filtering and dotfile visibility. */
  namePrefix: string;
  /** Prefix prepended to each matched entry's basename to form the authored `rel` path. */
  displayPrefix: string;
  /** Uppercase Windows drive letter when `kind === 'windows-drive'`. */
  driveLetter?: string;
}

/**
 * True only when an `@` mention query explicitly navigates a filesystem path
 * (`~`, `~/`, `./`, `..`, `../`, `/...`, or `C:/` / `C:\`).
 *
 * Ordinary `@keyword` or `@src/foo` queries return `false` so they stay on the
 * pre-indexed workspace snapshot with zero regression.
 */
export function isExternalPathMentionQuery(rawQuery: string): boolean {
  if (!rawQuery || rawQuery.includes('\0')) return false;
  if (rawQuery === '~' || rawQuery.startsWith('~/') || rawQuery.startsWith('~\\')) return true;
  if (rawQuery.startsWith('./') || rawQuery.startsWith('.\\')) return true;
  if (rawQuery === '..' || rawQuery.startsWith('../') || rawQuery.startsWith('..\\')) return true;
  if (rawQuery.startsWith('/')) return true;
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(rawQuery)) return true;
  return false;
}

/**
 * True when an external path query anchors at home, `/` or a drive root and
 * therefore does not require a bound workspace directory (`./` and `../` do).
 */
export function isRootlessExternalPathMentionQuery(rawQuery: string): boolean {
  if (!isExternalPathMentionQuery(rawQuery)) return false;
  if (rawQuery.startsWith('./') || rawQuery.startsWith('.\\')) return false;
  if (rawQuery === '..' || rawQuery.startsWith('../') || rawQuery.startsWith('..\\')) return false;
  return true;
}

/**
 * Split an explicit external path query into its parent directory part,
 * unfinished filename prefix, and authored display prefix.
 */
export function splitExternalPathQuery(rawQuery: string): SplitExternalPathQuery | null {
  if (!isExternalPathMentionQuery(rawQuery)) return null;

  if (rawQuery === '~' || rawQuery.startsWith('~/') || rawQuery.startsWith('~\\')) {
    const rest = rawQuery === '~' ? '' : rawQuery.slice(2).replaceAll('\\', '/');
    const lastSlash = rest.lastIndexOf('/');
    if (lastSlash < 0) {
      return { kind: 'home', dirPart: '', namePrefix: rest, displayPrefix: '~/' };
    }
    const subDir = rest.slice(0, lastSlash);
    const namePrefix = rest.slice(lastSlash + 1);
    return {
      kind: 'home',
      dirPart: subDir,
      namePrefix,
      displayPrefix: subDir ? `~/${subDir}/` : '~/',
    };
  }

  if (rawQuery === '..' || rawQuery.startsWith('./') || rawQuery.startsWith('.\\') || rawQuery.startsWith('../') || rawQuery.startsWith('..\\')) {
    if (rawQuery === '..') {
      return { kind: 'relative', dirPart: '..', namePrefix: '', displayPrefix: '../' };
    }
    const normalized = rawQuery.replaceAll('\\', '/');
    const lastSlash = normalized.lastIndexOf('/');
    const dirPart = normalized.slice(0, lastSlash + 1);
    const namePrefix = normalized.slice(lastSlash + 1);
    return { kind: 'relative', dirPart, namePrefix, displayPrefix: dirPart };
  }

  if (/^[A-Za-z]:(?:[\\/]|$)/.test(rawQuery)) {
    const driveLetter = rawQuery[0]!.toUpperCase();
    const sep = rawQuery.includes('\\') && !rawQuery.includes('/') ? '\\' : '/';
    if (rawQuery.length === 2) {
      return {
        kind: 'windows-drive',
        driveLetter,
        dirPart: `${rawQuery.slice(0, 2)}\\`,
        namePrefix: '',
        displayPrefix: `${rawQuery.slice(0, 2)}${sep}`,
      };
    }
    const lastSep = Math.max(rawQuery.lastIndexOf('/'), rawQuery.lastIndexOf('\\'));
    const dirPart = rawQuery.slice(0, lastSep + 1);
    const namePrefix = rawQuery.slice(lastSep + 1);
    return {
      kind: 'windows-drive',
      driveLetter,
      dirPart,
      namePrefix,
      displayPrefix: dirPart,
    };
  }

  if (rawQuery.startsWith('/')) {
    const lastSlash = rawQuery.lastIndexOf('/');
    const dirPart = rawQuery.slice(0, lastSlash + 1);
    const namePrefix = rawQuery.slice(lastSlash + 1);
    return { kind: 'posix-abs', dirPart, namePrefix, displayPrefix: dirPart };
  }

  return null;
}
